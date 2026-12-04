import { z } from 'zod';
import { paginationSchema } from '../pagination';

/** Only active listings for now; other statuses can be added without breaking the format. */
export const listListingsQuerySchema = paginationSchema.extend({
  status: z.literal('active').default('active'),
});
