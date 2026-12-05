import type { EbayGateway, Order } from '../../ebay';
import { parseAccountId, parseWith } from '../../validation';
import type { Page } from '../pagination';
import { listOrdersQuerySchema } from './schemas';

export interface OrderServiceDependencies {
  ebay: Pick<EbayGateway, 'listOrders'>;
}

/** Order use cases, per account; eBay is called on each request (no cache). */
export class OrderService {
  constructor(private readonly deps: OrderServiceDependencies) {}

  /**
   * One page of the seller's orders (last 90 days unless `since` is given). NOT_FOUND for a
   * malformed id, VALIDATION_ERROR for an invalid query; no eBay call then.
   */
  async listOrders(accountId: string, query: unknown): Promise<Page<Order>> {
    parseAccountId(accountId);
    const { page, pageSize, ...filters } = parseWith(
      listOrdersQuerySchema,
      query,
      'Invalid query: status must be "to_ship" or "shipped", since an ISO 8601 date not in the future, page an integer from 1, pageSize an integer from 1 to 100',
    );
    const { items, total } = await this.deps.ebay.listOrders(accountId, {
      ...filters,
      page,
      pageSize,
    });
    return { items, page, pageSize, total };
  }
}
