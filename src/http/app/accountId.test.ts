import request from 'supertest';
import { createEbayClientFactory, createEbayGateway, type EbayHttpRequest } from '../../ebay';
import { toLogSafe } from '../../errors';
import { makeTestLogger } from '../../logging/testLogger';
import { AccountService } from '../../services/accountService';
import { ListingService } from '../../services/listingService';
import { createOAuthStateSigner } from '../../services/oauthState';
import { OrderService } from '../../services/orderService';
import type { Account, AccountStore } from '../../store/accountStore';
import type { TokenStore } from '../../store/tokenStore';
import { EBAY_CONFIG, httpConfig } from '../../testing/fixtures';
import { createTestIdempotencyGuard } from '../../testing/inMemoryIdempotencyStore';
import { createApp } from '.';

const API_KEY = 'account-id-test-gateway-api-key-0123456789';
const AUTH = { Authorization: `Bearer ${API_KEY}` };
const PSEUDO_UUID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';

const HTTP = httpConfig(API_KEY);

const accountN = (n: number): Account => ({
  id: `${String(n).padStart(8, '1')}-2222-4333-8444-555555555555`,
  label: `Shop ${n}`,
  status: 'CONNECTED',
  ebayUserId: `ebay-user-${n}`,
  marketplaceId: 'EBAY_FR',
  scopes: ['scope/a'],
  createdAt: new Date('2026-12-03T10:00:00Z'),
});

/** Real account service and eBay layer in the real app; only the stores and the HTTP layer are fake. */
class AccountsPage {
  readonly accountStore: jest.Mocked<AccountStore>;
  readonly tokenStore: jest.Mocked<TokenStore>;
  private readonly app: ReturnType<typeof createApp>;

  constructor(accounts: Account[] = []) {
    this.accountStore = {
      get: jest.fn().mockResolvedValue(null),
      getDetails: jest.fn().mockResolvedValue(null),
      list: jest.fn().mockResolvedValue(accounts),
      markNeedsReauth: jest.fn(),
      rename: jest.fn(),
      delete: jest.fn(),
      requestReauth: jest.fn(),
    } as unknown as jest.Mocked<AccountStore>;
    this.tokenStore = { get: jest.fn(), replace: jest.fn() } as jest.Mocked<TokenStore>;
    const ebay = createEbayGateway({
      clients: createEbayClientFactory({
        config: EBAY_CONFIG,
        tokenStore: this.tokenStore,
        accountStore: this.accountStore,
        request: {} as EbayHttpRequest,
      }),
    });
    this.app = createApp({
      services: {
        accountService: new AccountService({
          returnUrls: [],
          accountStore: this.accountStore,
          ebay,
          oauthClient: {
            scopes: [],
            authorizationUrl: jest.fn(),
            exchangeCode: jest.fn(),
            fetchUserId: jest.fn(),
          },
          stateSigner: createOAuthStateSigner('account-id-test-state-secret-0123456789abcdef'),
          marketplaceId: 'EBAY_FR',
        }),
        listingService: new ListingService({ ebay, idempotency: createTestIdempotencyGuard() }),
        orderService: new OrderService({ ebay, idempotency: createTestIdempotencyGuard() }),
        feedbackService: {
          listFeedback: jest.fn().mockResolvedValue({ items: [], page: 1, pageSize: 25, total: 0 }),
        },
      },
      http: HTTP,
      logSerializer: toLogSafe,
      logger: makeTestLogger().logger,
    });
  }

  get(path: string) {
    return request(this.app).get(path).set(AUTH);
  }

  expectNoStoreRead() {
    expect(this.accountStore.get).not.toHaveBeenCalled();
    expect(this.accountStore.getDetails).not.toHaveBeenCalled();
    expect(this.tokenStore.get).not.toHaveBeenCalled();
  }
}

describe('account id rule', () => {
  it.each([
    `/accounts/${PSEUDO_UUID}`,
    `/accounts/${PSEUDO_UUID}/me`,
    `/accounts/${PSEUDO_UUID}/listings`,
    `/accounts/${PSEUDO_UUID}/orders`,
  ])('should answer 404 NOT_FOUND for GET %s, without any store read', async (path) => {
    // Given
    const page = new AccountsPage();

    // When
    const res = await page.get(path);

    // Then
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
    page.expectNoStoreRead();
  });
});

describe('GET /accounts', () => {
  const accounts = [1, 2, 3].map(accountN);

  it('should return the first page of summaries with the default paging', async () => {
    // Given
    const page = new AccountsPage(accounts);

    // When
    const res = await page.get('/accounts');

    // Then
    expect(res.status).toBe(200);
    expect(res.body.page).toBe(1);
    expect(res.body.pageSize).toBe(25);
    expect(res.body.total).toBe(3);
    expect(res.body.items.map((item: { id: string }) => item.id)).toEqual(
      accounts.map((a) => a.id),
    );
    expect(res.body.items[0]).not.toHaveProperty('scopes');
  });

  it('should return the requested page in store order', async () => {
    // Given
    const page = new AccountsPage(accounts);

    // When
    const res = await page.get('/accounts?page=2&pageSize=2');

    // Then
    expect(res.body.items.map((item: { id: string }) => item.id)).toEqual([accounts[2].id]);
    expect(res.body).toMatchObject({ page: 2, pageSize: 2, total: 3 });
  });

  it('should return no item for a page beyond the last one, with the real total', async () => {
    // Given
    const page = new AccountsPage(accounts);

    // When
    const res = await page.get('/accounts?page=9');

    // Then
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ items: [], page: 9, pageSize: 25, total: 3 });
  });

  it('should return an empty page when there is no account', async () => {
    // Given
    const page = new AccountsPage();

    // When
    const res = await page.get('/accounts');

    // Then
    expect(res.body).toEqual({ items: [], page: 1, pageSize: 25, total: 0 });
  });

  it.each(['page=0', 'pageSize=101', 'pageSize=abc'])(
    'should answer 400 VALIDATION_ERROR with details for ?%s',
    async (query) => {
      // Given
      const page = new AccountsPage(accounts);

      // When
      const res = await page.get(`/accounts?${query}`);

      // Then
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
      expect(res.body.error.details.issues).toEqual([
        { path: expect.any(String), message: expect.any(String) },
      ]);
    },
  );
});
