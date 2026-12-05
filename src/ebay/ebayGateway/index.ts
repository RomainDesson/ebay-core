import { type EbayUser, fetchEbayUser, invalidResponse } from '../ebayApi';
import type { EbayClientFactory } from '../ebayClient';
import {
  fetchActiveListings,
  fetchListing,
  type Listing,
  type ListingPagination,
} from '../ebayListings';
import {
  fetchOrder,
  fetchOrders,
  type Order,
  type OrderDetails,
  type OrderQuery,
} from '../ebayOrders';
import { FULFILLMENT_SCOPE } from '../scopes';

export type { Listing } from '../ebayListings';
export type { Order, OrderDetails, OrderQuery } from '../ebayOrders';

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
  /** A listing of the account's seller; NOT_FOUND when unknown or another seller's. */
  getListing(accountId: string, itemId: string): Promise<Listing>;
  /** Orders of the account's seller, one page; EBAY_AUTH_REQUIRED without sell.fulfillment. */
  listOrders(accountId: string, query: OrderQuery): Promise<{ items: Order[]; total: number }>;
  /** An order of the account's seller, with its shipping address; NOT_FOUND when unknown. */
  getOrder(accountId: string, orderId: string): Promise<OrderDetails>;
}

export interface EbayGatewayDependencies {
  clients: EbayClientFactory;
}

const usernameOf = (user: EbayUser): string => {
  if (user.username === null) throw invalidResponse('no username');
  return user.username;
};

export function createEbayGateway({ clients }: EbayGatewayDependencies): EbayGateway {
  return {
    forAccount: clients.forAccount,
    withAccount: clients.withAccount,

    async getSellerIdentity(accountId) {
      const user = await clients.withAccount(accountId, fetchEbayUser);
      return {
        accountId,
        ebayUserId: user.userId,
        username: usernameOf(user),
        accountType: user.accountType,
        registrationMarketplaceId: user.registrationMarketplaceId,
      };
    },

    async listActiveListings(accountId, pagination) {
      return clients.withAccount(accountId, (client) => fetchActiveListings(client, pagination));
    },

    async getListing(accountId, itemId) {
      return clients.withAccount(accountId, (client) =>
        fetchListing(client, itemId, async () => usernameOf(await fetchEbayUser(client))),
      );
    },

    async listOrders(accountId, query) {
      return clients.withAccount(accountId, (client) => fetchOrders(client, query), {
        requiredScopes: [FULFILLMENT_SCOPE],
      });
    },

    async getOrder(accountId, orderId) {
      return clients.withAccount(accountId, (client) => fetchOrder(client, orderId), {
        requiredScopes: [FULFILLMENT_SCOPE],
      });
    },
  };
}
