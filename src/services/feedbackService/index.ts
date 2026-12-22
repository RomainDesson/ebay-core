import type { EbayGateway, Feedback } from '../../ebay';
import { parseAccountId, parseWith } from '../../validation';
import type { Page } from '../pagination';
import { listFeedbackQuerySchema } from './schemas';

export type FeedbackServiceDependencies = {
  ebay: Pick<EbayGateway, 'listFeedback'>;
};

/** Feedback received by the seller, per account; eBay is called on each request (no cache). */
export class FeedbackService {
  constructor(private readonly deps: FeedbackServiceDependencies) {}

  /**
   * One page of the feedback received by the seller, newest first. NOT_FOUND for a malformed id,
   * VALIDATION_ERROR for an invalid query; no eBay call then.
   */
  async listFeedback(accountId: string, query: unknown): Promise<Page<Feedback>> {
    parseAccountId(accountId);
    const { page, pageSize, type, since } = parseWith(
      listFeedbackQuerySchema,
      query,
      'Invalid query: type must be "positive", "neutral" or "negative", since an ISO 8601 date not in the future, page an integer from 1, pageSize an integer from 1 to 100, and nothing else',
    );
    const { items, total } = await this.deps.ebay.listFeedback(accountId, {
      page,
      pageSize,
      type,
      since,
    });
    return { items, page, pageSize, total };
  }
}
