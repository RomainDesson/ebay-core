import { Prisma } from '../../generated/prisma/client';
import { DEFAULT_ACCOUNT_ID, DEFAULT_ACCOUNT_LABEL } from '../accountStore';
import { StoreError } from '../prismaErrors';
import { PrismaAccountStore } from '.';

type AccountPrisma = ConstructorParameters<typeof PrismaAccountStore>[0];

const ACCOUNT_ID = '11111111-2222-4333-8444-555555555555';
const SCOPES = [
  'https://api.ebay.com/oauth/api_scope',
  'https://api.ebay.com/oauth/api_scope/sell.inventory',
];
const SECRET = 'MARKER-SECRET-789';

/** Only `account` is given: any access to `token` or `$transaction` would throw. */
const createFakePrisma = () => {
  const fake = {
    account: {
      upsert: jest.fn().mockResolvedValue({ id: DEFAULT_ACCOUNT_ID }),
      update: jest.fn().mockResolvedValue({ id: ACCOUNT_ID }),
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

      await new PrismaAccountStore(prisma).ensureDefaultAccount({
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
        new PrismaAccountStore(prisma).ensureDefaultAccount({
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
        new PrismaAccountStore(prisma).ensureDefaultAccount({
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
          new PrismaAccountStore(prisma).setStatus(ACCOUNT_ID, status),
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
        new PrismaAccountStore(prisma).setStatus(ACCOUNT_ID, 'CONNECTED'),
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
});
