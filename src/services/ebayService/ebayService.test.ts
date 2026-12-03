import { inspect } from 'node:util';
import axios, { AxiosError, AxiosHeaders, type InternalAxiosRequestConfig } from 'axios';
import type { EbayConfig } from '../../config/env';
import { AppError } from '../../errors';
import type { AccountStore } from '../../store/accountStore';
import { StoreError } from '../../store/prismaErrors';
import { type AccountTokens, type TokenStore, UnreadableTokenError } from '../../store/tokenStore';
import { EBAY_SCOPES, EbayService } from '.';

const ACCOUNT_ID = '00000000-0000-4000-8000-000000000001';
const NOW = new Date('2026-12-03T10:00:00.000Z').getTime();
const MARGIN = 5 * 60 * 1000;
const TOKEN_URL = 'https://api.sandbox.ebay.com/identity/v1/oauth2/token';

const config: EbayConfig = {
  appId: 'App-123',
  certId: 'Cert-456',
  devId: 'Dev-789',
  ruName: 'My-RuName',
  sandbox: true,
  marketplaceId: 'EBAY_FR',
};

const expectedBasicAuth = `Basic ${Buffer.from('App-123:Cert-456').toString('base64')}`;

const requestConfig = { headers: new AxiosHeaders() } as InternalAxiosRequestConfig;

/** Real AxiosError (so axios.isAxiosError keeps working); no `status` = network error. */
const axiosError = (status?: number): AxiosError =>
  new AxiosError(
    'Request failed',
    status ? 'ERR_BAD_RESPONSE' : 'ECONNRESET',
    requestConfig,
    {},
    status
      ? { status, statusText: '', headers: {}, config: requestConfig, data: { error: 'x' } }
      : undefined,
  );

const tokenResponse = (overrides: Record<string, unknown> = {}) => ({
  data: {
    access_token: 'new-access',
    refresh_token: 'new-refresh',
    expires_in: 7200,
    ...overrides,
  },
});

const storedTokens = (overrides: Partial<AccountTokens> = {}): AccountTokens => ({
  accessToken: 'stored-access',
  accessTokenExpiresAt: new Date(NOW + 3_600_000),
  refreshToken: 'stored-refresh',
  refreshTokenExpiresAt: new Date('2028-01-01T00:00:00.000Z'),
  ...overrides,
});

const makeStore = (tokens: AccountTokens | null = null): jest.Mocked<TokenStore> => ({
  get: jest.fn().mockResolvedValue(tokens),
  save: jest.fn().mockResolvedValue(undefined),
});

const makeAccountStore = (): jest.Mocked<
  Pick<AccountStore, 'ensureDefaultAccount' | 'setStatus'>
> => ({
  ensureDefaultAccount: jest.fn().mockResolvedValue(ACCOUNT_ID),
  setStatus: jest.fn().mockResolvedValue(undefined),
});

/** Builds the service without loading anything (tokens are loaded lazily). */
const makeLazyService = (store = makeStore(), serviceConfig = config) => {
  const accountStore = makeAccountStore();
  const service = new EbayService(serviceConfig, {
    tokenStore: store,
    accountStore,
    accountId: ACCOUNT_ID,
  });
  return { service, store, accountStore };
};

/** Builds the service and loads its tokens explicitly. */
const makeService = async (store = makeStore(), serviceConfig = config) => {
  const built = makeLazyService(store, serviceConfig);
  await built.service.loadTokens();
  return built;
};

const withValidTokens = (service: EbayService) => {
  service.accessToken = 'access';
  service.refreshToken = 'refresh';
  service.tokenExpiration = Date.now() + 60 * 60 * 1000;
};

const withExpiredTokens = (service: EbayService) => {
  service.accessToken = 'old-access';
  service.refreshToken = 'old-refresh';
  service.tokenExpiration = Date.now() - 1000;
};

/** Everything written to the console during the test, deeply serialized. */
const loggedText = () =>
  (['log', 'info', 'warn', 'error', 'debug'] as const)
    .flatMap((method) => jest.mocked(console[method]).mock.calls.flat())
    .map((arg) => inspect(arg, { depth: Infinity }))
    .join('\n');

/** Awaits a promise expected to reject with an AppError and returns it. */
const captureAppError = async (promise: Promise<unknown>): Promise<AppError> => {
  const error = await promise.then(
    () => {
      throw new Error('Expected the promise to reject');
    },
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(AppError);
  return error as AppError;
};

/** Freezes Date.now() at NOW while keeping promise scheduling real. */
const freezeTime = () => {
  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    jest.setSystemTime(NOW);
  });

  afterEach(() => {
    jest.useRealTimers();
  });
};

describe('EbayService', () => {
  let getSpy: jest.SpyInstance;
  let postSpy: jest.SpyInstance;
  let warnSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    for (const method of ['log', 'info', 'error', 'debug'] as const) {
      jest.spyOn(console, method).mockImplementation(() => {});
    }
    warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    getSpy = jest.spyOn(axios, 'get').mockRejectedValue(new Error('unexpected axios.get'));
    postSpy = jest.spyOn(axios, 'post').mockRejectedValue(new Error('unexpected axios.post'));
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('scopes', () => {
    it('should export the required eBay scopes', () => {
      expect(EBAY_SCOPES).toEqual([
        'https://api.ebay.com/oauth/api_scope',
        'https://api.ebay.com/oauth/api_scope/sell.inventory',
        'https://api.ebay.com/oauth/api_scope/sell.inventory.readonly',
      ]);
    });

    it('should return the scopes joined by spaces', async () => {
      const { service } = await makeService();

      expect(service.getRequiredScopes()).toBe(EBAY_SCOPES.join(' '));
    });
  });

  describe('OAuth request encoding', () => {
    const bodyOf = (call: unknown[]) => new URLSearchParams(String(call[1]));

    it('should encode the authorization code and redirect URI of getInitialTokens', async () => {
      const { service } = await makeService(makeStore(), { ...config, ruName: 'Ru Name&x=1' });
      postSpy.mockResolvedValue(tokenResponse());

      await service.getInitialTokens('a&b=c#d+e f');

      const body = bodyOf(postSpy.mock.calls[0]);
      expect([...body.keys()].sort()).toEqual(['code', 'grant_type', 'redirect_uri']);
      expect(body.get('grant_type')).toBe('authorization_code');
      expect(body.get('code')).toBe('a&b=c#d+e f');
      expect(body.get('redirect_uri')).toBe('Ru Name&x=1');
    });

    it('should encode the refresh token and scopes of refreshAccessToken', async () => {
      const { service } = await makeService();
      withExpiredTokens(service);
      service.refreshToken = 'v^1.1#i&p=3+r';
      postSpy.mockResolvedValue(tokenResponse());

      await service.refreshAccessToken();

      const body = bodyOf(postSpy.mock.calls[0]);
      expect([...body.keys()].sort()).toEqual(['grant_type', 'refresh_token', 'scope']);
      expect(body.get('grant_type')).toBe('refresh_token');
      expect(body.get('refresh_token')).toBe('v^1.1#i&p=3+r');
      expect(body.get('scope')).toBe(service.getRequiredScopes());
    });
  });

  describe('logs', () => {
    it('should not log the access token nor the eBay response body of getActiveListings', async () => {
      const { service } = await makeService();
      withValidTokens(service);
      service.accessToken = 'SECRET_ACCESS_MARKER';
      const data = { total: 1, items: [{ sku: 'SECRET_BODY_MARKER' }] };
      getSpy.mockResolvedValue({ data });

      await expect(service.getActiveListings()).resolves.toEqual(data);

      const output = loggedText();
      expect(output).not.toContain('SECRET_ACCESS_MARKER');
      expect(output).not.toContain('SECRET_BODY_MARKER');
    });

    it('should not log the stored tokens when loading them', async () => {
      const { service } = makeLazyService(
        makeStore(
          storedTokens({
            accessToken: 'SECRET_ACCESS_MARKER',
            refreshToken: 'SECRET_REFRESH_MARKER',
            accessTokenExpiresAt: new Date(Date.now() + 3_600_000),
          }),
        ),
      );

      await service.ensureValidToken();

      const output = loggedText();
      expect(output).not.toContain('SECRET_ACCESS_MARKER');
      expect(output).not.toContain('SECRET_REFRESH_MARKER');
    });
  });

  describe('ensureValidToken', () => {
    freezeTime();

    it('should reject with EBAY_AUTH_REQUIRED when there are no tokens', async () => {
      const { service } = await makeService();

      const error = await captureAppError(service.ensureValidToken());

      expect(error.code).toBe('EBAY_AUTH_REQUIRED');
    });

    it('should reject with EBAY_AUTH_REQUIRED when the refresh token is missing', async () => {
      const { service } = await makeService();
      service.accessToken = 'access-only';

      const error = await captureAppError(service.ensureValidToken());

      expect(error.code).toBe('EBAY_AUTH_REQUIRED');
    });

    it('should return the current access token when it is still valid', async () => {
      const { service } = await makeService();
      withValidTokens(service);

      await expect(service.ensureValidToken()).resolves.toBe('access');
      expect(postSpy).not.toHaveBeenCalled();
    });

    it('should return the current access token when its expiration is unknown', async () => {
      const { service } = await makeService();
      service.accessToken = 'access';
      service.refreshToken = 'refresh';

      await expect(service.ensureValidToken()).resolves.toBe('access');
      expect(postSpy).not.toHaveBeenCalled();
    });

    it('should refresh the token once it is within the safety margin', async () => {
      const { service } = await makeService(makeStore(storedTokens()));
      jest.setSystemTime(NOW + 3_600_000 - MARGIN);
      postSpy.mockResolvedValue(tokenResponse({ access_token: 'refreshed-access' }));

      await expect(service.ensureValidToken()).resolves.toBe('refreshed-access');
      expect(postSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe('getActiveListings', () => {
    it('should reject with EBAY_AUTH_REQUIRED without calling eBay when there are no tokens', async () => {
      const { service } = await makeService();

      const error = await captureAppError(service.getActiveListings());

      expect(error.code).toBe('EBAY_AUTH_REQUIRED');
      expect(getSpy).not.toHaveBeenCalled();
    });

    it('should raise AppErrors without HTTP status', async () => {
      const { service } = await makeService();

      const error = await captureAppError(service.getActiveListings());

      expect(error).not.toHaveProperty('status');
    });

    it.each([
      [401, 'EBAY_AUTH_EXPIRED'],
      [429, 'EBAY_RATE_LIMIT'],
      [500, 'EBAY_API_ERROR'],
    ])('should map an eBay %i to %s', async (ebayStatus, code) => {
      const { service } = await makeService();
      withValidTokens(service);
      const original = axiosError(ebayStatus);
      getSpy.mockRejectedValue(original);

      const error = await captureAppError(service.getActiveListings());

      expect(error.code).toBe(code);
      expect(error.cause).toBe(original);
    });

    it('should map a network error to EBAY_API_ERROR', async () => {
      const { service } = await makeService();
      withValidTokens(service);
      getSpy.mockRejectedValue(axiosError());

      const error = await captureAppError(service.getActiveListings());

      expect(error.code).toBe('EBAY_API_ERROR');
    });

    it('should fetch the active listings with the bearer token and marketplace', async () => {
      const { service } = await makeService();
      withValidTokens(service);
      const data = { total: 1, items: [{ sku: 'A' }] };
      getSpy.mockResolvedValue({ data });

      await expect(service.getActiveListings()).resolves.toEqual(data);
      expect(getSpy).toHaveBeenCalledTimes(1);
      expect(getSpy).toHaveBeenCalledWith('https://api.sandbox.ebay.com/sell/marketplace/v1/item', {
        headers: {
          Authorization: 'Bearer access',
          'Content-Type': 'application/json',
          'X-EBAY-C-MARKETPLACE-ID': 'EBAY_FR',
        },
        params: { limit: 100, offset: 0, filter: 'status:{ACTIVE}' },
      });
    });

    it('should return an empty response body as is', async () => {
      const { service } = await makeService();
      withValidTokens(service);
      getSpy.mockResolvedValue({ data: undefined });

      await expect(service.getActiveListings()).resolves.toBeUndefined();
    });
  });

  describe('refreshAccessToken (expired token)', () => {
    it.each([400, 401])(
      'should reject with EBAY_AUTH_REQUIRED when eBay refuses the refresh token (%i)',
      async (ebayStatus) => {
        const { service } = await makeService();
        withExpiredTokens(service);
        postSpy.mockRejectedValue(axiosError(ebayStatus));

        const error = await captureAppError(service.ensureValidToken());

        expect(error.code).toBe('EBAY_AUTH_REQUIRED');
      },
    );

    it.each([
      ['a network error', undefined],
      ['a 500', 500],
      ['a 503', 503],
    ])('should reject with EBAY_API_ERROR / 502 on %s', async (_label, ebayStatus) => {
      const { service } = await makeService();
      withExpiredTokens(service);
      postSpy.mockRejectedValue(axiosError(ebayStatus));

      const error = await captureAppError(service.refreshAccessToken());

      expect(error.code).toBe('EBAY_API_ERROR');
    });

    it('should reject with INTERNAL_ERROR / 500 on a non-axios error', async () => {
      const { service, store } = await makeService();
      withExpiredTokens(service);
      const original = new Error('boom');
      postSpy.mockRejectedValue(original);

      const error = await captureAppError(service.refreshAccessToken());

      expect(error.code).toBe('INTERNAL_ERROR');
      expect(error.cause).toBe(original);
      expect(store.save).not.toHaveBeenCalled();
    });

    it('should not call eBay listings when the refresh fails', async () => {
      const { service } = await makeService();
      withExpiredTokens(service);
      postSpy.mockRejectedValue(axiosError(401));

      const error = await captureAppError(service.getActiveListings());

      expect(error.code).toBe('EBAY_AUTH_REQUIRED');
      expect(getSpy).not.toHaveBeenCalled();
    });

    it('should update and save the tokens on success', async () => {
      const { service, store } = await makeService();
      withExpiredTokens(service);
      postSpy.mockResolvedValue(tokenResponse());
      const before = Date.now();

      await expect(service.ensureValidToken()).resolves.toBe('new-access');

      expect(service.accessToken).toBe('new-access');
      expect(service.refreshToken).toBe('new-refresh');
      expect(service.tokenExpiration).toBeGreaterThan(before);
      expect(store.save).toHaveBeenCalledWith(ACCOUNT_ID, {
        accessToken: 'new-access',
        accessTokenExpiresAt: new Date((service.tokenExpiration as number) + MARGIN),
        refreshToken: 'new-refresh',
        refreshTokenExpiresAt: null,
      });
    });
  });

  describe('refreshAccessToken (persistence)', () => {
    freezeTime();

    it('should keep the previous refresh token and its expiry when eBay returns none', async () => {
      const { service, store } = await makeService(makeStore(storedTokens()));
      postSpy.mockResolvedValue({ data: { access_token: 'refreshed-access', expires_in: 7200 } });

      await service.refreshAccessToken();

      const [url, body, options] = postSpy.mock.calls[0];
      expect(url).toBe(TOKEN_URL);
      const params = new URLSearchParams(body);
      expect(params.get('grant_type')).toBe('refresh_token');
      expect(params.get('refresh_token')).toBe('stored-refresh');
      expect(params.get('scope')).toBe(EBAY_SCOPES.join(' '));
      expect(options.headers.Authorization).toBe(expectedBasicAuth);
      expect(store.save).toHaveBeenCalledTimes(1);
      expect(store.save).toHaveBeenCalledWith(ACCOUNT_ID, {
        accessToken: 'refreshed-access',
        accessTokenExpiresAt: new Date(NOW + 7_200_000),
        refreshToken: 'stored-refresh',
        refreshTokenExpiresAt: new Date('2028-01-01T00:00:00.000Z'),
      });
      expect(service.accessToken).toBe('refreshed-access');
      expect(service.refreshToken).toBe('stored-refresh');
      expect(service.tokenExpiration).toBe(NOW + 7_200_000 - MARGIN);
    });

    it('should keep a null previous refresh token expiry', async () => {
      const { service, store } = await makeService(
        makeStore(storedTokens({ refreshTokenExpiresAt: null })),
      );
      postSpy.mockResolvedValue({ data: { access_token: 'refreshed-access', expires_in: 7200 } });

      await service.refreshAccessToken();

      expect(store.save).toHaveBeenCalledWith(
        ACCOUNT_ID,
        expect.objectContaining({ refreshToken: 'stored-refresh', refreshTokenExpiresAt: null }),
      );
    });

    it('should keep the refresh token expiry obtained with the initial tokens', async () => {
      const { service, store } = await makeService();
      postSpy
        .mockResolvedValueOnce(
          tokenResponse({
            access_token: 'initial-access',
            refresh_token: 'initial-refresh',
            refresh_token_expires_in: 1000,
          }),
        )
        .mockResolvedValueOnce({ data: { access_token: 'refreshed-access', expires_in: 7200 } });
      await service.getInitialTokens('auth-code');
      jest.setSystemTime(NOW + 60_000);

      await service.refreshAccessToken();

      expect(store.save).toHaveBeenLastCalledWith(ACCOUNT_ID, {
        accessToken: 'refreshed-access',
        accessTokenExpiresAt: new Date(NOW + 60_000 + 7_200_000),
        refreshToken: 'initial-refresh',
        refreshTokenExpiresAt: new Date(NOW + 1_000_000),
      });
    });

    it('should replace the refresh token and its expiry when eBay returns new ones', async () => {
      const { service, store } = await makeService(makeStore(storedTokens()));
      postSpy.mockResolvedValue(
        tokenResponse({
          access_token: 'refreshed-access',
          refresh_token: 'rotated-refresh',
          refresh_token_expires_in: 2000,
        }),
      );

      await service.refreshAccessToken();

      expect(store.save).toHaveBeenCalledWith(ACCOUNT_ID, {
        accessToken: 'refreshed-access',
        accessTokenExpiresAt: new Date(NOW + 7_200_000),
        refreshToken: 'rotated-refresh',
        refreshTokenExpiresAt: new Date(NOW + 2_000_000),
      });
      expect(service.refreshToken).toBe('rotated-refresh');
    });

    it('should propagate the store error when the refreshed tokens cannot be saved', async () => {
      const { service, store } = await makeService(makeStore(storedTokens()));
      postSpy.mockResolvedValue({ data: { access_token: 'refreshed-access', expires_in: 7200 } });
      const storeError = new Error('database unreachable');
      store.save.mockRejectedValue(storeError);

      await expect(service.refreshAccessToken()).rejects.toBe(storeError);
    });
  });

  describe('baseUrl', () => {
    it('should use the sandbox API when sandbox is enabled', async () => {
      const { service } = await makeService();

      expect(service.baseUrl).toBe('https://api.sandbox.ebay.com');
    });

    it('should call the production API when sandbox is disabled', async () => {
      const { service } = await makeService(makeStore(), { ...config, sandbox: false });
      withValidTokens(service);
      getSpy.mockResolvedValue({ data: {} });

      await service.getActiveListings();

      expect(service.baseUrl).toBe('https://api.ebay.com');
      expect(getSpy.mock.calls[0][0]).toMatch(/^https:\/\/api\.ebay\.com\//);
    });

    it('should use the production token url when sandbox is disabled', async () => {
      const { service } = await makeService(makeStore(), { ...config, sandbox: false });
      postSpy.mockResolvedValue(tokenResponse());

      await service.getInitialTokens('auth-code');

      expect(postSpy.mock.calls[0][0]).toBe('https://api.ebay.com/identity/v1/oauth2/token');
    });
  });

  describe('loadTokens', () => {
    freezeTime();

    it('should not touch the stores on construction', () => {
      const { store, accountStore } = makeLazyService(makeStore(storedTokens()));

      expect(store.get).not.toHaveBeenCalled();
      expect(store.save).not.toHaveBeenCalled();
      expect(accountStore.ensureDefaultAccount).not.toHaveBeenCalled();
      expect(accountStore.setStatus).not.toHaveBeenCalled();
    });

    it('should restore the saved tokens with a 5-minute expiry margin', async () => {
      const { service, store } = makeLazyService(makeStore(storedTokens()));

      await service.loadTokens();

      expect(store.get).toHaveBeenLastCalledWith(ACCOUNT_ID);
      expect(service.accessToken).toBe('stored-access');
      expect(service.refreshToken).toBe('stored-refresh');
      expect(service.tokenExpiration).toBe(NOW + 3_600_000 - MARGIN);
    });

    it('should leave the tokens empty when nothing is saved', async () => {
      const { service } = await makeService();

      expect(service.accessToken).toBeNull();
      expect(service.refreshToken).toBeNull();
      expect(service.tokenExpiration).toBeNull();
    });
  });

  describe('lazy token loading', () => {
    freezeTime();

    it('should load the tokens of its account on the first ensureValidToken, without HTTP call', async () => {
      const { service, store } = makeLazyService(makeStore(storedTokens()));

      await expect(service.ensureValidToken()).resolves.toBe('stored-access');

      expect(store.get).toHaveBeenCalledTimes(1);
      expect(store.get).toHaveBeenCalledWith(ACCOUNT_ID);
      expect(postSpy).not.toHaveBeenCalled();
      expect(getSpy).not.toHaveBeenCalled();
    });

    it('should not load the tokens again after a successful load', async () => {
      const { service, store } = makeLazyService(makeStore(storedTokens()));

      await service.ensureValidToken();
      await service.ensureValidToken();

      expect(store.get).toHaveBeenCalledTimes(1);
    });

    it('should not load again after a successful load that found no tokens', async () => {
      const { service, store } = makeLazyService(makeStore(null));

      await captureAppError(service.ensureValidToken());
      const error = await captureAppError(service.ensureValidToken());

      expect(error.code).toBe('EBAY_AUTH_REQUIRED');
      expect(store.get).toHaveBeenCalledTimes(1);
    });

    it('should not load again after an explicit loadTokens', async () => {
      const { service, store } = await makeService(makeStore(storedTokens()));

      await expect(service.ensureValidToken()).resolves.toBe('stored-access');

      expect(store.get).toHaveBeenCalledTimes(1);
    });

    it('should load the tokens before fetching the listings', async () => {
      const { service, store } = makeLazyService(makeStore(storedTokens()));
      getSpy.mockResolvedValue({ data: { total: 0 } });

      await expect(service.getActiveListings()).resolves.toEqual({ total: 0 });

      expect(store.get).toHaveBeenCalledWith(ACCOUNT_ID);
      expect(getSpy).toHaveBeenCalledTimes(1);
      expect(getSpy.mock.calls[0][1].headers.Authorization).toBe('Bearer stored-access');
    });

    it('should propagate a store error as is and retry the load on the next call', async () => {
      const store = makeStore();
      const storeError = new StoreError('get tokens', { name: 'PrismaClientInitializationError' });
      store.get.mockRejectedValueOnce(storeError).mockResolvedValueOnce(storedTokens());
      const { service } = makeLazyService(store);

      await expect(service.ensureValidToken()).rejects.toBe(storeError);
      await expect(service.ensureValidToken()).resolves.toBe('stored-access');

      expect(store.get).toHaveBeenCalledTimes(2);
    });

    it('should propagate a store error from getActiveListings without calling eBay', async () => {
      const store = makeStore();
      const storeError = new StoreError('get tokens', { name: 'PrismaClientInitializationError' });
      store.get.mockRejectedValue(storeError);
      const { service } = makeLazyService(store);

      await expect(service.getActiveListings()).rejects.toBe(storeError);
      expect(getSpy).not.toHaveBeenCalled();
    });

    describe('when the store reports the tokens as unreadable', () => {
      const unreadableStore = () => {
        const store = makeStore();
        store.get.mockRejectedValue(new UnreadableTokenError(ACCOUNT_ID));
        return store;
      };

      it('should reject ensureValidToken with EBAY_AUTH_REQUIRED', async () => {
        const { service } = makeLazyService(unreadableStore());

        const error = await captureAppError(service.ensureValidToken());

        expect(error.code).toBe('EBAY_AUTH_REQUIRED');
        expect(service.accessToken).toBeNull();
        expect(service.refreshToken).toBeNull();
        expect(service.tokenExpiration).toBeNull();
      });

      it('should warn with strings only, naming the account', async () => {
        const { service } = makeLazyService(unreadableStore());

        await captureAppError(service.ensureValidToken());

        expect(warnSpy).toHaveBeenCalled();
        const args = warnSpy.mock.calls.flat();
        for (const arg of args) {
          expect(typeof arg).toBe('string');
        }
        expect(args.join(' ')).toContain(ACCOUNT_ID);
      });

      it('should count as loaded and not retry', async () => {
        const store = unreadableStore();
        const { service } = makeLazyService(store);

        await captureAppError(service.ensureValidToken());
        const error = await captureAppError(service.ensureValidToken());

        expect(error.code).toBe('EBAY_AUTH_REQUIRED');
        expect(store.get).toHaveBeenCalledTimes(1);
      });

      it('should resolve loadTokens and leave the tokens empty', async () => {
        const store = unreadableStore();
        const { service } = makeLazyService(store);

        await expect(service.loadTokens()).resolves.toBeUndefined();

        expect(service.accessToken).toBeNull();
        expect(service.refreshToken).toBeNull();
        expect(warnSpy).toHaveBeenCalled();
        await captureAppError(service.ensureValidToken());
        expect(store.get).toHaveBeenCalledTimes(1);
      });

      it('should reject getActiveListings with EBAY_AUTH_REQUIRED without calling eBay', async () => {
        const { service } = makeLazyService(unreadableStore());

        const error = await captureAppError(service.getActiveListings());

        expect(error.code).toBe('EBAY_AUTH_REQUIRED');
        expect(getSpy).not.toHaveBeenCalled();
      });
    });

    it('should propagate a raw decryption error like any store error and retry the next call', async () => {
      // Same shape as crypto's TokenDecryptionError: the service must not special-case it.
      const decryptionError = new Error('Cannot decrypt the token');
      decryptionError.name = 'TokenDecryptionError';
      const store = makeStore();
      store.get.mockRejectedValueOnce(decryptionError).mockResolvedValueOnce(storedTokens());
      const { service } = makeLazyService(store);

      await expect(service.ensureValidToken()).rejects.toBe(decryptionError);
      await expect(service.ensureValidToken()).resolves.toBe('stored-access');

      expect(store.get).toHaveBeenCalledTimes(2);
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it('should reject loadTokens with a store error as is', async () => {
      const store = makeStore();
      const storeError = new StoreError('get tokens', { name: 'PrismaClientInitializationError' });
      store.get.mockRejectedValue(storeError);
      const { service } = makeLazyService(store);

      await expect(service.loadTokens()).rejects.toBe(storeError);
      expect(warnSpy).not.toHaveBeenCalled();
    });
  });

  describe('getInitialTokens', () => {
    freezeTime();

    it('should reject with EBAY_API_ERROR / 502 when eBay rejects the code (400)', async () => {
      const { service, store } = await makeService();
      postSpy.mockRejectedValue(axiosError(400));

      const error = await captureAppError(service.getInitialTokens('bad-code'));

      expect(error.code).toBe('EBAY_API_ERROR');
      expect(store.save).not.toHaveBeenCalled();
    });

    it('should exchange the code, save the tokens and return them', async () => {
      const { service, store } = await makeService();
      postSpy.mockResolvedValue(tokenResponse({ refresh_token_expires_in: 47_304_000 }));

      const result = await service.getInitialTokens('auth-code');

      expect(postSpy).toHaveBeenCalledTimes(1);
      const [url, body, options] = postSpy.mock.calls[0];
      expect(url).toBe(TOKEN_URL);
      const params = new URLSearchParams(body);
      expect(params.get('grant_type')).toBe('authorization_code');
      expect(params.get('code')).toBe('auth-code');
      expect(params.get('redirect_uri')).toBe('My-RuName');
      expect(options.headers.Authorization).toBe(expectedBasicAuth);
      expect(result).toEqual({
        accessToken: 'new-access',
        refreshToken: 'new-refresh',
        expiresIn: 7200,
      });
      expect(service.accessToken).toBe('new-access');
      expect(service.refreshToken).toBe('new-refresh');
      expect(service.tokenExpiration).toBe(NOW + 7_200_000 - MARGIN);
      expect(store.save).toHaveBeenCalledTimes(1);
      expect(store.save).toHaveBeenCalledWith(ACCOUNT_ID, {
        accessToken: 'new-access',
        accessTokenExpiresAt: new Date(NOW + 7_200_000),
        refreshToken: 'new-refresh',
        refreshTokenExpiresAt: new Date(NOW + 47_304_000_000),
      });
    });

    it('should save a null refreshTokenExpiresAt when eBay does not give it', async () => {
      const { service, store } = await makeService();
      postSpy.mockResolvedValue(tokenResponse());

      await service.getInitialTokens('auth-code');

      expect(store.save).toHaveBeenCalledWith(ACCOUNT_ID, {
        accessToken: 'new-access',
        accessTokenExpiresAt: new Date(NOW + 7_200_000),
        refreshToken: 'new-refresh',
        refreshTokenExpiresAt: null,
      });
    });

    it('should propagate the store error when the tokens cannot be saved', async () => {
      const { service, store } = await makeService();
      postSpy.mockResolvedValue(tokenResponse());
      const storeError = new Error('database unreachable');
      store.save.mockRejectedValue(storeError);

      await expect(service.getInitialTokens('auth-code')).rejects.toBe(storeError);
    });

    it('should mark the account connected once the tokens are saved', async () => {
      const { service, store, accountStore } = await makeService();
      postSpy.mockResolvedValue(tokenResponse());

      await service.getInitialTokens('auth-code');

      expect(accountStore.setStatus).toHaveBeenCalledTimes(1);
      expect(accountStore.setStatus).toHaveBeenCalledWith(ACCOUNT_ID, 'CONNECTED');
      expect(store.save.mock.invocationCallOrder[0]).toBeLessThan(
        accountStore.setStatus.mock.invocationCallOrder[0],
      );
    });

    it('should not mark the account connected when the tokens cannot be saved', async () => {
      const { service, store, accountStore } = await makeService();
      postSpy.mockResolvedValue(tokenResponse());
      store.save.mockRejectedValue(new StoreError('save tokens', { name: 'Error' }));

      await expect(service.getInitialTokens('auth-code')).rejects.toBeInstanceOf(StoreError);
      expect(accountStore.setStatus).not.toHaveBeenCalled();
    });

    it('should count the obtained tokens as loaded', async () => {
      const { service, store } = makeLazyService(makeStore(storedTokens()));
      postSpy.mockResolvedValue(tokenResponse());

      await service.getInitialTokens('auth-code');

      await expect(service.ensureValidToken()).resolves.toBe('new-access');
      expect(store.get).not.toHaveBeenCalled();
    });
  });
});
