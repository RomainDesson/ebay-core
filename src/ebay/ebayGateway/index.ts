import type { EbayConfig } from '../../config/env';
import { fetchEbayUser, invalidResponse } from '../ebayApi';
import type { EbayClientFactory } from '../ebayClient';
import { fromEbayError } from '../ebayErrors';

/** Identity of the seller behind an account, in the gateway's own format. */
export interface SellerIdentity {
  accountId: string;
  ebayUserId: string;
  username: string;
  /** INDIVIDUAL or BUSINESS, as eBay reports it. */
  accountType: string | null;
  registrationMarketplaceId: string | null;
}

/** eBay operations per account, returning gateway types (never raw eBay JSON, except legacy). */
export interface EbayGateway extends EbayClientFactory {
  getSellerIdentity(accountId: string): Promise<SellerIdentity>;
  /** Legacy single-account route: raw eBay answer, replaced in phase 4. */
  getActiveListings(accountId: string): Promise<unknown>;
}

export interface EbayGatewayDependencies {
  clients: EbayClientFactory;
  config: EbayConfig;
}

export function createEbayGateway({ clients, config }: EbayGatewayDependencies): EbayGateway {
  const apiBaseUrl = config.sandbox ? 'https://api.sandbox.ebay.com' : 'https://api.ebay.com';

  return {
    forAccount: (accountId) => clients.forAccount(accountId),

    async getSellerIdentity(accountId) {
      const user = await fetchEbayUser(await clients.forAccount(accountId));
      if (user.username === null) throw invalidResponse('no username');
      return {
        accountId,
        ebayUserId: user.userId,
        username: user.username,
        accountType: user.accountType,
        registrationMarketplaceId: user.registrationMarketplaceId,
      };
    },

    async getActiveListings(accountId) {
      const client = await clients.forAccount(accountId);
      try {
        const response = await client.req.get(`${apiBaseUrl}/sell/marketplace/v1/item`, {
          headers: {
            Authorization: `Bearer ${client.OAuth2.getUserAccessToken()}`,
            'Content-Type': 'application/json',
            'X-EBAY-C-MARKETPLACE-ID': String(client.config.marketplaceId),
          },
          params: { limit: 100, offset: 0, filter: 'status:{ACTIVE}' },
        });
        return response.data;
      } catch (error) {
        throw fromEbayError(error);
      }
    },
  };
}
