import { z } from 'zod';

export const MAX_LABEL_LENGTH = 100;

export const labelSchema = z
  .string()
  .trim()
  .min(1)
  .max(MAX_LABEL_LENGTH)
  .describe(`Account name, at most ${MAX_LABEL_LENGTH} characters once trimmed`);

/** Contract only: the service checks the value against the configured list (exact match). */
export const returnUrlSchema = z
  .url({ protocol: /^https$/ })
  .describe(
    'Where the OAuth callback sends the browser back (303); must equal one of the URLs allowed by the gateway operator',
  );
