import axios from 'axios';
import type { EbayConfig } from '../../config/env';
import { AppError } from '../../errors';
import type { AccountTokens } from '../../store/tokenStore';
import { fromEbayError } from './ebayErrors';

/** OAuth scopes used by the legacy single-account flow (and its token refreshes). */
export const EBAY_SCOPES = [
  'https://api.ebay.com/oauth/api_scope',
  'https://api.ebay.com/oauth/api_scope/sell.inventory',
  'https://api.ebay.com/oauth/api_scope/sell.inventory.readonly',
];

/** Scopes requested when connecting an account: EBAY_SCOPES plus the seller identity. */
export const ACCOUNT_SCOPES = [
  ...EBAY_SCOPES,
  'https://api.ebay.com/oauth/api_scope/commerce.identity.readonly',
];

interface EbayTokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in: number;
  refresh_token_expires_in?: number;
}

/** OAuth calls needed to connect a seller account (authorization code grant). */
export interface EbayOAuthClient {
  /** URL of the eBay consent page, carrying our signed `state`. */
  authorizationUrl(state: string): string;
  /** Exchanges an authorization code for the account tokens. */
  exchangeCode(code: string, now?: number): Promise<AccountTokens>;
  /** eBay user id of the seller owning the access token (commerce.identity getUser). */
  fetchUserId(accessToken: string): Promise<string>;
}

const invalidResponse = (what: string) =>
  new AppError('EBAY_API_ERROR', `Unexpected eBay response: ${what}`);

export function createEbayOAuthClient(config: EbayConfig): EbayOAuthClient {
  const sandbox = config.sandbox ? '.sandbox' : '';
  const credentials = Buffer.from(`${config.appId}:${config.certId}`).toString('base64');

  return {
    authorizationUrl(state) {
      const params = new URLSearchParams({
        client_id: config.appId,
        response_type: 'code',
        redirect_uri: config.ruName,
        scope: ACCOUNT_SCOPES.join(' '),
        state,
        prompt: 'login',
      });
      return `https://auth${sandbox}.ebay.com/oauth2/authorize?${params.toString()}`;
    },

    async exchangeCode(code, now = Date.now()) {
      let data: EbayTokenResponse;
      try {
        const response = await axios.post<EbayTokenResponse>(
          `https://api${sandbox}.ebay.com/identity/v1/oauth2/token`,
          new URLSearchParams({
            grant_type: 'authorization_code',
            code,
            redirect_uri: config.ruName,
          }).toString(),
          {
            headers: {
              Authorization: `Basic ${credentials}`,
              'Content-Type': 'application/x-www-form-urlencoded',
            },
          },
        );
        data = response.data;
      } catch (error) {
        throw fromEbayError(error);
      }
      if (!data.refresh_token) throw invalidResponse('no refresh token');

      return {
        accessToken: data.access_token,
        accessTokenExpiresAt: new Date(now + data.expires_in * 1000),
        refreshToken: data.refresh_token,
        refreshTokenExpiresAt: data.refresh_token_expires_in
          ? new Date(now + data.refresh_token_expires_in * 1000)
          : null,
      };
    },

    async fetchUserId(accessToken) {
      let data: { userId?: unknown } | undefined;
      try {
        const response = await axios.get<{ userId?: unknown }>(
          `https://apiz${sandbox}.ebay.com/commerce/identity/v1/user/`,
          { headers: { Authorization: `Bearer ${accessToken}` } },
        );
        data = response.data;
      } catch (error) {
        throw fromEbayError(error);
      }
      const userId = data?.userId;
      if (typeof userId !== 'string' || userId === '') throw invalidResponse('no user id');
      return userId;
    },
  };
}
