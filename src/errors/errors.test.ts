import { inspect } from 'node:util';
import { AxiosError, AxiosHeaders, type InternalAxiosRequestConfig } from 'axios';
import { AppError, fromEbayError, toLogSafe } from '.';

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

describe('toLogSafe', () => {
  const SECRETS = [
    'SECRET_ACCESS_MARKER',
    'SECRET_BASIC_MARKER',
    'SECRET_REFRESH_MARKER',
    'SECRET_BODY_MARKER',
    'SECRET_QUERY_MARKER',
  ];

  const secretConfig = {
    method: 'post',
    url: 'https://api.ebay.com/identity/v1/oauth2/token?token=SECRET_QUERY_MARKER',
    headers: new AxiosHeaders({
      Authorization: 'Bearer SECRET_ACCESS_MARKER',
      'X-Basic': 'Basic SECRET_BASIC_MARKER',
    }),
    data: 'grant_type=refresh_token&refresh_token=SECRET_REFRESH_MARKER',
  } as InternalAxiosRequestConfig;
  const secretRequest = { _header: 'Authorization: Basic SECRET_BASIC_MARKER' };

  const secretAxiosError = (status?: number) =>
    new AxiosError(
      'Request failed',
      status ? 'ERR_BAD_RESPONSE' : 'ECONNRESET',
      secretConfig,
      secretRequest,
      status
        ? {
            status,
            statusText: 'Server Error',
            headers: { 'x-echo': 'SECRET_ACCESS_MARKER' },
            config: secretConfig,
            request: secretRequest,
            data: { errors: [{ message: 'SECRET_BODY_MARKER' }] },
          }
        : undefined,
    );

  const serialize = (value: unknown) => inspect(value, { depth: Infinity });

  it('should strip headers, bodies, raw request and query string from an AxiosError', () => {
    const output = serialize(toLogSafe(secretAxiosError(500)));

    for (const secret of SECRETS) expect(output).not.toContain(secret);
  });

  it('should keep method, URL path and eBay status of an AxiosError', () => {
    const safe = toLogSafe(secretAxiosError(500));
    const output = serialize(safe);

    expect(safe).not.toBeInstanceOf(AxiosError);
    expect(output.toLowerCase()).toContain('post');
    expect(output).toContain('https://api.ebay.com/identity/v1/oauth2/token');
    expect(output).toContain('500');
  });

  it('should not leak secrets for a network AxiosError (no response)', () => {
    const output = serialize(toLogSafe(secretAxiosError()));

    for (const secret of SECRETS) expect(output).not.toContain(secret);
    expect(output).toContain('https://api.ebay.com/identity/v1/oauth2/token');
  });

  it('should describe an AppError with a log-safe cause', () => {
    const cause = secretAxiosError(500);
    const error = new AppError('EBAY_API_ERROR', 502, 'eBay API request failed', { cause });

    const safe = toLogSafe(error);

    expect(safe).toEqual({
      name: 'AppError',
      code: 'EBAY_API_ERROR',
      status: 502,
      message: 'eBay API request failed',
      cause: toLogSafe(cause),
    });
    const output = serialize(safe);
    for (const secret of SECRETS) expect(output).not.toContain(secret);
    expect(output).toContain('500');
  });

  it('should handle an AppError without cause', () => {
    const safe = toLogSafe(new AppError('NOT_FOUND', 404, 'Missing')) as Record<string, unknown>;

    expect(safe).toMatchObject({
      name: 'AppError',
      code: 'NOT_FOUND',
      status: 404,
      message: 'Missing',
    });
    expect(safe.cause).toBeUndefined();
  });

  it('should make the cause of a generic Error log-safe', () => {
    const error = new Error('wrapper', { cause: secretAxiosError(500) });

    const output = serialize(toLogSafe(error));

    expect(output).toContain('wrapper');
    expect(output).toContain('500');
    for (const secret of SECRETS) expect(output).not.toContain(secret);
  });

  it('should keep the message and stack of a generic Error', () => {
    const error = new Error('boom');

    const output = serialize(toLogSafe(error));

    expect(output).toContain('boom');
    expect(output).toContain('errors.test.ts');
  });

  it.each([
    ['a string', 'boom'],
    ['a number', 42],
    ['undefined', undefined],
    ['null', null],
  ])('should return %s unchanged', (_label, value) => {
    expect(toLogSafe(value)).toBe(value);
  });

  it('should return a plain object unchanged', () => {
    const value = { reason: 'x' };

    expect(toLogSafe(value)).toBe(value);
  });
});
