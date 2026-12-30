import eBayApi from 'ebay-api';
import type { MarketplaceId } from 'ebay-api/lib/enums';
import type { IEBayApiRequest } from 'ebay-api/lib/request.js';
import type { EbayConfig } from '../config/env';
import { AppError } from '../errors';
import { EBAY_SCOPES } from './scopes';
import { tradingSiteId } from './tradingSites';

/** HTTP layer used by ebay-api; injectable so tests never reach eBay. */
export type EbayHttpRequest = IEBayApiRequest;

/** An ebay-api client; never leaves src/ebay with eBay data (see SellerIdentity…). */
export type EbayApiClient = eBayApi;

export interface EbayApiOptions {
  marketplaceId?: string;
  scopes?: string[];
  request?: EbayHttpRequest;
}

/**
 * Builds an ebay-api client for this instance's application (sandbox or production).
 * Its own token auto-refresh is off: refreshes go through the per-account lock (ebayClient).
 */
export function createEbayApi(
  config: EbayConfig,
  { marketplaceId = config.marketplaceId, scopes = [...EBAY_SCOPES], request }: EbayApiOptions,
): EbayApiClient {
  return new eBayApi(
    {
      appId: config.appId,
      certId: config.certId,
      devId: config.devId,
      ruName: config.ruName,
      sandbox: config.sandbox,
      marketplaceId: marketplaceId as MarketplaceId,
      // Explicit undefined replaces ebay-api's EBAY_US default: unknown sites are refused.
      siteId: tradingSiteId(marketplaceId),
      scope: scopes,
      autoRefreshToken: false,
    },
    request,
  );
}

export const invalidResponse = (what: string): AppError =>
  new AppError('EBAY_API_ERROR', `Unexpected eBay response: ${what}`);

/** Token endpoint answer, checked. Values are never echoed in errors. */
export interface TokenResponse {
  accessToken: string;
  expiresIn: number;
  refreshToken?: string;
  refreshTokenExpiresIn?: number;
  /** Scopes granted, when eBay gives them (whitespace-separated in the response). */
  scopes?: string[];
}

const isFilledString = (value: unknown): value is string =>
  typeof value === 'string' && value !== '';

/** A mandatory eBay field: a non-empty string, else the whole answer is EBAY_API_ERROR. */
export const required = (value: string | null | undefined, what: string): string => {
  if (!isFilledString(value)) throw invalidResponse(`no ${what}`);
  return value;
};

/** A mandatory eBay date, as ISO 8601 UTC. */
export const isoDate = (value: string | undefined, what: string): string => {
  const time = Date.parse(required(value, what));
  if (Number.isNaN(time)) throw invalidResponse(`${what} invalid`);
  return new Date(time).toISOString();
};

/** An eBay amount with two decimals, by string handling ("13.5" → "13.50"), never a float. */
export const decimalAmount = (value: string | undefined, what: string): string => {
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(required(value, what));
  if (!match) throw invalidResponse(`${what} invalid`);
  return `${match[1]}.${(match[2] ?? '').padEnd(2, '0')}`;
};

export function parseTokenResponse(data: unknown): TokenResponse {
  const token = (typeof data === 'object' && data !== null ? data : {}) as Record<string, unknown>;
  if (!isFilledString(token.access_token)) throw invalidResponse('no access token');
  if (typeof token.expires_in !== 'number') throw invalidResponse('no access token expiry');
  return {
    accessToken: token.access_token,
    expiresIn: token.expires_in,
    refreshToken: isFilledString(token.refresh_token) ? token.refresh_token : undefined,
    refreshTokenExpiresIn:
      typeof token.refresh_token_expires_in === 'number'
        ? token.refresh_token_expires_in
        : undefined,
    scopes: isFilledString(token.scope) ? token.scope.split(/\s+/).filter(Boolean) : undefined,
  };
}

/** eBay user owning the client's access token (commerce.identity getUser), fields checked. */
export interface EbayUser {
  userId: string;
  username: string | null;
  accountType: string | null;
  registrationMarketplaceId: string | null;
}

/** An optional eBay text: null when absent or empty. */
export const optionalString = (value: unknown): string | null =>
  isFilledString(value) ? value : null;

export async function fetchEbayUser(client: EbayApiClient): Promise<EbayUser> {
  // Errors go up raw: withAccount translates them.
  const data: unknown = await client.commerce.identity.getUser();
  const user = (typeof data === 'object' && data !== null ? data : {}) as Record<string, unknown>;
  if (!isFilledString(user.userId)) throw invalidResponse('no user id');
  return {
    userId: user.userId,
    username: optionalString(user.username),
    accountType: optionalString(user.accountType),
    registrationMarketplaceId: optionalString(user.registrationMarketplaceId),
  };
}
