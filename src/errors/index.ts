// Transport-neutral errors: this module must not import anything (see architecture.test.ts).

export type ErrorCode =
  | 'UNAUTHORIZED'
  | 'API_KEY_READ_ONLY'
  | 'API_KEY_SCOPE_MISSING'
  | 'EBAY_AUTH_REQUIRED'
  | 'EBAY_SCOPE_MISSING'
  | 'BUSINESS_POLICY_NOT_FOUND'
  | 'ACCOUNT_ALREADY_CONNECTED'
  | 'EBAY_ACCOUNT_MISMATCH'
  | 'EBAY_ACCOUNT_ALREADY_LINKED'
  | 'EBAY_AUTH_EXPIRED'
  | 'EBAY_RATE_LIMIT'
  | 'EBAY_API_ERROR'
  | 'EBAY_CONFLICT'
  | 'EBAY_REQUEST_REJECTED'
  | 'LISTING_ENDED'
  | 'LISTING_HAS_VARIATIONS'
  | 'LISTING_NOT_SUPPORTED'
  | 'LISTING_UNEXPECTEDLY_CREATED'
  | 'LISTING_SEARCH_TOO_LARGE'
  | 'FEEDBACK_SEARCH_TOO_LARGE'
  | 'CONVERSATION_TOO_LARGE'
  | 'ORDER_NOT_SHIPPABLE'
  | 'MESSAGE_CONTENT_REJECTED'
  | 'MESSAGE_DELIVERY_UNKNOWN'
  | 'IDEMPOTENCY_KEY_REUSED'
  | 'IDEMPOTENCY_IN_PROGRESS'
  | 'VALIDATION_ERROR'
  | 'NOT_FOUND'
  | 'RATE_LIMITED'
  | 'INVALID_JSON'
  | 'PAYLOAD_TOO_LARGE'
  | 'UNSUPPORTED_MEDIA_TYPE'
  | 'BAD_REQUEST'
  | 'INTERNAL_ERROR';

/** Application error with a stable code; each transport maps the code (HTTP status, MCP error…). */
export class AppError extends Error {
  readonly code: ErrorCode;
  readonly details?: unknown;

  constructor(code: ErrorCode, message: string, options?: { cause?: unknown; details?: unknown }) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'AppError';
    this.code = code;
    if (options?.details !== undefined) this.details = options.details;
  }
}

export function toAppError(error: unknown): AppError {
  if (error instanceof AppError) return error;
  return new AppError('INTERNAL_ERROR', 'Internal server error', { cause: error });
}

/** `instanceof Error` fails for errors created in another realm (vm, Jest); check the tag too. */
const isError = (value: unknown): value is Error =>
  value instanceof Error || Object.prototype.toString.call(value) === '[object Error]';

/** Source-specific log redaction (e.g. HTTP client errors); `undefined` = not handled. */
export type LogRedactor = (error: unknown) => Record<string, unknown> | undefined;

/**
 * Builds a serializer that turns any thrown value into something safe to log: an allowlist of
 * fields for errors, only the type for anything else. Redactors run first, on causes too.
 */
export function createLogSerializer(redactors: LogRedactor[] = []): (error: unknown) => unknown {
  const serialize = (value: unknown): unknown => {
    for (const redact of redactors) {
      const redacted = redact(value);
      if (redacted !== undefined) return redacted;
    }

    if (value instanceof AppError) {
      return {
        name: value.name,
        code: value.code,
        message: value.message,
        ...(value.details === undefined ? {} : { details: value.details }),
        ...(value.cause === undefined ? {} : { cause: serialize(value.cause) }),
      };
    }
    if (isError(value)) {
      const code = (value as { code?: unknown }).code;
      return {
        name: value.name,
        message: value.message,
        stack: value.stack,
        ...(typeof code === 'string' ? { code } : {}),
        ...(value.cause === undefined ? {} : { cause: serialize(value.cause) }),
      };
    }
    if (value === null || value === undefined) return value;
    if (typeof value === 'number' || typeof value === 'boolean') return value;
    return { type: typeof value };
  };
  return serialize;
}

export const toLogSafe = createLogSerializer();
