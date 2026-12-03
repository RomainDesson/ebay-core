import axios from 'axios';
import { AppError, type LogRedactor } from '../../errors';

/** Translates an error raised while calling eBay into a stable AppError. */
export function fromEbayError(error: unknown): AppError {
  if (error instanceof AppError) return error;

  if (!axios.isAxiosError(error)) {
    return new AppError('INTERNAL_ERROR', 'Internal server error', { cause: error });
  }

  const status = error.response?.status;
  if (status === 401) {
    return new AppError('EBAY_AUTH_EXPIRED', 'eBay authentication expired', { cause: error });
  }
  if (status === 429) {
    return new AppError('EBAY_RATE_LIMIT', 'eBay rate limit reached', { cause: error });
  }
  const detail = status ? `status ${status}` : 'no response';
  return new AppError('EBAY_API_ERROR', `eBay API request failed (${detail})`, { cause: error });
}

/** Keeps what helps diagnosing an eBay call (method, URL without query, status), never headers or bodies. */
export const redactAxiosError: LogRedactor = (error) => {
  if (!axios.isAxiosError(error)) return undefined;
  return {
    message: error.message,
    code: error.code,
    method: error.config?.method?.toUpperCase(),
    url: error.config?.url?.split('?')[0],
    status: error.response?.status,
  };
};
