import { randomBytes } from 'node:crypto';
import { createTokenCipher } from '../../crypto/tokenCipher';
import { Prisma } from '../../generated/prisma/client';
import {
  AccountNotConnectableError,
  EbayAccountAlreadyLinkedError,
  EbayAccountMismatchError,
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

/** No `token` model: any access to it would throw. Transactions run on the same fake. */
const createFakePrisma = () => {
  const fake = {
    $queryRaw: jest.fn().mockResolvedValue([]),
    // Both Prisma forms: a callback, or a list of statements.
    $transaction: jest.fn(
      async (work: ((tx: unknown) => Promise<unknown>) | Promise<unknown>[]): Promise<unknown> =>
        Array.isArray(work) ? Promise.all(work) : work(fake),
    ),
    account: {
      update: jest.fn().mockResolvedValue({ id: ACCOUNT_ID }),
      create: jest.fn().mockResolvedValue(accountRow()),
      findUnique: jest.fn().mockResolvedValue(accountRow()),
      findUniqueOrThrow: jest.fn().mockResolvedValue({ id: 'linked-id' }),
      findMany: jest.fn().mockResolvedValue([accountRow()]),
      deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
  };
  return { fake, prisma: fake as unknown as AccountPrisma };
};

const p2025 = () =>
  new Prisma.PrismaClientKnownRequestError('No record found.', {
    code: 'P2025',
    clientVersion: '7.10.1',
  });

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

  describe('markNeedsReauth', () => {
    it('should flip a CONNECTED account observed with the given access token in one write', async () => {
      // Given
      const { fake, prisma } = createFakePrisma();

      // When
      const changed = await new PrismaAccountStore(prisma, cipher).markNeedsReauth(
        ACCOUNT_ID,
        'observed-access',
      );

      // Then
      expect(changed).toBe(true);
      expect(fake.account.updateMany).toHaveBeenCalledTimes(1);
      expect(fake.account.updateMany).toHaveBeenCalledWith({
        where: {
          id: ACCOUNT_ID,
          status: 'CONNECTED',
          token: { is: { accessToken: 'observed-access' } },
        },
        data: { status: 'NEEDS_REAUTH' },
      });
    });

    it('should not filter on the access token when none is given', async () => {
      // Given
      const { fake, prisma } = createFakePrisma();

      // When
      await new PrismaAccountStore(prisma, cipher).markNeedsReauth(ACCOUNT_ID);

      // Then
      expect(fake.account.updateMany).toHaveBeenCalledWith({
        where: { id: ACCOUNT_ID, status: 'CONNECTED' },
        data: { status: 'NEEDS_REAUTH' },
      });
    });

    it('should filter on the version of the token row when a date is given', async () => {
      // Given
      const { fake, prisma } = createFakePrisma();
      const readAt = new Date('2026-12-03T11:00:00.000Z');

      // When
      await new PrismaAccountStore(prisma, cipher).markNeedsReauth(ACCOUNT_ID, readAt);

      // Then
      expect(fake.account.updateMany).toHaveBeenCalledWith({
        where: { id: ACCOUNT_ID, status: 'CONNECTED', token: { is: { updatedAt: readAt } } },
        data: { status: 'NEEDS_REAUTH' },
      });
    });

    it('should lock the account row in the transaction before the conditional write', async () => {
      // Given
      const { fake, prisma } = createFakePrisma();

      // When
      await new PrismaAccountStore(prisma, cipher).markNeedsReauth(ACCOUNT_ID, 'a');

      // Then
      expect(fake.$transaction).toHaveBeenCalledTimes(1);
      expect(fake.$queryRaw).toHaveBeenCalledTimes(1);
      const [sql, ...values] = fake.$queryRaw.mock.calls[0];
      expect(sql.join('?')).toMatch(/FROM "Account" WHERE .*FOR UPDATE/s);
      expect(values).toEqual([ACCOUNT_ID]);
      expect(fake.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
        fake.account.updateMany.mock.invocationCallOrder[0],
      );
    });

    it.each([
      [1, true],
      [0, false],
    ])('should resolve %i changed rows as %s', async (count, changed) => {
      // Given
      const { fake, prisma } = createFakePrisma();
      fake.account.updateMany.mockResolvedValue({ count });

      // When
      const result = new PrismaAccountStore(prisma, cipher).markNeedsReauth(ACCOUNT_ID, 'a');

      // Then
      await expect(result).resolves.toBe(changed);
    });

    it('should reject with a redacted StoreError when prisma rejects', async () => {
      // Given
      const { fake, prisma } = createFakePrisma();
      fake.account.updateMany.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError(`Record to update not found. ${SECRET}`, {
          code: 'P2025',
          clientVersion: '7.10.1',
          meta: { secret: SECRET },
        }),
      );

      // When
      const error = await rejectionOf(
        new PrismaAccountStore(prisma, cipher).markNeedsReauth(ACCOUNT_ID, 'a'),
      );

      // Then
      expect(error).toBeInstanceOf(StoreError);
      expect(error).toMatchObject({
        operation: 'mark account needs reauth',
        prisma: { name: 'PrismaClientKnownRequestError', code: 'P2025' },
        message:
          'Database operation failed: mark account needs reauth (PrismaClientKnownRequestError P2025)',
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
        scopes: SCOPES,
        requiredScopes: SCOPES,
      });

      expect(fake.account.update).toHaveBeenCalledTimes(1);
      const [args] = fake.account.update.mock.calls[0];
      // The status check is part of the update itself (atomic): no read-then-write race.
      expect(args.where).toEqual({
        id: ACCOUNT_ID,
        OR: [
          { status: 'PENDING' },
          { status: 'NEEDS_REAUTH', ebayUserId: null },
          { status: 'NEEDS_REAUTH', ebayUserId: 'ebay-user-1' },
          // A CONNECTED account only for its own seller, and only while it lacks a scope.
          {
            status: 'CONNECTED',
            ebayUserId: 'ebay-user-1',
            NOT: { scopes: { hasEvery: SCOPES } },
          },
        ],
      });
      expect(args.data.status).toBe('CONNECTED');
      expect(args.data).not.toHaveProperty('requiredScopes');
      expect(args.data.ebayUserId).toBe('ebay-user-1');
      // The scopes asked by the authorization URL replace the ones stored at creation.
      expect(args.data.scopes).toEqual(SCOPES);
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
        new PrismaAccountStore(prisma, cipher).connect(ACCOUNT_ID, {
          tokens,
          ebayUserId: 'u',
          scopes: SCOPES,
          requiredScopes: SCOPES,
        }),
      );

      expect(error).toBeInstanceOf(StoreError);
      expect(error.message).toContain('connect account');
      expect(String(error.stack)).not.toContain('MARKER-REFRESH');
    });

    it('should reject with AccountNotConnectableError when no connectable account matches (P2025)', async () => {
      const { fake, prisma } = createFakePrisma();
      fake.account.findUnique.mockResolvedValue(accountRow({ status: 'CONNECTED' }));
      fake.account.update.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError(`No record found. MARKER-REFRESH`, {
          code: 'P2025',
          clientVersion: '7.10.1',
        }),
      );

      const error = await rejectionOf(
        new PrismaAccountStore(prisma, cipher).connect(ACCOUNT_ID, {
          tokens,
          ebayUserId: 'u',
          scopes: SCOPES,
          requiredScopes: SCOPES,
        }),
      );

      expect(error).toBeInstanceOf(AccountNotConnectableError);
      expect(error).toMatchObject({ code: 'ACCOUNT_NOT_CONNECTABLE', accountId: ACCOUNT_ID });
      expect('cause' in error).toBe(false);
      expect(String(error.stack)).not.toContain('MARKER-REFRESH');
      expect(fake.account.findUnique).toHaveBeenCalledWith({
        where: { id: ACCOUNT_ID },
        select: { status: true, ebayUserId: true, scopes: true },
      });
    });

    it('should resolve null when the account no longer exists (P2025)', async () => {
      // Given
      const { fake, prisma } = createFakePrisma();
      fake.account.update.mockRejectedValue(p2025());
      fake.account.findUnique.mockResolvedValue(null);

      // When
      const result = await new PrismaAccountStore(prisma, cipher).connect(ACCOUNT_ID, {
        tokens,
        ebayUserId: 'u',
        scopes: SCOPES,
        requiredScopes: SCOPES,
      });

      // Then
      expect(result).toBeNull();
    });

    it('should reject with EbayAccountMismatchError for a NEEDS_REAUTH account of another seller (P2025)', async () => {
      const { fake, prisma } = createFakePrisma();
      fake.account.update.mockRejectedValue(p2025());
      fake.account.findUnique.mockResolvedValue({
        status: 'NEEDS_REAUTH',
        ebayUserId: 'other-seller',
      });

      const error = await rejectionOf(
        new PrismaAccountStore(prisma, cipher).connect(ACCOUNT_ID, {
          tokens,
          ebayUserId: 'u',
          scopes: SCOPES,
          requiredScopes: SCOPES,
        }),
      );

      expect(error).toBeInstanceOf(EbayAccountMismatchError);
      expect(error).toMatchObject({ code: 'EBAY_ACCOUNT_MISMATCH', accountId: ACCOUNT_ID });
    });

    it('should reject with EbayAccountMismatchError for a CONNECTED account lacking a scope and another seller (P2025)', async () => {
      // Given
      const { fake, prisma } = createFakePrisma();
      fake.account.update.mockRejectedValue(p2025());
      fake.account.findUnique.mockResolvedValue({
        status: 'CONNECTED',
        ebayUserId: 'other-seller',
        scopes: SCOPES.slice(0, 1),
      });

      // When
      const error = await rejectionOf(
        new PrismaAccountStore(prisma, cipher).connect(ACCOUNT_ID, {
          tokens,
          ebayUserId: 'u',
          scopes: SCOPES,
          requiredScopes: SCOPES,
        }),
      );

      // Then
      expect(error).toBeInstanceOf(EbayAccountMismatchError);
    });

    it('should reject with EbayAccountAlreadyLinkedError when the seller has another account (P2002)', async () => {
      const { fake, prisma } = createFakePrisma();
      fake.account.update.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
          code: 'P2002',
          clientVersion: '7.10.1',
        }),
      );
      fake.account.findUniqueOrThrow.mockResolvedValue({ id: 'linked-id' });

      const error = await rejectionOf(
        new PrismaAccountStore(prisma, cipher).connect(ACCOUNT_ID, {
          tokens,
          ebayUserId: 'u',
          scopes: SCOPES,
          requiredScopes: SCOPES,
        }),
      );

      expect(fake.account.findUniqueOrThrow).toHaveBeenCalledWith({
        where: { ebayUserId: 'u' },
        select: { id: true },
      });
      expect(error).toBeInstanceOf(EbayAccountAlreadyLinkedError);
      expect(error).toMatchObject({
        code: 'EBAY_ACCOUNT_ALREADY_LINKED',
        accountId: ACCOUNT_ID,
        linkedAccountId: 'linked-id',
      });
    });

    it('should reject with a StoreError when the linked account cannot be read (P2002)', async () => {
      const { fake, prisma } = createFakePrisma();
      fake.account.update.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
          code: 'P2002',
          clientVersion: '7.10.1',
        }),
      );
      fake.account.findUniqueOrThrow.mockRejectedValue(new Error(SECRET));

      const error = await rejectionOf(
        new PrismaAccountStore(prisma, cipher).connect(ACCOUNT_ID, {
          tokens,
          ebayUserId: 'u',
          scopes: SCOPES,
          requiredScopes: SCOPES,
        }),
      );

      expect(error).toBeInstanceOf(StoreError);
      expect(String(error.stack)).not.toContain(SECRET);
    });

    it('should reject with a StoreError when the diagnostic read fails', async () => {
      const { fake, prisma } = createFakePrisma();
      fake.account.update.mockRejectedValue(p2025());
      fake.account.findUnique.mockRejectedValue(new Error(SECRET));

      const error = await rejectionOf(
        new PrismaAccountStore(prisma, cipher).connect(ACCOUNT_ID, {
          tokens,
          ebayUserId: 'u',
          scopes: SCOPES,
          requiredScopes: SCOPES,
        }),
      );

      expect(error).toBeInstanceOf(StoreError);
      expect(String(error.stack)).not.toContain(SECRET);
    });
  });

  describe('list', () => {
    it('should sort oldest first, tie-broken by id so pages are stable', async () => {
      // Given
      const { fake, prisma } = createFakePrisma();

      // When
      await new PrismaAccountStore(prisma, cipher).list();

      // Then
      expect(fake.account.findMany).toHaveBeenCalledWith({
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      });
    });

    it('should return the accounts without Prisma-only fields', async () => {
      const { prisma } = createFakePrisma();

      const accounts = await new PrismaAccountStore(prisma, cipher).list();

      expect(accounts).toHaveLength(1);
      expect(accounts[0].id).toBe(ACCOUNT_ID);
      expect(accounts[0]).not.toHaveProperty('updatedAt');
    });

    it('should reject with a StoreError when prisma rejects', async () => {
      const { fake, prisma } = createFakePrisma();
      fake.account.findMany.mockRejectedValue(new Error(SECRET));

      const error = await rejectionOf(new PrismaAccountStore(prisma, cipher).list());

      expect(error).toBeInstanceOf(StoreError);
    });
  });

  describe('getDetails', () => {
    const EXPIRY = new Date('2027-06-01T00:00:00Z');

    it('should return the account with its refresh token expiry and no token object', async () => {
      const { fake, prisma } = createFakePrisma();
      fake.account.findUnique.mockResolvedValue(
        accountRow({ token: { refreshTokenExpiresAt: EXPIRY } }),
      );

      const details = await new PrismaAccountStore(prisma, cipher).getDetails(ACCOUNT_ID);

      expect(fake.account.findUnique).toHaveBeenCalledWith({
        where: { id: ACCOUNT_ID },
        include: { token: { select: { refreshTokenExpiresAt: true } } },
      });
      expect(details).toEqual({
        id: ACCOUNT_ID,
        label: 'Shop',
        status: 'PENDING',
        ebayUserId: null,
        marketplaceId: 'EBAY_FR',
        scopes: SCOPES,
        createdAt: CREATED_AT,
        refreshTokenExpiresAt: EXPIRY,
      });
    });

    it.each([
      ['has no token row', null],
      ['has no known expiry', { refreshTokenExpiresAt: null }],
    ])('should return a null expiry when the account %s', async (_label, token) => {
      const { fake, prisma } = createFakePrisma();
      fake.account.findUnique.mockResolvedValue(accountRow({ token }));

      const details = await new PrismaAccountStore(prisma, cipher).getDetails(ACCOUNT_ID);

      expect(details?.refreshTokenExpiresAt).toBeNull();
    });

    it('should return null for an unknown account', async () => {
      const { fake, prisma } = createFakePrisma();
      fake.account.findUnique.mockResolvedValue(null);

      await expect(
        new PrismaAccountStore(prisma, cipher).getDetails(ACCOUNT_ID),
      ).resolves.toBeNull();
    });

    it('should reject with a StoreError when prisma rejects', async () => {
      const { fake, prisma } = createFakePrisma();
      fake.account.findUnique.mockRejectedValue(new Error(SECRET));

      const error = await rejectionOf(
        new PrismaAccountStore(prisma, cipher).getDetails(ACCOUNT_ID),
      );

      expect(error).toBeInstanceOf(StoreError);
    });
  });

  describe('rename', () => {
    it('should update the label and return the account', async () => {
      const { fake, prisma } = createFakePrisma();
      fake.account.update.mockResolvedValue(accountRow({ label: 'New' }));

      const account = await new PrismaAccountStore(prisma, cipher).rename(ACCOUNT_ID, 'New');

      expect(fake.account.update).toHaveBeenCalledWith({
        where: { id: ACCOUNT_ID },
        data: { label: 'New' },
      });
      expect(account).toMatchObject({ id: ACCOUNT_ID, label: 'New' });
      expect(account).not.toHaveProperty('updatedAt');
    });

    it('should return null for an unknown account (P2025)', async () => {
      const { fake, prisma } = createFakePrisma();
      fake.account.update.mockRejectedValue(p2025());

      await expect(
        new PrismaAccountStore(prisma, cipher).rename(ACCOUNT_ID, 'New'),
      ).resolves.toBeNull();
    });

    it('should reject with a StoreError on any other prisma error', async () => {
      const { fake, prisma } = createFakePrisma();
      fake.account.update.mockRejectedValue(new Error(SECRET));

      const error = await rejectionOf(
        new PrismaAccountStore(prisma, cipher).rename(ACCOUNT_ID, 'New'),
      );

      expect(error).toBeInstanceOf(StoreError);
    });
  });

  describe('delete', () => {
    it('should delete the account (its tokens cascade) and return true', async () => {
      const { fake, prisma } = createFakePrisma();

      await expect(new PrismaAccountStore(prisma, cipher).delete(ACCOUNT_ID)).resolves.toBe(true);

      expect(fake.account.deleteMany).toHaveBeenCalledWith({ where: { id: ACCOUNT_ID } });
    });

    it('should return false when nothing was deleted', async () => {
      const { fake, prisma } = createFakePrisma();
      fake.account.deleteMany.mockResolvedValue({ count: 0 });

      await expect(new PrismaAccountStore(prisma, cipher).delete(ACCOUNT_ID)).resolves.toBe(false);
    });

    it('should reject with a StoreError when prisma rejects', async () => {
      const { fake, prisma } = createFakePrisma();
      fake.account.deleteMany.mockRejectedValue(new Error(SECRET));

      const error = await rejectionOf(new PrismaAccountStore(prisma, cipher).delete(ACCOUNT_ID));

      expect(error).toBeInstanceOf(StoreError);
    });
  });
});
