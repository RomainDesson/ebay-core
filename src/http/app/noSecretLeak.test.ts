import { createHash } from 'node:crypto';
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
import {
  ACCOUNT_READ_SCOPE,
  FULFILLMENT_SCOPE,
  INVENTORY_READ_SCOPE,
  INVENTORY_SCOPE,
  LISTING_SCOPE,
} from '../../ebay/scopes';
import { AppError, createLogSerializer, toLogSafe } from '../../errors';
import { makeTestLogger } from '../../logging/testLogger';
import { AccountService } from '../../services/accountService';
import { FeedbackService } from '../../services/feedbackService';
import { ListingService } from '../../services/listingService';
import { createOAuthStateSigner } from '../../services/oauthState';
import { OrderService } from '../../services/orderService';
import type { Account, AccountStore } from '../../store/accountStore';
import type { TokenStore } from '../../store/tokenStore';
import { createTestIdempotencyGuard } from '../../testing/inMemoryIdempotencyStore';
import { createApp } from '.';
import {
  describeRoute,
  enumerateRoutes,
  type RouteEntry,
  UUID,
  urlFor,
  VARIATION_SKU,
} from './testRoutes';

const ACCESS_TOKEN = 'LEAKCHECK_ACCESS_TOKEN_7f3a91c2';
const REFRESH_TOKEN = 'LEAKCHECK_REFRESH_TOKEN_5b8d04e6';
const API_KEY = 'LEAKCHECK_GATEWAY_API_KEY_a1c9e377d2';
const READONLY_API_KEY = 'LEAKCHECK_READONLY_API_KEY_5e21b8c4d9f0';
const SCOPED_API_KEY = 'LEAKCHECK_SCOPED_API_KEY_3d8f61a07be4';
const SCOPED_API_KEY_SHA256 = createHash('sha256').update(SCOPED_API_KEY).digest('hex');
const CERT_ID = 'LEAKCHECK_CERT_ID_90d2b6f4';
const STATE_SECRET = 'LEAKCHECK_STATE_SECRET_c43e18aa_0123456789';
const SECRETS = [
  ACCESS_TOKEN,
  REFRESH_TOKEN,
  API_KEY,
  READONLY_API_KEY,
  SCOPED_API_KEY,
  SCOPED_API_KEY_SHA256,
  CERT_ID,
  STATE_SECRET,
];

const HTTP: AppConfig['http'] = {
  apiKey: API_KEY,
  readOnlyApiKey: READONLY_API_KEY,
  scopedApiKeys: [
    { name: 'leakcheck', sha256: SCOPED_API_KEY_SHA256, scopes: ['read', 'accounts:connect'] },
  ],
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
  scopes: [
    'scope-a',
    FULFILLMENT_SCOPE,
    INVENTORY_READ_SCOPE,
    INVENTORY_SCOPE,
    LISTING_SCOPE,
    ACCOUNT_READ_SCOPE,
    'https://api.ebay.com/oauth/api_scope/commerce.message',
  ],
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
  reconnectRequired: true,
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

/** Trading GetSellerList answer: one ended listing, markers in the fields the gateway does not map. */
const TRADING_ENDED_LISTINGS_XML = `<?xml version="1.0" encoding="UTF-8"?>
<GetSellerListResponse xmlns="urn:ebay:apis:eBLBaseComponents">
  <Ack>Success</Ack>
  <ItemArray>
    <Item>
      <ItemID>110553212345</ItemID>
      <Title>Vintage lamp</Title>
      <Quantity>3</Quantity>
      <Description>${ACCESS_TOKEN}</Description>
      <PrivateNotes>${REFRESH_TOKEN}</PrivateNotes>
      <Seller><UserID>seller</UserID><Email>${CERT_ID}</Email><SellerInfo><Street1>${ACCESS_TOKEN}</Street1></SellerInfo></Seller>
      <SellerContactDetails><Street1>${REFRESH_TOKEN}</Street1></SellerContactDetails>
      <ShippingDetails><SellerPaymentAddress>${CERT_ID}</SellerPaymentAddress></ShippingDetails>
      <SellingStatus><CurrentPrice currencyID="EUR">12.50</CurrentPrice><QuantitySold>1</QuantitySold><ListingStatus>Completed</ListingStatus></SellingStatus>
      <ListingDetails><ViewItemURL>https://www.ebay.fr/itm/110553212345</ViewItemURL></ListingDetails>
    </Item>
  </ItemArray>
  <PaginationResult><TotalNumberOfEntries>1</TotalNumberOfEntries><TotalNumberOfPages>1</TotalNumberOfPages></PaginationResult>
</GetSellerListResponse>`;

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
    <PrimaryCategory><CategoryID>33710</CategoryID><CategoryName>Feux</CategoryName></PrimaryCategory>
    <Country>FR</Country>
    <ListingType>FixedPriceItem</ListingType>
    <ListingDuration>GTC</ListingDuration>
    <SellerProfiles><SellerPaymentProfile><PaymentProfileID>1</PaymentProfileID><PaymentProfileName>Payment</PaymentProfileName></SellerPaymentProfile><SellerShippingProfile><ShippingProfileID>2</ShippingProfileID><ShippingProfileName>Shipping</ShippingProfileName></SellerShippingProfile><SellerReturnProfile><ReturnProfileID>3</ReturnProfileID><ReturnProfileName>Returns</ReturnProfileName></SellerReturnProfile></SellerProfiles>
    <BusinessSellerDetails><Email>${CERT_ID}</Email><Address><Street1>${ACCESS_TOKEN}</Street1><Phone>${REFRESH_TOKEN}</Phone></Address></BusinessSellerDetails>
    <SellingStatus><CurrentPrice currencyID="EUR">12.50</CurrentPrice><QuantitySold>1</QuantitySold><ListingStatus>Active</ListingStatus><HighBidder><UserID>${ACCESS_TOKEN}</UserID><Email>${CERT_ID}</Email></HighBidder></SellingStatus>
    <ListingDetails><ViewItemURL>https://www.ebay.fr/itm/110553212345</ViewItemURL></ListingDetails>
  </Item>
</GetItemResponse>`;

/** Trading write answers: the marker sits in a field the gateway does not map. */
const tradingWriteXml = (call: string) => `<?xml version="1.0" encoding="UTF-8"?>
<${call}Response xmlns="urn:ebay:apis:eBLBaseComponents"><Ack>Success</Ack><Build>${ACCESS_TOKEN}</Build></${call}Response>`;

/** Trading GetFeedback answer: markers in every field the gateway does not expose. */
const TRADING_FEEDBACK_XML = `<?xml version="1.0" encoding="UTF-8"?>
<GetFeedbackResponse xmlns="urn:ebay:apis:eBLBaseComponents">
  <Ack>Success</Ack>
  <FeedbackDetailArray>
    <FeedbackDetail>
      <FeedbackID>fb-1</FeedbackID><CommentingUser>buyer_one</CommentingUser>
      <CommentingUserScore>${ACCESS_TOKEN}</CommentingUserScore>
      <CommentText>Great seller</CommentText><CommentTime>2026-06-01T12:00:00.000Z</CommentTime>
      <CommentType>Positive</CommentType><ItemID>110553212345</ItemID><ItemTitle>Vintage lamp</ItemTitle>
      <ItemPrice currencyID="EUR">${REFRESH_TOKEN}</ItemPrice><TransactionID>5500001</TransactionID>
      <FeedbackResponse>${CERT_ID}</FeedbackResponse><FeedbackRatingStar>${ACCESS_TOKEN}</FeedbackRatingStar>
    </FeedbackDetail>
  </FeedbackDetailArray>
  <FeedbackSummary>${REFRESH_TOKEN}</FeedbackSummary><FeedbackScore>${CERT_ID}</FeedbackScore>
  <PaginationResult><TotalNumberOfEntries>1</TotalNumberOfEntries></PaginationResult>
</GetFeedbackResponse>`;

/** Trading GetOrders answer: markers in the buyer, address and price fields the gateway does not read. */
const TRADING_ORDERS_XML = `<?xml version="1.0" encoding="UTF-8"?>
<GetOrdersResponse xmlns="urn:ebay:apis:eBLBaseComponents">
  <Ack>Success</Ack>
  <OrderArray><Order>
    <OrderID>27-12345-67890</OrderID><BuyerCheckoutMessage>${ACCESS_TOKEN}</BuyerCheckoutMessage>
    <ShippingAddress><Name>${REFRESH_TOKEN}</Name><Street1>${CERT_ID}</Street1></ShippingAddress>
    <TransactionArray><Transaction>
      <OrderLineItemID>110553212345-5500001</OrderLineItemID><TransactionID>5500001</TransactionID>
      <Buyer><Email>${ACCESS_TOKEN}</Email></Buyer><TransactionPrice currencyID="EUR">${REFRESH_TOKEN}</TransactionPrice>
    </Transaction></TransactionArray>
  </Order></OrderArray>
</GetOrdersResponse>`;

const SHIPPING_FULFILLMENT_URL = '/shipping_fulfillment';

/** Account API policy lists: a marker in a field the gateway does not map. */
const policiesAnswer = (url: string) => {
  const [listKey, idKey, name] = url.includes('payment_policy')
    ? ['paymentPolicies', 'paymentPolicyId', 'Payment']
    : url.includes('return_policy')
      ? ['returnPolicies', 'returnPolicyId', 'Returns']
      : ['fulfillmentPolicies', 'fulfillmentPolicyId', 'Shipping'];
  return { total: 1, [listKey]: [{ [idKey]: '9000000001', name, description: ACCESS_TOKEN }] };
};

/** GraphQL validation answer: markers in the fields the gateway does not map. */
const GRAPHQL_VALIDATION = {
  data: {
    createListing: {
      __typename: 'CreateListingValidationSuccess',
      listing: { listingId: '0', trace: ACCESS_TOKEN },
      listingFees: [],
      warnings: null,
      trace: REFRESH_TOKEN,
    },
  },
  extensions: { trace: CERT_ID },
};

const tradingAnswer = (
  _url: string,
  _body: unknown,
  options?: { headers?: Record<string, unknown> },
) =>
  Promise.resolve({
    status: 200,
    data: _url.includes('send_message')
      ? { messageId: ACCESS_TOKEN, messageBody: REFRESH_TOKEN }
      : _url.includes('graphql')
        ? GRAPHQL_VALIDATION
        : tradingData(_url, options?.headers?.['X-EBAY-API-CALL-NAME']),
  });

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
  if (call === 'GetSellerList') return TRADING_ENDED_LISTINGS_XML;
  if (call === 'GetFeedback') return TRADING_FEEDBACK_XML;
  if (call === 'GetOrders') return TRADING_ORDERS_XML;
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
      orderPaymentStatus: 'PAID',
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

/** getOrders answer read with include=details: the mapped fields are clean, the markers sit in the unmapped ones. */
const EBAY_ORDERS_FOR_DETAILS = { ...EBAY_ORDERS, orders: [EBAY_ORDER_DETAIL] };

/** Message API answers: markers in the fields the gateway does not map. */
const EBAY_MESSAGE = {
  messageId: '5000000000001',
  messageBody: 'Bonjour',
  senderUsername: 'buyer_one',
  recipientUsername: 'seller',
  createdDate: '2026-11-02T10:15:30.000Z',
  subject: ACCESS_TOKEN,
};

const conversationAnswer = (url: string) =>
  /\/conversation\/[^/?]+/.test(url)
    ? {
        conversationType: 'FROM_MEMBERS',
        conversationTitle: REFRESH_TOKEN,
        total: 1,
        messages: [EBAY_MESSAGE],
      }
    : {
        total: 1,
        conversations: [
          {
            conversationId: '1000000000001',
            conversationType: 'FROM_MEMBERS',
            conversationTitle: CERT_ID,
            latestMessage: EBAY_MESSAGE,
          },
        ],
      };

const getAnswer = (url: string, ordersAnswer: typeof EBAY_ORDERS) =>
  url.includes('/commerce/message/')
    ? conversationAnswer(url)
    : url.includes('/sell/account/')
      ? policiesAnswer(url)
      : url.includes('/sell/fulfillment/v1/order/')
        ? EBAY_ORDER_DETAIL
        : url.includes('/sell/fulfillment/')
          ? ordersAnswer
          : {
              userId: 'ebay-user-1',
              username: 'seller',
              accountType: 'INDIVIDUAL',
              registrationMarketplaceId: 'EBAY_FR',
              email: ACCESS_TOKEN,
            };

const makeEbayRequest = (failure: Failure, ordersAnswer: typeof EBAY_ORDERS) => {
  const fail = () =>
    Promise.reject(failure === 'raw-error' ? rawErrorWithSecrets() : axiosErrorWithSecrets());
  const answer = (data: unknown) =>
    failure === 'none' ? jest.fn().mockResolvedValue({ data }) : jest.fn().mockImplementation(fail);
  const ebayRequest = {
    instance: {},
    get:
      failure === 'none'
        ? jest
            .fn()
            .mockImplementation((url: string) =>
              Promise.resolve({ data: getAnswer(url, ordersAnswer) }),
            )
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
const makeStack = (failure: Failure = 'none', ordersAnswer: typeof EBAY_ORDERS = EBAY_ORDERS) => {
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
    markNeedsReauth: answer(true),
  };
  const tokenStore: jest.Mocked<TokenStore> = {
    get: answer(STORED_TOKENS),
    replace: answer(true),
  };
  const ebayRequest = makeEbayRequest(failure, ordersAnswer);
  const ebay = createEbayGateway({
    clients: createEbayClientFactory({
      config: EBAY_CONFIG,
      tokenStore,
      accountStore,
      request: ebayRequest,
    }),
  });
  const accountService = new AccountService({
    returnUrls: [],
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
      listingService: new ListingService({ ebay, idempotency: createTestIdempotencyGuard() }),
      orderService: new OrderService({ ebay, idempotency: createTestIdempotencyGuard() }),
      feedbackService: new FeedbackService({ ebay }),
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
  'POST /accounts/:id/listings/validate': {
    source: { accountId: UUID, itemId: '110553212345' },
    title: 'Vintage lamp',
    price: '12.50',
    quantityAvailable: 3,
  },
  'POST /accounts/:id/messages': { orderId: '27-12345-67890', text: 'Bonjour' },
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
  // Mandatory on the message route.
  if (entry.path === '/accounts/:id/messages') call.set('Idempotency-Key', 'leakcheck-key');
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

  it('should answer GET /accounts/:id/orders?include=details with real 200 details and no marker', async () => {
    // Given
    const { app } = makeStack('none', EBAY_ORDERS_FOR_DETAILS);

    // When
    const res = await request(app)
      .get(`/accounts/${UUID}/orders?include=details`)
      .set('Authorization', `Bearer ${API_KEY}`);

    // Then
    expect(res.status).toBe(200);
    expect(res.body.items).toHaveLength(1);
    expect(res.body.items[0].shipTo.fullName).toBe('Marie Martin');
    expect(res.body.items[0].buyer.email).toBe('jean.dupont@example.com');
    assertNoLeak(res);
  });

  it.each(['', '/1000000000001'])(
    'should answer GET /accounts/:id/conversations%s with a real 200 and no marker',
    async (suffix) => {
      // Given
      const { app } = makeStack();

      // When
      const res = await request(app)
        .get(`/accounts/${UUID}/conversations${suffix}`)
        .set('Authorization', `Bearer ${API_KEY}`);

      // Then
      expect(res.status).toBe(200);
      expect(res.body.buyer ?? res.body.items[0].buyer).toEqual({ username: 'buyer_one' });
      assertNoLeak(res);
    },
  );

  it('should answer GET /accounts/:id/feedback with a real 200, the matched order and no marker', async () => {
    // Given
    const { app } = makeStack();

    // When
    const res = await request(app)
      .get(`/accounts/${UUID}/feedback`)
      .set('Authorization', `Bearer ${API_KEY}`);

    // Then
    expect(res.status).toBe(200);
    expect(res.body.items).toHaveLength(1);
    expect(res.body.items[0].orderId).toBe('27-12345-67890');
    assertNoLeak(res);
  });

  it('should answer GET /accounts/:id/listings/:itemId?include=details with a real 200 and no marker', async () => {
    // Given
    const { app } = makeStack();

    // When
    const res = await request(app)
      .get(`/accounts/${UUID}/listings/110553212345?include=details`)
      .set('Authorization', `Bearer ${API_KEY}`);

    // Then
    expect(res.status).toBe(200);
    expect(res.body.details.category).toEqual({ id: '33710', name: 'Feux' });
    assertNoLeak(res);
  });

  it.each(['?status=ended', '?status=ended&q=lamp'])(
    'should answer GET /accounts/:id/listings%s with the ended listing and no marker',
    async (query) => {
      // Given
      const { app } = makeStack();

      // When
      const res = await request(app)
        .get(`/accounts/${UUID}/listings${query}`)
        .set('Authorization', `Bearer ${API_KEY}`);

      // Then
      expect(res.status).toBe(200);
      expect(res.body.items).toHaveLength(1);
      expect(res.body.items[0].status).toBe('ENDED');
      assertNoLeak(res);
    },
  );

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
