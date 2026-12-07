import { inspect } from 'node:util';
import { AxiosError, AxiosHeaders, type InternalAxiosRequestConfig } from 'axios';
import { EBayApiError, EBayError, EBayInvalidGrant } from 'ebay-api/lib/errors';
import { AppError, createLogSerializer } from '../../errors';
import { fromEbayError, isInvalidGrant, redactEbayError } from '.';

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
    [409, 'EBAY_CONFLICT'],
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

describe('redactEbayError', () => {
  const ALLOWED_KEYS = ['code', 'message', 'method', 'status', 'url'];

  it('should keep only message, code, method, URL without query and status', () => {
    const safe = redactEbayError(secretAxiosError(500)) as Record<string, unknown>;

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
    const safe = redactEbayError(secretAxiosError()) as Record<string, unknown>;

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
    expect(redactEbayError(value)).toBeUndefined();
  });
});

describe('log serializer with the eBay redactor', () => {
  const serializer = createLogSerializer([redactEbayError]);

  it('should redact an AxiosError nested as the cause of a generic Error', () => {
    const output = serialize(serializer(new Error('wrapper', { cause: secretAxiosError(500) })));

    expect(output).toContain('wrapper');
    expect(output).toContain('500');
    for (const secret of SECRETS) expect(output).not.toContain(secret);
  });
});

/** Error as ebay-api throws it for a REST call: request headers and response body in `meta`. */
const secretLibError = (status: number | undefined, ErrorClass = EBayApiError) =>
  new ErrorClass(
    'SECRET_BODY_MARKER message',
    'SECRET_BODY_MARKER description',
    {
      message: 'SECRET_BODY_MARKER',
      ...(status === undefined
        ? {}
        : {
            res: {
              status,
              statusText: 'Nope',
              headers: { 'x-echo': 'SECRET_ACCESS_MARKER' },
              data: { errors: [{ message: 'SECRET_BODY_MARKER' }] },
            },
          }),
      req: {
        url: `${TOKEN_URL}?token=SECRET_QUERY_MARKER`,
        method: 'get',
        headers: { Authorization: 'Bearer SECRET_ACCESS_MARKER' },
        params: { q: 'SECRET_QUERY_MARKER' },
      },
    } as never,
    1001,
    {} as never,
  );

describe('fromEbayError with ebay-api errors', () => {
  it.each([
    [401, 'EBAY_AUTH_EXPIRED'],
    [429, 'EBAY_RATE_LIMIT'],
    [409, 'EBAY_CONFLICT'],
    [400, 'EBAY_API_ERROR'],
    [500, 'EBAY_API_ERROR'],
  ])('should map a library error with an eBay %i response to %s', (ebayStatus, code) => {
    const original = secretLibError(ebayStatus);

    const error = fromEbayError(original);

    expect(error.code).toBe(code);
    expect(error.cause).toBe(original);
    for (const secret of SECRETS) expect(error.message).not.toContain(secret);
  });

  it('should map a library error without response to EBAY_API_ERROR', () => {
    expect(fromEbayError(secretLibError(undefined)).code).toBe('EBAY_API_ERROR');
  });

  it('should map a bare EBayError (no meta) to EBAY_API_ERROR', () => {
    expect(fromEbayError(new EBayError('no call')).code).toBe('EBAY_API_ERROR');
  });
});

/** Trading failure as ebay-api throws it (HTTP 200 + Ack Failure): the parsed answer is in `meta`. */
const tradingFailure = (errors: unknown) =>
  new EBayApiError(
    'Trading failure',
    'Trading failure',
    { Ack: 'Failure', Errors: errors } as never,
    1001,
    {} as never,
  );

describe('fromEbayError with Trading quota errors', () => {
  it.each(['518', '218050'])(
    'should map the quota code %s (single error object) to EBAY_RATE_LIMIT',
    (code) => {
      // Given
      const original = tradingFailure({ ErrorCode: code });

      // When
      const error = fromEbayError(original);

      // Then
      expect(error.code).toBe('EBAY_RATE_LIMIT');
      expect(error.cause).toBe(original);
    },
  );

  it('should map a quota code found in any error of an array to EBAY_RATE_LIMIT', () => {
    // Given
    const original = tradingFailure([{ ErrorCode: '17' }, { ErrorCode: 218050 }]);

    // When
    const error = fromEbayError(original);

    // Then
    expect(error.code).toBe('EBAY_RATE_LIMIT');
  });

  it('should map a Trading business failure to EBAY_REQUEST_REJECTED with the first error code as a number', () => {
    // Given
    const original = tradingFailure([
      { ErrorCode: '515', ShortMessage: 'secret-ebay-short', LongMessage: 'secret-ebay-long' },
      { ErrorCode: '21916736' },
    ]);

    // When
    const error = fromEbayError(original);

    // Then
    expect(error.code).toBe('EBAY_REQUEST_REJECTED');
    expect(error.message).toBe('eBay rejected the request');
    expect(error.details).toEqual({ ebayErrorCode: 515 });
    expect(error.cause).toBe(original);
  });

  it('should keep EBAY_API_ERROR when the first Trading error is a SystemError', () => {
    // Given
    const original = tradingFailure([{ ErrorCode: '10007', ErrorClassification: 'SystemError' }]);

    // When
    const error = fromEbayError(original);

    // Then
    expect(error.code).toBe('EBAY_API_ERROR');
  });
});

describe('fromEbayError with Trading warnings', () => {
  const warning = {
    ErrorCode: '10001',
    SeverityCode: 'Warning',
    ErrorClassification: 'RequestError',
  };

  it('should map a refused token to EBAY_AUTH_EXPIRED when a Warning comes before the Error', () => {
    // Given
    const original = new EBayApiError(
      'Trading failure',
      'Trading failure',
      {
        Ack: 'Failure',
        Errors: [warning, { ErrorCode: '931', SeverityCode: 'Error' }],
      } as never,
      10001,
      {} as never,
    );

    // When
    const error = fromEbayError(original);

    // Then
    expect(error.code).toBe('EBAY_AUTH_EXPIRED');
  });

  it('should map the first Error to EBAY_REQUEST_REJECTED when a Warning comes before it', () => {
    // Given
    const original = tradingFailure([
      warning,
      { ErrorCode: '21916736', SeverityCode: 'Error', ErrorClassification: 'RequestError' },
    ]);

    // When
    const error = fromEbayError(original);

    // Then
    expect(error.code).toBe('EBAY_REQUEST_REJECTED');
    expect(error.details).toEqual({ ebayErrorCode: 21916736 });
  });

  it('should map to EBAY_API_ERROR when a Warning comes before an Error that is a SystemError', () => {
    // Given
    const original = tradingFailure([
      warning,
      { ErrorCode: '10007', SeverityCode: 'Error', ErrorClassification: 'SystemError' },
    ]);

    // When
    const error = fromEbayError(original);

    // Then
    expect(error.code).toBe('EBAY_API_ERROR');
  });

  it('should let the first Error decide when a later Error is a SystemError', () => {
    // Given
    const original = tradingFailure([
      { ErrorCode: '515', SeverityCode: 'Error', ErrorClassification: 'RequestError' },
      { ErrorCode: '10007', SeverityCode: 'Error', ErrorClassification: 'SystemError' },
    ]);

    // When
    const error = fromEbayError(original);

    // Then
    expect(error.code).toBe('EBAY_REQUEST_REJECTED');
    expect(error.details).toEqual({ ebayErrorCode: 515 });
  });
});

describe('isInvalidGrant', () => {
  const invalidGrantAxios = () => {
    const error = secretAxiosError(400);
    (error.response as { data: unknown }).data = {
      error: 'invalid_grant',
      error_description: 'the provided authorization refresh token is invalid',
    };
    return error;
  };

  it('should detect an axios invalid_grant response from the token endpoint', () => {
    expect(isInvalidGrant(invalidGrantAxios())).toBe(true);
  });

  it('should detect the ebay-api EBayInvalidGrant error', () => {
    expect(isInvalidGrant(secretLibError(400, EBayInvalidGrant))).toBe(true);
  });

  it.each([
    ['another OAuth error', { error: 'invalid_client' }],
    ['a REST error body', { errors: [] }],
    ['no body', undefined],
    ['a string body', 'invalid_grant'],
  ])('should not treat an axios 400 with %s as invalid_grant', (_label, data) => {
    const error = secretAxiosError(400);
    (error.response as { data: unknown }).data = data;

    expect(isInvalidGrant(error)).toBe(false);
  });

  it.each([
    ['a network error', secretAxiosError()],
    ['another library error', secretLibError(400)],
    ['a plain Error', new Error('invalid_grant')],
    ['an object faking it', { response: { data: { error: 'invalid_grant' } } }],
    ['undefined', undefined],
  ])('should return false for %s', (_label, value) => {
    expect(isInvalidGrant(value)).toBe(false);
  });
});

describe('redactEbayError with ebay-api errors', () => {
  const ALLOWED_KEYS = ['name', 'errorCode', 'method', 'status', 'url'];

  it('should keep only name, eBay error code, method, URL without query and status', () => {
    const safe = redactEbayError(secretLibError(500)) as Record<string, unknown>;

    expect(Object.keys(safe).every((key) => ALLOWED_KEYS.includes(key))).toBe(true);
    expect(safe).toEqual({
      name: 'EBayApiError',
      errorCode: 1001,
      method: 'GET',
      url: TOKEN_URL,
      status: 500,
    });
    for (const secret of SECRETS) expect(serialize(safe)).not.toContain(secret);
  });

  it('should handle a library error without meta', () => {
    expect(redactEbayError(new EBayError('no call'))).toEqual({
      name: 'EBayError',
      errorCode: undefined,
      method: undefined,
      url: undefined,
      status: undefined,
    });
  });

  it('should handle a library error whose meta is null', () => {
    const error = new EBayApiError('x', '', null as never);

    expect(redactEbayError(error)).toMatchObject({ name: 'EBayApiError', status: undefined });
    expect(fromEbayError(error).code).toBe('EBAY_API_ERROR');
  });

  it('should redact a library error nested as the cause of an AppError', () => {
    const serializer = createLogSerializer([redactEbayError]);

    const output = serialize(serializer(fromEbayError(secretLibError(503))));

    expect(output).toContain('EBAY_API_ERROR');
    expect(output).toContain('503');
    for (const secret of SECRETS) expect(output).not.toContain(secret);
  });
});

describe('ebay-api errors from another copy of the library (instanceof fails)', () => {
  /** Same shape as the library errors, but a different class (duplicated dependency, Jest registry). */
  const foreignLibError = (name: string, status: number) => {
    const error = new Error('SECRET_BODY_MARKER') as Error & { meta: unknown; errorCode: number };
    error.name = name;
    error.meta = {
      req: {
        method: 'get',
        url: `${TOKEN_URL}?q=SECRET_QUERY_MARKER`,
        headers: { a: 'SECRET_ACCESS_MARKER' },
      },
      res: { status, data: 'SECRET_BODY_MARKER' },
    };
    error.errorCode = 7;
    return error;
  };

  it('should still be redacted', () => {
    const safe = redactEbayError(foreignLibError('EBayApiError', 503));

    expect(safe).toEqual({
      name: 'EBayApiError',
      errorCode: 7,
      method: 'GET',
      url: TOKEN_URL,
      status: 503,
    });
  });

  it('should still be translated from its eBay status', () => {
    expect(fromEbayError(foreignLibError('EBayApiError', 429)).code).toBe('EBAY_RATE_LIMIT');
  });

  it('should still detect invalid_grant', () => {
    expect(isInvalidGrant(foreignLibError('EBayInvalidGrant', 400))).toBe(true);
    expect(isInvalidGrant(foreignLibError('EBayApiError', 400))).toBe(false);
  });

  it.each([
    ['an error with meta but another name', Object.assign(new Error('x'), { meta: {} })],
    ['an EBay-named error without meta', Object.assign(new Error('x'), { name: 'EBayApiError' })],
    ['a plain object', { name: 'EBayApiError', meta: {} }],
  ])('should ignore %s', (_label, value) => {
    expect(redactEbayError(value)).toBeUndefined();
    expect(fromEbayError(value).code).toBe('INTERNAL_ERROR');
  });
});
