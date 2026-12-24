import { createEbayOAuthClient, type EbayHttpRequest } from '../../ebay';
import { EBAY_SCOPES, FULFILLMENT_SCOPE } from '../../ebay/scopes';
import type { Account, AccountStore } from '../../store/accountStore';
import { EBAY_CONFIG } from '../../testing/fixtures';
import { createOAuthStateSigner } from '../oauthState';
import { AccountService } from '.';

const ACCOUNT_ID = '11111111-2222-4333-8444-555555555555';

const stored = (overrides: Partial<Account> = {}): Account => ({
  id: ACCOUNT_ID,
  label: 'Shop',
  status: 'PENDING',
  ebayUserId: null,
  marketplaceId: 'EBAY_FR',
  scopes: [],
  createdAt: new Date(),
  ...overrides,
});

describe('OAuth scopes single source', () => {
  it('should store on create and connect the scopes of the authorization URL, orders included', async () => {
    // Given
    const request = {
      instance: {},
      get: jest.fn().mockResolvedValue({ data: { userId: 'ebay-user-1', username: 'seller' } }),
      post: jest.fn(),
      postForm: jest.fn().mockResolvedValue({
        data: { access_token: 'acc', refresh_token: 'ref', expires_in: 7200 },
      }),
      put: jest.fn(),
      delete: jest.fn(),
    } as unknown as EbayHttpRequest;
    const oauthClient = createEbayOAuthClient(
      {
        appId: 'TestApp-1234567890',
        certId: 'cert',
        devId: 'dev',
        sandbox: true,
        marketplaceId: 'EBAY_FR',
        ruName: 'Test-RuName',
      },
      request,
    );
    const accountStore = {
      create: jest.fn().mockResolvedValue(stored()),
      get: jest.fn().mockResolvedValue(stored()),
      connect: jest.fn().mockResolvedValue(stored({ status: 'CONNECTED' })),
    } as unknown as jest.Mocked<AccountStore>;
    const service = new AccountService({
      returnUrls: [],
      accountStore,
      oauthClient,
      ebay: { getSellerIdentity: jest.fn() },
      stateSigner: createOAuthStateSigner('test-oauth-state-secret-0123456789abcdef'),
      marketplaceId: 'EBAY_FR',
    });

    // When
    const { authUrl } = await service.createAccount('Shop');
    const state = new URL(authUrl).searchParams.get('state') ?? '';
    await service.completeAuthorization({ code: 'c0de', state });

    // Then
    const urlScopes = new URL(authUrl).searchParams.get('scope')?.split(' ');
    expect(urlScopes).toContain(FULFILLMENT_SCOPE);
    expect(urlScopes).toEqual(EBAY_SCOPES);
    expect(accountStore.create.mock.calls[0][0].scopes).toEqual(urlScopes);
    expect(accountStore.connect.mock.calls[0][1].scopes).toEqual(urlScopes);
  });
});

describe('Account connected before sell.listing and sell.account.readonly', () => {
  it('should stay CONNECTED and be flagged reconnectRequired', async () => {
    // Given
    const added = [
      'https://api.ebay.com/oauth/api_scope/sell.listing',
      'https://api.ebay.com/oauth/api_scope/sell.account.readonly',
    ];
    const account = stored({
      status: 'CONNECTED',
      scopes: EBAY_SCOPES.filter((scope) => !added.includes(scope)),
    });
    const accountStore = {
      getDetails: jest.fn().mockResolvedValue({ ...account, refreshTokenExpiresAt: null }),
    } as unknown as jest.Mocked<AccountStore>;
    const service = new AccountService({
      returnUrls: [],
      accountStore,
      oauthClient: createEbayOAuthClient(EBAY_CONFIG),
      ebay: { getSellerIdentity: jest.fn() },
      stateSigner: createOAuthStateSigner('test-oauth-state-secret-0123456789abcdef'),
      marketplaceId: 'EBAY_FR',
    });

    // When
    const result = await service.getAccount(ACCOUNT_ID);

    // Then
    expect(result.status).toBe('CONNECTED');
    expect(result.reconnectRequired).toBe(true);
  });
});
