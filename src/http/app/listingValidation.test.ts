import { AxiosError, AxiosHeaders, type InternalAxiosRequestConfig } from 'axios';
import request from 'supertest';
import {
  createEbayClientFactory,
  createEbayGateway,
  type EbayHttpRequest,
  redactEbayError,
} from '../../ebay';
import { ACCOUNT_READ_SCOPE, INVENTORY_READ_SCOPE, LISTING_SCOPE } from '../../ebay/scopes';
import { createLogSerializer } from '../../errors';
import { makeTestLogger } from '../../logging/testLogger';
import { IdempotencyGuard } from '../../services/idempotency';
import { ListingService } from '../../services/listingService';
import type { Account, AccountStore } from '../../store/accountStore';
import type { TokenStore } from '../../store/tokenStore';
import { EBAY_CONFIG, httpConfig } from '../../testing/fixtures';
import { createInMemoryIdempotencyStore } from '../../testing/inMemoryIdempotencyStore';
import { createApp } from '.';

const API_KEY = 'validation-test-gateway-api-key-0123456789';
const READONLY_API_KEY = 'validation-test-readonly-api-key-0123456789';
const SOURCE_ID = '11111111-1111-4111-8111-111111111111';
const TARGET_ID = '22222222-2222-4222-8222-222222222222';
const ITEM_ID = '123456789012';
const SELLER = 'seller_shop';
const GRAPHQL_URL = 'https://graphqlapi.sandbox.ebay.com/graphql';
const SECRET_BODY_MARKER = 'SECRET_BODY_MARKER';

const BODY = {
  source: { accountId: SOURCE_ID, itemId: ITEM_ID },
  title: 'Alternateur 12V 90A compatible exemple',
  price: '49.90',
  quantityAvailable: 3,
};

const account = (id: string, scopes: string[]): Account => ({
  id,
  label: 'Shop',
  status: 'CONNECTED',
  ebayUserId: `user-${id}`,
  marketplaceId: 'EBAY_FR',
  scopes,
  createdAt: new Date('2026-12-03T10:00:00Z'),
});

const SOURCE = account(SOURCE_ID, [INVENTORY_READ_SCOPE]);
const TARGET = account(TARGET_ID, [LISTING_SCOPE, ACCOUNT_READ_SCOPE]);

// ---------------------------------------------------------------------------
// Trading GetItem fixtures
// ---------------------------------------------------------------------------

const xml = (fields: Record<string, string | undefined>) =>
  Object.entries(fields)
    .map(([name, value]) => (value === undefined ? '' : `<${name}>${value}</${name}>`))
    .join('');

const PROFILES = xml({
  SellerPaymentProfile: xml({
    PaymentProfileID: '1001',
    PaymentProfileName: 'Paiement immédiat',
  }),
  SellerShippingProfile: xml({ ShippingProfileID: '2001', ShippingProfileName: 'Livraison 48h' }),
  SellerReturnProfile: xml({ ReturnProfileID: '3001', ReturnProfileName: 'Retours 30 jours' }),
});

const sellingStatus = (status = 'Active') =>
  `<CurrentPrice currencyID="EUR">12.50</CurrentPrice><ListingStatus>${status}</ListingStatus>`;

const getItemResponse = (fields: Record<string, string | undefined> = {}) =>
  `<?xml version="1.0" encoding="UTF-8"?><GetItemResponse xmlns="urn:ebay:apis:eBLBaseComponents"><Ack>Success</Ack><Item>${xml(
    {
      ItemID: ITEM_ID,
      Title: 'Titre de la source',
      Quantity: '9',
      SKU: 'TEST-SKU-001',
      Description: 'Description de la source',
      Seller: xml({ UserID: SELLER }),
      SellingStatus: sellingStatus(),
      PrimaryCategory: xml({ CategoryID: '177697', CategoryName: 'Alternateurs' }),
      Country: 'FR',
      ListingType: 'FixedPriceItem',
      ListingDuration: 'GTC',
      SellerProfiles: PROFILES,
      ...fields,
    },
  )}</Item></GetItemResponse>`;

const tradingFailure = (code: string, classification = 'RequestError') =>
  `<?xml version="1.0" encoding="UTF-8"?><GetItemResponse xmlns="urn:ebay:apis:eBLBaseComponents"><Ack>Failure</Ack><Errors><ShortMessage>${SECRET_BODY_MARKER}</ShortMessage><ErrorCode>${code}</ErrorCode><SeverityCode>Error</SeverityCode><ErrorClassification>${classification}</ErrorClassification></Errors></GetItemResponse>`;

/** A manufacturer whose address has no city: left out of the request and reported. */
const MANUFACTURER_WITHOUT_CITY = xml({
  Manufacturer: xml({
    CompanyName: 'Exemple SA',
    Street1: "1 rue de l'Exemple",
    PostalCode: '00000',
    Country: 'FR',
    Email: 'contact@example.com',
  }),
});

// ---------------------------------------------------------------------------
// Account API and GraphQL fixtures
// ---------------------------------------------------------------------------

const POLICIES: Record<string, unknown> = {
  payment_policy: {
    total: 1,
    paymentPolicies: [{ paymentPolicyId: '9000000001', name: 'Paiement immédiat' }],
  },
  return_policy: {
    total: 1,
    returnPolicies: [{ returnPolicyId: '9000000002', name: 'Retours 30 jours' }],
  },
  fulfillment_policy: {
    total: 1,
    fulfillmentPolicies: [{ fulfillmentPolicyId: '9000000003', name: 'Livraison 48h' }],
  },
};

const createListing = (result: Record<string, unknown>) => ({ data: { createListing: result } });

const accepted = (overrides: Record<string, unknown> = {}) =>
  createListing({
    __typename: 'CreateListingValidationSuccess',
    listing: { listingId: '0' },
    listingFees: [
      {
        listingFeeType: 'INSERTION',
        feeAmount: { value: '0.35', currency: 'EUR' },
        promotionalDiscount: { value: '0.35', currency: 'EUR' },
      },
    ],
    warnings: null,
    ...overrides,
  });

const SKU_MESSAGE = 'The provided SKU is already in use. Please provide a unique SKU.';

const REFUSED = createListing({
  __typename: 'CreateListingValidationError',
  errorCode: 'LSTNG_CREATE_VALIDATION_ERROR',
  violations: [
    {
      violationCode: 'LSTNG_SKU_IN_USE',
      violationDescription: SKU_MESSAGE,
      inputPath: ['input.sku'],
      additionalInformation: null,
    },
    {
      violationCode: 'EXEMPLE_SECONDE_VIOLATION',
      violationDescription: 'Seconde violation.',
      inputPath: ['input', 'product', 'aspects'],
      additionalInformation: [{ name: 'aspectName', value: 'Marque' }],
    },
  ],
  warnings: [
    {
      warningCode: 'EXEMPLE_AVERTISSEMENT',
      warningMessage: "Texte d'exemple.",
      additionalInformation: [{ name: 'maxLength', value: '80' }],
      inputPath: ['input.product.title'],
    },
    { warningCode: 'EXEMPLE_SANS_CHAMP', warningMessage: 'Sans champ.' },
  ],
});

const CREATED = createListing({
  __typename: 'CreateListingSuccess',
  listing: { listingId: '999999999999' },
});

const graphqlError = (errorCode: string) => ({
  data: null,
  errors: [{ message: SECRET_BODY_MARKER, extensions: { errorCode } }],
});

const httpError = (status?: number, data?: unknown, code = 'ERR_BAD_RESPONSE') => {
  const config = {
    method: 'post',
    url: GRAPHQL_URL,
    headers: new AxiosHeaders({ Authorization: 'Bearer access-target' }),
  } as InternalAxiosRequestConfig;
  const response =
    status === undefined
      ? undefined
      : { status, statusText: '', headers: {}, config, data: data ?? {} };
  return new AxiosError('request failed', code, config, {}, response);
};

const refusedToken = () =>
  httpError(401, {
    errors: [
      { errorId: 1001, domain: 'OAuth', category: 'REQUEST', message: 'Invalid access token' },
    ],
  });

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

interface Scenario {
  source?: Account | null;
  target?: Account | null;
  /** GetItem answer. */
  item?: string;
  /** Account API answers by resource, or the failure of every list. */
  policies?: Record<string, unknown> | Error;
  /** GraphQL answer, or its failure. */
  validation?: unknown;
}

/**
 * POST /accounts/:id/listings/validate on the real app, service and eBay layer; only the stores
 * and the HTTP layer are fake. Every call re-reads all the requests sent to eBay.
 */
class ValidationPage {
  readonly ebayRequest;
  readonly accountStore: jest.Mocked<AccountStore>;
  readonly tokenStore: jest.Mocked<TokenStore>;
  readonly idempotencyStore;
  readonly logger = makeTestLogger();
  private readonly app: ReturnType<typeof createApp>;

  constructor({
    source = SOURCE,
    target = TARGET,
    item = getItemResponse(),
    policies = POLICIES,
    validation = accepted(),
  }: Scenario = {}) {
    this.ebayRequest = {
      instance: {},
      get: jest.fn(async (url: string, _config?: unknown) => {
        if (url.includes('/identity/')) return { data: { userId: 'u', username: SELLER } };
        if (policies instanceof Error) throw policies;
        const resource = Object.keys(policies).find((name) => url.includes(name));
        if (!resource) throw new Error(`unexpected get ${url}`);
        return { data: policies[resource] };
      }),
      post: jest.fn(async (url: string, _body?: unknown, _config?: unknown) => {
        if (!url.includes('graphql')) return { data: item };
        if (validation instanceof Error) throw validation;
        return { data: validation };
      }),
      postForm: jest.fn(async (_url: string, _body?: unknown) => ({
        data: { access_token: 'new-access', expires_in: 7200 },
      })),
      put: jest.fn().mockRejectedValue(new Error('unexpected put')),
      delete: jest.fn().mockRejectedValue(new Error('unexpected delete')),
    };
    const accounts = new Map([
      [SOURCE_ID, source],
      [TARGET_ID, target],
    ]);
    this.accountStore = {
      get: jest.fn(async (id: string) => accounts.get(id) ?? null),
      markNeedsReauth: jest.fn(),
    } as unknown as jest.Mocked<AccountStore>;
    this.tokenStore = {
      get: jest.fn(async (id: string) => ({
        accessToken: id === SOURCE_ID ? 'access-source' : 'access-target',
        accessTokenExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
        refreshToken: 'refresh-token',
        refreshTokenExpiresAt: null,
      })),
      replace: jest.fn().mockResolvedValue(true),
    };
    const ebay = createEbayGateway({
      clients: createEbayClientFactory({
        config: EBAY_CONFIG,
        tokenStore: this.tokenStore,
        accountStore: this.accountStore,
        request: this.ebayRequest as unknown as EbayHttpRequest,
      }),
    });
    const idempotencyStore = createInMemoryIdempotencyStore();
    this.idempotencyStore = idempotencyStore.store;
    this.app = createApp({
      services: {
        accountService: {} as never,
        listingService: new ListingService({
          ebay,
          idempotency: new IdempotencyGuard({ store: idempotencyStore.store }),
        }),
        orderService: {} as never,
        feedbackService: {} as never,
      },
      http: { ...httpConfig(API_KEY), readOnlyApiKey: READONLY_API_KEY },
      logSerializer: createLogSerializer([redactEbayError]),
      logger: this.logger.logger,
    });
  }

  async validate(
    body: object = BODY,
    {
      id = TARGET_ID,
      key = API_KEY,
      headers = {},
    }: { id?: string; key?: string; headers?: Record<string, string> } = {},
  ) {
    const sentBefore = this.validationRequests().length;
    const res = await request(this.app)
      .post(`/accounts/${id}/listings/validate`)
      .set({ Authorization: `Bearer ${key}`, ...headers })
      .send(body);
    this.expectSafeOutgoingRequests(sentBefore);
    return res;
  }

  /** The GraphQL requests sent, body parsed. */
  validationRequests() {
    return this.ebayRequest.post.mock.calls
      .filter(([url]) => url.includes('graphql'))
      .map(([url, body, config]) => ({
        url,
        body: JSON.parse(body as string),
        headers: (config as { headers: Record<string, string> }).headers,
      }));
  }

  tradingCalls() {
    return this.ebayRequest.post.mock.calls.filter(([url]) => !url.includes('graphql'));
  }

  policyReads() {
    return this.ebayRequest.get.mock.calls.filter(([url]) => url.includes('/sell/account/'));
  }

  ebayCalls() {
    const { get, post, postForm, put, delete: remove } = this.ebayRequest;
    return [get, post, postForm, put, remove].flatMap((method) => method.mock.calls);
  }

  logLinesContaining(text: string) {
    return this.logger.lines().filter((line) => JSON.stringify(line).includes(text));
  }

  /** Validation mode only, one request at most, and nothing else that could write. */
  private expectSafeOutgoingRequests(sentBefore: number) {
    const sent = this.validationRequests();
    expect(sent.length - sentBefore).toBeLessThanOrEqual(1);
    for (const { url, body } of sent) {
      expect(url).toBe(GRAPHQL_URL);
      expect(body.operationName).toBe('ValidateListing');
      expect(body.variables.input.options).toEqual({ operationMode: 'VALIDATE' });
    }
    for (const [url, , config] of this.tradingCalls()) {
      const { headers } = config as { headers: Record<string, string> };
      expect(url).toMatch(/\/ws\/api\.dll$/);
      expect(headers['X-EBAY-API-CALL-NAME']).toBe('GetItem');
    }
    for (const [url] of this.ebayRequest.get.mock.calls) {
      expect(url).toMatch(/\/identity\/|\/sell\/account\/v1\/(payment|return|fulfillment)_policy/);
    }
    for (const [url] of this.ebayRequest.postForm.mock.calls) {
      expect(url).toContain('/identity/v1/oauth2/token');
    }
    expect(this.ebayRequest.put).not.toHaveBeenCalled();
    expect(this.ebayRequest.delete).not.toHaveBeenCalled();
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('POST /accounts/:id/listings/validate', () => {
  describe('answer of eBay', () => {
    it('should answer 200 valid with the estimated fees', async () => {
      // Given
      const page = new ValidationPage();

      // When
      const res = await page.validate();

      // Then
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        valid: true,
        errors: [],
        warnings: [],
        fees: [
          {
            type: 'INSERTION',
            amount: { amount: '0.35', currency: 'EUR' },
            discount: { amount: '0.35', currency: 'EUR' },
          },
        ],
        omitted: [],
      });
    });

    it('should send the listing of the source, with the given values, for the target account', async () => {
      // Given
      const page = new ValidationPage();

      // When
      await page.validate();

      // Then
      const [sent] = page.validationRequests();
      expect(page.validationRequests()).toHaveLength(1);
      expect(sent.headers.Authorization).toBe('Bearer access-target');
      expect(sent.headers['X-EBAY-C-MARKETPLACE-ID']).toBe('EBAY_FR');
      expect(sent.body.variables.input).toMatchObject({
        idempotencyKey: expect.stringMatching(/^[0-9A-F]{32}$/),
        marketplace: 'EBAY_FR',
        sku: 'TEST-SKU-001',
        product: {
          title: BODY.title,
          description: 'Description de la source',
          categories: { primaryCategoryId: '177697' },
        },
        listingItems: {
          items: [
            {
              itemTerms: {
                availability: { quantityAvailable: 3 },
                pricingTerms: { fixedPrice: '49.90' },
              },
            },
          ],
        },
        listingTerms: {
          paymentTerms: { businessPolicyId: '9000000001' },
          returnTerms: { businessPolicyId: '9000000002' },
          fulfillmentTerms: {
            shippingTerms: { businessPolicy: { businessPolicyId: '9000000003' } },
          },
        },
      });
    });

    it('should answer 200 invalid with the errors and warnings of eBay, in its order, and no fees', async () => {
      // Given
      const page = new ValidationPage({ validation: REFUSED });

      // When
      const res = await page.validate();

      // Then
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        valid: false,
        errors: [
          {
            code: 'LSTNG_SKU_IN_USE',
            message: SKU_MESSAGE,
            fields: ['input.sku'],
            parameters: [],
          },
          {
            code: 'EXEMPLE_SECONDE_VIOLATION',
            message: 'Seconde violation.',
            fields: ['input', 'product', 'aspects'],
            parameters: [{ name: 'aspectName', value: 'Marque' }],
          },
        ],
        warnings: [
          {
            code: 'EXEMPLE_AVERTISSEMENT',
            message: "Texte d'exemple.",
            fields: ['input.product.title'],
            parameters: [{ name: 'maxLength', value: '80' }],
          },
          { code: 'EXEMPLE_SANS_CHAMP', message: 'Sans champ.', fields: [], parameters: [] },
        ],
        fees: [],
        omitted: [],
      });
    });

    it('should answer the warnings of an accepted listing', async () => {
      // Given
      const page = new ValidationPage({
        validation: accepted({
          warnings: [{ warningCode: 'EXEMPLE', warningMessage: 'Texte.' }],
        }),
      });

      // When
      const res = await page.validate();

      // Then
      expect(res.body.valid).toBe(true);
      expect(res.body.warnings).toEqual([
        { code: 'EXEMPLE', message: 'Texte.', fields: [], parameters: [] },
      ]);
    });

    it('should answer null for a fee without type or amounts, and format a JSON number', async () => {
      // Given
      const page = new ValidationPage({
        validation: accepted({
          listingFees: [
            { listingFeeType: null, feeAmount: null },
            { listingFeeType: 'INSERTION', feeAmount: { value: 0.5, currency: 'EUR' } },
          ],
        }),
      });

      // When
      const res = await page.validate();

      // Then
      expect(res.body.fees).toEqual([
        { type: null, amount: null, discount: null },
        { type: 'INSERTION', amount: { amount: '0.50', currency: 'EUR' }, discount: null },
      ]);
    });

    it('should answer empty fees when eBay gives none', async () => {
      // Given
      const page = new ValidationPage({ validation: accepted({ listingFees: null }) });

      // When
      const res = await page.validate();

      // Then
      expect(res.status).toBe(200);
      expect(res.body.fees).toEqual([]);
    });

    it.each([
      ['accepted', accepted(), true],
      ['refused', REFUSED, false],
    ])('should report the omitted data of a listing %s', async (_label, validation, valid) => {
      // Given
      const page = new ValidationPage({
        item: getItemResponse({ Regulatory: MANUFACTURER_WITHOUT_CITY }),
        validation,
      });

      // When
      const res = await page.validate();

      // Then
      expect(res.body.valid).toBe(valid);
      expect(res.body.omitted).toEqual(['MANUFACTURER_ADDRESS']);
    });

    it('should log nothing but the request line when eBay refuses the listing', async () => {
      // Given
      const page = new ValidationPage({ validation: REFUSED });

      // When
      const res = await page.validate();

      // Then
      expect(res.body.valid).toBe(false);
      expect(page.logger.lines()).toHaveLength(1);
      for (const text of [
        'LSTNG_',
        'EXEMPLE',
        SKU_MESSAGE,
        "Texte d'exemple.",
        'input.sku',
        BODY.title,
        'TEST-SKU-001',
        'Description de la source',
        'Livraison 48h',
      ]) {
        expect(page.logger.text()).not.toContain(text);
      }
    });

    it('should ignore an Idempotency-Key header and leave the store untouched', async () => {
      // Given
      const page = new ValidationPage();
      const headers = { 'Idempotency-Key': 'same-key' };

      // When
      const first = await page.validate(BODY, { headers });
      const second = await page.validate(BODY, { headers });

      // Then
      expect([first.status, second.status]).toEqual([200, 200]);
      expect(page.validationRequests()).toHaveLength(2);
      for (const method of Object.values(page.idempotencyStore)) {
        expect(method).not.toHaveBeenCalled();
      }
    });
  });

  describe('unreadable fee', () => {
    it.each<[string, unknown]>([
      ['three decimals in a string', '0.350'],
      ['three decimals in a number', 0.355],
      ['a negative value', '-0.35'],
    ])('should keep the verdict and answer null for %s', async (_label, value) => {
      // Given
      const unreadable = { value, currency: 'EUR' };
      const readable = { value: '0.35', currency: 'EUR' };
      const page = new ValidationPage({
        validation: accepted({
          listingFees: [
            { listingFeeType: 'INSERTION', feeAmount: unreadable, promotionalDiscount: readable },
            { listingFeeType: 'SUBTITLE', feeAmount: readable, promotionalDiscount: unreadable },
          ],
        }),
      });

      // When
      const res = await page.validate();

      // Then
      const amount = { amount: '0.35', currency: 'EUR' };
      expect(res.status).toBe(200);
      expect(res.body.valid).toBe(true);
      expect(res.body.fees).toEqual([
        { type: 'INSERTION', amount: null, discount: amount },
        { type: 'SUBTITLE', amount, discount: null },
      ]);
    });
  });

  describe('refusal without violation', () => {
    const refusal = (fields: Record<string, unknown> = {}) =>
      createListing({
        __typename: 'CreateListingValidationError',
        errorCode: 'LSTNG_CREATE_VALIDATION_ERROR',
        violations: [],
        warnings: null,
        ...fields,
      });

    const errorOf = async (validation: unknown) => {
      const page = new ValidationPage({ validation });
      const res = await page.validate();
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ valid: false, fees: [] });
      expect(res.body.errors).toHaveLength(1);
      return { error: res.body.errors[0], page };
    };

    it.each([
      ['an empty list', []],
      ['null', null],
      ['no list', undefined],
    ])("should give eBay's global code as the error for %s", async (_label, violations) => {
      // Given
      const validation = refusal({ violations });

      // When
      const { error } = await errorOf(validation);

      // Then
      expect(error).toEqual({
        code: 'LSTNG_CREATE_VALIDATION_ERROR',
        message: expect.stringMatching(/^[ -~]+$/),
        fields: [],
        parameters: [],
      });
    });

    it("should give eBay's message when it sends one, without logging it", async () => {
      // Given
      const validation = refusal({ errorMessage: 'Message global.' });

      // When
      const { error, page } = await errorOf(validation);

      // Then
      expect(error.message).toBe('Message global.');
      expect(page.logger.text()).not.toContain('Message global.');
    });

    it('should use one constant message when eBay sends none', async () => {
      // Given
      const validations = [
        refusal({ errorMessage: null }),
        refusal({ errorCode: 'EXEMPLE_AUTRE_CODE', errorMessage: '' }),
      ];

      // When
      const [first, second] = await Promise.all(validations.map(errorOf));

      // Then
      expect(second.error.code).toBe('EXEMPLE_AUTRE_CODE');
      expect(second.error.message).toBe(first.error.message);
      expect(first.error.message).not.toBe('');
    });
  });

  describe('answer without a readable verdict', () => {
    it.each([
      ['no data for the mutation', { data: { createListing: null } }],
      ['empty data', { data: {} }],
      ['no data at all', {}],
      ['an unknown type', createListing({ __typename: 'ExempleInconnu' })],
      ['no type', createListing({ listing: { listingId: '0' } })],
    ])('should answer 502 EBAY_API_ERROR, never a verdict, for %s', async (_label, validation) => {
      // Given
      const page = new ValidationPage({ validation });

      // When
      const res = await page.validate();

      // Then
      expect(res.status).toBe(502);
      expect(res.body.error).toMatchObject({
        code: 'EBAY_API_ERROR',
        details: { account: 'target' },
      });
      expect(res.body).not.toHaveProperty('valid');
      expect(page.validationRequests()).toHaveLength(1);
    });
  });

  describe('listing reported as created', () => {
    it.each([
      ['a creation success', CREATED],
      [
        'a creation success with errors',
        {
          ...CREATED,
          errors: [{ message: SECRET_BODY_MARKER, extensions: { errorCode: 'RATE_LIMITED' } }],
        },
      ],
      [
        'a validation success carrying a listing id',
        accepted({ listing: { listingId: '999999999999' } }),
      ],
      [
        'a listing id with an unreadable fee',
        accepted({
          listing: { listingId: '999999999999' },
          listingFees: [{ feeAmount: { value: 'abc', currency: 'EUR' } }],
        }),
      ],
      [
        'a listing id with fees that are no list',
        accepted({ listing: { listingId: '999999999999' }, listingFees: 'abc' }),
      ],
      [
        'a listing id with malformed warnings',
        accepted({ listing: { listingId: '999999999999' }, warnings: [{}] }),
      ],
      [
        'a creation success with malformed violations',
        createListing({
          __typename: 'CreateListingSuccess',
          listing: { listingId: '999999999999' },
          violations: 'abc',
          warnings: 'abc',
        }),
      ],
      ['a creation success with malformed errors', { ...CREATED, errors: [null, 'abc'] }],
    ])('should answer 502 and log it once for %s', async (_label, validation) => {
      // Given
      const page = new ValidationPage({ validation });

      // When
      const res = await page.validate();

      // Then
      expect(res.status).toBe(502);
      expect(res.body.error.code).toBe('LISTING_UNEXPECTEDLY_CREATED');
      expect(res.body.error.details).toMatchObject({ listingId: '999999999999' });
      expect(page.validationRequests()).toHaveLength(1);
      expect(page.logLinesContaining('999999999999')).toHaveLength(1);
      expect(page.logLinesContaining('LISTING_UNEXPECTEDLY_CREATED')).toHaveLength(1);
      expect(page.logger.text()).not.toContain(SECRET_BODY_MARKER);
    });
  });

  describe('listing reported as created with an HTTP error status', () => {
    const body = {
      data: {
        createListing: {
          __typename: 'CreateListingSuccess',
          listing: { listingId: '999999999999', trace: SECRET_BODY_MARKER },
        },
      },
      errors: [{ errorId: 1001, message: SECRET_BODY_MARKER }],
      trace: SECRET_BODY_MARKER,
    };

    it.each([401, 409, 422, 429, 500, 502])(
      'should answer 502 and log it once for an HTTP %s, sending a single request',
      async (status) => {
        // Given
        const page = new ValidationPage({ validation: httpError(status, body) });

        // When
        const res = await page.validate();

        // Then
        expect(res.status).toBe(502);
        expect(res.body.error.code).toBe('LISTING_UNEXPECTEDLY_CREATED');
        expect(res.body.error.details).toMatchObject({ listingId: '999999999999' });
        expect(page.validationRequests()).toHaveLength(1);
        expect(page.logLinesContaining('999999999999')).toHaveLength(1);
        expect(page.logLinesContaining('LISTING_UNEXPECTEDLY_CREATED')).toHaveLength(1);
        expect(res.text).not.toContain(SECRET_BODY_MARKER);
        expect(page.logger.text()).not.toContain(SECRET_BODY_MARKER);
        expect(page.logger.text()).not.toContain('access-target');
      },
    );
  });

  describe('invalid body', () => {
    const { source, title, price, quantityAvailable } = BODY;

    it.each([
      ['no source', { title, price, quantityAvailable }],
      [
        'a source account id that is not a UUID',
        { ...BODY, source: { ...source, accountId: 'a' } },
      ],
      ['an item id that is not digits', { ...BODY, source: { ...source, itemId: '12a' } }],
      ['no title', { source, price, quantityAvailable }],
      ['an empty title', { ...BODY, title: '' }],
      ['a blank title', { ...BODY, title: '   ' }],
      ['a title of 81 characters', { ...BODY, title: 'T'.repeat(81) }],
      ['no price', { source, title, quantityAvailable }],
      ['a price sent as a number', { ...BODY, price: 49.9 }],
      ['a price of zero', { ...BODY, price: '0' }],
      ['a price with 3 decimals', { ...BODY, price: '49.999' }],
      ['a price above the maximum', { ...BODY, price: '1000000.01' }],
      ['no quantity', { source, title, price }],
      ['a quantity of zero', { ...BODY, quantityAvailable: 0 }],
      ['a quantity above the maximum', { ...BODY, quantityAvailable: 100_001 }],
      ['a quantity that is not an integer', { ...BODY, quantityAvailable: 1.5 }],
      ['a mode', { ...BODY, mode: 'VALIDATE' }],
      ['an operation mode', { ...BODY, operationMode: 'VALIDATE' }],
      ['options', { ...BODY, options: { operationMode: 'VALIDATE' } }],
      ['an unknown field in source', { ...BODY, source: { ...source, mode: 'VALIDATE' } }],
    ])(
      'should answer 400 VALIDATION_ERROR, without any eBay call, for %s',
      async (_label, body) => {
        // Given
        const page = new ValidationPage();

        // When
        const res = await page.validate(body);

        // Then
        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe('VALIDATION_ERROR');
        expect(res.body.error.details.issues).not.toHaveLength(0);
        expect(page.ebayCalls()).toEqual([]);
      },
    );

    it.each([
      ['a title of 1 character', { title: 'T' }],
      ['the highest price', { price: '1000000' }],
      ['a quantity of 1', { quantityAvailable: 1 }],
      ['the highest quantity', { quantityAvailable: 100_000 }],
    ])('should accept %s', async (_label, change) => {
      // Given
      const page = new ValidationPage();

      // When
      const res = await page.validate({ ...BODY, ...change });

      // Then
      expect(res.status).toBe(200);
      expect(page.validationRequests()).toHaveLength(1);
    });

    it('should send the title trimmed, counting its length after trimming', async () => {
      // Given
      const page = new ValidationPage();
      const trimmed = 'T'.repeat(80);

      // When
      const res = await page.validate({ ...BODY, title: `  ${trimmed}  ` });

      // Then
      expect(res.status).toBe(200);
      expect(page.validationRequests()[0].body.variables.input.product.title).toBe(trimmed);
    });
  });

  describe('source listing refused', () => {
    it.each([
      ['an ended listing', { SellingStatus: sellingStatus('Completed') }, 'LISTING_ENDED'],
      [
        'a listing with variations',
        {
          Variations: xml({
            Variation: '<StartPrice currencyID="EUR">10.00</StartPrice><Quantity>1</Quantity>',
          }),
        },
        'LISTING_HAS_VARIATIONS',
      ],
      ['an auction', { ListingType: 'Chinese' }, 'LISTING_NOT_SUPPORTED'],
      [
        'a listing without business policies',
        { SellerProfiles: undefined },
        'LISTING_NOT_SUPPORTED',
      ],
    ])('should answer 409 for %s, without any call for the target', async (_label, item, code) => {
      // Given
      const page = new ValidationPage({ item: getItemResponse(item) });

      // When
      const res = await page.validate();

      // Then
      expect(res.status).toBe(409);
      expect(res.body.error).toMatchObject({ code, details: { account: 'source' } });
      expect(page.policyReads()).toEqual([]);
      expect(page.validationRequests()).toEqual([]);
    });

    it.each([
      ['an unknown listing', tradingFailure('17')],
      [
        "another seller's listing",
        getItemResponse({
          Seller: xml({ UserID: 'someone_else' }),
          SellingStatus: sellingStatus(),
        }),
      ],
    ])('should answer 404 NOT_FOUND on the source for %s', async (_label, item) => {
      // Given
      const page = new ValidationPage({ item });

      // When
      const res = await page.validate();

      // Then
      expect(res.status).toBe(404);
      expect(res.body.error).toMatchObject({ code: 'NOT_FOUND', details: { account: 'source' } });
      expect(page.policyReads()).toEqual([]);
      expect(page.validationRequests()).toEqual([]);
    });
  });

  describe('business policies of the target', () => {
    it('should answer 409 BUSINESS_POLICY_NOT_FOUND with every missing one, without validation', async () => {
      // Given
      const page = new ValidationPage({
        policies: {
          ...POLICIES,
          fulfillment_policy: { total: 0 },
          return_policy: { total: 0 },
        },
      });

      // When
      const res = await page.validate();

      // Then
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('BUSINESS_POLICY_NOT_FOUND');
      expect(res.body.error.details).toEqual({
        account: 'target',
        missing: [
          { type: 'SHIPPING', name: 'Livraison 48h' },
          { type: 'RETURN', name: 'Retours 30 jours' },
        ],
      });
      expect(page.validationRequests()).toEqual([]);
    });
  });

  describe('refused token on the policy lists', () => {
    it('should refresh once and read the lists again', async () => {
      // Given
      const page = new ValidationPage();
      const answer = page.ebayRequest.get.getMockImplementation() as (
        url: string,
        config?: unknown,
      ) => Promise<{ data: unknown }>;
      page.ebayRequest.get.mockImplementation(async (url: string, config?: unknown) => {
        const { headers } = Object(config) as { headers?: { Authorization?: string } };
        if (url.includes('/sell/account/') && headers?.Authorization === 'Bearer access-target') {
          throw refusedToken();
        }
        return answer(url, config);
      });

      // When
      const res = await page.validate();

      // Then
      expect(res.status).toBe(200);
      expect(res.body.valid).toBe(true);
      expect(page.ebayRequest.postForm).toHaveBeenCalledTimes(1);
      expect(page.policyReads()).toHaveLength(6);
      expect(page.validationRequests()).toHaveLength(1);
    });
  });

  describe('account errors', () => {
    const needsReauth = (of: Account): Account => ({ ...of, status: 'NEEDS_REAUTH' });

    it.each<[string, Scenario, number, string, 'source' | 'target']>([
      ['an unknown source account', { source: null }, 404, 'NOT_FOUND', 'source'],
      ['an unknown target account', { target: null }, 404, 'NOT_FOUND', 'target'],
      [
        'a source to reconnect',
        { source: needsReauth(SOURCE) },
        409,
        'EBAY_AUTH_REQUIRED',
        'source',
      ],
      [
        'a target to reconnect',
        { target: needsReauth(TARGET) },
        409,
        'EBAY_AUTH_REQUIRED',
        'target',
      ],
      [
        'a source without the read scope',
        { source: { ...SOURCE, scopes: [] } },
        409,
        'EBAY_AUTH_REQUIRED',
        'source',
      ],
      [
        'a target without sell.listing',
        { target: { ...TARGET, scopes: [ACCOUNT_READ_SCOPE] } },
        409,
        'EBAY_SCOPE_MISSING',
        'target',
      ],
      [
        'a target without sell.account.readonly',
        { target: { ...TARGET, scopes: [LISTING_SCOPE] } },
        409,
        'EBAY_SCOPE_MISSING',
        'target',
      ],
    ])(
      'should name the account of %s, without any eBay call for the target',
      async (_label, scenario, status, code, side) => {
        // Given
        const page = new ValidationPage(scenario);

        // When
        const res = await page.validate();

        // Then
        expect(res.status).toBe(status);
        expect(res.body.error).toMatchObject({ code, details: { account: side } });
        expect(page.policyReads()).toEqual([]);
        expect(page.validationRequests()).toEqual([]);
        expect(page.accountStore.markNeedsReauth).not.toHaveBeenCalled();
        expect(page.tokenStore.get).not.toHaveBeenCalledWith(
          side === 'source' ? SOURCE_ID : TARGET_ID,
        );
        expect(page.ebayRequest.postForm).not.toHaveBeenCalled();
      },
    );

    it.each<[string, Scenario, number, string, 'source' | 'target']>([
      [
        'a refused source token',
        { item: tradingFailure('931') },
        502,
        'EBAY_AUTH_EXPIRED',
        'source',
      ],
      ['a refused target token', { policies: refusedToken() }, 502, 'EBAY_AUTH_EXPIRED', 'target'],
      [
        'an eBay failure on the source',
        { item: tradingFailure('10007', 'SystemError') },
        502,
        'EBAY_API_ERROR',
        'source',
      ],
      [
        'an eBay failure on the policies',
        { policies: httpError(500) },
        502,
        'EBAY_API_ERROR',
        'target',
      ],
      [
        'the quota reached on the source',
        { item: tradingFailure('518') },
        429,
        'EBAY_RATE_LIMIT',
        'source',
      ],
    ])('should name the account of %s', async (_label, scenario, status, code, side) => {
      // Given
      const page = new ValidationPage(scenario);

      // When
      const res = await page.validate();

      // Then
      expect(res.status).toBe(status);
      expect(res.body.error).toMatchObject({ code, details: { account: side } });
      expect(page.validationRequests()).toEqual([]);
      expect(page.logger.text()).not.toContain(SECRET_BODY_MARKER);
    });

    it('should keep the other details when it names the account', async () => {
      // Given
      const page = new ValidationPage({ item: tradingFailure('21919') });

      // When
      const res = await page.validate();

      // Then
      expect(res.status).toBe(422);
      expect(res.body.error).toMatchObject({
        code: 'EBAY_REQUEST_REJECTED',
        details: { account: 'source', ebayErrorCode: 21919 },
      });
    });
  });

  describe('failure of the validation request: sent once, never replayed', () => {
    it.each<[string, unknown, number, string]>([
      ['a refused token (401)', refusedToken(), 502, 'EBAY_AUTH_EXPIRED'],
      ['a timeout', httpError(undefined, undefined, 'ECONNABORTED'), 502, 'EBAY_API_ERROR'],
      ['an HTTP 409', httpError(409), 409, 'EBAY_CONFLICT'],
      ['an HTTP 422', httpError(422), 502, 'EBAY_API_ERROR'],
      ['an HTTP 429', httpError(429), 429, 'EBAY_RATE_LIMIT'],
      ['an HTTP 500', httpError(500), 502, 'EBAY_API_ERROR'],
      ['an HTTP 500 validating listing 0', httpError(500, accepted()), 502, 'EBAY_API_ERROR'],
      ['an HTTP 502', httpError(502), 502, 'EBAY_API_ERROR'],
      ['an HTTP 503', httpError(503), 502, 'EBAY_API_ERROR'],
      ['the quota', graphqlError('RATE_LIMITED'), 429, 'EBAY_RATE_LIMIT'],
      ['a refused value', graphqlError('BAD_INPUT_VALUE'), 502, 'EBAY_API_ERROR'],
    ])('should answer %s on the target', async (_label, validation, status, code) => {
      // Given
      const page = new ValidationPage({ validation });

      // When
      const res = await page.validate();

      // Then
      expect(res.status).toBe(status);
      expect(res.body.error).toMatchObject({ code, details: { account: 'target' } });
      expect(page.validationRequests()).toHaveLength(1);
      expect(res.text).not.toContain(SECRET_BODY_MARKER);
      expect(page.logger.text()).not.toContain(SECRET_BODY_MARKER);
    });
  });

  describe('API keys', () => {
    it('should answer 403 API_KEY_READ_ONLY to the read-only key, without any eBay call', async () => {
      // Given
      const page = new ValidationPage();

      // When
      const res = await page.validate(BODY, { key: READONLY_API_KEY });

      // Then
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('API_KEY_READ_ONLY');
      expect(page.ebayCalls()).toEqual([]);
    });
  });
});
