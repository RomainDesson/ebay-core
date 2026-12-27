import { AxiosError, AxiosHeaders, type InternalAxiosRequestConfig } from 'axios';
import request from 'supertest';
import { createEbayClientFactory, createEbayGateway, type EbayHttpRequest } from '../../ebay';
import { FULFILLMENT_SCOPE } from '../../ebay/scopes';
import { toLogSafe } from '../../errors';
import { makeTestLogger } from '../../logging/testLogger';
import { AccountService } from '../../services/accountService';
import { IdempotencyGuard } from '../../services/idempotency';
import { ListingService } from '../../services/listingService';
import { createOAuthStateSigner } from '../../services/oauthState';
import { OrderService } from '../../services/orderService';
import type { Account, AccountStore } from '../../store/accountStore';
import type { TokenStore } from '../../store/tokenStore';
import { EBAY_CONFIG, httpConfig } from '../../testing/fixtures';
import { createInMemoryIdempotencyStore } from '../../testing/inMemoryIdempotencyStore';
import { createApp } from '.';

const API_KEY = 'orders-test-gateway-api-key-0123456789';
const AUTH = { Authorization: `Bearer ${API_KEY}` };
const ACCOUNT_ID = '11111111-2222-4333-8444-555555555555';

const HTTP = httpConfig(API_KEY);

const connectedAccount = (
  status: Account['status'] = 'CONNECTED',
  scopes = ['scope/a', FULFILLMENT_SCOPE],
): Account => ({
  id: ACCOUNT_ID,
  label: 'Shop',
  status,
  ebayUserId: 'ebay-user-1',
  marketplaceId: 'EBAY_FR',
  scopes,
  createdAt: new Date('2026-12-03T10:00:00Z'),
});

// Personal data eBay sends with an order; none of it may appear in the response.
const PERSONAL = ['Jean Dupont', 'jean.dupont@example.com', '12 rue des Lilas', 'Marie Martin'];

const SELLER = 'seller_shop';
const IDENTITY_URL = 'https://apiz.sandbox.ebay.com/commerce/identity/v1/user/';

const ebayOrder = (n: number) => ({
  orderId: `27-12345-6789${n}`,
  sellerId: SELLER,
  creationDate: `2026-11-0${n}T10:15:30.000Z`,
  orderFulfillmentStatus: n === 1 ? 'NOT_STARTED' : 'FULFILLED',
  orderPaymentStatus: n === 1 ? 'PAID' : 'PENDING',
  cancelStatus: { cancelState: 'NONE_REQUESTED' },
  buyer: {
    username: `buyer_${n}`,
    buyerRegistrationAddress: {
      fullName: 'Jean Dupont',
      email: 'jean.dupont@example.com',
      contactAddress: { addressLine1: '12 rue des Lilas', city: 'Paris' },
    },
  },
  pricingSummary: { total: { value: `${n}5.00`, currency: 'EUR' } },
  lineItems: [
    {
      legacyItemId: `11055321234${n}`,
      title: `Lamp ${n}`,
      sku: `LAMP-${n}`,
      quantity: n,
      lineItemCost: { value: `${n}2.50`, currency: 'EUR' },
    },
  ],
  fulfillmentStartInstructions: [
    { shippingStep: { shipTo: { fullName: 'Marie Martin', contactAddress: { city: 'Lyon' } } } },
  ],
});

const order = (n: number) => ({
  id: `27-12345-6789${n}`,
  createdAt: `2026-11-0${n}T10:15:30.000Z`,
  status: n === 1 ? 'TO_SHIP' : 'SHIPPED',
  paymentStatus: n === 1 ? 'PAID' : 'PENDING',
  buyer: { username: `buyer_${n}` },
  total: { amount: `${n}5.00`, currency: 'EUR' },
  items: [
    {
      listingId: `11055321234${n}`,
      title: `Lamp ${n}`,
      sku: `LAMP-${n}`,
      quantity: n,
      lineTotal: { amount: `${n}2.50`, currency: 'EUR' },
    },
  ],
});

/** Fake `get`: the identity call answers the seller, any other call answers `data`. */
const answerOrdersAndIdentity = (data: unknown) => async (url: string) => ({
  data: url === IDENTITY_URL ? { userId: 'ebay-user-1', username: SELLER } : data,
});

const ORDER_ID = '27-12345-67890';
const LEGACY_ORDER_ID = '1234567890-1234567890';
const SHIPPING_URL = `https://api.sandbox.ebay.com/sell/fulfillment/v1/order/${ORDER_ID}/shipping_fulfillment`;

// Detail answer: the shipTo block and the buyer registration carry personal data, phone included.
const ebayOrderDetail = () => ({
  ...ebayOrder(1),
  orderId: ORDER_ID,
  buyer: {
    username: 'buyer_1',
    buyerRegistrationAddress: {
      fullName: 'Jean Dupont',
      email: 'jean.dupont@example.com',
      companyName: 'Dupont SARL',
      primaryPhone: { phoneNumber: '0605060708' },
      contactAddress: {
        addressLine1: '12 rue des Lilas',
        addressLine2: 'Building B',
        city: 'Paris',
        postalCode: '75011',
        stateOrProvince: 'IDF',
        countryCode: 'FR',
      },
    },
  },
  fulfillmentStartInstructions: [
    {
      shippingStep: {
        shipTo: {
          fullName: 'Marie Martin',
          primaryPhone: { phoneNumber: '0601020304' },
          email: 'marie.martin@example.com',
          contactAddress: {
            addressLine1: '3 avenue Foch',
            addressLine2: 'Floor 2',
            city: 'Lyon',
            postalCode: '69006',
            stateOrProvince: 'ARA',
            countryCode: 'FR',
          },
        },
      },
    },
  ],
});

const orderDetails = () => ({
  ...order(1),
  id: ORDER_ID,
  buyer: {
    username: 'buyer_1',
    email: 'jean.dupont@example.com',
    fullName: 'Jean Dupont',
    address: {
      addressLine1: '12 rue des Lilas',
      addressLine2: 'Building B',
      city: 'Paris',
      postalCode: '75011',
      stateOrProvince: 'IDF',
      countryCode: 'FR',
    },
  },
  deliveryCost: null,
  paidAt: null,
  shippedAt: null,
  shippingService: null,
  refunds: [],
  refundedTotal: { amount: '0.00', currency: 'EUR' },
  priceDiscount: { amount: '0.00', currency: 'EUR' },
  deliveryDiscount: { amount: '0.00', currency: 'EUR' },
  items: [
    {
      ...order(1).items[0],
      discountedLineTotal: order(1).items[0].lineTotal,
      deliveryCost: null,
      ebayCollectedTaxes: [],
    },
  ],
  shipTo: {
    fullName: 'Marie Martin',
    addressLine1: '3 avenue Foch',
    addressLine2: 'Floor 2',
    city: 'Lyon',
    postalCode: '69006',
    stateOrProvince: 'ARA',
    countryCode: 'FR',
  },
});

// Shipped order carrying every billing field, amounts not yet normalized.
const billedOrder = () => {
  const raw = ebayOrderDetail();
  return {
    ...raw,
    orderFulfillmentStatus: 'FULFILLED',
    pricingSummary: {
      total: { value: '15.00', currency: 'EUR' },
      deliveryCost: { value: '4.5', currency: 'EUR' },
    },
    paymentSummary: {
      payments: [{ paymentStatus: 'PENDING' }, { paymentDate: '2026-11-01T10:20:00+01:00' }],
    },
    fulfillmentStartInstructions: [
      {
        shippingStep: {
          shippingServiceCode: 'FR_ColissimoSuivi',
          shipTo: raw.fulfillmentStartInstructions[0].shippingStep.shipTo,
        },
      },
    ],
    lineItems: [
      {
        ...raw.lineItems[0],
        deliveryCost: { shippingCost: { value: '4.5', currency: 'EUR' } },
        ebayCollectAndRemitTaxes: [
          { taxType: 'VAT', amount: { value: '2.1', currency: 'EUR' }, collectionMethod: 'NET' },
          { taxType: 'GST', amount: { value: '1', currency: 'EUR' } },
        ],
      },
    ],
  };
};

const ebayRefund = (override: Record<string, unknown> = {}) => ({
  refundId: 'secret-refund-id',
  refundReferenceId: 'secret-refund-reference',
  amount: { value: '5.5', currency: 'EUR' },
  refundDate: '2026-11-05T09:00:00+01:00',
  refundStatus: 'REFUNDED',
  ...override,
});

// Order carrying refunds in its payment summary.
const refundedOrder = (refunds: unknown[] = [ebayRefund()]) => ({
  ...ebayOrderDetail(),
  paymentSummary: { refunds },
});

// eBay Amount converted by eBay: `value` in `currency`, the original in `convertedFrom*`.
const convertedAmount = (
  value: string,
  currency: string,
  convertedFromValue: string,
  convertedFromCurrency: string,
) => ({ value, currency, convertedFromValue, convertedFromCurrency });

// Raw amount in GBP only (no EUR value at all), for an EUR order.
const GBP_ONLY = { value: '5.50', currency: 'GBP' };

type AmountBody = {
  deliveryCost: unknown;
  items: { lineTotal: unknown; deliveryCost: unknown; ebayCollectedTaxes: { amount: unknown }[] }[];
};

// Billed order with one amount replaced, and where the gateway exposes that amount.
const AMOUNT_CASES: [
  string,
  (amount: unknown) => Record<string, unknown>,
  (body: AmountBody) => unknown,
][] = [
  [
    'a line total',
    (amount) => {
      const raw = billedOrder();
      return { ...raw, lineItems: [{ ...raw.lineItems[0], lineItemCost: amount }] };
    },
    (body) => body.items[0].lineTotal,
  ],
  [
    'the order delivery cost',
    (amount) => {
      const raw = billedOrder();
      return { ...raw, pricingSummary: { ...raw.pricingSummary, deliveryCost: amount } };
    },
    (body) => body.deliveryCost,
  ],
  [
    'a line delivery cost',
    (amount) => {
      const raw = billedOrder();
      return {
        ...raw,
        lineItems: [{ ...raw.lineItems[0], deliveryCost: { shippingCost: amount } }],
      };
    },
    (body) => body.items[0].deliveryCost,
  ],
  [
    'a tax',
    (amount) => {
      const raw = billedOrder();
      return {
        ...raw,
        lineItems: [
          {
            ...raw.lineItems[0],
            ebayCollectAndRemitTaxes: [{ taxType: 'VAT', amount, collectionMethod: 'NET' }],
          },
        ],
      };
    },
    (body) => body.items[0].ebayCollectedTaxes[0].amount,
  ],
];

const httpError = (
  status: number,
  data: unknown = { errors: [{ errorId: 1, message: 'secret-ebay-message' }] },
) => {
  const requestConfig = {
    method: 'get',
    url: 'https://api.sandbox.ebay.com/sell/fulfillment/v1/order',
    headers: new AxiosHeaders({ Authorization: 'Bearer access-token' }),
  } as InternalAxiosRequestConfig;
  return new AxiosError(
    'failed',
    'ERR_BAD_RESPONSE',
    requestConfig,
    {},
    {
      status,
      statusText: '',
      headers: {},
      config: requestConfig,
      data,
    },
  );
};

const INVALID_ORDER_ID_BODY = { errors: [{ errorId: 32100, message: 'secret-ebay-message' }] };

/** Real order service and eBay layer in the real app; only the stores and the HTTP layer are fake. */
const setup = (account: Account | null) => {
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
      config: EBAY_CONFIG,
      tokenStore,
      accountStore,
      request: ebayRequest,
    }),
  });
  const testLogger = makeTestLogger();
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
        stateSigner: createOAuthStateSigner('orders-test-state-secret-0123456789abcdef'),
        marketplaceId: 'EBAY_FR',
      }),
      listingService: new ListingService({ ebay, idempotency }),
      orderService: new OrderService({ ebay, idempotency }),
      feedbackService: { listFeedback: jest.fn() },
    },
    http: HTTP,
    logSerializer: toLogSafe,
    logger: testLogger.logger,
  });
  return { app, ebayRequest, testLogger, tokenStore, idempotencyStore, accountStore };
};

/** Consumer-facing page of orders: GET /accounts/:id/orders. */
class OrdersPage {
  readonly ebayRequest: ReturnType<typeof setup>['ebayRequest'];
  private readonly app: ReturnType<typeof setup>['app'];

  constructor(account: Account | null = connectedAccount()) {
    const { app, ebayRequest } = setup(account);
    this.app = app;
    this.ebayRequest = ebayRequest;
  }

  /** eBay answers with `orderCount` orders out of `total`. */
  ebayAnswers(orderCount: number, total = orderCount) {
    const orders = Array.from({ length: orderCount }, (_, i) => ebayOrder(i + 1));
    this.ebayRequest.get.mockImplementation(answerOrdersAndIdentity({ orders, total }));
  }

  /** eBay answers with exactly these raw orders. */
  ebayAnswersOrders(orders: unknown[], total = orders.length) {
    this.ebayRequest.get.mockImplementation(answerOrdersAndIdentity({ orders, total }));
  }

  get(query = '', id = ACCOUNT_ID) {
    return request(this.app).get(`/accounts/${id}/orders${query}`).set(AUTH);
  }

  /** Query params of the first call to eBay. */
  get ebayParams(): Record<string, unknown> {
    return this.ebayRequest.get.mock.calls[0][1].params;
  }
}

describe('GET /accounts/:id/orders', () => {
  describe('orders', () => {
    it('should return the 2 orders in the Order format with the default page', async () => {
      // Given
      const page = new OrdersPage();
      page.ebayAnswers(2);

      // When
      const res = await page.get();

      // Then
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ items: [order(1), order(2)], page: 1, pageSize: 25, total: 2 });
    });

    it('should return an empty page when there is no order', async () => {
      // Given
      const page = new OrdersPage();
      page.ebayRequest.get.mockResolvedValue({ data: { total: 0 } });

      // When
      const res = await page.get();

      // Then
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ items: [], page: 1, pageSize: 25, total: 0 });
    });

    it('should accept a sellerId that differs from the username only by case', async () => {
      // Given
      const page = new OrdersPage();
      page.ebayAnswersOrders([{ ...ebayOrder(1), sellerId: SELLER.toUpperCase() }], 1);

      // When
      const res = await page.get();

      // Then
      expect(res.status).toBe(200);
      expect(res.body.items).toEqual([order(1)]);
    });

    it.each([
      ['18.5', '18.50'],
      ['14', '14.00'],
    ])('should normalize the amounts %s to %s', async (sent, expected) => {
      // Given
      const page = new OrdersPage();
      const raw = ebayOrder(1);
      page.ebayAnswersOrders([
        {
          ...raw,
          pricingSummary: { total: { value: sent, currency: 'EUR' } },
          lineItems: [{ ...raw.lineItems[0], lineItemCost: { value: sent, currency: 'EUR' } }],
        },
      ]);

      // When
      const res = await page.get();

      // Then
      expect(res.status).toBe(200);
      expect(res.body.items[0].total.amount).toBe(expected);
      expect(res.body.items[0].items[0].lineTotal.amount).toBe(expected);
    });

    it.each([
      ['total', '1.234'],
      ['lineTotal', 'abc'],
      ['total', ''],
      ['total', '-1.50'],
    ])('should answer 502 EBAY_API_ERROR for an invalid %s %s', async (field, sent) => {
      // Given
      const page = new OrdersPage();
      const raw = ebayOrder(1);
      const bad = { value: sent, currency: 'EUR' };
      page.ebayAnswersOrders([
        field === 'total'
          ? { ...raw, pricingSummary: { total: bad } }
          : { ...raw, lineItems: [{ ...raw.lineItems[0], lineItemCost: bad }] },
      ]);

      // When
      const res = await page.get();

      // Then
      expect(res.status).toBe(502);
      expect(res.body.error.code).toBe('EBAY_API_ERROR');
    });

    it('should not expose the buyer name nor any address', async () => {
      // Given
      const page = new OrdersPage();
      page.ebayAnswers(2);

      // When
      const res = await page.get();

      // Then
      for (const value of PERSONAL) expect(res.text).not.toContain(value);
    });

    it('should not expose the refunds of the detail', async () => {
      // Given
      const page = new OrdersPage();
      page.ebayAnswersOrders([refundedOrder()]);

      // When
      const res = await page.get();

      // Then
      expect(res.status).toBe(200);
      expect(Object.keys(res.body.items[0])).not.toContain('refunds');
      expect(Object.keys(res.body.items[0])).not.toContain('refundedTotal');
    });

    it('should not expose the billing fields of the detail', async () => {
      // Given
      const page = new OrdersPage();
      page.ebayAnswersOrders([billedOrder()]);

      // When
      const res = await page.get();

      // Then
      expect(res.status).toBe(200);
      expect(Object.keys(res.body.items[0]).sort()).toEqual(Object.keys(order(1)).sort());
      expect(Object.keys(res.body.items[0].items[0])).not.toContain('ebayCollectedTaxes');
      expect(Object.keys(res.body.items[0].buyer)).toEqual(['username']);
      for (const value of ['Dupont SARL', '0605060708', 'FR_ColissimoSuivi']) {
        expect(res.text).not.toContain(value);
      }
    });
  });

  describe('seller check', () => {
    const { sellerId: _sellerId, ...withoutSeller } = ebayOrder(2);

    it.each([
      ['another seller', { ...ebayOrder(2), sellerId: 'someone_else' }],
      ['no seller', withoutSeller],
    ])(
      'should reject the whole page with 502 EBAY_API_ERROR when an order has %s',
      async (_label, foreign) => {
        // Given
        const page = new OrdersPage();
        page.ebayAnswersOrders([ebayOrder(1), foreign], 2);

        // When
        const res = await page.get();

        // Then
        expect(res.status).toBe(502);
        expect(res.body.error.code).toBe('EBAY_API_ERROR');
        for (const value of [...PERSONAL, 'buyer_1', 'buyer_2', ebayOrder(1).orderId]) {
          expect(res.text).not.toContain(value);
        }
      },
    );
  });

  describe('filters and pagination', () => {
    it.each([
      ['status=to_ship', 'orderfulfillmentstatus:{NOT_STARTED|IN_PROGRESS}'],
      ['status=shipped', 'orderfulfillmentstatus:{FULFILLED|IN_PROGRESS}'],
      ['since=2026-11-01T00:00:00Z', 'creationdate:[2026-11-01T00:00:00.000Z..]'],
    ])('should send the eBay filter for ?%s', async (query, filter) => {
      // Given
      const page = new OrdersPage();
      page.ebayAnswers(0);

      // When
      await page.get(`?${query}`);

      // Then
      expect(page.ebayParams.filter).toBe(filter);
    });

    it.each(['to_ship', 'shipped'])(
      'should send an orderfulfillmentstatus filter eBay accepts for ?status=%s',
      async (status) => {
        // Given
        // eBay getOrders accepts only these two orderfulfillmentstatus combinations (else 400, errorId 30800).
        const accepted = [
          'orderfulfillmentstatus:{NOT_STARTED|IN_PROGRESS}',
          'orderfulfillmentstatus:{FULFILLED|IN_PROGRESS}',
        ];
        const page = new OrdersPage();
        page.ebayAnswers(0);

        // When
        await page.get(`?status=${status}`);

        // Then
        expect(accepted).toContain(page.ebayParams.filter);
      },
    );

    it('should send offset 20 and limit 10 for page 3 of size 10', async () => {
      // Given
      const page = new OrdersPage();
      page.ebayAnswers(0, 25);

      // When
      const res = await page.get('?page=3&pageSize=10');

      // Then
      expect(res.body).toEqual({ items: [], page: 3, pageSize: 10, total: 25 });
      expect(page.ebayParams).toMatchObject({ offset: 20, limit: 10 });
    });
  });

  describe('invalid query', () => {
    it.each(['status=foo', 'since=hier', 'since=2999-01-01T00:00:00Z', 'pageSize=0'])(
      'should answer 400 VALIDATION_ERROR for ?%s, without calling eBay',
      async (query) => {
        // Given
        const page = new OrdersPage();

        // When
        const res = await page.get(`?${query}`);

        // Then
        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe('VALIDATION_ERROR');
        expect(page.ebayRequest.get).not.toHaveBeenCalled();
      },
    );
  });

  describe('modifiedSince filter', () => {
    const NOW = Date.parse('2026-12-27T12:00:00.000Z');
    const DAY_MS = 24 * 60 * 60 * 1000;
    const RECENT = '2026-12-15T00:00:00Z';
    const at = (time: number) => new Date(time).toISOString();

    beforeEach(() => {
      jest.spyOn(Date, 'now').mockReturnValue(NOW);
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it.each([
      [
        'alone, its offset converted to UTC',
        'modifiedSince=2026-12-15T01:00:00%2B01:00',
        'lastmodifieddate:[2026-12-15T00:00:00.000Z..]',
      ],
      [
        'with status=shipped',
        `modifiedSince=${RECENT}&status=shipped`,
        'lastmodifieddate:[2026-12-15T00:00:00.000Z..],orderfulfillmentstatus:{FULFILLED|IN_PROGRESS}',
      ],
    ])('should send the lastmodifieddate filter %s', async (_label, query, filter) => {
      // Given
      const page = new OrdersPage();
      page.ebayAnswers(0);

      // When
      await page.get(`?${query}`);

      // Then
      expect(page.ebayParams.filter).toBe(filter);
    });

    it('should keep status=to_ship, pagination and include=details with modifiedSince', async () => {
      // Given
      const page = new OrdersPage();
      page.ebayAnswersOrders([ebayOrderDetail()], 25);

      // When
      const res = await page.get(
        `?include=details&status=to_ship&modifiedSince=${RECENT}&page=3&pageSize=10`,
      );

      // Then
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ page: 3, pageSize: 10, total: 25 });
      expect(res.body.items[0]).toHaveProperty('shipTo');
      expect(page.ebayParams).toMatchObject({
        filter:
          'lastmodifieddate:[2026-12-15T00:00:00.000Z..],orderfulfillmentstatus:{NOT_STARTED|IN_PROGRESS}',
        offset: 20,
        limit: 10,
      });
    });

    it('should accept a modifiedSince exactly 90 days back', async () => {
      // Given
      const page = new OrdersPage();
      page.ebayAnswers(0);

      // When
      const res = await page.get(`?modifiedSince=${at(NOW - 90 * DAY_MS)}`);

      // Then
      expect(res.status).toBe(200);
      expect(page.ebayParams.filter).toBe(`lastmodifieddate:[${at(NOW - 90 * DAY_MS)}..]`);
    });

    it.each([
      ['not an ISO 8601 date', 'modifiedSince=yesterday'],
      ['in the future', `modifiedSince=${at(NOW + 1000)}`],
      ['1 ms beyond 90 days', `modifiedSince=${at(NOW - 90 * DAY_MS - 1)}`],
      ['sent together with since', `modifiedSince=${RECENT}&since=${RECENT}`],
    ])(
      'should answer 400 VALIDATION_ERROR for a modifiedSince %s, without calling eBay',
      async (_label, query) => {
        // Given
        const page = new OrdersPage();

        // When
        const res = await page.get(`?${query}`);

        // Then
        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe('VALIDATION_ERROR');
        expect(page.ebayRequest.get).not.toHaveBeenCalled();
      },
    );
  });

  describe('account', () => {
    it('should answer 409 EBAY_AUTH_REQUIRED, without calling eBay, when the account lacks the fulfillment scope', async () => {
      // Given
      const page = new OrdersPage(connectedAccount('CONNECTED', ['scope/a']));

      // When
      const res = await page.get();

      // Then
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('EBAY_AUTH_REQUIRED');
      expect(page.ebayRequest.get).not.toHaveBeenCalled();
    });

    it.each([
      ['a non-UUID id', connectedAccount(), 'not-a-uuid'],
      ['an unknown id', null, ACCOUNT_ID],
    ])('should answer 404 NOT_FOUND for %s, without calling eBay', async (_label, account, id) => {
      // Given
      const page = new OrdersPage(account);

      // When
      const res = await page.get('', id);

      // Then
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('NOT_FOUND');
      expect(page.ebayRequest.get).not.toHaveBeenCalled();
    });

    it.each(['PENDING', 'NEEDS_REAUTH'] as const)(
      'should answer 409 EBAY_AUTH_REQUIRED for a %s account, without calling eBay',
      async (status) => {
        // Given
        const page = new OrdersPage(connectedAccount(status));

        // When
        const res = await page.get();

        // Then
        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe('EBAY_AUTH_REQUIRED');
        expect(page.ebayRequest.get).not.toHaveBeenCalled();
      },
    );
  });

  describe('eBay errors', () => {
    it.each([
      [500, 502, 'EBAY_API_ERROR'],
      [429, 429, 'EBAY_RATE_LIMIT'],
    ])('should answer a stable error for an eBay %s', async (ebayStatus, status, code) => {
      // Given
      const page = new OrdersPage();
      page.ebayRequest.get.mockRejectedValue(httpError(ebayStatus));

      // When
      const res = await page.get();

      // Then
      expect(res.status).toBe(status);
      expect(res.body.error.code).toBe(code);
      expect(res.text).not.toContain('secret-ebay');
    });
  });
});

const SECOND_ORDER_ID = '27-12345-67891';
const ORDERS_URL = 'https://api.sandbox.ebay.com/sell/fulfillment/v1/order';

// Raw details orders as eBay sends them in one getOrders page: a shipped billed one and a NOT_STARTED one.
const rawDetailedPage = () => [billedOrder(), { ...ebayOrderDetail(), orderId: SECOND_ORDER_ID }];

const billedDetails = () => ({
  ...orderDetails(),
  status: 'SHIPPED',
  deliveryCost: { amount: '4.50', currency: 'EUR' },
  paidAt: '2026-11-01T09:20:00.000Z',
  shippedAt: null,
  shippingService: 'FR_ColissimoSuivi',
  items: [
    {
      ...order(1).items[0],
      discountedLineTotal: order(1).items[0].lineTotal,
      deliveryCost: { amount: '4.50', currency: 'EUR' },
      ebayCollectedTaxes: [
        { type: 'VAT', amount: { amount: '2.10', currency: 'EUR' }, method: 'NET' },
        { type: 'GST', amount: { amount: '1.00', currency: 'EUR' }, method: null },
      ],
    },
  ],
});

describe('GET /accounts/:id/orders?include=details', () => {
  const calledUrls = (page: OrdersPage): string[] =>
    page.ebayRequest.get.mock.calls.map(([url]: [string]) => url);

  describe('items', () => {
    it('should return each order in the OrderDetails format from the single getOrders call', async () => {
      // Given
      const page = new OrdersPage();
      page.ebayAnswersOrders(rawDetailedPage(), 2);

      // When
      const res = await page.get('?include=details');

      // Then
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        items: [billedDetails(), { ...orderDetails(), id: SECOND_ORDER_ID }],
        page: 1,
        pageSize: 25,
        total: 2,
      });
    });

    it('should call getOrders once with the usual params and the identity once, never getOrder nor getShippingFulfillments', async () => {
      // Given
      const page = new OrdersPage();
      page.ebayAnswersOrders(rawDetailedPage(), 2);
      const plain = new OrdersPage();
      plain.ebayAnswersOrders(rawDetailedPage(), 2);
      await plain.get('?status=shipped&page=2&pageSize=10');

      // When
      await page.get('?include=details&status=shipped&page=2&pageSize=10');

      // Then
      expect(calledUrls(page)).toEqual([ORDERS_URL, IDENTITY_URL]);
      expect(page.ebayParams).toEqual(plain.ebayParams);
    });

    it('should answer a null shippedAt for a FULFILLED order', async () => {
      // Given
      const page = new OrdersPage();
      page.ebayAnswersOrders([billedOrder()], 1);

      // When
      const res = await page.get('?include=details');

      // Then
      expect(res.body.items[0].status).toBe('SHIPPED');
      expect(res.body.items[0].shippedAt).toBeNull();
    });

    it('should not call the identity for an empty page', async () => {
      // Given
      const page = new OrdersPage();
      page.ebayAnswersOrders([], 0);

      // When
      const res = await page.get('?include=details');

      // Then
      expect(res.body).toEqual({ items: [], page: 1, pageSize: 25, total: 0 });
      expect(calledUrls(page)).toEqual([ORDERS_URL]);
    });

    it('should never expose a phone, a company name nor the shipTo email', async () => {
      // Given
      const page = new OrdersPage();
      page.ebayAnswersOrders(rawDetailedPage(), 2);

      // When
      const res = await page.get('?include=details');

      // Then
      for (const value of ['0605060708', '0601020304', 'Dupont SARL', 'marie.martin@example.com']) {
        expect(res.text).not.toContain(value);
      }
    });

    it('should leave the list without include free of detail fields', async () => {
      // Given
      const page = new OrdersPage();
      page.ebayAnswersOrders(rawDetailedPage(), 2);

      // When
      const res = await page.get();

      // Then
      for (const item of res.body.items) {
        expect(item).not.toHaveProperty('shipTo');
        expect(item).not.toHaveProperty('refunds');
        expect(item.buyer).toEqual({ username: 'buyer_1' });
      }
    });
  });

  describe('filters and pagination', () => {
    it('should combine status, since and pagination with include=details', async () => {
      // Given
      const page = new OrdersPage();
      page.ebayAnswersOrders(rawDetailedPage(), 25);

      // When
      const res = await page.get(
        '?include=details&status=to_ship&since=2026-11-01T00:00:00Z&page=3&pageSize=10',
      );

      // Then
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ page: 3, pageSize: 10, total: 25 });
      expect(res.body.items[0]).toHaveProperty('shipTo');
      expect(page.ebayParams).toMatchObject({
        filter:
          'creationdate:[2026-11-01T00:00:00.000Z..],orderfulfillmentstatus:{NOT_STARTED|IN_PROGRESS}',
        offset: 20,
        limit: 10,
      });
    });
  });

  describe('invalid detail data', () => {
    it.each([
      [
        'an unknown refund status',
        { paymentSummary: { refunds: [ebayRefund({ refundStatus: 'SOMETHING_NEW' })] } },
      ],
      [
        'a refund in another currency than the total and no value in the order currency',
        {
          paymentSummary: {
            refunds: [ebayRefund({ amount: convertedAmount('5.50', 'USD', '4.00', 'GBP') })],
          },
        },
      ],
      ['an invalid paymentDate', { paymentSummary: { payments: [{ paymentDate: 'yesterday' }] } }],
    ])(
      'should reject the whole page with 502 EBAY_API_ERROR when an order has %s',
      async (_label, override) => {
        // Given
        const page = new OrdersPage();
        page.ebayAnswersOrders(
          [
            { ...ebayOrderDetail(), orderId: SECOND_ORDER_ID },
            { ...billedOrder(), ...override },
          ],
          2,
        );

        // When
        const res = await page.get('?include=details');

        // Then
        expect(res.status).toBe(502);
        expect(res.body.error.code).toBe('EBAY_API_ERROR');
      },
    );
  });

  describe('seller check', () => {
    it('should accept a sellerId that differs from the username only by case', async () => {
      // Given
      const page = new OrdersPage();
      page.ebayAnswersOrders([{ ...ebayOrderDetail(), sellerId: SELLER.toUpperCase() }], 1);

      // When
      const res = await page.get('?include=details');

      // Then
      expect(res.status).toBe(200);
      expect(res.body.items[0]).toHaveProperty('shipTo');
    });
  });

  describe('invalid include', () => {
    it.each(['include=foo', 'include=', 'include=details&include=details', 'include=DETAILS'])(
      'should answer 400 VALIDATION_ERROR for ?%s, without calling eBay',
      async (query) => {
        // Given
        const page = new OrdersPage();

        // When
        const res = await page.get(`?${query}`);

        // Then
        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe('VALIDATION_ERROR');
        expect(page.ebayRequest.get).not.toHaveBeenCalled();
      },
    );
  });
});

/** Consumer-facing order detail: GET /accounts/:id/orders/:orderId. */
class OrderDetailsPage {
  readonly ebayRequest: ReturnType<typeof setup>['ebayRequest'];
  readonly testLogger: ReturnType<typeof setup>['testLogger'];
  private readonly app: ReturnType<typeof setup>['app'];

  constructor(account: Account | null = connectedAccount()) {
    const { app, ebayRequest, testLogger } = setup(account);
    this.app = app;
    this.ebayRequest = ebayRequest;
    this.testLogger = testLogger;
  }

  /** eBay answers the order `data`; getShippingFulfillments answers `fulfillments` (null: no array at all). */
  ebayAnswers(data: unknown, fulfillments: unknown[] | null = []) {
    this.ebayRequest.get.mockImplementation(async (url: string) =>
      url === SHIPPING_URL
        ? { data: fulfillments ? { fulfillments, total: fulfillments.length } : { total: 0 } }
        : answerOrdersAndIdentity(data)(url),
    );
  }

  /** URLs eBay was called on so far, in order. */
  get calledUrls(): string[] {
    return this.ebayRequest.get.mock.calls.map(([url]) => url);
  }

  get(orderId = ORDER_ID, id = ACCOUNT_ID) {
    return request(this.app).get(`/accounts/${id}/orders/${orderId}`).set(AUTH);
  }
}

describe('GET /accounts/:id/orders/:orderId', () => {
  describe('order', () => {
    it('should return the order in the OrderDetails format with its shipTo', async () => {
      // Given
      const page = new OrderDetailsPage();
      page.ebayAnswers(ebayOrderDetail());

      // When
      const res = await page.get();

      // Then
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ ...orderDetails(), shipments: [] });
      expect(page.ebayRequest.get.mock.calls[0][0]).toBe(
        `https://api.sandbox.ebay.com/sell/fulfillment/v1/order/${ORDER_ID}`,
      );
    });

    it('should normalize the amounts of the detail to two decimals', async () => {
      // Given
      const page = new OrderDetailsPage();
      const raw = ebayOrderDetail();
      page.ebayAnswers({
        ...raw,
        pricingSummary: { total: { value: '18.5', currency: 'EUR' } },
        lineItems: [{ ...raw.lineItems[0], lineItemCost: { value: '14', currency: 'EUR' } }],
      });

      // When
      const res = await page.get();

      // Then
      expect(res.status).toBe(200);
      expect(res.body.total.amount).toBe('18.50');
      expect(res.body.items[0].lineTotal.amount).toBe('14.00');
    });

    it.each([
      ['no fulfillmentStartInstructions', { fulfillmentStartInstructions: undefined }],
      ['a shipping step without shipTo', { fulfillmentStartInstructions: [{ shippingStep: {} }] }],
    ])('should answer shipTo null when eBay sends %s', async (_label, override) => {
      // Given
      const page = new OrderDetailsPage();
      page.ebayAnswers({ ...ebayOrderDetail(), ...override });

      // When
      const res = await page.get();

      // Then
      expect(res.status).toBe(200);
      expect(res.body.shipTo).toBeNull();
    });

    it('should answer null only for the shipTo fields eBay does not send', async () => {
      // Given
      const page = new OrderDetailsPage();
      page.ebayAnswers({
        ...ebayOrderDetail(),
        fulfillmentStartInstructions: [
          {
            shippingStep: {
              shipTo: {
                fullName: 'Marie Martin',
                contactAddress: {
                  addressLine1: '3 avenue Foch',
                  city: 'Lyon',
                  postalCode: '69006',
                  countryCode: 'FR',
                },
              },
            },
          },
        ],
      });

      // When
      const res = await page.get();

      // Then
      expect(res.status).toBe(200);
      expect(res.body.shipTo).toEqual({
        fullName: 'Marie Martin',
        addressLine1: '3 avenue Foch',
        addressLine2: null,
        city: 'Lyon',
        postalCode: '69006',
        stateOrProvince: null,
        countryCode: 'FR',
      });
    });

    it.each([
      ['no contactAddress', { fullName: 'Marie Martin' }, { fullName: 'Marie Martin' }],
      ['an empty shipTo', {}, {}],
      ['no fullName', { contactAddress: { city: 'Lyon' } }, { city: 'Lyon' }],
    ])(
      'should answer a shipTo object with null fields when eBay sends %s',
      async (_label, shipTo, expected) => {
        // Given
        const page = new OrderDetailsPage();
        page.ebayAnswers({
          ...ebayOrderDetail(),
          fulfillmentStartInstructions: [{ shippingStep: { shipTo } }],
        });

        // When
        const res = await page.get();

        // Then
        expect(res.status).toBe(200);
        expect(res.body.shipTo).toEqual({
          fullName: null,
          addressLine1: null,
          addressLine2: null,
          city: null,
          postalCode: null,
          stateOrProvince: null,
          countryCode: null,
          ...expected,
        });
      },
    );

    it('should never expose a phone number, a company name nor the shipTo email', async () => {
      // Given
      const page = new OrderDetailsPage();
      page.ebayAnswers(ebayOrderDetail());

      // When
      const res = await page.get();

      // Then
      expect(res.status).toBe(200);
      for (const value of ['0601020304', '0605060708', 'Dupont SARL', 'marie.martin@example.com']) {
        expect(res.text).not.toContain(value);
      }
    });
  });

  describe('billing fields', () => {
    it('should expose the buyer email, name and address, the costs, the dates and the taxes', async () => {
      // Given
      const page = new OrderDetailsPage();
      page.ebayAnswers(billedOrder(), [
        { fulfillmentId: 'F1', shippedDate: '2026-11-03T08:00:00.000Z' },
        { fulfillmentId: 'F2', shippedDate: '2026-11-04T09:30:00.000Z' },
        { fulfillmentId: 'F3' },
      ]);

      // When
      const res = await page.get();

      // Then
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        ...orderDetails(),
        shipments: [
          { carrier: null, trackingNumber: null, shippedAt: '2026-11-03T08:00:00.000Z' },
          { carrier: null, trackingNumber: null, shippedAt: '2026-11-04T09:30:00.000Z' },
          { carrier: null, trackingNumber: null, shippedAt: null },
        ],
        status: 'SHIPPED',
        deliveryCost: { amount: '4.50', currency: 'EUR' },
        paidAt: '2026-11-01T09:20:00.000Z',
        shippedAt: '2026-11-04T09:30:00.000Z',
        shippingService: 'FR_ColissimoSuivi',
        items: [
          {
            ...order(1).items[0],
            discountedLineTotal: order(1).items[0].lineTotal,
            deliveryCost: { amount: '4.50', currency: 'EUR' },
            ebayCollectedTaxes: [
              { type: 'VAT', amount: { amount: '2.10', currency: 'EUR' }, method: 'NET' },
              { type: 'GST', amount: { amount: '1.00', currency: 'EUR' }, method: null },
            ],
          },
        ],
      });
    });

    it('should return the buyer address and the shipTo as they are when their countries differ', async () => {
      // Given
      const page = new OrderDetailsPage();
      const raw = ebayOrderDetail();
      page.ebayAnswers({
        ...raw,
        buyer: {
          ...raw.buyer,
          buyerRegistrationAddress: {
            ...raw.buyer.buyerRegistrationAddress,
            contactAddress: {
              ...raw.buyer.buyerRegistrationAddress.contactAddress,
              countryCode: 'BE',
            },
          },
        },
      });

      // When
      const res = await page.get();

      // Then
      expect(res.status).toBe(200);
      expect(res.body.buyer.address.countryCode).toBe('BE');
      expect(res.body.shipTo.countryCode).toBe('FR');
    });

    it.each([
      ['no contactAddress', { fullName: 'Jean Dupont', email: 'jean.dupont@example.com' }],
      ['no buyerRegistrationAddress', undefined],
    ])('should answer a null buyer address when eBay sends %s', async (_label, registration) => {
      // Given
      const page = new OrderDetailsPage();
      page.ebayAnswers({
        ...ebayOrderDetail(),
        buyer: { username: 'buyer_1', buyerRegistrationAddress: registration },
      });

      // When
      const res = await page.get();

      // Then
      expect(res.status).toBe(200);
      expect(res.body.buyer.address).toBeNull();
      expect(res.body.buyer.username).toBe('buyer_1');
    });

    it('should answer null for the buyer email and name eBay does not send', async () => {
      // Given
      const page = new OrderDetailsPage();
      page.ebayAnswers({
        ...ebayOrderDetail(),
        buyer: { username: 'buyer_1', buyerRegistrationAddress: {} },
      });

      // When
      const res = await page.get();

      // Then
      expect(res.status).toBe(200);
      expect(res.body.buyer).toMatchObject({ email: null, fullName: null, address: null });
    });
  });

  describe('refunds', () => {
    it('should answer no refund and a zero refundedTotal in the order currency when eBay sends none', async () => {
      // Given
      const page = new OrderDetailsPage();
      page.ebayAnswers(ebayOrderDetail());

      // When
      const res = await page.get();

      // Then
      expect(res.status).toBe(200);
      expect(res.body.refunds).toEqual([]);
      expect(res.body.refundedTotal).toEqual({ amount: '0.00', currency: 'EUR' });
    });

    it('should expose a partial refund with its amount, date and status but not its eBay ids', async () => {
      // Given
      const page = new OrderDetailsPage();
      page.ebayAnswers(refundedOrder());

      // When
      const res = await page.get();

      // Then
      expect(res.status).toBe(200);
      expect(res.body.refunds).toEqual([
        {
          amount: { amount: '5.50', currency: 'EUR' },
          date: '2026-11-05T08:00:00.000Z',
          status: 'REFUNDED',
        },
      ]);
      expect(res.body.refundedTotal).toEqual({ amount: '5.50', currency: 'EUR' });
      expect(res.text).not.toContain('secret-refund');
    });

    it('should sum only the REFUNDED refunds, in cents', async () => {
      // Given
      const page = new OrderDetailsPage();
      page.ebayAnswers(
        refundedOrder([
          ebayRefund({ amount: { value: '0.10', currency: 'EUR' } }),
          ebayRefund({ amount: { value: '0.20', currency: 'EUR' } }),
          ebayRefund({ amount: { value: '7.00', currency: 'EUR' }, refundStatus: 'PENDING' }),
          ebayRefund({ amount: { value: '3.00', currency: 'EUR' }, refundStatus: 'FAILED' }),
        ]),
      );

      // When
      const res = await page.get();

      // Then
      expect(res.status).toBe(200);
      expect(res.body.refunds.map((r: { status: string }) => r.status)).toEqual([
        'REFUNDED',
        'REFUNDED',
        'PENDING',
        'FAILED',
      ]);
      expect(res.body.refundedTotal).toEqual({ amount: '0.30', currency: 'EUR' });
    });

    it('should expose a refund converted by eBay in the order currency, and count it in refundedTotal', async () => {
      // Given
      const page = new OrderDetailsPage();
      page.ebayAnswers(
        refundedOrder([ebayRefund({ amount: convertedAmount('6.20', 'GBP', '7.30', 'EUR') })]),
      );

      // When
      const res = await page.get();

      // Then
      expect(res.status).toBe(200);
      expect(res.body.refunds[0].amount).toEqual({ amount: '7.30', currency: 'EUR' });
      expect(res.body.refundedTotal).toEqual({ amount: '7.30', currency: 'EUR' });
    });

    it('should use the value of a refund already in the order currency whatever it was converted from', async () => {
      // Given
      const page = new OrderDetailsPage();
      page.ebayAnswers(
        refundedOrder([ebayRefund({ amount: convertedAmount('7.30', 'EUR', '6.20', 'GBP') })]),
      );

      // When
      const res = await page.get();

      // Then
      expect(res.status).toBe(200);
      expect(res.body.refunds[0].amount).toEqual({ amount: '7.30', currency: 'EUR' });
      expect(res.body.refundedTotal).toEqual({ amount: '7.30', currency: 'EUR' });
    });

    it('should answer 502 EBAY_API_ERROR when a refund has no value in the order currency', async () => {
      // Given
      const page = new OrderDetailsPage();
      page.ebayAnswers(
        refundedOrder([ebayRefund({ amount: convertedAmount('5.50', 'USD', '4.00', 'GBP') })]),
      );

      // When
      const res = await page.get();

      // Then
      expect(res.status).toBe(502);
      expect(res.body.error.code).toBe('EBAY_API_ERROR');
    });

    it.each(AMOUNT_CASES)(
      'should expose %s in the order currency from convertedFromValue',
      async (_label, withAmount, read) => {
        // Given
        const page = new OrderDetailsPage();
        page.ebayAnswers(withAmount(convertedAmount('3.90', 'GBP', '4.5', 'EUR')));

        // When
        const res = await page.get();

        // Then
        expect(res.status).toBe(200);
        expect(read(res.body)).toEqual({ amount: '4.50', currency: 'EUR' });
      },
    );

    it.each(AMOUNT_CASES)(
      'should expose %s as eBay sends it when it has no value in the order currency',
      async (_label, withAmount, read) => {
        // Given
        const page = new OrderDetailsPage();
        page.ebayAnswers(withAmount(GBP_ONLY));

        // When
        const res = await page.get();

        // Then
        expect(res.status).toBe(200);
        expect(read(res.body)).toEqual({ amount: '5.50', currency: 'GBP' });
      },
    );

    it.each([
      ['an unknown status', { refundStatus: 'SOMETHING_NEW' }],
      ['no status', { refundStatus: undefined }],
      ['no amount', { amount: undefined }],
      ['no currency', { amount: { value: '5.50' } }],
      ['no date', { refundDate: undefined }],
      ['an invalid amount', { amount: { value: '1.234', currency: 'EUR' } }],
      ['an invalid date', { refundDate: 'yesterday' }],
      ['a currency different from the order', { amount: { value: '5.50', currency: 'USD' } }],
    ])('should answer 502 EBAY_API_ERROR when a refund has %s', async (_label, override) => {
      // Given
      const page = new OrderDetailsPage();
      page.ebayAnswers(refundedOrder([ebayRefund(override)]));

      // When
      const res = await page.get();

      // Then
      expect(res.status).toBe(502);
      expect(res.body.error.code).toBe('EBAY_API_ERROR');
    });
  });

  describe('shipped date', () => {
    it('should call getShippingFulfillments for the order once the seller is checked', async () => {
      // Given
      const page = new OrderDetailsPage();
      page.ebayAnswers(billedOrder(), [
        { fulfillmentId: 'F1', shippedDate: '2026-11-03T08:00:00.000Z' },
      ]);

      // When
      await page.get();

      // Then
      expect(page.calledUrls).toEqual([
        `https://api.sandbox.ebay.com/sell/fulfillment/v1/order/${ORDER_ID}`,
        IDENTITY_URL,
        SHIPPING_URL,
      ]);
    });

    it('should not call getShippingFulfillments when the order is NOT_STARTED', async () => {
      // Given
      const page = new OrderDetailsPage();
      page.ebayAnswers(ebayOrderDetail());

      // When
      const res = await page.get();

      // Then
      expect(res.status).toBe(200);
      expect(res.body.shippedAt).toBeNull();
      expect(page.calledUrls).not.toContain(SHIPPING_URL);
    });

    it('should not call getShippingFulfillments for the order of another seller', async () => {
      // Given
      const page = new OrderDetailsPage();
      page.ebayAnswers({ ...billedOrder(), sellerId: 'someone_else' });

      // When
      const res = await page.get();

      // Then
      expect(res.status).toBe(404);
      expect(page.calledUrls).not.toContain(SHIPPING_URL);
    });

    it.each([
      ['no fulfillment', []],
      ['fulfillments without shippedDate', [{ fulfillmentId: 'F1' }]],
      ['no fulfillments array', null],
    ])('should answer a null shippedAt when eBay sends %s', async (_label, fulfillments) => {
      // Given
      const page = new OrderDetailsPage();
      page.ebayAnswers(billedOrder(), fulfillments);

      // When
      const res = await page.get();

      // Then
      expect(res.status).toBe(200);
      expect(res.body.shippedAt).toBeNull();
    });

    it('should answer 502 EBAY_API_ERROR when getShippingFulfillments fails with a 5xx', async () => {
      // Given
      const page = new OrderDetailsPage();
      page.ebayAnswers(billedOrder());
      page.ebayRequest.get.mockImplementation(async (url: string) => {
        if (url === SHIPPING_URL) throw httpError(500);
        return answerOrdersAndIdentity(billedOrder())(url);
      });

      // When
      const res = await page.get();

      // Then
      expect(res.status).toBe(502);
      expect(res.body.error.code).toBe('EBAY_API_ERROR');
    });
  });

  describe('shipments', () => {
    it('should list each fulfillment with its carrier, tracking number and date, in eBay order', async () => {
      // Given
      const page = new OrderDetailsPage();
      page.ebayAnswers(billedOrder(), [
        {
          fulfillmentId: 'F1',
          shippingCarrierCode: 'Colissimo',
          shipmentTrackingNumber: '6A12345',
          shippedDate: '2026-11-03T08:00:00.000Z',
        },
        {
          fulfillmentId: 'F2',
          shippingCarrierCode: 'DHL',
          shipmentTrackingNumber: '99887',
          shippedDate: '2026-11-04T09:30:00.000Z',
        },
      ]);

      // When
      const res = await page.get();

      // Then
      expect(res.status).toBe(200);
      expect(res.body.shipments).toEqual([
        { carrier: 'Colissimo', trackingNumber: '6A12345', shippedAt: '2026-11-03T08:00:00.000Z' },
        { carrier: 'DHL', trackingNumber: '99887', shippedAt: '2026-11-04T09:30:00.000Z' },
      ]);
      expect(res.body.shippedAt).toBe('2026-11-04T09:30:00.000Z');
    });

    it('should answer a null trackingNumber for a shipment without a number', async () => {
      // Given
      const page = new OrderDetailsPage();
      page.ebayAnswers(billedOrder(), [
        {
          fulfillmentId: 'F1',
          shippingCarrierCode: 'DHL',
          shippedDate: '2026-11-03T08:00:00.000Z',
        },
      ]);

      // When
      const res = await page.get();

      // Then
      expect(res.body.shipments).toEqual([
        { carrier: 'DHL', trackingNumber: null, shippedAt: '2026-11-03T08:00:00.000Z' },
      ]);
    });

    it.each([
      ['no fulfillment', []],
      ['no fulfillments array', null],
    ])('should answer an empty list when eBay sends %s', async (_label, fulfillments) => {
      // Given
      const page = new OrderDetailsPage();
      page.ebayAnswers(billedOrder(), fulfillments);

      // When
      const res = await page.get();

      // Then
      expect(res.status).toBe(200);
      expect(res.body.shipments).toEqual([]);
    });

    it('should answer an empty list without calling getShippingFulfillments when the order is NOT_STARTED', async () => {
      // Given
      const page = new OrderDetailsPage();
      page.ebayAnswers(ebayOrderDetail());

      // When
      const res = await page.get();

      // Then
      expect(res.body.shipments).toEqual([]);
      expect(page.calledUrls).not.toContain(SHIPPING_URL);
    });

    it('should answer 502 EBAY_API_ERROR when a shipment date is invalid', async () => {
      // Given
      const page = new OrderDetailsPage();
      page.ebayAnswers(billedOrder(), [
        { fulfillmentId: 'F1', shippingCarrierCode: 'DHL', shippedDate: 'yesterday' },
      ]);

      // When
      const res = await page.get();

      // Then
      expect(res.status).toBe(502);
      expect(res.body.error.code).toBe('EBAY_API_ERROR');
    });
  });

  describe('invalid billing data', () => {
    const lineWith = (override: Record<string, unknown>) => ({
      lineItems: [{ ...billedOrder().lineItems[0], ...override }],
    });

    it.each([
      ['an invalid paymentDate', { paymentSummary: { payments: [{ paymentDate: 'yesterday' }] } }],
      [
        'a negative order deliveryCost',
        {
          pricingSummary: {
            total: { value: '15.00', currency: 'EUR' },
            deliveryCost: { value: '-1', currency: 'EUR' },
          },
        },
      ],
      [
        'an order deliveryCost with 3 decimals',
        {
          pricingSummary: {
            total: { value: '15.00', currency: 'EUR' },
            deliveryCost: { value: '1.234', currency: 'EUR' },
          },
        },
      ],
      [
        'a negative line deliveryCost',
        lineWith({ deliveryCost: { shippingCost: { value: '-1', currency: 'EUR' } } }),
      ],
      [
        'a line deliveryCost with 3 decimals',
        lineWith({ deliveryCost: { shippingCost: { value: '1.234', currency: 'EUR' } } }),
      ],
      [
        'a tax without taxType',
        lineWith({ ebayCollectAndRemitTaxes: [{ amount: { value: '2.10', currency: 'EUR' } }] }),
      ],
      ['a tax without amount', lineWith({ ebayCollectAndRemitTaxes: [{ taxType: 'VAT' }] })],
      [
        'a tax with an invalid amount',
        lineWith({
          ebayCollectAndRemitTaxes: [
            { taxType: 'VAT', amount: { value: '1.234', currency: 'EUR' } },
          ],
        }),
      ],
    ])('should answer 502 EBAY_API_ERROR when eBay sends %s', async (_label, override) => {
      // Given
      const page = new OrderDetailsPage();
      page.ebayAnswers({ ...billedOrder(), ...override }, [{ fulfillmentId: 'F1' }]);

      // When
      const res = await page.get();

      // Then
      expect(res.status).toBe(502);
      expect(res.body.error.code).toBe('EBAY_API_ERROR');
    });

    it('should answer 502 EBAY_API_ERROR when eBay sends an invalid shippedDate', async () => {
      // Given
      const page = new OrderDetailsPage();
      page.ebayAnswers(billedOrder(), [{ fulfillmentId: 'F1', shippedDate: 'not-a-date' }]);

      // When
      const res = await page.get();

      // Then
      expect(res.status).toBe(502);
      expect(res.body.error.code).toBe('EBAY_API_ERROR');
    });
  });

  describe('seller check', () => {
    it('should answer 200 when the sellerId differs from the username only by case', async () => {
      // Given
      const page = new OrderDetailsPage();
      page.ebayAnswers({ ...ebayOrderDetail(), sellerId: SELLER.toUpperCase() });

      // When
      const res = await page.get();

      // Then
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ ...orderDetails(), shipments: [] });
    });

    it.each([
      ['another seller', { sellerId: 'someone_else' }],
      ['no seller', { sellerId: undefined }],
    ])(
      'should answer 404 NOT_FOUND without any order data when the order has %s',
      async (_label, override) => {
        // Given
        const page = new OrderDetailsPage();
        page.ebayAnswers({ ...ebayOrderDetail(), ...override });

        // When
        const res = await page.get();

        // Then
        expect(res.status).toBe(404);
        expect(res.body.error.code).toBe('NOT_FOUND');
        for (const value of [
          ...PERSONAL,
          'Marie Martin',
          '3 avenue Foch',
          'buyer_1',
          ORDER_ID,
          '15.00',
        ]) {
          expect(res.text).not.toContain(value);
        }
      },
    );
  });

  describe('orderId', () => {
    it.each([
      'abc',
      '1234',
      '27-12345-6789x',
      '12345678-1',
      '1234567890-',
      '1234567890-12x',
      LEGACY_ORDER_ID,
    ])(
      'should answer 404 NOT_FOUND for the malformed id %s, without calling eBay',
      async (orderId) => {
        // Given
        const page = new OrderDetailsPage();

        // When
        const res = await page.get(orderId);

        // Then
        expect(res.status).toBe(404);
        expect(res.body.error.code).toBe('NOT_FOUND');
        expect(page.ebayRequest.get).not.toHaveBeenCalled();
      },
    );

    it('should answer 404 NOT_FOUND when eBay does not know the order', async () => {
      // Given
      const page = new OrderDetailsPage();
      page.ebayRequest.get.mockRejectedValue(httpError(404));

      // When
      const res = await page.get();

      // Then
      expect(page.ebayRequest.get).toHaveBeenCalledTimes(1);
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('NOT_FOUND');
    });
  });

  describe('account', () => {
    it('should answer 409 EBAY_AUTH_REQUIRED, without calling eBay, when the account lacks the fulfillment scope', async () => {
      // Given
      const page = new OrderDetailsPage(connectedAccount('CONNECTED', ['scope/a']));

      // When
      const res = await page.get();

      // Then
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('EBAY_AUTH_REQUIRED');
      expect(page.ebayRequest.get).not.toHaveBeenCalled();
    });

    it('should answer 404 NOT_FOUND for a non-UUID account id, without calling eBay', async () => {
      // Given
      const page = new OrderDetailsPage();

      // When
      const res = await page.get(ORDER_ID, 'not-a-uuid');

      // Then
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('NOT_FOUND');
      expect(page.ebayRequest.get).not.toHaveBeenCalled();
    });
  });

  describe('unexpected failure', () => {
    it('should answer 500 INTERNAL_ERROR, not NOT_FOUND, when the HTTP layer fails without a response', async () => {
      // Given
      const page = new OrderDetailsPage();
      page.ebayRequest.get.mockRejectedValue(new Error('socket closed'));

      // When
      const res = await page.get();

      // Then
      expect(res.status).toBe(500);
      expect(res.body.error.code).toBe('INTERNAL_ERROR');
    });
  });

  describe('eBay errors', () => {
    it('should answer 502 EBAY_API_ERROR for an eBay 5xx, and log neither the buyer name nor the address', async () => {
      // Given
      const page = new OrderDetailsPage();
      page.ebayRequest.get.mockRejectedValue(httpError(500, ebayOrderDetail()));

      // When
      const res = await page.get();

      // Then
      expect(res.status).toBe(502);
      expect(res.body.error.code).toBe('EBAY_API_ERROR');
      expect(page.testLogger.lines().filter((line) => line.level === 50)).toHaveLength(1);
      const output = page.testLogger.text();
      for (const value of ['Marie Martin', '3 avenue Foch', 'Jean Dupont', '12 rue des Lilas']) {
        expect(output).not.toContain(value);
      }
    });

    it('should answer 404 NOT_FOUND, without leaking the eBay message, for a 400 "Invalid order ID" (32100)', async () => {
      // Given
      const page = new OrderDetailsPage();
      page.ebayRequest.get.mockRejectedValue(httpError(400, INVALID_ORDER_ID_BODY));

      // When
      const res = await page.get();

      // Then
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('NOT_FOUND');
      expect(res.text).not.toContain('secret-ebay-message');
    });

    it.each([1, 32800])(
      'should still answer 502 EBAY_API_ERROR for a 400 with errorId %s',
      async (errorId) => {
        // Given
        const page = new OrderDetailsPage();
        page.ebayRequest.get.mockRejectedValue(
          httpError(400, { errors: [{ errorId, message: 'secret-ebay-message' }] }),
        );

        // When
        const res = await page.get();

        // Then
        expect(res.status).toBe(502);
        expect(res.body.error.code).toBe('EBAY_API_ERROR');
      },
    );
  });
});

// Discounted orders, invented amounts. eBay sends the discounts negative, only when there is one.
const eur = (value: string) => ({ value, currency: 'EUR' });
const euros = (amount: string) => ({ amount, currency: 'EUR' });

const discountLine = (n: number, override: Record<string, unknown>) => ({
  ...ebayOrder(n).lineItems[0],
  ...override,
});

// Delivery discount only, quantity 2: 34.60 + 8.40 - 3.25 = 39.75 = 34.60 + 5.15.
const deliveryDiscountOrder = () => ({
  ...ebayOrderDetail(),
  pricingSummary: {
    total: eur('39.75'),
    deliveryCost: eur('8.4'),
    deliveryDiscount: eur('-3.25'),
  },
  lineItems: [
    discountLine(1, {
      quantity: 2,
      lineItemCost: eur('34.6'),
      deliveryCost: { shippingCost: eur('5.15') },
    }),
  ],
});

// Price discount on the first line only: 52.35 - 6.60 + 7.20 = 52.95 = 33.40 + 12.35 + 4.10 + 3.10.
const priceDiscountOrder = () => ({
  ...ebayOrderDetail(),
  orderId: SECOND_ORDER_ID,
  pricingSummary: {
    total: eur('52.95'),
    deliveryCost: eur('7.2'),
    priceDiscount: eur('-6.6'),
  },
  lineItems: [
    discountLine(1, {
      lineItemCost: eur('40.0'),
      discountedLineItemCost: eur('33.4'),
      deliveryCost: { shippingCost: eur('4.1') },
    }),
    discountLine(2, {
      lineItemCost: eur('12.35'),
      deliveryCost: { shippingCost: eur('3.1') },
    }),
  ],
});

// Every amount converted by eBay, EUR being the original: 21.80 - 2.60 + 6.70 - 1.45 = 24.45.
const convertedDiscountOrder = () => ({
  ...ebayOrderDetail(),
  pricingSummary: {
    total: eur('24.45'),
    deliveryCost: convertedAmount('7.45', 'USD', '6.70', 'EUR'),
    priceDiscount: convertedAmount('-2.90', 'USD', '-2.60', 'EUR'),
    deliveryDiscount: convertedAmount('-1.61', 'USD', '-1.45', 'EUR'),
  },
  lineItems: [
    discountLine(1, {
      lineItemCost: convertedAmount('24.22', 'USD', '21.80', 'EUR'),
      discountedLineItemCost: convertedAmount('21.32', 'USD', '19.20', 'EUR'),
      deliveryCost: { shippingCost: convertedAmount('5.83', 'USD', '5.25', 'EUR') },
    }),
  ],
});

type DiscountedBody = {
  total: { amount: string };
  deliveryCost: { amount: string };
  priceDiscount: { amount: string };
  deliveryDiscount: { amount: string };
  items: {
    lineTotal: { amount: string };
    discountedLineTotal: { amount: string };
    deliveryCost: { amount: string };
  }[];
};

const cents = ({ amount }: { amount: string }) => Number(amount.replace('.', ''));
const sumOf = (amounts: { amount: string }[]) => amounts.reduce((sum, a) => sum + cents(a), 0);

/** The two ways of finding the total of an order back, in cents. */
const rebuiltTotals = (body: DiscountedBody) => [
  sumOf(body.items.map((item) => item.lineTotal)) -
    cents(body.priceDiscount) +
    cents(body.deliveryCost) -
    cents(body.deliveryDiscount),
  sumOf(body.items.map((item) => item.discountedLineTotal)) +
    sumOf(body.items.map((item) => item.deliveryCost)),
];

const deliveryDiscountAmounts = {
  total: euros('39.75'),
  deliveryCost: euros('8.40'),
  priceDiscount: euros('0.00'),
  deliveryDiscount: euros('3.25'),
  items: [
    {
      quantity: 2,
      lineTotal: euros('34.60'),
      discountedLineTotal: euros('34.60'),
      deliveryCost: euros('5.15'),
    },
  ],
};

const priceDiscountAmounts = {
  total: euros('52.95'),
  deliveryCost: euros('7.20'),
  priceDiscount: euros('6.60'),
  deliveryDiscount: euros('0.00'),
  items: [
    {
      lineTotal: euros('40.00'),
      discountedLineTotal: euros('33.40'),
      deliveryCost: euros('4.10'),
    },
    {
      lineTotal: euros('12.35'),
      discountedLineTotal: euros('12.35'),
      deliveryCost: euros('3.10'),
    },
  ],
};

describe('order discounts', () => {
  describe('order detail', () => {
    it('should expose a delivery discount as a positive amount, the other amounts unchanged', async () => {
      // Given
      const page = new OrderDetailsPage();
      page.ebayAnswers(deliveryDiscountOrder());

      // When
      const res = await page.get();

      // Then
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject(deliveryDiscountAmounts);
      expect(rebuiltTotals(res.body)).toEqual([3975, 3975]);
    });

    it('should expose a price discount and the discounted total of each line', async () => {
      // Given
      const page = new OrderDetailsPage();
      page.ebayAnswers(priceDiscountOrder());

      // When
      const res = await page.get();

      // Then
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject(priceDiscountAmounts);
      expect(rebuiltTotals(res.body)).toEqual([5295, 5295]);
    });

    it('should answer 0.00 discounts in the currency of the total when there is none', async () => {
      // Given
      const page = new OrderDetailsPage();
      page.ebayAnswers({
        ...ebayOrderDetail(),
        pricingSummary: { total: { value: '18.40', currency: 'USD' } },
        lineItems: [discountLine(1, { lineItemCost: { value: '18.4', currency: 'USD' } })],
      });

      // When
      const res = await page.get();

      // Then
      expect(res.status).toBe(200);
      expect(res.body.priceDiscount).toEqual({ amount: '0.00', currency: 'USD' });
      expect(res.body.deliveryDiscount).toEqual({ amount: '0.00', currency: 'USD' });
      expect(res.body.items[0].discountedLineTotal).toEqual({ amount: '18.40', currency: 'USD' });
    });

    it('should expose the discounts of a converted order with the values of eBay in the currency of the total', async () => {
      // Given
      const page = new OrderDetailsPage();
      page.ebayAnswers(convertedDiscountOrder());

      // When
      const res = await page.get();

      // Then
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        priceDiscount: euros('2.60'),
        deliveryDiscount: euros('1.45'),
        items: [{ lineTotal: euros('21.80'), discountedLineTotal: euros('19.20') }],
      });
      expect(rebuiltTotals(res.body)).toEqual([2445, 2445]);
    });

    it.each([
      [
        'a price discount with 3 decimals',
        { pricingSummary: { total: eur('39.75'), priceDiscount: eur('-1.234') } },
      ],
      [
        'a delivery discount that is not a number',
        { pricingSummary: { total: eur('39.75'), deliveryDiscount: eur('free') } },
      ],
      [
        'a discounted line total with 3 decimals',
        { lineItems: [discountLine(1, { discountedLineItemCost: eur('1.234') })] },
      ],
    ])('should answer 502 EBAY_API_ERROR when eBay sends %s', async (_label, override) => {
      // Given
      const page = new OrderDetailsPage();
      page.ebayAnswers({ ...deliveryDiscountOrder(), ...override });

      // When
      const res = await page.get();

      // Then
      expect(res.status).toBe(502);
      expect(res.body.error.code).toBe('EBAY_API_ERROR');
    });
  });

  describe('order list', () => {
    it('should expose the same discounts as the detail with include=details', async () => {
      // Given
      const page = new OrdersPage();
      page.ebayAnswersOrders([deliveryDiscountOrder(), priceDiscountOrder()]);

      // When
      const res = await page.get('?include=details');

      // Then
      expect(res.status).toBe(200);
      expect(res.body.items).toMatchObject([deliveryDiscountAmounts, priceDiscountAmounts]);
    });
  });
});

const SHIPMENT = { carrier: 'COLISSIMO', trackingNumber: '6A12345678901' };

type LineStatus = 'NOT_STARTED' | 'FULFILLED';

/** Raw eBay order with one line per entry of `lines`, `L1`, `L2`… (quantity = line number). */
const shippableOrder = (
  lines: LineStatus[],
  status: { fulfillment: string; cancelState?: string },
) => {
  const base = ebayOrderDetail();
  return {
    ...base,
    orderFulfillmentStatus: status.fulfillment,
    cancelStatus: { cancelState: status.cancelState ?? 'NONE_REQUESTED' },
    lineItems: lines.map((lineItemFulfillmentStatus, i) => ({
      ...base.lineItems[0],
      lineItemId: `L${i + 1}`,
      lineItemFulfillmentStatus,
      legacyItemId: `11055321234${i + 1}`,
      title: `Lamp ${i + 1}`,
      sku: `LAMP-${i + 1}`,
      quantity: i + 1,
      lineItemCost: { value: `${i + 1}2.50`, currency: 'EUR' },
    })),
  };
};

const TO_SHIP = shippableOrder(['NOT_STARTED', 'NOT_STARTED'], { fulfillment: 'NOT_STARTED' });
const SHIPPED = shippableOrder(['FULFILLED', 'FULFILLED'], { fulfillment: 'FULFILLED' });

// What the gateway answers once shipped: the Order format, no shipTo, no personal data.
const shippedOrderFormat = () => {
  return {
    ...order(1),
    id: ORDER_ID,
    status: 'SHIPPED',
    items: [
      {
        listingId: '110553212341',
        title: 'Lamp 1',
        sku: 'LAMP-1',
        quantity: 1,
        lineTotal: { amount: '12.50', currency: 'EUR' },
      },
      {
        listingId: '110553212342',
        title: 'Lamp 2',
        sku: 'LAMP-2',
        quantity: 2,
        lineTotal: { amount: '22.50', currency: 'EUR' },
      },
    ],
  };
};

/** Consumer-facing shipment declaration: POST /accounts/:id/orders/:orderId/shipping. */
class ShippingPage {
  readonly ebayRequest: ReturnType<typeof setup>['ebayRequest'];
  readonly testLogger: ReturnType<typeof setup>['testLogger'];
  private readonly app: ReturnType<typeof setup>['app'];
  readonly idempotencyStore: ReturnType<typeof setup>['idempotencyStore']['store'];
  private readonly tokenStore: ReturnType<typeof setup>['tokenStore'];
  private readonly accountStore: ReturnType<typeof setup>['accountStore'];

  constructor(account: Account | null = connectedAccount()) {
    const { app, ebayRequest, testLogger, tokenStore, idempotencyStore, accountStore } =
      setup(account);
    this.accountStore = accountStore;
    this.idempotencyStore = idempotencyStore.store;
    this.app = app;
    this.ebayRequest = ebayRequest;
    this.testLogger = testLogger;
    this.tokenStore = tokenStore;
  }

  /** The seller is `seller_shop`; eBay answers the order `reads` in turn (the last repeats), then accepts the write. */
  ebayAnswers(reads: unknown[]) {
    let read = 0;
    this.ebayRequest.get.mockImplementation(async (url: string) => {
      if (url === IDENTITY_URL) return { data: { userId: 'ebay-user-1', username: SELLER } };
      return { data: reads[Math.min(read++, reads.length - 1)] };
    });
    this.ebayRequest.post.mockResolvedValue({ data: { fulfillmentId: 'F1' } });
  }

  /** eBay accepts the write, then the order is gone: the re-read answers 404 (NOT_FOUND). */
  ebayAcceptsTheWriteThenLosesTheOrder() {
    this.ebayRequest.get.mockImplementation(async (url: string) => {
      if (url === IDENTITY_URL) return { data: { userId: 'ebay-user-1', username: SELLER } };
      if (this.ebayRequest.post.mock.calls.length > 0) throw httpError(404);
      return { data: TO_SHIP };
    });
    this.ebayRequest.post.mockResolvedValue({ data: { fulfillmentId: 'F1' } });
  }

  /** eBay accepts the write, then the account needs a reconnection (EBAY_AUTH_REQUIRED). */
  ebayAcceptsTheWriteThenTheAccountNeedsReauth() {
    this.ebayAnswers([TO_SHIP, SHIPPED]);
    this.ebayRequest.post.mockImplementation(async () => {
      this.accountStore.get.mockResolvedValue(connectedAccount('NEEDS_REAUTH'));
      return { data: { fulfillmentId: 'F1' } };
    });
  }

  /** The token endpoint answers a refresh with a new access token. */
  refreshSucceeds() {
    this.tokenStore.replace.mockResolvedValue(true);
    this.ebayRequest.postForm.mockResolvedValue({
      data: { access_token: 'new-access', expires_in: 7200, token_type: 'User Access Token' },
    });
  }

  /** POST /accounts/:id/orders/:orderId/shipping; no body at all when `body` is null. */
  ship(body: unknown = SHIPMENT, orderId = ORDER_ID, id = ACCOUNT_ID) {
    const call = request(this.app).post(`/accounts/${id}/orders/${orderId}/shipping`).set(AUTH);
    return body === null ? call : call.send(body as object);
  }

  /** Same as `ship`, with an Idempotency-Key header. */
  shipWithKey(key: string, body: unknown = SHIPMENT, orderId = ORDER_ID) {
    return this.ship(body, orderId).set('Idempotency-Key', key);
  }

  /** Writes sent to eBay so far, with the body parsed. */
  get writes(): { url: string; body: Record<string, unknown> }[] {
    return this.ebayRequest.post.mock.calls.map(([url, body]) => ({
      url,
      body: (typeof body === 'string' ? JSON.parse(body) : body) as Record<string, unknown>,
    }));
  }
}

describe('POST /accounts/:id/orders/:orderId/shipping', () => {
  describe('order to ship', () => {
    it('should answer 200 with the order read again in the Order format, SHIPPED, without shipTo', async () => {
      // Given
      const page = new ShippingPage();
      page.ebayAnswers([TO_SHIP, SHIPPED]);

      // When
      const res = await page.ship();

      // Then
      expect(res.status).toBe(200);
      expect(res.body).toEqual(shippedOrderFormat());
    });

    it('should send both lines, the carrier, the tracking number and the date in one createShippingFulfillment', async () => {
      // Given
      const page = new ShippingPage();
      page.ebayAnswers([TO_SHIP, SHIPPED]);

      // When
      await page.ship({ ...SHIPMENT, shippedAt: '2026-12-05T10:00:00Z' });

      // Then
      expect(page.writes).toHaveLength(1);
      expect(page.writes[0].url).toBe(SHIPPING_URL);
      expect(page.writes[0].body).toEqual({
        lineItems: [
          { lineItemId: 'L1', quantity: 1 },
          { lineItemId: 'L2', quantity: 2 },
        ],
        shippedDate: expect.stringMatching(/^2026-12-05T10:00:00(\.000)?Z$/),
        shippingCarrierCode: 'COLISSIMO',
        trackingNumber: '6A12345678901',
      });
    });

    it('should ship now when shippedAt is omitted', async () => {
      // Given
      const page = new ShippingPage();
      page.ebayAnswers([TO_SHIP, SHIPPED]);
      const before = Date.now();

      // When
      await page.ship();

      // Then
      const shippedDate = new Date(page.writes[0].body.shippedDate as string).getTime();
      expect(shippedDate).toBeGreaterThanOrEqual(before - 1000);
      expect(shippedDate).toBeLessThanOrEqual(Date.now() + 1000);
    });
  });

  describe('partially shipped order', () => {
    it('should send only the lines not yet fulfilled', async () => {
      // Given
      const page = new ShippingPage();
      const partial = shippableOrder(['FULFILLED', 'NOT_STARTED'], { fulfillment: 'IN_PROGRESS' });
      page.ebayAnswers([partial, SHIPPED]);

      // When
      const res = await page.ship();

      // Then
      expect(res.status).toBe(200);
      expect(page.writes).toHaveLength(1);
      expect(page.writes[0].body.lineItems).toEqual([{ lineItemId: 'L2', quantity: 2 }]);
    });
  });

  describe('order not shippable', () => {
    it.each([
      ['shipped', SHIPPED],
      [
        'cancelled',
        shippableOrder(['NOT_STARTED'], { fulfillment: 'NOT_STARTED', cancelState: 'CANCELED' }),
      ],
    ])(
      'should answer 409 ORDER_NOT_SHIPPABLE, without writing, for a %s order',
      async (_label, raw) => {
        // Given
        const page = new ShippingPage();
        page.ebayAnswers([raw]);

        // When
        const res = await page.ship();

        // Then
        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe('ORDER_NOT_SHIPPABLE');
        expect(page.ebayRequest.post).not.toHaveBeenCalled();
      },
    );
  });

  describe('order whose lines are all fulfilled but whose status is not', () => {
    it('should answer 409 ORDER_NOT_SHIPPABLE, without writing, instead of sending no line', async () => {
      // Given
      const page = new ShippingPage();
      const inProgress = shippableOrder(['FULFILLED', 'FULFILLED'], { fulfillment: 'IN_PROGRESS' });
      page.ebayAnswers([inProgress]);

      // When
      const res = await page.ship();

      // Then
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('ORDER_NOT_SHIPPABLE');
      expect(page.ebayRequest.post).not.toHaveBeenCalled();
    });
  });

  describe('order not found', () => {
    it('should answer 404 NOT_FOUND, without writing, when eBay does not know the order', async () => {
      // Given
      const page = new ShippingPage();
      page.ebayRequest.get.mockRejectedValue(httpError(404));

      // When
      const res = await page.ship();

      // Then
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('NOT_FOUND');
      expect(page.ebayRequest.post).not.toHaveBeenCalled();
    });

    it('should answer 404 NOT_FOUND, without writing, when eBay answers 400 "Invalid order ID" (32100)', async () => {
      // Given
      const page = new ShippingPage();
      page.ebayRequest.get.mockRejectedValue(httpError(400, INVALID_ORDER_ID_BODY));

      // When
      const res = await page.ship();

      // Then
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('NOT_FOUND');
      expect(res.text).not.toContain('secret-ebay-message');
      expect(page.ebayRequest.post).not.toHaveBeenCalled();
    });

    it('should answer 404 NOT_FOUND, without writing, when the order belongs to another seller', async () => {
      // Given
      const page = new ShippingPage();
      page.ebayAnswers([{ ...TO_SHIP, sellerId: 'someone_else' }]);

      // When
      const res = await page.ship();

      // Then
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('NOT_FOUND');
      expect(page.ebayRequest.post).not.toHaveBeenCalled();
    });

    it.each([
      ['a malformed order id', 'abc', ACCOUNT_ID],
      ['a legacy order id', LEGACY_ORDER_ID, ACCOUNT_ID],
      ['a non-UUID account id', ORDER_ID, 'not-a-uuid'],
    ])('should answer 404 NOT_FOUND for %s, without calling eBay', async (_label, orderId, id) => {
      // Given
      const page = new ShippingPage();

      // When
      const res = await page.ship(SHIPMENT, orderId, id);

      // Then
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('NOT_FOUND');
      expect(page.ebayRequest.get).not.toHaveBeenCalled();
      expect(page.ebayRequest.post).not.toHaveBeenCalled();
    });
  });

  describe('invalid body', () => {
    it.each([
      ['an empty body', null],
      ['an empty object', {}],
      ['an empty carrier', { ...SHIPMENT, carrier: '' }],
      ['a carrier with a forbidden character', { ...SHIPMENT, carrier: 'COLIS SIMO' }],
      ['a carrier longer than 50 characters', { ...SHIPMENT, carrier: 'A'.repeat(51) }],
      ['no carrier', { trackingNumber: SHIPMENT.trackingNumber }],
      ['an empty tracking number', { ...SHIPMENT, trackingNumber: '' }],
      ['a tracking number with a forbidden character', { ...SHIPMENT, trackingNumber: '6A-123' }],
      [
        'a tracking number longer than 50 characters',
        { ...SHIPMENT, trackingNumber: '1'.repeat(51) },
      ],
      ['no tracking number', { carrier: SHIPMENT.carrier }],
      ['an invalid shippedAt', { ...SHIPMENT, shippedAt: 'hier' }],
      ['a future shippedAt', { ...SHIPMENT, shippedAt: '2999-01-01T00:00:00Z' }],
      ['a shippedAt that is not UTC', { ...SHIPMENT, shippedAt: '2026-12-05T10:00:00+02:00' }],
      ['an unknown field', { ...SHIPMENT, note: 'x' }],
    ])('should answer 400 VALIDATION_ERROR for %s, without calling eBay', async (_label, body) => {
      // Given
      const page = new ShippingPage();

      // When
      const res = await page.ship(body);

      // Then
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
      expect(page.ebayRequest.get).not.toHaveBeenCalled();
      expect(page.ebayRequest.post).not.toHaveBeenCalled();
    });
  });

  describe('write replay rule', () => {
    it('should refresh once and answer 502 EBAY_AUTH_EXPIRED after a single write when eBay answers 401', async () => {
      // Given
      const page = new ShippingPage();
      page.ebayAnswers([TO_SHIP]);
      page.ebayRequest.post.mockRejectedValue(httpError(401));
      page.refreshSucceeds();

      // When
      const res = await page.ship();

      // Then
      expect(res.status).toBe(502);
      expect(res.body.error.code).toBe('EBAY_AUTH_EXPIRED');
      expect(page.ebayRequest.post).toHaveBeenCalledTimes(1);
      expect(page.ebayRequest.postForm).toHaveBeenCalledTimes(1);
    });
  });

  describe('eBay conflict', () => {
    it('should answer 409 EBAY_CONFLICT after a single write, without buyer data, when eBay answers 409', async () => {
      // Given
      const page = new ShippingPage();
      page.ebayAnswers([TO_SHIP]);
      page.ebayRequest.post.mockRejectedValue(httpError(409, TO_SHIP));

      // When
      const res = await page.ship();

      // Then
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('EBAY_CONFLICT');
      expect(page.ebayRequest.post).toHaveBeenCalledTimes(1);
      for (const value of ['Marie Martin', '3 avenue Foch', ...PERSONAL]) {
        expect(res.text).not.toContain(value);
      }
    });
  });

  describe('scopes', () => {
    it('should answer 409 EBAY_AUTH_REQUIRED, without calling eBay, when the account lacks the fulfillment scope', async () => {
      // Given
      const page = new ShippingPage(connectedAccount('CONNECTED', ['scope/a']));
      page.ebayAnswers([TO_SHIP, SHIPPED]);

      // When
      const res = await page.ship();

      // Then
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('EBAY_AUTH_REQUIRED');
      expect(page.ebayRequest.get).not.toHaveBeenCalled();
      expect(page.ebayRequest.post).not.toHaveBeenCalled();
    });
  });

  describe('personal data', () => {
    it('should not expose the billing fields of the detail in the 200 body', async () => {
      // Given
      const page = new ShippingPage();
      page.ebayAnswers([TO_SHIP, { ...SHIPPED, ...billedOrder(), lineItems: SHIPPED.lineItems }]);

      // When
      const res = await page.ship();

      // Then
      expect(res.status).toBe(200);
      expect(Object.keys(res.body).sort()).toEqual(Object.keys(order(1)).sort());
      expect(Object.keys(res.body.buyer)).toEqual(['username']);
      expect(page.ebayRequest.get.mock.calls.map(([url]) => url)).not.toContain(SHIPPING_URL);
    });

    it('should not expose the buyer name nor any address in the 200 body', async () => {
      // Given
      const page = new ShippingPage();
      page.ebayAnswers([TO_SHIP, SHIPPED]);

      // When
      const res = await page.ship();

      // Then
      expect(res.status).toBe(200);
      for (const value of ['Marie Martin', '3 avenue Foch', ...PERSONAL]) {
        expect(res.text).not.toContain(value);
      }
    });

    it('should log neither the buyer name nor the address when the write fails with a 5xx', async () => {
      // Given
      const page = new ShippingPage();
      page.ebayAnswers([TO_SHIP]);
      page.ebayRequest.post.mockRejectedValue(httpError(500, TO_SHIP));

      // When
      const res = await page.ship();

      // Then
      expect(res.status).toBe(502);
      expect(res.body.error.code).toBe('EBAY_API_ERROR');
      const output = page.testLogger.text();
      for (const value of ['Marie Martin', '3 avenue Foch', ...PERSONAL]) {
        expect(output).not.toContain(value);
      }
    });
  });
});

describe('POST /accounts/:id/orders/:orderId/shipping with an Idempotency-Key', () => {
  describe('retry after a success', () => {
    it('should write once and answer the same body again, read from eBay', async () => {
      // Given
      const page = new ShippingPage();
      page.ebayAnswers([TO_SHIP, SHIPPED]);
      const first = await page.shipWithKey('key-1');

      // When
      const retry = await page.shipWithKey('key-1');

      // Then
      expect(first.status).toBe(200);
      expect(retry.status).toBe(200);
      expect(retry.body).toEqual(first.body);
      expect(retry.body).toEqual(shippedOrderFormat());
      expect(page.writes).toHaveLength(1);
    });

    it('should accept the same JSON body with its keys in another order', async () => {
      // Given
      const page = new ShippingPage();
      page.ebayAnswers([TO_SHIP, SHIPPED]);
      await page.shipWithKey('key-1', { carrier: 'COLISSIMO', trackingNumber: '6A12345678901' });

      // When
      const retry = await page.shipWithKey('key-1', {
        trackingNumber: '6A12345678901',
        carrier: 'COLISSIMO',
      });

      // Then
      expect(retry.status).toBe(200);
      expect(page.writes).toHaveLength(1);
    });

    it('should never leak personal data in the replayed answer', async () => {
      // Given
      const page = new ShippingPage();
      page.ebayAnswers([TO_SHIP, SHIPPED]);
      await page.shipWithKey('key-1');

      // When
      const retry = await page.shipWithKey('key-1');

      // Then
      for (const value of ['Marie Martin', '3 avenue Foch', ...PERSONAL]) {
        expect(retry.text).not.toContain(value);
      }
    });
  });

  describe('key reused', () => {
    it('should answer 422 IDEMPOTENCY_KEY_REUSED, without writing, for another body', async () => {
      // Given
      const page = new ShippingPage();
      page.ebayAnswers([TO_SHIP, SHIPPED]);
      await page.shipWithKey('key-1');

      // When
      const res = await page.shipWithKey('key-1', { ...SHIPMENT, trackingNumber: 'OTHER123' });

      // Then
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
      expect(page.writes).toHaveLength(1);
    });

    it('should answer 422 IDEMPOTENCY_KEY_REUSED, without writing, for another order', async () => {
      // Given
      const page = new ShippingPage();
      page.ebayAnswers([TO_SHIP, SHIPPED]);
      await page.shipWithKey('key-1');

      // When
      const res = await page.shipWithKey('key-1', SHIPMENT, '27-12345-67891');

      // Then
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
      expect(page.writes).toHaveLength(1);
    });
  });

  describe('first call still in progress', () => {
    it('should answer 409 IDEMPOTENCY_IN_PROGRESS, without writing', async () => {
      // Given
      const page = new ShippingPage();
      page.ebayAnswers([TO_SHIP, SHIPPED]);
      page.ebayRequest.post.mockRejectedValueOnce(httpError(500, TO_SHIP));
      const failed = await page.shipWithKey('key-1');

      // When
      const retry = await page.shipWithKey('key-1');

      // Then
      expect(failed.status).toBe(502);
      expect(retry.status).toBe(409);
      expect(retry.body.error.code).toBe('IDEMPOTENCY_IN_PROGRESS');
      expect(page.writes).toHaveLength(1);
    });
  });

  describe('first call refused', () => {
    it('should release the key so that a retry writes', async () => {
      // Given
      const page = new ShippingPage();
      page.ebayAnswers([SHIPPED]);
      const refused = await page.shipWithKey('key-1');
      page.ebayAnswers([TO_SHIP, SHIPPED]);

      // When
      const retry = await page.shipWithKey('key-1');

      // Then
      expect(refused.status).toBe(409);
      expect(refused.body.error.code).toBe('ORDER_NOT_SHIPPABLE');
      expect(retry.status).toBe(200);
      expect(page.writes).toHaveLength(1);
    });
  });

  describe('re-read refused after the write', () => {
    it.each([
      ['the order is gone', (page: ShippingPage) => page.ebayAcceptsTheWriteThenLosesTheOrder()],
      [
        'the account needs a reconnection',
        (page: ShippingPage) => page.ebayAcceptsTheWriteThenTheAccountNeedsReauth(),
      ],
    ])(
      'should answer 502 EBAY_API_ERROR when %s, then keep the key IN_PROGRESS, so that a retry never ships twice',
      async (_label, arrange) => {
        // Given
        const page = new ShippingPage();
        arrange(page);
        const first = await page.shipWithKey('key-1');

        // When
        const retry = await page.shipWithKey('key-1');

        // Then
        expect(first.status).toBe(502);
        expect(first.body.error).toEqual({ code: 'EBAY_API_ERROR', message: expect.any(String) });
        expect(retry.status).toBe(409);
        expect(retry.body.error.code).toBe('IDEMPOTENCY_IN_PROGRESS');
        expect(page.writes).toHaveLength(1);
      },
    );

    it('should answer 502 EBAY_API_ERROR without a key too', async () => {
      // Given
      const page = new ShippingPage();
      page.ebayAcceptsTheWriteThenLosesTheOrder();

      // When
      const res = await page.ship();

      // Then
      expect(res.status).toBe(502);
      expect(res.body.error).toEqual({ code: 'EBAY_API_ERROR', message: expect.any(String) });
      expect(page.writes).toHaveLength(1);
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
        const page = new ShippingPage();
        page.ebayAnswers([TO_SHIP, SHIPPED]);

        // When
        const res = await page.ship().set('Idempotency-Key', key);

        // Then
        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe('VALIDATION_ERROR');
        expect(page.writes).toHaveLength(0);
        expect(page.idempotencyStore.reserve).not.toHaveBeenCalled();
      },
    );

    it('should answer the path and body errors of today before looking at the key', async () => {
      // Given
      const page = new ShippingPage();

      // When
      const badOrder = await page.shipWithKey('key-1', SHIPMENT, '12345-1');
      const badBody = await page.shipWithKey('key-1', { carrier: 'COLISSIMO' });

      // Then
      expect(badOrder.status).toBe(404);
      expect(badBody.status).toBe(400);
      expect(page.idempotencyStore.reserve).not.toHaveBeenCalled();
    });
  });

  describe('account', () => {
    it('should answer 404 NOT_FOUND without writing when the store does not know the account', async () => {
      // Given
      const page = new ShippingPage();
      page.ebayAnswers([TO_SHIP, SHIPPED]);
      page.idempotencyStore.reserve.mockResolvedValueOnce({ outcome: 'ACCOUNT_NOT_FOUND' });

      // When
      const res = await page.shipWithKey('key-1');

      // Then
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('NOT_FOUND');
      expect(page.writes).toHaveLength(0);
    });
  });

  describe('without the header', () => {
    it('should write each time and leave the idempotency store alone', async () => {
      // Given
      const page = new ShippingPage();
      page.ebayAnswers([TO_SHIP, SHIPPED]);

      // When
      const res = await page.ship();

      // Then
      expect(res.status).toBe(200);
      expect(page.writes).toHaveLength(1);
      expect(page.idempotencyStore.reserve).not.toHaveBeenCalled();
      expect(page.idempotencyStore.complete).not.toHaveBeenCalled();
    });
  });
});
