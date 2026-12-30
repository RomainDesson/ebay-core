import type {
  Conversation,
  ConversationDetails,
  EbayGateway,
  Order,
  OrderDetails,
  OrderListDetails,
} from '../../ebay';
import { parseAccountId, parseId, parseWith } from '../../validation';
import type { IdempotencyGuard } from '../idempotency';
import type { Page } from '../pagination';
import {
  conversationIdSchema,
  listConversationsQuerySchema,
  listOrdersQuerySchema,
  orderIdSchema,
  shipOrderSchema,
} from './schemas';

export interface OrderServiceDependencies {
  ebay: Pick<
    EbayGateway,
    | 'listOrders'
    | 'getOrder'
    | 'getOrderSummary'
    | 'shipOrder'
    | 'listConversations'
    | 'getConversation'
  >;
  idempotency: Pick<IdempotencyGuard, 'run'>;
}

/** Order use cases, per account; eBay is called on each request (no cache). */
export class OrderService {
  constructor(private readonly deps: OrderServiceDependencies) {}

  /**
   * One page of the seller's orders (created in the last 90 days unless `since` or
   * `modifiedSince` is given); with include=details, each in the detail format. NOT_FOUND
   * for a malformed id, VALIDATION_ERROR for an invalid query; no eBay call then.
   */
  async listOrders(accountId: string, query: unknown): Promise<Page<Order | OrderListDetails>> {
    parseAccountId(accountId);
    const { page, pageSize, ...filters } = parseWith(
      listOrdersQuerySchema,
      query,
      'Invalid query: status must be "to_ship" or "shipped", since an ISO 8601 date not in the future, modifiedSince (not with since) an ISO 8601 date at most 90 days back and not in the future, include "details", page an integer from 1, pageSize an integer from 1 to 100',
    );
    const { items, total } = await this.deps.ebay.listOrders(accountId, {
      ...filters,
      page,
      pageSize,
    });
    return { items, page, pageSize, total };
  }

  /** NOT_FOUND for a malformed account or order id, without calling eBay. */
  async getOrder(accountId: string, orderId: string): Promise<OrderDetails> {
    parseAccountId(accountId);
    parseId(orderIdSchema, orderId, 'Order not found');
    return this.deps.ebay.getOrder(accountId, orderId);
  }

  /**
   * Ships the whole order with a tracking number (shippedAt: now by default); bad input first.
   * With an Idempotency-Key, a retry after success reads the order again instead of shipping.
   */
  async shipOrder(
    accountId: string,
    orderId: string,
    body: unknown,
    idempotencyKey?: string,
  ): Promise<Order> {
    parseAccountId(accountId);
    parseId(orderIdSchema, orderId, 'Order not found');
    const { shippedAt, ...shipment } = parseWith(
      shipOrderSchema,
      body,
      'Invalid body: carrier (letters, digits, _ and -), trackingNumber (letters and digits), shippedAt? (ISO 8601 UTC, not in the future), and nothing else',
    );
    return this.deps.idempotency.run(
      {
        accountId,
        key: idempotencyKey,
        route: `POST /accounts/${accountId}/orders/${orderId}/shipping`,
        body,
      },
      (onWritten) =>
        this.deps.ebay.shipOrder(
          accountId,
          orderId,
          { ...shipment, shippedAt: shippedAt ?? new Date().toISOString() },
          onWritten,
        ),
      () => this.deps.ebay.getOrderSummary(accountId, orderId),
    );
  }

  /** One page of the seller's conversations with other members; bad input first, without eBay call. */
  async listConversations(accountId: string, query: unknown): Promise<Page<Conversation>> {
    parseAccountId(accountId);
    const parsed = parseWith(
      listConversationsQuerySchema,
      query,
      'Invalid query: since must be an ISO 8601 date not in the future, page an integer from 1, pageSize an integer from 1 to 50',
    );
    const { items, total } = await this.deps.ebay.listConversations(accountId, parsed);
    return { items, page: parsed.page, pageSize: parsed.pageSize, total };
  }

  /** NOT_FOUND for a malformed account or conversation id, without calling eBay. */
  async getConversation(accountId: string, conversationId: string): Promise<ConversationDetails> {
    parseAccountId(accountId);
    parseId(conversationIdSchema, conversationId, 'Conversation not found');
    return this.deps.ebay.getConversation(accountId, conversationId);
  }
}
