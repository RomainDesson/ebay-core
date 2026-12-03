import request from 'supertest';
import type { EbayConfig } from '../../config/env';
import { AppError } from '../../errors';
import type { EbayServicePort } from '../routes/types';
import { createApp, PUBLIC_ROUTES } from '.';

const SCOPES =
  'https://api.ebay.com/oauth/api_scope https://api.ebay.com/oauth/api_scope/sell.inventory';

const API_KEY = 'test-gateway-api-key-0123456789abcdef';
const AUTH = { Authorization: `Bearer ${API_KEY}` };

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
    baseUrl: 'https://api.sandbox.ebay.com',
    accessToken: null,
    tokenExpiration: null,
    getActiveListings: jest.fn(),
    getInitialTokens: jest.fn(),
    getRequiredScopes: jest.fn().mockReturnValue(SCOPES),
    ...overrides,
  }) as jest.Mocked<EbayServicePort>;

const makeApp = (ebayService: EbayServicePort = makeService()) =>
  createApp({ ebayService, apiKey: API_KEY });

/** Decodes the OAuth URL nested in the `ru` parameter of the sign-in URL. */
const parseAuthUrl = (authUrl: string) => {
  const signIn = new URL(authUrl);
  const oauth = new URL(signIn.searchParams.get('ru') as string);
  return { signIn, oauth };
};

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
      const res = await request(makeApp()).get('/health');

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ status: 'ok' });
    });
  });

  describe('GET /auth/ebay/url', () => {
    it('should return a sandbox sign-in URL wrapping the OAuth authorize URL', async () => {
      const ebayService = makeService();

      const res = await request(makeApp(ebayService)).get('/auth/ebay/url').set(AUTH);

      expect(res.status).toBe(200);
      const { signIn, oauth } = parseAuthUrl(res.body.authUrl);
      expect(`${signIn.origin}${signIn.pathname}`).toBe('https://signin.sandbox.ebay.com/SignIn');
      expect(signIn.searchParams.get('ana')).toBe('1');
      expect(`${oauth.origin}${oauth.pathname}`).toBe(
        'https://auth.sandbox.ebay.com/oauth2/authorize',
      );
      expect(Object.fromEntries(oauth.searchParams)).toEqual({
        client_id: 'TestApp-1234567890',
        response_type: 'code',
        redirect_uri: 'Test-RuName',
        scope: SCOPES,
        prompt: 'login',
      });
    });

    it('should use production hosts when sandbox is disabled', async () => {
      const ebayService = makeService({ config: makeConfig({ sandbox: false }) });

      const res = await request(makeApp(ebayService)).get('/auth/ebay/url').set(AUTH);

      const { signIn, oauth } = parseAuthUrl(res.body.authUrl);
      expect(signIn.host).toBe('signin.ebay.com');
      expect(oauth.host).toBe('auth.ebay.com');
    });
  });

  describe('GET /status', () => {
    it('should report sandbox environment and token state', async () => {
      const ebayService = makeService({ accessToken: 'abc', tokenExpiration: 1234 });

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
        const res = await request(makeApp()).get('/status').set(AUTH);

        expect(res.body.environment).toBe('sandbox');
      });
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
        new AppError('EBAY_AUTH_REQUIRED', 401, 'Authentication required'),
      );

      const res = await request(makeApp(ebayService)).get('/api/listings').set(AUTH);

      expect(res.status).toBe(401);
      expect(res.body).toEqual({
        error: { code: 'EBAY_AUTH_REQUIRED', message: 'Authentication required' },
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
    it('should exchange the code and not leak tokens', async () => {
      const ebayService = makeService();
      ebayService.getInitialTokens.mockResolvedValue({
        accessToken: 'secret-access',
        refreshToken: 'secret-refresh',
        expiresIn: 7200,
      });

      const res = await request(makeApp(ebayService)).get('/auth/ebay/callback?code=xyz');

      expect(res.status).toBe(200);
      expect(ebayService.getInitialTokens).toHaveBeenCalledWith('xyz');
      expect(res.body).toEqual({ message: 'Authentification réussie' });
    });

    it('should return 400 VALIDATION_ERROR when the code is missing', async () => {
      const ebayService = makeService();

      const res = await request(makeApp(ebayService)).get('/auth/ebay/callback');

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
      expect(typeof res.body.error.message).toBe('string');
      expect(ebayService.getInitialTokens).not.toHaveBeenCalled();
    });

    it('should render a failed token exchange in the unified format', async () => {
      jest.spyOn(console, 'error').mockImplementation(() => {});
      const ebayService = makeService();
      ebayService.getInitialTokens.mockRejectedValue(
        new AppError('EBAY_API_ERROR', 502, 'eBay token exchange failed'),
      );

      const res = await request(makeApp(ebayService)).get('/auth/ebay/callback?code=xyz');

      expect(res.status).toBe(502);
      expect(res.body).toEqual({
        error: { code: 'EBAY_API_ERROR', message: 'eBay token exchange failed' },
      });
    });
  });

  describe('GET /debug/config', () => {
    it('should only expose a truncated app id', async () => {
      const res = await request(makeApp()).get('/debug/config').set(AUTH);

      expect(res.status).toBe(200);
      expect(res.body.appIdPrefix).toBe('TestApp-12...');
      expect(res.body.marketplaceId).toBe('EBAY_FR');
    });

    it('should expose the marketplace from the service config', async () => {
      const ebayService = makeService({ config: makeConfig({ marketplaceId: 'EBAY_DE' }) });

      const res = await request(makeApp(ebayService)).get('/debug/config').set(AUTH);

      expect(res.body.marketplaceId).toBe('EBAY_DE');
    });

    it('should derive the environment from the service config, not process.env', async () => {
      await withEnvSandbox('true', async () => {
        const ebayService = makeService({ config: makeConfig({ sandbox: false }) });

        const res = await request(makeApp(ebayService)).get('/debug/config').set(AUTH);

        expect(res.body.environment).toBe('production');
      });
      await withEnvSandbox('false', async () => {
        const res = await request(makeApp()).get('/debug/config').set(AUTH);

        expect(res.body.environment).toBe('sandbox');
      });
    });
  });
  describe('API key', () => {
    const UNAUTHORIZED_HEADERS: [string, Record<string, string>][] = [
      ['no Authorization header', {}],
      ['a Basic scheme', { Authorization: `Basic ${Buffer.from('u:p').toString('base64')}` }],
      ['a wrong key', { Authorization: `Bearer ${'x'.repeat(API_KEY.length)}` }],
    ];

    it.each(UNAUTHORIZED_HEADERS)('should reject GET /status with %s', async (_label, headers) => {
      const res = await request(makeApp()).get('/status').set(headers);

      expect(res.status).toBe(401);
      expect(res.headers['www-authenticate']).toBe('Bearer');
      expect(res.body).toEqual({ error: { code: 'UNAUTHORIZED', message: expect.any(String) } });
    });

    it('should return an identical 401 whatever the rejection reason', async () => {
      const responses = await Promise.all(
        UNAUTHORIZED_HEADERS.map(([, headers]) => request(makeApp()).get('/status').set(headers)),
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
      const res = await request(makeApp()).get('/status').set(AUTH);

      expect(res.status).toBe(200);
    });

    it('should not call the service when the key is missing', async () => {
      const ebayService = makeService();

      const res = await request(makeApp(ebayService)).get('/api/listings');

      expect(res.status).toBe(401);
      expect(ebayService.getActiveListings).not.toHaveBeenCalled();
    });

    it('should serve GET /health without a key', async () => {
      const res = await request(makeApp()).get('/health');

      expect(res.status).toBe(200);
    });

    it('should serve GET /auth/ebay/callback without a key', async () => {
      const ebayService = makeService();
      ebayService.getInitialTokens.mockResolvedValue({
        accessToken: 'a',
        refreshToken: 'r',
        expiresIn: 1,
      });

      const res = await request(makeApp(ebayService)).get('/auth/ebay/callback?code=xyz');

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
      const app = createApp({ ebayService: makeService(), apiKey: 'z'.repeat(32) });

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

  describe('unknown routes', () => {
    it('should return a JSON 404 NOT_FOUND', async () => {
      const res = await request(createApp({ ebayService: makeService(), apiKey: API_KEY }))
        .get('/nope')
        .set(AUTH);

      expect(res.status).toBe(404);
      expect(res.headers['content-type']).toMatch(/json/);
      expect(res.body.error.code).toBe('NOT_FOUND');
      expect(res.body.error.message).toContain('GET /nope');
    });
  });

  describe('JSON body parsing', () => {
    it('should answer malformed JSON with 400 INVALID_JSON', async () => {
      const res = await request(createApp({ ebayService: makeService(), apiKey: API_KEY }))
        .post('/api/listings')
        .set(AUTH)
        .set('Content-Type', 'application/json')
        .send('{"broken": ');

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('INVALID_JSON');
    });
  });

  describe('rate limiting', () => {
    it('should answer 429 RATE_LIMITED in the unified format once the limit is reached', async () => {
      const app = createApp({
        ebayService: makeService(),
        apiKey: API_KEY,
        rateLimit: { windowMs: 60_000, max: 1 },
      });

      const first = await request(app).get('/health');
      const second = await request(app).get('/health');

      expect(first.status).toBe(200);
      expect(second.status).toBe(429);
      expect(second.body.error.code).toBe('RATE_LIMITED');
      expect(typeof second.body.error.message).toBe('string');
    });

    it('should create a separate limiter for each app', async () => {
      const options = { windowMs: 60_000, max: 1 };
      const first = createApp({ ebayService: makeService(), apiKey: API_KEY, rateLimit: options });
      const second = createApp({ ebayService: makeService(), apiKey: API_KEY, rateLimit: options });

      await request(first).get('/health');
      const res = await request(second).get('/health');

      expect(res.status).toBe(200);
    });

    it('should allow 100 requests per window by default', async () => {
      const app = createApp({ ebayService: makeService(), apiKey: API_KEY });

      const res = await request(app).get('/health');

      const limit =
        res.headers['ratelimit-limit'] ??
        res.headers['x-ratelimit-limit'] ??
        res.headers['ratelimit-policy']?.split(';')[0];
      expect(limit).toBe('100');
    });
  });
});
