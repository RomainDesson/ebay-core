import { z } from 'zod';
import { paginationSchema } from '../pagination';

/** `status`: to_ship or shipped (absent: all); `since`: ISO 8601 date, not in the future. */
export const listOrdersQuerySchema = paginationSchema.extend({
  status: z.enum(['to_ship', 'shipped']).optional(),
  since: z.iso
    .datetime({ offset: true })
    .refine((since) => Date.parse(since) <= Date.now(), 'since must not be in the future')
    .optional(),
});

/**
 * eBay order ids: 27-12345-67890, or the legacy itemId-transactionId (1234567890-1234567890);
 * anything else is NOT_FOUND without calling eBay.
 */
export const orderIdSchema = z.string().regex(/^(\d{2}-\d{5}-\d{5}|\d{9,19}-\d{1,19})$/);

/**
 * Shipping a whole order: `carrier` is eBay's shippingCarrierCode (eBay validates the code
 * itself: no closed list here), `shippedAt` an ISO 8601 UTC date not in the future.
 */
export const shipOrderSchema = z.strictObject({
  carrier: z.string().regex(/^[A-Za-z0-9_-]{1,50}$/),
  trackingNumber: z.string().regex(/^[A-Za-z0-9]{1,50}$/),
  shippedAt: z.iso
    .datetime()
    .refine(
      (shippedAt) => Date.parse(shippedAt) <= Date.now(),
      'shippedAt must not be in the future',
    )
    .optional(),
});
