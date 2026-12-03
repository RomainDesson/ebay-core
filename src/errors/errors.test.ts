import { inspect } from 'node:util';
import { AxiosError, AxiosHeaders, type InternalAxiosRequestConfig } from 'axios';
import { AppError, createLogSerializer, type LogRedactor, toAppError, toLogSafe } from '.';

const serialize = (value: unknown) => inspect(value, { depth: Infinity });

const SECRETS = [
  'SECRET_ACCESS_MARKER',
  'SECRET_BASIC_MARKER',
  'SECRET_REFRESH_MARKER',
  'SECRET_BODY_MARKER',
  'SECRET_QUERY_MARKER',
];

/** Real AxiosError carrying secrets everywhere axios puts request/response data. */
const secretAxiosError = (status?: number): AxiosError => {
  const config = {
    method: 'post',
    url: 'https://api.ebay.com/identity/v1/oauth2/token?token=SECRET_QUERY_MARKER',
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

describe('AppError', () => {
  it('should expose code, message and name, without any HTTP status', () => {
    const error = new AppError('NOT_FOUND', 'Missing thing');

    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(AppError);
    expect(error.code).toBe('NOT_FOUND');
    expect(error.message).toBe('Missing thing');
    expect(error.name).toBe('AppError');
    expect('status' in error).toBe(false);
  });

  it('should keep the cause and the details', () => {
    const cause = new Error('root cause');
    const details = [{ field: 'code', issue: 'required' }];

    const error = new AppError('VALIDATION_ERROR', 'Invalid input', { cause, details });

    expect(error.cause).toBe(cause);
    expect(error.details).toBe(details);
  });

  it('should have no details by default', () => {
    expect(new AppError('BAD_REQUEST', 'Bad').details).toBeUndefined();
  });
});

describe('toAppError', () => {
  it('should return an AppError unchanged (same instance)', () => {
    const original = new AppError('UNAUTHORIZED', 'No key');

    expect(toAppError(original)).toBe(original);
  });

  it.each([
    ['an Error', new Error('boom')],
    ['a string', 'boom'],
    ['undefined', undefined],
    ['an object', { status: 400 }],
  ])('should wrap %s in an INTERNAL_ERROR keeping the cause', (_label, original) => {
    const error = toAppError(original);

    expect(error).toBeInstanceOf(AppError);
    expect(error.code).toBe('INTERNAL_ERROR');
    expect(error.cause).toBe(original);
    expect(error.message).not.toBe('');
  });
});

describe('toLogSafe (no redactor)', () => {
  it('should describe an AppError with name, code, message and a log-safe cause', () => {
    const cause = new Error('root');
    const error = new AppError('EBAY_API_ERROR', 'eBay API request failed', { cause });

    expect(toLogSafe(error)).toEqual({
      name: 'AppError',
      code: 'EBAY_API_ERROR',
      message: 'eBay API request failed',
      cause: toLogSafe(cause),
    });
  });

  it('should include the details of an AppError when present', () => {
    const details = [{ field: 'code', issue: 'required' }];

    expect(toLogSafe(new AppError('VALIDATION_ERROR', 'Invalid', { details }))).toEqual({
      name: 'AppError',
      code: 'VALIDATION_ERROR',
      message: 'Invalid',
      details,
    });
  });

  it('should only keep name, code and message of an AppError without cause nor details', () => {
    const safe = toLogSafe(new AppError('NOT_FOUND', 'Missing')) as Record<string, unknown>;

    expect(safe).toEqual({ name: 'AppError', code: 'NOT_FOUND', message: 'Missing' });
    expect(safe).not.toHaveProperty('status');
  });

  it('should keep name, message and stack of a generic Error', () => {
    const error = new TypeError('boom');

    const safe = toLogSafe(error) as Record<string, unknown>;

    expect(safe).toMatchObject({ name: 'TypeError', message: 'boom', stack: error.stack });
    expect(String(safe.stack)).toContain('errors.test.ts');
  });

  it('should keep a string code of a generic Error but not a non-string one', () => {
    const withString = Object.assign(new Error('a'), { code: 'ECONNRESET' });
    const withNumber = Object.assign(new Error('b'), { code: 42 });

    expect(toLogSafe(withString)).toMatchObject({ code: 'ECONNRESET' });
    expect(toLogSafe(withNumber)).not.toHaveProperty('code');
  });

  it('should drop every other own property of a generic Error', () => {
    const error = Object.assign(new Error('boom'), {
      config: { headers: { Authorization: 'Bearer SECRET_ACCESS_MARKER' } },
      response: { data: 'SECRET_BODY_MARKER' },
      password: 'SECRET_PASSWORD_MARKER',
    });

    const safe = toLogSafe(error) as Record<string, unknown>;

    expect(Object.keys(safe).sort()).toEqual(['message', 'name', 'stack']);
    const output = serialize(safe);
    expect(output).not.toContain('SECRET_ACCESS_MARKER');
    expect(output).not.toContain('SECRET_BODY_MARKER');
    expect(output).not.toContain('SECRET_PASSWORD_MARKER');
  });

  it('should serialize the cause of a generic Error recursively', () => {
    const error = new Error('wrapper', {
      cause: Object.assign(new Error('inner'), { password: 'SECRET_PASSWORD_MARKER' }),
    });

    const safe = toLogSafe(error) as Record<string, unknown>;

    expect(safe.cause).toEqual(toLogSafe((error as Error).cause));
    const output = serialize(safe);
    expect(output).toContain('wrapper');
    expect(output).toContain('inner');
    expect(output).not.toContain('SECRET_PASSWORD_MARKER');
  });

  it('should already make an AxiosError safe without any redactor', () => {
    const safe = toLogSafe(secretAxiosError(500));
    const output = serialize(safe);

    expect(safe).not.toBeInstanceOf(AxiosError);
    for (const secret of SECRETS) expect(output).not.toContain(secret);
    for (const key of ['config', 'request', 'response', 'headers', 'data']) {
      expect(safe).not.toHaveProperty(key);
    }
  });

  it('should keep an AxiosError cause of an AppError safe', () => {
    const error = new AppError('EBAY_API_ERROR', 'eBay failed', { cause: secretAxiosError(500) });

    const output = serialize(toLogSafe(error));

    expect(output).toContain('EBAY_API_ERROR');
    for (const secret of SECRETS) expect(output).not.toContain(secret);
  });

  it.each([
    ['a number', 42],
    ['a boolean', true],
    ['undefined', undefined],
    ['null', null],
  ])('should return %s unchanged', (_label, value) => {
    expect(toLogSafe(value)).toBe(value);
  });

  it.each([
    ['a string', 'SECRET_VALUE_MARKER', 'string'],
    ['a plain object', { token: 'SECRET_VALUE_MARKER' }, 'object'],
    ['an array', ['SECRET_VALUE_MARKER'], 'object'],
    ['a function', () => 'SECRET_VALUE_MARKER', 'function'],
  ])('should only describe the type of %s, never its content', (_label, value, type) => {
    const safe = toLogSafe(value);

    expect(safe).toEqual({ type });
    expect(serialize(safe)).not.toContain('SECRET_VALUE_MARKER');
  });

  it('should only describe the type of a non-Error cause', () => {
    const error = new Error('wrapper', { cause: { token: 'SECRET_VALUE_MARKER' } });

    const safe = toLogSafe(error) as Record<string, unknown>;

    expect(safe.cause).toEqual({ type: 'object' });
  });

  it('should behave like a serializer without redactors', () => {
    const error = new AppError('INTERNAL_ERROR', 'x', { cause: new Error('y') });

    expect(createLogSerializer()(error)).toEqual(toLogSafe(error));
    expect(createLogSerializer([])(error)).toEqual(toLogSafe(error));
  });
});

describe('createLogSerializer (with redactors)', () => {
  class FakeSourceError extends Error {
    readonly secret = 'SECRET_SOURCE_MARKER';
    readonly isFakeSource = true;
  }

  const fakeRedactor: LogRedactor = (error) =>
    error instanceof FakeSourceError ? { source: 'fake', message: error.message } : undefined;

  it('should use the output of the first matching redactor', () => {
    const serializer = createLogSerializer([fakeRedactor]);

    expect(serializer(new FakeSourceError('db down'))).toEqual({
      source: 'fake',
      message: 'db down',
    });
  });

  it('should call each redactor with the value and fall through on undefined', () => {
    const skip = jest.fn<ReturnType<LogRedactor>, Parameters<LogRedactor>>(() => undefined);
    const second = jest.fn<ReturnType<LogRedactor>, Parameters<LogRedactor>>(() => ({
      redacted: 2,
    }));
    const error = new Error('x');

    expect(createLogSerializer([skip, second])(error)).toEqual({ redacted: 2 });
    expect(skip).toHaveBeenCalledWith(error);
    expect(second).toHaveBeenCalledWith(error);
  });

  it('should stop at the first redactor returning an object', () => {
    const first: LogRedactor = () => ({ redacted: 1 });
    const second = jest.fn<ReturnType<LogRedactor>, Parameters<LogRedactor>>(() => ({
      redacted: 2,
    }));

    expect(createLogSerializer([first, second])(new Error('x'))).toEqual({ redacted: 1 });
    expect(second).not.toHaveBeenCalled();
  });

  it('should fall back to the generic rules when no redactor matches', () => {
    const error = new Error('plain');

    expect(createLogSerializer([fakeRedactor])(error)).toEqual(toLogSafe(error));
  });

  it('should apply the redactors to causes, recursively', () => {
    const serializer = createLogSerializer([fakeRedactor]);
    const error = new AppError('INTERNAL_ERROR', 'outer', {
      cause: new Error('middle', { cause: new FakeSourceError('deep') }),
    });

    const safe = serializer(error) as { cause: { cause: unknown } };

    expect(safe.cause.cause).toEqual({ source: 'fake', message: 'deep' });
    expect(serialize(safe)).not.toContain('SECRET_SOURCE_MARKER');
  });

  it('should run the redactors before the AppError rule', () => {
    const redactAll: LogRedactor = () => ({ redacted: true });

    expect(createLogSerializer([redactAll])(new AppError('NOT_FOUND', 'x'))).toEqual({
      redacted: true,
    });
  });
});
