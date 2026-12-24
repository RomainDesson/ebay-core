import type { EbayGateway, ListingContent, ListingDetails, ListingValidation } from '../../ebay';
import { parseAccountId, parseId, parseWith } from '../../validation';
import type { IdempotencyGuard } from '../idempotency';
import type { Page } from '../pagination';
import {
  END_REASONS,
  ENDED_SINCE_DEFAULT_MS,
  endListingSchema,
  getListingQuerySchema,
  itemIdSchema,
  listListingsQuerySchema,
  MAX_PRICE,
  MAX_QUANTITY,
  MAX_TITLE_LENGTH,
  skuSchema,
  updateListingSchema,
  validateListingSchema,
} from './schemas';

const INVALID_REVISION = `Invalid body: price (a decimal string above 0 and at most ${MAX_PRICE}, with at most 2 decimals) and/or quantityAvailable (an integer from 0 to ${MAX_QUANTITY}), and nothing else`;

const INVALID_VALIDATION = `Invalid body: source (accountId and itemId), title (1 to ${MAX_TITLE_LENGTH} characters), price (a decimal string above 0 and at most ${MAX_PRICE}, with at most 2 decimals) and quantityAvailable (an integer from 1 to ${MAX_QUANTITY}), and nothing else`;

export interface ListingServiceDependencies {
  ebay: Pick<
    EbayGateway,
    | 'listActiveListings'
    | 'listEndedListings'
    | 'getListing'
    | 'getListingContent'
    | 'reviseListing'
    | 'reviseVariation'
    | 'endListing'
    | 'validateListing'
  >;
  idempotency: Pick<IdempotencyGuard, 'run'>;
}

/** Listing use cases, per account; eBay is called on each request (no cache). */
export class ListingService {
  constructor(private readonly deps: ListingServiceDependencies) {}

  /** NOT_FOUND for a malformed id, VALIDATION_ERROR for an invalid query; no eBay call then. */
  async listListings(accountId: string, query: unknown): Promise<Page<ListingDetails>> {
    parseAccountId(accountId);
    const { status, q, endedSince, page, pageSize } = parseWith(
      listListingsQuerySchema,
      query,
      'Invalid query: status must be "active" or "ended", q a text of 1 to 80 characters, endedSince (status=ended only) an ISO 8601 UTC date at most 90 days back and not in the future, page an integer from 1, pageSize an integer from 1 to 100',
    );
    const listingQuery = { page, pageSize, ...(q === undefined ? {} : { q }) };
    const { items, total } =
      status === 'ended'
        ? await this.deps.ebay.listEndedListings(accountId, {
            ...listingQuery,
            endedSince: new Date(
              endedSince === undefined
                ? Date.now() - ENDED_SINCE_DEFAULT_MS
                : Date.parse(endedSince),
            ).toISOString(),
          })
        : await this.deps.ebay.listActiveListings(accountId, listingQuery);
    return { items, page, pageSize, total };
  }

  /**
   * The listing detail, with its content; NOT_FOUND for a malformed account or item id,
   * VALIDATION_ERROR for an invalid query; no eBay call then.
   */
  async getListing(accountId: string, itemId: string, query: unknown): Promise<ListingContent> {
    parseAccountId(accountId);
    parseId(itemIdSchema, itemId, 'Listing not found');
    const { include } = parseWith(
      getListingQuerySchema,
      query,
      'Invalid query: include must be "compatibilities", "details" or both separated by a comma, and nothing else',
    );
    const included = include?.split(',') ?? [];
    return this.deps.ebay.getListingContent(accountId, itemId, {
      includeCompatibilities: included.includes('compatibilities'),
      includeDetails: included.includes('details'),
    });
  }

  /**
   * Price and/or quantity in one eBay write, then read again; bad input fails before any call.
   * With an Idempotency-Key, a retry after success reads the listing again instead of writing.
   */
  async updateListing(
    accountId: string,
    itemId: string,
    body: unknown,
    idempotencyKey?: string,
  ): Promise<ListingDetails> {
    parseAccountId(accountId);
    parseId(itemIdSchema, itemId, 'Listing not found');
    const revision = parseWith(updateListingSchema, body, INVALID_REVISION);
    return this.deps.idempotency.run(
      {
        accountId,
        key: idempotencyKey,
        route: `PATCH /accounts/${accountId}/listings/${itemId}`,
        body,
      },
      (onWritten) => this.deps.ebay.reviseListing(accountId, itemId, revision, onWritten),
      () => this.deps.ebay.getListing(accountId, itemId),
    );
  }

  /** One variation (by SKU) in one eBay write, then read again; same Idempotency-Key rules. */
  async updateVariation(
    accountId: string,
    itemId: string,
    sku: string,
    body: unknown,
    idempotencyKey?: string,
  ): Promise<ListingDetails> {
    parseAccountId(accountId);
    parseId(itemIdSchema, itemId, 'Listing not found');
    parseId(skuSchema, sku, 'Variation not found');
    const revision = parseWith(updateListingSchema, body, INVALID_REVISION);
    return this.deps.idempotency.run(
      {
        accountId,
        key: idempotencyKey,
        route: `PATCH /accounts/${accountId}/listings/${itemId}/variations/${sku}`,
        body,
      },
      (onWritten) => this.deps.ebay.reviseVariation(accountId, itemId, sku, revision, onWritten),
      () => this.deps.ebay.getListing(accountId, itemId),
    );
  }

  /** Ends a listing early, then reads it again; an ended one is returned without any write. */
  async endListing(accountId: string, itemId: string, body: unknown): Promise<ListingDetails> {
    parseAccountId(accountId);
    parseId(itemIdSchema, itemId, 'Listing not found');
    const { reason } = parseWith(
      endListingSchema,
      body,
      `Invalid body: reason must be one of ${END_REASONS.join(', ')}, and nothing else`,
    );
    return this.deps.ebay.endListing(accountId, itemId, reason);
  }

  /** eBay checks a listing before its creation, for `accountId`; nothing is published nor replayed. */
  async validateListing(accountId: string, body: unknown): Promise<ListingValidation> {
    parseAccountId(accountId);
    return this.deps.ebay.validateListing(
      accountId,
      parseWith(validateListingSchema, body, INVALID_VALIDATION),
    );
  }
}
