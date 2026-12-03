import type { EbayGateway, EbayOAuthClient, SellerIdentity } from '../../ebay';
import { AppError } from '../../errors';
import {
  type Account,
  AccountNotConnectableError,
  type AccountStore,
} from '../../store/accountStore';
import { createOAuthStateSigner } from '../oauthState';
import { AccountService } from '.';

const ACCOUNT_ID = '11111111-2222-4333-8444-555555555555';
const DEFAULT_ID = '00000000-0000-4000-8000-000000000001';
const SCOPES = ['scope-a', 'scope-b'];
const NOW = 1_800_000_000_000;

const account = (overrides: Partial<Account> = {}): Account => ({
  id: ACCOUNT_ID,
  label: 'Shop',
  status: 'PENDING',
  ebayUserId: null,
  marketplaceId: 'EBAY_FR',
  scopes: SCOPES,
  createdAt: new Date(NOW),
  ...overrides,
});

const tokens = {
  accessToken: 'acc',
  accessTokenExpiresAt: new Date(NOW + 7_200_000),
  refreshToken: 'ref',
  refreshTokenExpiresAt: null,
};

const IDENTITY: SellerIdentity = {
  accountId: ACCOUNT_ID,
  ebayUserId: 'ebay-user-1',
  username: 'seller',
  accountType: 'INDIVIDUAL',
  registrationMarketplaceId: 'EBAY_FR',
};

const signer = createOAuthStateSigner('test-oauth-state-secret-0123456789abcdef');

const setup = () => {
  const accountStore: jest.Mocked<AccountStore> = {
    ensureDefaultAccount: jest.fn(),
    setStatus: jest.fn(),
    create: jest.fn().mockResolvedValue(account()),
    get: jest.fn().mockResolvedValue(account()),
    connect: jest
      .fn()
      .mockResolvedValue(account({ status: 'CONNECTED', ebayUserId: 'ebay-user-1' })),
  };
  const oauthClient: jest.Mocked<EbayOAuthClient> = {
    authorizationUrl: jest.fn((state: string) => `https://auth.example/authorize?state=${state}`),
    exchangeCode: jest.fn().mockResolvedValue(tokens),
    fetchUserId: jest.fn().mockResolvedValue('ebay-user-1'),
  };
  const ebay: jest.Mocked<Pick<EbayGateway, 'getSellerIdentity'>> = {
    getSellerIdentity: jest.fn().mockResolvedValue(IDENTITY),
  };
  const service = new AccountService({
    accountStore,
    oauthClient,
    ebay,
    stateSigner: signer,
    marketplaceId: 'EBAY_FR',
    scopes: SCOPES,
    defaultAccountId: DEFAULT_ID,
  });
  return { service, accountStore, oauthClient, ebay };
};

const rejectionOf = async (promise: Promise<unknown>): Promise<AppError> => {
  try {
    await promise;
  } catch (error) {
    return error as AppError;
  }
  throw new Error('expected the promise to reject');
};

describe('AccountService', () => {
  describe('getSellerIdentity', () => {
    it('should return the seller identity read from eBay for the account', async () => {
      const { service, ebay } = setup();

      await expect(service.getSellerIdentity(ACCOUNT_ID)).resolves.toEqual(IDENTITY);

      expect(ebay.getSellerIdentity).toHaveBeenCalledWith(ACCOUNT_ID);
    });

    it('should propagate the eBay layer errors (unknown account, re-authorization)', async () => {
      const { service, ebay } = setup();
      const failure = new AppError('NOT_FOUND', 'Account not found');
      ebay.getSellerIdentity.mockRejectedValue(failure);

      await expect(service.getSellerIdentity(ACCOUNT_ID)).rejects.toBe(failure);
    });
  });

  describe('createAccount', () => {
    it('should create a pending account and return it with a signed authorization URL', async () => {
      const { service, accountStore, oauthClient } = setup();

      const result = await service.createAccount('  Shop  ');

      expect(accountStore.create).toHaveBeenCalledWith({
        label: 'Shop',
        marketplaceId: 'EBAY_FR',
        scopes: SCOPES,
      });
      const state = oauthClient.authorizationUrl.mock.calls[0][0];
      expect(signer.verify(state)).toBe(ACCOUNT_ID);
      expect(result).toEqual({
        account: account(),
        authUrl: `https://auth.example/authorize?state=${state}`,
      });
    });

    it.each([
      ['missing', undefined],
      ['not a string', 42],
      ['blank', '   '],
      ['longer than 100 characters', 'x'.repeat(101)],
    ])('should reject a label %s with VALIDATION_ERROR', async (_label, label) => {
      const { service, accountStore } = setup();

      const error = await rejectionOf(service.createAccount(label));

      expect(error).toBeInstanceOf(AppError);
      expect(error.code).toBe('VALIDATION_ERROR');
      expect(accountStore.create).not.toHaveBeenCalled();
    });
  });

  describe('defaultAccountAuthorizationUrl', () => {
    it('should sign a state for the default account', async () => {
      const { service, oauthClient } = setup();

      const url = await service.defaultAccountAuthorizationUrl();

      const state = oauthClient.authorizationUrl.mock.calls[0][0];
      expect(signer.verify(state)).toBe(DEFAULT_ID);
      expect(url).toBe(`https://auth.example/authorize?state=${state}`);
    });
  });

  describe('completeAuthorization', () => {
    const validState = () => signer.sign(ACCOUNT_ID);

    it('should exchange the code, fetch the identity and connect the account', async () => {
      const { service, accountStore, oauthClient } = setup();

      const connected = await service.completeAuthorization({ code: 'c0de', state: validState() });

      expect(accountStore.get).toHaveBeenCalledWith(ACCOUNT_ID);
      expect(oauthClient.exchangeCode).toHaveBeenCalledWith('c0de');
      expect(oauthClient.fetchUserId).toHaveBeenCalledWith('acc');
      expect(accountStore.connect).toHaveBeenCalledWith(ACCOUNT_ID, {
        tokens,
        ebayUserId: 'ebay-user-1',
      });
      expect(connected).toMatchObject({ label: 'Shop', status: 'CONNECTED' });
    });

    it('should report a refusal (access_denied) without touching anything', async () => {
      const { service, accountStore, oauthClient } = setup();

      const error = await rejectionOf(
        service.completeAuthorization({ error: 'access_denied', state: validState() }),
      );

      expect(error.code).toBe('EBAY_AUTH_REQUIRED');
      expect(error.message).toMatch(/denied/i);
      expect(oauthClient.exchangeCode).not.toHaveBeenCalled();
      expect(accountStore.connect).not.toHaveBeenCalled();
      expect(accountStore.setStatus).not.toHaveBeenCalled();
    });

    it('should report any other eBay error without echoing it', async () => {
      const { service, oauthClient } = setup();

      const error = await rejectionOf(
        service.completeAuthorization({ error: '<script>x</script>', state: validState() }),
      );

      expect(error.code).toBe('EBAY_API_ERROR');
      expect(error.message).not.toContain('script');
      expect(oauthClient.exchangeCode).not.toHaveBeenCalled();
    });

    it.each([
      ['missing', undefined],
      ['altered', `${signer.sign(ACCOUNT_ID)}x`],
      ['expired', signer.sign(ACCOUNT_ID, Date.now() - 60 * 60 * 1000)],
    ])('should reject a %s state before any eBay call', async (_label, state) => {
      const { service, accountStore, oauthClient } = setup();

      const error = await rejectionOf(service.completeAuthorization({ code: 'c', state }));

      expect(error.code).toBe('VALIDATION_ERROR');
      expect(accountStore.get).not.toHaveBeenCalled();
      expect(oauthClient.exchangeCode).not.toHaveBeenCalled();
      expect(accountStore.connect).not.toHaveBeenCalled();
    });

    it('should reject a missing code', async () => {
      const { service, oauthClient } = setup();

      const error = await rejectionOf(service.completeAuthorization({ state: validState() }));

      expect(error.code).toBe('VALIDATION_ERROR');
      expect(oauthClient.exchangeCode).not.toHaveBeenCalled();
    });

    it('should reject a state for an unknown account with NOT_FOUND', async () => {
      const { service, accountStore, oauthClient } = setup();
      accountStore.get.mockResolvedValue(null);

      const error = await rejectionOf(
        service.completeAuthorization({ code: 'c', state: validState() }),
      );

      expect(error.code).toBe('NOT_FOUND');
      expect(oauthClient.exchangeCode).not.toHaveBeenCalled();
      expect(accountStore.connect).not.toHaveBeenCalled();
    });

    it('should store nothing when the code exchange fails', async () => {
      const { service, accountStore, oauthClient } = setup();
      const failure = new AppError('EBAY_API_ERROR', 'eBay API error (status 400)');
      oauthClient.exchangeCode.mockRejectedValue(failure);

      await expect(service.completeAuthorization({ code: 'c', state: validState() })).rejects.toBe(
        failure,
      );
      expect(accountStore.connect).not.toHaveBeenCalled();
    });

    it('should store nothing when the identity lookup fails', async () => {
      const { service, accountStore, oauthClient } = setup();
      const failure = new AppError('EBAY_API_ERROR', 'eBay API error (status 500)');
      oauthClient.fetchUserId.mockRejectedValue(failure);

      await expect(service.completeAuthorization({ code: 'c', state: validState() })).rejects.toBe(
        failure,
      );
      expect(accountStore.connect).not.toHaveBeenCalled();
    });

    it('should refuse to connect an account that is already connected (state replay)', async () => {
      const { service, accountStore } = setup();
      accountStore.connect.mockRejectedValue(new AccountNotConnectableError(ACCOUNT_ID));

      const error = await rejectionOf(
        service.completeAuthorization({ code: 'c', state: validState() }),
      );

      expect(error).toBeInstanceOf(AppError);
      expect(error.code).toBe('ACCOUNT_ALREADY_CONNECTED');
      expect(error.message).not.toContain('acc');
    });

    it('should propagate other store errors as is', async () => {
      const { service, accountStore } = setup();
      const failure = new Error('db down');
      accountStore.connect.mockRejectedValue(failure);

      await expect(service.completeAuthorization({ code: 'c', state: validState() })).rejects.toBe(
        failure,
      );
    });
  });
});
