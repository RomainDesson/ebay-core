import { randomBytes } from 'node:crypto';
import { createTokenCipher } from '../../crypto/tokenCipher';
import { Prisma } from '../../generated/prisma/client';
import {
  AccountNotConnectableError,
  DEFAULT_ACCOUNT_ID,
  DEFAULT_ACCOUNT_LABEL,
} from '../accountStore';
import { StoreError } from '../prismaErrors';
import { PrismaAccountStore } from '.';

type AccountPrisma = ConstructorParameters<typeof PrismaAccountStore>[0];

const ACCOUNT_ID = '11111111-2222-4333-8444-555555555555';
const SCOPES = [
  'https://api.ebay.com/oauth/api_scope',
  'https://api.ebay.com/oauth/api_scope/sell.inventory',
];
const SECRET = 'MARKER-SECRET-789';
const cipher = createTokenCipher(randomBytes(32));

const CREATED_AT = new Date('2026-12-03T10:00:00Z');
const accountRow = (overrides: Record<string, unknown> = {}) => ({
  id: ACCOUNT_ID,
  label: 'Shop',
  status: 'PENDING',
  ebayUserId: null,
  marketplaceId: 'EBAY_FR',
  scopes: SCOPES,
  createdAt: CREATED_AT,
  updatedAt: CREATED_AT,
  ...overrides,
});

/** Only `account` is given: any access to `token` or `$transaction` would throw. */
const createFakePrisma = () => {
  const fake = {
    account: {
      upsert: jest.fn().mockResolvedValue({ id: DEFAULT_ACCOUNT_ID }),
      update: jest.fn().mockResolvedValue({ id: ACCOUNT_ID }),
      create: jest.fn().mockResolvedValue(accountRow()),
      findUnique: jest.fn().mockResolvedValue(accountRow()),
    },
  };
  return { fake, prisma: fake as unknown as AccountPrisma };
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

describe('PrismaAccountStore', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('should expose a fixed uuid and label for the default account', () => {
    expect(DEFAULT_ACCOUNT_ID).toBe('00000000-0000-4000-8000-000000000001');
    expect(DEFAULT_ACCOUNT_LABEL).toBe('default');
  });

  describe('ensureDefaultAccount', () => {
    it('should create the default account if missing without overwriting an existing one', async () => {
      const { fake, prisma } = createFakePrisma();

      await new PrismaAccountStore(prisma, cipher).ensureDefaultAccount({
        marketplaceId: 'EBAY_FR',
        scopes: SCOPES,
      });

      expect(fake.account.upsert).toHaveBeenCalledTimes(1);
      expect(fake.account.upsert).toHaveBeenCalledWith({
        where: { id: DEFAULT_ACCOUNT_ID },
        create: {
          id: DEFAULT_ACCOUNT_ID,
          label: 'default',
          marketplaceId: 'EBAY_FR',
          scopes: SCOPES,
        },
        update: {},
      });
      expect(fake.account.update).not.toHaveBeenCalled();
    });

    it('should resolve to the default account id', async () => {
      const { prisma } = createFakePrisma();

      await expect(
        new PrismaAccountStore(prisma, cipher).ensureDefaultAccount({
          marketplaceId: 'EBAY_DE',
          scopes: [],
        }),
      ).resolves.toBe(DEFAULT_ACCOUNT_ID);
    });

    it('should reject with a redacted StoreError when prisma rejects', async () => {
      const { fake, prisma } = createFakePrisma();
      fake.account.upsert.mockRejectedValue(
        new Prisma.PrismaClientInitializationError(
          `Can't reach database server at \`db:5432\` ${SECRET}`,
          '7.10.1',
          'P1001',
        ),
      );

      const error = await rejectionOf(
        new PrismaAccountStore(prisma, cipher).ensureDefaultAccount({
          marketplaceId: 'EBAY_FR',
          scopes: SCOPES,
        }),
      );

      expect(error).toBeInstanceOf(StoreError);
      expect(error).toMatchObject({
        operation: 'ensure default account',
        prisma: { name: 'PrismaClientInitializationError' },
        message:
          'Database operation failed: ensure default account (PrismaClientInitializationError)',
      });
      expect('cause' in error).toBe(false);
      expect(JSON.stringify(error)).not.toContain(SECRET);
      expect(String(error.stack)).not.toContain(SECRET);
    });
  });

  describe('setStatus', () => {
    it.each(['PENDING', 'CONNECTED', 'NEEDS_REAUTH'] as const)(
      'should update the status of the account to %s',
      async (status) => {
        const { fake, prisma } = createFakePrisma();

        await expect(
          new PrismaAccountStore(prisma, cipher).setStatus(ACCOUNT_ID, status),
        ).resolves.toBeUndefined();

        expect(fake.account.update).toHaveBeenCalledTimes(1);
        expect(fake.account.update).toHaveBeenCalledWith({
          where: { id: ACCOUNT_ID },
          data: { status },
        });
        expect(fake.account.upsert).not.toHaveBeenCalled();
      },
    );

    it('should reject with a redacted StoreError when prisma rejects', async () => {
      const { fake, prisma } = createFakePrisma();
      fake.account.update.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError(`Record to update not found. ${SECRET}`, {
          code: 'P2025',
          clientVersion: '7.10.1',
          meta: { secret: SECRET },
        }),
      );

      const error = await rejectionOf(
        new PrismaAccountStore(prisma, cipher).setStatus(ACCOUNT_ID, 'CONNECTED'),
      );

      expect(error).toBeInstanceOf(StoreError);
      expect(error).toMatchObject({
        operation: 'set account status',
        prisma: { name: 'PrismaClientKnownRequestError', code: 'P2025' },
        message:
          'Database operation failed: set account status (PrismaClientKnownRequestError P2025)',
      });
      expect('cause' in error).toBe(false);
      expect(JSON.stringify(error)).not.toContain(SECRET);
      expect(String(error.stack)).not.toContain(SECRET);
    });
  });

  describe('create', () => {
    it('should create a PENDING account and return it without Prisma-only fields', async () => {
      const { fake, prisma } = createFakePrisma();

      const account = await new PrismaAccountStore(prisma, cipher).create({
        label: 'Shop',
        marketplaceId: 'EBAY_FR',
        scopes: SCOPES,
      });

      expect(fake.account.create).toHaveBeenCalledWith({
        data: { label: 'Shop', marketplaceId: 'EBAY_FR', scopes: SCOPES, status: 'PENDING' },
      });
      expect(account).toEqual({
        id: ACCOUNT_ID,
        label: 'Shop',
        status: 'PENDING',
        ebayUserId: null,
        marketplaceId: 'EBAY_FR',
        scopes: SCOPES,
        createdAt: CREATED_AT,
      });
    });

    it('should reject with a StoreError when prisma rejects', async () => {
      const { fake, prisma } = createFakePrisma();
      fake.account.create.mockRejectedValue(new Error(SECRET));

      const error = await rejectionOf(
        new PrismaAccountStore(prisma, cipher).create({
          label: 'x',
          marketplaceId: 'm',
          scopes: [],
        }),
      );

      expect(error).toBeInstanceOf(StoreError);
      expect(error.message).toContain('create account');
      expect(String(error.stack)).not.toContain(SECRET);
    });
  });

  describe('get', () => {
    it('should return the account', async () => {
      const { fake, prisma } = createFakePrisma();

      const account = await new PrismaAccountStore(prisma, cipher).get(ACCOUNT_ID);

      expect(fake.account.findUnique).toHaveBeenCalledWith({ where: { id: ACCOUNT_ID } });
      expect(account?.id).toBe(ACCOUNT_ID);
      expect(account).not.toHaveProperty('updatedAt');
    });

    it('should return null for an unknown account', async () => {
      const { fake, prisma } = createFakePrisma();
      fake.account.findUnique.mockResolvedValue(null);

      await expect(new PrismaAccountStore(prisma, cipher).get(ACCOUNT_ID)).resolves.toBeNull();
    });

    it('should reject with a StoreError when prisma rejects', async () => {
      const { fake, prisma } = createFakePrisma();
      fake.account.findUnique.mockRejectedValue(new Error(SECRET));

      const error = await rejectionOf(new PrismaAccountStore(prisma, cipher).get(ACCOUNT_ID));

      expect(error).toBeInstanceOf(StoreError);
      expect(error.message).toContain('get account');
    });
  });

  describe('connect', () => {
    const tokens = {
      accessToken: 'MARKER-ACCESS',
      accessTokenExpiresAt: new Date('2026-12-03T12:00:00Z'),
      refreshToken: 'MARKER-REFRESH',
      refreshTokenExpiresAt: null,
    };

    it('should save tokens, eBay user id and CONNECTED in one nested (atomic) write', async () => {
      const { fake, prisma } = createFakePrisma();
      fake.account.update.mockResolvedValue(
        accountRow({ status: 'CONNECTED', ebayUserId: 'ebay-user-1' }),
      );

      const account = await new PrismaAccountStore(prisma, cipher).connect(ACCOUNT_ID, {
        tokens,
        ebayUserId: 'ebay-user-1',
      });

      expect(fake.account.update).toHaveBeenCalledTimes(1);
      const [args] = fake.account.update.mock.calls[0];
      // The status check is part of the update itself (atomic): no read-then-write race.
      expect(args.where).toEqual({
        id: ACCOUNT_ID,
        status: { in: ['PENDING', 'NEEDS_REAUTH'] },
      });
      expect(args.data.status).toBe('CONNECTED');
      expect(args.data.ebayUserId).toBe('ebay-user-1');
      const { create, update } = args.data.token.upsert;
      expect(create).toEqual(update);
      expect(create).toMatchObject({
        accessToken: 'MARKER-ACCESS',
        accessTokenExpiresAt: tokens.accessTokenExpiresAt,
        refreshTokenExpiresAt: null,
      });
      expect(JSON.stringify(args)).not.toContain('MARKER-REFRESH');
      expect(cipher.decrypt(create.refreshTokenEncrypted, ACCOUNT_ID)).toBe('MARKER-REFRESH');
      expect(account).toMatchObject({ status: 'CONNECTED', ebayUserId: 'ebay-user-1' });
    });

    it('should reject with a redacted StoreError when prisma rejects', async () => {
      const { fake, prisma } = createFakePrisma();
      fake.account.update.mockRejectedValue(new Error('MARKER-REFRESH'));

      const error = await rejectionOf(
        new PrismaAccountStore(prisma, cipher).connect(ACCOUNT_ID, { tokens, ebayUserId: 'u' }),
      );

      expect(error).toBeInstanceOf(StoreError);
      expect(error.message).toContain('connect account');
      expect(String(error.stack)).not.toContain('MARKER-REFRESH');
    });

    it('should reject with AccountNotConnectableError when no connectable account matches (P2025)', async () => {
      const { fake, prisma } = createFakePrisma();
      fake.account.update.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError(`No record found. MARKER-REFRESH`, {
          code: 'P2025',
          clientVersion: '7.10.1',
        }),
      );

      const error = await rejectionOf(
        new PrismaAccountStore(prisma, cipher).connect(ACCOUNT_ID, { tokens, ebayUserId: 'u' }),
      );

      expect(error).toBeInstanceOf(AccountNotConnectableError);
      expect(error).toMatchObject({ code: 'ACCOUNT_NOT_CONNECTABLE', accountId: ACCOUNT_ID });
      expect('cause' in error).toBe(false);
      expect(String(error.stack)).not.toContain('MARKER-REFRESH');
    });
  });
});
