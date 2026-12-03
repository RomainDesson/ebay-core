import axios from 'axios';

export type ErrorCode =
  | 'EBAY_AUTH_REQUIRED'
  | 'EBAY_AUTH_EXPIRED'
  | 'EBAY_RATE_LIMIT'
  | 'EBAY_API_ERROR'
  | 'VALIDATION_ERROR'
  | 'UNAUTHORIZED'
  | 'NOT_FOUND'
  | 'RATE_LIMITED'
  | 'INVALID_JSON'
  | 'INTERNAL_ERROR';

/** Application error rendered by the error middleware as `{ error: { code, message } }`. */
export class AppError extends Error {
  readonly code: ErrorCode;
  readonly status: number;

  constructor(code: ErrorCode, status: number, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'AppError';
    this.code = code;
    this.status = status;
  }
}

/** Translates an error raised while calling eBay into a stable AppError. */
export function fromEbayError(error: unknown): AppError {
  if (error instanceof AppError) return error;

  if (!axios.isAxiosError(error)) {
    return new AppError('INTERNAL_ERROR', 500, 'Internal server error', { cause: error });
  }

  const status = error.response?.status;
  if (status === 401) {
    return new AppError('EBAY_AUTH_EXPIRED', 401, 'eBay authentication expired', {
      cause: error,
    });
  }
  if (status === 429) {
    return new AppError('EBAY_RATE_LIMIT', 429, 'eBay rate limit reached', { cause: error });
  }
  const detail = status ? `status ${status}` : 'no response';
  return new AppError('EBAY_API_ERROR', 502, `eBay API request failed (${detail})`, {
    cause: error,
  });
}

const withoutQuery = (url: string | undefined): string | undefined => url?.split('?')[0];

/**
 * Returns a version of `error` that is safe to log: HTTP errors keep method, URL (no query)
 * and status, but never headers, request/response bodies or tokens.
 */
export function toLogSafe(error: unknown): unknown {
  if (error instanceof AppError) {
    return {
      name: error.name,
      code: error.code,
      status: error.status,
      message: error.message,
      cause: error.cause === undefined ? undefined : toLogSafe(error.cause),
    };
  }
  if (axios.isAxiosError(error)) {
    return {
      type: 'HTTP request error',
      message: error.message,
      code: error.code,
      method: error.config?.method?.toUpperCase(),
      url: withoutQuery(error.config?.url),
      status: error.response?.status,
    };
  }
  if (error instanceof Error) {
    return {
      name: error.name,
      message: error.message,
      stack: error.stack,
      ...(error.cause === undefined ? {} : { cause: toLogSafe(error.cause) }),
    };
  }
  return error;
}
