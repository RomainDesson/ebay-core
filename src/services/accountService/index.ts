import type { EbayGateway, EbayOAuthClient, SellerIdentity } from '../../ebay';
import { AppError } from '../../errors';
import {
  type Account,
  AccountNotConnectableError,
  type AccountStatus,
  type AccountStore,
  EbayAccountAlreadyLinkedError,
  EbayAccountMismatchError,
} from '../../store/accountStore';
import { parseAccountId, parseWith } from '../../validation';
import type { OAuthStateSigner } from '../oauthState';
import { type Page, paginationSchema } from '../pagination';
import { labelSchema, MAX_LABEL_LENGTH } from './schemas';

export interface AccountServiceDependencies {
  accountStore: AccountStore;
  oauthClient: EbayOAuthClient;
  /** Per-account eBay calls (tokens loaded and refreshed by the eBay layer). */
  ebay: Pick<EbayGateway, 'getSellerIdentity'>;
  stateSigner: OAuthStateSigner;
  /** Marketplace given to new accounts (one eBay environment per instance). */
  marketplaceId: string;
}

/** What the eBay OAuth callback receives (query parameters, already narrowed to strings). */
export interface AuthorizationCallback {
  code?: string;
  state?: string;
  /** Set by eBay instead of `code` when the seller refuses (`access_denied`) or on failure. */
  error?: string;
}

const parseLabel = (label: unknown): string =>
  parseWith(
    labelSchema,
    label,
    `label is required: a non-empty string of at most ${MAX_LABEL_LENGTH} characters`,
  );

const accountNotFound = () => new AppError('NOT_FOUND', 'Account not found');

const toSummary = (account: Account): AccountSummary => ({
  id: account.id,
  label: account.label,
  ebayUserId: account.ebayUserId,
  status: account.status,
  marketplaceId: account.marketplaceId,
  createdAt: account.createdAt,
});

/** An account as exposed to clients: never its tokens nor its scopes. */
export interface AccountSummary {
  id: string;
  label: string;
  ebayUserId: string | null;
  status: AccountStatus;
  marketplaceId: string;
  createdAt: Date;
}

/** Summary plus the refresh token expiry, to know when the seller must reconnect. */
export interface AccountDetailsView extends AccountSummary {
  refreshTokenExpiresAt: Date | null;
}

/** Seller account use cases: creation and connection through eBay OAuth. */
export class AccountService {
  constructor(private readonly deps: AccountServiceDependencies) {}

  /** Creates a PENDING account and the eBay URL the seller must open to connect it. */
  async createAccount(label: unknown): Promise<{ account: AccountSummary; authUrl: string }> {
    const { accountStore, oauthClient, marketplaceId } = this.deps;
    const account = await accountStore.create({
      label: parseLabel(label),
      marketplaceId,
      scopes: oauthClient.scopes,
    });
    return { account: toSummary(account), authUrl: this.authorizationUrl(account.id) };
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
    if (!account) throw accountNotFound();

    const { tokens, scopes } = await oauthClient.exchangeCode(code);
    const ebayUserId = await oauthClient.fetchUserId(tokens.accessToken);
    let connected: Account | null;
    try {
      connected = await accountStore.connect(accountId, { tokens, ebayUserId, scopes });
    } catch (connectError) {
      if (connectError instanceof AccountNotConnectableError) {
        throw new AppError('ACCOUNT_ALREADY_CONNECTED', 'Account is already connected');
      }
      if (connectError instanceof EbayAccountMismatchError) {
        throw new AppError(
          'EBAY_ACCOUNT_MISMATCH',
          'This eBay seller is not the one of this account: create a new account to add another seller',
        );
      }
      if (connectError instanceof EbayAccountAlreadyLinkedError) {
        throw new AppError(
          'EBAY_ACCOUNT_ALREADY_LINKED',
          'This eBay seller is already linked to another account',
          { details: { accountId: connectError.linkedAccountId } },
        );
      }
      throw connectError;
    }
    // Deleted while the seller was on eBay.
    if (!connected) throw accountNotFound();
    return connected;
  }

  /** One page of accounts, in store order; VALIDATION_ERROR for invalid `page` / `pageSize`. */
  async listAccounts(query: unknown): Promise<Page<AccountSummary>> {
    const { page, pageSize } = parseWith(
      paginationSchema,
      query ?? {},
      'Invalid query: page an integer from 1, pageSize an integer from 1 to 100',
    );
    const accounts = await this.deps.accountStore.list();
    const start = (page - 1) * pageSize;
    return {
      items: accounts.slice(start, start + pageSize).map(toSummary),
      page,
      pageSize,
      total: accounts.length,
    };
  }

  /** NOT_FOUND for an unknown or malformed (non-UUID) id. */
  async getAccount(accountId: string): Promise<AccountDetailsView> {
    const details = await this.deps.accountStore.getDetails(parseAccountId(accountId));
    if (!details) throw accountNotFound();
    return { ...toSummary(details), refreshTokenExpiresAt: details.refreshTokenExpiresAt };
  }

  /** NOT_FOUND for an unknown or malformed id, VALIDATION_ERROR for an invalid label. */
  async renameAccount(accountId: string, label: unknown): Promise<AccountSummary> {
    const id = parseAccountId(accountId);
    const account = await this.deps.accountStore.rename(id, parseLabel(label));
    if (!account) throw accountNotFound();
    return toSummary(account);
  }

  /**
   * New authorization URL (state signed for this account), e.g. for a NEEDS_REAUTH account. A
   * CONNECTED account lacking a scope moves to NEEDS_REAUTH first (same seller then required).
   * NOT_FOUND for an unknown or malformed id, ACCOUNT_ALREADY_CONNECTED for a connected account
   * with every scope.
   */
  async reauthorizeAccount(accountId: string): Promise<{ authUrl: string }> {
    const { accountStore, oauthClient } = this.deps;
    const account = await accountStore.get(parseAccountId(accountId));
    if (!account) throw accountNotFound();
    if (
      account.status === 'CONNECTED' &&
      !(await accountStore.requestReauth(account.id, oauthClient.scopes))
    ) {
      throw new AppError('ACCOUNT_ALREADY_CONNECTED', 'Account is already connected');
    }
    return { authUrl: this.authorizationUrl(account.id) };
  }

  /** Deletes the account and its tokens. NOT_FOUND for an unknown or malformed id. */
  async deleteAccount(accountId: string): Promise<void> {
    if (!(await this.deps.accountStore.delete(parseAccountId(accountId)))) throw accountNotFound();
  }

  /**
   * Identity of the seller, read from eBay with the account tokens: end-to-end proof that the
   * account works. NOT_FOUND for an unknown account, EBAY_AUTH_REQUIRED if it must reconnect.
   */
  async getSellerIdentity(accountId: string): Promise<SellerIdentity> {
    return this.deps.ebay.getSellerIdentity(parseAccountId(accountId));
  }

  private authorizationUrl(accountId: string): string {
    return this.deps.oauthClient.authorizationUrl(this.deps.stateSigner.sign(accountId));
  }
}
