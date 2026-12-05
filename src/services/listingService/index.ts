import type { EbayGateway, Listing } from '../../ebay';
import { AppError } from '../../errors';
import { parseAccountId, parseWith } from '../../validation';
import type { Page } from '../pagination';
import { itemIdSchema, listListingsQuerySchema } from './schemas';

export interface ListingServiceDependencies {
  ebay: Pick<EbayGateway, 'listActiveListings' | 'getListing'>;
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
}
