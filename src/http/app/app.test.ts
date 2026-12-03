import request from 'supertest';
import type { EbayConfig } from '../../config/env';
import type { EbayServicePort } from '../routes/types';
import { createApp } from '.';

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
      const res = await request(createApp({ ebayService: makeService() })).get('/health');

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ status: 'ok' });
    });
  });

  describe('GET /auth/ebay/url', () => {
    it('should return a sandbox sign-in URL wrapping the OAuth authorize URL', async () => {
      const ebayService = makeService();

      const res = await request(createApp({ ebayService })).get('/auth/ebay/url');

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

      const res = await request(createApp({ ebayService })).get('/auth/ebay/url');

      const { signIn, oauth } = parseAuthUrl(res.body.authUrl);
      expect(signIn.host).toBe('signin.ebay.com');
      expect(oauth.host).toBe('auth.ebay.com');
    });
  });

  describe('GET /status', () => {
    it('should report sandbox environment and token state', async () => {
      const ebayService = makeService({ accessToken: 'abc', tokenExpiration: 1234 });

      const res = await request(createApp({ ebayService })).get('/status');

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

      const res = await request(createApp({ ebayService })).get('/status');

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

        const res = await request(createApp({ ebayService })).get('/status');

        expect(res.body.environment).toBe('production');
      });
      await withEnvSandbox('false', async () => {
        const res = await request(createApp({ ebayService: makeService() })).get('/status');

        expect(res.body.environment).toBe('sandbox');
      });
    });
  });

  describe('GET /api/listings', () => {
    it('should return the listings from the service', async () => {
      const ebayService = makeService();
      ebayService.getActiveListings.mockResolvedValue({ total: 1, items: [{ id: '1' }] });

      const res = await request(createApp({ ebayService })).get('/api/listings');

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ total: 1, items: [{ id: '1' }] });
    });

    it('should return 500 with the error message when the service fails', async () => {
      const ebayService = makeService();
      ebayService.getActiveListings.mockRejectedValue(new Error('boom'));

      const res = await request(createApp({ ebayService })).get('/api/listings');

      expect(res.status).toBe(500);
      expect(res.body).toEqual({ error: 'boom' });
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

      const res = await request(createApp({ ebayService })).get('/auth/ebay/callback?code=xyz');

      expect(res.status).toBe(200);
      expect(ebayService.getInitialTokens).toHaveBeenCalledWith('xyz');
      expect(res.body).toEqual({ message: 'Authentification réussie' });
    });

    it('should return 500 when the code is missing', async () => {
      const ebayService = makeService();

      const res = await request(createApp({ ebayService })).get('/auth/ebay/callback');

      expect(res.status).toBe(500);
      expect(res.body).toEqual({ error: "Code d'autorisation manquant" });
      expect(ebayService.getInitialTokens).not.toHaveBeenCalled();
    });
  });

  describe('GET /debug/config', () => {
    it('should only expose a truncated app id', async () => {
      const res = await request(createApp({ ebayService: makeService() })).get('/debug/config');

      expect(res.status).toBe(200);
      expect(res.body.appIdPrefix).toBe('TestApp-12...');
      expect(res.body.marketplaceId).toBe('EBAY_FR');
    });

    it('should expose the marketplace from the service config', async () => {
      const ebayService = makeService({ config: makeConfig({ marketplaceId: 'EBAY_DE' }) });

      const res = await request(createApp({ ebayService })).get('/debug/config');

      expect(res.body.marketplaceId).toBe('EBAY_DE');
    });

    it('should derive the environment from the service config, not process.env', async () => {
      await withEnvSandbox('true', async () => {
        const ebayService = makeService({ config: makeConfig({ sandbox: false }) });

        const res = await request(createApp({ ebayService })).get('/debug/config');

        expect(res.body.environment).toBe('production');
      });
      await withEnvSandbox('false', async () => {
        const res = await request(createApp({ ebayService: makeService() })).get('/debug/config');

        expect(res.body.environment).toBe('sandbox');
      });
    });
  });
});
