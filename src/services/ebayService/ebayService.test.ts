import axios from 'axios';
import type { EbayConfig } from '../../config/env';
import type { AccountTokens, TokenStore } from '../../store/tokenStore';
import { EBAY_SCOPES, EbayService } from '.';

jest.mock('axios');

const ACCOUNT_ID = '00000000-0000-4000-8000-000000000001';
const NOW = new Date('2026-12-03T10:00:00.000Z').getTime();
const MARGIN = 300_000;
const TOKEN_URL = 'https://api.sandbox.ebay.com/identity/v1/oauth2/token';

const makeConfig = (overrides: Partial<EbayConfig> = {}): EbayConfig => ({
  appId: 'App-123',
  certId: 'Cert-456',
  devId: 'Dev-789',
  ruName: 'My-RuName',
  sandbox: true,
  marketplaceId: 'EBAY_FR',
  ...overrides,
});

const storedTokens = (overrides: Partial<AccountTokens> = {}): AccountTokens => ({
  accessToken: 'stored-access',
  accessTokenExpiresAt: new Date(NOW + 3_600_000),
  refreshToken: 'stored-refresh',
  refreshTokenExpiresAt: new Date('2028-01-01T00:00:00.000Z'),
  ...overrides,
});

const makeTokenStore = (tokens: AccountTokens | null = null): jest.Mocked<TokenStore> => ({
  save: jest.fn().mockResolvedValue(undefined),
  get: jest.fn().mockResolvedValue(tokens),
});

/** Builds the service and waits for the tokens loaded by the constructor. */
const createService = async (
  tokens: AccountTokens | null = null,
  config: EbayConfig = makeConfig(),
) => {
  const tokenStore = makeTokenStore(tokens);
  const service = new EbayService(config, tokenStore, ACCOUNT_ID);
  await new Promise(setImmediate);
  return { service, tokenStore };
};

const expectedBasicAuth = `Basic ${Buffer.from('App-123:Cert-456').toString('base64')}`;

describe('EbayService', () => {
  let logSpy: jest.SpyInstance;
  let errorSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    jest.setSystemTime(NOW);
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.useRealTimers();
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
      const { service } = await createService();

      expect(service.getRequiredScopes()).toBe(EBAY_SCOPES.join(' '));
    });
  });

  describe('constructor', () => {
    it('should use the sandbox base url when sandbox is true', async () => {
      const { service } = await createService(null, makeConfig({ sandbox: true }));

      expect(service.baseUrl).toBe('https://api.sandbox.ebay.com');
      expect(service.config).toEqual(makeConfig({ sandbox: true }));
    });

    it('should use the production base url when sandbox is false', async () => {
      const { service } = await createService(null, makeConfig({ sandbox: false }));

      expect(service.baseUrl).toBe('https://api.ebay.com');
    });

    it('should load the tokens of its account from the token store', async () => {
      const tokenStore = makeTokenStore(storedTokens());

      const service = new EbayService(makeConfig(), tokenStore, ACCOUNT_ID);

      expect(tokenStore.get).toHaveBeenCalledTimes(1);
      expect(tokenStore.get).toHaveBeenCalledWith(ACCOUNT_ID);
      await new Promise(setImmediate);
      expect(service.accessToken).toBe('stored-access');
      expect(service.refreshToken).toBe('stored-refresh');
      expect(service.tokenExpiration).toBe(NOW + 3_600_000 - MARGIN);
    });

    it('should leave the tokens null when the account has none', async () => {
      const { service, tokenStore } = await createService(null);

      expect(tokenStore.get).toHaveBeenCalledWith(ACCOUNT_ID);
      expect(service.accessToken).toBeNull();
      expect(service.refreshToken).toBeNull();
      expect(service.tokenExpiration).toBeNull();
    });
  });

  describe('loadTokens', () => {
    it('should reload the tokens from the store when called again', async () => {
      const { service, tokenStore } = await createService(null);
      tokenStore.get.mockResolvedValue(storedTokens({ accessToken: 'reloaded' }));

      await service.loadTokens();

      expect(tokenStore.get).toHaveBeenCalledTimes(2);
      expect(tokenStore.get).toHaveBeenLastCalledWith(ACCOUNT_ID);
      expect(service.accessToken).toBe('reloaded');
    });
  });

  describe('getInitialTokens', () => {
    it('should exchange the code, save the tokens and return them', async () => {
      const { service, tokenStore } = await createService();
      jest.mocked(axios.post).mockResolvedValue({
        data: {
          access_token: 'new-access',
          refresh_token: 'new-refresh',
          expires_in: 7200,
          refresh_token_expires_in: 47_304_000,
        },
      });

      const result = await service.getInitialTokens('auth-code');

      expect(axios.post).toHaveBeenCalledTimes(1);
      const [url, body, options] = jest.mocked(axios.post).mock.calls[0];
      expect(url).toBe(TOKEN_URL);
      expect(body).toEqual(expect.stringContaining('grant_type=authorization_code'));
      expect(body).toEqual(expect.stringContaining('code=auth-code'));
      expect(body).toEqual(expect.stringContaining('redirect_uri=My-RuName'));
      expect(options?.headers?.Authorization).toBe(expectedBasicAuth);
      expect(tokenStore.save).toHaveBeenCalledTimes(1);
      expect(tokenStore.save).toHaveBeenCalledWith(ACCOUNT_ID, {
        accessToken: 'new-access',
        accessTokenExpiresAt: new Date(NOW + 7_200_000),
        refreshToken: 'new-refresh',
        refreshTokenExpiresAt: new Date(NOW + 47_304_000_000),
      });
      expect(result).toEqual({
        accessToken: 'new-access',
        refreshToken: 'new-refresh',
        expiresIn: 7200,
      });
      expect(service.accessToken).toBe('new-access');
      expect(service.refreshToken).toBe('new-refresh');
      expect(service.tokenExpiration).toBe(NOW + 7_200_000 - MARGIN);
    });

    it('should use the production token url when not in sandbox', async () => {
      const { service } = await createService(null, makeConfig({ sandbox: false }));
      jest.mocked(axios.post).mockResolvedValue({
        data: { access_token: 'a', refresh_token: 'r', expires_in: 7200 },
      });

      await service.getInitialTokens('auth-code');

      expect(jest.mocked(axios.post).mock.calls[0][0]).toBe(
        'https://api.ebay.com/identity/v1/oauth2/token',
      );
    });

    it('should save a null refreshTokenExpiresAt when eBay does not give it', async () => {
      const { service, tokenStore } = await createService();
      jest.mocked(axios.post).mockResolvedValue({
        data: { access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 7200 },
      });

      await service.getInitialTokens('auth-code');

      expect(tokenStore.save).toHaveBeenCalledWith(ACCOUNT_ID, {
        accessToken: 'new-access',
        accessTokenExpiresAt: new Date(NOW + 7_200_000),
        refreshToken: 'new-refresh',
        refreshTokenExpiresAt: null,
      });
    });

    it('should log and throw when eBay rejects the code', async () => {
      const { service, tokenStore } = await createService();
      jest
        .mocked(axios.post)
        .mockRejectedValue(
          Object.assign(new Error('400'), { response: { data: { error: 'invalid_grant' } } }),
        );

      await expect(service.getInitialTokens('bad-code')).rejects.toThrow(
        "Impossible d'obtenir les tokens initiaux",
      );
      expect(errorSpy).toHaveBeenCalled();
      expect(tokenStore.save).not.toHaveBeenCalled();
    });

    it('should log and throw when the tokens cannot be saved', async () => {
      const { service, tokenStore } = await createService();
      jest.mocked(axios.post).mockResolvedValue({
        data: { access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 7200 },
      });
      tokenStore.save.mockRejectedValue(new Error('database unreachable'));

      await expect(service.getInitialTokens('auth-code')).rejects.toThrow(
        "Impossible d'obtenir les tokens initiaux",
      );
      expect(errorSpy).toHaveBeenCalled();
    });
  });

  describe('refreshAccessToken', () => {
    it('should keep the previous refresh token and its expiry when eBay returns none', async () => {
      const { service, tokenStore } = await createService(storedTokens());
      jest.mocked(axios.post).mockResolvedValue({
        data: { access_token: 'refreshed-access', expires_in: 7200 },
      });

      await service.refreshAccessToken();

      const [url, body, options] = jest.mocked(axios.post).mock.calls[0];
      expect(url).toBe(TOKEN_URL);
      expect(body).toEqual(expect.stringContaining('grant_type=refresh_token'));
      expect(body).toEqual(expect.stringContaining('refresh_token=stored-refresh'));
      expect(options?.headers?.Authorization).toBe(expectedBasicAuth);
      expect(tokenStore.save).toHaveBeenCalledTimes(1);
      expect(tokenStore.save).toHaveBeenCalledWith(ACCOUNT_ID, {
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
      const { service, tokenStore } = await createService(
        storedTokens({ refreshTokenExpiresAt: null }),
      );
      jest.mocked(axios.post).mockResolvedValue({
        data: { access_token: 'refreshed-access', expires_in: 7200 },
      });

      await service.refreshAccessToken();

      expect(tokenStore.save).toHaveBeenCalledWith(
        ACCOUNT_ID,
        expect.objectContaining({ refreshToken: 'stored-refresh', refreshTokenExpiresAt: null }),
      );
    });

    it('should keep the refresh token expiry obtained with the initial tokens', async () => {
      const { service, tokenStore } = await createService(null);
      jest
        .mocked(axios.post)
        .mockResolvedValueOnce({
          data: {
            access_token: 'initial-access',
            refresh_token: 'initial-refresh',
            expires_in: 7200,
            refresh_token_expires_in: 1000,
          },
        })
        .mockResolvedValueOnce({ data: { access_token: 'refreshed-access', expires_in: 7200 } });
      await service.getInitialTokens('auth-code');
      jest.setSystemTime(NOW + 60_000);

      await service.refreshAccessToken();

      expect(tokenStore.save).toHaveBeenLastCalledWith(ACCOUNT_ID, {
        accessToken: 'refreshed-access',
        accessTokenExpiresAt: new Date(NOW + 60_000 + 7_200_000),
        refreshToken: 'initial-refresh',
        refreshTokenExpiresAt: new Date(NOW + 1_000_000),
      });
    });

    it('should replace the refresh token and its expiry when eBay returns new ones', async () => {
      const { service, tokenStore } = await createService(storedTokens());
      jest.mocked(axios.post).mockResolvedValue({
        data: {
          access_token: 'refreshed-access',
          refresh_token: 'rotated-refresh',
          expires_in: 7200,
          refresh_token_expires_in: 2000,
        },
      });

      await service.refreshAccessToken();

      expect(tokenStore.save).toHaveBeenCalledWith(ACCOUNT_ID, {
        accessToken: 'refreshed-access',
        accessTokenExpiresAt: new Date(NOW + 7_200_000),
        refreshToken: 'rotated-refresh',
        refreshTokenExpiresAt: new Date(NOW + 2_000_000),
      });
      expect(service.refreshToken).toBe('rotated-refresh');
    });

    it('should log and throw when eBay rejects the refresh', async () => {
      const { service, tokenStore } = await createService(storedTokens());
      jest.mocked(axios.post).mockRejectedValue(new Error('401'));

      await expect(service.refreshAccessToken()).rejects.toThrow(
        'Impossible de rafraîchir le token',
      );
      expect(errorSpy).toHaveBeenCalled();
      expect(tokenStore.save).not.toHaveBeenCalled();
    });

    it('should throw when the refreshed tokens cannot be saved', async () => {
      const { service, tokenStore } = await createService(storedTokens());
      jest.mocked(axios.post).mockResolvedValue({
        data: { access_token: 'refreshed-access', expires_in: 7200 },
      });
      tokenStore.save.mockRejectedValue(new Error('database unreachable'));

      await expect(service.refreshAccessToken()).rejects.toThrow(
        'Impossible de rafraîchir le token',
      );
    });
  });

  describe('ensureValidToken', () => {
    it('should throw when there are no tokens', async () => {
      const { service } = await createService(null);

      await expect(service.ensureValidToken()).rejects.toThrow(/Authentification requise/);
    });

    it('should throw when the refresh token is missing', async () => {
      const { service } = await createService(null);
      service.accessToken = 'access-only';

      await expect(service.ensureValidToken()).rejects.toThrow(/Authentification requise/);
    });

    it('should return the current token when it is still valid', async () => {
      const { service } = await createService(storedTokens());

      await expect(service.ensureValidToken()).resolves.toBe('stored-access');
      expect(axios.post).not.toHaveBeenCalled();
    });

    it('should return the current token when its expiration is unknown', async () => {
      const { service } = await createService(null);
      service.accessToken = 'access';
      service.refreshToken = 'refresh';

      await expect(service.ensureValidToken()).resolves.toBe('access');
      expect(axios.post).not.toHaveBeenCalled();
    });

    it('should refresh the token once it is within the safety margin', async () => {
      const { service } = await createService(storedTokens());
      jest.setSystemTime(NOW + 3_600_000 - MARGIN);
      jest.mocked(axios.post).mockResolvedValue({
        data: { access_token: 'refreshed-access', expires_in: 7200 },
      });

      await expect(service.ensureValidToken()).resolves.toBe('refreshed-access');
      expect(axios.post).toHaveBeenCalledTimes(1);
    });
  });

  describe('getActiveListings', () => {
    it('should fetch the active listings with the bearer token and marketplace', async () => {
      const { service } = await createService(storedTokens());
      const data = { total: 1, items: [{ sku: 'A' }] };
      jest.mocked(axios.get).mockResolvedValue({ data });

      await expect(service.getActiveListings()).resolves.toBe(data);

      expect(axios.get).toHaveBeenCalledWith(
        'https://api.sandbox.ebay.com/sell/marketplace/v1/item',
        {
          headers: {
            Authorization: 'Bearer stored-access',
            'Content-Type': 'application/json',
            'X-EBAY-C-MARKETPLACE-ID': 'EBAY_FR',
          },
          params: { limit: 100, offset: 0, filter: 'status:{ACTIVE}' },
        },
      );
      expect(logSpy).toHaveBeenCalled();
    });

    it('should return an empty response body as is', async () => {
      const { service } = await createService(storedTokens());
      jest.mocked(axios.get).mockResolvedValue({ data: undefined });

      await expect(service.getActiveListings()).resolves.toBeUndefined();
    });

    it('should throw when the marketplace id is empty', async () => {
      const { service } = await createService(storedTokens(), makeConfig({ marketplaceId: '' }));

      await expect(service.getActiveListings()).rejects.toThrow(
        'Erreur lors de la récupération des annonces: MarketplaceId non défini',
      );
      expect(axios.get).not.toHaveBeenCalled();
    });

    it('should throw when there are no tokens', async () => {
      const { service } = await createService(null);

      await expect(service.getActiveListings()).rejects.toThrow(
        /^Erreur lors de la récupération des annonces: .*Authentification requise/,
      );
    });

    it('should wrap and log eBay errors', async () => {
      const { service } = await createService(storedTokens());
      jest.mocked(axios.get).mockRejectedValue(
        Object.assign(new Error('Request failed with status code 403'), {
          response: { status: 403, statusText: 'Forbidden', data: { errors: [] } },
          config: { url: 'https://api.sandbox.ebay.com/sell/marketplace/v1/item', headers: {} },
        }),
      );

      await expect(service.getActiveListings()).rejects.toThrow(
        'Erreur lors de la récupération des annonces: Request failed with status code 403',
      );
      expect(errorSpy).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ status: 403, marketplaceId: 'EBAY_FR' }),
      );
    });
  });
});
