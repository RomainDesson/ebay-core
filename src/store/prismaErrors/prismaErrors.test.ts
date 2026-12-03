import { inspect } from 'node:util';
import { AppError, createLogSerializer } from '../../errors';
import { Prisma } from '../../generated/prisma/client';
import { isPrismaError, redactPrismaError, redactPrismaLog, StoreError, toStoreError } from '.';

const CLIENT_VERSION = '7.10.1';
const ACCESS_MARKER = 'MARKER-ACCESS-123';
const REFRESH_MARKER = 'MARKER-REFRESH-456';

/** Simulates the Prisma habit of echoing the failing call and its arguments in the message. */
const ECHOED_CALL = `Invalid \`prisma.token.upsert()\` invocation:\n{ data: { accessToken: "${ACCESS_MARKER}", refreshTokenEncrypted: "${REFRESH_MARKER}" } }`;

const knownRequestError = () =>
  new Prisma.PrismaClientKnownRequestError(ECHOED_CALL, {
    code: 'P2002',
    clientVersion: CLIENT_VERSION,
    meta: { target: ['accountId'], accessToken: ACCESS_MARKER, refreshToken: REFRESH_MARKER },
  });
const validationError = () =>
  new Prisma.PrismaClientValidationError(ECHOED_CALL, { clientVersion: CLIENT_VERSION });
const unknownRequestError = () =>
  new Prisma.PrismaClientUnknownRequestError(ECHOED_CALL, { clientVersion: CLIENT_VERSION });
const initializationError = () =>
  new Prisma.PrismaClientInitializationError(ECHOED_CALL, CLIENT_VERSION, 'P1001');
const rustPanicError = () => new Prisma.PrismaClientRustPanicError(ECHOED_CALL, CLIENT_VERSION);

const prismaErrors: [string, () => Error][] = [
  ['PrismaClientKnownRequestError', knownRequestError],
  ['PrismaClientUnknownRequestError', unknownRequestError],
  ['PrismaClientValidationError', validationError],
  ['PrismaClientInitializationError', initializationError],
  ['PrismaClientRustPanicError', rustPanicError],
];

const expectNoMarker = (text: string) => {
  expect(text).not.toContain(ACCESS_MARKER);
  expect(text).not.toContain(REFRESH_MARKER);
  expect(text).not.toContain('prisma.token.upsert');
};

describe('prismaErrors', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('isPrismaError', () => {
    it.each(prismaErrors)('should return true for a %s', (_name, build) => {
      expect(isPrismaError(build())).toBe(true);
    });

    it('should return true for any error whose name starts with PrismaClient', () => {
      const error = new Error('x');
      error.name = 'PrismaClientSomethingNewError';

      expect(isPrismaError(error)).toBe(true);
    });

    it.each([
      ['a plain Error', new Error('boom')],
      ['a TypeError', new TypeError('boom')],
      [
        'an AppError-like object',
        { name: 'AppError', code: 'INTERNAL_ERROR', status: 500, message: 'x' },
      ],
      ['a string', 'PrismaClientValidationError'],
      ['null', null],
      ['undefined', undefined],
      ['a number', 42],
    ])('should return false for %s', (_label, value) => {
      expect(isPrismaError(value)).toBe(false);
    });
  });

  describe('redactPrismaError', () => {
    it('should keep the name and the P code of a PrismaClientKnownRequestError', () => {
      expect(redactPrismaError(knownRequestError())).toStrictEqual({
        name: 'PrismaClientKnownRequestError',
        code: 'P2002',
      });
    });

    it('should keep only the name of a PrismaClientValidationError', () => {
      expect(redactPrismaError(validationError())).toStrictEqual({
        name: 'PrismaClientValidationError',
      });
    });

    it('should keep only the name of a PrismaClientUnknownRequestError', () => {
      expect(redactPrismaError(unknownRequestError())).toStrictEqual({
        name: 'PrismaClientUnknownRequestError',
      });
    });

    it('should not use the errorCode of a PrismaClientInitializationError', () => {
      expect(redactPrismaError(initializationError())).toStrictEqual({
        name: 'PrismaClientInitializationError',
      });
    });

    it('should keep only the name of a PrismaClientRustPanicError', () => {
      expect(redactPrismaError(rustPanicError())).toStrictEqual({
        name: 'PrismaClientRustPanicError',
      });
    });

    it.each(prismaErrors)(
      'should never keep the message, stack, meta, cause or clientVersion of a %s',
      (_name, build) => {
        const error = build();
        (error as Error & { cause?: unknown }).cause = new Error(ACCESS_MARKER);

        const result = redactPrismaError(error);

        expect(Object.keys(result).sort()).toEqual('code' in result ? ['code', 'name'] : ['name']);
        expectNoMarker(JSON.stringify(result));
        expectNoMarker(String(Object.values(result)));
        expect(JSON.stringify(result)).not.toContain(CLIENT_VERSION);
      },
    );

    it.each([
      ['a code that is not a Prisma code', 'ECONNREFUSED'],
      ['a code with too many digits', 'P20021'],
      ['a non-string code', 2002],
    ])('should drop %s', (_label, code) => {
      const error = Object.assign(new Error(ACCESS_MARKER), {
        name: 'PrismaClientKnownRequestError',
        code,
      });

      expect(redactPrismaError(error)).toStrictEqual({ name: 'PrismaClientKnownRequestError' });
    });

    it('should keep only the name of a non-Prisma error', () => {
      const error = new TypeError(`cannot read ${ACCESS_MARKER}`);

      const result = redactPrismaError(error);

      expect(result).toStrictEqual({ name: 'TypeError' });
      expectNoMarker(JSON.stringify(result));
    });

    it.each([
      ['a string', `failure ${ACCESS_MARKER}`],
      ['null', null],
      ['undefined', undefined],
      ['a plain object', { name: 'PrismaClientValidationError', message: ACCESS_MARKER }],
    ])('should return UnknownError for %s', (_label, value) => {
      expect(redactPrismaError(value)).toStrictEqual({ name: 'UnknownError' });
    });
  });

  describe('StoreError', () => {
    it('should describe the operation and the Prisma name and code', () => {
      const error = new StoreError('save tokens', {
        name: 'PrismaClientKnownRequestError',
        code: 'P2002',
      });

      expect(error).toBeInstanceOf(Error);
      expect(error).toBeInstanceOf(StoreError);
      expect(error.name).toBe('StoreError');
      expect(error.operation).toBe('save tokens');
      expect(error.prisma).toStrictEqual({ name: 'PrismaClientKnownRequestError', code: 'P2002' });
      expect(error.message).toBe(
        'Database operation failed: save tokens (PrismaClientKnownRequestError P2002)',
      );
      expect(error.cause).toBeUndefined();
      expect('cause' in error).toBe(false);
    });

    it('should omit the code from the message when there is none', () => {
      const error = new StoreError('save tokens', { name: 'PrismaClientValidationError' });

      expect(error.message).toBe(
        'Database operation failed: save tokens (PrismaClientValidationError)',
      );
    });
  });

  describe('toStoreError', () => {
    it('should wrap a Prisma error into a redacted StoreError', () => {
      const error = toStoreError('save tokens', knownRequestError());

      expect(error).toBeInstanceOf(StoreError);
      expect(error.operation).toBe('save tokens');
      expect(error.prisma).toStrictEqual({ name: 'PrismaClientKnownRequestError', code: 'P2002' });
      expect(error.message).toBe(
        'Database operation failed: save tokens (PrismaClientKnownRequestError P2002)',
      );
      expect('cause' in error).toBe(false);
    });

    it.each(prismaErrors)('should never carry the original data of a %s', (_name, build) => {
      const error = toStoreError('save tokens', build());

      expectNoMarker(error.message);
      expectNoMarker(String(error));
      expectNoMarker(String(error.stack));
      expectNoMarker(JSON.stringify(error));
      for (const key of Object.getOwnPropertyNames(error)) {
        expectNoMarker(JSON.stringify((error as unknown as Record<string, unknown>)[key]) ?? '');
      }
    });

    it('should wrap a non-Error value as an UnknownError', () => {
      const error = toStoreError('get tokens', ACCESS_MARKER);

      expect(error.prisma).toStrictEqual({ name: 'UnknownError' });
      expect(error.message).toBe('Database operation failed: get tokens (UnknownError)');
    });
  });

  describe('redactPrismaLog', () => {
    it.each(prismaErrors)('should reduce a %s to its name and Prisma code only', (_name, build) => {
      const error = build();

      expect(redactPrismaLog(error)).toStrictEqual(redactPrismaError(error));
    });

    it('should keep the P code of a PrismaClientKnownRequestError', () => {
      expect(redactPrismaLog(knownRequestError())).toStrictEqual({
        name: 'PrismaClientKnownRequestError',
        code: 'P2002',
      });
    });

    it.each([
      ['a plain Error', new Error(ACCESS_MARKER)],
      ['a StoreError', new StoreError('save tokens', { name: 'PrismaClientValidationError' })],
      ['a string', 'PrismaClientValidationError'],
      ['null', null],
      ['undefined', undefined],
    ])('should return undefined for %s (not handled)', (_label, value) => {
      expect(redactPrismaLog(value)).toBeUndefined();
    });

    it.each(prismaErrors)(
      'should log no data of a raw %s nested as the cause of an AppError',
      (name, build) => {
        const serialize = createLogSerializer([redactPrismaLog]);
        const error = new AppError('INTERNAL_ERROR', 'Internal server error', { cause: build() });

        const output = inspect(serialize(error), { depth: Infinity });

        expectNoMarker(output);
        expect(output).toContain('INTERNAL_ERROR');
        expect(output).toContain(name);
      },
    );
  });
});
