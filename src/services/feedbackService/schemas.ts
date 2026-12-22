import { z } from 'zod';
import { paginationSchema } from '../pagination';

/** `type`: one of the three ratings (absent: all); `since`: ISO 8601 date, not in the future. */
export const listFeedbackQuerySchema = z.strictObject({
  ...paginationSchema.shape,
  type: z.enum(['positive', 'neutral', 'negative']).describe('Absent: every rating').optional(),
  since: z.iso
    .datetime({ offset: true })
    .refine((since) => Date.parse(since) <= Date.now(), 'since must not be in the future')
    .describe('ISO 8601 date, not in the future: the feedback left from then on; absent: all')
    .optional(),
});
