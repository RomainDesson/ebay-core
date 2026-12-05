import request from 'supertest';
import type { AppConfig, EbayConfig } from '../../config/env';
import { createEbayClientFactory, createEbayGateway, type EbayHttpRequest } from '../../ebay';
import { AccountService } from '../../services/accountService';
import { ListingService } from '../../services/listingService';
import { createOAuthStateSigner } from '../../services/oauthState';
import type { Account, AccountStore } from '../../store/accountStore';
import type { TokenStore } from '../../store/tokenStore';
import { createApp } from '.';

const API_KEY = 'listings-test-gateway-api-key-0123456789';
const AUTH = { Authorization: `Bearer ${API_KEY}` };
const ACCOUNT_ID = '11111111-2222-4333-8444-555555555555';

const HTTP: AppConfig['http'] = {
  apiKey: API_KEY,
  rateLimit: { windowMs: 60_000, max: 1000, publicMax: 1000 },
  trustProxy: 0,
  corsOrigins: [],
};

const EBAY_CONFIG: EbayConfig = {
  appId: 'TestApp-1234567890',
  certId: 'cert',
  devId: 'dev',
  sandbox: true,
  marketplaceId: 'EBAY_FR',
  ruName: 'Test-RuName',
};

const connectedAccount = (status: Account['status'] = 'CONNECTED'): Account => ({
  id: ACCOUNT_ID,
  label: 'Shop',
  status,
  ebayUserId: 'ebay-user-1',
  marketplaceId: 'EBAY_FR',
  scopes: ['scope/a'],
  createdAt: new Date('2026-12-03T10:00:00Z'),
});

const itemXml = (n: number) => `<Item>
  <ItemID>11055321234${n}</ItemID><Title>Lamp ${n}</Title>
  <QuantityAvailable>${n + 1}</QuantityAvailable>
  <SellingStatus><CurrentPrice currencyID="EUR">${n}.50</CurrentPrice><QuantitySold>${n}</QuantitySold></SellingStatus>
  <ListingDetails><ViewItemURL>https://www.ebay.fr/itm/11055321234${n}</ViewItemURL></ListingDetails>
  <PictureDetails><GalleryURL>https://i.ebayimg.com/lamp${n}.jpg</GalleryURL></PictureDetails>
</Item>`;

const listing = (n: number) => ({
  id: `11055321234${n}`,
  title: `Lamp ${n}`,
  price: { amount: `${n}.50`, currency: 'EUR' },
  quantity: n + 1,
  quantitySold: n,
  url: `https://www.ebay.fr/itm/11055321234${n}`,
  imageUrl: `https://i.ebayimg.com/lamp${n}.jpg`,
  status: 'ACTIVE',
});

const tradingResponse = (itemCount: number, total = itemCount) => {
  const items = Array.from({ length: itemCount }, (_, i) => itemXml(i + 1)).join('');
  return `<?xml version="1.0" encoding="UTF-8"?><GetMyeBaySellingResponse xmlns="urn:ebay:apis:eBLBaseComponents"><Ack>Success</Ack><ActiveList>${
    itemCount > 0 ? `<ItemArray>${items}</ItemArray>` : ''
  }<PaginationResult><TotalNumberOfEntries>${total}</TotalNumberOfEntries></PaginationResult></ActiveList></GetMyeBaySellingResponse>`;
};

/** Real listing service and eBay layer in the real app; only the stores and the HTTP layer are fake. */
const setup = (account: Account | null = connectedAccount()) => {
  const fakeHttp = {
    instance: {},
    get: jest.fn().mockRejectedValue(new Error('unexpected get')),
    post: jest.fn().mockRejectedValue(new Error('unexpected post')),
    postForm: jest.fn().mockRejectedValue(new Error('unexpected postForm')),
    put: jest.fn().mockRejectedValue(new Error('unexpected put')),
    delete: jest.fn().mockRejectedValue(new Error('unexpected delete')),
  };
  const ebayRequest = fakeHttp as typeof fakeHttp & EbayHttpRequest;
  const accountStore = {
    get: jest.fn().mockResolvedValue(account),
    markNeedsReauth: jest.fn(),
  } as unknown as jest.Mocked<AccountStore>;
  const tokenStore: TokenStore = {
    get: jest.fn().mockResolvedValue({
      accessToken: 'access-token',
      accessTokenExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
      refreshToken: 'refresh-token',
      refreshTokenExpiresAt: null,
    }),
    replace: jest.fn(),
  };
  const ebay = createEbayGateway({
    clients: createEbayClientFactory({
      config: EBAY_CONFIG,
      tokenStore,
      accountStore,
      request: ebayRequest,
    }),
  });
  const app = createApp({
    services: {
      accountService: new AccountService({
        accountStore,
        ebay,
        oauthClient: {
          scopes: [],
          authorizationUrl: jest.fn(),
          exchangeCode: jest.fn(),
          fetchUserId: jest.fn(),
        },
        stateSigner: createOAuthStateSigner('listings-test-state-secret-0123456789abcdef'),
        marketplaceId: 'EBAY_FR',
      }),
      listingService: new ListingService({ ebay }),
    },
    http: HTTP,
  });
  return { app, ebayRequest };
};

/** Consumer-facing page of listings: GET /accounts/:id/listings. */
class ListingsPage {
  readonly ebayRequest: ReturnType<typeof setup>['ebayRequest'];
  private readonly app: ReturnType<typeof setup>['app'];

  constructor(account: Account | null = connectedAccount()) {
    const { app, ebayRequest } = setup(account);
    this.app = app;
    this.ebayRequest = ebayRequest;
  }

  /** eBay answers with `itemCount` listings out of `total`. */
  ebayAnswers(itemCount: number, total = itemCount) {
    this.ebayRequest.post.mockResolvedValue({ data: tradingResponse(itemCount, total) });
  }

  get(query = '', id = ACCOUNT_ID) {
    return request(this.app).get(`/accounts/${id}/listings${query}`).set(AUTH);
  }

  getWithoutKey() {
    return request(this.app).get(`/accounts/${ACCOUNT_ID}/listings`);
  }

  get ebayBody(): string {
    return this.ebayRequest.post.mock.calls[0][1] as string;
  }
}

describe('GET /accounts/:id/listings', () => {
  describe('active listings', () => {
    it('should return the 3 active listings in the Listing format with the default page', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswers(3);

      // When
      const res = await page.get();

      // Then
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        items: [listing(1), listing(2), listing(3)],
        page: 1,
        pageSize: 25,
        total: 3,
      });
    });

    it('should return an empty page when the seller has no active listing', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswers(0);

      // When
      const res = await page.get();

      // Then
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ items: [], page: 1, pageSize: 25, total: 0 });
    });

    it('should return the single listing in an array', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswers(1);

      // When
      const res = await page.get('?status=active');

      // Then
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ items: [listing(1)], page: 1, pageSize: 25, total: 1 });
    });

    it('should send the requested page and page size to eBay', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswers(0, 3);

      // When
      const res = await page.get('?page=2&pageSize=10');

      // Then
      expect(res.body).toEqual({ items: [], page: 2, pageSize: 10, total: 3 });
      expect(page.ebayBody).toMatch(/<PageNumber>\s*2\s*<\/PageNumber>/);
      expect(page.ebayBody).toMatch(/<EntriesPerPage>\s*10\s*<\/EntriesPerPage>/);
    });
  });

  describe('invalid query', () => {
    it.each(['status=sold', 'page=0', 'pageSize=101', 'pageSize=abc'])(
      'should answer 400 VALIDATION_ERROR for ?%s, without calling eBay',
      async (query) => {
        // Given
        const page = new ListingsPage();

        // When
        const res = await page.get(`?${query}`);

        // Then
        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe('VALIDATION_ERROR');
        expect(res.body.error.details.issues).toEqual([
          { path: expect.any(String), message: expect.any(String) },
        ]);
        expect(page.ebayRequest.post).not.toHaveBeenCalled();
      },
    );
  });

  describe('account', () => {
    it.each([
      ['a non-UUID id', connectedAccount(), 'not-a-uuid'],
      ['an unknown id', null, ACCOUNT_ID],
    ])('should answer 404 NOT_FOUND for %s, without calling eBay', async (_label, account, id) => {
      // Given
      const page = new ListingsPage(account);

      // When
      const res = await page.get('', id);

      // Then
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('NOT_FOUND');
      expect(page.ebayRequest.post).not.toHaveBeenCalled();
    });

    it.each(['PENDING', 'NEEDS_REAUTH'] as const)(
      'should answer 409 EBAY_AUTH_REQUIRED for a %s account, without calling eBay',
      async (status) => {
        // Given
        const page = new ListingsPage(connectedAccount(status));

        // When
        const res = await page.get();

        // Then
        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe('EBAY_AUTH_REQUIRED');
        expect(page.ebayRequest.post).not.toHaveBeenCalled();
      },
    );

    it('should require the gateway key', async () => {
      // Given
      const page = new ListingsPage();

      // When
      const res = await page.getWithoutKey();

      // Then
      expect(res.status).toBe(401);
      expect(page.ebayRequest.post).not.toHaveBeenCalled();
    });
  });
});
