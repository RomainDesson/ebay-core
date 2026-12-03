import { randomBytes } from 'node:crypto';
import { createTokenCipher, TokenDecryptionError } from '../../crypto/tokenCipher';
import { Prisma } from '../../generated/prisma/client';
import { StoreError } from '../prismaErrors';
import { type AccountTokens, UnreadableTokenError } from '../tokenStore';
import { PrismaTokenStore } from '.';

type StorePrisma = ConstructorParameters<typeof PrismaTokenStore>[0];

const ACCOUNT_ID = '11111111-2222-4333-8444-555555555555';
const OTHER_ACCOUNT_ID = '99999999-2222-4333-8444-555555555555';
const REFRESH_TOKEN = 'v^1.1#i^1#refresh-token-in-clear';
const ECHOED_CALL =
  'Invalid `prisma.token.upsert()` invocation: { accessToken: "MARKER-ACCESS-123" }';

/** Asserts that the thrown error carries nothing of the original message (message, JSON, own props). */
const expectNoEcho = (error: Error) => {
  expect(error.message).not.toContain('MARKER-ACCESS-123');
  expect(String(error)).not.toContain('MARKER-ACCESS-123');
  expect(String(error.stack)).not.toContain('MARKER-ACCESS-123');
  expect(JSON.stringify(error)).not.toContain('MARKER-ACCESS-123');
  for (const key of Object.getOwnPropertyNames(error)) {
    const value = (error as unknown as Record<string, unknown>)[key];
    expect(value).not.toBeInstanceOf(Error);
    expect(JSON.stringify(value) ?? '').not.toContain('MARKER-ACCESS-123');
  }
};

/** Runs the promise and returns the error it rejects with. */
const rejectionOf = async (promise: Promise<unknown>): Promise<Error> => {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error('expected the promise to reject');
};

/** Like a PrismaPromise: lazy, it only rejects once awaited (never an unhandled rejection). */
const lazyRejection = (error: unknown): PromiseLike<never> => ({
  // biome-ignore lint/suspicious/noThenProperty: mimics the lazy PrismaPromise thenable
  then: (onFulfilled, onRejected) => Promise.reject(error).then(onFulfilled, onRejected),
});

const tokens = (overrides: Partial<AccountTokens> = {}): AccountTokens => ({
  accessToken: 'access-token',
  accessTokenExpiresAt: new Date('2026-12-03T12:00:00.000Z'),
  refreshToken: REFRESH_TOKEN,
  refreshTokenExpiresAt: new Date('2028-06-03T12:00:00.000Z'),
  ...overrides,
});

/** Only `token` is given: any access to `account` or `$transaction` would throw. */
const createFakePrisma = () => {
  const fake = {
    token: {
      upsert: jest.fn().mockResolvedValue({}),
      findUnique: jest.fn(),
    },
  };
  return { fake, prisma: fake as unknown as StorePrisma };
};

/** Every string found (recursively) in the arguments of the given mock calls. */
const collectStrings = (value: unknown): string[] => {
  if (typeof value === 'string') return [value];
  if (value instanceof Date || value === null || typeof value !== 'object') return [];
  return Object.values(value).flatMap(collectStrings);
};

/** Flips the first byte of the ciphertext part of a v1 payload. */
const alterCiphertext = (payload: string): string => {
  const parts = payload.split(':');
  const bytes = Buffer.from(parts[3], 'base64');
  bytes[0] ^= 0xff;
  parts[3] = bytes.toString('base64');
  return parts.join(':');
};

const storedRow = (refreshTokenEncrypted: string, overrides: Record<string, unknown> = {}) => ({
  accountId: ACCOUNT_ID,
  accessToken: 'access-token',
  accessTokenExpiresAt: new Date('2026-12-03T12:00:00.000Z'),
  refreshTokenEncrypted,
  refreshTokenExpiresAt: new Date('2028-06-03T12:00:00.000Z'),
  updatedAt: new Date('2026-12-01T00:00:00.000Z'),
  ...overrides,
});

describe('UnreadableTokenError', () => {
  it('should name the account in a token-free message', () => {
    const error = new UnreadableTokenError(ACCOUNT_ID);

    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('UnreadableTokenError');
    expect(error.code).toBe('TOKEN_UNREADABLE');
    expect(error.accountId).toBe(ACCOUNT_ID);
    expect(error.message).toBe(`Stored tokens of account ${ACCOUNT_ID} are unreadable`);
    expect('cause' in error).toBe(false);
  });
});

describe('PrismaTokenStore', () => {
  let key: Buffer;

  beforeEach(() => {
    jest.clearAllMocks();
    key = randomBytes(32);
  });

  describe('save', () => {
    it('should only upsert the token of the account', async () => {
      const { fake, prisma } = createFakePrisma();
      const store = new PrismaTokenStore(prisma, createTokenCipher(key));

      await expect(store.save(ACCOUNT_ID, tokens())).resolves.toBeUndefined();

      expect(fake.token.findUnique).not.toHaveBeenCalled();
      expect(fake.token.upsert).toHaveBeenCalledTimes(1);
      expect(fake.token.upsert).toHaveBeenCalledWith({
        where: { accountId: ACCOUNT_ID },
        create: {
          accountId: ACCOUNT_ID,
          accessToken: 'access-token',
          accessTokenExpiresAt: new Date('2026-12-03T12:00:00.000Z'),
          refreshTokenEncrypted: expect.any(String),
          refreshTokenExpiresAt: new Date('2028-06-03T12:00:00.000Z'),
        },
        update: {
          accessToken: 'access-token',
          accessTokenExpiresAt: new Date('2026-12-03T12:00:00.000Z'),
          refreshTokenEncrypted: expect.any(String),
          refreshTokenExpiresAt: new Date('2028-06-03T12:00:00.000Z'),
        },
      });
    });

    it('should never send the refresh token in clear to prisma', async () => {
      const { fake, prisma } = createFakePrisma();
      const cipher = createTokenCipher(key);

      await new PrismaTokenStore(prisma, cipher).save(ACCOUNT_ID, tokens());

      for (const text of collectStrings(fake.token.upsert.mock.calls)) {
        expect(text).not.toContain(REFRESH_TOKEN);
      }
      const { create, update } = fake.token.upsert.mock.calls[0][0];
      expect(create.refreshTokenEncrypted).toMatch(/^v1:/);
      expect(cipher.decrypt(create.refreshTokenEncrypted, ACCOUNT_ID)).toBe(REFRESH_TOKEN);
      expect(cipher.decrypt(update.refreshTokenEncrypted, ACCOUNT_ID)).toBe(REFRESH_TOKEN);
    });

    it('should bind the encrypted refresh token to the account id', async () => {
      const { fake, prisma } = createFakePrisma();
      const cipher = createTokenCipher(key);

      await new PrismaTokenStore(prisma, cipher).save(ACCOUNT_ID, tokens());

      const { create } = fake.token.upsert.mock.calls[0][0];
      expect(() => cipher.decrypt(create.refreshTokenEncrypted, OTHER_ACCOUNT_ID)).toThrow(
        TokenDecryptionError,
      );
    });

    it('should store a null refreshTokenExpiresAt as null', async () => {
      const { fake, prisma } = createFakePrisma();

      await new PrismaTokenStore(prisma, createTokenCipher(key)).save(
        ACCOUNT_ID,
        tokens({ refreshTokenExpiresAt: null }),
      );

      const { create, update } = fake.token.upsert.mock.calls[0][0];
      expect(create.refreshTokenExpiresAt).toBeNull();
      expect(update.refreshTokenExpiresAt).toBeNull();
    });

    it('should reject with a redacted StoreError when the upsert rejects with a known request error', async () => {
      const { fake, prisma } = createFakePrisma();
      fake.token.upsert.mockReturnValue(
        lazyRejection(
          new Prisma.PrismaClientKnownRequestError(ECHOED_CALL, {
            code: 'P2003',
            clientVersion: '7.10.1',
            meta: { accessToken: 'MARKER-ACCESS-123' },
          }),
        ),
      );

      const error = await rejectionOf(
        new PrismaTokenStore(prisma, createTokenCipher(key)).save(ACCOUNT_ID, tokens()),
      );

      expect(error).toBeInstanceOf(StoreError);
      expect((error as StoreError).operation).toBe('save tokens');
      expect((error as StoreError).prisma).toStrictEqual({
        name: 'PrismaClientKnownRequestError',
        code: 'P2003',
      });
      expect(error.message).toBe(
        'Database operation failed: save tokens (PrismaClientKnownRequestError P2003)',
      );
      expectNoEcho(error);
    });

    it('should reject with a redacted StoreError when the upsert rejects with a validation error', async () => {
      const { fake, prisma } = createFakePrisma();
      fake.token.upsert.mockReturnValue(
        lazyRejection(
          new Prisma.PrismaClientValidationError(ECHOED_CALL, { clientVersion: '7.10.1' }),
        ),
      );

      const error = await rejectionOf(
        new PrismaTokenStore(prisma, createTokenCipher(key)).save(ACCOUNT_ID, tokens()),
      );

      expect(error).toBeInstanceOf(StoreError);
      expect((error as StoreError).operation).toBe('save tokens');
      expect((error as StoreError).prisma).toStrictEqual({ name: 'PrismaClientValidationError' });
      expectNoEcho(error);
    });

    it('should reject with a StoreError when the upsert rejects with any other error', async () => {
      const { fake, prisma } = createFakePrisma();
      fake.token.upsert.mockReturnValue(
        lazyRejection(new Error(`database unreachable ${ECHOED_CALL}`)),
      );

      const error = await rejectionOf(
        new PrismaTokenStore(prisma, createTokenCipher(key)).save(ACCOUNT_ID, tokens()),
      );

      expect(error).toBeInstanceOf(StoreError);
      expect((error as StoreError).operation).toBe('save tokens');
      expect((error as StoreError).prisma).toStrictEqual({ name: 'Error' });
      expectNoEcho(error);
    });
  });

  describe('get', () => {
    it('should look the token up by account id and resolve null when there is none', async () => {
      const { fake, prisma } = createFakePrisma();
      fake.token.findUnique.mockResolvedValue(null);

      const result = await new PrismaTokenStore(prisma, createTokenCipher(key)).get(ACCOUNT_ID);

      expect(result).toBeNull();
      expect(fake.token.findUnique).toHaveBeenCalledTimes(1);
      expect(fake.token.findUnique).toHaveBeenCalledWith({ where: { accountId: ACCOUNT_ID } });
    });

    it('should return exactly the stored tokens with the refresh token decrypted', async () => {
      const { fake, prisma } = createFakePrisma();
      const cipher = createTokenCipher(key);
      fake.token.findUnique.mockResolvedValue(storedRow(cipher.encrypt(REFRESH_TOKEN, ACCOUNT_ID)));

      const result = await new PrismaTokenStore(prisma, cipher).get(ACCOUNT_ID);

      expect(result).toStrictEqual(tokens());
    });

    it('should return a null refreshTokenExpiresAt as null', async () => {
      const { fake, prisma } = createFakePrisma();
      const cipher = createTokenCipher(key);
      fake.token.findUnique.mockResolvedValue(
        storedRow(cipher.encrypt(REFRESH_TOKEN, ACCOUNT_ID), { refreshTokenExpiresAt: null }),
      );

      const result = await new PrismaTokenStore(prisma, cipher).get(ACCOUNT_ID);

      expect(result).toStrictEqual(tokens({ refreshTokenExpiresAt: null }));
    });

    it('should round-trip what save stored', async () => {
      const { fake, prisma } = createFakePrisma();
      const store = new PrismaTokenStore(prisma, createTokenCipher(key));
      await store.save(ACCOUNT_ID, tokens());
      fake.token.findUnique.mockResolvedValue({
        ...fake.token.upsert.mock.calls[0][0].create,
        updatedAt: new Date(),
      });

      await expect(store.get(ACCOUNT_ID)).resolves.toStrictEqual(tokens());
    });

    it('should reject with a redacted StoreError when findUnique rejects', async () => {
      const { fake, prisma } = createFakePrisma();
      fake.token.findUnique.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError(ECHOED_CALL, {
          code: 'P1001',
          clientVersion: '7.10.1',
        }),
      );

      const error = await rejectionOf(
        new PrismaTokenStore(prisma, createTokenCipher(key)).get(ACCOUNT_ID),
      );

      expect(error).toBeInstanceOf(StoreError);
      expect((error as StoreError).operation).toBe('get tokens');
      expect((error as StoreError).prisma).toStrictEqual({
        name: 'PrismaClientKnownRequestError',
        code: 'P1001',
      });
      expectNoEcho(error);
    });

    describe.each<[string, (cipherKey: Buffer) => string]>([
      [
        'encrypted with another key',
        () => createTokenCipher(randomBytes(32)).encrypt(REFRESH_TOKEN, ACCOUNT_ID),
      ],
      [
        'altered',
        (cipherKey) =>
          alterCiphertext(createTokenCipher(cipherKey).encrypt(REFRESH_TOKEN, ACCOUNT_ID)),
      ],
      [
        'encrypted for another account',
        (cipherKey) => createTokenCipher(cipherKey).encrypt(REFRESH_TOKEN, OTHER_ACCOUNT_ID),
      ],
    ])('when the stored refresh token was %s', (_label, payload) => {
      const getUnreadable = async () => {
        const { fake, prisma } = createFakePrisma();
        const encrypted = payload(key);
        fake.token.findUnique.mockResolvedValue(storedRow(encrypted));
        const error = await rejectionOf(
          new PrismaTokenStore(prisma, createTokenCipher(key)).get(ACCOUNT_ID),
        );
        return { error, encrypted };
      };

      it('should reject with an UnreadableTokenError for the account', async () => {
        const { error } = await getUnreadable();

        expect(error).toBeInstanceOf(UnreadableTokenError);
        expect((error as UnreadableTokenError).accountId).toBe(ACCOUNT_ID);
        expect((error as UnreadableTokenError).code).toBe('TOKEN_UNREADABLE');
        expect(error.message).toBe(`Stored tokens of account ${ACCOUNT_ID} are unreadable`);
      });

      it('should not reject with a crypto TokenDecryptionError nor a StoreError', async () => {
        const { error } = await getUnreadable();

        expect(error).not.toBeInstanceOf(TokenDecryptionError);
        expect(error).not.toBeInstanceOf(StoreError);
      });

      it('should not chain the decryption error as cause nor leak any token', async () => {
        const { error, encrypted } = await getUnreadable();

        expect('cause' in error).toBe(false);
        for (const prop of Object.getOwnPropertyNames(error)) {
          expect((error as unknown as Record<string, unknown>)[prop]).not.toBeInstanceOf(Error);
        }
        const dump = `${String(error)} ${String(error.stack)} ${JSON.stringify(error)}`;
        expect(dump).not.toContain(REFRESH_TOKEN);
        expect(dump).not.toContain(encrypted);
        expect(dump).not.toContain('access-token');
      });
    });
  });
});
