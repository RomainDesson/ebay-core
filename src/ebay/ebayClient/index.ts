import type { EbayConfig } from '../../config/env';
import { AppError } from '../../errors';
import type { Account, AccountStore } from '../../store/accountStore';
import { type AccountTokens, type TokenStore, UnreadableTokenError } from '../../store/tokenStore';
import {
  createEbayApi,
  type EbayApiClient,
  type EbayHttpRequest,
  parseTokenResponse,
} from '../ebayApi';
import { fromEbayError, isInvalidGrant } from '../ebayErrors';

/** Access tokens are refreshed 5 minutes before eBay's deadline. */
const EXPIRY_MARGIN_MS = 5 * 60 * 1000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface EbayClientDependencies {
  config: EbayConfig;
  tokenStore: TokenStore;
  accountStore: Pick<AccountStore, 'get' | 'setStatus'>;
  /** HTTP layer given to ebay-api (tests); ebay-api's own axios instance by default. */
  request?: EbayHttpRequest;
  now?: () => number;
}

/** Single entry point to eBay for one seller account (REST routes, later MCP tools). */
export interface EbayClientFactory {
  /**
   * An ebay-api client for the account, with a valid access token: tokens are read from the
   * TokenStore on every call (no client cache) and refreshed first when about to expire.
   * Rejects with NOT_FOUND (unknown account) or EBAY_AUTH_REQUIRED (account to re-authorize).
   */
  forAccount(accountId: string): Promise<EbayApiClient>;
  /**
   * Runs `call` with a client for the account. When eBay answers 401 on an access token not yet
   * expired, forces one refresh (same per-account lock) and replays `call` once; a second 401
   * gives EBAY_AUTH_EXPIRED. Errors are translated like `fromEbayError`.
   */
  withAccount<T>(accountId: string, call: (client: EbayApiClient) => Promise<T>): Promise<T>;
}

const authRequired = (cause?: unknown) =>
  new AppError('EBAY_AUTH_REQUIRED', 'eBay authentication required', { cause });

export function createEbayClientFactory({
  config,
  tokenStore,
  accountStore,
  request,
  now = Date.now,
}: EbayClientDependencies): EbayClientFactory {
  /** Refreshes in flight, by account: concurrent callers share one refresh. */
  const refreshes = new Map<string, Promise<AccountTokens>>();

  const clientFor = (account: Account, tokens: AccountTokens): EbayApiClient => {
    const client = createEbayApi(config, {
      marketplaceId: account.marketplaceId,
      // A refresh may only ask for scopes the seller consented to.
      scopes: account.scopes,
      request,
    });
    client.OAuth2.setCredentials({
      access_token: tokens.accessToken,
      refresh_token: tokens.refreshToken,
    });
    return client;
  };

  const isExpired = (tokens: AccountTokens) =>
    now() >= tokens.accessTokenExpiresAt.getTime() - EXPIRY_MARGIN_MS;

  /** Unreadable tokens (key changed, row altered) only disable this account. */
  const readTokens = async (accountId: string): Promise<AccountTokens> => {
    let tokens: AccountTokens | null;
    try {
      tokens = await tokenStore.get(accountId);
    } catch (error) {
      if (!(error instanceof UnreadableTokenError)) throw error;
      await accountStore.setStatus(accountId, 'NEEDS_REAUTH');
      throw authRequired(error);
    }
    if (!tokens) throw authRequired();
    return tokens;
  };

  /** `rejected`: the access token eBay answered 401 to; refreshes unless storage already moved on. */
  const refresh = async (account: Account, rejected?: string): Promise<AccountTokens> => {
    // Re-read under the lock: a refresh that just ended may already have saved fresh tokens.
    const current = await readTokens(account.id);
    if (rejected === undefined ? !isExpired(current) : current.accessToken !== rejected) {
      return current;
    }

    let data: unknown;
    try {
      data = await clientFor(account, current).OAuth2.refreshUserAccessToken();
    } catch (error) {
      if (isInvalidGrant(error)) {
        // Refresh token expired or revoked: only a new OAuth connection can fix it.
        await accountStore.setStatus(account.id, 'NEEDS_REAUTH');
        throw authRequired(error);
      }
      throw fromEbayError(error);
    }

    const token = parseTokenResponse(data);
    const time = now();
    // ebay-api merges the answer into the previous credentials: same refresh token = not rotated.
    const rotated = token.refreshToken !== undefined && token.refreshToken !== current.refreshToken;
    const refreshed: AccountTokens = {
      accessToken: token.accessToken,
      accessTokenExpiresAt: new Date(time + token.expiresIn * 1000),
      refreshToken: rotated ? (token.refreshToken as string) : current.refreshToken,
      refreshTokenExpiresAt: !rotated
        ? current.refreshTokenExpiresAt
        : token.refreshTokenExpiresIn === undefined
          ? null
          : new Date(time + token.refreshTokenExpiresIn * 1000),
    };
    await tokenStore.save(account.id, refreshed);
    return refreshed;
  };

  const refreshOnce = (account: Account, rejected?: string): Promise<AccountTokens> => {
    const inFlight = refreshes.get(account.id);
    if (inFlight) return inFlight;
    const pending = refresh(account, rejected).finally(() => refreshes.delete(account.id));
    refreshes.set(account.id, pending);
    return pending;
  };

  const load = async (accountId: string) => {
    if (!UUID.test(accountId)) throw new AppError('NOT_FOUND', 'Account not found');
    const account = await accountStore.get(accountId);
    if (!account) throw new AppError('NOT_FOUND', 'Account not found');
    if (account.status !== 'CONNECTED') throw authRequired();

    let tokens = await readTokens(accountId);
    if (isExpired(tokens)) tokens = await refreshOnce(account);
    return { account, tokens };
  };

  return {
    async forAccount(accountId) {
      const { account, tokens } = await load(accountId);
      return clientFor(account, tokens);
    },

    async withAccount(accountId, call) {
      const { account, tokens } = await load(accountId);
      try {
        return await call(clientFor(account, tokens));
      } catch (error) {
        const translated = fromEbayError(error);
        if (translated.code !== 'EBAY_AUTH_EXPIRED') throw translated;
        // One forced refresh, one replay: a second 401 is final.
        const fresh = await refreshOnce(account, tokens.accessToken);
        try {
          return await call(clientFor(account, fresh));
        } catch (retryError) {
          throw fromEbayError(retryError);
        }
      }
    },
  };
}
