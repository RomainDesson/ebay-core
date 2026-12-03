import {
  DEFAULT_ACCOUNT_ID,
  DEFAULT_ACCOUNT_LABEL,
  type DefaultAccountPrisma,
  ensureDefaultAccount,
} from '.';

const SCOPES = [
  'https://api.ebay.com/oauth/api_scope',
  'https://api.ebay.com/oauth/api_scope/sell.inventory',
];

const createFakePrisma = () => {
  const fake = { account: { upsert: jest.fn().mockResolvedValue({ id: DEFAULT_ACCOUNT_ID }) } };
  return { fake, prisma: fake as unknown as DefaultAccountPrisma };
};

describe('defaultAccount', () => {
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

      await ensureDefaultAccount(prisma, { marketplaceId: 'EBAY_FR', scopes: SCOPES });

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
    });

    it('should resolve to the default account id', async () => {
      const { prisma } = createFakePrisma();

      await expect(
        ensureDefaultAccount(prisma, { marketplaceId: 'EBAY_DE', scopes: [] }),
      ).resolves.toBe(DEFAULT_ACCOUNT_ID);
    });

    it('should propagate a rejection from prisma', async () => {
      const { fake, prisma } = createFakePrisma();
      const failure = new Error('database unreachable');
      fake.account.upsert.mockRejectedValue(failure);

      await expect(
        ensureDefaultAccount(prisma, { marketplaceId: 'EBAY_FR', scopes: SCOPES }),
      ).rejects.toBe(failure);
    });
  });
});
