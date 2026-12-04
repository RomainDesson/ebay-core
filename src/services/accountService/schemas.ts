import { z } from 'zod';

export const MAX_LABEL_LENGTH = 100;

/** Account ids are UUIDs: anything else is an unknown account. */
export const accountIdSchema = z.uuid();

export const labelSchema = z.string().trim().min(1).max(MAX_LABEL_LENGTH);
