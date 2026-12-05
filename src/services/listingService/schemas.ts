import { z } from 'zod';
import { paginationSchema } from '../pagination';

/** Only active listings for now; other statuses can be added without breaking the format. */
export const listListingsQuerySchema = paginationSchema.extend({
  status: z.literal('active').default('active'),
});

/** eBay item ids are digits only; anything else is NOT_FOUND without calling eBay. */
export const itemIdSchema = z.string().regex(/^\d+$/);

/** Upper bound of a price, in the listing's currency: guards against typos (e.g. a missing dot). */
export const MAX_PRICE = 1_000_000;

/** A listing change: the price only, a decimal string with at most 2 decimals, in ]0, MAX_PRICE]. */
export const updateListingSchema = z.strictObject({
  price: z
    .string()
    .regex(/^\d+(\.\d{1,2})?$/)
    .refine((price) => Number(price) > 0, 'price must be above 0')
    .refine((price) => Number(price) <= MAX_PRICE, `price must be at most ${MAX_PRICE}`),
});
