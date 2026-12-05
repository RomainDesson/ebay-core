import type { EbayGateway, Listing } from '../../ebay';
import { AppError } from '../../errors';
import { parseAccountId, parseWith } from '../../validation';
import type { Page } from '../pagination';
import {
  END_REASONS,
  endListingSchema,
  itemIdSchema,
  listListingsQuerySchema,
  MAX_PRICE,
  MAX_QUANTITY,
  updateListingSchema,
} from './schemas';

export interface ListingServiceDependencies {
  ebay: Pick<EbayGateway, 'listActiveListings' | 'getListing' | 'reviseListing' | 'endListing'>;
}

/** Listing use cases, per account; eBay is called on each request (no cache). */
export class ListingService {
  constructor(private readonly deps: ListingServiceDependencies) {}

  /** NOT_FOUND for a malformed id, VALIDATION_ERROR for an invalid query; no eBay call then. */
  async listListings(accountId: string, query: unknown): Promise<Page<Listing>> {
    parseAccountId(accountId);
    const { page, pageSize } = parseWith(
      listListingsQuerySchema,
      query,
      'Invalid query: status must be "active", page an integer from 1, pageSize an integer from 1 to 100',
    );
    const { items, total } = await this.deps.ebay.listActiveListings(accountId, { page, pageSize });
    return { items, page, pageSize, total };
  }

  /** NOT_FOUND for a malformed account or item id, without calling eBay. */
  async getListing(accountId: string, itemId: string): Promise<Listing> {
    parseAccountId(accountId);
    if (!itemIdSchema.safeParse(itemId).success) {
      throw new AppError('NOT_FOUND', 'Listing not found');
    }
    return this.deps.ebay.getListing(accountId, itemId);
  }

  /** Price and/or quantity in one eBay write, then read again; bad input fails before any call. */
  async updateListing(accountId: string, itemId: string, body: unknown): Promise<Listing> {
    parseAccountId(accountId);
    if (!itemIdSchema.safeParse(itemId).success) {
      throw new AppError('NOT_FOUND', 'Listing not found');
    }
    const revision = parseWith(
      updateListingSchema,
      body,
      `Invalid body: price (a decimal string above 0 and at most ${MAX_PRICE}, with at most 2 decimals) and/or quantityAvailable (an integer from 0 to ${MAX_QUANTITY}), and nothing else`,
    );
    return this.deps.ebay.reviseListing(accountId, itemId, revision);
  }

  /** Ends a listing early, then reads it again; an ended one is returned without any write. */
  async endListing(accountId: string, itemId: string, body: unknown): Promise<Listing> {
    parseAccountId(accountId);
    if (!itemIdSchema.safeParse(itemId).success) {
      throw new AppError('NOT_FOUND', 'Listing not found');
    }
    const { reason } = parseWith(
      endListingSchema,
      body,
      `Invalid body: reason must be one of ${END_REASONS.join(', ')}, and nothing else`,
    );
    return this.deps.ebay.endListing(accountId, itemId, reason);
  }
}
