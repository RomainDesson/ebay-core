import { inspect } from 'node:util';
import request from 'supertest';
import type { AppConfig, EbayConfig } from '../../config/env';
import type { EbayOAuthClient } from '../../ebay';
import { AppError } from '../../errors';
import { AccountService } from '../../services/accountService';
import { createOAuthStateSigner } from '../../services/oauthState';
import type { AccountDetails, AccountStore } from '../../store/accountStore';
import type { AccountServicePort, EbayServicePort } from '../routes/types';
import { createApp, PUBLIC_ROUTES } from '.';

type HttpConfig = AppConfig['http'];

const makeConfig = (overrides: Partial<EbayConfig> = {}): EbayConfig => ({
  appId: 'TestApp-1234567890',
  certId: 'cert',
  devId: 'dev',
  sandbox: true,
  marketplaceId: 'EBAY_FR',
  ruName: 'Test-RuName',
  ...overrides,
});

const makeService = (overrides: Partial<EbayServicePort> = {}): jest.Mocked<EbayServicePort> =>
  ({
    config: makeConfig(),
    getStatus: jest.fn().mockResolvedValue({ hasToken: false, tokenExpiration: null }),
    getActiveListings: jest.fn(),
    ...overrides,
  }) as jest.Mocked<EbayServicePort>;

const API_KEY = 'test-gateway-api-key-0123456789abcdef';
const AUTH = { Authorization: `Bearer ${API_KEY}` };

const HTTP: HttpConfig = {
  apiKey: API_KEY,
  rateLimit: { windowMs: 60_000, max: 1000, publicMax: 1000 },
  trustProxy: 1,
  corsOrigins: [],
};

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
};
const AUTH_URL = 'https://auth.sandbox.ebay.com/oauth2/authorize?state=signed';

const makeAccountService = (): jest.Mocked<AccountServicePort> => ({
  createAccount: jest.fn().mockResolvedValue({ account: ACCOUNT, authUrl: AUTH_URL }),
  defaultAccountAuthorizationUrl: jest.fn().mockResolvedValue(AUTH_URL),
  completeAuthorization: jest.fn().mockResolvedValue({ ...ACCOUNT, status: 'CONNECTED' }),
  getSellerIdentity: jest.fn(),
  listAccounts: jest.fn().mockResolvedValue([]),
  getAccount: jest.fn(),
  renameAccount: jest.fn(),
  reauthorizeAccount: jest.fn(),
  deleteAccount: jest.fn(),
});

/** Builds the app with a generous rate limit unless `http` is given. */
const makeApp = (
  ebayService: EbayServicePort,
  http: HttpConfig = HTTP,
  accountService: AccountServicePort = makeAccountService(),
) => createApp({ services: { ebayService, accountService }, http });

describe('createApp', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  /** Sets process.env.EBAY_SANDBOX for one test to prove routes ignore it. */
  const withEnvSandbox = async (value: string, run: () => Promise<void>) => {
    const original = process.env.EBAY_SANDBOX;
    process.env.EBAY_SANDBOX = value;
    try {
      await run();
    } finally {
      if (original === undefined) delete process.env.EBAY_SANDBOX;
      else process.env.EBAY_SANDBOX = original;
    }
  };

  describe('GET /health', () => {
    it('should return 200 with { status: "ok" }', async () => {
      const res = await request(makeApp(makeService())).get('/health');

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ status: 'ok' });
    });
  });

  describe('GET /auth/ebay/url', () => {
    it('should return the signed authorization URL of the default account', async () => {
      const accountService = makeAccountService();

      const res = await request(makeApp(makeService(), HTTP, accountService))
        .get('/auth/ebay/url')
        .set(AUTH);

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ authUrl: AUTH_URL });
      expect(accountService.defaultAccountAuthorizationUrl).toHaveBeenCalledTimes(1);
    });
  });

  describe('POST /accounts', () => {
    it('should create the account and return it with its authorization URL', async () => {
      const accountService = makeAccountService();

      const res = await request(makeApp(makeService(), HTTP, accountService))
        .post('/accounts')
        .set(AUTH)
        .send({ label: 'Shop' });

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        account: { ...ACCOUNT, createdAt: ACCOUNT.createdAt.toISOString() },
        authUrl: AUTH_URL,
      });
      expect(accountService.createAccount).toHaveBeenCalledWith('Shop');
    });

    it('should pass a missing label to the service and render its validation error', async () => {
      const accountService = makeAccountService();
      accountService.createAccount.mockRejectedValue(
        new AppError('VALIDATION_ERROR', 'label is required'),
      );

      const res = await request(makeApp(makeService(), HTTP, accountService))
        .post('/accounts')
        .set(AUTH);

      expect(accountService.createAccount).toHaveBeenCalledWith(undefined);
      expect(res.status).toBe(400);
      expect(res.body).toEqual({
        error: { code: 'VALIDATION_ERROR', message: 'label is required' },
      });
    });

    it('should require the gateway key', async () => {
      const accountService = makeAccountService();

      const res = await request(makeApp(makeService(), HTTP, accountService))
        .post('/accounts')
        .send({ label: 'Shop' });

      expect(res.status).toBe(401);
      expect(accountService.createAccount).not.toHaveBeenCalled();
    });
  });

  describe('GET /status', () => {
    it('should report sandbox environment and token state', async () => {
      const ebayService = makeService({
        getStatus: jest.fn().mockResolvedValue({ hasToken: true, tokenExpiration: 1234 }),
      });

      const res = await request(makeApp(ebayService)).get('/status').set(AUTH);

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        status: 'ok',
        environment: 'sandbox',
        hasToken: true,
        tokenExpiration: 1234,
      });
    });

    it('should report production and no token', async () => {
      const ebayService = makeService({ config: makeConfig({ sandbox: false }) });

      const res = await request(makeApp(ebayService)).get('/status').set(AUTH);

      expect(res.body).toEqual({
        status: 'ok',
        environment: 'production',
        hasToken: false,
        tokenExpiration: null,
      });
    });

    it('should derive the environment from the service config, not process.env', async () => {
      await withEnvSandbox('true', async () => {
        const ebayService = makeService({ config: makeConfig({ sandbox: false }) });

        const res = await request(makeApp(ebayService)).get('/status').set(AUTH);

        expect(res.body.environment).toBe('production');
      });
      await withEnvSandbox('false', async () => {
        const res = await request(makeApp(makeService())).get('/status').set(AUTH);

        expect(res.body.environment).toBe('sandbox');
      });
    });
  });

  describe('GET /status failures', () => {
    it('should answer through the error handler when the status cannot be read', async () => {
      jest.spyOn(console, 'error').mockImplementation(() => {});
      const ebayService = makeService({
        getStatus: jest.fn().mockRejectedValue(new Error('database down')),
      });

      const res = await request(makeApp(ebayService)).get('/status').set(AUTH);

      expect(res.status).toBe(500);
      expect(res.body.error.code).toBe('INTERNAL_ERROR');
    });
  });

  describe('account management routes', () => {
    const NOT_FOUND = new AppError('NOT_FOUND', 'Account not found');
    const NOT_FOUND_BODY = { error: { code: 'NOT_FOUND', message: 'Account not found' } };

    describe('GET /accounts', () => {
      it('should list the accounts', async () => {
        const accountService = makeAccountService();
        accountService.listAccounts.mockResolvedValue([SUMMARY]);

        const res = await request(makeApp(makeService(), HTTP, accountService))
          .get('/accounts')
          .set(AUTH);

        expect(res.status).toBe(200);
        expect(res.body).toEqual({
          accounts: [{ ...SUMMARY, createdAt: '2026-12-03T10:00:00.000Z' }],
        });
      });

      it('should require the gateway API key', async () => {
        const accountService = makeAccountService();

        const res = await request(makeApp(makeService(), HTTP, accountService)).get('/accounts');

        expect(res.status).toBe(401);
        expect(accountService.listAccounts).not.toHaveBeenCalled();
      });
    });

    describe('GET /accounts/:id', () => {
      it('should return the account with its refresh token expiry', async () => {
        const accountService = makeAccountService();
        accountService.getAccount.mockResolvedValue({
          ...SUMMARY,
          refreshTokenExpiresAt: new Date('2027-06-01T00:00:00Z'),
        });

        const res = await request(makeApp(makeService(), HTTP, accountService))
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

        const res = await request(makeApp(makeService(), HTTP, accountService))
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

        const res = await request(makeApp(makeService(), HTTP, accountService))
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

        const res = await request(makeApp(makeService(), HTTP, accountService))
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

        const res = await request(makeApp(makeService(), HTTP, accountService))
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

        const res = await request(makeApp(makeService(), HTTP, accountService))
          .post(`/accounts/${ACCOUNT.id}/reauth`)
          .set(AUTH);

        expect(res.status).toBe(200);
        expect(res.body).toEqual({ authUrl: AUTH_URL });
        expect(accountService.reauthorizeAccount).toHaveBeenCalledWith(ACCOUNT.id);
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

        const res = await request(makeApp(makeService(), HTTP, accountService))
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

        const res = await request(makeApp(makeService(), HTTP, accountService))
          .delete(`/accounts/${ACCOUNT.id}`)
          .set(AUTH);

        expect(res.status).toBe(200);
        expect(res.body).toEqual({ id: ACCOUNT.id, deleted: true });
        expect(accountService.deleteAccount).toHaveBeenCalledWith(ACCOUNT.id);
      });

      it('should answer 404 for an unknown account', async () => {
        const accountService = makeAccountService();
        accountService.deleteAccount.mockRejectedValue(NOT_FOUND);

        const res = await request(makeApp(makeService(), HTTP, accountService))
          .delete(`/accounts/${ACCOUNT.id}`)
          .set(AUTH);

        expect(res.status).toBe(404);
        expect(res.body).toEqual(NOT_FOUND_BODY);
      });
    });

    describe('responses never carry a token', () => {
      it('should expose no token field through the real AccountService', async () => {
        // Given a store whose objects carry token-like extra fields
        const leaky = {
          ...ACCOUNT,
          status: 'CONNECTED' as const,
          refreshTokenExpiresAt: null,
          accessToken: 'SECRET_ACCESS_MARKER',
          refreshToken: 'SECRET_REFRESH_MARKER',
          token: { refreshTokenEncrypted: 'SECRET_ENCRYPTED_MARKER' },
        } as unknown as AccountDetails;
        const accountStore: jest.Mocked<AccountStore> = {
          ensureDefaultAccount: jest.fn(),
          setStatus: jest.fn(),
          create: jest.fn(),
          connect: jest.fn(),
          get: jest.fn().mockResolvedValue(leaky),
          list: jest.fn().mockResolvedValue([leaky]),
          getDetails: jest.fn().mockResolvedValue(leaky),
          rename: jest.fn().mockResolvedValue(leaky),
          delete: jest.fn().mockResolvedValue(true),
        };
        const oauthClient: jest.Mocked<EbayOAuthClient> = {
          authorizationUrl: jest.fn((state: string) => `https://auth.example/?state=${state}`),
          exchangeCode: jest.fn(),
          fetchUserId: jest.fn(),
        };
        const accountService = new AccountService({
          accountStore,
          oauthClient,
          ebay: { getSellerIdentity: jest.fn() },
          stateSigner: createOAuthStateSigner('test-oauth-state-secret-0123456789abcdef'),
          marketplaceId: 'EBAY_FR',
          scopes: [],
          defaultAccountId: ACCOUNT.id,
        });
        const agent = request(makeApp(makeService(), HTTP, accountService));
        const id = ACCOUNT.id;

        // When every account route is called
        const responses = [
          await agent.get('/accounts').set(AUTH),
          await agent.get(`/accounts/${id}`).set(AUTH),
          await agent.patch(`/accounts/${id}`).set(AUTH).send({ label: 'New' }),
          await agent.delete(`/accounts/${id}`).set(AUTH),
        ];

        // Then none of them contains a token
        for (const res of responses) {
          expect(res.status).toBe(200);
          expect(res.text).not.toMatch(/SECRET_|accessToken|refreshToken"|"token"/);
        }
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

      const res = await request(makeApp(makeService(), HTTP, accountService))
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
      jest.spyOn(console, 'error').mockImplementation(() => {});
      const accountService = makeAccountService();
      accountService.getSellerIdentity.mockRejectedValue(failure);

      const res = await request(makeApp(makeService(), HTTP, accountService))
        .get(`/accounts/${ACCOUNT.id}/me`)
        .set(AUTH);

      expect(res.status).toBe(status);
      expect(res.body).toEqual({ error: { code: failure.code, message: failure.message } });
    });

    it('should require the gateway API key', async () => {
      const accountService = makeAccountService();

      const res = await request(makeApp(makeService(), HTTP, accountService)).get(
        `/accounts/${ACCOUNT.id}/me`,
      );

      expect(res.status).toBe(401);
      expect(accountService.getSellerIdentity).not.toHaveBeenCalled();
    });
  });

  describe('GET /api/listings', () => {
    it('should return the listings from the service', async () => {
      const ebayService = makeService();
      ebayService.getActiveListings.mockResolvedValue({ total: 1, items: [{ id: '1' }] });

      const res = await request(makeApp(ebayService)).get('/api/listings').set(AUTH);

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ total: 1, items: [{ id: '1' }] });
    });

    it('should render an AppError from the service in the unified format', async () => {
      const ebayService = makeService();
      ebayService.getActiveListings.mockRejectedValue(
        new AppError('EBAY_AUTH_REQUIRED', 'Authentication required'),
      );

      const res = await request(makeApp(ebayService)).get('/api/listings').set(AUTH);

      expect(res.status).toBe(409);
      expect(res.body).toEqual({
        error: { code: 'EBAY_AUTH_REQUIRED', message: 'Authentication required' },
      });
    });

    it('should answer 502 when the eBay authorization has expired', async () => {
      jest.spyOn(console, 'error').mockImplementation(() => {});
      const ebayService = makeService();
      ebayService.getActiveListings.mockRejectedValue(
        new AppError('EBAY_AUTH_EXPIRED', 'eBay authentication expired'),
      );

      const res = await request(makeApp(ebayService)).get('/api/listings').set(AUTH);

      expect(res.status).toBe(502);
      expect(res.body).toEqual({
        error: { code: 'EBAY_AUTH_EXPIRED', message: 'eBay authentication expired' },
      });
    });

    it('should render validation details with a 400', async () => {
      const details = [{ field: 'limit', issue: 'must be a positive integer' }];
      const ebayService = makeService();
      ebayService.getActiveListings.mockRejectedValue(
        new AppError('VALIDATION_ERROR', 'Invalid query', { details }),
      );

      const res = await request(makeApp(ebayService)).get('/api/listings').set(AUTH);

      expect(res.status).toBe(400);
      expect(res.body).toEqual({
        error: { code: 'VALIDATION_ERROR', message: 'Invalid query', details },
      });
    });

    it('should hide unexpected service errors behind 500 INTERNAL_ERROR', async () => {
      jest.spyOn(console, 'error').mockImplementation(() => {});
      const ebayService = makeService();
      ebayService.getActiveListings.mockRejectedValue(new Error('boom'));

      const res = await request(makeApp(ebayService)).get('/api/listings').set(AUTH);

      expect(res.status).toBe(500);
      expect(res.body.error.code).toBe('INTERNAL_ERROR');
      expect(typeof res.body.error.message).toBe('string');
      expect(res.text).not.toContain('boom');
    });
  });

  describe('GET /auth/ebay/callback', () => {
    it('should complete the authorization and render an HTML page with the label', async () => {
      const accountService = makeAccountService();

      const res = await request(makeApp(makeService(), HTTP, accountService)).get(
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

      await request(makeApp(makeService(), HTTP, accountService)).get(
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

      const res = await request(makeApp(makeService(), HTTP, accountService)).get(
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
      jest.spyOn(console, 'error').mockImplementation(() => {});
      const accountService = makeAccountService();
      accountService.completeAuthorization.mockRejectedValue(failure);

      const res = await request(makeApp(makeService(), HTTP, accountService)).get(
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
      jest.spyOn(console, 'error').mockImplementation(() => {});
      const accountService = makeAccountService();
      accountService.completeAuthorization.mockRejectedValue(new AppError(code, message));

      const res = await request(makeApp(makeService(), HTTP, accountService)).get(
        '/auth/ebay/callback?code=xyz&state=st',
      );

      expect(res.status).toBe(409);
      expect(res.type).toBe('text/html');
      expect(res.text).toContain(code);
      expect(res.text).toContain('&lt;b&gt;x&lt;/b&gt;');
      expect(res.text).not.toContain('<b>x</b>');
    });

    it('should render an unexpected error as a generic HTML 500 page', async () => {
      jest.spyOn(console, 'error').mockImplementation(() => {});
      const accountService = makeAccountService();
      accountService.completeAuthorization.mockRejectedValue(new Error('<b>boom</b>'));

      const res = await request(makeApp(makeService(), HTTP, accountService)).get(
        '/auth/ebay/callback?code=xyz&state=st',
      );

      expect(res.status).toBe(500);
      expect(res.type).toBe('text/html');
      expect(res.text).toContain('INTERNAL_ERROR');
      expect(res.text).not.toContain('boom');
    });
  });

  describe('GET /debug/config (removed)', () => {
    it('should return a JSON 404 NOT_FOUND', async () => {
      const res = await request(makeApp(makeService())).get('/debug/config').set(AUTH);

      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('NOT_FOUND');
    });
  });

  describe('unknown routes', () => {
    it('should return a JSON 404 NOT_FOUND', async () => {
      const res = await request(makeApp(makeService())).get('/nope').set(AUTH);

      expect(res.status).toBe(404);
      expect(res.headers['content-type']).toMatch(/json/);
      expect(res.body.error.code).toBe('NOT_FOUND');
      expect(res.body.error.message).toContain('GET /nope');
    });
  });

  describe('JSON body parsing', () => {
    it('should answer malformed JSON with 400 INVALID_JSON', async () => {
      const res = await request(makeApp(makeService()))
        .post('/api/listings')
        .set(AUTH)
        .set('Content-Type', 'application/json')
        .send('{"broken": ');

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('INVALID_JSON');
    });

    it('should answer a JSON body larger than 100kb with 413 PAYLOAD_TOO_LARGE', async () => {
      const body = JSON.stringify({ data: 'x'.repeat(110 * 1024) });

      const res = await request(makeApp(makeService()))
        .post('/api/listings')
        .set(AUTH)
        .set('Content-Type', 'application/json')
        .send(body);

      expect(res.status).toBe(413);
      expect(res.body.error.code).toBe('PAYLOAD_TOO_LARGE');
    });

    it('should answer an unsupported charset with 415 UNSUPPORTED_MEDIA_TYPE', async () => {
      const res = await request(makeApp(makeService()))
        .post('/api/listings')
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

    it.each(UNAUTHORIZED_HEADERS)('should reject GET /status with %s', async (_label, headers) => {
      const res = await request(makeApp(makeService())).get('/status').set(headers);

      expect(res.status).toBe(401);
      expect(res.headers['www-authenticate']).toBe('Bearer');
      expect(res.body).toEqual({ error: { code: 'UNAUTHORIZED', message: expect.any(String) } });
    });

    it('should return an identical 401 whatever the rejection reason', async () => {
      const responses = await Promise.all(
        UNAUTHORIZED_HEADERS.map(([, headers]) =>
          request(makeApp(makeService())).get('/status').set(headers),
        ),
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

    it('should accept GET /status with the right key', async () => {
      const res = await request(makeApp(makeService())).get('/status').set(AUTH);

      expect(res.status).toBe(200);
    });

    it('should not call the service when the key is missing', async () => {
      const ebayService = makeService();

      const res = await request(makeApp(ebayService)).get('/api/listings');

      expect(res.status).toBe(401);
      expect(ebayService.getActiveListings).not.toHaveBeenCalled();
    });

    it('should serve GET /health without a key', async () => {
      const res = await request(makeApp(makeService())).get('/health');

      expect(res.status).toBe(200);
    });

    it('should serve GET /auth/ebay/callback without a key', async () => {
      const res = await request(makeApp(makeService())).get('/auth/ebay/callback?code=xyz');

      expect(res.status).toBe(200);
    });

    it('should protect by default any route that is not declared public', async () => {
      // Routers are mounted after requireApiKey, so any new route is protected unless it is
      // listed in PUBLIC_ROUTES. Without a key: 401; with the key: the request goes through
      // (here to the JSON 404, since /brand-new does not exist).
      const app = makeApp(makeService());

      const denied = await request(app).get('/brand-new');
      const allowed = await request(app).get('/brand-new').set(AUTH);

      expect(denied.status).toBe(401);
      expect(denied.body.error.code).toBe('UNAUTHORIZED');
      expect(allowed.status).toBe(404);
      expect(allowed.body.error.code).toBe('NOT_FOUND');
    });

    it('should return 401 on an unknown route without a key', async () => {
      const res = await request(makeApp(makeService())).get('/unknown-route');

      expect(res.status).toBe(401);
    });

    it('should use the key given to createApp', async () => {
      const app = createApp({
        services: { ebayService: makeService(), accountService: makeAccountService() },
        http: { ...HTTP, apiKey: 'z'.repeat(32) },
      });

      expect((await request(app).get('/status').set(AUTH)).status).toBe(401);
      expect(
        (
          await request(app)
            .get('/status')
            .set('Authorization', `Bearer ${'z'.repeat(32)}`)
        ).status,
      ).toBe(200);
    });

    it('should export exactly the public routes', () => {
      expect(PUBLIC_ROUTES).toEqual([
        { method: 'GET', path: '/health' },
        { method: 'GET', path: '/auth/ebay/callback' },
      ]);
    });
  });

  describe('rate limiting', () => {
    const limited = (rateLimit: Partial<HttpConfig['rateLimit']>) =>
      makeApp(makeService(), { ...HTTP, rateLimit: { ...HTTP.rateLimit, ...rateLimit } });

    it('should answer 429 RATE_LIMITED in the unified format on a public route over publicMax', async () => {
      const app = limited({ publicMax: 1 });

      const first = await request(app).get('/health');
      const second = await request(app).get('/health');

      expect(first.status).toBe(200);
      expect(second.status).toBe(429);
      expect(second.body.error.code).toBe('RATE_LIMITED');
      expect(typeof second.body.error.message).toBe('string');
    });

    it('should count the OAuth callback in the per-IP public counter, not per key', async () => {
      const app = limited({ max: 100, publicMax: 1 });

      const first = await request(app).get('/auth/ebay/callback?code=xyz&state=st');
      const second = await request(app).get('/auth/ebay/callback?code=xyz&state=st');
      const withKey = await request(app).get('/status').set(AUTH);

      expect(first.status).toBe(200);
      expect(second.status).toBe(429);
      expect(second.body.error.code).toBe('RATE_LIMITED');
      expect(withKey.status).toBe(200);
    });

    it('should create a separate limiter for each app', async () => {
      const first = limited({ publicMax: 1 });
      const second = limited({ publicMax: 1 });

      await request(first).get('/health');
      const res = await request(second).get('/health');

      expect(res.status).toBe(200);
    });

    it('should expose standard RateLimit headers with the configured limit', async () => {
      const res = await request(limited({ max: 7 }))
        .get('/status')
        .set(AUTH);

      expect(res.headers['ratelimit-limit'] ?? res.headers['ratelimit-policy']).toContain('7');
    });

    it('should limit authenticated routes per API key with max', async () => {
      const app = limited({ max: 2 });

      const statuses = [];
      for (let i = 0; i < 3; i++) {
        statuses.push((await request(app).get('/status').set(AUTH)).status);
      }

      expect(statuses).toEqual([200, 200, 429]);
    });

    it('should count rejected (401) requests per IP, apart from authenticated ones', async () => {
      const app = limited({ max: 100, publicMax: 2 });

      const bad = { Authorization: 'Bearer wrong' };
      const rejected = [];
      for (let i = 0; i < 3; i++) {
        rejected.push((await request(app).get('/status').set(bad)).status);
      }
      const authenticated = await request(app).get('/status').set(AUTH);

      expect(rejected).toEqual([401, 401, 429]);
      expect(authenticated.status).toBe(200);
    });

    it('should not count authenticated requests in the per-IP counter', async () => {
      const app = limited({ max: 100, publicMax: 1 });

      await request(app).get('/status').set(AUTH);
      await request(app).get('/status').set(AUTH);
      const res = await request(app).get('/health');

      expect(res.status).toBe(200);
    });

    it('should use X-Forwarded-For to tell clients apart behind a proxy', async () => {
      const app = limited({ publicMax: 1 });

      const a1 = await request(app).get('/health').set('X-Forwarded-For', '203.0.113.1');
      const a2 = await request(app).get('/health').set('X-Forwarded-For', '203.0.113.1');
      const b = await request(app).get('/health').set('X-Forwarded-For', '203.0.113.2');

      expect([a1.status, a2.status, b.status]).toEqual([200, 429, 200]);
    });

    it('should ignore X-Forwarded-For when trustProxy is 0', async () => {
      const app = makeApp(makeService(), {
        ...HTTP,
        trustProxy: 0,
        rateLimit: { ...HTTP.rateLimit, publicMax: 1 },
      });

      await request(app).get('/health').set('X-Forwarded-For', '203.0.113.1');
      const res = await request(app).get('/health').set('X-Forwarded-For', '203.0.113.2');

      expect(res.status).toBe(429);
    });
  });

  describe('CORS', () => {
    const withOrigins = (corsOrigins: string[]) => makeApp(makeService(), { ...HTTP, corsOrigins });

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
      const res = await request(makeApp(makeService())).get('/health');

      expect(res.headers['x-powered-by']).toBeUndefined();
    });

    it('should answer 413 in the unified format when the JSON body exceeds 100kb', async () => {
      const res = await request(makeApp(makeService()))
        .post('/anything')
        .set(AUTH)
        .send({ data: 'x'.repeat(200 * 1024) });

      expect(res.status).toBe(413);
      expect(res.body.error.code).toBe('PAYLOAD_TOO_LARGE');
    });

    it('should accept a JSON body under the limit', async () => {
      const res = await request(makeApp(makeService()))
        .post('/anything')
        .set(AUTH)
        .send({ data: 'x'.repeat(1024) });

      expect(res.status).toBe(404);
    });
  });

  describe('log serializer', () => {
    it('should log 5xx errors through the injected logSerializer', async () => {
      const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
      const logSerializer = jest.fn(() => ({ serialized: 'SERIALIZED_MARKER' }));
      const failure = new AppError('EBAY_API_ERROR', 'eBay down');
      const ebayService = makeService();
      ebayService.getActiveListings.mockRejectedValue(failure);
      const app = createApp({
        services: { ebayService, accountService: makeAccountService() },
        http: HTTP,
        logSerializer,
      });

      await request(app).get('/api/listings').set(AUTH);

      expect(logSerializer).toHaveBeenCalledWith(failure);
      expect(errorSpy).toHaveBeenCalledWith(expect.anything(), {
        serialized: 'SERIALIZED_MARKER',
      });
    });

    it('should default to toLogSafe (no raw error in the logs)', async () => {
      const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
      const failure = Object.assign(new Error('boom'), { password: 'SECRET_PASSWORD_MARKER' });
      const ebayService = makeService();
      ebayService.getActiveListings.mockRejectedValue(failure);

      await request(makeApp(ebayService)).get('/api/listings').set(AUTH);

      const output = errorSpy.mock.calls
        .flat()
        .map((arg) => inspect(arg, { depth: Infinity }))
        .join('\n');
      expect(output).toContain('boom');
      expect(output).not.toContain('SECRET_PASSWORD_MARKER');
    });
  });
});
