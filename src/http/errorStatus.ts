import type { ErrorCode } from '../errors';

/** Single place mapping error codes to HTTP statuses. 401 is reserved for the gateway key. */
export const HTTP_STATUS_BY_CODE: Record<ErrorCode, number> = {
  UNAUTHORIZED: 401,
  API_KEY_READ_ONLY: 403,
  API_KEY_SCOPE_MISSING: 403,
  EBAY_AUTH_REQUIRED: 409,
  ACCOUNT_ALREADY_CONNECTED: 409,
  EBAY_ACCOUNT_MISMATCH: 409,
  EBAY_ACCOUNT_ALREADY_LINKED: 409,
  EBAY_AUTH_EXPIRED: 502,
  EBAY_RATE_LIMIT: 429,
  EBAY_API_ERROR: 502,
  EBAY_CONFLICT: 409,
  EBAY_REQUEST_REJECTED: 422,
  LISTING_ENDED: 409,
  LISTING_HAS_VARIATIONS: 409,
  // The search itself is too broad for the gateway's bound, not a resource state.
  LISTING_SEARCH_TOO_LARGE: 422,
  FEEDBACK_SEARCH_TOO_LARGE: 422,
  ORDER_NOT_SHIPPABLE: 409,
  // Same key, other request: the request itself is wrong, not the resource state (IETF draft).
  IDEMPOTENCY_KEY_REUSED: 422,
  IDEMPOTENCY_IN_PROGRESS: 409,
  VALIDATION_ERROR: 400,
  NOT_FOUND: 404,
  RATE_LIMITED: 429,
  INVALID_JSON: 400,
  PAYLOAD_TOO_LARGE: 413,
  UNSUPPORTED_MEDIA_TYPE: 415,
  BAD_REQUEST: 400,
  INTERNAL_ERROR: 500,
};
