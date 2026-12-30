import { AxiosError } from 'axios';
import request from 'supertest';
import { createEbayClientFactory, createEbayGateway, type EbayHttpRequest } from '../../ebay';
import { EBAY_SCOPES } from '../../ebay/scopes';
import { toLogSafe } from '../../errors';
import { makeTestLogger } from '../../logging/testLogger';
import { AccountService } from '../../services/accountService';
import { IdempotencyGuard } from '../../services/idempotency';
import { ListingService } from '../../services/listingService';
import { createOAuthStateSigner } from '../../services/oauthState';
import type { Account, AccountStore } from '../../store/accountStore';
import type { TokenStore } from '../../store/tokenStore';
import { EBAY_CONFIG, httpConfig } from '../../testing/fixtures';
import { createInMemoryIdempotencyStore } from '../../testing/inMemoryIdempotencyStore';
import { createApp } from '.';

const API_KEY = 'listings-test-gateway-api-key-0123456789';
const AUTH = { Authorization: `Bearer ${API_KEY}` };
const ACCOUNT_ID = '11111111-2222-4333-8444-555555555555';

const HTTP = httpConfig(API_KEY);

const READ_SCOPE = 'https://api.ebay.com/oauth/api_scope/sell.inventory.readonly';
const WRITE_SCOPE = 'https://api.ebay.com/oauth/api_scope/sell.inventory';

/** Trading error codes for a refused token: IAF expired / invalid, auth token invalid / hard expired. */
const TOKEN_REFUSED_CODES = ['21917053', '21916984', '931', '932'];

const connectedAccount = (status: Account['status'] = 'CONNECTED'): Account => ({
  id: ACCOUNT_ID,
  label: 'Shop',
  status,
  ebayUserId: 'ebay-user-1',
  marketplaceId: 'EBAY_FR',
  scopes: ['scope/a', READ_SCOPE, WRITE_SCOPE],
  createdAt: new Date('2026-12-03T10:00:00Z'),
});

const itemXml = (n: number) => `<Item>
  <ItemID>11055321234${n}</ItemID><Title>Lamp ${n}</Title>
  <Quantity>${2 * n + 1}</Quantity>
  <SellingStatus><CurrentPrice currencyID="EUR">${n}.50</CurrentPrice><QuantitySold>${n}</QuantitySold></SellingStatus>
  <ListingDetails><ViewItemURL>https://www.ebay.com/itm/11055321234${n}</ViewItemURL></ListingDetails>
  <PictureDetails><GalleryURL>https://i.ebayimg.com/lamp${n}.jpg</GalleryURL></PictureDetails>
</Item>`;

const listing = (n: number) => ({
  id: `11055321234${n}`,
  title: `Lamp ${n}`,
  price: { amount: `${n}.50`, currency: 'EUR' },
  quantityAvailable: n + 1,
  quantitySold: n,
  url: `https://www.sandbox.ebay.fr/itm/11055321234${n}`,
  imageUrl: `https://i.ebayimg.com/lamp${n}.jpg`,
  status: 'ACTIVE',
  hasVariations: false,
  sku: null,
  variations: [],
});

/** A variation as the list and the detail answer it, with the Size attribute. */
const variationOf = (
  sku: string,
  size: string,
  amount: string,
  quantityAvailable: number,
  quantitySold: number,
) => ({
  sku,
  attributes: { Size: size },
  price: { amount, currency: 'EUR' },
  quantityAvailable,
  quantitySold,
});

const tradingResponse = (itemCount: number, total = itemCount) => {
  const items = Array.from({ length: itemCount }, (_, i) => itemXml(i + 1)).join('');
  return `<?xml version="1.0" encoding="UTF-8"?><GetMyeBaySellingResponse xmlns="urn:ebay:apis:eBLBaseComponents"><Ack>Success</Ack><ActiveList>${
    itemCount > 0 ? `<ItemArray>${items}</ItemArray>` : ''
  }<PaginationResult><TotalNumberOfEntries>${total}</TotalNumberOfEntries></PaginationResult></ActiveList></GetMyeBaySellingResponse>`;
};

type VariationSpec = {
  price: string;
  quantity: number;
  sold: number;
  size?: string;
  /** `null`: the Variation has no SKU element. */
  sku?: string | null;
  /** Adds a second NameValueList; several values give a repeated `Value`. */
  color?: string | string[];
};

/** The Variations block of a multi-variation item (currency EUR). */
const variationsXml = (variations: VariationSpec[]) =>
  `<Variations>${variations
    .map(
      (v, i) =>
        `<Variation>${v.sku === null ? '' : `<SKU>${v.sku ?? `TS-${i}`}</SKU>`}<StartPrice currencyID="EUR">${v.price}</StartPrice><Quantity>${v.quantity}</Quantity><SellingStatus><QuantitySold>${v.sold}</QuantitySold></SellingStatus><VariationSpecifics><NameValueList><Name>Size</Name><Value>${v.size ?? `S${i}`}</Value></NameValueList>${
          v.color
            ? `<NameValueList><Name>Color</Name>${[v.color]
                .flat()
                .map((c) => `<Value>${c}</Value>`)
                .join('')}</NameValueList>`
            : ''
        }</VariationSpecifics></Variation>`,
    )
    .join('')}</Variations>`;

const DEFAULT_VARIATIONS: VariationSpec[] = [
  { price: '12', quantity: 4, sold: 1 },
  { price: '9.90', quantity: 5, sold: 2 },
  { price: '10.5', quantity: 3, sold: 0 },
];

/** A list item with variations: no item-level price, an item-level quantity to ignore. */
const variationItemXml = (n: number, variations = DEFAULT_VARIATIONS) => `<Item>
  <ItemID>11055321234${n}</ItemID><Title>Lamp ${n}</Title>
  <Quantity>99</Quantity>
  <SellingStatus><QuantitySold>77</QuantitySold></SellingStatus>
  <ListingDetails><ViewItemURL>https://www.ebay.fr/itm/11055321234${n}</ViewItemURL></ListingDetails>
  <PictureDetails><GalleryURL>https://i.ebayimg.com/lamp${n}.jpg</GalleryURL></PictureDetails>
  ${variationsXml(variations)}
</Item>`;

const tradingResponseOf = (itemsXml: string, total: number) =>
  `<?xml version="1.0" encoding="UTF-8"?><GetMyeBaySellingResponse xmlns="urn:ebay:apis:eBLBaseComponents"><Ack>Success</Ack><ActiveList><ItemArray>${itemsXml}</ItemArray><PaginationResult><TotalNumberOfEntries>${total}</TotalNumberOfEntries></PaginationResult></ActiveList></GetMyeBaySellingResponse>`;

/** GetItem answer for a variation listing: item-level price and quantities are to be ignored. */
const getVariationItemResponse = (
  options: { seller?: string; status?: string; variations?: VariationSpec[] } = {},
) =>
  getItemResponse(options)
    .replace('<Quantity>3</Quantity>', '<Quantity>99</Quantity>')
    .replace('<QuantitySold>1</QuantitySold>', '<QuantitySold>77</QuantitySold>')
    .replace('</Item>', `${variationsXml(options.variations ?? DEFAULT_VARIATIONS)}</Item>`);

const ITEM_ID = '110553212345';

/** Trading GetItem answer for a listing of `seller`. */
const getItemResponse = ({ seller = 'seller_shop', status = 'Active' } = {}) =>
  `<?xml version="1.0" encoding="UTF-8"?><GetItemResponse xmlns="urn:ebay:apis:eBLBaseComponents"><Ack>Success</Ack><Item><ItemID>${ITEM_ID}</ItemID><Title>Vintage lamp</Title><Quantity>3</Quantity><Seller><UserID>${seller}</UserID></Seller><SellingStatus><CurrentPrice currencyID="EUR">12.50</CurrentPrice><QuantitySold>1</QuantitySold><ListingStatus>${status}</ListingStatus></SellingStatus><ListingDetails><ViewItemURL>https://www.ebay.fr/itm/${ITEM_ID}</ViewItemURL></ListingDetails><PictureDetails><PictureURL>https://i.ebayimg.com/lamp.jpg</PictureURL></PictureDetails></Item></GetItemResponse>`;

const REVISE_OK = `<?xml version="1.0" encoding="UTF-8"?><ReviseInventoryStatusResponse xmlns="urn:ebay:apis:eBLBaseComponents"><Ack>Success</Ack></ReviseInventoryStatusResponse>`;

/** GetItem answer for the listing once its price is `price`. */
const getItemAtPrice = (price: string, options: { seller?: string; status?: string } = {}) =>
  getItemResponse(options).replace('>12.50<', `>${price}<`);

/** GetItem answer for the listing with `quantity` (sales included) and `sold` sales. */
const getItemWithQuantities = (
  quantity: number,
  sold: number,
  options: { seller?: string; status?: string } = {},
) =>
  getItemResponse(options)
    .replace('<Quantity>3</Quantity>', `<Quantity>${quantity}</Quantity>`)
    .replace('<QuantitySold>1</QuantitySold>', `<QuantitySold>${sold}</QuantitySold>`);

const END_OK = `<?xml version="1.0" encoding="UTF-8"?><EndFixedPriceItemResponse xmlns="urn:ebay:apis:eBLBaseComponents"><Ack>Success</Ack></EndFixedPriceItemResponse>`;

const tradingFailure = (code: string, root = 'GetItemResponse') =>
  `<?xml version="1.0" encoding="UTF-8"?><${root} xmlns="urn:ebay:apis:eBLBaseComponents"><Ack>Failure</Ack><Errors><ShortMessage>secret-ebay-message</ShortMessage><ErrorCode>${code}</ErrorCode></Errors></${root}>`;

/** Failure with several `<Errors>` blocks, in order: [code, severity, classification?]. */
const tradingFailureWith = (
  root: string,
  errors: Array<[code: string, severity: 'Warning' | 'Error', classification?: string]>,
) =>
  `<?xml version="1.0" encoding="UTF-8"?><${root} xmlns="urn:ebay:apis:eBLBaseComponents"><Ack>Failure</Ack>${errors
    .map(
      ([code, severity, classification = 'RequestError']) =>
        `<Errors><ShortMessage>secret-ebay-message</ShortMessage><ErrorCode>${code}</ErrorCode><SeverityCode>${severity}</SeverityCode><ErrorClassification>${classification}</ErrorClassification></Errors>`,
    )
    .join('')}</${root}>`;

/** Real listing service and eBay layer in the real app; only the stores and the HTTP layer are fake. */
const setup = (account: Account | null = connectedAccount(), config = EBAY_CONFIG) => {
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
  const tokenStore: jest.Mocked<TokenStore> = {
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
      config,
      tokenStore,
      accountStore,
      request: ebayRequest,
    }),
  });
  const idempotencyStore = createInMemoryIdempotencyStore();
  const idempotency = new IdempotencyGuard({ store: idempotencyStore.store });
  const app = createApp({
    services: {
      accountService: new AccountService({
        returnUrls: [],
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
      listingService: new ListingService({ ebay, idempotency }),
      orderService: {
        listOrders: jest.fn(),
        getOrder: jest.fn(),
        shipOrder: jest.fn(),
        sendMessage: jest.fn(),
        listConversations: jest.fn(),
        getConversation: jest.fn(),
      },
      feedbackService: { listFeedback: jest.fn() },
    },
    http: HTTP,
    logSerializer: toLogSafe,
    logger: makeTestLogger().logger,
  });
  return { app, ebayRequest, tokenStore, idempotencyStore: idempotencyStore.store, accountStore };
};

/** Consumer-facing page of listings: GET /accounts/:id/listings. */
class ListingsPage {
  readonly ebayRequest: ReturnType<typeof setup>['ebayRequest'];
  readonly tokenStore: ReturnType<typeof setup>['tokenStore'];
  readonly idempotencyStore: ReturnType<typeof setup>['idempotencyStore'];
  readonly accountStore: ReturnType<typeof setup>['accountStore'];
  private readonly app: ReturnType<typeof setup>['app'];

  constructor(account: Account | null = connectedAccount(), config = EBAY_CONFIG) {
    const { app, ebayRequest, tokenStore, idempotencyStore, accountStore } = setup(account, config);
    this.accountStore = accountStore;
    this.idempotencyStore = idempotencyStore;
    this.app = app;
    this.ebayRequest = ebayRequest;
    this.tokenStore = tokenStore;
  }

  /** eBay answers with `itemCount` listings out of `total`. */
  ebayAnswers(itemCount: number, total = itemCount) {
    this.ebayRequest.post.mockResolvedValue({ data: tradingResponse(itemCount, total) });
  }

  /** eBay answers GetMyeBaySelling with one listing, after `change` rewrote its XML. */
  ebayAnswersOneListing(change: (xml: string) => string) {
    this.ebayRequest.post.mockResolvedValue({ data: change(tradingResponse(1)) });
  }

  /** eBay answers with the raw `<Item>` XML fragments. */
  ebayAnswersItems(itemsXml: string, total: number) {
    this.ebayRequest.post.mockResolvedValue({ data: tradingResponseOf(itemsXml, total) });
  }

  get(query = '', id = ACCOUNT_ID) {
    return request(this.app).get(`/accounts/${id}/listings${query}`).set(AUTH);
  }

  /** eBay answers GetItem with `xml` and the identity call with the seller `seller_shop`. */
  ebayAnswersItem(xml: string) {
    this.ebayRequest.post.mockResolvedValue({ data: xml });
    this.ebayRequest.get.mockResolvedValue({
      data: { userId: 'ebay-user-1', username: 'seller_shop' },
    });
  }

  getItem(itemId = ITEM_ID, id = ACCOUNT_ID, query = '') {
    return request(this.app).get(`/accounts/${id}/listings/${itemId}${query}`).set(AUTH);
  }

  /** Trading calls made so far, with the body sent, for one call name. */
  tradingBodies(callName: string): string[] {
    return this.ebayRequest.post.mock.calls
      .filter(([, , options]) => options?.headers?.['X-EBAY-API-CALL-NAME'] === callName)
      .map(([, body]) => body as string);
  }

  /**
   * The seller is `seller_shop`; GetItem answers `reads` in turn (the last one repeats) and
   * ReviseInventoryStatus answers `revise`, or fails with it when it is an error.
   */
  ebayAnswersRevision({ reads, revise = REVISE_OK }: { reads: string[]; revise?: string | Error }) {
    let read = 0;
    this.ebayRequest.get.mockResolvedValue({
      data: { userId: 'ebay-user-1', username: 'seller_shop' },
    });
    this.ebayRequest.post.mockImplementation(
      async (_url: string, _body: unknown, options?: { headers?: Record<string, unknown> }) => {
        if (options?.headers?.['X-EBAY-API-CALL-NAME'] === 'ReviseInventoryStatus') {
          if (revise instanceof Error) throw revise;
          return { data: revise };
        }
        return { data: reads[Math.min(read++, reads.length - 1)] };
      },
    );
  }

  /**
   * The seller is `seller_shop`; GetItem answers `reads` in turn (the last one repeats) and
   * EndFixedPriceItem answers `end`.
   */
  ebayAnswersEnding({ reads, end = END_OK }: { reads: string[]; end?: string }) {
    let read = 0;
    this.ebayRequest.get.mockResolvedValue({
      data: { userId: 'ebay-user-1', username: 'seller_shop' },
    });
    this.ebayRequest.post.mockImplementation(
      async (_url: string, _body: unknown, options?: { headers?: Record<string, unknown> }) => {
        if (options?.headers?.['X-EBAY-API-CALL-NAME'] === 'EndFixedPriceItem') {
          return { data: end };
        }
        return { data: reads[Math.min(read++, reads.length - 1)] };
      },
    );
  }

  /** POST /accounts/:id/listings/:itemId/end; no body at all when `body` is undefined. */
  endItem(body?: unknown, itemId = ITEM_ID, id = ACCOUNT_ID) {
    const call = request(this.app).post(`/accounts/${id}/listings/${itemId}/end`).set(AUTH);
    return body === undefined ? call : call.send(body as object);
  }

  /** The token endpoint answers a refresh with a new access token. */
  refreshSucceeds() {
    this.tokenStore.replace.mockResolvedValue(true);
    this.ebayRequest.postForm.mockResolvedValue({
      data: { access_token: 'new-access', expires_in: 7200, token_type: 'User Access Token' },
    });
  }

  /** eBay refuses the token (Ack Failure `code`) on the first Trading call, then `then` answers. */
  ebayRefusesTokenThenAnswers(code: string, root: string, then: string) {
    this.ebayRequest.post
      .mockResolvedValueOnce({ data: tradingFailure(code, root) })
      .mockResolvedValue({ data: then });
  }

  patchItem(body: unknown = { price: '15.00' }, itemId = ITEM_ID, id = ACCOUNT_ID) {
    return request(this.app)
      .patch(`/accounts/${id}/listings/${itemId}`)
      .set(AUTH)
      .send(body as object);
  }

  /** PATCH /accounts/:id/listings/:itemId/variations/:sku */
  patchVariation(
    body: unknown = { price: '15.00' },
    sku = 'TS-1',
    itemId = ITEM_ID,
    id = ACCOUNT_ID,
  ) {
    return request(this.app)
      .patch(`/accounts/${id}/listings/${itemId}/variations/${sku}`)
      .set(AUTH)
      .send(body as object);
  }

  /** Any request on the real app, with the API key unless `auth` is false. */
  call(method: 'get' | 'patch' | 'post', path: string, body?: object, auth = true) {
    const call = request(this.app)[method](path);
    if (auth) call.set(AUTH);
    return body === undefined ? call : call.send(body);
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
      expect(res.body.items[0]).not.toHaveProperty('quantity');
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

  describe('url, image and price rules', () => {
    it('should build the url from the sandbox marketplace host, not from ViewItemURL', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersOneListing((xml) => xml);

      // When
      const res = await page.get();

      // Then
      expect(res.body.items[0].url).toBe('https://www.sandbox.ebay.fr/itm/110553212341');
    });

    it('should build the url from the production marketplace host', async () => {
      // Given
      const page = new ListingsPage(connectedAccount(), { ...EBAY_CONFIG, sandbox: false });
      page.ebayAnswersOneListing((xml) => xml);

      // When
      const res = await page.get();

      // Then
      expect(res.body.items[0].url).toBe('https://www.ebay.fr/itm/110553212341');
    });

    it('should accept a listing without ViewItemURL', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersOneListing((xml) => xml.replace(/<ViewItemURL>.*?<\/ViewItemURL>/, ''));

      // When
      const res = await page.get();

      // Then
      expect(res.status).toBe(200);
      expect(res.body.items[0].url).toBe('https://www.sandbox.ebay.fr/itm/110553212341');
    });

    it('should return imageUrl null when GalleryURL is the eBay stock image', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersOneListing((xml) =>
        xml.replace(
          'https://i.ebayimg.com/lamp1.jpg',
          'https://pics.ebaystatic.com/aw/pics/stockimage1.jpg',
        ),
      );

      // When
      const res = await page.get();

      // Then
      expect(res.body.items[0].imageUrl).toBeNull();
    });

    it.each([
      ['13.5', '13.50'],
      ['12', '12.00'],
    ])('should normalize the price %s to %s', async (sent, expected) => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersOneListing((xml) => xml.replace('>1.50<', `>${sent}<`));

      // When
      const res = await page.get();

      // Then
      expect(res.body.items[0].price).toEqual({ amount: expected, currency: 'EUR' });
    });

    it('should keep a free listing: 0.00 and 0 both give 0.00', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersOneListing((xml) => xml.replace('>1.50<', '>0.00<'));
      const other = new ListingsPage();
      other.ebayAnswersOneListing((xml) => xml.replace('>1.50<', '>0<'));

      // When
      const res = await page.get();
      const resOther = await other.get();

      // Then
      expect(res.status).toBe(200);
      expect(res.body.items[0].price).toEqual({ amount: '0.00', currency: 'EUR' });
      expect(resOther.status).toBe(200);
      expect(resOther.body.items[0].price).toEqual({ amount: '0.00', currency: 'EUR' });
    });

    it.each(['', '-1.50'])('should answer 502 EBAY_API_ERROR for the price "%s"', async (sent) => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersOneListing((xml) => xml.replace('>1.50<', `>${sent}<`));

      // When
      const res = await page.get();

      // Then
      expect(res.status).toBe(502);
      expect(res.body.error.code).toBe('EBAY_API_ERROR');
    });

    it.each(['abc', '1.234'])('should answer 502 EBAY_API_ERROR for the price %s', async (sent) => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersOneListing((xml) => xml.replace('>1.50<', `>${sent}<`));

      // When
      const res = await page.get();

      // Then
      expect(res.status).toBe(502);
      expect(res.body.error.code).toBe('EBAY_API_ERROR');
    });
  });

  describe('listings with variations', () => {
    it('should answer 200 with the lowest variation price and summed quantities', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersItems(variationItemXml(1), 1);

      // When
      const res = await page.get();

      // Then
      expect(res.status).toBe(200);
      expect(res.body.items).toEqual([
        {
          ...listing(1),
          price: { amount: '9.90', currency: 'EUR' },
          quantityAvailable: 9,
          quantitySold: 3,
          hasVariations: true,
          variations: [
            variationOf('TS-0', 'S0', '12.00', 3, 1),
            variationOf('TS-1', 'S1', '9.90', 3, 2),
            variationOf('TS-2', 'S2', '10.50', 3, 0),
          ],
        },
      ]);
      expect(page.tradingBodies('GetItem')).toHaveLength(0);
      expect(page.ebayRequest.post).toHaveBeenCalledTimes(1);
    });

    it('should answer 200 with both a variation listing and a normal one on the same page', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersItems(`${variationItemXml(1)}${itemXml(2)}`, 2);

      // When
      const res = await page.get();

      // Then
      expect(res.status).toBe(200);
      expect(res.body.items).toHaveLength(2);
      expect(res.body.items[0]).toMatchObject({ id: '110553212341', hasVariations: true });
      expect(res.body.items[1]).toEqual(listing(2));
    });

    it('should answer 502 EBAY_API_ERROR when a variation attribute has no Name', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersItems(variationItemXml(1).replace('<Name>Size</Name>', ''), 1);

      // When
      const res = await page.get();

      // Then
      expect(res.status).toBe(502);
      expect(res.body.error.code).toBe('EBAY_API_ERROR');
    });

    it('should handle a single Variation like several', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersItems(variationItemXml(1, [{ price: '7.25', quantity: 6, sold: 2 }]), 1);

      // When
      const res = await page.get();

      // Then
      expect(res.status).toBe(200);
      expect(res.body.items[0]).toMatchObject({
        price: { amount: '7.25', currency: 'EUR' },
        quantityAvailable: 4,
        quantitySold: 2,
        hasVariations: true,
        variations: [variationOf('TS-0', 'S0', '7.25', 4, 2)],
      });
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
  });
});

describe('GET /accounts/:id/listings (refused token)', () => {
  it.each(TOKEN_REFUSED_CODES)(
    'should refresh once, replay the call once and answer 200 when eBay refuses the token (code %s)',
    async (code) => {
      // Given
      const page = new ListingsPage();
      page.ebayRefusesTokenThenAnswers(code, 'GetMyeBaySellingResponse', tradingResponse(1));
      page.refreshSucceeds();

      // When
      const res = await page.get();

      // Then
      expect(res.status).toBe(200);
      expect(res.body.items).toEqual([listing(1)]);
      expect(page.ebayRequest.postForm).toHaveBeenCalledTimes(1);
      expect(page.tokenStore.replace).toHaveBeenCalledWith(
        ACCOUNT_ID,
        'access-token',
        expect.objectContaining({ accessToken: 'new-access' }),
      );
      expect(page.tradingBodies('GetMyeBaySelling')).toHaveLength(2);
      expect(page.ebayRequest.post.mock.calls[1][2]?.headers?.['X-EBAY-API-IAF-TOKEN']).toBe(
        'new-access',
      );
    },
  );

  it.each(TOKEN_REFUSED_CODES)(
    'should answer 502 EBAY_AUTH_EXPIRED after one refresh and two calls when eBay refuses the token again (code %s)',
    async (code) => {
      // Given
      const page = new ListingsPage();
      page.ebayRequest.post.mockResolvedValue({
        data: tradingFailure(code, 'GetMyeBaySellingResponse'),
      });
      page.refreshSucceeds();

      // When
      const res = await page.get();

      // Then
      expect(res.status).toBe(502);
      expect(res.body.error.code).toBe('EBAY_AUTH_EXPIRED');
      expect(page.ebayRequest.postForm).toHaveBeenCalledTimes(1);
      expect(page.tokenStore.replace).toHaveBeenCalledWith(
        ACCOUNT_ID,
        'access-token',
        expect.objectContaining({ accessToken: 'new-access' }),
      );
      expect(page.tradingBodies('GetMyeBaySelling')).toHaveLength(2);
    },
  );
});

describe('GET /accounts/:id/listings (scope)', () => {
  it('should answer 409 EBAY_AUTH_REQUIRED, without calling eBay, when the account lacks the inventory read scope', async () => {
    // Given
    const page = new ListingsPage({ ...connectedAccount(), scopes: ['scope/a', WRITE_SCOPE] });

    // When
    const res = await page.get();

    // Then
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('EBAY_AUTH_REQUIRED');
    expect(page.ebayRequest.post).not.toHaveBeenCalled();
  });
});

describe('Trading scopes of an account connected with EBAY_SCOPES', () => {
  const account = { ...connectedAccount(), scopes: [...EBAY_SCOPES] };

  it('should still list the active listings', async () => {
    // Given
    const page = new ListingsPage(account);
    page.ebayAnswers(1);

    // When
    const res = await page.get();

    // Then
    expect(res.status).toBe(200);
  });

  it('should still change the price of a listing', async () => {
    // Given
    const page = new ListingsPage(account);
    page.ebayAnswersRevision({ reads: [getItemResponse(), getItemAtPrice('15.00')] });

    // When
    const res = await page.patchItem({ price: '15.00' });

    // Then
    expect(res.status).toBe(200);
    expect(page.tradingBodies('ReviseInventoryStatus')).toHaveLength(1);
  });
});

describe('GET /accounts/:id/listings (quota)', () => {
  it('should answer 429 EBAY_RATE_LIMIT when the Trading quota is exhausted', async () => {
    // Given
    const page = new ListingsPage();
    page.ebayRequest.post.mockResolvedValue({
      data: tradingFailure('218050', 'GetMyeBaySellingResponse'),
    });

    // When
    const res = await page.get();

    // Then
    expect(res.status).toBe(429);
    expect(res.body.error.code).toBe('EBAY_RATE_LIMIT');
  });
});

describe('GET /accounts/:id/listings/:itemId (refused token)', () => {
  it.each(TOKEN_REFUSED_CODES)(
    'should refresh once, replay the call once and answer 200 when eBay refuses the token (code %s)',
    async (code) => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersItem(getItemResponse());
      page.ebayRefusesTokenThenAnswers(code, 'GetItemResponse', getItemResponse());
      page.refreshSucceeds();

      // When
      const res = await page.getItem();

      // Then
      expect(res.status).toBe(200);
      expect(res.body.id).toBe(ITEM_ID);
      expect(page.ebayRequest.postForm).toHaveBeenCalledTimes(1);
      expect(page.tokenStore.replace).toHaveBeenCalledWith(
        ACCOUNT_ID,
        'access-token',
        expect.objectContaining({ accessToken: 'new-access' }),
      );
      expect(page.tradingBodies('GetItem')).toHaveLength(2);
    },
  );

  it.each(TOKEN_REFUSED_CODES)(
    'should answer 502 EBAY_AUTH_EXPIRED after one refresh and two calls when eBay refuses the token again (code %s)',
    async (code) => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersItem(tradingFailure(code));
      page.refreshSucceeds();

      // When
      const res = await page.getItem();

      // Then
      expect(res.status).toBe(502);
      expect(res.body.error.code).toBe('EBAY_AUTH_EXPIRED');
      expect(page.ebayRequest.postForm).toHaveBeenCalledTimes(1);
      expect(page.tokenStore.replace).toHaveBeenCalledWith(
        ACCOUNT_ID,
        'access-token',
        expect.objectContaining({ accessToken: 'new-access' }),
      );
      expect(page.tradingBodies('GetItem')).toHaveLength(2);
    },
  );

  it('should answer 409 EBAY_AUTH_REQUIRED, without calling eBay, when the account lacks the inventory read scope', async () => {
    // Given
    const page = new ListingsPage({ ...connectedAccount(), scopes: ['scope/a', WRITE_SCOPE] });

    // When
    const res = await page.getItem();

    // Then
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('EBAY_AUTH_REQUIRED');
    expect(page.ebayRequest.post).not.toHaveBeenCalled();
  });
});

describe('GET /accounts/:id/listings/:itemId', () => {
  describe('listing of the seller', () => {
    it('should return the active listing in the Listing format', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersItem(getItemResponse());

      // When
      const res = await page.getItem();

      // Then
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        id: ITEM_ID,
        title: 'Vintage lamp',
        price: { amount: '12.50', currency: 'EUR' },
        quantityAvailable: 2,
        quantitySold: 1,
        url: `https://www.sandbox.ebay.fr/itm/${ITEM_ID}`,
        imageUrl: 'https://i.ebayimg.com/lamp.jpg',
        status: 'ACTIVE',
        hasVariations: false,
        sku: null,
        variations: [],
        description: null,
        specifics: [],
      });
      expect(res.body).not.toHaveProperty('quantity');
      expect(res.body).not.toHaveProperty('compatibilities');
    });

    it('should return an ended listing with the status ENDED', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersItem(getItemResponse({ status: 'Ended' }));

      // When
      const res = await page.getItem();

      // Then
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('ENDED');
    });
  });

  describe('url, image and price rules', () => {
    it('should build the url from the sandbox marketplace host, not from ViewItemURL', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersItem(
        getItemResponse().replace(
          `https://www.ebay.fr/itm/${ITEM_ID}`,
          'https://www.ebay.com/itm/1',
        ),
      );

      // When
      const res = await page.getItem();

      // Then
      expect(res.body.url).toBe(`https://www.sandbox.ebay.fr/itm/${ITEM_ID}`);
    });

    it('should accept a listing without ViewItemURL', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersItem(getItemResponse().replace(/<ViewItemURL>.*?<\/ViewItemURL>/, ''));

      // When
      const res = await page.getItem();

      // Then
      expect(res.status).toBe(200);
      expect(res.body.url).toBe(`https://www.sandbox.ebay.fr/itm/${ITEM_ID}`);
    });

    it('should return imageUrl null when the only PictureURL is the eBay stock image', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersItem(
        getItemResponse().replace(
          'https://i.ebayimg.com/lamp.jpg',
          'https://pics.ebaystatic.com/aw/pics/stockimage1.jpg',
        ),
      );

      // When
      const res = await page.getItem();

      // Then
      expect(res.body.imageUrl).toBeNull();
    });

    it.each([
      ['13.5', '13.50'],
      ['12', '12.00'],
    ])('should normalize the price %s to %s', async (sent, expected) => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersItem(getItemAtPrice(sent));

      // When
      const res = await page.getItem();

      // Then
      expect(res.body.price).toEqual({ amount: expected, currency: 'EUR' });
    });

    it.each(['abc', '1.234'])('should answer 502 EBAY_API_ERROR for the price %s', async (sent) => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersItem(getItemAtPrice(sent));

      // When
      const res = await page.getItem();

      // Then
      expect(res.status).toBe(502);
      expect(res.body.error.code).toBe('EBAY_API_ERROR');
    });
  });

  describe('listing with variations', () => {
    it('should answer 200 with the lowest variation price and summed quantities', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersItem(getVariationItemResponse());

      // When
      const res = await page.getItem();

      // Then
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        id: ITEM_ID,
        price: { amount: '9.90', currency: 'EUR' },
        quantityAvailable: 9,
        quantitySold: 3,
        hasVariations: true,
      });
    });
  });

  describe('variations of the detail', () => {
    it('should answer the variations in eBay order, with attributes, normalized price and available quantity', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersItem(
        getVariationItemResponse({
          variations: [
            { price: '10.5', quantity: 6, sold: 2, size: 'M', color: 'Red' },
            { price: '9.90', quantity: 5, sold: 5, size: 'L' },
          ],
        }),
      );

      // When
      const res = await page.getItem();

      // Then
      expect(res.status).toBe(200);
      expect(res.body.variations).toEqual([
        {
          sku: 'TS-0',
          attributes: { Size: 'M', Color: 'Red' },
          price: { amount: '10.50', currency: 'EUR' },
          quantityAvailable: 4,
          quantitySold: 2,
        },
        {
          sku: 'TS-1',
          attributes: { Size: 'L' },
          price: { amount: '9.90', currency: 'EUR' },
          quantityAvailable: 0,
          quantitySold: 5,
        },
      ]);
    });

    it('should read a single NameValueList as one attribute', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersItem(
        getVariationItemResponse({
          variations: [{ price: '7', quantity: 1, sold: 0, size: 'XL' }],
        }),
      );

      // When
      const res = await page.getItem();

      // Then
      expect(res.body.variations[0].attributes).toEqual({ Size: 'XL' });
    });

    it('should join the repeated values of a NameValueList with a comma, in eBay order', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersItem(
        getVariationItemResponse({
          variations: [{ price: '7', quantity: 1, sold: 0, size: 'XL', color: ['Blue', 'White'] }],
        }),
      );

      // When
      const res = await page.getItem();

      // Then
      expect(res.status).toBe(200);
      expect(res.body.variations[0].attributes).toEqual({ Size: 'XL', Color: 'Blue, White' });
    });

    it('should answer sku null for a Variation without SKU', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersItem(
        getVariationItemResponse({
          variations: [{ price: '7', quantity: 1, sold: 0, sku: null }],
        }),
      );

      // When
      const res = await page.getItem();

      // Then
      expect(res.status).toBe(200);
      expect(res.body.variations[0].sku).toBeNull();
    });

    it('should answer variations [] for a listing without variations', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersItem(getItemResponse());

      // When
      const res = await page.getItem();

      // Then
      expect(res.body.variations).toEqual([]);
    });
  });

  describe('description, specifics and compatibilities', () => {
    const CONTENT_XML =
      '<Description>&lt;p&gt;Caf&#233; &amp;amp; co&lt;/p&gt;</Description><ItemSpecifics><NameValueList><Name>Brand</Name><Value>Acme</Value><Source>ItemSpecific</Source></NameValueList><NameValueList><Name>Color</Name><Value>Red</Value><Value>Blue</Value></NameValueList></ItemSpecifics>';
    const COMPAT_XML =
      '<ItemCompatibilityList><Compatibility><NameValueList><Name>Make</Name><Value>BMW</Value></NameValueList><NameValueList><Name>Trim</Name><Value>A</Value><Value>B</Value></NameValueList><CompatibilityNotes>Fits all</CompatibilityNotes></Compatibility></ItemCompatibilityList>';
    const withExtra = (extra: string) => getItemResponse().replace('<Seller>', `${extra}<Seller>`);

    it('should answer the decoded description and the specifics, without compatibilities', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersItem(withExtra(CONTENT_XML + COMPAT_XML));

      // When
      const res = await page.getItem();

      // Then
      expect(res.status).toBe(200);
      expect(res.body.description).toBe('<p>Café &amp; co</p>');
      expect(res.body.specifics).toEqual([
        { name: 'Brand', values: ['Acme'] },
        { name: 'Color', values: ['Red', 'Blue'] },
      ]);
      expect(res.body).not.toHaveProperty('compatibilities');
      expect(JSON.stringify(res.body)).not.toContain('ItemSpecific');
    });

    it('should ask eBay for the specifics but not for the compatibilities by default', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersItem(getItemResponse());

      // When
      await page.getItem();

      // Then
      const [body] = page.tradingBodies('GetItem');
      expect(body).toMatch(/<IncludeItemSpecifics>\s*true\s*<\/IncludeItemSpecifics>/);
      expect(body).not.toContain('IncludeItemCompatibilityList');
    });

    it('should answer the compatibilities with include=compatibilities and ask eBay for them', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersItem(withExtra(COMPAT_XML));

      // When
      const res = await page.getItem(ITEM_ID, ACCOUNT_ID, '?include=compatibilities');

      // Then
      expect(res.status).toBe(200);
      expect(res.body.compatibilities).toEqual([
        { attributes: { Make: 'BMW', Trim: 'A, B' }, notes: 'Fits all' },
      ]);
      expect(page.tradingBodies('GetItem')[0]).toMatch(
        /<IncludeItemCompatibilityList>\s*true\s*<\/IncludeItemCompatibilityList>/,
      );
    });

    it('should answer an empty compatibilities list with include=compatibilities when eBay has none', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersItem(getItemResponse());

      // When
      const res = await page.getItem(ITEM_ID, ACCOUNT_ID, '?include=compatibilities');

      // Then
      expect(res.body.compatibilities).toEqual([]);
    });

    it('should read 3000 compatibilities with escaped names, without a cap', async () => {
      // Given
      const page = new ListingsPage();
      const entry =
        '<Compatibility><NameValueList><Name>Make &amp; Model &amp; Trim &amp; Year</Name><Value>R&amp;D</Value></NameValueList></Compatibility>';
      page.ebayAnswersItem(
        withExtra(`<ItemCompatibilityList>${entry.repeat(3000)}</ItemCompatibilityList>`),
      );

      // When
      const res = await page.getItem(ITEM_ID, ACCOUNT_ID, '?include=compatibilities');

      // Then
      expect(res.status).toBe(200);
      expect(res.body.compatibilities).toHaveLength(3000);
      expect(res.body.compatibilities[0].attributes).toEqual({
        'Make & Model & Trim & Year': 'R&D',
      });
    });

    it.each([
      '?include=',
      '?include=other',
      '?include=compatibilities,other',
      '?include=details,',
      '?include=details,details',
      '?include=compatibilities,details,compatibilities',
      '?extra=1',
    ])(
      'should answer 400 VALIDATION_ERROR, without calling eBay, for the query %s',
      async (query) => {
        // Given
        const page = new ListingsPage();
        page.ebayAnswersItem(getItemResponse());

        // When
        const res = await page.getItem(ITEM_ID, ACCOUNT_ID, query);

        // Then
        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe('VALIDATION_ERROR');
        expect(page.ebayRequest.post).not.toHaveBeenCalled();
      },
    );

    it('should answer 502 EBAY_API_ERROR when a specific has no name', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersItem(
        withExtra(
          '<ItemSpecifics><NameValueList><Value>Acme</Value></NameValueList></ItemSpecifics>',
        ),
      );

      // When
      const res = await page.getItem();

      // Then
      expect(res.status).toBe(502);
      expect(res.body.error.code).toBe('EBAY_API_ERROR');
    });

    it('should leave the write answers without the new fields and their GetItem without the options', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersRevision({
        reads: [getItemResponse().replace('<Seller>', `${CONTENT_XML}${COMPAT_XML}<Seller>`)],
      });

      // When
      const res = await page.patchItem({ price: '15.00' });

      // Then
      expect(res.status).toBe(200);
      for (const field of ['description', 'specifics', 'compatibilities', 'details']) {
        expect(res.body).not.toHaveProperty(field);
      }
      for (const body of page.tradingBodies('GetItem')) {
        expect(body).not.toContain('IncludeItemSpecifics');
        expect(body).not.toContain('IncludeItemCompatibilityList');
      }
    });

    it('should not add the new fields to the list items', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswers(1);

      // When
      const res = await page.get();

      // Then
      for (const field of ['description', 'specifics', 'compatibilities', 'details']) {
        expect(res.body.items[0]).not.toHaveProperty(field);
      }
    });
  });

  describe('include=details', () => {
    const PHOTOS = [1, 2, 3].map((n) => `https://i.ebayimg.com/images/g/demo${n}/s-l1600.jpg`);
    const STOCK = 'https://pics.ebaystatic.com/aw/pics/stockimage1.jpg';
    const pictureDetails = (urls: string[]) =>
      `<PictureDetails>${urls.map((url) => `<PictureURL>${url}</PictureURL>`).join('')}</PictureDetails>`;
    const CATEGORY =
      '<PrimaryCategory><CategoryID>33710</CategoryID><CategoryName>Auto:Pièces:Feux &amp;amp; phares</CategoryName></PrimaryCategory>';
    const CONDITION =
      '<ConditionID>3000</ConditionID><ConditionDisplayName>Occasion</ConditionDisplayName><ConditionDescription>Rayure &amp;amp; trace</ConditionDescription>';
    const VAT = '<VATDetails><VATPercent>20.0</VATPercent></VATDetails>';
    const PROFILES =
      '<SellerProfiles><SellerShippingProfile><ShippingProfileID>2001</ShippingProfileID><ShippingProfileName>Colissimo suivi</ShippingProfileName></SellerShippingProfile><SellerReturnProfile><ReturnProfileID>3001</ReturnProfileID><ReturnProfileName>Retours 30 jours</ReturnProfileName></SellerReturnProfile><SellerPaymentProfile><PaymentProfileID>1001</PaymentProfileID><PaymentProfileName>Paiement immédiat</PaymentProfileName></SellerPaymentProfile></SellerProfiles>';
    const LOCATION =
      '<Location>Villeneuve &amp;amp; Fils</Location><PostalCode>00000</PostalCode><Country>FR</Country>';
    const REGULATORY =
      '<Regulatory><Manufacturer><CompanyName>Acme &amp;amp; Co</CompanyName><Street1>1 rue des Essais</Street1><Street2>Bâtiment B</Street2><CityName>Testville</CityName><PostalCode>11111</PostalCode><Country>DE</Country><Phone>0000000000</Phone></Manufacturer></Regulatory>';
    const DISPATCH = '<DispatchTimeMax>3</DispatchTimeMax>';
    const FORMAT =
      '<ListingType>FixedPriceItem</ListingType><ListingDuration>GTC</ListingDuration>';
    const REQUIRED = `${CATEGORY}<Country>FR</Country>${FORMAT}`;
    const FULL = `${CATEGORY}${CONDITION}${VAT}${PROFILES}${LOCATION}${REGULATORY}${DISPATCH}${FORMAT}`;

    /** GetItem answer of a listing described by `fields`, with the photos `photos`. */
    const detailedItem = (fields = FULL, photos = PHOTOS) =>
      getItemResponse()
        .replace(/<PictureDetails>.*<\/PictureDetails>/, pictureDetails(photos))
        .replace('<Seller>', `${fields}<Seller>`);

    const getDetails = (page: ListingsPage, query = '?include=details') =>
      page.getItem(ITEM_ID, ACCOUNT_ID, query);

    it('should answer every field of the details block', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersItem(detailedItem());

      // When
      const res = await getDetails(page);

      // Then
      expect(res.status).toBe(200);
      expect(res.body.details).toEqual({
        photos: PHOTOS,
        category: { id: '33710', name: 'Auto:Pièces:Feux &amp; phares' },
        condition: { id: '3000', name: 'Occasion', description: 'Rayure &amp; trace' },
        vatPercent: '20.0',
        policies: {
          payment: { id: '1001', name: 'Paiement immédiat' },
          shipping: { id: '2001', name: 'Colissimo suivi' },
          returns: { id: '3001', name: 'Retours 30 jours' },
        },
        location: { city: 'Villeneuve &amp; Fils', postalCode: '00000', country: 'FR' },
        manufacturer: {
          companyName: 'Acme &amp; Co',
          street1: '1 rue des Essais',
          street2: 'Bâtiment B',
          city: 'Testville',
          postalCode: '11111',
          country: 'DE',
          phone: '0000000000',
        },
        dispatchDays: 3,
        format: 'FixedPriceItem',
        duration: 'GTC',
      });
      expect(res.body.title).toBe('Vintage lamp');
      expect(res.body).not.toHaveProperty('compatibilities');
    });

    it('should answer as before when eBay sends the fields read internally only', async () => {
      // Given
      const page = new ListingsPage();
      const internal =
        '<Email>contact@example.com</Email><ContactURL>https://example.com</ContactURL><StateOrProvince>Région</StateOrProvince>';
      const fields = FULL.replace(
        '</Manufacturer>',
        `${internal}</Manufacturer><ResponsiblePersons><ResponsiblePerson><CompanyName>Responsable</CompanyName></ResponsiblePerson></ResponsiblePersons>`,
      );
      const compatibility =
        '<ItemCompatibilityList><Compatibility><NameValueList><Name>Year</Name><Value>2010</Value><Value>2011</Value></NameValueList></Compatibility></ItemCompatibilityList>';
      const ean = '<ProductListingDetails><EAN>0000000000000</EAN></ProductListingDetails>';
      page.ebayAnswersItem(detailedItem(`${fields}${compatibility}${ean}`));

      // When
      const res = await getDetails(page, '?include=compatibilities,details');

      // Then
      expect(res.status).toBe(200);
      expect(res.body.compatibilities).toEqual([
        { attributes: { Year: '2010, 2011' }, notes: null },
      ]);
      expect(Object.keys(res.body.details.manufacturer)).toEqual([
        'companyName',
        'street1',
        'street2',
        'city',
        'postalCode',
        'country',
        'phone',
      ]);
      expect(JSON.stringify(res.body)).not.toMatch(
        /contact@example|example\.com|Région|Responsable|0000000000000/,
      );
    });

    it('should answer null or [] for every optional field eBay does not send', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersItem(detailedItem(REQUIRED, []));

      // When
      const res = await getDetails(page);

      // Then
      expect(res.status).toBe(200);
      expect(res.body.details).toEqual({
        photos: [],
        category: { id: '33710', name: 'Auto:Pièces:Feux &amp; phares' },
        condition: null,
        vatPercent: null,
        policies: { payment: null, shipping: null, returns: null },
        location: { city: null, postalCode: null, country: 'FR' },
        manufacturer: null,
        dispatchDays: null,
        format: 'FixedPriceItem',
        duration: 'GTC',
      });
    });

    it('should answer null for the condition description and the manufacturer fields eBay omits', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersItem(
        detailedItem(
          `${REQUIRED}<ConditionID>1000</ConditionID><ConditionDisplayName>Neuf</ConditionDisplayName><Regulatory><Manufacturer><CompanyName>Acme</CompanyName></Manufacturer></Regulatory>`,
        ),
      );

      // When
      const res = await getDetails(page);

      // Then
      expect(res.status).toBe(200);
      expect(res.body.details.condition).toEqual({ id: '1000', name: 'Neuf', description: null });
      expect(res.body.details.manufacturer).toEqual({
        companyName: 'Acme',
        street1: null,
        street2: null,
        city: null,
        postalCode: null,
        country: null,
        phone: null,
      });
    });

    it.each([
      ['a single photo', [PHOTOS[0]], [PHOTOS[0]]],
      [
        'eBay stock images among photos',
        [STOCK, PHOTOS[1], STOCK, PHOTOS[0]],
        [PHOTOS[1], PHOTOS[0]],
      ],
      ['only an eBay stock image', [STOCK], []],
    ])('should answer the photos in eBay order for %s', async (_label, sent, expected) => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersItem(detailedItem(FULL, sent));

      // When
      const res = await getDetails(page);

      // Then
      expect(res.status).toBe(200);
      expect(res.body.details.photos).toEqual(expected);
    });

    it.each(['?include=compatibilities,details', '?include=details,compatibilities'])(
      'should answer both the details and the compatibilities for %s',
      async (query) => {
        // Given
        const page = new ListingsPage();
        page.ebayAnswersItem(detailedItem());

        // When
        const res = await getDetails(page, query);

        // Then
        expect(res.status).toBe(200);
        expect(res.body.details.format).toBe('FixedPriceItem');
        expect(res.body.compatibilities).toEqual([]);
        expect(page.tradingBodies('GetItem')).toHaveLength(1);
        expect(page.tradingBodies('GetItem')[0]).toContain('IncludeItemCompatibilityList');
      },
    );

    it('should read the details with the same single GetItem as without include', async () => {
      // Given
      const plain = new ListingsPage();
      plain.ebayAnswersItem(detailedItem());
      const detailed = new ListingsPage();
      detailed.ebayAnswersItem(detailedItem());

      // When
      await plain.getItem();
      await getDetails(detailed);

      // Then
      expect(detailed.tradingBodies('GetItem')).toEqual(plain.tradingBodies('GetItem'));
      expect(detailed.ebayRequest.post).toHaveBeenCalledTimes(1);
    });

    it('should not add the details block with include=compatibilities', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersItem(detailedItem());

      // When
      const res = await getDetails(page, '?include=compatibilities');

      // Then
      expect(res.status).toBe(200);
      expect(res.body).not.toHaveProperty('details');
    });

    it('should answer companyName null for a manufacturer without it', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersItem(
        detailedItem(FULL.replace('<CompanyName>Acme &amp;amp; Co</CompanyName>', '')),
      );

      // When
      const res = await getDetails(page);

      // Then
      expect(res.status).toBe(200);
      expect(res.body.details.manufacturer).toMatchObject({
        companyName: null,
        street1: '1 rue des Essais',
      });
    });

    it.each([
      ['a sale profile with an id and no name', /<PaymentProfileName>.*<\/PaymentProfileName>/],
      ['a sale profile with a name and no id', /<PaymentProfileID>1001<\/PaymentProfileID>/],
      ['a condition with an id and no name', /<ConditionDisplayName>.*<\/ConditionDisplayName>/],
      ['a condition with a name and no id', /<ConditionID>3000<\/ConditionID>/],
    ])('should answer 502 EBAY_API_ERROR for %s', async (_label, missing) => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersItem(detailedItem(FULL.replace(missing, '')));

      // When
      const res = await getDetails(page);

      // Then
      expect(res.status).toBe(502);
      expect(res.body.error.code).toBe('EBAY_API_ERROR');
    });

    it('should name the listing, and no eBay value, in the message of an incomplete answer', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersItem(
        detailedItem(FULL.replace('<PaymentProfileID>1001</PaymentProfileID>', '')),
      );

      // When
      const res = await getDetails(page);

      // Then
      expect(res.body.error.message).toContain(ITEM_ID);
      expect(res.body.error.message).not.toContain('Paiement immédiat');
    });

    it.each([
      ['no category', FULL.replace(CATEGORY, '')],
      ['a category without id', FULL.replace('<CategoryID>33710</CategoryID>', '')],
      ['a category without name', FULL.replace(/<CategoryName>.*<\/CategoryName>/, '')],
      ['no country', FULL.replace('<Country>FR</Country>', '')],
      ['no listing type', FULL.replace('<ListingType>FixedPriceItem</ListingType>', '')],
      ['no listing duration', FULL.replace('<ListingDuration>GTC</ListingDuration>', '')],
      ['a VAT percent that is not a number', FULL.replace('>20.0<', '>abc<')],
      ['a dispatch time that is not a number', FULL.replace('>3</Dispatch', '>soon</Dispatch')],
    ])('should answer 502 EBAY_API_ERROR for %s', async (_label, fields) => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersItem(detailedItem(fields));

      // When
      const res = await getDetails(page);

      // Then
      expect(res.status).toBe(502);
      expect(res.body.error.code).toBe('EBAY_API_ERROR');
    });
  });

  describe('not found', () => {
    it('should answer 404 NOT_FOUND, with nothing from the listing, when it belongs to another seller', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersItem(getItemResponse({ seller: 'other_seller' }));

      // When
      const res = await page.getItem();

      // Then
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('NOT_FOUND');
      expect(res.text).not.toContain('Vintage lamp');
      expect(res.text).not.toContain('other_seller');
      expect(page.ebayRequest.post).toHaveBeenCalledTimes(1);
    });

    it('should answer 404 NOT_FOUND when eBay does not know the item (Ack Failure, code 17)', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersItem(tradingFailure('17'));

      // When
      const res = await page.getItem();

      // Then
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('NOT_FOUND');
      expect(res.text).not.toContain('secret-ebay');
      expect(page.ebayRequest.post).toHaveBeenCalledTimes(1);
    });

    it('should answer 404 NOT_FOUND when a Warning comes before the code 17 Error', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersItem(
        tradingFailureWith('GetItemResponse', [
          ['10001', 'Warning'],
          ['17', 'Error'],
        ]),
      );

      // When
      const res = await page.getItem();

      // Then
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('NOT_FOUND');
      expect(res.text).not.toContain('secret-ebay');
    });

    it('should answer 404 NOT_FOUND for a non-numeric item id, without calling eBay', async () => {
      // Given
      const page = new ListingsPage();

      // When
      const res = await page.getItem('abc');

      // Then
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('NOT_FOUND');
      expect(page.ebayRequest.post).not.toHaveBeenCalled();
    });

    it('should answer 404 NOT_FOUND for an unknown account, without calling eBay', async () => {
      // Given
      const page = new ListingsPage(null);

      // When
      const res = await page.getItem();

      // Then
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('NOT_FOUND');
      expect(page.ebayRequest.post).not.toHaveBeenCalled();
    });
  });

  describe('account', () => {
    it.each(['PENDING', 'NEEDS_REAUTH'] as const)(
      'should answer 409 EBAY_AUTH_REQUIRED for a %s account, without calling eBay',
      async (status) => {
        // Given
        const page = new ListingsPage(connectedAccount(status));

        // When
        const res = await page.getItem();

        // Then
        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe('EBAY_AUTH_REQUIRED');
        expect(page.ebayRequest.post).not.toHaveBeenCalled();
      },
    );
  });
});

describe('PATCH /accounts/:id/listings/:itemId', () => {
  describe('price change on an active listing of the seller', () => {
    it('should answer 200 with the listing read again after the write, in the Listing format', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersRevision({ reads: [getItemResponse(), getItemAtPrice('15.00')] });

      // When
      const res = await page.patchItem({ price: '15.00' });

      // Then
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        id: ITEM_ID,
        title: 'Vintage lamp',
        price: { amount: '15.00', currency: 'EUR' },
        quantityAvailable: 2,
        quantitySold: 1,
        url: `https://www.sandbox.ebay.fr/itm/${ITEM_ID}`,
        imageUrl: 'https://i.ebayimg.com/lamp.jpg',
        status: 'ACTIVE',
        hasVariations: false,
        sku: null,
        variations: [],
      });
      expect(res.body).not.toHaveProperty('quantity');
    });

    it('should call ReviseInventoryStatus once with the item id and the price, without currency', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersRevision({ reads: [getItemResponse(), getItemAtPrice('15.00')] });

      // When
      await page.patchItem({ price: '15.00' });

      // Then
      const bodies = page.tradingBodies('ReviseInventoryStatus');
      expect(bodies).toHaveLength(1);
      expect(bodies[0]).toMatch(new RegExp(`<ItemID>\\s*${ITEM_ID}\\s*</ItemID>`));
      expect(bodies[0]).toMatch(/<StartPrice>\s*15\.00\s*<\/StartPrice>/);
      expect(bodies[0]).not.toMatch(/currencyID/i);
      expect(bodies[0]).not.toMatch(/<Quantity>/);
    });
  });

  describe('quantity change on an active listing of the seller', () => {
    it('should send the quantity available as is, without price, and answer with the listing read again', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersRevision({ reads: [getItemResponse(), getItemWithQuantities(8, 3)] });

      // When
      const res = await page.patchItem({ quantityAvailable: 5 });

      // Then
      const bodies = page.tradingBodies('ReviseInventoryStatus');
      expect(bodies).toHaveLength(1);
      expect(bodies[0]).toMatch(new RegExp(`<ItemID>\\s*${ITEM_ID}\\s*</ItemID>`));
      expect(bodies[0]).toMatch(/<Quantity>\s*5\s*<\/Quantity>/);
      expect(bodies[0]).not.toMatch(/StartPrice/);
      expect(res.status).toBe(200);
      expect(res.body.quantityAvailable).toBe(5);
      expect(res.body.quantitySold).toBe(3);
      expect(res.body).not.toHaveProperty('quantity');
    });

    it('should send the price and the quantity in one ReviseInventoryStatus call when both are given', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersRevision({
        reads: [getItemResponse(), getItemAtPrice('9.90')],
      });

      // When
      const res = await page.patchItem({ price: '9.90', quantityAvailable: 2 });

      // Then
      const bodies = page.tradingBodies('ReviseInventoryStatus');
      expect(res.status).toBe(200);
      expect(bodies).toHaveLength(1);
      expect(bodies[0]).toMatch(/<StartPrice>\s*9\.90\s*<\/StartPrice>/);
      expect(bodies[0]).toMatch(/<Quantity>\s*2\s*<\/Quantity>/);
    });

    it('should answer 200 with the listing still ACTIVE when the quantity is set to 0 and eBay keeps it active', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersRevision({ reads: [getItemResponse(), getItemWithQuantities(1, 1)] });

      // When
      const res = await page.patchItem({ quantityAvailable: 0 });

      // Then
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('ACTIVE');
      expect(res.body.quantityAvailable).toBe(0);
      expect(page.tradingBodies('ReviseInventoryStatus')[0]).toMatch(
        /<Quantity>\s*0\s*<\/Quantity>/,
      );
    });

    it('should answer 200 with the listing ENDED when the quantity is set to 0 and eBay ends it', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersRevision({
        reads: [getItemResponse(), getItemWithQuantities(1, 1, { status: 'Ended' })],
      });

      // When
      const res = await page.patchItem({ quantityAvailable: 0 });

      // Then
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('ENDED');
      expect(res.body.quantityAvailable).toBe(0);
    });
  });

  describe('variations in the answer', () => {
    it('should carry the variations of the listing read again after a PATCH of a listing without variations', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersRevision({ reads: [getItemResponse(), getItemAtPrice('15.00')] });

      // When
      const res = await page.patchItem({ price: '15.00' });

      // Then
      expect(res.body.variations).toEqual([]);
    });
  });

  describe('invalid body', () => {
    it.each([
      ['0', { price: '0' }],
      ['0.00', { price: '0.00' }],
      ['-1', { price: '-1' }],
      ['12.505', { price: '12.505' }],
      ['abc', { price: 'abc' }],
      ['a JSON number', { price: 12.5 }],
      ['an unknown field', { price: '12.50', currency: 'USD' }],
      ['an empty body', {}],
      ['a negative quantityAvailable', { quantityAvailable: -1 }],
      ['a decimal quantityAvailable', { quantityAvailable: 1.5 }],
      ['a string quantityAvailable', { quantityAvailable: '5' }],
      ['a quantityAvailable above 100000', { quantityAvailable: 100001 }],
      ['the old field name quantity', { quantity: 5 }],
    ])('should answer 400 VALIDATION_ERROR for %s, without calling eBay', async (_label, body) => {
      // Given
      const page = new ListingsPage();

      // When
      const res = await page.patchItem(body);

      // Then
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
      expect(page.ebayRequest.post).not.toHaveBeenCalled();
    });
  });

  describe('listing not revisable', () => {
    it('should answer 404 NOT_FOUND, without writing, when the listing belongs to another seller', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersRevision({ reads: [getItemResponse({ seller: 'other_seller' })] });

      // When
      const res = await page.patchItem();

      // Then
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('NOT_FOUND');
      expect(res.text).not.toContain('other_seller');
      expect(page.tradingBodies('GetItem')).toHaveLength(1);
      expect(page.tradingBodies('ReviseInventoryStatus')).toHaveLength(0);
    });

    it('should answer 404 NOT_FOUND, without writing, when eBay does not know the item', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersRevision({ reads: [tradingFailure('17')] });

      // When
      const res = await page.patchItem();

      // Then
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('NOT_FOUND');
      expect(page.tradingBodies('GetItem')).toHaveLength(1);
      expect(page.tradingBodies('ReviseInventoryStatus')).toHaveLength(0);
    });

    it('should answer 404 NOT_FOUND for a non-numeric item id, without calling eBay', async () => {
      // Given
      const page = new ListingsPage();

      // When
      const res = await page.patchItem({ price: '15.00' }, 'abc');

      // Then
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('NOT_FOUND');
      expect(page.ebayRequest.post).not.toHaveBeenCalled();
    });

    it('should answer 409 LISTING_ENDED, without writing, when the listing is ended', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersRevision({ reads: [getItemResponse({ status: 'Ended' })] });

      // When
      const res = await page.patchItem();

      // Then
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('LISTING_ENDED');
      expect(page.tradingBodies('ReviseInventoryStatus')).toHaveLength(0);
    });
    it('should answer 409 LISTING_HAS_VARIATIONS, without writing, when the listing has variations', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersRevision({ reads: [getVariationItemResponse()] });

      // When
      const res = await page.patchItem();

      // Then
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('LISTING_HAS_VARIATIONS');
      expect(page.tradingBodies('ReviseInventoryStatus')).toHaveLength(0);
    });

    it('should answer 409 LISTING_ENDED when an ended listing has variations', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersRevision({ reads: [getVariationItemResponse({ status: 'Ended' })] });

      // When
      const res = await page.patchItem();

      // Then
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('LISTING_ENDED');
      expect(page.tradingBodies('ReviseInventoryStatus')).toHaveLength(0);
    });
  });

  describe('write replay rule', () => {
    it.each(TOKEN_REFUSED_CODES)(
      'should refresh once and answer 502 EBAY_AUTH_EXPIRED after a single write when eBay refuses the token (code %s)',
      async (code) => {
        // Given
        const page = new ListingsPage();
        page.ebayAnswersRevision({
          reads: [getItemResponse()],
          revise: tradingFailure(code, 'ReviseInventoryStatusResponse'),
        });
        page.refreshSucceeds();

        // When
        const res = await page.patchItem();

        // Then
        expect(res.status).toBe(502);
        expect(res.body.error.code).toBe('EBAY_AUTH_EXPIRED');
        expect(page.tradingBodies('ReviseInventoryStatus')).toHaveLength(1);
        expect(page.ebayRequest.postForm).toHaveBeenCalledTimes(1);
        expect(page.tokenStore.replace).toHaveBeenCalledWith(
          ACCOUNT_ID,
          'access-token',
          expect.objectContaining({ accessToken: 'new-access' }),
        );
      },
    );
  });

  describe('scopes', () => {
    it('should answer 409 EBAY_AUTH_REQUIRED, without any ReviseInventoryStatus call, when the account only has the read scope', async () => {
      // Given
      const page = new ListingsPage({ ...connectedAccount(), scopes: ['scope/a', READ_SCOPE] });
      page.ebayAnswersRevision({ reads: [getItemResponse(), getItemAtPrice('15.00')] });

      // When
      const res = await page.patchItem();

      // Then
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('EBAY_AUTH_REQUIRED');
      expect(page.tradingBodies('ReviseInventoryStatus')).toHaveLength(0);
    });

    it('should answer 409 EBAY_AUTH_REQUIRED, without calling eBay, when the account lacks the read scope', async () => {
      // Given
      const page = new ListingsPage({ ...connectedAccount(), scopes: ['scope/a', WRITE_SCOPE] });

      // When
      const res = await page.patchItem();

      // Then
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('EBAY_AUTH_REQUIRED');
      expect(page.ebayRequest.post).not.toHaveBeenCalled();
    });
  });

  describe('price upper bound', () => {
    it.each(['1000000', '1000000.00'])('should accept the price %s', async (price) => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersRevision({ reads: [getItemResponse(), getItemAtPrice(price)] });

      // When
      const res = await page.patchItem({ price });

      // Then
      expect(res.status).toBe(200);
      expect(page.tradingBodies('ReviseInventoryStatus')).toHaveLength(1);
    });

    it.each(['1000000.01', '99999999'])(
      'should answer 400 VALIDATION_ERROR for the price %s, without calling eBay',
      async (price) => {
        // Given
        const page = new ListingsPage();

        // When
        const res = await page.patchItem({ price });

        // Then
        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe('VALIDATION_ERROR');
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
      const res = await page.patchItem({ price: '15.00' }, ITEM_ID, id);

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
        const res = await page.patchItem();

        // Then
        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe('EBAY_AUTH_REQUIRED');
        expect(page.ebayRequest.post).not.toHaveBeenCalled();
      },
    );
  });

  describe('business refusal', () => {
    it('should answer 422 EBAY_REQUEST_REJECTED without eBay text, after a single write, when ReviseInventoryStatus fails with code 515', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersRevision({
        reads: [getItemResponse()],
        revise: tradingFailure('515', 'ReviseInventoryStatusResponse'),
      });

      // When
      const res = await page.patchItem();

      // Then
      expect(res.status).toBe(422);
      expect(res.body).toEqual({
        error: {
          code: 'EBAY_REQUEST_REJECTED',
          message: 'eBay rejected the request',
          details: { ebayErrorCode: 515 },
        },
      });
      expect(JSON.stringify(res.body)).not.toContain('secret-ebay-message');
      expect(page.tradingBodies('ReviseInventoryStatus')).toHaveLength(1);
    });
  });

  describe('variation listing revised without SKU', () => {
    it('should answer 422 EBAY_REQUEST_REJECTED without eBay text, after a single write, when ReviseInventoryStatus fails with code 21916736', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersRevision({
        reads: [getItemResponse()],
        revise: tradingFailure('21916736', 'ReviseInventoryStatusResponse'),
      });

      // When
      const res = await page.patchItem();

      // Then
      expect(res.status).toBe(422);
      expect(res.body).toEqual({
        error: {
          code: 'EBAY_REQUEST_REJECTED',
          message: 'eBay rejected the request',
          details: { ebayErrorCode: 21916736 },
        },
      });
      expect(JSON.stringify(res.body)).not.toContain('secret-ebay-message');
      expect(page.tradingBodies('ReviseInventoryStatus')).toHaveLength(1);
    });
  });

  describe('quota', () => {
    it('should answer 429 EBAY_RATE_LIMIT when the Trading quota is exhausted on the write', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersRevision({
        reads: [getItemResponse()],
        revise: tradingFailure('518', 'ReviseInventoryStatusResponse'),
      });

      // When
      const res = await page.patchItem();

      // Then
      expect(res.status).toBe(429);
      expect(res.body.error.code).toBe('EBAY_RATE_LIMIT');
    });
  });
});

describe('POST /accounts/:id/listings/:itemId/end', () => {
  describe('active listing of the seller', () => {
    it('should answer 200 with the listing read again, ENDED, in the Listing format', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersEnding({ reads: [getItemResponse(), getItemResponse({ status: 'Ended' })] });

      // When
      const res = await page.endItem({});

      // Then
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        id: ITEM_ID,
        title: 'Vintage lamp',
        price: { amount: '12.50', currency: 'EUR' },
        quantityAvailable: 2,
        quantitySold: 1,
        url: `https://www.sandbox.ebay.fr/itm/${ITEM_ID}`,
        imageUrl: 'https://i.ebayimg.com/lamp.jpg',
        status: 'ENDED',
        hasVariations: false,
        sku: null,
        variations: [],
      });
    });

    it('should call EndFixedPriceItem once with the item id and the reason NotAvailable by default', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersEnding({ reads: [getItemResponse(), getItemResponse({ status: 'Ended' })] });

      // When
      await page.endItem({});

      // Then
      const bodies = page.tradingBodies('EndFixedPriceItem');
      expect(bodies).toHaveLength(1);
      expect(bodies[0]).toMatch(new RegExp(`<ItemID>\\s*${ITEM_ID}\\s*</ItemID>`));
      expect(bodies[0]).toMatch(/<EndingReason>\s*NotAvailable\s*<\/EndingReason>/);
    });

    it('should treat a request without any body like an empty object', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersEnding({ reads: [getItemResponse(), getItemResponse({ status: 'Ended' })] });

      // When
      const res = await page.endItem();

      // Then
      expect(res.status).toBe(200);
      expect(page.tradingBodies('EndFixedPriceItem')[0]).toMatch(
        /<EndingReason>\s*NotAvailable\s*<\/EndingReason>/,
      );
    });

    it.each([
      ['NOT_AVAILABLE', 'NotAvailable'],
      ['INCORRECT', 'Incorrect'],
      ['LOST_OR_BROKEN', 'LostOrBroken'],
      ['OTHER_LISTING_ERROR', 'OtherListingError'],
    ])('should translate the reason %s to the EndingReason %s', async (reason, endingReason) => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersEnding({ reads: [getItemResponse(), getItemResponse({ status: 'Ended' })] });

      // When
      const res = await page.endItem({ reason });

      // Then
      expect(res.status).toBe(200);
      const bodies = page.tradingBodies('EndFixedPriceItem');
      expect(bodies).toHaveLength(1);
      expect(bodies[0]).toMatch(new RegExp(`<EndingReason>\\s*${endingReason}\\s*</EndingReason>`));
    });
  });

  describe('listing with variations', () => {
    it('should answer 200 with the ENDED listing after a single EndFixedPriceItem, when the listing is active', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersEnding({
        reads: [getVariationItemResponse(), getVariationItemResponse({ status: 'Ended' })],
      });

      // When
      const res = await page.endItem({});

      // Then
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        id: ITEM_ID,
        price: { amount: '9.90', currency: 'EUR' },
        quantityAvailable: 9,
        quantitySold: 3,
        status: 'ENDED',
        hasVariations: true,
      });
      expect(res.body.variations.map((v: { sku: string }) => v.sku)).toEqual([
        'TS-0',
        'TS-1',
        'TS-2',
      ]);
      expect(page.tradingBodies('EndFixedPriceItem')).toHaveLength(1);
    });

    it('should answer 200 as is, without ending, when the listing is already ended', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersEnding({ reads: [getVariationItemResponse({ status: 'Ended' })] });

      // When
      const res = await page.endItem({});

      // Then
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ status: 'ENDED', hasVariations: true });
      expect(page.tradingBodies('EndFixedPriceItem')).toHaveLength(0);
    });
  });

  describe('invalid body', () => {
    it.each([
      ['an unknown reason', { reason: 'BORED' }],
      ['an unknown field', { reason: 'INCORRECT', note: 'x' }],
      ['a lower-case reason', { reason: 'incorrect' }],
      ['a non-object body', [1]],
    ])('should answer 400 VALIDATION_ERROR for %s, without calling eBay', async (_label, body) => {
      // Given
      const page = new ListingsPage();

      // When
      const res = await page.endItem(body);

      // Then
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
      expect(page.ebayRequest.post).not.toHaveBeenCalled();
    });
  });

  describe('already ended listing', () => {
    it('should answer 200 with the ENDED listing, without any EndFixedPriceItem call', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersEnding({ reads: [getItemResponse({ status: 'Ended' })] });

      // When
      const res = await page.endItem({});

      // Then
      expect(res.status).toBe(200);
      expect(res.body.id).toBe(ITEM_ID);
      expect(res.body.status).toBe('ENDED');
      expect(page.tradingBodies('EndFixedPriceItem')).toHaveLength(0);
    });
  });

  describe('listing not found', () => {
    it('should answer 404 NOT_FOUND, without writing, when the listing belongs to another seller', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersEnding({ reads: [getItemResponse({ seller: 'other_seller' })] });

      // When
      const res = await page.endItem({});

      // Then
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('NOT_FOUND');
      expect(res.text).not.toContain('other_seller');
      expect(page.tradingBodies('EndFixedPriceItem')).toHaveLength(0);
    });

    it('should answer 404 NOT_FOUND, without writing, when eBay does not know the item', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersEnding({ reads: [tradingFailure('17')] });

      // When
      const res = await page.endItem({});

      // Then
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('NOT_FOUND');
      expect(page.tradingBodies('EndFixedPriceItem')).toHaveLength(0);
    });

    it.each([
      ['a non-numeric item id', 'abc', ACCOUNT_ID],
      ['a non-UUID account id', ITEM_ID, 'not-a-uuid'],
    ])('should answer 404 NOT_FOUND for %s, without calling eBay', async (_label, itemId, id) => {
      // Given
      const page = new ListingsPage();

      // When
      const res = await page.endItem({}, itemId, id);

      // Then
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('NOT_FOUND');
      expect(page.ebayRequest.post).not.toHaveBeenCalled();
    });
  });

  describe('listing closed between the read and the write', () => {
    it('should answer 200 with the listing read again, ENDED, when EndFixedPriceItem fails with code 1047', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersEnding({
        reads: [getItemResponse(), getItemResponse({ status: 'Ended' })],
        end: tradingFailure('1047', 'EndFixedPriceItemResponse'),
      });

      // When
      const res = await page.endItem({});

      // Then
      expect(res.status).toBe(200);
      expect(res.body.id).toBe(ITEM_ID);
      expect(res.body.status).toBe('ENDED');
      expect(page.tradingBodies('EndFixedPriceItem')).toHaveLength(1);
    });

    it('should answer 200 with the listing read again when a Warning comes before the code 1047 Error', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersEnding({
        reads: [getItemResponse(), getItemResponse({ status: 'Ended' })],
        end: tradingFailureWith('EndFixedPriceItemResponse', [
          ['10001', 'Warning'],
          ['1047', 'Error'],
        ]),
      });

      // When
      const res = await page.endItem({});

      // Then
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('ENDED');
      expect(page.tradingBodies('EndFixedPriceItem')).toHaveLength(1);
    });

    it('should answer 422 EBAY_REQUEST_REJECTED, after a single write, when EndFixedPriceItem fails with another code', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersEnding({
        reads: [getItemResponse(), getItemResponse({ status: 'Ended' })],
        end: tradingFailure('1048', 'EndFixedPriceItemResponse'),
      });

      // When
      const res = await page.endItem({});

      // Then
      expect(res.status).toBe(422);
      expect(res.body.error).toEqual({
        code: 'EBAY_REQUEST_REJECTED',
        message: 'eBay rejected the request',
        details: { ebayErrorCode: 1048 },
      });
      expect(page.tradingBodies('EndFixedPriceItem')).toHaveLength(1);
    });
  });

  describe('write replay rule', () => {
    it.each(TOKEN_REFUSED_CODES)(
      'should refresh once and answer 502 EBAY_AUTH_EXPIRED after a single write when eBay refuses the token (code %s)',
      async (code) => {
        // Given
        const page = new ListingsPage();
        page.ebayAnswersEnding({
          reads: [getItemResponse()],
          end: tradingFailure(code, 'EndFixedPriceItemResponse'),
        });
        page.refreshSucceeds();

        // When
        const res = await page.endItem({});

        // Then
        expect(res.status).toBe(502);
        expect(res.body.error.code).toBe('EBAY_AUTH_EXPIRED');
        expect(page.tradingBodies('EndFixedPriceItem')).toHaveLength(1);
        expect(page.ebayRequest.postForm).toHaveBeenCalledTimes(1);
      },
    );
  });

  describe('scopes', () => {
    it('should answer 409 EBAY_AUTH_REQUIRED, without any EndFixedPriceItem call, when the account only has the read scope', async () => {
      // Given
      const page = new ListingsPage({ ...connectedAccount(), scopes: ['scope/a', READ_SCOPE] });
      page.ebayAnswersEnding({ reads: [getItemResponse(), getItemResponse({ status: 'Ended' })] });

      // When
      const res = await page.endItem({});

      // Then
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('EBAY_AUTH_REQUIRED');
      expect(page.tradingBodies('EndFixedPriceItem')).toHaveLength(0);
    });
  });
});

describe('PATCH /accounts/:id/listings/:itemId/variations/:sku', () => {
  describe('write on a variation of the seller', () => {
    it('should call ReviseInventoryStatus once with the item id, the SKU and only the price, then answer 200 with the detail read again', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersRevision({
        reads: [
          getVariationItemResponse(),
          getVariationItemResponse({
            variations: [
              { price: '12', quantity: 4, sold: 1 },
              { price: '15.00', quantity: 5, sold: 2 },
            ],
          }),
        ],
      });

      // When
      const res = await page.patchVariation({ price: '15.00' }, 'TS-1');

      // Then
      const bodies = page.tradingBodies('ReviseInventoryStatus');
      expect(bodies).toHaveLength(1);
      expect(bodies[0]).toMatch(new RegExp(`<ItemID>\\s*${ITEM_ID}\\s*</ItemID>`));
      expect(bodies[0]).toMatch(/<SKU>\s*TS-1\s*<\/SKU>/);
      expect(bodies[0]).toMatch(/<StartPrice>\s*15\.00\s*<\/StartPrice>/);
      expect(bodies[0]).not.toMatch(/<Quantity>/);
      expect(res.status).toBe(200);
      expect(res.body.variations[1].price).toEqual({ amount: '15.00', currency: 'EUR' });
    });

    it('should send only the quantity available when only it is given', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersRevision({ reads: [getVariationItemResponse()] });

      // When
      const res = await page.patchVariation({ quantityAvailable: 5 }, 'TS-0');

      // Then
      const bodies = page.tradingBodies('ReviseInventoryStatus');
      expect(res.status).toBe(200);
      expect(bodies).toHaveLength(1);
      expect(bodies[0]).toMatch(/<SKU>\s*TS-0\s*<\/SKU>/);
      expect(bodies[0]).toMatch(/<Quantity>\s*5\s*<\/Quantity>/);
      expect(bodies[0]).not.toMatch(/StartPrice/);
    });
  });

  describe('SKU with special characters', () => {
    it('should send the decoded SKU to eBay when it is URL-encoded in the path', async () => {
      // Given
      const sku = 'TS M/Bleu#1';
      const page = new ListingsPage();
      page.ebayAnswersRevision({
        reads: [
          getVariationItemResponse({ variations: [{ price: '12', quantity: 4, sold: 1, sku }] }),
        ],
      });

      // When
      const res = await page.patchVariation({ price: '15.00' }, encodeURIComponent(sku));

      // Then
      const bodies = page.tradingBodies('ReviseInventoryStatus');
      expect(res.status).toBe(200);
      expect(bodies).toHaveLength(1);
      expect(bodies[0]).toMatch(/<SKU>\s*TS M\/Bleu#1\s*<\/SKU>/);
    });
  });

  describe('invalid body', () => {
    it.each([
      ['an empty body', {}],
      ['a quantityAvailable above 100000', { quantityAvailable: 100001 }],
    ])('should answer 400 VALIDATION_ERROR for %s, without calling eBay', async (_label, body) => {
      // Given
      const page = new ListingsPage();

      // When
      const res = await page.patchVariation(body);

      // Then
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
      expect(page.ebayRequest.post).not.toHaveBeenCalled();
    });
  });

  describe('not revisable', () => {
    it('should answer 404 NOT_FOUND, without writing, when the listing belongs to another seller', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersRevision({ reads: [getVariationItemResponse({ seller: 'other_seller' })] });

      // When
      const res = await page.patchVariation();

      // Then
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('NOT_FOUND');
      expect(page.tradingBodies('ReviseInventoryStatus')).toHaveLength(0);
    });

    it('should answer 409 LISTING_ENDED, without writing, when the listing is ended', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersRevision({ reads: [getVariationItemResponse({ status: 'Ended' })] });

      // When
      const res = await page.patchVariation();

      // Then
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('LISTING_ENDED');
      expect(page.tradingBodies('ReviseInventoryStatus')).toHaveLength(0);
    });

    it('should answer 404 NOT_FOUND, without writing, when the SKU is not among the variations', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersRevision({ reads: [getVariationItemResponse()] });

      // When
      const res = await page.patchVariation({ price: '15.00' }, 'UNKNOWN');

      // Then
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('NOT_FOUND');
      expect(page.tradingBodies('ReviseInventoryStatus')).toHaveLength(0);
    });

    it('should answer 404 NOT_FOUND without calling eBay when the SKU is longer than 80 characters', async () => {
      // Given
      const page = new ListingsPage();

      // When
      const res = await page.patchVariation({ price: '15.00' }, 'S'.repeat(81));

      // Then
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('NOT_FOUND');
      expect(page.ebayRequest.post).not.toHaveBeenCalled();
    });
  });

  describe('write replay rule', () => {
    it('should refresh once and answer 502 EBAY_AUTH_EXPIRED after a single write when eBay refuses the token', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersRevision({
        reads: [getVariationItemResponse()],
        revise: tradingFailure('931', 'ReviseInventoryStatusResponse'),
      });
      page.refreshSucceeds();

      // When
      const res = await page.patchVariation({ price: '15.00' }, 'TS-1');

      // Then
      expect(res.status).toBe(502);
      expect(res.body.error.code).toBe('EBAY_AUTH_EXPIRED');
      expect(page.tradingBodies('ReviseInventoryStatus')).toHaveLength(1);
    });
  });

  describe('scopes', () => {
    it('should answer 409 EBAY_AUTH_REQUIRED, without any write, when the account only has the read scope', async () => {
      // Given
      const page = new ListingsPage({ ...connectedAccount(), scopes: ['scope/a', READ_SCOPE] });
      page.ebayAnswersRevision({ reads: [getVariationItemResponse()] });

      // When
      const res = await page.patchVariation({ price: '15.00' }, 'TS-1');

      // Then
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('EBAY_AUTH_REQUIRED');
      expect(page.tradingBodies('ReviseInventoryStatus')).toHaveLength(0);
    });
  });
});

describe.each([
  {
    label: 'PATCH /accounts/:id/listings/:itemId',
    send: (page: ListingsPage, key: string | undefined, body: unknown = { price: '15.00' }) => {
      const call = page.patchItem(body);
      return key === undefined ? call : call.set('Idempotency-Key', key);
    },
    reads: () => [getItemResponse(), getItemAtPrice('15.00')],
    otherTarget: (page: ListingsPage, key: string) =>
      page.patchItem({ price: '15.00' }, '110553212399').set('Idempotency-Key', key),
  },
  {
    label: 'PATCH /accounts/:id/listings/:itemId/variations/:sku',
    send: (page: ListingsPage, key: string | undefined, body: unknown = { price: '15.00' }) => {
      const call = page.patchVariation(body, 'TS-1');
      return key === undefined ? call : call.set('Idempotency-Key', key);
    },
    reads: () => [
      getVariationItemResponse(),
      getVariationItemResponse({
        variations: [
          { price: '12', quantity: 4, sold: 1 },
          { price: '15.00', quantity: 5, sold: 2 },
        ],
      }),
    ],
    otherTarget: (page: ListingsPage, key: string) =>
      page.patchVariation({ price: '15.00' }, 'TS-0').set('Idempotency-Key', key),
  },
])('$label with an Idempotency-Key', ({ send, reads, otherTarget }) => {
  describe('retry after a success', () => {
    it('should write once and answer the same body again, read from eBay', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersRevision({ reads: reads() });
      const first = await send(page, 'key-1');

      // When
      const retry = await send(page, 'key-1');

      // Then
      expect(first.status).toBe(200);
      expect(retry.status).toBe(200);
      expect(retry.body).toEqual(first.body);
      expect(page.tradingBodies('ReviseInventoryStatus')).toHaveLength(1);
    });
  });

  describe('key reused', () => {
    it('should answer 422 IDEMPOTENCY_KEY_REUSED, without writing, for another body', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersRevision({ reads: reads() });
      await send(page, 'key-1');

      // When
      const res = await send(page, 'key-1', { price: '20.00' });

      // Then
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
      expect(page.tradingBodies('ReviseInventoryStatus')).toHaveLength(1);
    });

    it('should answer 422 IDEMPOTENCY_KEY_REUSED, without writing, for another target', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersRevision({ reads: reads() });
      await send(page, 'key-1');

      // When
      const res = await otherTarget(page, 'key-1');

      // Then
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
      expect(page.tradingBodies('ReviseInventoryStatus')).toHaveLength(1);
    });
  });

  describe('first call still in progress', () => {
    it('should answer 409 IDEMPOTENCY_IN_PROGRESS, without writing again', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersRevision({
        reads: reads(),
        revise: new AxiosError('network down', 'ECONNRESET'),
      });
      const failed = await send(page, 'key-1');

      // When
      const retry = await send(page, 'key-1');

      // Then
      expect(failed.status).toBe(502);
      expect(failed.body.error.code).toBe('EBAY_API_ERROR');
      expect(retry.status).toBe(409);
      expect(retry.body.error.code).toBe('IDEMPOTENCY_IN_PROGRESS');
      expect(page.tradingBodies('ReviseInventoryStatus')).toHaveLength(1);
    });
  });

  describe('first call refused', () => {
    it('should release the key so that a retry writes', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersRevision({ reads: [getItemResponse({ status: 'Completed' })] });
      const refused = await send(page, 'key-1');
      page.ebayAnswersRevision({ reads: reads() });

      // When
      const retry = await send(page, 'key-1');

      // Then
      expect(refused.status).toBe(409);
      expect(retry.status).toBe(200);
      expect(page.tradingBodies('ReviseInventoryStatus')).toHaveLength(1);
    });
  });

  describe('re-read refused after the write', () => {
    it('should answer 502 EBAY_API_ERROR then keep the key IN_PROGRESS, so that a retry never writes twice', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersRevision({ reads: [reads()[0], tradingFailure('17')] });
      const first = await send(page, 'key-1');

      // When
      const retry = await send(page, 'key-1');

      // Then
      expect(first.status).toBe(502);
      expect(first.body.error).toEqual({ code: 'EBAY_API_ERROR', message: expect.any(String) });
      expect(retry.status).toBe(409);
      expect(retry.body.error.code).toBe('IDEMPOTENCY_IN_PROGRESS');
      expect(page.tradingBodies('ReviseInventoryStatus')).toHaveLength(1);
    });

    it('should answer 502 EBAY_API_ERROR when the account needs a reconnection after the write, then keep the key IN_PROGRESS', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersRevision({ reads: reads() });
      page.accountStore.get.mockImplementation(async () =>
        connectedAccount(
          page.tradingBodies('ReviseInventoryStatus').length > 0 ? 'NEEDS_REAUTH' : 'CONNECTED',
        ),
      );
      const first = await send(page, 'key-1');

      // When
      const retry = await send(page, 'key-1');

      // Then
      expect(first.status).toBe(502);
      expect(first.body.error.code).toBe('EBAY_API_ERROR');
      expect(retry.status).toBe(409);
      expect(retry.body.error.code).toBe('IDEMPOTENCY_IN_PROGRESS');
      expect(page.tradingBodies('ReviseInventoryStatus')).toHaveLength(1);
    });
  });

  describe('re-read refused after the write, without a key', () => {
    it('should answer 502 EBAY_API_ERROR', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersRevision({ reads: [reads()[0], tradingFailure('17')] });

      // When
      const res = await send(page, undefined);

      // Then
      expect(res.status).toBe(502);
      expect(res.body.error).toEqual({ code: 'EBAY_API_ERROR', message: expect.any(String) });
      expect(page.tradingBodies('ReviseInventoryStatus')).toHaveLength(1);
    });
  });

  describe('validation', () => {
    it.each([
      ['an empty key', ''],
      ['a key of 256 characters', 'a'.repeat(256)],
      ['a key with a non-ASCII character', 'clé-1'],
    ])(
      'should answer 400 VALIDATION_ERROR for %s, without writing nor reserving',
      async (_label, key) => {
        // Given
        const page = new ListingsPage();
        page.ebayAnswersRevision({ reads: reads() });

        // When
        const res = await send(page, key);

        // Then
        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe('VALIDATION_ERROR');
        expect(page.tradingBodies('ReviseInventoryStatus')).toHaveLength(0);
        expect(page.idempotencyStore.reserve).not.toHaveBeenCalled();
      },
    );

    it('should answer the body error of today before looking at the key', async () => {
      // Given
      const page = new ListingsPage();

      // When
      const res = await send(page, 'key-1', { price: 'abc' });

      // Then
      expect(res.status).toBe(400);
      expect(page.idempotencyStore.reserve).not.toHaveBeenCalled();
    });
  });

  describe('without the header', () => {
    it('should write each time and leave the idempotency store alone', async () => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersRevision({ reads: reads() });

      // When
      const first = await send(page, undefined);
      const second = await send(page, undefined);

      // Then
      expect(first.status).toBe(200);
      expect(second.status).toBe(200);
      expect(page.tradingBodies('ReviseInventoryStatus')).toHaveLength(2);
      expect(page.idempotencyStore.reserve).not.toHaveBeenCalled();
    });
  });
});

describe('write routes with a trailing slash', () => {
  const LISTING_URL = `/accounts/${ACCOUNT_ID}/listings/${ITEM_ID}`;
  const WRITES = [
    ['PATCH', 'patch', `${LISTING_URL}/`, { price: '10.00' }],
    ['POST end', 'post', `${LISTING_URL}/end/`, {}],
    ['PATCH variation', 'patch', `${LISTING_URL}/variations/TS-1/`, { price: '10.00' }],
  ] as const;

  it('should refuse the update of a simple listing with 404 NOT_FOUND, without any eBay call', async () => {
    // Given
    const page = new ListingsPage();
    page.ebayAnswersRevision({ reads: [getItemResponse(), getItemAtPrice('10.00')] });

    // When
    const res = await page.call('patch', `${LISTING_URL}/`, { price: '10.00' });

    // Then
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
    expect(page.ebayRequest.post).not.toHaveBeenCalled();
    expect(page.ebayRequest.get).not.toHaveBeenCalled();
  });

  it.each(WRITES)(
    'should answer %s without the API key with 401 UNAUTHORIZED',
    async (_label, method, path, body) => {
      // Given
      const page = new ListingsPage();

      // When
      const res = await page.call(method, path, body, false);

      // Then
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('UNAUTHORIZED');
    },
  );
});

describe('reads with a trailing slash', () => {
  it('should answer the listings like without the slash', async () => {
    // Given
    const page = new ListingsPage();
    page.ebayAnswers(1);
    const plain = await page.call('get', `/accounts/${ACCOUNT_ID}/listings`);

    // When
    const slashed = await page.call('get', `/accounts/${ACCOUNT_ID}/listings/`);

    // Then
    expect(slashed.status).toBe(plain.status);
    expect(slashed.body).toEqual(plain.body);
  });

  it('should keep /health/ as it answers today: 401 without the key', async () => {
    // Given
    const page = new ListingsPage();

    // When
    const res = await page.call('get', '/health/', undefined, false);

    // Then
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('UNAUTHORIZED');
  });
});

describe('PATCH /accounts/:id/listings/:itemId/variations/:sku (reserved SKU values)', () => {
  it.each(['%2E', '%2E%2E'])(
    'should answer 404 NOT_FOUND for the SKU %s, without any eBay call',
    async (sku) => {
      // Given
      const page = new ListingsPage();
      page.ebayAnswersRevision({ reads: [getVariationItemResponse(), getVariationItemResponse()] });

      // When
      const res = await page.patchVariation({ price: '10.00' }, sku);

      // Then
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('NOT_FOUND');
      expect(page.ebayRequest.post).not.toHaveBeenCalled();
      expect(page.ebayRequest.get).not.toHaveBeenCalled();
    },
  );
});
