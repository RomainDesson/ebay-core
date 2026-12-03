import { randomBytes } from 'node:crypto';
import { createTokenCipher, TokenDecryptionError } from '../../crypto/tokenCipher';
import type { AccountTokens } from '../tokenStore';
import { PrismaTokenStore, type TokenStorePrisma } from '.';

const ACCOUNT_ID = '11111111-2222-4333-8444-555555555555';
const REFRESH_TOKEN = 'v^1.1#i^1#refresh-token-in-clear';

const tokens = (overrides: Partial<AccountTokens> = {}): AccountTokens => ({
  accessToken: 'access-token',
  accessTokenExpiresAt: new Date('2026-12-03T12:00:00.000Z'),
  refreshToken: REFRESH_TOKEN,
  refreshTokenExpiresAt: new Date('2028-06-03T12:00:00.000Z'),
  ...overrides,
});

const createFakePrisma = () => {
  const upsertResult = { kind: 'upsert-promise' };
  const updateResult = { kind: 'update-promise' };
  const fake = {
    token: {
      upsert: jest.fn().mockReturnValue(upsertResult),
      findUnique: jest.fn(),
    },
    account: {
      update: jest.fn().mockReturnValue(updateResult),
    },
    $transaction: jest.fn().mockResolvedValue([{}, {}]),
  };
  return { fake, prisma: fake as unknown as TokenStorePrisma, upsertResult, updateResult };
};

/** Every string found (recursively) in the arguments of the given mock calls. */
const collectStrings = (value: unknown): string[] => {
  if (typeof value === 'string') return [value];
  if (value instanceof Date || value === null || typeof value !== 'object') return [];
  return Object.values(value).flatMap(collectStrings);
};

describe('PrismaTokenStore', () => {
  let key: Buffer;

  beforeEach(() => {
    jest.clearAllMocks();
    key = randomBytes(32);
  });

  describe('save', () => {
    it('should upsert the token and mark the account connected in one transaction', async () => {
      const { fake, prisma, upsertResult, updateResult } = createFakePrisma();
      const store = new PrismaTokenStore(prisma, createTokenCipher(key));

      await expect(store.save(ACCOUNT_ID, tokens())).resolves.toBeUndefined();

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
      expect(fake.account.update).toHaveBeenCalledTimes(1);
      expect(fake.account.update).toHaveBeenCalledWith({
        where: { id: ACCOUNT_ID },
        data: { status: 'CONNECTED' },
      });
      expect(fake.$transaction).toHaveBeenCalledTimes(1);
      expect(fake.$transaction).toHaveBeenCalledWith([upsertResult, updateResult]);
      expect(fake.$transaction.mock.calls[0][0][0]).toBe(upsertResult);
      expect(fake.$transaction.mock.calls[0][0][1]).toBe(updateResult);
    });

    it('should never send the refresh token in clear to prisma', async () => {
      const { fake, prisma } = createFakePrisma();
      const cipher = createTokenCipher(key);

      await new PrismaTokenStore(prisma, cipher).save(ACCOUNT_ID, tokens());

      const allArgs = [
        ...fake.token.upsert.mock.calls,
        ...fake.account.update.mock.calls,
        ...fake.$transaction.mock.calls,
      ];
      for (const text of collectStrings(allArgs)) {
        expect(text).not.toContain(REFRESH_TOKEN);
      }
      const { create, update } = fake.token.upsert.mock.calls[0][0];
      expect(create.refreshTokenEncrypted).toMatch(/^v1:/);
      expect(cipher.decrypt(create.refreshTokenEncrypted)).toBe(REFRESH_TOKEN);
      expect(cipher.decrypt(update.refreshTokenEncrypted)).toBe(REFRESH_TOKEN);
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

    it('should propagate a rejected transaction', async () => {
      const { fake, prisma } = createFakePrisma();
      const failure = new Error('database unreachable');
      fake.$transaction.mockRejectedValue(failure);

      await expect(
        new PrismaTokenStore(prisma, createTokenCipher(key)).save(ACCOUNT_ID, tokens()),
      ).rejects.toBe(failure);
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
      fake.token.findUnique.mockResolvedValue({
        accountId: ACCOUNT_ID,
        accessToken: 'access-token',
        accessTokenExpiresAt: new Date('2026-12-03T12:00:00.000Z'),
        refreshTokenEncrypted: cipher.encrypt(REFRESH_TOKEN),
        refreshTokenExpiresAt: new Date('2028-06-03T12:00:00.000Z'),
        updatedAt: new Date('2026-12-01T00:00:00.000Z'),
      });

      const result = await new PrismaTokenStore(prisma, cipher).get(ACCOUNT_ID);

      expect(result).toStrictEqual(tokens());
    });

    it('should return a null refreshTokenExpiresAt as null', async () => {
      const { fake, prisma } = createFakePrisma();
      const cipher = createTokenCipher(key);
      fake.token.findUnique.mockResolvedValue({
        accountId: ACCOUNT_ID,
        accessToken: 'access-token',
        accessTokenExpiresAt: new Date('2026-12-03T12:00:00.000Z'),
        refreshTokenEncrypted: cipher.encrypt(REFRESH_TOKEN),
        refreshTokenExpiresAt: null,
        updatedAt: new Date('2026-12-01T00:00:00.000Z'),
      });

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

    it('should reject with a TokenDecryptionError when the row was encrypted with another key', async () => {
      const { fake, prisma } = createFakePrisma();
      fake.token.findUnique.mockResolvedValue({
        accountId: ACCOUNT_ID,
        accessToken: 'access-token',
        accessTokenExpiresAt: new Date('2026-12-03T12:00:00.000Z'),
        refreshTokenEncrypted: createTokenCipher(randomBytes(32)).encrypt(REFRESH_TOKEN),
        refreshTokenExpiresAt: null,
        updatedAt: new Date('2026-12-01T00:00:00.000Z'),
      });

      await expect(
        new PrismaTokenStore(prisma, createTokenCipher(key)).get(ACCOUNT_ID),
      ).rejects.toBeInstanceOf(TokenDecryptionError);
    });
  });
});
