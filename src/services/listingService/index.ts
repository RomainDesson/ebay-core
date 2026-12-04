import type { EbayGateway, Listing } from '../../ebay';
import { AppError } from '../../errors';
import { accountIdSchema } from '../accountService/schemas';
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
    if (!accountIdSchema.safeParse(accountId).success) {
      throw new AppError('NOT_FOUND', 'Account not found');
    }
    const parsed = listListingsQuerySchema.safeParse(query);
    if (!parsed.success) {
      throw new AppError(
        'VALIDATION_ERROR',
        `Invalid query: status must be "active", page an integer from 1, pageSize an integer from 1 to 100`,
      );
    }
    const { page, pageSize } = parsed.data;
    const { items, total } = await this.deps.ebay.listActiveListings(accountId, { page, pageSize });
    return { items, page, pageSize, total };
  }

  /** NOT_FOUND for a malformed account or item id, without calling eBay. */
  async getListing(accountId: string, itemId: string): Promise<Listing> {
    if (!accountIdSchema.safeParse(accountId).success) {
      throw new AppError('NOT_FOUND', 'Account not found');
    }
    if (!itemIdSchema.safeParse(itemId).success) {
      throw new AppError('NOT_FOUND', 'Listing not found');
    }
    return this.deps.ebay.getListing(accountId, itemId);
  }
}
