import type { EbayGateway, EbayOAuthClient, SellerIdentity } from '../../ebay';
import { AppError } from '../../errors';
import {
  type Account,
  AccountNotConnectableError,
  type AccountStore,
} from '../../store/accountStore';
import type { OAuthStateSigner } from '../oauthState';

const MAX_LABEL_LENGTH = 100;

export interface AccountServiceDependencies {
  accountStore: AccountStore;
  oauthClient: EbayOAuthClient;
  /** Per-account eBay calls (tokens loaded and refreshed by the eBay layer). */
  ebay: Pick<EbayGateway, 'getSellerIdentity'>;
  stateSigner: OAuthStateSigner;
  /** Marketplace and scopes given to new accounts (one eBay environment per instance). */
  marketplaceId: string;
  scopes: string[];
  /** Account of the legacy single-account flow (GET /auth/ebay/url). */
  defaultAccountId: string;
}

/** What the eBay OAuth callback receives (query parameters, already narrowed to strings). */
export interface AuthorizationCallback {
  code?: string;
  state?: string;
  /** Set by eBay instead of `code` when the seller refuses (`access_denied`) or on failure. */
  error?: string;
}

const parseLabel = (label: unknown): string => {
  const trimmed = typeof label === 'string' ? label.trim() : '';
  if (trimmed === '' || trimmed.length > MAX_LABEL_LENGTH) {
    throw new AppError(
      'VALIDATION_ERROR',
      `label is required: a non-empty string of at most ${MAX_LABEL_LENGTH} characters`,
    );
  }
  return trimmed;
};

/** Seller account use cases: creation and connection through eBay OAuth. */
export class AccountService {
  constructor(private readonly deps: AccountServiceDependencies) {}

  /** Creates a PENDING account and the eBay URL the seller must open to connect it. */
  async createAccount(label: unknown): Promise<{ account: Account; authUrl: string }> {
    const { accountStore, marketplaceId, scopes } = this.deps;
    const account = await accountStore.create({ label: parseLabel(label), marketplaceId, scopes });
    return { account, authUrl: this.authorizationUrl(account.id) };
  }

  async defaultAccountAuthorizationUrl(): Promise<string> {
    return this.authorizationUrl(this.deps.defaultAccountId);
  }

  /**
   * Handles the eBay redirect: checks the signed state, exchanges the code, reads the seller
   * identity, then connects the account in one write. Nothing is stored if any step fails.
   */
  async completeAuthorization({ code, state, error }: AuthorizationCallback): Promise<Account> {
    const { accountStore, oauthClient, stateSigner } = this.deps;
    if (error === 'access_denied') {
      throw new AppError(
        'EBAY_AUTH_REQUIRED',
        'eBay authorization was denied: the account is still pending',
      );
    }
    if (error !== undefined) {
      throw new AppError('EBAY_API_ERROR', 'eBay authorization failed');
    }

    const accountId = stateSigner.verify(state);
    if (!code) throw new AppError('VALIDATION_ERROR', 'Missing authorization code');
    const account = await accountStore.get(accountId);
    if (!account) throw new AppError('NOT_FOUND', 'Account not found');

    const tokens = await oauthClient.exchangeCode(code);
    const ebayUserId = await oauthClient.fetchUserId(tokens.accessToken);
    try {
      return await accountStore.connect(accountId, { tokens, ebayUserId });
    } catch (connectError) {
      if (!(connectError instanceof AccountNotConnectableError)) throw connectError;
      throw new AppError('ACCOUNT_ALREADY_CONNECTED', 'Account is already connected');
    }
  }

  /**
   * Identity of the seller, read from eBay with the account tokens: end-to-end proof that the
   * account works. NOT_FOUND for an unknown account, EBAY_AUTH_REQUIRED if it must reconnect.
   */
  async getSellerIdentity(accountId: string): Promise<SellerIdentity> {
    return this.deps.ebay.getSellerIdentity(accountId);
  }

  private authorizationUrl(accountId: string): string {
    return this.deps.oauthClient.authorizationUrl(this.deps.stateSigner.sign(accountId));
  }
}
