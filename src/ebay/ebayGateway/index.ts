import { fetchEbayUser, invalidResponse } from '../ebayApi';
import type { EbayClientFactory } from '../ebayClient';
import { fetchActiveListings, type Listing, type ListingPagination } from '../ebayListings';

export type { Listing } from '../ebayListings';

/** Identity of the seller behind an account, in the gateway's own format. */
export interface SellerIdentity {
  accountId: string;
  ebayUserId: string;
  username: string;
  /** INDIVIDUAL or BUSINESS, as eBay reports it. */
  accountType: string | null;
  registrationMarketplaceId: string | null;
}

/** eBay operations per account, returning gateway types (never raw eBay JSON). */
export interface EbayGateway extends EbayClientFactory {
  getSellerIdentity(accountId: string): Promise<SellerIdentity>;
  listActiveListings(
    accountId: string,
    pagination: ListingPagination,
  ): Promise<{ items: Listing[]; total: number }>;
}

export interface EbayGatewayDependencies {
  clients: EbayClientFactory;
}

export function createEbayGateway({ clients }: EbayGatewayDependencies): EbayGateway {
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

    async listActiveListings(accountId, pagination) {
      return fetchActiveListings(await clients.forAccount(accountId), pagination);
    },
  };
}
