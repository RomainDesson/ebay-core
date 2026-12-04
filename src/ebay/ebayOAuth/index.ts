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

/** OAuth calls needed to connect a seller account (authorization code grant). */
export interface EbayOAuthClient {
  /** URL of the eBay consent page, carrying our signed `state`. */
  authorizationUrl(state: string): string;
  /** Exchanges an authorization code for the account tokens. */
  exchangeCode(code: string, now?: number): Promise<AccountTokens>;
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
    authorizationUrl(state) {
      const url = new URL(appClient.OAuth2.generateAuthUrl(config.ruName, EBAY_SCOPES, state));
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

      return {
        accessToken: token.accessToken,
        accessTokenExpiresAt: new Date(now + token.expiresIn * 1000),
        refreshToken: token.refreshToken,
        refreshTokenExpiresAt:
          token.refreshTokenExpiresIn === undefined
            ? null
            : new Date(now + token.refreshTokenExpiresIn * 1000),
      };
    },

    async fetchUserId(accessToken) {
      const client = createEbayApi(config, { request });
      client.OAuth2.setCredentials(accessToken);
      return (await fetchEbayUser(client)).userId;
    },
  };
}
