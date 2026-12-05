import { z } from 'zod';
import { paginationSchema } from '../pagination';

/** Only active listings for now; other statuses can be added without breaking the format. */
export const listListingsQuerySchema = paginationSchema.extend({
  status: z.literal('active').default('active'),
});

/** eBay item ids are digits only; anything else is NOT_FOUND without calling eBay. */
export const itemIdSchema = z.string().regex(/^\d+$/);

/** A listing change: the price only, a decimal string with at most 2 decimals, above 0. */
export const updateListingSchema = z.strictObject({
  price: z
    .string()
    .regex(/^\d+(\.\d{1,2})?$/)
    .refine((price) => Number(price) > 0, 'price must be above 0'),
});
