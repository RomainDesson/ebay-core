import { AppError } from '../../errors';
import { decimalAmount, type EbayApiClient, invalidResponse, required } from '../ebayApi';
import { ebayStatusOf } from '../ebayErrors';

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
    /** eBay's lineItemCost: price of the line, quantity included. */
    lineTotal: Amount;
  }[];
}

/** Shipping address of an order; any field eBay leaves out is null. Never phone nor email. */
export interface ShipTo {
  fullName: string | null;
  addressLine1: string | null;
  addressLine2: string | null;
  city: string | null;
  postalCode: string | null;
  stateOrProvince: string | null;
  countryCode: string | null;
}

/** One order with its shipping address: only the detail exposes the buyer's name and address. */
export interface OrderDetails extends Order {
  /** null when eBay sends no shipping address at all. */
  shipTo: ShipTo | null;
}

/** A shipment of a whole order, already validated (orderService schemas). */
export interface Shipment {
  /** eBay shippingCarrierCode. */
  carrier: string;
  trackingNumber: string;
  /** ISO 8601, UTC. */
  shippedAt: string;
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
  /** The seller's eBay user id, i.e. its username. */
  sellerId?: string;
  creationDate?: string;
  orderFulfillmentStatus?: string;
  cancelStatus?: { cancelState?: string };
  buyer?: { username?: string };
  pricingSummary?: { total?: EbayAmount };
  lineItems?: {
    lineItemId?: string;
    /** NOT_STARTED, IN_PROGRESS or FULFILLED. */
    lineItemFulfillmentStatus?: string;
    legacyItemId?: string;
    title?: string;
    sku?: string;
    quantity?: number;
    lineItemCost?: EbayAmount;
  }[];
}

interface EbayOrderDetails extends EbayOrder {
  fulfillmentStartInstructions?: {
    shippingStep?: {
      shipTo?: {
        fullName?: string;
        contactAddress?: {
          addressLine1?: string;
          addressLine2?: string;
          city?: string;
          postalCode?: string;
          stateOrProvince?: string;
          countryCode?: string;
        };
      };
    };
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

const amountOf = (amount: EbayAmount | undefined, what: string): Amount => ({
  amount: decimalAmount(amount?.value, what),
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

// eBay always sends at least one line: an order without any is an anomaly, not an empty order.
const lineItemsOf = (order: EbayOrder): NonNullable<EbayOrder['lineItems']> => {
  if (!order.lineItems?.length) throw invalidResponse('order without line items');
  return order.lineItems;
};

/** Missing required fields reject the whole answer: an Order never holds placeholders. */
const toOrder = (order: EbayOrder): Order => ({
  id: required(order.orderId, 'id'),
  createdAt: dateOf(order.creationDate),
  status: statusOf(order),
  buyer: { username: required(order.buyer?.username, 'buyer username') },
  total: amountOf(order.pricingSummary?.total, 'total'),
  items: lineItemsOf(order).map((item) => ({
    listingId: required(item.legacyItemId, 'listing id'),
    title: required(item.title, 'title'),
    sku: item.sku ?? null,
    quantity: quantityOf(item.quantity),
    lineTotal: amountOf(item.lineItemCost, 'line total'),
  })),
});

// Case ignored, as for listings: eBay usernames are not case-sensitive.
const isSoldBy = (order: EbayOrder, username: string): boolean =>
  order.sellerId?.toLowerCase() === username.toLowerCase();

/**
 * Orders of the seller named `sellerUsername` (Sell Fulfillment getOrders), one page. Without
 * `since`, eBay only returns the orders of the last 90 days.
 */
export async function fetchOrders(
  client: EbayApiClient,
  query: OrderQuery,
  sellerUsername: () => Promise<string>,
): Promise<{ items: Order[]; total: number }> {
  // Errors go up raw: withAccount translates them (a 401 forces one refresh and a replay).
  const data: { orders?: EbayOrder[]; total?: number } = await client.sell.fulfillment.getOrders({
    filter: filterOf(query),
    limit: query.pageSize,
    offset: (query.page - 1) * query.pageSize,
  });
  if (!Number.isInteger(data.total)) throw invalidResponse('orders without total');
  const orders = data.orders ?? [];
  // eBay scopes getOrders to the token's seller: another seller's order is an anomaly, and
  // dropping it would make `total` wrong. No order, nothing to check: no identity call.
  if (orders.length > 0) {
    const username = await sellerUsername();
    if (!orders.every((order) => isSoldBy(order, username))) {
      throw invalidResponse('order of another seller');
    }
  }
  return { items: orders.map(toOrder), total: data.total as number };
}

const orderNotFound = () => new AppError('NOT_FOUND', 'Order not found');

// Whitelist: phone and email of the shipTo block are never read.
const shipToOf = (order: EbayOrderDetails): ShipTo | null => {
  const shipTo = order.fulfillmentStartInstructions?.[0]?.shippingStep?.shipTo;
  if (!shipTo) return null;
  const address = shipTo.contactAddress;
  return {
    fullName: shipTo.fullName ?? null,
    addressLine1: address?.addressLine1 ?? null,
    addressLine2: address?.addressLine2 ?? null,
    city: address?.city ?? null,
    postalCode: address?.postalCode ?? null,
    stateOrProvince: address?.stateOrProvince ?? null,
    countryCode: address?.countryCode ?? null,
  };
};

/**
 * One order of the seller named `sellerUsername` (Sell Fulfillment getOrder). Unknown (eBay 404:
 * this call targets the order's own URL, so a 404 is about that order) or another seller's: both
 * are NOT_FOUND, without any order data.
 */
export async function fetchOrder(
  client: EbayApiClient,
  orderId: string,
  sellerUsername: () => Promise<string>,
): Promise<OrderDetails> {
  const data = await readOrder(client, orderId, sellerUsername);
  return { ...toOrder(data), shipTo: shipToOf(data) };
}

/** Raw order of the seller; NOT_FOUND when unknown or another seller's. */
const readOrder = async (
  client: EbayApiClient,
  orderId: string,
  sellerUsername: () => Promise<string>,
): Promise<EbayOrderDetails> => {
  let data: EbayOrderDetails;
  try {
    data = await client.sell.fulfillment.getOrder(orderId);
  } catch (error) {
    if (ebayStatusOf(error) === 404) throw orderNotFound();
    // Other errors go up raw: withAccount translates them.
    throw error;
  }
  if (!isSoldBy(data, await sellerUsername())) throw orderNotFound();
  return data;
};

/** One order of the seller without its shipping address (same checks as fetchOrder). */
export async function fetchOrderSummary(
  client: EbayApiClient,
  orderId: string,
  sellerUsername: () => Promise<string>,
): Promise<Order> {
  return toOrder(await readOrder(client, orderId, sellerUsername));
}

/** A line of an order still to ship. */
export interface LineToShip {
  lineItemId: string;
  quantity: number;
}

/**
 * The lines of an order of the seller not yet shipped: the whole order ships at once.
 * ORDER_NOT_SHIPPABLE when it is already shipped or cancelled.
 */
export async function fetchLinesToShip(
  client: EbayApiClient,
  orderId: string,
  sellerUsername: () => Promise<string>,
): Promise<LineToShip[]> {
  const order = await readOrder(client, orderId, sellerUsername);
  const status = statusOf(order);
  if (status === 'SHIPPED' || status === 'CANCELLED') {
    throw new AppError('ORDER_NOT_SHIPPABLE', `The order is ${status.toLowerCase()}`);
  }
  const lines = lineItemsOf(order)
    .filter((item) => item.lineItemFulfillmentStatus !== 'FULFILLED')
    .map((item) => ({
      lineItemId: required(item.lineItemId, 'line item id'),
      quantity: quantityOf(item.quantity),
    }));
  // Every line shipped but the order not marked SHIPPED yet: nothing left to send.
  if (lines.length === 0) {
    throw new AppError('ORDER_NOT_SHIPPABLE', 'Every line of the order is already shipped');
  }
  return lines;
}

/**
 * Declares the shipment of `lines` with a tracking number (Fulfillment
 * createShippingFulfillment). Not idempotent at eBay: a second call creates a second shipment.
 */
export async function createShippingFulfillment(
  client: EbayApiClient,
  orderId: string,
  lines: LineToShip[],
  { carrier, trackingNumber, shippedAt }: Shipment,
): Promise<void> {
  // Errors go up raw: withAccount translates them, and never replays a write.
  await client.sell.fulfillment.createShippingFulfillment(orderId, {
    lineItems: lines,
    shippedDate: shippedAt,
    shippingCarrierCode: carrier,
    trackingNumber,
  });
}
