import { z } from 'zod';

export const MAX_LABEL_LENGTH = 100;

export const labelSchema = z.string().trim().min(1).max(MAX_LABEL_LENGTH);
