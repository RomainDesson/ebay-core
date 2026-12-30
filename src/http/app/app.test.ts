import request from 'supertest';
import type { AppConfig } from '../../config/env';
import { AppError, toLogSafe } from '../../errors';
import { makeTestLogger } from '../../logging/testLogger';
import type {
  AccountServicePort,
  FeedbackServicePort,
  ListingServicePort,
  OrderServicePort,
} from '../routes/types';
import { createApp, PUBLIC_ROUTES } from '.';

type HttpConfig = AppConfig['http'];

const API_KEY = 'test-gateway-api-key-0123456789abcdef';
const AUTH = { Authorization: `Bearer ${API_KEY}` };

const HTTP: HttpConfig = {
  apiKey: API_KEY,
  rateLimit: { windowMs: 60_000, max: 1000, publicMax: 1000 },
  trustProxy: 0,
  corsOrigins: [],
  scopedApiKeys: [],
};

const RETURN_URL = 'https://app.example.com/connected?tab=ebay';

const ACCOUNT = {
  id: '11111111-2222-4333-8444-555555555555',
  label: 'Shop',
  status: 'PENDING' as const,
  ebayUserId: null,
  marketplaceId: 'EBAY_FR',
  scopes: ['scope'],
  createdAt: new Date('2026-12-03T10:00:00Z'),
};
const SUMMARY = {
  id: ACCOUNT.id,
  label: ACCOUNT.label,
  ebayUserId: 'ebay-user-1',
  status: 'CONNECTED' as const,
  marketplaceId: ACCOUNT.marketplaceId,
  createdAt: ACCOUNT.createdAt,
  reconnectRequired: false,
};
const PENDING_SUMMARY = {
  id: ACCOUNT.id,
  label: ACCOUNT.label,
  ebayUserId: null,
  status: 'PENDING' as const,
  marketplaceId: ACCOUNT.marketplaceId,
  createdAt: ACCOUNT.createdAt,
  reconnectRequired: false,
};
const AUTH_URL = 'https://auth.sandbox.ebay.com/oauth2/authorize?state=signed';

const makeAccountService = (): jest.Mocked<AccountServicePort> => ({
  createAccount: jest.fn().mockResolvedValue({ account: PENDING_SUMMARY, authUrl: AUTH_URL }),
  completeAuthorization: jest.fn().mockResolvedValue({ ...ACCOUNT, status: 'CONNECTED' }),
  callbackReturn: jest.fn(),
  getSellerIdentity: jest.fn(),
  listAccounts: jest.fn().mockResolvedValue({ items: [], page: 1, pageSize: 25, total: 0 }),
  getAccount: jest.fn(),
  renameAccount: jest.fn(),
  reauthorizeAccount: jest.fn(),
  deleteAccount: jest.fn(),
});

/** Builds the app with a generous rate limit unless `http` is given. */
const makeListingService = (): jest.Mocked<ListingServicePort> => ({
  listListings: jest.fn(),
  getListing: jest.fn(),
  updateListing: jest.fn(),
  updateVariation: jest.fn(),
  endListing: jest.fn(),
  validateListing: jest.fn(),
});

const makeOrderService = (): jest.Mocked<OrderServicePort> => ({
  listOrders: jest.fn(),
  getOrder: jest.fn(),
  shipOrder: jest.fn(),
  sendMessage: jest.fn(),
  listConversations: jest.fn(),
  getConversation: jest.fn(),
});

const makeFeedbackService = (): jest.Mocked<FeedbackServicePort> => ({
  listFeedback: jest.fn(),
});

const makeApp = (
  http: HttpConfig = HTTP,
  accountService: AccountServicePort = makeAccountService(),
  listingService: ListingServicePort = makeListingService(),
  orderService: OrderServicePort = makeOrderService(),
) =>
  createApp({
    services: {
      accountService,
      listingService,
      orderService,
      feedbackService: makeFeedbackService(),
    },
    http,
    logSerializer: toLogSafe,
    logger: makeTestLogger().logger,
  });

describe('createApp', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('GET /health', () => {
    it('should return 200 with { status: "ok" }', async () => {
      const res = await request(makeApp()).get('/health');

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ status: 'ok' });
    });
  });

  describe('HEAD /health', () => {
    it('should return 200 with no body', async () => {
      const res = await request(makeApp()).head('/health');

      expect(res.status).toBe(200);
      expect(res.text ?? '').toBe('');
    });
  });

  describe('POST /accounts', () => {
    it('should create the account and return it with its authorization URL', async () => {
      const accountService = makeAccountService();

      const res = await request(makeApp(HTTP, accountService))
        .post('/accounts')
        .set(AUTH)
        .send({ label: 'Shop' });

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        account: { ...PENDING_SUMMARY, createdAt: ACCOUNT.createdAt.toISOString() },
        authUrl: AUTH_URL,
      });
      expect(accountService.createAccount).toHaveBeenCalledWith('Shop', undefined);
    });

    it('should forward the returnUrl of the body to the service', async () => {
      // Given
      const accountService = makeAccountService();

      // When
      await request(makeApp(HTTP, accountService))
        .post('/accounts')
        .set(AUTH)
        .send({ label: 'Shop', returnUrl: RETURN_URL });

      // Then
      expect(accountService.createAccount).toHaveBeenCalledWith('Shop', RETURN_URL);
    });

    it('should pass a missing label to the service and render its validation error', async () => {
      const accountService = makeAccountService();
      accountService.createAccount.mockRejectedValue(
        new AppError('VALIDATION_ERROR', 'label is required'),
      );

      const res = await request(makeApp(HTTP, accountService)).post('/accounts').set(AUTH);

      expect(accountService.createAccount).toHaveBeenCalledWith(undefined, undefined);
      expect(res.status).toBe(400);
      expect(res.body).toEqual({
        error: { code: 'VALIDATION_ERROR', message: 'label is required' },
      });
    });
  });

  describe('account management routes', () => {
    const NOT_FOUND = new AppError('NOT_FOUND', 'Account not found');
    const NOT_FOUND_BODY = { error: { code: 'NOT_FOUND', message: 'Account not found' } };

    describe('GET /accounts', () => {
      it('should list the accounts', async () => {
        const accountService = makeAccountService();
        accountService.listAccounts.mockResolvedValue({
          items: [SUMMARY],
          page: 1,
          pageSize: 25,
          total: 1,
        });

        const res = await request(makeApp(HTTP, accountService)).get('/accounts').set(AUTH);

        expect(res.status).toBe(200);
        expect(res.body).toEqual({
          items: [{ ...SUMMARY, createdAt: '2026-12-03T10:00:00.000Z' }],
          page: 1,
          pageSize: 25,
          total: 1,
        });
      });

      it('should pass the raw query string parameters to the service', async () => {
        const accountService = makeAccountService();

        await request(makeApp(HTTP, accountService)).get('/accounts?page=2&pageSize=10').set(AUTH);

        expect(accountService.listAccounts).toHaveBeenCalledWith({ page: '2', pageSize: '10' });
      });

      it('should answer 400 VALIDATION_ERROR with details for an invalid query', async () => {
        const accountService = makeAccountService();
        accountService.listAccounts.mockRejectedValue(
          new AppError('VALIDATION_ERROR', 'Invalid query', {
            details: { issues: [{ path: 'page', message: 'Too small' }] },
          }),
        );

        const res = await request(makeApp(HTTP, accountService)).get('/accounts?page=0').set(AUTH);

        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe('VALIDATION_ERROR');
        expect(res.body.error.details).toEqual({
          issues: [{ path: 'page', message: 'Too small' }],
        });
      });
    });

    describe('GET /accounts/:id', () => {
      it('should pass reconnectRequired through to the JSON body', async () => {
        // Given
        const accountService = makeAccountService();
        accountService.getAccount.mockResolvedValue({
          ...SUMMARY,
          reconnectRequired: true,
          refreshTokenExpiresAt: null,
        });

        // When
        const res = await request(makeApp(HTTP, accountService))
          .get(`/accounts/${ACCOUNT.id}`)
          .set(AUTH);

        // Then
        expect(res.status).toBe(200);
        expect(res.body.reconnectRequired).toBe(true);
      });

      it('should return the account with its refresh token expiry', async () => {
        const accountService = makeAccountService();
        accountService.getAccount.mockResolvedValue({
          ...SUMMARY,
          refreshTokenExpiresAt: new Date('2027-06-01T00:00:00Z'),
        });

        const res = await request(makeApp(HTTP, accountService))
          .get(`/accounts/${ACCOUNT.id}`)
          .set(AUTH);

        expect(res.status).toBe(200);
        expect(res.body).toEqual({
          ...SUMMARY,
          createdAt: '2026-12-03T10:00:00.000Z',
          refreshTokenExpiresAt: '2027-06-01T00:00:00.000Z',
        });
        expect(accountService.getAccount).toHaveBeenCalledWith(ACCOUNT.id);
      });

      it('should answer 404 in the unified error format', async () => {
        const accountService = makeAccountService();
        accountService.getAccount.mockRejectedValue(NOT_FOUND);

        const res = await request(makeApp(HTTP, accountService))
          .get(`/accounts/${ACCOUNT.id}`)
          .set(AUTH);

        expect(res.status).toBe(404);
        expect(res.body).toEqual(NOT_FOUND_BODY);
      });
    });

    describe('PATCH /accounts/:id', () => {
      it('should rename the account', async () => {
        const accountService = makeAccountService();
        accountService.renameAccount.mockResolvedValue({ ...SUMMARY, label: 'New' });

        const res = await request(makeApp(HTTP, accountService))
          .patch(`/accounts/${ACCOUNT.id}`)
          .set(AUTH)
          .send({ label: 'New' });

        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ id: ACCOUNT.id, label: 'New' });
        expect(accountService.renameAccount).toHaveBeenCalledWith(ACCOUNT.id, 'New');
      });

      it('should pass a missing label through to the service and answer its 400', async () => {
        const accountService = makeAccountService();
        accountService.renameAccount.mockRejectedValue(
          new AppError('VALIDATION_ERROR', 'label must be a non-empty string'),
        );

        const res = await request(makeApp(HTTP, accountService))
          .patch(`/accounts/${ACCOUNT.id}`)
          .set(AUTH)
          .send({});

        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe('VALIDATION_ERROR');
        expect(accountService.renameAccount).toHaveBeenCalledWith(ACCOUNT.id, undefined);
      });

      it('should answer 404 for an unknown account', async () => {
        const accountService = makeAccountService();
        accountService.renameAccount.mockRejectedValue(NOT_FOUND);

        const res = await request(makeApp(HTTP, accountService))
          .patch(`/accounts/${ACCOUNT.id}`)
          .set(AUTH)
          .send({ label: 'New' });

        expect(res.status).toBe(404);
        expect(res.body).toEqual(NOT_FOUND_BODY);
      });
    });

    describe('POST /accounts/:id/reauth', () => {
      it('should return a new authorization URL', async () => {
        const accountService = makeAccountService();
        accountService.reauthorizeAccount.mockResolvedValue({ authUrl: AUTH_URL });

        const res = await request(makeApp(HTTP, accountService))
          .post(`/accounts/${ACCOUNT.id}/reauth`)
          .set(AUTH);

        expect(res.status).toBe(200);
        expect(res.body).toEqual({ authUrl: AUTH_URL });
        expect(accountService.reauthorizeAccount).toHaveBeenCalledWith(ACCOUNT.id, undefined);
      });

      it('should forward the returnUrl of the body to the service', async () => {
        // Given
        const accountService = makeAccountService();
        accountService.reauthorizeAccount.mockResolvedValue({ authUrl: AUTH_URL });

        // When
        await request(makeApp(HTTP, accountService))
          .post(`/accounts/${ACCOUNT.id}/reauth`)
          .set(AUTH)
          .send({ returnUrl: RETURN_URL });

        // Then
        expect(accountService.reauthorizeAccount).toHaveBeenCalledWith(ACCOUNT.id, RETURN_URL);
      });

      it.each([
        ['an unknown account', NOT_FOUND, 404],
        [
          'a connected account',
          new AppError('ACCOUNT_ALREADY_CONNECTED', 'Account is already connected'),
          409,
        ],
      ])('should answer %s in the unified error format', async (_label, failure, status) => {
        const accountService = makeAccountService();
        accountService.reauthorizeAccount.mockRejectedValue(failure);

        const res = await request(makeApp(HTTP, accountService))
          .post(`/accounts/${ACCOUNT.id}/reauth`)
          .set(AUTH);

        expect(res.status).toBe(status);
        expect(res.body).toEqual({ error: { code: failure.code, message: failure.message } });
      });
    });

    describe('DELETE /accounts/:id', () => {
      it('should delete the account', async () => {
        const accountService = makeAccountService();
        accountService.deleteAccount.mockResolvedValue(undefined);

        const res = await request(makeApp(HTTP, accountService))
          .delete(`/accounts/${ACCOUNT.id}`)
          .set(AUTH);

        expect(res.status).toBe(200);
        expect(res.body).toEqual({ id: ACCOUNT.id, deleted: true });
        expect(accountService.deleteAccount).toHaveBeenCalledWith(ACCOUNT.id);
      });

      it('should answer 404 for an unknown account', async () => {
        const accountService = makeAccountService();
        accountService.deleteAccount.mockRejectedValue(NOT_FOUND);

        const res = await request(makeApp(HTTP, accountService))
          .delete(`/accounts/${ACCOUNT.id}`)
          .set(AUTH);

        expect(res.status).toBe(404);
        expect(res.body).toEqual(NOT_FOUND_BODY);
      });
    });
  });

  describe('GET /accounts/:id/me', () => {
    const IDENTITY = {
      accountId: ACCOUNT.id,
      ebayUserId: 'ebay-user-1',
      username: 'seller',
      accountType: 'INDIVIDUAL',
      registrationMarketplaceId: 'EBAY_FR',
    };

    it('should return the seller identity of the account', async () => {
      const accountService = makeAccountService();
      accountService.getSellerIdentity.mockResolvedValue(IDENTITY);

      const res = await request(makeApp(HTTP, accountService))
        .get(`/accounts/${ACCOUNT.id}/me`)
        .set(AUTH);

      expect(res.status).toBe(200);
      expect(res.body).toEqual(IDENTITY);
      expect(accountService.getSellerIdentity).toHaveBeenCalledWith(ACCOUNT.id);
    });

    it.each([
      ['an unknown account', new AppError('NOT_FOUND', 'Account not found'), 404],
      [
        'an account to re-authorize',
        new AppError('EBAY_AUTH_REQUIRED', 'eBay authentication required'),
        409,
      ],
      ['an eBay failure', new AppError('EBAY_API_ERROR', 'eBay API request failed'), 502],
    ])('should answer %s in the unified error format', async (_label, failure, status) => {
      const accountService = makeAccountService();
      accountService.getSellerIdentity.mockRejectedValue(failure);

      const res = await request(makeApp(HTTP, accountService))
        .get(`/accounts/${ACCOUNT.id}/me`)
        .set(AUTH);

      expect(res.status).toBe(status);
      expect(res.body).toEqual({ error: { code: failure.code, message: failure.message } });
    });
  });

  describe('GET /accounts/:id/listings', () => {
    it('should return the page given by the listing service, with the id and the raw query', async () => {
      // Given
      const listingService = makeListingService();
      const page = { items: [], page: 2, pageSize: 10, total: 0 };
      listingService.listListings.mockResolvedValue(page);

      // When
      const res = await request(makeApp(HTTP, makeAccountService(), listingService))
        .get(`/accounts/${ACCOUNT.id}/listings?status=active&page=2&pageSize=10`)
        .set(AUTH);

      // Then
      expect(res.status).toBe(200);
      expect(res.body).toEqual(page);
      expect(listingService.listListings).toHaveBeenCalledWith(ACCOUNT.id, {
        status: 'active',
        page: '2',
        pageSize: '10',
      });
    });
  });

  describe('GET /auth/ebay/callback', () => {
    it('should complete the authorization and render an HTML page with the label', async () => {
      const accountService = makeAccountService();

      const res = await request(makeApp(HTTP, accountService)).get(
        '/auth/ebay/callback?code=xyz&state=st',
      );

      expect(res.status).toBe(200);
      expect(res.type).toBe('text/html');
      expect(res.text).toContain('Shop');
      expect(res.text).toMatch(/connected/i);
      expect(accountService.completeAuthorization).toHaveBeenCalledWith({
        code: 'xyz',
        state: 'st',
        error: undefined,
      });
    });

    it('should forward the eBay error parameter and ignore non-string values', async () => {
      const accountService = makeAccountService();

      await request(makeApp(HTTP, accountService)).get(
        '/auth/ebay/callback?error=access_denied&code=a&code=b',
      );

      expect(accountService.completeAuthorization).toHaveBeenCalledWith({
        code: undefined,
        state: undefined,
        error: 'access_denied',
      });
    });

    it('should escape the label in the page', async () => {
      const accountService = makeAccountService();
      accountService.completeAuthorization.mockResolvedValue({
        ...ACCOUNT,
        label: `<script>alert("x")</script>&'`,
      });

      const res = await request(makeApp(HTTP, accountService)).get(
        '/auth/ebay/callback?code=xyz&state=st',
      );

      expect(res.text).not.toContain('<script>');
      expect(res.text).toContain('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;&amp;&#39;');
    });

    it.each([
      ['an invalid state', new AppError('VALIDATION_ERROR', 'Invalid OAuth state'), 400],
      ['a refusal', new AppError('EBAY_AUTH_REQUIRED', 'eBay authorization was denied'), 409],
      ['an unknown account', new AppError('NOT_FOUND', 'Account not found'), 404],
      ['a failed exchange', new AppError('EBAY_API_ERROR', 'eBay API error (status 400)'), 502],
    ])('should render %s as an HTML error page', async (_label, failure, status) => {
      const accountService = makeAccountService();
      accountService.completeAuthorization.mockRejectedValue(failure);

      const res = await request(makeApp(HTTP, accountService)).get(
        '/auth/ebay/callback?code=xyz&state=st',
      );

      expect(res.status).toBe(status);
      expect(res.type).toBe('text/html');
      expect(res.text).toContain(failure.message);
      expect(res.text).toContain(failure.code);
    });

    it.each([
      ['EBAY_ACCOUNT_MISMATCH', 'Account belongs to another eBay seller <b>x</b>'],
      ['EBAY_ACCOUNT_ALREADY_LINKED', 'Seller already linked to another account <b>x</b>'],
    ] as const)('should render %s as a 409 HTML page with escaped text', async (code, message) => {
      const accountService = makeAccountService();
      accountService.completeAuthorization.mockRejectedValue(new AppError(code, message));

      const res = await request(makeApp(HTTP, accountService)).get(
        '/auth/ebay/callback?code=xyz&state=st',
      );

      expect(res.status).toBe(409);
      expect(res.type).toBe('text/html');
      expect(res.text).toContain(code);
      expect(res.text).toContain('&lt;b&gt;x&lt;/b&gt;');
      expect(res.text).not.toContain('<b>x</b>');
    });

    it('should render an unexpected error as a generic HTML 500 page', async () => {
      const accountService = makeAccountService();
      accountService.completeAuthorization.mockRejectedValue(new Error('<b>boom</b>'));

      const res = await request(makeApp(HTTP, accountService)).get(
        '/auth/ebay/callback?code=xyz&state=st',
      );

      expect(res.status).toBe(500);
      expect(res.type).toBe('text/html');
      expect(res.text).toContain('INTERNAL_ERROR');
      expect(res.text).not.toContain('boom');
    });
  });

  describe('GET /auth/ebay/callback with a return target', () => {
    const TARGET = { accountId: ACCOUNT.id, returnUrl: RETURN_URL };
    const CALLBACK = '/auth/ebay/callback?code=xyz&state=st';

    const makeTargetedService = () => {
      const accountService = makeAccountService();
      accountService.callbackReturn.mockReturnValue(TARGET);
      return accountService;
    };

    it('should look the target up from the state of the query', async () => {
      // Given
      const accountService = makeTargetedService();

      // When
      await request(makeApp(HTTP, accountService)).get(CALLBACK);

      // Then
      expect(accountService.callbackReturn).toHaveBeenCalledWith('st');
    });

    it('should look the target up with undefined when the state is not a string', async () => {
      // Given
      const accountService = makeTargetedService();

      // When
      await request(makeApp(HTTP, accountService)).get(
        '/auth/ebay/callback?code=xyz&state=a&state=b',
      );

      // Then
      expect(accountService.callbackReturn).toHaveBeenCalledWith(undefined);
    });

    it('should answer 303 to the return URL with the account id and result=connected on success', async () => {
      // Given
      const accountService = makeTargetedService();

      // When
      const res = await request(makeApp(HTTP, accountService)).get(CALLBACK);

      // Then
      expect(res.status).toBe(303);
      const location = new URL(res.headers.location);
      expect(location.origin + location.pathname).toBe('https://app.example.com/connected');
      expect(location.searchParams.get('tab')).toBe('ebay');
      expect(location.searchParams.get('accountId')).toBe(ACCOUNT.id);
      expect(location.searchParams.get('result')).toBe('connected');
      expect(accountService.completeAuthorization).toHaveBeenCalledWith({
        code: 'xyz',
        state: 'st',
        error: undefined,
      });
    });

    it('should answer 303 with result=error and the code, without message nor details, on an AppError', async () => {
      // Given
      const accountService = makeTargetedService();
      accountService.completeAuthorization.mockRejectedValue(
        new AppError('EBAY_ACCOUNT_ALREADY_LINKED', 'Seller already linked MESSAGE-MARKER', {
          details: { accountId: 'DETAILS-MARKER' },
        }),
      );

      // When
      const res = await request(makeApp(HTTP, accountService)).get(CALLBACK);

      // Then
      expect(res.status).toBe(303);
      const location = new URL(res.headers.location);
      expect(location.searchParams.get('accountId')).toBe(ACCOUNT.id);
      expect(location.searchParams.get('result')).toBe('error');
      expect(location.searchParams.get('code')).toBe('EBAY_ACCOUNT_ALREADY_LINKED');
      expect(res.headers.location).not.toContain('MARKER');
    });

    it('should answer 303 with code=INTERNAL_ERROR on a non-AppError and still log it', async () => {
      // Given
      const accountService = makeTargetedService();
      accountService.completeAuthorization.mockRejectedValue(new Error('boom-MARKER'));
      const testLogger = makeTestLogger();
      const app = createApp({
        services: {
          accountService,
          listingService: makeListingService(),
          orderService: makeOrderService(),
          feedbackService: makeFeedbackService(),
        },
        http: HTTP,
        logSerializer: toLogSafe,
        logger: testLogger.logger,
      });

      // When
      const res = await request(app).get(CALLBACK);

      // Then
      expect(res.status).toBe(303);
      expect(new URL(res.headers.location).searchParams.get('code')).toBe('INTERNAL_ERROR');
      expect(res.headers.location).not.toContain('MARKER');
      expect(testLogger.lines().filter((line) => line.level === 50)).toHaveLength(1);
    });

    it('should keep the HTML page when there is no return target', async () => {
      // Given
      const accountService = makeAccountService();
      accountService.callbackReturn.mockReturnValue(undefined);

      // When
      const res = await request(makeApp(HTTP, accountService)).get(CALLBACK);

      // Then
      expect(res.status).toBe(200);
      expect(res.type).toBe('text/html');
      expect(res.headers.location).toBeUndefined();
    });
  });

  describe('unknown routes', () => {
    it('should return a JSON 404 NOT_FOUND', async () => {
      const res = await request(makeApp()).get('/nope').set(AUTH);

      expect(res.status).toBe(404);
      expect(res.headers['content-type']).toMatch(/json/);
      expect(res.body.error.code).toBe('NOT_FOUND');
      expect(res.body.error.message).toContain('GET /nope');
    });
  });

  describe('JSON body parsing', () => {
    it('should answer malformed JSON with 400 INVALID_JSON', async () => {
      const res = await request(makeApp())
        .post('/accounts')
        .set(AUTH)
        .set('Content-Type', 'application/json')
        .send('{"broken": ');

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('INVALID_JSON');
    });

    it('should answer a JSON body larger than 100kb with 413 PAYLOAD_TOO_LARGE', async () => {
      const body = JSON.stringify({ data: 'x'.repeat(110 * 1024) });

      const res = await request(makeApp())
        .post('/accounts')
        .set(AUTH)
        .set('Content-Type', 'application/json')
        .send(body);

      expect(res.status).toBe(413);
      expect(res.body.error.code).toBe('PAYLOAD_TOO_LARGE');
    });

    it('should answer an unsupported charset with 415 UNSUPPORTED_MEDIA_TYPE', async () => {
      const res = await request(makeApp())
        .post('/accounts')
        .set(AUTH)
        .set('Content-Type', 'application/json; charset=latin-9')
        .send('{"a":1}');

      expect(res.status).toBe(415);
      expect(res.body.error.code).toBe('UNSUPPORTED_MEDIA_TYPE');
    });
  });

  describe('API key', () => {
    const UNAUTHORIZED_HEADERS: [string, Record<string, string>][] = [
      ['no Authorization header', {}],
      ['a Basic scheme', { Authorization: `Basic ${Buffer.from('u:p').toString('base64')}` }],
      ['a wrong key', { Authorization: `Bearer ${'x'.repeat(API_KEY.length)}` }],
    ];

    it.each(UNAUTHORIZED_HEADERS)(
      'should reject GET /accounts with %s',
      async (_label, headers) => {
        const res = await request(makeApp()).get('/accounts').set(headers);

        expect(res.status).toBe(401);
        expect(res.headers['www-authenticate']).toBe('Bearer');
        expect(res.body).toEqual({ error: { code: 'UNAUTHORIZED', message: expect.any(String) } });
      },
    );

    it('should return an identical 401 whatever the rejection reason', async () => {
      const responses = await Promise.all(
        UNAUTHORIZED_HEADERS.map(([, headers]) => request(makeApp()).get('/accounts').set(headers)),
      );

      const shapes = responses.map((res) => ({
        status: res.status,
        body: res.body,
        wwwAuthenticate: res.headers['www-authenticate'],
      }));
      expect(shapes[0].status).toBe(401);
      for (const shape of shapes) {
        expect(shape).toEqual(shapes[0]);
      }
    });

    it('should accept GET /accounts with the right key', async () => {
      const res = await request(makeApp()).get('/accounts').set(AUTH);

      expect(res.status).toBe(200);
    });

    it('should not call the service when the key is missing', async () => {
      const accountService = makeAccountService();

      const res = await request(makeApp(HTTP, accountService)).get('/accounts');

      expect(res.status).toBe(401);
      expect(accountService.listAccounts).not.toHaveBeenCalled();
    });

    it('should serve GET /health without a key', async () => {
      const res = await request(makeApp()).get('/health');

      expect(res.status).toBe(200);
    });

    it('should serve HEAD /health without a key', async () => {
      const res = await request(makeApp()).head('/health');

      expect(res.status).toBe(200);
    });

    it.each([
      ['GET /health/', () => request(makeApp()).get('/health/')],
      ['GET /Health', () => request(makeApp()).get('/Health')],
      ['POST /health', () => request(makeApp()).post('/health')],
    ])('should keep %s protected without a key', async (_name, call) => {
      const res = await call();

      expect(res.status).toBe(401);
    });

    it('should serve GET /auth/ebay/callback without a key', async () => {
      const res = await request(makeApp()).get('/auth/ebay/callback?code=xyz');

      expect(res.status).toBe(200);
    });

    it('should protect by default any route that is not declared public', async () => {
      // Routers are mounted after requireApiKey, so any new route is protected unless it is
      // listed in PUBLIC_ROUTES. Without a key: 401; with the key: the request goes through
      // (here to the JSON 404, since /brand-new does not exist).
      const app = makeApp();

      const denied = await request(app).get('/brand-new');
      const allowed = await request(app).get('/brand-new').set(AUTH);

      expect(denied.status).toBe(401);
      expect(denied.body.error.code).toBe('UNAUTHORIZED');
      expect(allowed.status).toBe(404);
      expect(allowed.body.error.code).toBe('NOT_FOUND');
    });

    it('should return 401 on an unknown route without a key', async () => {
      const res = await request(makeApp()).get('/unknown-route');

      expect(res.status).toBe(401);
    });

    it('should use the key given to createApp', async () => {
      const app = createApp({
        services: {
          accountService: makeAccountService(),
          listingService: makeListingService(),
          orderService: makeOrderService(),
          feedbackService: makeFeedbackService(),
        },
        http: { ...HTTP, apiKey: 'z'.repeat(32) },
        logSerializer: toLogSafe,
        logger: makeTestLogger().logger,
      });

      expect((await request(app).get('/accounts').set(AUTH)).status).toBe(401);
      expect(
        (
          await request(app)
            .get('/accounts')
            .set('Authorization', `Bearer ${'z'.repeat(32)}`)
        ).status,
      ).toBe(200);
    });

    it('should export exactly the public routes', () => {
      expect(PUBLIC_ROUTES).toEqual([
        { method: 'GET', path: '/health' },
        { method: 'HEAD', path: '/health' },
        { method: 'GET', path: '/auth/ebay/callback' },
      ]);
    });
  });

  describe('rate limiting', () => {
    const limited = (
      rateLimit: Partial<HttpConfig['rateLimit']>,
      trustProxy: HttpConfig['trustProxy'] = 0,
    ) => makeApp({ ...HTTP, trustProxy, rateLimit: { ...HTTP.rateLimit, ...rateLimit } });

    it('should answer 429 RATE_LIMITED in the unified format on a public route over publicMax', async () => {
      const app = limited({ publicMax: 1 });

      const first = await request(app).get('/auth/ebay/callback?code=xyz&state=st');
      const second = await request(app).get('/auth/ebay/callback?code=xyz&state=st');

      expect(first.status).toBe(200);
      expect(second.status).toBe(429);
      expect(second.body.error.code).toBe('RATE_LIMITED');
      expect(typeof second.body.error.message).toBe('string');
    });

    it('should count the OAuth callback in the per-IP public counter, not per key', async () => {
      const app = limited({ max: 100, publicMax: 1 });

      const first = await request(app).get('/auth/ebay/callback?code=xyz&state=st');
      const second = await request(app).get('/auth/ebay/callback?code=xyz&state=st');
      const withKey = await request(app).get('/accounts').set(AUTH);

      expect(first.status).toBe(200);
      expect(second.status).toBe(429);
      expect(second.body.error.code).toBe('RATE_LIMITED');
      expect(withKey.status).toBe(200);
    });

    it('should create a separate limiter for each app', async () => {
      const first = limited({ publicMax: 1 });
      const second = limited({ publicMax: 1 });

      await request(first).get('/auth/ebay/callback?code=xyz&state=st');
      const res = await request(second).get('/auth/ebay/callback?code=xyz&state=st');

      expect(res.status).toBe(200);
    });

    it('should expose standard RateLimit headers with the configured limit', async () => {
      const res = await request(limited({ max: 7 }))
        .get('/accounts')
        .set(AUTH);

      expect(res.headers['ratelimit-limit'] ?? res.headers['ratelimit-policy']).toContain('7');
    });

    it('should limit authenticated routes per API key with max', async () => {
      const app = limited({ max: 2 });

      const statuses = [];
      for (let i = 0; i < 3; i++) {
        statuses.push((await request(app).get('/accounts').set(AUTH)).status);
      }

      expect(statuses).toEqual([200, 200, 429]);
    });

    it('should count rejected (401) requests per IP, apart from authenticated ones', async () => {
      const app = limited({ max: 100, publicMax: 2 });

      const bad = { Authorization: 'Bearer wrong' };
      const rejected = [];
      for (let i = 0; i < 3; i++) {
        rejected.push((await request(app).get('/accounts').set(bad)).status);
      }
      const authenticated = await request(app).get('/accounts').set(AUTH);

      expect(rejected).toEqual([401, 401, 429]);
      expect(authenticated.status).toBe(200);
    });

    it('should not count authenticated requests in the per-IP counter', async () => {
      const app = limited({ max: 100, publicMax: 1 });

      await request(app).get('/accounts').set(AUTH);
      await request(app).get('/accounts').set(AUTH);
      const res = await request(app).get('/auth/ebay/callback?code=xyz&state=st');

      expect(res.status).toBe(200);
    });

    it('should use X-Forwarded-For to tell clients apart behind a proxy', async () => {
      const app = limited({ publicMax: 1 }, 1);

      const a1 = await request(app)
        .get('/auth/ebay/callback?code=xyz&state=st')
        .set('X-Forwarded-For', '203.0.113.1');
      const a2 = await request(app)
        .get('/auth/ebay/callback?code=xyz&state=st')
        .set('X-Forwarded-For', '203.0.113.1');
      const b = await request(app)
        .get('/auth/ebay/callback?code=xyz&state=st')
        .set('X-Forwarded-For', '203.0.113.2');

      expect([a1.status, a2.status, b.status]).toEqual([200, 429, 200]);
    });

    it('should ignore X-Forwarded-For when trustProxy is 0', async () => {
      const app = limited({ publicMax: 1 }, 0);

      await request(app)
        .get('/auth/ebay/callback?code=xyz&state=st')
        .set('X-Forwarded-For', '203.0.113.1');
      const res = await request(app)
        .get('/auth/ebay/callback?code=xyz&state=st')
        .set('X-Forwarded-For', '203.0.113.2');

      expect(res.status).toBe(429);
    });

    it('should not count /health in the public rate limit, whatever the number of calls', async () => {
      // Given
      const app = limited({ publicMax: 1 });

      // When
      const statuses = [];
      for (let i = 0; i < 5; i++) {
        statuses.push((await request(app).get('/health')).status);
      }

      // Then
      expect(statuses).toEqual([200, 200, 200, 200, 200]);
    });

    it('should not count HEAD /health in the public rate limit', async () => {
      // Given
      const app = limited({ publicMax: 1 });

      // When
      const statuses = [];
      for (let i = 0; i < 3; i++) {
        statuses.push((await request(app).head('/health')).status);
      }

      // Then
      expect(statuses).toEqual([200, 200, 200]);
    });

    it('should not consume the public counter of the other public routes with /health', async () => {
      // Given
      const app = limited({ publicMax: 1 });

      // When
      await request(app).get('/health');
      await request(app).head('/health');
      const first = await request(app).get('/auth/ebay/callback?code=xyz&state=st');
      const second = await request(app).get('/auth/ebay/callback?code=xyz&state=st');

      // Then
      expect(first.status).toBe(200);
      expect(second.status).toBe(429);
    });
  });

  describe('CORS', () => {
    const withOrigins = (corsOrigins: string[]) => makeApp({ ...HTTP, corsOrigins });

    it('should send no Access-Control-Allow-Origin by default', async () => {
      const res = await request(withOrigins([])).get('/health').set('Origin', 'https://a.example');

      expect(res.headers['access-control-allow-origin']).toBeUndefined();
    });

    it('should allow a listed origin only', async () => {
      const app = withOrigins(['https://a.example']);

      const allowed = await request(app).get('/health').set('Origin', 'https://a.example');
      const other = await request(app).get('/health').set('Origin', 'https://b.example');

      expect(allowed.headers['access-control-allow-origin']).toBe('https://a.example');
      expect(other.headers['access-control-allow-origin']).toBeUndefined();
    });

    it('should never answer a wildcard', async () => {
      const res = await request(withOrigins(['https://a.example']))
        .get('/health')
        .set('Origin', 'https://b.example');

      expect(res.headers['access-control-allow-origin']).not.toBe('*');
    });
  });

  describe('hardening', () => {
    it('should not expose x-powered-by', async () => {
      const res = await request(makeApp()).get('/health');

      expect(res.headers['x-powered-by']).toBeUndefined();
    });

    it('should accept a JSON body under the limit', async () => {
      const res = await request(makeApp())
        .post('/anything')
        .set(AUTH)
        .send({ data: 'x'.repeat(1024) });

      expect(res.status).toBe(404);
    });
  });

  describe('request logging', () => {
    const makeLoggedApp = (accountService: AccountServicePort = makeAccountService()) => {
      const testLogger = makeTestLogger();
      const app = createApp({
        services: {
          accountService,
          listingService: makeListingService(),
          orderService: makeOrderService(),
          feedbackService: makeFeedbackService(),
        },
        http: HTTP,
        logSerializer: toLogSafe,
        logger: testLogger.logger,
      });
      return { app, testLogger };
    };

    it('should log one request line without the key, the code, the state nor the body', async () => {
      // Given
      const { app, testLogger } = makeLoggedApp();

      // When
      const res = await request(app)
        .post('/auth/ebay/callback?code=KNOWN_CODE_MARKER&state=KNOWN_STATE_MARKER')
        .set(AUTH)
        .send({ token: 'KNOWN_BODY_MARKER' });

      // Then
      expect(testLogger.lines()).toEqual([
        expect.objectContaining({
          msg: 'request',
          method: 'POST',
          path: '/auth/ebay/callback',
          status: res.status,
          durationMs: expect.any(Number),
        }),
      ]);
      for (const marker of [
        API_KEY,
        'KNOWN_CODE_MARKER',
        'KNOWN_STATE_MARKER',
        'KNOWN_BODY_MARKER',
      ]) {
        expect(testLogger.text()).not.toContain(marker);
      }
    });

    it('should not leak the key, the code and the state when the public callback is called', async () => {
      // Given
      const accountService = makeAccountService();
      accountService.completeAuthorization.mockRejectedValue(
        new AppError('EBAY_API_ERROR', 'eBay API error (status 400)'),
      );
      const { app, testLogger } = makeLoggedApp(accountService);

      // When
      const res = await request(app)
        .get('/auth/ebay/callback?code=KNOWN_CODE_MARKER&state=KNOWN_STATE_MARKER')
        .set(AUTH)
        .set('Cookie', 'session=KNOWN_COOKIE_MARKER');

      // Then
      expect(res.status).toBe(502);
      expect(testLogger.lines()).toContainEqual(
        expect.objectContaining({
          msg: 'request',
          method: 'GET',
          path: '/auth/ebay/callback',
          status: 502,
        }),
      );
      for (const marker of [
        API_KEY,
        'KNOWN_CODE_MARKER',
        'KNOWN_STATE_MARKER',
        'KNOWN_COOKIE_MARKER',
      ]) {
        expect(testLogger.text()).not.toContain(marker);
      }
    });

    it('should log requests refused with 401 and answered with 404', async () => {
      // Given
      const { app, testLogger } = makeLoggedApp();

      // When
      await request(app).get('/accounts');
      await request(app).get('/unknown-route').set(AUTH);

      // Then
      expect(testLogger.lines().map((line) => [line.path, line.status])).toEqual([
        ['/accounts', 401],
        ['/unknown-route', 404],
      ]);
    });

    it('should not log a 4xx as an error', async () => {
      // Given
      const accountService = makeAccountService();
      accountService.getSellerIdentity.mockRejectedValue(new AppError('NOT_FOUND', 'Not found'));
      const { app, testLogger } = makeLoggedApp(accountService);

      // When
      await request(app).get(`/accounts/${ACCOUNT.id}/me`).set(AUTH);

      // Then
      expect(testLogger.lines().filter((line) => line.level === 50)).toEqual([]);
    });
  });

  describe('log serializer', () => {
    it('should log 5xx errors through the injected logSerializer', async () => {
      // Given
      const testLogger = makeTestLogger();
      const logSerializer = jest.fn(() => ({ serialized: 'SERIALIZED_MARKER' }));
      const failure = new AppError('EBAY_API_ERROR', 'eBay down');
      const accountService = makeAccountService();
      accountService.listAccounts.mockRejectedValue(failure);
      const app = createApp({
        services: {
          accountService,
          listingService: makeListingService(),
          orderService: makeOrderService(),
          feedbackService: makeFeedbackService(),
        },
        http: HTTP,
        logSerializer,
        logger: testLogger.logger,
      });

      // When
      await request(app).get('/accounts').set(AUTH);

      // Then
      expect(logSerializer).toHaveBeenCalledWith(failure);
      expect(testLogger.lines().filter((line) => line.level === 50)).toEqual([
        expect.objectContaining({
          msg: 'request failed',
          method: 'GET',
          path: '/accounts',
          error: { serialized: 'SERIALIZED_MARKER' },
        }),
      ]);
    });

    it('should require a logSerializer', () => {
      // Given
      const build = () =>
        // @ts-expect-error logSerializer is required
        createApp({
          services: {
            accountService: makeAccountService(),
            listingService: makeListingService(),
            orderService: makeOrderService(),
            feedbackService: makeFeedbackService(),
          },
          http: HTTP,
        });

      // Then
      expect(build).toEqual(expect.any(Function));
    });
  });

  describe('reads with a trailing slash', () => {
    it('should keep the account list unchanged with a trailing slash', async () => {
      // Given
      const app = makeApp();
      const plain = await request(app).get('/accounts').set(AUTH);

      // When
      const slashed = await request(app).get('/accounts/').set(AUTH);

      // Then
      expect(slashed.status).toBe(plain.status);
      expect(slashed.body).toEqual(plain.body);
    });
  });
});
