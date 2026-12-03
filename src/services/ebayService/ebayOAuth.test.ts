import axios, { AxiosError, AxiosHeaders, type InternalAxiosRequestConfig } from 'axios';
import type { EbayConfig } from '../../config/env';
import { AppError } from '../../errors';
import { ACCOUNT_SCOPES, createEbayOAuthClient, EBAY_SCOPES } from '.';

const config: EbayConfig = {
  appId: 'TestApp-1234567890',
  certId: 'cert',
  devId: 'dev',
  sandbox: true,
  marketplaceId: 'EBAY_FR',
  ruName: 'Test-RuName',
};
const NOW = 1_800_000_000_000;

const httpError = (status: number) => {
  const requestConfig = { headers: new AxiosHeaders() } as InternalAxiosRequestConfig;
  return new AxiosError(
    'failed',
    'ERR_BAD_REQUEST',
    requestConfig,
    {},
    {
      status,
      statusText: '',
      headers: {},
      config: requestConfig,
      data: {},
    },
  );
};

const rejectionOf = async (promise: Promise<unknown>): Promise<AppError> => {
  try {
    await promise;
  } catch (error) {
    return error as AppError;
  }
  throw new Error('expected the promise to reject');
};

describe('createEbayOAuthClient', () => {
  let postSpy: jest.SpyInstance;
  let getSpy: jest.SpyInstance;

  beforeEach(() => {
    postSpy = jest.spyOn(axios, 'post');
    getSpy = jest.spyOn(axios, 'get');
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('should request the inventory scopes plus the identity scope for new accounts', () => {
    expect(ACCOUNT_SCOPES).toEqual([
      ...EBAY_SCOPES,
      'https://api.ebay.com/oauth/api_scope/commerce.identity.readonly',
    ]);
  });

  describe('authorizationUrl', () => {
    it.each([
      [true, 'https://auth.sandbox.ebay.com/oauth2/authorize'],
      [false, 'https://auth.ebay.com/oauth2/authorize'],
    ])('should point directly at the eBay authorize endpoint (sandbox=%s)', (sandbox, base) => {
      const url = new URL(createEbayOAuthClient({ ...config, sandbox }).authorizationUrl('st'));

      expect(`${url.origin}${url.pathname}`).toBe(base);
    });

    it('should encode client id, redirect uri, scopes, state and force the login', () => {
      const state = 'a&b=c#d+e f';
      const url = new URL(
        createEbayOAuthClient({ ...config, ruName: 'Ru&Name' }).authorizationUrl(state),
      );

      expect(Object.fromEntries(url.searchParams)).toEqual({
        client_id: config.appId,
        response_type: 'code',
        redirect_uri: 'Ru&Name',
        scope: ACCOUNT_SCOPES.join(' '),
        state,
        prompt: 'login',
      });
    });
  });

  describe('exchangeCode', () => {
    it('should post an encoded authorization_code grant with basic auth', async () => {
      postSpy.mockResolvedValue({
        data: { access_token: 'acc', refresh_token: 'ref', expires_in: 7200 },
      });

      await createEbayOAuthClient(config).exchangeCode('a&b=c#d', NOW);

      const [url, body, options] = postSpy.mock.calls[0];
      expect(url).toBe('https://api.sandbox.ebay.com/identity/v1/oauth2/token');
      const params = new URLSearchParams(body);
      expect(Object.fromEntries(params)).toEqual({
        grant_type: 'authorization_code',
        code: 'a&b=c#d',
        redirect_uri: config.ruName,
      });
      expect(options.headers.Authorization).toBe(
        `Basic ${Buffer.from('TestApp-1234567890:cert').toString('base64')}`,
      );
      expect(options.headers['Content-Type']).toBe('application/x-www-form-urlencoded');
    });

    it('should return the tokens with absolute expiry dates', async () => {
      postSpy.mockResolvedValue({
        data: {
          access_token: 'acc',
          refresh_token: 'ref',
          expires_in: 7200,
          refresh_token_expires_in: 1000,
        },
      });

      await expect(createEbayOAuthClient(config).exchangeCode('code', NOW)).resolves.toEqual({
        accessToken: 'acc',
        accessTokenExpiresAt: new Date(NOW + 7200 * 1000),
        refreshToken: 'ref',
        refreshTokenExpiresAt: new Date(NOW + 1000 * 1000),
      });
    });

    it('should leave the refresh token expiry null when eBay does not give it', async () => {
      postSpy.mockResolvedValue({
        data: { access_token: 'acc', refresh_token: 'ref', expires_in: 7200 },
      });

      const tokens = await createEbayOAuthClient(config).exchangeCode('code', NOW);

      expect(tokens.refreshTokenExpiresAt).toBeNull();
    });

    it('should default to the current time', async () => {
      jest.spyOn(Date, 'now').mockReturnValue(NOW);
      postSpy.mockResolvedValue({
        data: { access_token: 'acc', refresh_token: 'ref', expires_in: 10 },
      });

      const tokens = await createEbayOAuthClient(config).exchangeCode('code');

      expect(tokens.accessTokenExpiresAt).toEqual(new Date(NOW + 10_000));
    });

    it('should translate an eBay failure into an AppError', async () => {
      postSpy.mockRejectedValue(httpError(400));

      const error = await rejectionOf(createEbayOAuthClient(config).exchangeCode('bad'));

      expect(error).toBeInstanceOf(AppError);
      expect(error.code).toBe('EBAY_API_ERROR');
    });

    it('should reject a response without refresh token', async () => {
      postSpy.mockResolvedValue({ data: { access_token: 'acc', expires_in: 7200 } });

      const error = await rejectionOf(createEbayOAuthClient(config).exchangeCode('code'));

      expect(error.code).toBe('EBAY_API_ERROR');
      expect(error.message).not.toContain('acc');
    });
  });

  describe('fetchUserId', () => {
    it.each([
      [true, 'https://apiz.sandbox.ebay.com/commerce/identity/v1/user/'],
      [false, 'https://apiz.ebay.com/commerce/identity/v1/user/'],
    ])('should call getUser with the access token (sandbox=%s)', async (sandbox, url) => {
      getSpy.mockResolvedValue({ data: { userId: 'ebay-user-1', username: 'seller' } });

      await expect(createEbayOAuthClient({ ...config, sandbox }).fetchUserId('acc')).resolves.toBe(
        'ebay-user-1',
      );

      expect(getSpy).toHaveBeenCalledWith(url, { headers: { Authorization: 'Bearer acc' } });
    });

    it('should translate an eBay failure into an AppError', async () => {
      getSpy.mockRejectedValue(httpError(500));

      const error = await rejectionOf(createEbayOAuthClient(config).fetchUserId('acc'));

      expect(error.code).toBe('EBAY_API_ERROR');
    });

    it.each([
      ['no user id', {}],
      ['an empty user id', { userId: '' }],
      ['no body', undefined],
    ])('should reject a response with %s', async (_label, data) => {
      getSpy.mockResolvedValue({ data });

      const error = await rejectionOf(createEbayOAuthClient(config).fetchUserId('acc'));

      expect(error.code).toBe('EBAY_API_ERROR');
    });
  });
});
