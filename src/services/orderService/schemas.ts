import { z } from 'zod';
import { pageSizeSchema, paginationSchema } from '../pagination';

/** How far back `modifiedSince` may go: 90 days. */
const MODIFIED_SINCE_MAX_MS = 90 * 24 * 60 * 60 * 1000;

/**
 * `status`: to_ship or shipped (absent: all); `since` (creation) or `modifiedSince` (last
 * change, at most 90 days back), never both: ISO 8601 date, not in the future;
 * `include=details`: each order in the detail format.
 */
export const listOrdersQuerySchema = paginationSchema
  .extend({
    status: z.enum(['to_ship', 'shipped']).describe('Absent: all orders').optional(),
    since: z.iso
      .datetime({ offset: true })
      .refine((since) => Date.parse(since) <= Date.now(), 'since must not be in the future')
      .describe(
        'Orders created since: ISO 8601 date, not in the future; absent: the last 90 days; not with modifiedSince',
      )
      .optional(),
    modifiedSince: z.iso
      .datetime({ offset: true })
      .refine((since) => Date.parse(since) <= Date.now(), 'modifiedSince must not be in the future')
      .refine(
        (since) => Date.parse(since) >= Date.now() - MODIFIED_SINCE_MAX_MS,
        'modifiedSince must be at most 90 days back',
      )
      .describe(
        'Orders modified since, shipping or any other change: ISO 8601 date, at most 90 days back, not in the future; not with since',
      )
      .optional(),
    include: z
      .enum(['details'])
      .describe(
        'details: each order with the fields of the order detail (buyer, addresses, billing), shippedAt always null',
      )
      .optional(),
  })
  .refine((query) => query.since === undefined || query.modifiedSince === undefined, {
    path: ['modifiedSince'],
    message: 'modifiedSince cannot be combined with since',
  });

/**
 * eBay order ids: 27-12345-67890. Anything else, the legacy itemId-transactionId included
 * (Sell Fulfillment refuses it), is NOT_FOUND without calling eBay.
 */
export const orderIdSchema = z.string().regex(/^\d{2}-\d{5}-\d{5}$/);

/** eBay's maximum page of conversations. */
const CONVERSATIONS_MAX_PAGE_SIZE = 50;

/** `since`: ISO 8601 date, not in the future; absent: every conversation eBay still gives. */
export const listConversationsQuerySchema = paginationSchema.extend({
  pageSize: pageSizeSchema(CONVERSATIONS_MAX_PAGE_SIZE),
  since: z.iso
    .datetime({ offset: true })
    .refine((since) => Date.parse(since) <= Date.now(), 'since must not be in the future')
    .describe(
      'Conversations active since: ISO 8601 date, not in the future; absent: no lower bound',
    )
    .optional(),
});

/** ebay-api puts the id in the URL unescaped: nothing else may reach it. */
export const conversationIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,100}$/);

/** Message to the buyer of an order: the recipient is never in the request. */
export const sendMessageSchema = z.strictObject({
  orderId: z
    .string()
    .describe(
      'eBay order id (12-34567-89012), whose buyer gets the message; malformed → NOT_FOUND',
    ),
  text: z
    .string()
    .trim()
    .min(1)
    .max(2000)
    .describe(
      'Plain text, trimmed, then 1 to 2000 characters; a link, an e-mail address or HTML → MESSAGE_CONTENT_REJECTED',
    ),
});

/**
 * Shipping a whole order: `carrier` is eBay's shippingCarrierCode (eBay validates the code
 * itself: no closed list here), `shippedAt` an ISO 8601 UTC date not in the future.
 */
export const shipOrderSchema = z.strictObject({
  carrier: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,50}$/)
    .describe('eBay shippingCarrierCode, e.g. COLISSIMO; validated by eBay'),
  trackingNumber: z.string().regex(/^[A-Za-z0-9]{1,50}$/),
  shippedAt: z.iso
    .datetime()
    .refine(
      (shippedAt) => Date.parse(shippedAt) <= Date.now(),
      'shippedAt must not be in the future',
    )
    .describe('ISO 8601 UTC date, not in the future; absent: now')
    .optional(),
});
