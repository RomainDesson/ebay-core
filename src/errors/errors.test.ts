import { AxiosError, AxiosHeaders, type InternalAxiosRequestConfig } from 'axios';
import { AppError, fromEbayError } from '.';

const requestConfig = { headers: new AxiosHeaders() } as InternalAxiosRequestConfig;

/** Builds a real AxiosError, with an HTTP response when `status` is given. */
const axiosError = (status?: number): AxiosError =>
  new AxiosError(
    'Request failed',
    status ? 'ERR_BAD_RESPONSE' : 'ECONNREFUSED',
    requestConfig,
    {},
    status
      ? { status, statusText: '', headers: {}, config: requestConfig, data: { errors: [] } }
      : undefined,
  );

describe('AppError', () => {
  it('should expose code, status, message and name', () => {
    const error = new AppError('NOT_FOUND', 404, 'Missing thing');

    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(AppError);
    expect(error.code).toBe('NOT_FOUND');
    expect(error.status).toBe(404);
    expect(error.message).toBe('Missing thing');
    expect(error.name).toBe('AppError');
  });

  it('should keep the cause', () => {
    const cause = new Error('root cause');

    const error = new AppError('INTERNAL_ERROR', 500, 'Wrapped', { cause });

    expect(error.cause).toBe(cause);
  });
});

describe('fromEbayError', () => {
  it('should return an AppError unchanged (same instance)', () => {
    const original = new AppError('EBAY_AUTH_REQUIRED', 401, 'Login required');

    expect(fromEbayError(original)).toBe(original);
  });

  it.each([
    [401, 'EBAY_AUTH_EXPIRED', 401],
    [429, 'EBAY_RATE_LIMIT', 429],
    [400, 'EBAY_API_ERROR', 502],
    [404, 'EBAY_API_ERROR', 502],
    [500, 'EBAY_API_ERROR', 502],
    [503, 'EBAY_API_ERROR', 502],
  ])('should map an eBay %i response to %s / %i', (ebayStatus, code, status) => {
    const original = axiosError(ebayStatus);

    const error = fromEbayError(original);

    expect(error).toBeInstanceOf(AppError);
    expect(error.code).toBe(code);
    expect(error.status).toBe(status);
    expect(error.cause).toBe(original);
  });

  it('should map an axios network error (no response) to EBAY_API_ERROR / 502', () => {
    const original = axiosError();

    const error = fromEbayError(original);

    expect(error.code).toBe('EBAY_API_ERROR');
    expect(error.status).toBe(502);
    expect(error.cause).toBe(original);
  });

  it.each([
    ['a plain Error', new Error('boom')],
    ['a string', 'boom'],
    ['undefined', undefined],
    ['an object with a 401 status that is not an axios error', { response: { status: 401 } }],
  ])('should map %s to INTERNAL_ERROR / 500', (_label, original) => {
    const error = fromEbayError(original);

    expect(error).toBeInstanceOf(AppError);
    expect(error.code).toBe('INTERNAL_ERROR');
    expect(error.status).toBe(500);
    expect(error.cause).toBe(original);
  });

  it('should produce a non-empty message', () => {
    expect(fromEbayError(axiosError(401)).message).not.toBe('');
    expect(fromEbayError(new Error('x')).message).not.toBe('');
  });
});
