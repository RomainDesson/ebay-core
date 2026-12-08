import { inspect } from 'node:util';
import { AxiosError, AxiosHeaders, type InternalAxiosRequestConfig } from 'axios';
import express, { type Express, Router } from 'express';
import request, { type Response } from 'supertest';
import type { AppConfig, EbayConfig } from '../../config/env';
import {
  createEbayClientFactory,
  createEbayGateway,
  createEbayOAuthClient,
  type EbayHttpRequest,
  redactEbayError,
} from '../../ebay';
import { FULFILLMENT_SCOPE, INVENTORY_READ_SCOPE, INVENTORY_SCOPE } from '../../ebay/scopes';
import { AppError, createLogSerializer, toLogSafe } from '../../errors';
import { makeTestLogger } from '../../logging/testLogger';
import { AccountService } from '../../services/accountService';
import { ListingService } from '../../services/listingService';
import { createOAuthStateSigner } from '../../services/oauthState';
import { OrderService } from '../../services/orderService';
import type { Account, AccountStore } from '../../store/accountStore';
import type { TokenStore } from '../../store/tokenStore';
import { createApp } from '.';

const ACCESS_TOKEN = 'LEAKCHECK_ACCESS_TOKEN_7f3a91c2';
const REFRESH_TOKEN = 'LEAKCHECK_REFRESH_TOKEN_5b8d04e6';
const API_KEY = 'LEAKCHECK_GATEWAY_API_KEY_a1c9e377d2';
const CERT_ID = 'LEAKCHECK_CERT_ID_90d2b6f4';
const STATE_SECRET = 'LEAKCHECK_STATE_SECRET_c43e18aa_0123456789';
const SECRETS = [ACCESS_TOKEN, REFRESH_TOKEN, API_KEY, CERT_ID, STATE_SECRET];

const UUID = '11111111-2222-4333-8444-555555555555';
const ITEM_ID = '110553212345';
const VARIATION_SKU = 'SKU-1';
const ORDER_ID = '27-12345-67890';
const HTTP: AppConfig['http'] = {
  apiKey: API_KEY,
  rateLimit: { windowMs: 60_000, max: 10_000, publicMax: 10_000 },
  trustProxy: 0,
  corsOrigins: [],
};

const EBAY_CONFIG: EbayConfig = {
  appId: 'LeakApp-ABCDEFGHIJKLMNOP',
  certId: CERT_ID,
  devId: 'dev',
  ruName: 'Ru-Name',
  sandbox: true,
  marketplaceId: 'EBAY_FR',
};

const stateSigner = createOAuthStateSigner(STATE_SECRET);

// ---------------------------------------------------------------------------
// Route enumeration
// ---------------------------------------------------------------------------

type Layer = {
  route?: { path: unknown; methods: Record<string, boolean> };
  name: string;
  regexp: RegExp & { fast_slash?: boolean };
  keys?: { name: string | number }[];
  handle: { stack?: Layer[] };
};

/** `unsupported` is set when no URL can be built for the entry: the test must then fail. */
type RouteEntry = { method: string; path: string; unsupported?: string };

const PARAM = /:[A-Za-z_]\w*/g;
const PARAM_GROUP = /\(\?:\\\/\(\[\^\/\]\+\?\)\)/g;
const MOUNT_END = /\\\/\?\(\?=\\\/\|\$\)$/;
const PATTERN_CHARS = /[\\^$.*+?()[\]{}|]/;

// Express 4 keeps a mount path only as a regexp: "^\/accounts\/(?:([^\/]+?))\/x\/?(?=\/|$)".
const mountPath = (layer: Layer): string | null => {
  if (layer.regexp.fast_slash === true) return '';
  const { source } = layer.regexp;
  if (!source.startsWith('^') || !MOUNT_END.test(source)) return null;
  const keys = layer.keys ?? [];
  let index = 0;
  const path = source
    .slice(1)
    .replace(MOUNT_END, '')
    .replace(PARAM_GROUP, () => `/:${keys[index++]?.name}`)
    .replace(/\\\//g, '/');
  return PATTERN_CHARS.test(path) ? null : path;
};

const routeEntries = (route: NonNullable<Layer['route']>, prefix: string): RouteEntry[] => {
  const paths = Array.isArray(route.path) ? route.path : [route.path];
  return paths.flatMap((path): RouteEntry[] => {
    if (typeof path !== 'string' || PATTERN_CHARS.test(path.replace(PARAM, ''))) {
      return [{ method: 'ANY', path: String(path), unsupported: 'route path is a pattern' }];
    }
    return Object.keys(route.methods).map((method) => ({
      method: method === '_all' ? 'GET' : method.toUpperCase(),
      path: `${prefix}${path}`,
    }));
  });
};

/**
 * Lists every route of the app: method routes, middlewares mounted on a path (method `USE`)
 * and routers mounted on a path (with `:param`), walking nested routers. What cannot be
 * turned into a URL is listed with `unsupported` instead of being skipped.
 */
const enumerateRoutes = (app: Express): RouteEntry[] => {
  const walk = (stack: Layer[], prefix: string): RouteEntry[] =>
    stack.flatMap((layer): RouteEntry[] => {
      if (layer.route) return routeEntries(layer.route, prefix);
      const mount = mountPath(layer);
      if (mount === null) {
        return [
          {
            method: 'USE',
            path: `${prefix}${layer.regexp}`,
            unsupported: 'mount path is a regexp or a pattern',
          },
        ];
      }
      if (layer.name === 'mounted_app') {
        return [
          { method: 'USE', path: `${prefix}${mount}/`, unsupported: 'mounted sub-app not walked' },
        ];
      }
      if (layer.name === 'router' && layer.handle.stack) {
        return walk(layer.handle.stack, `${prefix}${mount}`);
      }
      return mount === '' ? [] : [{ method: 'USE', path: `${prefix}${mount}` }];
    });
  const router = (app as unknown as { _router: { stack: Layer[] } })._router;
  return walk(router.stack, '');
};

const describeRoute = ({ method, path }: RouteEntry) => `${method} ${path}`;

/** URL to call for an entry (`:param` replaced by a UUID, `:itemId` by a numeric id); throws when there is none. */
const urlFor = (entry: RouteEntry): string => {
  if (entry.unsupported) {
    throw new Error(
      `Cannot build a URL for "${describeRoute(entry)}" (${entry.unsupported}): the leak test cannot reach it`,
    );
  }
  return entry.path
    .replace(':itemId', ITEM_ID)
    .replace(':orderId', ORDER_ID)
    .replace(':sku', VARIATION_SKU)
    .replace(PARAM, UUID);
};

// ---------------------------------------------------------------------------
// Real services and eBay layer on fake stores and fake HTTP layer holding the markers
// ---------------------------------------------------------------------------

type Failure = 'none' | 'app-error' | 'raw-error';

/** Raw error whose message and properties carry every secret, as a careless adapter would. */
const rawErrorWithSecrets = () =>
  Object.assign(new Error(`upstream failed: ${SECRETS.join(' ')}`), {
    config: { headers: { Authorization: `Bearer ${ACCESS_TOKEN}` } },
    response: { data: { refresh_token: REFRESH_TOKEN, cert: CERT_ID } },
  });

/** Real AxiosError carrying secrets in headers, request body and response body. */
const axiosErrorWithSecrets = () => {
  const config = {
    method: 'post',
    url: 'https://api.sandbox.ebay.com/identity/v1/oauth2/token',
    headers: new AxiosHeaders({ Authorization: `Basic ${CERT_ID}` }),
    data: `refresh_token=${REFRESH_TOKEN}`,
  } as InternalAxiosRequestConfig;
  const rawRequest = { _header: `POST /x\r\nAuthorization: Bearer ${ACCESS_TOKEN}` };
  return new AxiosError('Request failed', 'ERR_BAD_RESPONSE', config, rawRequest, {
    status: 500,
    statusText: 'eBay says no',
    headers: {},
    config,
    request: rawRequest,
    data: { errors: [{ message: ACCESS_TOKEN }] },
  });
};

/** Account as a careless store would return it: extra fields carry token markers. */
const STORED_ACCOUNT = {
  id: UUID,
  label: 'Shop',
  status: 'CONNECTED' as const,
  ebayUserId: 'ebay-user-1',
  marketplaceId: 'EBAY_FR',
  scopes: ['scope-a', FULFILLMENT_SCOPE, INVENTORY_READ_SCOPE, INVENTORY_SCOPE],
  createdAt: new Date('2026-12-03T10:00:00Z'),
  accessToken: ACCESS_TOKEN,
  refreshToken: REFRESH_TOKEN,
} as Account;

const SUMMARY = {
  id: UUID,
  label: 'Shop',
  ebayUserId: 'ebay-user-1',
  status: 'CONNECTED',
  marketplaceId: 'EBAY_FR',
  createdAt: '2026-12-03T10:00:00.000Z',
};

const STORED_TOKENS = {
  accessToken: ACCESS_TOKEN,
  accessTokenExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
  refreshToken: REFRESH_TOKEN,
  refreshTokenExpiresAt: null,
};

/** Fake HTTP layer under ebay-api: the real eBay layer runs, nothing reaches eBay. */
/** Trading GetMyeBaySelling answer: one active listing. */
const TRADING_LISTINGS_XML = `<?xml version="1.0" encoding="UTF-8"?>
<GetMyeBaySellingResponse xmlns="urn:ebay:apis:eBLBaseComponents">
  <Ack>Success</Ack>
  <ActiveList>
    <ItemArray>
      <Item>
        <ItemID>110553212345</ItemID>
        <Title>Vintage lamp</Title>
        <Quantity>3</Quantity>
        <SellingStatus><CurrentPrice currencyID="EUR">12.50</CurrentPrice><QuantitySold>1</QuantitySold></SellingStatus>
        <ListingDetails><ViewItemURL>https://www.ebay.fr/itm/110553212345</ViewItemURL></ListingDetails>
      </Item>
    </ItemArray>
    <PaginationResult><TotalNumberOfEntries>1</TotalNumberOfEntries></PaginationResult>
  </ActiveList>
</GetMyeBaySellingResponse>`;

/** Trading GetItem answer: a listing of the seller named in the identity below. */
const TRADING_ITEM_XML = `<?xml version="1.0" encoding="UTF-8"?>
<GetItemResponse xmlns="urn:ebay:apis:eBLBaseComponents">
  <Ack>Success</Ack>
  <Item>
    <ItemID>110553212345</ItemID>
    <Title>Vintage lamp</Title>
    <Quantity>3</Quantity>
    <Seller><UserID>seller</UserID></Seller>
    <PrivateNotes>${REFRESH_TOKEN}</PrivateNotes>
    <SellingStatus><CurrentPrice currencyID="EUR">12.50</CurrentPrice><QuantitySold>1</QuantitySold><ListingStatus>Active</ListingStatus></SellingStatus>
    <ListingDetails><ViewItemURL>https://www.ebay.fr/itm/110553212345</ViewItemURL></ListingDetails>
  </Item>
</GetItemResponse>`;

/** Trading write answers: the marker sits in a field the gateway does not map. */
const tradingWriteXml = (call: string) => `<?xml version="1.0" encoding="UTF-8"?>
<${call}Response xmlns="urn:ebay:apis:eBLBaseComponents"><Ack>Success</Ack><Build>${ACCESS_TOKEN}</Build></${call}Response>`;

const SHIPPING_FULFILLMENT_URL = '/shipping_fulfillment';

const tradingAnswer = (
  _url: string,
  _body: unknown,
  options?: { headers?: Record<string, unknown> },
) => Promise.resolve({ data: tradingData(_url, options?.headers?.['X-EBAY-API-CALL-NAME']) });

/** Set by callRoute: the variation write route needs a listing that has variations, the others one without. */
let variationListing = false;

/** GetItem answer for a listing with one variation (a marker in a field the gateway does not map). */
const TRADING_VARIATION_ITEM_XML = TRADING_ITEM_XML.replace(
  '</Item>',
  `<Variations><Variation><SKU>${VARIATION_SKU}</SKU><StartPrice currencyID="EUR">12.50</StartPrice><Quantity>3</Quantity><SellingStatus><QuantitySold>1</QuantitySold></SellingStatus><VariationSpecifics><NameValueList><Name>Size</Name><Value>M</Value></NameValueList></VariationSpecifics><VariationProductListingDetails>${ACCESS_TOKEN}</VariationProductListingDetails></Variation></Variations></Item>`,
);

const tradingData = (url: string, call: unknown) => {
  if (url.includes(SHIPPING_FULFILLMENT_URL)) {
    return { fulfillmentId: 'F1', trackingNote: CERT_ID };
  }
  if (call === 'ReviseInventoryStatus' || call === 'EndFixedPriceItem') {
    return tradingWriteXml(call);
  }
  if (call === 'GetItem') return variationListing ? TRADING_VARIATION_ITEM_XML : TRADING_ITEM_XML;
  return TRADING_LISTINGS_XML;
};

/** Sell Fulfillment getOrders answer: personal data of the buyer, and a marker in each field not mapped. */
const EBAY_ORDERS = {
  total: 1,
  orders: [
    {
      orderId: '27-12345-67890',
      sellerId: 'seller',
      creationDate: '2026-11-02T10:15:30.000Z',
      orderFulfillmentStatus: 'NOT_STARTED',
      cancelStatus: { cancelState: 'NONE_REQUESTED' },
      buyer: {
        username: 'buyer_one',
        buyerRegistrationAddress: { fullName: ACCESS_TOKEN, email: REFRESH_TOKEN },
      },
      pricingSummary: { total: { value: '25.00', currency: 'EUR' } },
      lineItems: [
        {
          legacyItemId: '110553212345',
          title: 'Vintage lamp',
          quantity: 1,
          lineItemCost: { value: '25.00', currency: 'EUR' },
        },
      ],
      fulfillmentStartInstructions: [{ shippingStep: { shipTo: { fullName: CERT_ID } } }],
    },
  ],
};

/** getOrder answer: shipTo and buyer name, email and address are mapped, so the markers sit in the phones, the company and the shipTo email. */
const EBAY_ORDER_DETAIL = {
  ...EBAY_ORDERS.orders[0],
  buyer: {
    username: 'buyer_one',
    buyerRegistrationAddress: {
      fullName: 'Jean Dupont',
      email: 'jean.dupont@example.com',
      companyName: CERT_ID,
      primaryPhone: { phoneNumber: ACCESS_TOKEN },
      contactAddress: { addressLine1: '12 rue des Lilas', city: 'Paris' },
    },
  },
  lineItems: [
    {
      ...EBAY_ORDERS.orders[0].lineItems[0],
      lineItemId: 'L1',
      lineItemFulfillmentStatus: 'NOT_STARTED',
    },
  ],
  fulfillmentStartInstructions: [
    {
      shippingStep: {
        shipTo: {
          fullName: 'Marie Martin',
          primaryPhone: { phoneNumber: CERT_ID },
          email: REFRESH_TOKEN,
          contactAddress: { addressLine1: '3 avenue Foch', city: 'Lyon' },
        },
      },
    },
  ],
};

const getAnswer = (url: string) =>
  url.includes('/sell/fulfillment/v1/order/')
    ? EBAY_ORDER_DETAIL
    : url.includes('/sell/fulfillment/')
      ? EBAY_ORDERS
      : {
          userId: 'ebay-user-1',
          username: 'seller',
          accountType: 'INDIVIDUAL',
          registrationMarketplaceId: 'EBAY_FR',
          email: ACCESS_TOKEN,
        };

const makeEbayRequest = (failure: Failure) => {
  const fail = () =>
    Promise.reject(failure === 'raw-error' ? rawErrorWithSecrets() : axiosErrorWithSecrets());
  const answer = (data: unknown) =>
    failure === 'none' ? jest.fn().mockResolvedValue({ data }) : jest.fn().mockImplementation(fail);
  const ebayRequest = {
    instance: {},
    get:
      failure === 'none'
        ? jest.fn().mockImplementation((url: string) => Promise.resolve({ data: getAnswer(url) }))
        : answer(null),
    post: failure === 'none' ? jest.fn().mockImplementation(tradingAnswer) : answer(null),
    postForm: answer({
      access_token: ACCESS_TOKEN,
      refresh_token: REFRESH_TOKEN,
      expires_in: 7200,
    }),
    put: jest.fn().mockImplementation(fail),
    delete: jest.fn().mockImplementation(fail),
  };
  return ebayRequest as typeof ebayRequest & EbayHttpRequest;
};

/** Real AccountService + real eBay layer, mounted in the real app, on fake stores. */
const makeStack = (failure: Failure = 'none') => {
  const storeFailure = () =>
    failure === 'app-error'
      ? new AppError('EBAY_API_ERROR', 'eBay request failed', { cause: rawErrorWithSecrets() })
      : rawErrorWithSecrets();
  const answer = (value: unknown) =>
    failure === 'none'
      ? jest.fn().mockResolvedValue(value)
      : jest.fn().mockImplementation(() => Promise.reject(storeFailure()));

  const accountStore: jest.Mocked<AccountStore> = {
    create: answer(STORED_ACCOUNT),
    get: answer(STORED_ACCOUNT),
    list: answer([STORED_ACCOUNT]),
    getDetails: answer({ ...STORED_ACCOUNT, refreshTokenExpiresAt: null }),
    rename: answer(STORED_ACCOUNT),
    delete: answer(true),
    connect: answer(STORED_ACCOUNT),
    requestReauth: answer(true),
    markNeedsReauth: answer(true),
  };
  const tokenStore: jest.Mocked<TokenStore> = {
    get: answer(STORED_TOKENS),
    replace: answer(true),
  };
  const ebayRequest = makeEbayRequest(failure);
  const ebay = createEbayGateway({
    clients: createEbayClientFactory({
      config: EBAY_CONFIG,
      tokenStore,
      accountStore,
      request: ebayRequest,
    }),
  });
  const accountService = new AccountService({
    accountStore,
    ebay,
    oauthClient: createEbayOAuthClient(EBAY_CONFIG, ebayRequest),
    stateSigner,
    marketplaceId: EBAY_CONFIG.marketplaceId,
  });
  const testLogger = makeTestLogger();
  const app = createApp({
    services: {
      accountService,
      listingService: new ListingService({ ebay }),
      orderService: new OrderService({ ebay }),
    },
    http: HTTP,
    logSerializer: createLogSerializer([redactEbayError]),
    logger: testLogger.logger,
  });
  return { app, accountStore, tokenStore, ebayRequest, testLogger };
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const leakText = (res: Pick<Response, 'text' | 'headers'>) =>
  [res.text, ...Object.entries(res.headers).flat()].join('\n');

/** Throws when a secret marker appears in the body or in any header (name or value). */
const assertNoLeak = (res: Pick<Response, 'text' | 'headers'>) => {
  const text = leakText(res);
  for (const secret of SECRETS) {
    if (text.includes(secret)) throw new Error(`Secret leaked in response: ${secret}`);
  }
};

/** Valid body of each write route: the success answers must go through the write path. */
const WRITE_BODIES: Record<string, object> = {
  'POST /accounts': { label: 'x' },
  'PATCH /accounts/:id': { label: 'x' },
  'POST /accounts/:id/reauth': {},
  'PATCH /accounts/:id/listings/:itemId': { price: '12.50', quantityAvailable: 3 },
  'PATCH /accounts/:id/listings/:itemId/variations/:sku': { price: '12.50', quantityAvailable: 3 },
  'POST /accounts/:id/listings/:itemId/end': {},
  'POST /accounts/:id/orders/:orderId/shipping': {
    carrier: 'COLISSIMO',
    trackingNumber: '6A12345678901',
  },
};

type Verb = 'get' | 'post' | 'patch' | 'delete' | 'put';

const callRoute = (app: Express, entry: RouteEntry, withKey: boolean) => {
  const url =
    entry.path === '/auth/ebay/callback'
      ? `${entry.path}?code=${ACCESS_TOKEN}&state=${stateSigner.sign(UUID)}`
      : urlFor(entry);
  variationListing = entry.path.includes('/variations/');
  const verb = (entry.method === 'USE' ? 'get' : entry.method.toLowerCase()) as Verb;
  const call = request(app)[verb](url);
  if (withKey) call.set('Authorization', `Bearer ${API_KEY}`);
  const body = WRITE_BODIES[describeRoute(entry)];
  return verb === 'post' || verb === 'patch' ? call.send(body ?? { label: 'x' }) : call;
};

const ROUTES = enumerateRoutes(makeStack().app);
const SERVICE_ROUTES = ROUTES.filter((route) => route.path !== '/health');
const routeCases = (routes: RouteEntry[]) =>
  routes.map((route) => [describeRoute(route), route] as const);

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('enumerateRoutes', () => {
  const handler = (_req: express.Request, res: express.Response) => {
    res.json({ ok: true });
  };

  it('should find the method routes of the real app, including the public ones', () => {
    // Given / When
    const found = ROUTES.map(describeRoute);

    // Then
    expect(found).toEqual(expect.arrayContaining(['GET /health', 'GET /auth/ebay/callback']));
  });

  it('should leave no route of the real app without a URL', () => {
    // Given / When
    const unsupported = ROUTES.filter((route) => route.unsupported).map(describeRoute);

    // Then
    expect(unsupported).toEqual([]);
  });

  it('should detect a middleware mounted on a path', () => {
    // Given
    const app = express();
    app.use('/x', handler);

    // When
    const routes = enumerateRoutes(app);

    // Then
    expect(routes).toEqual([{ method: 'USE', path: '/x' }]);
    expect(urlFor(routes[0])).toBe('/x');
  });

  it('should detect a router mounted on a path with a parameter and fill it with a UUID', () => {
    // Given
    const app = express();
    app.use('/accounts/:id/x', Router().get('/y/:name', handler));

    // When
    const routes = enumerateRoutes(app);

    // Then
    expect(routes).toEqual([{ method: 'GET', path: '/accounts/:id/x/y/:name' }]);
    expect(urlFor(routes[0])).toBe(`/accounts/${UUID}/x/y/${UUID}`);
  });

  it('should ignore the global middlewares', () => {
    // Given
    const app = express();
    app.use(express.json());
    app.use(Router().get('/a', handler));

    // When
    const routes = enumerateRoutes(app);

    // Then
    expect(routes).toEqual([{ method: 'GET', path: '/a' }]);
  });

  it.each([
    ['a middleware mounted on a RegExp', (app: Express) => app.use(/^\/legacy\/\d+/, handler)],
    ['a route on a RegExp', (app: Express) => app.get(/^\/re/, handler)],
    [
      'a router mounted on a RegExp',
      (app: Express) => app.use(/^\/r\d/, Router().get('/', handler)),
    ],
    ['a route on a wildcard pattern', (app: Express) => app.get('/files/*', handler)],
    ['a mounted sub-app', (app: Express) => app.use('/sub', express())],
  ])('should flag %s as unsupported and fail clearly when called', (_name, mount) => {
    // Given
    const app = express();
    mount(app);

    // When
    const routes = enumerateRoutes(app);

    // Then
    expect(routes).toHaveLength(1);
    expect(routes[0].unsupported).toEqual(expect.any(String));
    expect(() => urlFor(routes[0])).toThrow(
      /Cannot build a URL for .* the leak test cannot reach it/,
    );
  });
});

describe('write bodies', () => {
  it('should hold a valid body for every POST and PATCH route of the real app', () => {
    // Given
    const writes = ROUTES.filter((route) => ['POST', 'PATCH'].includes(route.method));

    // When
    const missing = writes.map(describeRoute).filter((name) => !(name in WRITE_BODIES));

    // Then
    expect(writes).not.toHaveLength(0);
    expect(missing).toEqual([]);
  });
});

describe('assertNoLeak', () => {
  it.each(SECRETS)('should throw when %s is in the body', (secret) => {
    expect(() => assertNoLeak({ text: `{"token":"${secret}"}`, headers: {} })).toThrow();
  });

  it.each(SECRETS)('should throw when %s is in a header value', (secret) => {
    expect(() => assertNoLeak({ text: '', headers: { 'x-debug': `Bearer ${secret}` } })).toThrow();
  });

  it('should throw when a secret is in a header name', () => {
    expect(() => assertNoLeak({ text: '', headers: { [ACCESS_TOKEN]: '1' } })).toThrow();
  });

  it('should accept a clean response', () => {
    expect(() => assertNoLeak({ text: '{"status":"ok"}', headers: { 'x-a': 'b' } })).not.toThrow();
  });
});

describe('the fake stores hold the markers', () => {
  it('should return the access token, refresh token and extra account fields to the services', async () => {
    // Given
    const { accountStore, tokenStore } = makeStack();

    // When
    const stored = JSON.stringify([await accountStore.list(), await tokenStore.get(UUID)]);

    // Then
    expect(stored).toContain(ACCESS_TOKEN);
    expect(stored).toContain(REFRESH_TOKEN);
  });
});

describe('no secret in any response of any route', () => {
  it.each(routeCases(ROUTES))('%s: success answer with the key', async (_name, route) => {
    // Given
    const { app } = makeStack();

    // When
    const res = await callRoute(app, route, true);

    // Then
    expect(res.status).not.toBe(401);
    expect(res.status).not.toBe(404);
    if (describeRoute(route) in WRITE_BODIES) expect(res.status).toBe(200);
    assertNoLeak(res);
  });

  it('should answer GET /accounts/:id/orders/:orderId with a real 200 and the shipTo', async () => {
    // Given
    const { app } = makeStack();

    // When
    const res = await callRoute(
      app,
      { method: 'GET', path: '/accounts/:id/orders/:orderId' },
      true,
    );

    // Then
    expect(res.status).toBe(200);
    expect(res.body.shipTo.fullName).toBe('Marie Martin');
    expect(res.body.buyer.email).toBe('jean.dupont@example.com');
    assertNoLeak(res);
  });

  it.each(routeCases(ROUTES))('%s: answer without the key', async (_name, route) => {
    // Given
    const { app } = makeStack();

    // When
    const res = await callRoute(app, route, false);

    // Then
    const isPublic = ['GET /health', 'GET /auth/ebay/callback'].includes(describeRoute(route));
    expect(res.status).toBe(isPublic ? 200 : 401);
    assertNoLeak(res);
  });

  it('should answer HEAD /health without the key and leak nothing', async () => {
    // Given
    const { app } = makeStack();

    // When
    const res = await request(app).head('/health');

    // Then
    expect(res.status).toBe(200);
    assertNoLeak(res);
  });

  it('should answer POST /accounts with the account summary and the authorization URL', async () => {
    // Given
    const { app } = makeStack();

    // When
    const res = await callRoute(app, { method: 'POST', path: '/accounts' }, true);

    // Then
    expect(res.body).toEqual({ account: SUMMARY, authUrl: expect.stringContaining('state=') });
  });

  it('should answer the re-authorization of a pending account without any secret', async () => {
    // Given
    const { app, accountStore } = makeStack();
    accountStore.get.mockResolvedValue({ ...STORED_ACCOUNT, status: 'PENDING' });

    // When
    const res = await callRoute(app, { method: 'POST', path: '/accounts/:id/reauth' }, true);

    // Then
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ authUrl: expect.stringContaining('state=') });
    assertNoLeak(res);
  });

  describe.each<[string, Failure]>([
    ['an AppError carrying secrets in its cause', 'app-error'],
    ['a raw Error carrying secrets in message and properties', 'raw-error'],
  ])('when the stores and eBay fail with %s', (_label, failure) => {
    it.each(routeCases(SERVICE_ROUTES))('%s: error answer', async (_name, route) => {
      // Given
      const { app } = makeStack(failure);

      // When
      const res = await callRoute(app, route, true);

      // Then
      assertNoLeak(res);
    });
  });

  it('should never reach a store nor eBay without the key', async () => {
    // Given
    const { app, accountStore, tokenStore, ebayRequest } = makeStack();

    // When
    for (const route of SERVICE_ROUTES.filter((r) => r.path !== '/auth/ebay/callback')) {
      await callRoute(app, route, false);
    }

    // Then
    const calls = [
      ...Object.values(accountStore),
      ...Object.values(tokenStore),
      ebayRequest.get,
      ebayRequest.postForm,
    ].flatMap((method) => (jest.isMockFunction(method) ? method.mock.calls : []));
    expect(calls).toEqual([]);
  });
});

describe('no secret in the HTML callback page', () => {
  it.each<[string, Failure, number]>([
    ['success', 'none', 200],
    ['an AppError failure', 'app-error', 502],
    ['a raw Error failure', 'raw-error', 500],
  ])('should render %s without any secret', async (_label, failure, status) => {
    // Given
    const { app, testLogger } = makeStack(failure);

    // When
    const res = await request(app).get(
      `/auth/ebay/callback?code=${ACCESS_TOKEN}&state=${stateSigner.sign(UUID)}`,
    );

    // Then
    expect(res.status).toBe(status);
    expect(res.type).toBe('text/html');
    assertNoLeak(res);
    // The failing error embeds the marker in its own message: only the request line is checked.
    const requestLines = testLogger.lines().filter((line) => line.msg === 'request');
    expect(requestLines).toHaveLength(1);
    expect(JSON.stringify(requestLines)).not.toContain(ACCESS_TOKEN);
  });
});

describe('no Authorization header in the logs', () => {
  const WRONG_BEARER = 'LEAKCHECK_WRONG_BEARER_44e0d1';
  const LOG_SECRETS = [API_KEY, WRONG_BEARER, ACCESS_TOKEN];

  const failingError = () =>
    Object.assign(new Error('boom'), {
      config: { headers: { Authorization: `Bearer ${API_KEY}` } },
      request: { _header: `GET /x\r\nAuthorization: Bearer ${ACCESS_TOKEN}` },
    });

  it('should not log the key nor a wrong Bearer on 401, 200 and a logged 5xx', async () => {
    // Given
    const { app, accountStore, testLogger } = makeStack();
    accountStore.list.mockRejectedValue(failingError());

    // When
    await request(app).get('/accounts').set('Authorization', `Bearer ${WRONG_BEARER}`);
    await request(app).get('/accounts');
    await request(app).get('/health').set('Authorization', `Bearer ${WRONG_BEARER}`);
    await request(app).get(`/accounts/${UUID}`).set('Authorization', `Bearer ${API_KEY}`);
    const failed = await request(app).get('/accounts').set('Authorization', `Bearer ${API_KEY}`);

    // Then
    expect(failed.status).toBe(500);
    expect(testLogger.lines().filter((line) => line.level === 50)).not.toHaveLength(0);
    expect(testLogger.lines().filter((line) => line.msg === 'request')).toHaveLength(5);
    for (const secret of LOG_SECRETS) expect(testLogger.text()).not.toContain(secret);
  });

  it.each([
    ['toLogSafe', toLogSafe],
    ['createLogSerializer with no redactor', createLogSerializer([])],
  ])('should drop the Authorization header of an error serialized by %s', (_name, serialize) => {
    // Given
    const error = failingError();

    // When
    const output = inspect(serialize(error), { depth: Infinity });

    // Then
    expect(output).not.toContain(API_KEY);
    expect(output).not.toContain(ACCESS_TOKEN);
    expect(output).not.toMatch(/authorization/i);
  });
});
