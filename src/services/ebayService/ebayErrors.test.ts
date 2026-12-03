import { inspect } from 'node:util';
import { AxiosError, AxiosHeaders, type InternalAxiosRequestConfig } from 'axios';
import { AppError, createLogSerializer } from '../../errors';
import { fromEbayError, redactAxiosError } from './ebayErrors';

const serialize = (value: unknown) => inspect(value, { depth: Infinity });

const SECRETS = [
  'SECRET_ACCESS_MARKER',
  'SECRET_BASIC_MARKER',
  'SECRET_REFRESH_MARKER',
  'SECRET_BODY_MARKER',
  'SECRET_QUERY_MARKER',
];

const TOKEN_URL = 'https://api.ebay.com/identity/v1/oauth2/token';

/** Real AxiosError carrying secrets in headers, body, raw request, query and response body. */
const secretAxiosError = (status?: number): AxiosError => {
  const config = {
    method: 'post',
    url: `${TOKEN_URL}?token=SECRET_QUERY_MARKER`,
    headers: new AxiosHeaders({
      Authorization: 'Bearer SECRET_ACCESS_MARKER',
      'X-Basic': 'Basic SECRET_BASIC_MARKER',
    }),
    data: 'grant_type=refresh_token&refresh_token=SECRET_REFRESH_MARKER',
  } as InternalAxiosRequestConfig;
  const rawRequest = { _header: 'Authorization: Basic SECRET_BASIC_MARKER' };
  return new AxiosError(
    'Request failed',
    status ? 'ERR_BAD_RESPONSE' : 'ECONNRESET',
    config,
    rawRequest,
    status
      ? {
          status,
          statusText: 'Server Error',
          headers: { 'x-echo': 'SECRET_ACCESS_MARKER' },
          config,
          request: rawRequest,
          data: { errors: [{ message: 'SECRET_BODY_MARKER' }] },
        }
      : undefined,
  );
};

describe('fromEbayError', () => {
  it('should return an AppError unchanged (same instance)', () => {
    const original = new AppError('EBAY_AUTH_REQUIRED', 'Login required');

    expect(fromEbayError(original)).toBe(original);
  });

  it.each([
    [401, 'EBAY_AUTH_EXPIRED'],
    [429, 'EBAY_RATE_LIMIT'],
    [400, 'EBAY_API_ERROR'],
    [404, 'EBAY_API_ERROR'],
    [500, 'EBAY_API_ERROR'],
    [503, 'EBAY_API_ERROR'],
  ])('should map an eBay %i response to %s', (ebayStatus, code) => {
    const original = secretAxiosError(ebayStatus);

    const error = fromEbayError(original);

    expect(error).toBeInstanceOf(AppError);
    expect(error.code).toBe(code);
    expect(error.cause).toBe(original);
    expect(error).not.toHaveProperty('status');
  });

  it('should map an axios network error (no response) to EBAY_API_ERROR', () => {
    const original = secretAxiosError();

    const error = fromEbayError(original);

    expect(error.code).toBe('EBAY_API_ERROR');
    expect(error.cause).toBe(original);
  });

  it.each([
    ['a plain Error', new Error('boom')],
    ['a string', 'boom'],
    ['undefined', undefined],
    ['an object with a 401 status that is not an axios error', { response: { status: 401 } }],
  ])('should map %s to INTERNAL_ERROR', (_label, original) => {
    const error = fromEbayError(original);

    expect(error).toBeInstanceOf(AppError);
    expect(error.code).toBe('INTERNAL_ERROR');
    expect(error.cause).toBe(original);
  });

  it('should produce a non-empty message without secrets', () => {
    const error = fromEbayError(secretAxiosError(401));

    expect(error.message).not.toBe('');
    for (const secret of SECRETS) expect(error.message).not.toContain(secret);
  });
});

describe('redactAxiosError', () => {
  const ALLOWED_KEYS = ['code', 'message', 'method', 'status', 'url'];

  it('should keep only message, code, method, URL without query and status', () => {
    const safe = redactAxiosError(secretAxiosError(500)) as Record<string, unknown>;

    expect(Object.keys(safe).every((key) => ALLOWED_KEYS.includes(key))).toBe(true);
    expect(safe).toMatchObject({
      message: 'Request failed',
      code: 'ERR_BAD_RESPONSE',
      url: TOKEN_URL,
      status: 500,
    });
    expect(String(safe.method).toUpperCase()).toBe('POST');
    for (const secret of SECRETS) expect(serialize(safe)).not.toContain(secret);
  });

  it('should handle a network error without response', () => {
    const safe = redactAxiosError(secretAxiosError()) as Record<string, unknown>;

    expect(safe).toMatchObject({ code: 'ECONNRESET', url: TOKEN_URL });
    expect(safe.status).toBeUndefined();
    for (const secret of SECRETS) expect(serialize(safe)).not.toContain(secret);
  });

  it.each([
    ['a plain Error', new Error('boom')],
    ['an AppError', new AppError('EBAY_API_ERROR', 'x')],
    ['a string', 'boom'],
    ['an object faking a response', { response: { status: 500 }, config: { url: TOKEN_URL } }],
  ])('should return undefined for %s', (_label, value) => {
    expect(redactAxiosError(value)).toBeUndefined();
  });
});

describe('log serializer with the axios redactor', () => {
  const serializer = createLogSerializer([redactAxiosError]);

  it('should redact an AxiosError nested as the cause of a generic Error', () => {
    const output = serialize(serializer(new Error('wrapper', { cause: secretAxiosError(500) })));

    expect(output).toContain('wrapper');
    expect(output).toContain('500');
    for (const secret of SECRETS) expect(output).not.toContain(secret);
  });
});
