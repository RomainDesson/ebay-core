import type { EbayGateway, EbayOAuthClient, SellerIdentity } from '../../ebay';
import { AppError } from '../../errors';
import {
  type Account,
  type AccountDetails,
  AccountNotConnectableError,
  type AccountStore,
  EbayAccountAlreadyLinkedError,
  EbayAccountMismatchError,
} from '../../store/accountStore';
import { createOAuthStateSigner } from '../oauthState';
import { AccountService } from '.';

const ACCOUNT_ID = '11111111-2222-4333-8444-555555555555';
const SCOPES = ['scope-a', 'scope-b'];
const GRANTED = ['scope-a'];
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

const OTHER_ID = '99999999-2222-4333-8444-555555555555';
const REFRESH_EXPIRY = new Date(NOW + 86_400_000);

const summaryOf = (a: Account, reconnectRequired = false) => ({
  id: a.id,
  label: a.label,
  ebayUserId: a.ebayUserId,
  status: a.status,
  marketplaceId: a.marketplaceId,
  createdAt: a.createdAt,
  reconnectRequired,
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

const RETURN_URL = 'https://app.example.com/connected?tab=ebay';
const OTHER_RETURN_URL = 'https://other.example.com/done';
const NOT_LISTED_RETURN_URL = 'https://evil.example.com/connected';
const RETURN_URL_MESSAGE = 'returnUrl must be one of the return URLs allowed by the gateway';

const signer = createOAuthStateSigner('test-oauth-state-secret-0123456789abcdef');

const setup = () => {
  const accountStore: jest.Mocked<AccountStore> = {
    markNeedsReauth: jest.fn(),
    create: jest.fn().mockResolvedValue(account()),
    get: jest.fn().mockResolvedValue(account()),
    list: jest.fn().mockResolvedValue([]),
    getDetails: jest.fn().mockResolvedValue(null),
    rename: jest.fn().mockResolvedValue(null),
    delete: jest.fn().mockResolvedValue(true),
    requestReauth: jest.fn().mockResolvedValue(true),
    connect: jest
      .fn()
      .mockResolvedValue(account({ status: 'CONNECTED', ebayUserId: 'ebay-user-1' })),
  };
  const oauthClient: jest.Mocked<EbayOAuthClient> = {
    authorizationUrl: jest.fn((state: string) => `https://auth.example/authorize?state=${state}`),
    scopes: SCOPES,
    exchangeCode: jest.fn().mockResolvedValue({ tokens, scopes: GRANTED }),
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
    returnUrls: [RETURN_URL, OTHER_RETURN_URL],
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

describe('AccountService reconnectRequired', () => {
  const connected = (scopes: string[]) => account({ status: 'CONNECTED', scopes });
  const detailsOf = (a: Account): AccountDetails => ({ ...a, refreshTokenExpiresAt: null });

  describe('getAccount', () => {
    it.each([
      ['a CONNECTED account lacks a scope', connected(['scope-a']), true],
      ['a CONNECTED account has every scope', connected(['scope-a', 'scope-b']), false],
      ['a CONNECTED account has extra scopes', connected(['scope-a', 'scope-b', 'x']), false],
      [
        'a NEEDS_REAUTH account lacks scopes',
        account({ status: 'NEEDS_REAUTH', scopes: [] }),
        false,
      ],
      ['a PENDING account lacks scopes', account({ status: 'PENDING', scopes: [] }), false],
    ])('should be computed when %s', async (_label, stored, expected) => {
      // Given
      const { service, accountStore } = setup();
      accountStore.getDetails.mockResolvedValue(detailsOf(stored));

      // When
      const result = await service.getAccount(ACCOUNT_ID);

      // Then
      expect(result.reconnectRequired).toBe(expected);
      expect(result).not.toHaveProperty('scopes');
    });
  });

  describe('listAccounts', () => {
    it('should flag each account on its own scopes', async () => {
      // Given
      const { service, accountStore } = setup();
      accountStore.list.mockResolvedValue([
        connected(['scope-a']),
        connected(['scope-a', 'scope-b']),
      ]);

      // When
      const result = await service.listAccounts({});

      // Then
      expect(result.items.map((item) => item.reconnectRequired)).toEqual([true, false]);
    });
  });

  describe('renameAccount', () => {
    it('should flag a CONNECTED account that lacks a scope', async () => {
      // Given
      const { service, accountStore } = setup();
      accountStore.rename.mockResolvedValue(connected(['scope-a']));

      // When
      const result = await service.renameAccount(ACCOUNT_ID, 'New');

      // Then
      expect(result.reconnectRequired).toBe(true);
    });
  });
});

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

  describe('getSellerIdentity with a malformed id', () => {
    it('should answer NOT_FOUND without calling eBay', async () => {
      const { service, ebay } = setup();

      const error = await rejectionOf(service.getSellerIdentity('not-a-uuid'));

      expect(error.code).toBe('NOT_FOUND');
      expect(ebay.getSellerIdentity).not.toHaveBeenCalled();
    });
  });

  describe('createAccount', () => {
    it('should create a pending account and return its summary with a signed authorization URL', async () => {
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
        account: summaryOf(account()),
        authUrl: `https://auth.example/authorize?state=${state}`,
      });
    });

    it('should not expose the scopes nor any extra field of the stored account', async () => {
      // Given
      const { service, accountStore } = setup();
      accountStore.create.mockResolvedValue({ ...account(), refreshToken: 'SECRET' } as Account);

      // When
      const { account: created } = await service.createAccount('Shop');

      // Then
      expect(created).not.toHaveProperty('scopes');
      expect(created).not.toHaveProperty('refreshToken');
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

    it('should list the label issue in the details of the VALIDATION_ERROR', async () => {
      // Given
      const { service } = setup();

      // When
      const error = await rejectionOf(service.createAccount('   '));

      // Then
      expect(error.message).toBe('label is required: a non-empty string of at most 100 characters');
      expect(error.details).toEqual({ issues: [{ path: '', message: expect.any(String) }] });
    });
  });

  describe('createAccount with a return URL', () => {
    it('should carry an allowed return URL in the signed state', async () => {
      // Given
      const { service, oauthClient } = setup();

      // When
      await service.createAccount('Shop', RETURN_URL);

      // Then
      const state = oauthClient.authorizationUrl.mock.calls[0][0];
      expect(signer.verifyPayload(state)).toEqual({ accountId: ACCOUNT_ID, returnUrl: RETURN_URL });
    });

    it('should not carry any return URL when none is given', async () => {
      // Given
      const { service, oauthClient } = setup();

      // When
      await service.createAccount('Shop');

      // Then
      const state = oauthClient.authorizationUrl.mock.calls[0][0];
      expect(signer.verifyPayload(state).returnUrl).toBeUndefined();
    });

    it.each([
      ['not in the allowed list', NOT_LISTED_RETURN_URL],
      ['a prefix of an allowed URL', 'https://app.example.com/connected'],
      ['not a string', 42],
      ['null', null],
    ])(
      'should reject a return URL %s with VALIDATION_ERROR before any store call',
      async (_label, returnUrl) => {
        // Given
        const { service, accountStore } = setup();

        // When
        const error = await rejectionOf(service.createAccount('Shop', returnUrl));

        // Then
        expect(error.code).toBe('VALIDATION_ERROR');
        expect(error.message).toBe(RETURN_URL_MESSAGE);
        expect(accountStore.create).not.toHaveBeenCalled();
      },
    );
  });

  describe('listAccounts', () => {
    it('should return a page of summaries only, without scopes nor any extra field', async () => {
      // Given
      const { service, accountStore } = setup();
      const withExtra = { ...account(), refreshToken: 'SECRET' } as Account;
      accountStore.list.mockResolvedValue([withExtra, account({ id: OTHER_ID })]);

      // When
      const result = await service.listAccounts({});

      // Then
      expect(result).toEqual({
        items: [summaryOf(account()), summaryOf(account({ id: OTHER_ID }))],
        page: 1,
        pageSize: 25,
        total: 2,
      });
    });

    it('should slice the store order by page and page size, with the real total', async () => {
      // Given
      const { service, accountStore } = setup();
      const ids = ['a', 'b', 'c', 'd', 'e'].map(
        (c) => `${c.repeat(8)}-2222-4333-8444-555555555555`,
      );
      accountStore.list.mockResolvedValue(ids.map((id) => account({ id })));

      // When
      const result = await service.listAccounts({ page: '2', pageSize: '2' });

      // Then
      expect(result.items.map((item) => item.id)).toEqual([ids[2], ids[3]]);
      expect(result).toMatchObject({ page: 2, pageSize: 2, total: 5 });
    });

    it('should return no item for a page beyond the last one, with the real total', async () => {
      // Given
      const { service, accountStore } = setup();
      accountStore.list.mockResolvedValue([account()]);

      // When
      const result = await service.listAccounts({ page: 3 });

      // Then
      expect(result).toEqual({ items: [], page: 3, pageSize: 25, total: 1 });
    });

    it('should return an empty page when there is no account', async () => {
      // Given
      const { service } = setup();

      // When
      const result = await service.listAccounts(undefined);

      // Then
      expect(result).toEqual({ items: [], page: 1, pageSize: 25, total: 0 });
    });

    it.each([
      ['a page of 0', { page: '0' }],
      ['a page size of 101', { pageSize: '101' }],
      ['a non-numeric page size', { pageSize: 'abc' }],
    ])('should reject %s with VALIDATION_ERROR and issues', async (_label, query) => {
      // Given
      const { service } = setup();

      // When
      const error = await rejectionOf(service.listAccounts(query));

      // Then
      expect(error.code).toBe('VALIDATION_ERROR');
      expect(error.details).toEqual({
        issues: [{ path: expect.any(String), message: expect.any(String) }],
      });
    });
  });

  describe('getAccount', () => {
    it('should return the summary plus the refresh token expiry', async () => {
      const { service, accountStore } = setup();
      const details: AccountDetails = {
        ...account({ status: 'CONNECTED' }),
        refreshTokenExpiresAt: REFRESH_EXPIRY,
      };
      accountStore.getDetails.mockResolvedValue(details);

      const result = await service.getAccount(ACCOUNT_ID);

      expect(accountStore.getDetails).toHaveBeenCalledWith(ACCOUNT_ID);
      expect(result).toEqual({
        ...summaryOf(account({ status: 'CONNECTED' }), false),
        refreshTokenExpiresAt: REFRESH_EXPIRY,
      });
    });

    it('should answer NOT_FOUND for an id that is not a UUID, without calling the store', async () => {
      const { service, accountStore } = setup();

      const error = await rejectionOf(service.getAccount('not-a-uuid'));

      expect(error).toBeInstanceOf(AppError);
      expect(error.code).toBe('NOT_FOUND');
      expect(accountStore.getDetails).not.toHaveBeenCalled();
    });

    it('should answer NOT_FOUND for an unknown account', async () => {
      const { service } = setup();

      const error = await rejectionOf(service.getAccount(ACCOUNT_ID));

      expect(error.code).toBe('NOT_FOUND');
    });
  });

  describe('renameAccount', () => {
    it('should rename with the trimmed label and return the summary', async () => {
      const { service, accountStore } = setup();
      accountStore.rename.mockResolvedValue(account({ label: 'New' }));

      const result = await service.renameAccount(ACCOUNT_ID, '  New  ');

      expect(accountStore.rename).toHaveBeenCalledWith(ACCOUNT_ID, 'New');
      expect(result).toEqual(summaryOf(account({ label: 'New' })));
    });

    it('should answer NOT_FOUND for an id that is not a UUID, without calling the store', async () => {
      const { service, accountStore } = setup();

      const error = await rejectionOf(service.renameAccount('not-a-uuid', 'New'));

      expect(error.code).toBe('NOT_FOUND');
      expect(accountStore.rename).not.toHaveBeenCalled();
    });

    it.each([
      ['missing', undefined],
      ['not a string', 42],
      ['blank', '   '],
      ['longer than 100 characters', 'x'.repeat(101)],
    ])('should reject a label %s with VALIDATION_ERROR', async (_label, label) => {
      const { service, accountStore } = setup();

      const error = await rejectionOf(service.renameAccount(ACCOUNT_ID, label));

      expect(error.code).toBe('VALIDATION_ERROR');
      expect(accountStore.rename).not.toHaveBeenCalled();
    });

    it('should answer NOT_FOUND for an unknown account', async () => {
      const { service } = setup();

      const error = await rejectionOf(service.renameAccount(ACCOUNT_ID, 'New'));

      expect(error.code).toBe('NOT_FOUND');
    });
  });

  describe('reauthorizeAccount', () => {
    it.each(['PENDING', 'NEEDS_REAUTH'] as const)(
      'should return an authorization URL signed for a %s account',
      async (status) => {
        const { service, accountStore, oauthClient } = setup();
        accountStore.get.mockResolvedValue(account({ status }));

        const result = await service.reauthorizeAccount(ACCOUNT_ID);

        const state = oauthClient.authorizationUrl.mock.calls[0][0];
        expect(signer.verify(state)).toBe(ACCOUNT_ID);
        expect(result).toEqual({ authUrl: `https://auth.example/authorize?state=${state}` });
      },
    );

    it('should not ask the store for a re-authorization of a PENDING or NEEDS_REAUTH account', async () => {
      // Given
      const { service, accountStore } = setup();
      accountStore.get.mockResolvedValue(account({ status: 'NEEDS_REAUTH' }));

      // When
      await service.reauthorizeAccount(ACCOUNT_ID);

      // Then
      expect(accountStore.requestReauth).not.toHaveBeenCalled();
    });

    it('should move a CONNECTED account lacking a scope to NEEDS_REAUTH and return a signed URL', async () => {
      // Given
      const { service, accountStore, oauthClient } = setup();
      accountStore.get.mockResolvedValue(account({ status: 'CONNECTED' }));
      accountStore.requestReauth.mockResolvedValue(true);

      // When
      const result = await service.reauthorizeAccount(ACCOUNT_ID);

      // Then
      expect(accountStore.requestReauth).toHaveBeenCalledWith(ACCOUNT_ID, SCOPES);
      const state = oauthClient.authorizationUrl.mock.calls[0][0];
      expect(signer.verify(state)).toBe(ACCOUNT_ID);
      expect(result).toEqual({ authUrl: `https://auth.example/authorize?state=${state}` });
    });

    it('should refuse a CONNECTED account with every scope with ACCOUNT_ALREADY_CONNECTED, writing nothing', async () => {
      // Given
      const { service, accountStore, oauthClient } = setup();
      accountStore.get.mockResolvedValue(account({ status: 'CONNECTED' }));
      accountStore.requestReauth.mockResolvedValue(false);

      // When
      const error = await rejectionOf(service.reauthorizeAccount(ACCOUNT_ID));

      // Then
      expect(error.code).toBe('ACCOUNT_ALREADY_CONNECTED');
      expect(accountStore.requestReauth).toHaveBeenCalledWith(ACCOUNT_ID, SCOPES);
      expect(accountStore.markNeedsReauth).not.toHaveBeenCalled();
      expect(oauthClient.authorizationUrl).not.toHaveBeenCalled();
    });

    it('should answer NOT_FOUND for an id that is not a UUID', async () => {
      const { service, accountStore } = setup();

      const error = await rejectionOf(service.reauthorizeAccount('not-a-uuid'));

      expect(error.code).toBe('NOT_FOUND');
      expect(accountStore.get).not.toHaveBeenCalled();
    });

    it('should answer NOT_FOUND for an unknown account', async () => {
      const { service, accountStore } = setup();
      accountStore.get.mockResolvedValue(null);

      const error = await rejectionOf(service.reauthorizeAccount(ACCOUNT_ID));

      expect(error.code).toBe('NOT_FOUND');
    });
  });

  describe('reauthorizeAccount with a return URL', () => {
    it('should carry an allowed return URL in the signed state', async () => {
      // Given
      const { service, accountStore, oauthClient } = setup();
      accountStore.get.mockResolvedValue(account({ status: 'NEEDS_REAUTH' }));

      // When
      await service.reauthorizeAccount(ACCOUNT_ID, RETURN_URL);

      // Then
      const state = oauthClient.authorizationUrl.mock.calls[0][0];
      expect(signer.verifyPayload(state)).toEqual({ accountId: ACCOUNT_ID, returnUrl: RETURN_URL });
    });

    it.each([
      ['not in the allowed list', NOT_LISTED_RETURN_URL],
      ['not a string', 42],
      ['null', null],
    ])(
      'should reject a return URL %s with VALIDATION_ERROR before any store call',
      async (_label, returnUrl) => {
        // Given
        const { service, accountStore } = setup();

        // When
        const error = await rejectionOf(service.reauthorizeAccount(ACCOUNT_ID, returnUrl));

        // Then
        expect(error.code).toBe('VALIDATION_ERROR');
        expect(error.message).toBe(RETURN_URL_MESSAGE);
        expect(accountStore.get).not.toHaveBeenCalled();
        expect(accountStore.requestReauth).not.toHaveBeenCalled();
      },
    );

    it('should answer NOT_FOUND for a malformed id even with a bad return URL', async () => {
      // Given
      const { service } = setup();

      // When
      const error = await rejectionOf(
        service.reauthorizeAccount('not-a-uuid', NOT_LISTED_RETURN_URL),
      );

      // Then
      expect(error.code).toBe('NOT_FOUND');
    });
  });

  describe('callbackReturn', () => {
    it('should return the account id and return URL of a valid state', () => {
      // Given
      const { service } = setup();
      const state = signer.sign(ACCOUNT_ID, Date.now(), RETURN_URL);

      // When
      const target = service.callbackReturn(state);

      // Then
      expect(target).toEqual({ accountId: ACCOUNT_ID, returnUrl: RETURN_URL });
    });

    it.each([
      ['absent', () => undefined],
      ['invalid', () => 'not-a-state'],
      ['expired', () => signer.sign(ACCOUNT_ID, Date.now() - 16 * 60 * 1000, RETURN_URL)],
      ['without a return URL', () => signer.sign(ACCOUNT_ID)],
      [
        'carrying a return URL no longer allowed',
        () => signer.sign(ACCOUNT_ID, Date.now(), NOT_LISTED_RETURN_URL),
      ],
    ])('should return undefined without throwing when the state is %s', (_label, makeState) => {
      // Given
      const { service } = setup();

      // When
      const target = service.callbackReturn(makeState());

      // Then
      expect(target).toBeUndefined();
    });
  });

  describe('deleteAccount', () => {
    it('should delete the account', async () => {
      const { service, accountStore } = setup();

      await expect(service.deleteAccount(ACCOUNT_ID)).resolves.toBeUndefined();

      expect(accountStore.delete).toHaveBeenCalledWith(ACCOUNT_ID);
    });

    it('should answer NOT_FOUND for an id that is not a UUID, without calling the store', async () => {
      const { service, accountStore } = setup();

      const error = await rejectionOf(service.deleteAccount('not-a-uuid'));

      expect(error.code).toBe('NOT_FOUND');
      expect(accountStore.delete).not.toHaveBeenCalled();
    });

    it('should answer NOT_FOUND when the store deleted nothing', async () => {
      const { service, accountStore } = setup();
      accountStore.delete.mockResolvedValue(false);

      const error = await rejectionOf(service.deleteAccount(ACCOUNT_ID));

      expect(error.code).toBe('NOT_FOUND');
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
        scopes: GRANTED,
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
      expect(accountStore.markNeedsReauth).not.toHaveBeenCalled();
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

    it('should reject with NOT_FOUND when the account was deleted during the callback', async () => {
      // Given
      const { service, accountStore } = setup();
      accountStore.connect.mockResolvedValue(null);

      // When
      const error = await rejectionOf(
        service.completeAuthorization({ code: 'c', state: validState() }),
      );

      // Then
      expect(error).toBeInstanceOf(AppError);
      expect(error.code).toBe('NOT_FOUND');
      expect(error.message).toBe('Account not found');
    });

    it('should reconnect a NEEDS_REAUTH account with the new tokens', async () => {
      const { service, accountStore } = setup();
      accountStore.get.mockResolvedValue(
        account({ status: 'NEEDS_REAUTH', ebayUserId: 'ebay-user-1' }),
      );
      accountStore.connect.mockResolvedValue(
        account({ status: 'CONNECTED', ebayUserId: 'ebay-user-1' }),
      );

      const connected = await service.completeAuthorization({ code: 'c0de', state: validState() });

      expect(accountStore.connect).toHaveBeenCalledWith(ACCOUNT_ID, {
        tokens,
        ebayUserId: 'ebay-user-1',
        scopes: GRANTED,
      });
      expect(connected.status).toBe('CONNECTED');
    });

    it('should refuse another eBay seller with EBAY_ACCOUNT_MISMATCH', async () => {
      const { service, accountStore } = setup();
      accountStore.connect.mockRejectedValue(new EbayAccountMismatchError(ACCOUNT_ID));

      const error = await rejectionOf(
        service.completeAuthorization({ code: 'c', state: validState() }),
      );

      expect(error).toBeInstanceOf(AppError);
      expect(error.code).toBe('EBAY_ACCOUNT_MISMATCH');
    });

    it('should refuse a seller linked to another account with EBAY_ACCOUNT_ALREADY_LINKED', async () => {
      const { service, accountStore } = setup();
      accountStore.connect.mockRejectedValue(
        new EbayAccountAlreadyLinkedError(ACCOUNT_ID, OTHER_ID),
      );

      const error = await rejectionOf(
        service.completeAuthorization({ code: 'c', state: validState() }),
      );

      expect(error).toBeInstanceOf(AppError);
      expect(error.code).toBe('EBAY_ACCOUNT_ALREADY_LINKED');
      expect(error.details).toEqual({ accountId: OTHER_ID });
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
