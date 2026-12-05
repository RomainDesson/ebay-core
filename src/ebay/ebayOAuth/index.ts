import type { EbayConfig } from '../../config/env';
import type { AccountTokens } from '../../store/tokenStore';
import {
  createEbayApi,
  type EbayHttpRequest,
  fetchEbayUser,
  invalidResponse,
  parseTokenResponse,
} from '../ebayApi';
import { fromEbayError } from '../ebayErrors';
import { EBAY_SCOPES } from '../scopes';

/** Tokens of a connection; `scopes` = granted by eBay, else those requested. */
export interface AuthorizationGrant {
  tokens: AccountTokens;
  scopes: string[];
}

/** OAuth calls needed to connect a seller account (authorization code grant). */
export interface EbayOAuthClient {
  /** Scopes asked by `authorizationUrl`: the single source for `Account.scopes`. */
  scopes: readonly string[];
  /** URL of the eBay consent page, carrying our signed `state`. */
  authorizationUrl(state: string): string;
  /** Exchanges an authorization code for the account tokens and the scopes eBay granted. */
  exchangeCode(code: string, now?: number): Promise<AuthorizationGrant>;
  /** eBay user id of the seller owning the access token (commerce.identity getUser). */
  fetchUserId(accessToken: string): Promise<string>;
}

export function createEbayOAuthClient(
  config: EbayConfig,
  request?: EbayHttpRequest,
): EbayOAuthClient {
  // Not bound to any account: holds no token.
  const appClient = createEbayApi(config, { request });

  return {
    scopes: EBAY_SCOPES,

    authorizationUrl(state) {
      const url = new URL(appClient.OAuth2.generateAuthUrl(config.ruName, [...EBAY_SCOPES], state));
      // Always show the eBay login, so the seller picks the account to connect.
      url.searchParams.set('prompt', 'login');
      return url.toString();
    },

    async exchangeCode(code, now = Date.now()) {
      let data: unknown;
      try {
        data = await appClient.OAuth2.mintUserAccessToken(code);
      } catch (error) {
        throw fromEbayError(error);
      }
      const token = parseTokenResponse(data);
      if (!token.refreshToken) throw invalidResponse('no refresh token');

      const tokens: AccountTokens = {
        accessToken: token.accessToken,
        accessTokenExpiresAt: new Date(now + token.expiresIn * 1000),
        refreshToken: token.refreshToken,
        refreshTokenExpiresAt:
          token.refreshTokenExpiresIn === undefined
            ? null
            : new Date(now + token.refreshTokenExpiresIn * 1000),
      };
      return { tokens, scopes: token.scopes ?? [...EBAY_SCOPES] };
    },

    async fetchUserId(accessToken) {
      const client = createEbayApi(config, { request });
      client.OAuth2.setCredentials(accessToken);
      // Outside withAccount (no account yet): translate the eBay errors here.
      try {
        return (await fetchEbayUser(client)).userId;
      } catch (error) {
        throw fromEbayError(error);
      }
    },
  };
}
