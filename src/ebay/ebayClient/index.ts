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

export interface ForAccountOptions {
  /** Scopes the call needs: missing ones → EBAY_AUTH_REQUIRED, before any token is read. */
  requiredScopes?: string[];
}

/** Single entry point to eBay for one seller account (REST routes, later MCP tools). */
export interface EbayClientFactory {
  /**
   * An ebay-api client for the account, with a valid access token: tokens are read from the
   * TokenStore on every call (no client cache) and refreshed first when about to expire.
   * Rejects with NOT_FOUND (unknown account) or EBAY_AUTH_REQUIRED (account to re-authorize, or
   * lacking a required scope: its status is left unchanged).
   */
  forAccount(accountId: string, options?: ForAccountOptions): Promise<EbayApiClient>;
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

  const refresh = async (account: Account): Promise<AccountTokens> => {
    // Re-read under the lock: a refresh that just ended may already have saved fresh tokens.
    const current = await readTokens(account.id);
    if (!isExpired(current)) return current;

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

  const refreshOnce = (account: Account): Promise<AccountTokens> => {
    const inFlight = refreshes.get(account.id);
    if (inFlight) return inFlight;
    const pending = refresh(account).finally(() => refreshes.delete(account.id));
    refreshes.set(account.id, pending);
    return pending;
  };

  return {
    async forAccount(accountId, { requiredScopes = [] } = {}) {
      if (!UUID.test(accountId)) throw new AppError('NOT_FOUND', 'Account not found');
      const account = await accountStore.get(accountId);
      if (!account) throw new AppError('NOT_FOUND', 'Account not found');
      if (account.status !== 'CONNECTED') throw authRequired();
      if (!requiredScopes.every((scope) => account.scopes.includes(scope))) {
        throw new AppError(
          'EBAY_AUTH_REQUIRED',
          `The account lacks an eBay scope: reconnect it with POST /accounts/${accountId}/reauth`,
        );
      }

      let tokens = await readTokens(accountId);
      if (isExpired(tokens)) tokens = await refreshOnce(account);
      return clientFor(account, tokens);
    },
  };
}
