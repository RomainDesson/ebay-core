import { z } from 'zod';
import { AppError } from '../errors';

/** Account ids are UUIDs: anything else is an unknown account. */
export const accountIdSchema = z.uuid();

/** A malformed id is an unknown account (404), and never reaches the database. */
export const parseAccountId = (accountId: string): string => {
  if (!accountIdSchema.safeParse(accountId).success) {
    throw new AppError('NOT_FOUND', 'Account not found');
  }
  return accountId;
};

/** Parses `input` with `schema`; VALIDATION_ERROR with the failing paths in `details`. */
export const parseWith = <T>(schema: z.ZodType<T>, input: unknown, message: string): T => {
  const parsed = schema.safeParse(input);
  if (parsed.success) return parsed.data;
  const issues = parsed.error.issues.map((issue) => ({
    path: issue.path.join('.'),
    message: issue.message,
  }));
  throw new AppError('VALIDATION_ERROR', message, { details: { issues } });
};
