import axios, { AxiosError, AxiosHeaders, type InternalAxiosRequestConfig } from 'axios';
import type { EbayConfig } from '../../config/env';
import { AppError } from '../../errors';
import type { TokenStorage } from '../../store/tokenStorage';
import { EbayService } from '.';

const config: EbayConfig = {
  appId: 'App-123',
  certId: 'Cert-456',
  devId: 'Dev-789',
  ruName: 'My-RuName',
  sandbox: true,
  marketplaceId: 'EBAY_FR',
};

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

const makeStorage = () =>
  ({
    getTokens: jest.fn().mockResolvedValue(null),
    saveTokens: jest.fn().mockResolvedValue(undefined),
  }) as unknown as jest.Mocked<TokenStorage>;

/** Builds the service and waits for the (not awaited) initial token load. */
const makeService = async (storage = makeStorage()) => {
  const service = new EbayService(config, storage);
  await service.loadTokens();
  return { service, storage };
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

describe('EbayService', () => {
  let getSpy: jest.SpyInstance;
  let postSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
    getSpy = jest.spyOn(axios, 'get').mockRejectedValue(new Error('unexpected axios.get'));
    postSpy = jest.spyOn(axios, 'post').mockRejectedValue(new Error('unexpected axios.post'));
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('ensureValidToken', () => {
    it('should reject with EBAY_AUTH_REQUIRED / 401 when there are no tokens', async () => {
      const { service } = await makeService();

      const error = await captureAppError(service.ensureValidToken());

      expect(error.code).toBe('EBAY_AUTH_REQUIRED');
      expect(error.status).toBe(401);
    });

    it('should return the current access token when it is still valid', async () => {
      const { service } = await makeService();
      withValidTokens(service);

      await expect(service.ensureValidToken()).resolves.toBe('access');
      expect(postSpy).not.toHaveBeenCalled();
    });
  });

  describe('getActiveListings', () => {
    it('should reject with EBAY_AUTH_REQUIRED without calling eBay when there are no tokens', async () => {
      const { service } = await makeService();

      const error = await captureAppError(service.getActiveListings());

      expect(error.code).toBe('EBAY_AUTH_REQUIRED');
      expect(error.status).toBe(401);
      expect(getSpy).not.toHaveBeenCalled();
    });

    it.each([
      [401, 'EBAY_AUTH_EXPIRED', 401],
      [429, 'EBAY_RATE_LIMIT', 429],
      [500, 'EBAY_API_ERROR', 502],
    ])('should map an eBay %i to %s / %i', async (ebayStatus, code, status) => {
      const { service } = await makeService();
      withValidTokens(service);
      const original = axiosError(ebayStatus);
      getSpy.mockRejectedValue(original);

      const error = await captureAppError(service.getActiveListings());

      expect(error.code).toBe(code);
      expect(error.status).toBe(status);
      expect(error.cause).toBe(original);
    });

    it('should map a network error to EBAY_API_ERROR / 502', async () => {
      const { service } = await makeService();
      withValidTokens(service);
      getSpy.mockRejectedValue(axiosError());

      const error = await captureAppError(service.getActiveListings());

      expect(error.code).toBe('EBAY_API_ERROR');
      expect(error.status).toBe(502);
    });

    it('should return the response data on success', async () => {
      const { service } = await makeService();
      withValidTokens(service);
      const data = { total: 1, items: [{ sku: 'A' }] };
      getSpy.mockResolvedValue({ data });

      await expect(service.getActiveListings()).resolves.toEqual(data);
      expect(getSpy).toHaveBeenCalledTimes(1);
      expect(getSpy.mock.calls[0][1].headers.Authorization).toBe('Bearer access');
    });
  });

  describe('refreshAccessToken (expired token)', () => {
    it.each([400, 401])(
      'should reject with EBAY_AUTH_REQUIRED / 401 when eBay refuses the refresh token (%i)',
      async (ebayStatus) => {
        const { service } = await makeService();
        withExpiredTokens(service);
        postSpy.mockRejectedValue(axiosError(ebayStatus));

        const error = await captureAppError(service.ensureValidToken());

        expect(error.code).toBe('EBAY_AUTH_REQUIRED');
        expect(error.status).toBe(401);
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
      expect(error.status).toBe(502);
    });

    it('should reject with INTERNAL_ERROR / 500 on a non-axios error', async () => {
      const { service, storage } = await makeService();
      withExpiredTokens(service);
      const original = new Error('boom');
      postSpy.mockRejectedValue(original);

      const error = await captureAppError(service.refreshAccessToken());

      expect(error.code).toBe('INTERNAL_ERROR');
      expect(error.status).toBe(500);
      expect(error.cause).toBe(original);
      expect(storage.saveTokens).not.toHaveBeenCalled();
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
      const { service, storage } = await makeService();
      withExpiredTokens(service);
      postSpy.mockResolvedValue(tokenResponse());
      const before = Date.now();

      await expect(service.ensureValidToken()).resolves.toBe('new-access');

      expect(service.accessToken).toBe('new-access');
      expect(service.refreshToken).toBe('new-refresh');
      expect(service.tokenExpiration).toBeGreaterThan(before);
      expect(storage.saveTokens).toHaveBeenCalledWith('App-123', {
        accessToken: 'new-access',
        refreshToken: 'new-refresh',
        tokenExpiration: service.tokenExpiration,
      });
    });
  });

  describe('baseUrl', () => {
    it('should use the sandbox API when sandbox is enabled', async () => {
      const { service } = await makeService();

      expect(service.baseUrl).toBe('https://api.sandbox.ebay.com');
    });

    it('should call the production API when sandbox is disabled', async () => {
      const service = new EbayService({ ...config, sandbox: false }, makeStorage());
      await service.loadTokens();
      withValidTokens(service);
      getSpy.mockResolvedValue({ data: {} });

      await service.getActiveListings();

      expect(service.baseUrl).toBe('https://api.ebay.com');
      expect(getSpy.mock.calls[0][0]).toMatch(/^https:\/\/api\.ebay\.com\//);
    });
  });

  describe('loadTokens', () => {
    it('should restore the tokens saved for the app id', async () => {
      const storage = makeStorage();
      storage.getTokens.mockResolvedValue({
        accessToken: 'saved-access',
        refreshToken: 'saved-refresh',
        tokenExpiration: 1234,
      });
      const service = new EbayService(config, storage);

      await service.loadTokens();

      expect(storage.getTokens).toHaveBeenCalledWith('App-123');
      expect(service.accessToken).toBe('saved-access');
      expect(service.refreshToken).toBe('saved-refresh');
      expect(service.tokenExpiration).toBe(1234);
    });

    it('should leave the tokens empty when nothing is saved', async () => {
      const { service } = await makeService();

      expect(service.accessToken).toBeNull();
      expect(service.refreshToken).toBeNull();
      expect(service.tokenExpiration).toBeNull();
    });
  });

  describe('getInitialTokens', () => {
    it('should reject with EBAY_API_ERROR / 502 when eBay rejects the code (400)', async () => {
      const { service, storage } = await makeService();
      postSpy.mockRejectedValue(axiosError(400));

      const error = await captureAppError(service.getInitialTokens('bad-code'));

      expect(error.code).toBe('EBAY_API_ERROR');
      expect(error.status).toBe(502);
      expect(storage.saveTokens).not.toHaveBeenCalled();
    });

    it('should store and save the tokens on success', async () => {
      const { service, storage } = await makeService();
      postSpy.mockResolvedValue(tokenResponse());

      const result = await service.getInitialTokens('good-code');

      expect(result).toEqual({
        accessToken: 'new-access',
        refreshToken: 'new-refresh',
        expiresIn: 7200,
      });
      expect(service.accessToken).toBe('new-access');
      expect(storage.saveTokens).toHaveBeenCalledWith('App-123', {
        accessToken: 'new-access',
        refreshToken: 'new-refresh',
        tokenExpiration: service.tokenExpiration,
      });
    });
  });
});
