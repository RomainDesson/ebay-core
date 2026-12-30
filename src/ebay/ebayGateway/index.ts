import type {
  Conversation,
  ConversationDetails,
  Feedback,
  ListingContent,
  ListingDetails,
  ListingValidation,
  Order,
  OrderDetails,
  OrderListDetails,
  SellerIdentity,
} from '../../contract';
import { AppError, toAppError } from '../../errors';
import { type EbayApiClient, type EbayUser, fetchEbayUser, invalidResponse } from '../ebayApi';
import type { EbayClientFactory, ForAccountOptions } from '../ebayClient';
import {
  type ConversationQuery,
  fetchConversation,
  fetchConversations,
} from '../ebayConversations';
import { type FeedbackQuery, fetchFeedback } from '../ebayFeedback';
import {
  type EndedListingQuery,
  type EndReason,
  endFixedPriceItem,
  fetchActiveListings,
  fetchEndedListings,
  fetchListing,
  fetchListingContent,
  fetchListingSource,
  type ListingContentOptions,
  type ListingQuery,
  type ListingRevision,
  reviseInventoryStatus,
} from '../ebayListings';
import { sendBuyerMessage } from '../ebayMessages';
import {
  createShippingFulfillment,
  fetchBuyerUsername,
  fetchLinesToShip,
  fetchOrder,
  fetchOrderSummary,
  fetchOrders,
  type OrderQuery,
  type Shipment,
} from '../ebayOrders';
import { type BusinessPolicies, fetchBusinessPolicies } from '../ebayPolicies';
import {
  buildCreateListingInput,
  type ListingRequest,
  requiredPolicyNames,
} from '../listingValidation';
import { sendValidation } from '../listingValidation/sendValidation';
import {
  ACCOUNT_READ_SCOPE,
  FULFILLMENT_SCOPE,
  INVENTORY_READ_SCOPE,
  INVENTORY_SCOPE,
  LISTING_SCOPE,
  MESSAGE_SCOPE,
} from '../scopes';

export type {
  Conversation,
  ConversationDetails,
  Feedback,
  Listing,
  ListingContent,
  ListingDetails,
  ListingValidation,
  ListingVariation,
  Order,
  OrderDetails,
  OrderListDetails,
  SellerIdentity,
} from '../../contract';
export type { ConversationQuery } from '../ebayConversations';
export type { FeedbackQuery } from '../ebayFeedback';
export type { ListingContentOptions } from '../ebayListings';
export type { OrderQuery, Shipment } from '../ebayOrders';

/** eBay operations per account, returning gateway types (never raw eBay JSON). */
export interface EbayGateway {
  getSellerIdentity(accountId: string): Promise<SellerIdentity>;
  /** Active listings, one page; with `q`, a search over every page (title or exact SKU). */
  listActiveListings(
    accountId: string,
    query: ListingQuery,
  ): Promise<{ items: ListingDetails[]; total: number }>;
  /** Listings ended since `endedSince`, sold or not; same `q` search as the active ones. */
  listEndedListings(
    accountId: string,
    query: EndedListingQuery,
  ): Promise<{ items: ListingDetails[]; total: number }>;
  /** A listing of the account's seller, with its variations; NOT_FOUND when unknown or another seller's. */
  getListing(accountId: string, itemId: string): Promise<ListingDetails>;
  /** The listing detail: getListing plus description, specifics and, on demand, compatibilities and details. */
  getListingContent(
    accountId: string,
    itemId: string,
    options: ListingContentOptions,
  ): Promise<ListingContent>;
  /**
   * Changes a listing of the account's seller, then reads it again. Ownership is checked first
   * (NOT_FOUND), an ended listing is LISTING_ENDED; the write itself is never replayed.
   * `onWritten` runs once eBay accepted the write, before the read: any later error is not a refusal.
   */
  reviseListing(
    accountId: string,
    itemId: string,
    revision: ListingRevision,
    onWritten?: () => void,
  ): Promise<ListingDetails>;
  /**
   * Changes one variation (by SKU) of a listing of the account's seller, then reads it again:
   * same checks as reviseListing, an unknown SKU is NOT_FOUND; never replayed.
   */
  reviseVariation(
    accountId: string,
    itemId: string,
    sku: string,
    revision: ListingRevision,
    onWritten?: () => void,
  ): Promise<ListingDetails>;
  /**
   * Ends a listing of the account's seller, then reads it again. Ownership is checked first
   * (NOT_FOUND); an already ended listing is returned as is, without any write.
   */
  endListing(accountId: string, itemId: string, reason: EndReason): Promise<ListingDetails>;
  /**
   * Orders of the account's seller, one page (detail format with include=details, shippedAt null, no shipments);
   * EBAY_AUTH_REQUIRED without sell.fulfillment.
   */
  listOrders(
    accountId: string,
    query: OrderQuery,
  ): Promise<{ items: Order[] | OrderListDetails[]; total: number }>;
  /** An order of the account's seller, with its shipping address; NOT_FOUND when unknown. */
  getOrder(accountId: string, orderId: string): Promise<OrderDetails>;
  /** The same order without its address: the format of shipOrder's response. */
  getOrderSummary(accountId: string, orderId: string): Promise<Order>;
  /**
   * Ships every line of an order of the account's seller not shipped yet, then reads it again
   * (without address). NOT_FOUND / ORDER_NOT_SHIPPABLE before any write; never replayed.
   * `onWritten`: same as reviseListing.
   */
  shipOrder(
    accountId: string,
    orderId: string,
    shipment: Shipment,
    onWritten?: () => void,
  ): Promise<Order>;
  /**
   * Username of the buyer of an order of the account's seller, to write to; NOT_FOUND when
   * unknown. EBAY_SCOPE_MISSING unless the account can also send, before any read.
   */
  getOrderRecipient(accountId: string, orderId: string): Promise<string>;
  /**
   * Sends one message, never replayed. Once the send is attempted, only EBAY_REQUEST_REJECTED
   * (not sent) or MESSAGE_DELIVERY_UNKNOWN; any other error means that nothing was sent.
   * `startedAt`: performance.now() at the start of the request; 20 s later, nothing is sent.
   */
  sendMessage(accountId: string, username: string, text: string, startedAt: number): Promise<void>;
  /**
   * Conversations of the account's seller with other members, one page, with their last message (left out
   * when it lacks the seller's current username);
   * EBAY_SCOPE_MISSING without commerce.message.
   */
  listConversations(
    accountId: string,
    query: ConversationQuery,
  ): Promise<{ items: Conversation[]; total: number }>;
  /**
   * Every message of one conversation, oldest first; NOT_FOUND when unknown, another seller's or
   * from eBay, CONVERSATION_TOO_LARGE above 500 messages. Same scope.
   */
  getConversation(accountId: string, conversationId: string): Promise<ConversationDetails>;
  /** Feedback received by the account's seller, newest first, with the order id of each line; no scope needed. */
  listFeedback(
    accountId: string,
    query: FeedbackQuery,
  ): Promise<{ items: Feedback[]; total: number }>;
  /**
   * eBay checks a listing before its creation on `accountId`, built from an active listing of the
   * source account; nothing is published and the request is never replayed. Every refusal of the
   * gateway comes before that request; `details.account` tells which account an error is about.
   */
  validateListing(accountId: string, listing: ListingToValidate): Promise<ListingValidation>;
}

export type ListingToValidate = Pick<ListingRequest, 'title' | 'price' | 'quantityAvailable'> & {
  source: { accountId: string; itemId: string };
};

export interface EbayGatewayDependencies {
  clients: EbayClientFactory;
}

const usernameOf = (user: EbayUser): string => {
  if (user.username === null) throw invalidResponse('no username');
  return user.username;
};

/** The seller's username, read live: Trading and Fulfillment name the seller by it. */
const sellerUsernameOf = (client: EbayApiClient) => async () =>
  usernameOf(await fetchEbayUser(client));

/**
 * The re-read that answers a write eBay has accepted: whatever its error, the write is done, so
 * the client gets a status-unknown EBAY_API_ERROR (cause kept for the logs), never a refusal code.
 */
const readAfterWrite = async <T>(read: () => Promise<T>): Promise<T> => {
  try {
    return await read();
  } catch (error) {
    throw new AppError('EBAY_API_ERROR', 'eBay accepted the write, but reading the result failed', {
      cause: error,
    });
  }
};

/** Two accounts in one call: `details.account` tells the client which one the error is about. */
const namingAccount = async <T>(account: 'source' | 'target', run: () => Promise<T>) => {
  try {
    return await run();
  } catch (error) {
    const { code, message, cause, details } = toAppError(error);
    throw new AppError(code, message, { cause, details: { ...Object(details), account } });
  }
};

/** What reading the messages of an account needs. */
const MESSAGE_READ_SCOPES: ForAccountOptions = {
  requiredScopes: [MESSAGE_SCOPE],
  missingScopeCode: 'EBAY_SCOPE_MISSING',
};

/** What a listing request needs on the account it is checked for. */
const LISTING_REQUEST_SCOPES: ForAccountOptions = {
  requiredScopes: [LISTING_SCOPE, ACCOUNT_READ_SCOPE],
  missingScopeCode: 'EBAY_SCOPE_MISSING',
};

export function createEbayGateway({ clients }: EbayGatewayDependencies): EbayGateway {
  const getListing = (accountId: string, itemId: string) =>
    clients.withAccount(
      accountId,
      (client) => fetchListing(client, itemId, sellerUsernameOf(client)),
      { requiredScopes: [INVENTORY_READ_SCOPE] },
    );

  const getOrderSummary = (accountId: string, orderId: string) =>
    clients.withAccount(
      accountId,
      (client) => fetchOrderSummary(client, orderId, sellerUsernameOf(client)),
      { requiredScopes: [FULFILLMENT_SCOPE] },
    );

  const findBusinessPolicies = (accountId: string, names: BusinessPolicies) =>
    clients.withAccount(
      accountId,
      (client) => fetchBusinessPolicies(client, names),
      LISTING_REQUEST_SCOPES,
    );

  /** Read before any write: ownership (NOT_FOUND) and status (LISTING_ENDED). */
  const changeableListing = async (accountId: string, itemId: string) => {
    const listing = await getListing(accountId, itemId);
    if (listing.status === 'ENDED') {
      throw new AppError('LISTING_ENDED', 'The listing has ended and cannot be changed');
    }
    return listing;
  };

  /** One ReviseInventoryStatus, never replayed, then the listing read again. */
  const revise = async (
    accountId: string,
    itemId: string,
    revision: ListingRevision,
    onWritten: (() => void) | undefined,
    sku?: string,
  ) => {
    await clients.withAccount(
      accountId,
      (client) => reviseInventoryStatus(client, itemId, revision, sku),
      { requiredScopes: [INVENTORY_SCOPE], write: true },
    );
    onWritten?.();
    return readAfterWrite(() => getListing(accountId, itemId));
  };

  return {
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

    async listActiveListings(accountId, query) {
      return clients.withAccount(accountId, (client) => fetchActiveListings(client, query), {
        requiredScopes: [INVENTORY_READ_SCOPE],
      });
    },

    async listEndedListings(accountId, query) {
      return clients.withAccount(accountId, (client) => fetchEndedListings(client, query), {
        requiredScopes: [INVENTORY_READ_SCOPE],
      });
    },

    getListing,

    async getListingContent(accountId, itemId, options) {
      return clients.withAccount(
        accountId,
        (client) => fetchListingContent(client, itemId, sellerUsernameOf(client), options),
        { requiredScopes: [INVENTORY_READ_SCOPE] },
      );
    },

    async reviseListing(accountId, itemId, revision, onWritten) {
      const listing = await changeableListing(accountId, itemId);
      // ReviseInventoryStatus needs the SKU of a variation: changed one at a time (reviseVariation).
      if (listing.hasVariations) {
        throw new AppError(
          'LISTING_HAS_VARIATIONS',
          'Listings with variations are changed one variation at a time',
        );
      }
      return revise(accountId, itemId, revision, onWritten);
    },

    async reviseVariation(accountId, itemId, sku, revision, onWritten) {
      const listing = await changeableListing(accountId, itemId);
      if (!listing.variations.some((variation) => variation.sku === sku)) {
        throw new AppError('NOT_FOUND', 'Variation not found');
      }
      return revise(accountId, itemId, revision, onWritten, sku);
    },

    async endListing(accountId, itemId, reason) {
      const listing = await getListing(accountId, itemId);
      // Already ended: nothing to write, so a client may safely send it again.
      if (listing.status === 'ENDED') return listing;
      await clients.withAccount(accountId, (client) => endFixedPriceItem(client, itemId, reason), {
        requiredScopes: [INVENTORY_SCOPE],
        write: true,
      });
      return readAfterWrite(() => getListing(accountId, itemId));
    },

    async listOrders(accountId, query) {
      return clients.withAccount(
        accountId,
        (client) => fetchOrders(client, query, sellerUsernameOf(client)),
        {
          requiredScopes: [FULFILLMENT_SCOPE],
        },
      );
    },

    async getOrder(accountId, orderId) {
      return clients.withAccount(
        accountId,
        (client) => fetchOrder(client, orderId, sellerUsernameOf(client)),
        {
          requiredScopes: [FULFILLMENT_SCOPE],
        },
      );
    },

    getOrderSummary,

    async shipOrder(accountId, orderId, shipment, onWritten) {
      const scopes = { requiredScopes: [FULFILLMENT_SCOPE] };
      const lines = await clients.withAccount(
        accountId,
        (client) => fetchLinesToShip(client, orderId, sellerUsernameOf(client)),
        scopes,
      );
      await clients.withAccount(
        accountId,
        (client) => createShippingFulfillment(client, orderId, lines, shipment),
        { ...scopes, write: true },
      );
      onWritten?.();
      return readAfterWrite(() => getOrderSummary(accountId, orderId));
    },

    async getOrderRecipient(accountId, orderId) {
      return clients.withAccount(
        accountId,
        (client) => fetchBuyerUsername(client, orderId, sellerUsernameOf(client)),
        {
          requiredScopes: [FULFILLMENT_SCOPE, MESSAGE_SCOPE],
          missingScopeCode: 'EBAY_SCOPE_MISSING',
        },
      );
    },

    async sendMessage(accountId, username, text, startedAt) {
      await clients.withAccount(
        accountId,
        (client) => sendBuyerMessage(client, username, text, startedAt),
        {
          requiredScopes: [MESSAGE_SCOPE],
          missingScopeCode: 'EBAY_SCOPE_MISSING',
          write: true,
        },
      );
    },

    async listConversations(accountId, query) {
      return clients.withAccount(
        accountId,
        (client) => fetchConversations(client, query, sellerUsernameOf(client)),
        MESSAGE_READ_SCOPES,
      );
    },

    async getConversation(accountId, conversationId) {
      return clients.withAccount(
        accountId,
        (client) => fetchConversation(client, conversationId, sellerUsernameOf(client)),
        MESSAGE_READ_SCOPES,
      );
    },

    async listFeedback(accountId, query) {
      return clients.withAccount(accountId, (client) => fetchFeedback(client, query));
    },

    async validateListing(accountId, { source: { accountId: sourceId, itemId }, ...changes }) {
      const { source, policyNames } = await namingAccount('source', async () => {
        const listing = await clients.withAccount(
          sourceId,
          (client) => fetchListingSource(client, itemId, sellerUsernameOf(client)),
          { requiredScopes: [INVENTORY_READ_SCOPE] },
        );
        return { source: listing, policyNames: requiredPolicyNames(listing) };
      });
      return namingAccount('target', async () => {
        const policyIds = await findBusinessPolicies(accountId, policyNames);
        return clients.withAccount(
          accountId,
          async (client) => {
            const marketplaceId = client.config.marketplaceId as string;
            const { input, omitted } = buildCreateListingInput(source, {
              ...changes,
              marketplaceId,
              policyIds,
            });
            return { ...(await sendValidation(client, input)), omitted };
          },
          { ...LISTING_REQUEST_SCOPES, write: true },
        );
      });
    },
  };
}
