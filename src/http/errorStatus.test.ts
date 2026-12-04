import { HTTP_STATUS_BY_CODE } from './errorStatus';

describe('HTTP_STATUS_BY_CODE', () => {
  it('should map every error code to its HTTP status', () => {
    expect(HTTP_STATUS_BY_CODE).toEqual({
      UNAUTHORIZED: 401,
      EBAY_AUTH_REQUIRED: 409,
      ACCOUNT_ALREADY_CONNECTED: 409,
      EBAY_ACCOUNT_MISMATCH: 409,
      EBAY_ACCOUNT_ALREADY_LINKED: 409,
      EBAY_AUTH_EXPIRED: 502,
      EBAY_RATE_LIMIT: 429,
      EBAY_API_ERROR: 502,
      VALIDATION_ERROR: 400,
      NOT_FOUND: 404,
      NOT_IMPLEMENTED: 501,
      RATE_LIMITED: 429,
      INVALID_JSON: 400,
      PAYLOAD_TOO_LARGE: 413,
      UNSUPPORTED_MEDIA_TYPE: 415,
      BAD_REQUEST: 400,
      INTERNAL_ERROR: 500,
    });
  });
});
