import { type EbayApiClient, invalidResponse } from '../ebayApi';

type Amount = { amount: string; currency: string };

/** An order in the list, in the gateway's own format: buyer username only, no name nor address. */
export interface Order {
  id: string;
  /** ISO 8601, UTC. */
  createdAt: string;
  status: 'TO_SHIP' | 'PARTIALLY_SHIPPED' | 'SHIPPED' | 'CANCELLED';
  buyer: { username: string };
  /** Total paid by the buyer; decimal strings as eBay gives them, never floats. */
  total: Amount;
  items: {
    listingId: string;
    title: string;
    sku: string | null;
    quantity: number;
    price: Amount;
  }[];
}

/** Filters already validated (orderService schemas): `since` is an ISO 8601 date in the past. */
export interface OrderQuery {
  status?: 'to_ship' | 'shipped';
  since?: string;
  page: number;
  pageSize: number;
}

interface EbayAmount {
  value?: string;
  currency?: string;
}

interface EbayOrder {
  orderId?: string;
  creationDate?: string;
  orderFulfillmentStatus?: string;
  cancelStatus?: { cancelState?: string };
  buyer?: { username?: string };
  pricingSummary?: { total?: EbayAmount };
  lineItems?: {
    legacyItemId?: string;
    title?: string;
    sku?: string;
    quantity?: number;
    lineItemCost?: EbayAmount;
  }[];
}

const FULFILLMENT_FILTERS: Record<NonNullable<OrderQuery['status']>, string> = {
  to_ship: 'orderfulfillmentstatus:{NOT_STARTED|IN_PROGRESS}',
  shipped: 'orderfulfillmentstatus:{FULFILLED}',
};

const FULFILLMENT_STATUSES: Partial<Record<string, Order['status']>> = {
  NOT_STARTED: 'TO_SHIP',
  IN_PROGRESS: 'PARTIALLY_SHIPPED',
  FULFILLED: 'SHIPPED',
};

// Built from validated values only: a fixed string per status, a re-serialized date.
const filterOf = ({ status, since }: OrderQuery): string | undefined => {
  const parts = [
    since === undefined ? undefined : `creationdate:[${new Date(since).toISOString()}..]`,
    status === undefined ? undefined : FULFILLMENT_FILTERS[status],
  ].filter((part) => part !== undefined);
  return parts.length > 0 ? parts.join(',') : undefined;
};

const required = (value: string | undefined, what: string): string => {
  if (typeof value !== 'string' || value === '') throw invalidResponse(`order without ${what}`);
  return value;
};

const amountOf = (amount: EbayAmount | undefined, what: string): Amount => ({
  amount: required(amount?.value, what),
  currency: required(amount?.currency, `${what} currency`),
});

const dateOf = (value: string | undefined): string => {
  const date = new Date(required(value, 'creation date'));
  if (Number.isNaN(date.getTime())) throw invalidResponse('order creation date invalid');
  return date.toISOString();
};

const quantityOf = (value: number | undefined): number => {
  if (!Number.isInteger(value)) throw invalidResponse('order quantity invalid');
  return value as number;
};

const statusOf = (order: EbayOrder): Order['status'] => {
  if (order.cancelStatus?.cancelState === 'CANCELED') return 'CANCELLED';
  const status = FULFILLMENT_STATUSES[required(order.orderFulfillmentStatus, 'status')];
  if (!status) throw invalidResponse('order status unknown');
  return status;
};

/** Missing required fields reject the whole answer: an Order never holds placeholders. */
const toOrder = (order: EbayOrder): Order => ({
  id: required(order.orderId, 'id'),
  createdAt: dateOf(order.creationDate),
  status: statusOf(order),
  buyer: { username: required(order.buyer?.username, 'buyer username') },
  total: amountOf(order.pricingSummary?.total, 'total'),
  items: (order.lineItems ?? []).map((item) => ({
    listingId: required(item.legacyItemId, 'listing id'),
    title: required(item.title, 'title'),
    sku: item.sku ?? null,
    quantity: quantityOf(item.quantity),
    price: amountOf(item.lineItemCost, 'price'),
  })),
});

/**
 * Orders of the client's seller (Sell Fulfillment getOrders), one page. Without `since`, eBay
 * only returns the orders of the last 90 days.
 */
export async function fetchOrders(
  client: EbayApiClient,
  query: OrderQuery,
): Promise<{ items: Order[]; total: number }> {
  // Errors go up raw: withAccount translates them (a 401 forces one refresh and a replay).
  const data: { orders?: EbayOrder[]; total?: number } = await client.sell.fulfillment.getOrders({
    filter: filterOf(query),
    limit: query.pageSize,
    offset: (query.page - 1) * query.pageSize,
  });
  if (!Number.isInteger(data.total)) throw invalidResponse('orders without total');
  return { items: (data.orders ?? []).map(toOrder), total: data.total as number };
}
