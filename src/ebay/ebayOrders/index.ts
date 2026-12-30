import {
  type Address,
  type Amount,
  type Order,
  type OrderDetails,
  type OrderListDetails,
  orderDetailsSchema,
  orderSchema,
  type Refund,
  type ShipTo,
} from '../../contract';
import { AppError } from '../../errors';
import { decimalAmount, type EbayApiClient, invalidResponse, required } from '../ebayApi';
import { ebayStatusOf, hasEbayErrorId } from '../ebayErrors';

/** A shipment of a whole order, already validated (orderService schemas). */
export interface Shipment {
  /** eBay shippingCarrierCode. */
  carrier: string;
  trackingNumber: string;
  /** ISO 8601, UTC. */
  shippedAt: string;
}

/** Filters already validated (orderService schemas): ISO 8601 dates in the past, never both. */
export interface OrderQuery {
  status?: 'to_ship' | 'shipped';
  /** Created since. */
  since?: string;
  /** Modified since. */
  modifiedSince?: string;
  /** Each order in the detail format (OrderDetails), from the same single getOrders call. */
  include?: 'details';
  page: number;
  pageSize: number;
}

interface EbayAmount {
  value?: string;
  currency?: string;
  /** Amount before eBay's conversion; sent only when eBay converted it. */
  convertedFromValue?: string;
  convertedFromCurrency?: string;
}

interface EbayAddress {
  addressLine1?: string;
  addressLine2?: string;
  city?: string;
  postalCode?: string;
  stateOrProvince?: string;
  countryCode?: string;
}

interface EbayOrder {
  orderId?: string;
  /** The seller's eBay user id, i.e. its username. */
  sellerId?: string;
  creationDate?: string;
  orderFulfillmentStatus?: string;
  orderPaymentStatus?: string;
  cancelStatus?: { cancelState?: string };
  buyer?: {
    username?: string;
    buyerRegistrationAddress?: {
      fullName?: string;
      /** eBay relay address, not the buyer's real one. */
      email?: string;
      contactAddress?: EbayAddress;
    };
  };
  pricingSummary?: {
    total?: EbayAmount;
    deliveryCost?: EbayAmount;
    /** Negative amounts, sent only when there is a discount. */
    priceDiscount?: EbayAmount;
    deliveryDiscount?: EbayAmount;
  };
  paymentSummary?: {
    payments?: { paymentDate?: string }[];
    refunds?: { amount?: EbayAmount; refundDate?: string; refundStatus?: string }[];
  };
  lineItems?: {
    lineItemId?: string;
    /** NOT_STARTED, IN_PROGRESS or FULFILLED. */
    lineItemFulfillmentStatus?: string;
    legacyItemId?: string;
    title?: string;
    sku?: string;
    quantity?: number;
    lineItemCost?: EbayAmount;
    discountedLineItemCost?: EbayAmount;
    deliveryCost?: { shippingCost?: EbayAmount };
    ebayCollectAndRemitTaxes?: {
      taxType?: string;
      amount?: EbayAmount;
      collectionMethod?: string;
    }[];
  }[];
}

interface EbayOrderDetails extends EbayOrder {
  fulfillmentStartInstructions?: {
    shippingStep?: {
      shipTo?: { fullName?: string; contactAddress?: EbayAddress };
      shippingServiceCode?: string;
    };
  }[];
}

// eBay accepts only these two combinations (else 400, errorId 30800): partly shipped orders are in both.
const FULFILLMENT_FILTERS: Record<NonNullable<OrderQuery['status']>, string> = {
  to_ship: 'orderfulfillmentstatus:{NOT_STARTED|IN_PROGRESS}',
  shipped: 'orderfulfillmentstatus:{FULFILLED|IN_PROGRESS}',
};

const FULFILLMENT_STATUSES: Partial<Record<string, Order['status']>> = {
  NOT_STARTED: 'TO_SHIP',
  IN_PROGRESS: 'PARTIALLY_SHIPPED',
  FULFILLED: 'SHIPPED',
};

// Built from validated values only: a fixed string per status, a re-serialized date.
// One date filter only: with both, eBay silently ignores one.
const filterOf = ({ status, since, modifiedSince }: OrderQuery): string | undefined => {
  const parts = [
    since === undefined ? undefined : `creationdate:[${new Date(since).toISOString()}..]`,
    modifiedSince === undefined
      ? undefined
      : `lastmodifieddate:[${new Date(modifiedSince).toISOString()}..]`,
    status === undefined ? undefined : FULFILLMENT_FILTERS[status],
  ].filter((part) => part !== undefined);
  return parts.length > 0 ? parts.join(',') : undefined;
};

const amountOf = (amount: EbayAmount | undefined, what: string): Amount => ({
  amount: decimalAmount(amount?.value, what),
  currency: required(amount?.currency, `${what} currency`),
});

// eBay's own value in the order currency, either side of its conversion; never a computed rate.
const amountIn = (amount: EbayAmount | undefined, currency: string, what: string): Amount => {
  if (amount?.currency === currency) return amountOf(amount, what);
  if (amount?.convertedFromCurrency === currency) {
    return { amount: decimalAmount(amount.convertedFromValue, what), currency };
  }
  throw invalidResponse(`order ${what} without a value in the order currency`);
};

// Lines, delivery costs and taxes: eBay's amount as is when none is in the order currency (no new 502).
const amountPreferring = (
  amount: EbayAmount | undefined,
  currency: string,
  what: string,
): Amount =>
  amount?.convertedFromCurrency === currency && amount.currency !== currency
    ? amountIn(amount, currency, what)
    : amountOf(amount, what);

const optionalAmountPreferring = (
  amount: EbayAmount | undefined,
  currency: string,
  what: string,
): Amount | null => (amount === undefined ? null : amountPreferring(amount, currency, what));

const withoutMinus = (value: string | undefined) => value?.replace(/^-/, '');

// eBay sends discounts negative: the sign is dropped here only, decimalAmount still refuses it.
const discountOf = (amount: EbayAmount | undefined, currency: string, what: string): Amount =>
  amount === undefined
    ? { amount: '0.00', currency }
    : amountPreferring(
        {
          ...amount,
          value: withoutMinus(amount.value),
          convertedFromValue: withoutMinus(amount.convertedFromValue),
        },
        currency,
        what,
      );

const dateOf = (value: string | undefined, what: string): string => {
  const date = new Date(required(value, what));
  if (Number.isNaN(date.getTime())) throw invalidResponse(`order ${what} invalid`);
  return date.toISOString();
};

const optionalDateOf = (value: string | undefined, what: string): string | null =>
  value === undefined ? null : dateOf(value, what);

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

const paymentStatusOf = (order: EbayOrder): Order['paymentStatus'] => {
  const parsed = orderSchema.shape.paymentStatus.safeParse(
    required(order.orderPaymentStatus, 'payment status'),
  );
  if (!parsed.success) throw invalidResponse('order payment status unknown');
  return parsed.data;
};

// eBay always sends at least one line: an order without any is an anomaly, not an empty order.
const lineItemsOf = (order: EbayOrder): NonNullable<EbayOrder['lineItems']> => {
  if (!order.lineItems?.length) throw invalidResponse('order without line items');
  return order.lineItems;
};

/** Missing required fields reject the whole answer: an Order never holds placeholders. */
const toOrder = (order: EbayOrder): Order => {
  const total = amountOf(order.pricingSummary?.total, 'total');
  return {
    id: required(order.orderId, 'id'),
    createdAt: dateOf(order.creationDate, 'creation date'),
    status: statusOf(order),
    paymentStatus: paymentStatusOf(order),
    buyer: { username: required(order.buyer?.username, 'buyer username') },
    total,
    items: lineItemsOf(order).map((item) => ({
      listingId: required(item.legacyItemId, 'listing id'),
      title: required(item.title, 'title'),
      sku: item.sku ?? null,
      quantity: quantityOf(item.quantity),
      lineTotal: amountPreferring(item.lineItemCost, total.currency, 'line total'),
    })),
  };
};

// Case ignored, as for listings: eBay usernames are not case-sensitive.
const isSoldBy = (order: EbayOrder, username: string): boolean =>
  order.sellerId?.toLowerCase() === username.toLowerCase();

/** One raw page of getOrders, every order checked to be the seller's. */
const fetchOrdersPage = async (
  client: EbayApiClient,
  query: OrderQuery,
  sellerUsername: () => Promise<string>,
): Promise<{ orders: EbayOrderDetails[]; total: number }> => {
  // Errors go up raw: withAccount translates them (a 401 forces one refresh and a replay).
  const data: { orders?: EbayOrderDetails[]; total?: number } =
    await client.sell.fulfillment.getOrders({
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
  return { orders, total: data.total as number };
};

/**
 * Orders of the seller named `sellerUsername` (Sell Fulfillment getOrders), one page. Without
 * `since` or `modifiedSince`, eBay only returns the orders of the last 90 days. With
 * include=details, each order is in the detail format from the same call (eBay sends the same Order
 * object as getOrder), shippedAt null and no shipments: they would cost one getShippingFulfillments
 * per order.
 */
export async function fetchOrders(
  client: EbayApiClient,
  query: OrderQuery,
  sellerUsername: () => Promise<string>,
): Promise<{ items: Order[] | OrderListDetails[]; total: number }> {
  const { orders, total } = await fetchOrdersPage(client, query, sellerUsername);
  const items =
    query.include === 'details'
      ? orders.map((order) => toOrderDetails(order, null))
      : orders.map(toOrder);
  return { items, total };
}

const orderNotFound = () => new AppError('NOT_FOUND', 'Order not found');

/** eBay production answers an unknown order with HTTP 400 + errorId 32100 (Invalid order ID). */
const INVALID_ORDER_ID = '32100';

// getOrder targets the order's own URL: a 404 (or a 400 32100) is about that order.
const isUnknownOrder = (error: unknown): boolean => {
  const status = ebayStatusOf(error);
  return status === 404 || (status === 400 && hasEbayErrorId(error, INVALID_ORDER_ID));
};

const addressOf = (address: EbayAddress): Address => ({
  addressLine1: address.addressLine1 ?? null,
  addressLine2: address.addressLine2 ?? null,
  city: address.city ?? null,
  postalCode: address.postalCode ?? null,
  stateOrProvince: address.stateOrProvince ?? null,
  countryCode: address.countryCode ?? null,
});

// Whitelist: phone and email of the shipTo block are never read.
const shipToOf = (order: EbayOrderDetails): ShipTo | null => {
  const shipTo = order.fulfillmentStartInstructions?.[0]?.shippingStep?.shipTo;
  if (!shipTo) return null;
  return { fullName: shipTo.fullName ?? null, ...addressOf(shipTo.contactAddress ?? {}) };
};

// Whitelist: the phone and company name of the registration address are never read.
const buyerOf = (order: EbayOrderDetails): OrderDetails['buyer'] => {
  const registration = order.buyer?.buyerRegistrationAddress;
  const address = registration?.contactAddress;
  return {
    username: required(order.buyer?.username, 'buyer username'),
    email: registration?.email ?? null,
    fullName: registration?.fullName ?? null,
    address: address ? addressOf(address) : null,
  };
};

const itemsOf = (
  order: EbayOrderDetails,
  items: Order['items'],
  currency: string,
): OrderDetails['items'] =>
  lineItemsOf(order).map((line, index) => ({
    ...items[index],
    discountedLineTotal:
      optionalAmountPreferring(line.discountedLineItemCost, currency, 'discounted line total') ??
      items[index].lineTotal,
    deliveryCost: optionalAmountPreferring(
      line.deliveryCost?.shippingCost,
      currency,
      'line delivery cost',
    ),
    ebayCollectedTaxes: (line.ebayCollectAndRemitTaxes ?? []).map((tax) => ({
      type: required(tax.taxType, 'tax type'),
      amount: amountPreferring(tax.amount, currency, 'tax'),
      method: tax.collectionMethod ?? null,
    })),
  }));

const paidAtOf = (order: EbayOrderDetails): string | null =>
  optionalDateOf(
    order.paymentSummary?.payments?.find((payment) => payment.paymentDate !== undefined)
      ?.paymentDate,
    'payment date',
  );

// Whitelist: refundId and refundReferenceId are never read.
const refundsOf = (order: EbayOrderDetails, currency: string): Refund[] =>
  (order.paymentSummary?.refunds ?? []).map((refund) => {
    const amount = amountIn(refund.amount, currency, 'refund');
    const status = orderDetailsSchema.shape.refunds.element.shape.status.safeParse(
      required(refund.refundStatus, 'refund status'),
    );
    if (!status.success) throw invalidResponse('refund status unknown');
    return { amount, date: dateOf(refund.refundDate, 'refund date'), status: status.data };
  });

// Integer cents, never a float: "0.10" + "0.20" is "0.30".
const refundedTotalOf = (refunds: Refund[], currency: string): OrderDetails['refundedTotal'] => {
  const cents = refunds
    .filter((refund) => refund.status === 'REFUNDED')
    .reduce((sum, refund) => sum + Number(refund.amount.amount.replace('.', '')), 0);
  return { amount: `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}`, currency };
};

/**
 * Shipments of the order (Fulfillment getShippingFulfillments, one per fulfillment, in eBay's
 * order) and the date of the latest one: getOrder has none. Skipped for an order not shipped.
 */
const shipmentsOf = async (
  client: EbayApiClient,
  order: EbayOrderDetails,
  orderId: string,
): Promise<Pick<OrderDetails, 'shipments' | 'shippedAt'>> => {
  if (order.orderFulfillmentStatus === 'NOT_STARTED') return { shipments: [], shippedAt: null };
  const data: {
    fulfillments?: {
      shippingCarrierCode?: string;
      shipmentTrackingNumber?: string;
      shippedDate?: string;
    }[];
  } = await client.sell.fulfillment.getShippingFulfillments(orderId);
  const shipments = (data.fulfillments ?? []).map((fulfillment) => ({
    carrier: fulfillment.shippingCarrierCode ?? null,
    trackingNumber: fulfillment.shipmentTrackingNumber ?? null,
    shippedAt: optionalDateOf(fulfillment.shippedDate, 'shipped date'),
  }));
  const dates = shipments.flatMap(({ shippedAt }) => (shippedAt === null ? [] : [shippedAt]));
  // ISO 8601 UTC strings of the same format sort as dates.
  return { shipments, shippedAt: dates.sort().at(-1) ?? null };
};

/**
 * One order of the seller named `sellerUsername` (Sell Fulfillment getOrder), with its billing
 * data. Unknown (eBay 404, or 400 32100 in production) or another seller's: both are NOT_FOUND,
 * without any order data.
 */
export async function fetchOrder(
  client: EbayApiClient,
  orderId: string,
  sellerUsername: () => Promise<string>,
): Promise<OrderDetails> {
  const data = await readOrder(client, orderId, sellerUsername);
  const { shipments, shippedAt } = await shipmentsOf(client, data, orderId);
  return { ...toOrderDetails(data, shippedAt), shipments };
}

/** One mapping for the detail and the list with details; `shippedAt` is read apart. */
const toOrderDetails = (data: EbayOrderDetails, shippedAt: string | null): OrderListDetails => {
  const order = toOrder(data);
  const { currency } = order.total;
  const refunds = refundsOf(data, currency);
  return {
    ...order,
    buyer: buyerOf(data),
    items: itemsOf(data, order.items, currency),
    shipTo: shipToOf(data),
    deliveryCost: optionalAmountPreferring(
      data.pricingSummary?.deliveryCost,
      currency,
      'delivery cost',
    ),
    priceDiscount: discountOf(data.pricingSummary?.priceDiscount, currency, 'price discount'),
    deliveryDiscount: discountOf(
      data.pricingSummary?.deliveryDiscount,
      currency,
      'delivery discount',
    ),
    paidAt: paidAtOf(data),
    shippedAt,
    shippingService:
      data.fulfillmentStartInstructions?.[0]?.shippingStep?.shippingServiceCode ?? null,
    refunds,
    refundedTotal: refundedTotalOf(refunds, currency),
  };
};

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
    if (isUnknownOrder(error)) throw orderNotFound();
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

/** Username of the buyer of an order of the seller (same checks as fetchOrder). */
export async function fetchBuyerUsername(
  client: EbayApiClient,
  orderId: string,
  sellerUsername: () => Promise<string>,
): Promise<string> {
  const order = await readOrder(client, orderId, sellerUsername);
  return required(order.buyer?.username, 'buyer username');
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
