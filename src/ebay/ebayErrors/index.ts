import axios from 'axios';
import { EBayError, EBayInvalidGrant } from 'ebay-api/lib/errors';
import { AppError, type LogRedactor } from '../../errors';

/** What ebay-api keeps in `meta`: request (headers with the token!) and response (eBay body). */
interface LibErrorMeta {
  req?: { method?: string; url?: string };
  res?: { status?: number };
}

type LibError = Error & { meta?: unknown; errorCode?: unknown };

/**
 * An ebay-api error. Also recognised by shape (EBay* name + `meta`), since `instanceof` fails
 * when another copy of the library threw it: an unrecognised one would be logged with its
 * message, which comes from the eBay response body.
 */
const isLibError = (error: unknown): error is LibError =>
  error instanceof EBayError ||
  (error instanceof Error &&
    /^EBay|^Ebay/.test(error.name) &&
    typeof (error as LibError).meta === 'object');

const metaOf = (error: LibError): LibErrorMeta => (error.meta ?? {}) as LibErrorMeta;

/** An error raised by the eBay call itself (axios or ebay-api), as opposed to any other error. */
export const isEbayCallError = (error: unknown): boolean =>
  axios.isAxiosError(error) || isLibError(error);

/** HTTP status of a failed eBay call (axios or ebay-api error), if eBay answered. */
export function ebayStatusOf(error: unknown): number | undefined {
  if (axios.isAxiosError(error)) return error.response?.status;
  if (isLibError(error)) return metaOf(error).res?.status;
  return undefined;
}

/** True when the first error of a failed REST call has this errorId (ebay-api's `errorCode`). */
export const hasEbayErrorId = (error: unknown, errorId: string): boolean =>
  String((Object(error) as LibError).errorCode) === errorId;

/**
 * Trading answers a refused token in HTTP 200 + Ack Failure (IAF token expired or invalid, auth
 * token invalid or hard expired): ebay-api throws them without any HTTP status.
 */
const TRADING_TOKEN_REFUSED_CODES = new Set(['21917053', '21916984', '931', '932']);

type TradingErrorEntry = {
  ErrorCode?: unknown;
  SeverityCode?: unknown;
  ErrorClassification?: unknown;
};

/** Every `<Errors>` entry of a Trading failure (ebay-api keeps the parsed answer in `meta`). */
const tradingErrorsOf = (error: unknown): TradingErrorEntry[] => {
  const errors = (Object(error).meta as { Errors?: unknown } | undefined)?.Errors;
  return (Array.isArray(errors) ? errors : [errors]).filter(
    (entry): entry is TradingErrorEntry => typeof entry === 'object' && entry !== null,
  );
};

/** Codes of every `<Errors>` entry, warnings included (the quota check reads them all). */
const tradingErrorCodes = (error: unknown): string[] =>
  tradingErrorsOf(error)
    .map((entry) => entry.ErrorCode)
    .filter((code) => code !== undefined)
    .map(String);

/** The entry that decides: the first one that is not a Warning. */
const firstTradingError = (error: unknown): TradingErrorEntry | undefined =>
  tradingErrorsOf(error).find((entry) => entry.SeverityCode !== 'Warning');

/** Code of the first Trading error, warnings skipped (e.g. 17 on GetItem, 1047 on End…). */
export const tradingErrorCode = (error: unknown): string | undefined => {
  const code = firstTradingError(error)?.ErrorCode;
  return code === undefined ? undefined : String(code);
};

/** True when eBay refused the access token: an HTTP 401, or its Trading equivalent. */
const isTokenRefused = (error: unknown): boolean =>
  ebayStatusOf(error) === 401 ||
  (isLibError(error) && TRADING_TOKEN_REFUSED_CODES.has(String(tradingErrorCode(error))));

/** First Trading error of an Ack Failure, warnings skipped; undefined for any other error. */
const tradingFailureOf = (error: unknown): TradingErrorEntry | undefined => {
  if (!isLibError(error) || (error.meta as { Ack?: unknown } | undefined)?.Ack !== 'Failure') {
    return undefined;
  }
  return firstTradingError(error);
};

/** Trading error codes for an exhausted call quota (HTTP 200 + Ack Failure). */
const TRADING_QUOTA_CODES = new Set(['518', '218050']);

/** True when any `<Errors>` of a Trading failure says the call quota is exhausted. */
export const isTradingQuotaError = (error: unknown): boolean =>
  tradingErrorCodes(error).some((code) => TRADING_QUOTA_CODES.has(code));

/** Translates an error raised while calling eBay (axios or ebay-api) into a stable AppError. */
export function fromEbayError(error: unknown): AppError {
  if (error instanceof AppError) return error;

  if (!axios.isAxiosError(error) && !isLibError(error)) {
    return new AppError('INTERNAL_ERROR', 'Internal server error', { cause: error });
  }
  const status = ebayStatusOf(error);

  // withAccount reacts to this code: forced refresh, then one replay for a read, none for a write.
  if (isTokenRefused(error)) {
    return new AppError('EBAY_AUTH_EXPIRED', 'eBay authentication expired', { cause: error });
  }
  // eBay refuses the request given the resource's current state (e.g. an order already shipped).
  if (status === 409) {
    return new AppError('EBAY_CONFLICT', 'eBay refused the change in the current state', {
      cause: error,
    });
  }
  if (status === 429 || isTradingQuotaError(error)) {
    return new AppError('EBAY_RATE_LIMIT', 'eBay rate limit reached', { cause: error });
  }
  // eBay answered HTTP 200 and refused the request itself; a SystemError or a 5xx is an outage.
  const failure = tradingFailureOf(error);
  if (failure && status === undefined && failure.ErrorClassification !== 'SystemError') {
    // Only the numeric code: eBay's messages come from its response body.
    return new AppError('EBAY_REQUEST_REJECTED', 'eBay rejected the request', {
      cause: error,
      details: { ebayErrorCode: Number(failure.ErrorCode) },
    });
  }
  const detail = status ? `status ${status}` : 'no response';
  return new AppError('EBAY_API_ERROR', `eBay API request failed (${detail})`, { cause: error });
}

/**
 * True when eBay refused the refresh token itself (expired or revoked): the account must be
 * re-authorized. ebay-api throws the raw axios error from the token endpoint.
 */
export function isInvalidGrant(error: unknown): boolean {
  if (error instanceof EBayInvalidGrant) return true;
  if (isLibError(error)) return error.name === 'EBayInvalidGrant';
  if (!axios.isAxiosError(error)) return false;
  const data: unknown = error.response?.data;
  return (
    typeof data === 'object' && data !== null && 'error' in data && data.error === 'invalid_grant'
  );
}

/**
 * Keeps what helps diagnosing an eBay call (method, URL without query, status, eBay error code),
 * never headers, bodies nor eBay messages (they come from the response body).
 */
export const redactEbayError: LogRedactor = (error) => {
  if (axios.isAxiosError(error)) {
    return {
      message: error.message,
      code: error.code,
      method: error.config?.method?.toUpperCase(),
      url: error.config?.url?.split('?')[0],
      status: error.response?.status,
    };
  }
  if (isLibError(error)) {
    const meta = metaOf(error);
    return {
      name: error.name,
      errorCode: error.errorCode,
      method: meta.req?.method?.toUpperCase(),
      url: meta.req?.url?.split('?')[0],
      status: meta.res?.status,
    };
  }
  return undefined;
};
