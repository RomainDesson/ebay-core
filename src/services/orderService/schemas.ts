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
