import { z } from 'zod';

/** Opaque key chosen by the client (e.g. a UUID): 1 to 255 printable ASCII characters. */
export const idempotencyKeySchema = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[\x20-\x7E]*$/)
  .describe(
    'Opaque key (e.g. a UUID), 1 to 255 printable ASCII characters: the same key with the same request within 24 h writes once',
  );
