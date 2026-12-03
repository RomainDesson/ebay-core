import { inspect } from 'node:util';
import request from 'supertest';
import type { AppConfig, EbayConfig } from '../../config/env';
import { AppError } from '../../errors';
import type { EbayServicePort } from '../routes/types';
import { createApp, PUBLIC_ROUTES } from '.';

type HttpConfig = AppConfig['http'];

const SCOPES =
  'https://api.ebay.com/oauth/api_scope https://api.ebay.com/oauth/api_scope/sell.inventory';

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

const API_KEY = 'test-gateway-api-key-0123456789abcdef';
const AUTH = { Authorization: `Bearer ${API_KEY}` };

const HTTP: HttpConfig = {
  apiKey: API_KEY,
  rateLimit: { windowMs: 60_000, max: 1000, publicMax: 1000 },
  trustProxy: 1,
  corsOrigins: [],
};

/** Builds the app with a generous rate limit unless `http` is given. */
const makeApp = (ebayService: EbayServicePort, http: HttpConfig = HTTP) =>
  createApp({ services: { ebayService }, http });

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
      const res = await request(makeApp(makeService())).get('/health');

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
        const res = await request(makeApp(makeService())).get('/status').set(AUTH);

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
        new AppError('EBAY_API_ERROR', 'eBay token exchange failed'),
      );

      const res = await request(makeApp(ebayService)).get('/auth/ebay/callback?code=xyz');

      expect(res.status).toBe(502);
      expect(res.body).toEqual({
        error: { code: 'EBAY_API_ERROR', message: 'eBay token exchange failed' },
      });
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
        services: { ebayService: makeService() },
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
      const app = createApp({ services: { ebayService }, http: HTTP, logSerializer });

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
