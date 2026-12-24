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

export interface EbayClientDependencies {
  config: EbayConfig;
  tokenStore: TokenStore;
  accountStore: Pick<AccountStore, 'get' | 'markNeedsReauth'>;
  /** HTTP layer given to ebay-api (tests); ebay-api's own axios instance by default. */
  request?: EbayHttpRequest;
  now?: () => number;
}

export interface ForAccountOptions {
  /** Scopes the call needs: missing ones → EBAY_AUTH_REQUIRED, before any token is read. */
  requiredScopes?: string[];
  /** Code for a missing scope, to tell it from an account to reconnect; EBAY_AUTH_REQUIRED by default. */
  missingScopeCode?: 'EBAY_SCOPE_MISSING';
  /** The call writes to eBay: never replayed (a 401 forces a refresh, then EBAY_AUTH_EXPIRED). */
  write?: boolean;
}

/** Single entry point to eBay for one seller account (REST routes, later MCP tools). */
export interface EbayClientFactory {
  /**
   * Runs `call` with an ebay-api client for the account, with a valid access token: tokens are
   * read from the TokenStore on every call (no client cache) and refreshed first when about to
   * expire. Rejects with NOT_FOUND (unknown account) or EBAY_AUTH_REQUIRED (account to
   * re-authorize, or lacking a required scope, unless `missingScopeCode` is given: its status is
   * left unchanged), without calling `call`. When eBay answers 401 on an access token not yet
   * expired, forces one refresh (same per-account lock) and replays `call` once; a second 401
   * gives EBAY_AUTH_EXPIRED. Errors are translated like `fromEbayError`.
   */
  withAccount<T>(
    accountId: string,
    call: (client: EbayApiClient) => Promise<T>,
    options?: ForAccountOptions,
  ): Promise<T>;
}

const authRequired = (cause?: unknown) =>
  new AppError('EBAY_AUTH_REQUIRED', 'eBay authentication required', { cause });

const notFound = () => new AppError('NOT_FOUND', 'Account not found');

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

  /** After a refused conditional write: the account moved on (reconnected, reauth, deleted). */
  const currentTokens = async (accountId: string): Promise<AccountTokens> => {
    const account = await accountStore.get(accountId);
    if (!account) throw notFound();
    if (account.status !== 'CONNECTED') throw authRequired();
    let tokens: AccountTokens | null;
    try {
      tokens = await tokenStore.get(accountId);
    } catch (error) {
      // No second write: whoever changed the account owns its status.
      if (!(error instanceof UnreadableTokenError)) throw error;
      throw authRequired(error);
    }
    if (!tokens) throw authRequired();
    return tokens;
  };

  /** Unreadable tokens (key changed, row altered) only disable this account. */
  const readTokens = async (accountId: string): Promise<AccountTokens> => {
    let tokens: AccountTokens | null;
    try {
      tokens = await tokenStore.get(accountId);
    } catch (error) {
      if (!(error instanceof UnreadableTokenError)) throw error;
      // Only if the row we could not read is still stored: a reconnection wins.
      if (await accountStore.markNeedsReauth(accountId, error.tokenUpdatedAt)) {
        throw authRequired(error);
      }
      return currentTokens(accountId);
    }
    if (tokens) return tokens;
    // No tokens: the account may have been deleted meanwhile.
    if (!(await accountStore.get(accountId))) throw notFound();
    throw authRequired();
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
        // Only if nothing replaced the tokens we refreshed with (reconnection, delete).
        if (await accountStore.markNeedsReauth(account.id, current.accessToken)) {
          throw authRequired(error);
        }
        return currentTokens(account.id);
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
    // Written only if the tokens read above are still stored: a reconnection or a delete wins.
    if (await tokenStore.replace(account.id, current.accessToken, refreshed)) return refreshed;
    return currentTokens(account.id);
  };

  const refreshOnce = (account: Account, rejected?: string): Promise<AccountTokens> => {
    const inFlight = refreshes.get(account.id);
    if (inFlight) return inFlight;
    const pending = refresh(account, rejected).finally(() => refreshes.delete(account.id));
    refreshes.set(account.id, pending);
    return pending;
  };

  const load = async (
    accountId: string,
    { requiredScopes = [], missingScopeCode }: ForAccountOptions = {},
  ) => {
    // The services validate the id first (parseAccountId), once per request.
    const account = await accountStore.get(accountId);
    if (!account) throw notFound();
    if (account.status !== 'CONNECTED') throw authRequired();
    // Before any token read or eBay call; the status is left unchanged (listings keep working).
    if (!requiredScopes.every((scope) => account.scopes.includes(scope))) {
      throw new AppError(
        missingScopeCode ?? 'EBAY_AUTH_REQUIRED',
        `The account lacks an eBay scope: reconnect it with POST /accounts/${accountId}/reauth`,
      );
    }

    let tokens = await readTokens(accountId);
    if (isExpired(tokens)) tokens = await refreshOnce(account);
    return { account, tokens };
  };

  return {
    async withAccount(accountId, call, options) {
      const { account, tokens } = await load(accountId, options);
      try {
        return await call(clientFor(account, tokens));
      } catch (error) {
        const translated = fromEbayError(error);
        if (translated.code !== 'EBAY_AUTH_EXPIRED') throw translated;
        // One forced refresh, one replay: a second 401 is final.
        const fresh = await refreshOnce(account, tokens.accessToken);
        // A write may have reached eBay: the client decides whether to send it again.
        if (options?.write) throw translated;
        try {
          return await call(clientFor(account, fresh));
        } catch (retryError) {
          throw fromEbayError(retryError);
        }
      }
    },
  };
}
