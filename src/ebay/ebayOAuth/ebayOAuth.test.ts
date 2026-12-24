import { AxiosError, AxiosHeaders, type InternalAxiosRequestConfig } from 'axios';
import { AppError } from '../../errors';
import { EBAY_CONFIG } from '../../testing/fixtures';
import type { EbayHttpRequest } from '../ebayApi';
import { EBAY_SCOPES, FULFILLMENT_SCOPE } from '../scopes';
import { createEbayOAuthClient } from '.';

const config = EBAY_CONFIG;
const NOW = 1_800_000_000_000;

/** Fake HTTP layer given to ebay-api: no network, calls recorded. */
const fakeRequest = () => {
  const request = {
    instance: {},
    get: jest.fn().mockRejectedValue(new Error('unexpected get')),
    post: jest.fn().mockRejectedValue(new Error('unexpected post')),
    postForm: jest.fn().mockRejectedValue(new Error('unexpected postForm')),
    put: jest.fn().mockRejectedValue(new Error('unexpected put')),
    delete: jest.fn().mockRejectedValue(new Error('unexpected delete')),
  };
  return request as typeof request & EbayHttpRequest;
};

const httpError = (status: number, data: unknown = {}) => {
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
      data,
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

describe('EBAY_SCOPES', () => {
  it('should be frozen so nobody can change the requested scopes', () => {
    // Given
    // When
    // Then
    expect(Object.isFrozen(EBAY_SCOPES)).toBe(true);
  });
});

describe('EBAY_SCOPES list', () => {
  it('should be exactly the 14 former scopes followed by sell.listing and sell.account.readonly', () => {
    // Given
    const base = 'https://api.ebay.com/oauth/api_scope';

    // When
    const scopes = [...EBAY_SCOPES];

    // Then
    expect(scopes).toEqual([
      'https://api.ebay.com/oauth/api_scope',
      'https://api.ebay.com/oauth/api_scope/sell.inventory',
      'https://api.ebay.com/oauth/api_scope/sell.inventory.readonly',
      'https://api.ebay.com/oauth/api_scope/commerce.identity.readonly',
      'https://api.ebay.com/oauth/api_scope/sell.fulfillment',
      `${base}/sell.analytics.readonly`,
      `${base}/sell.finances`,
      `${base}/commerce.message`,
      `${base}/sell.return`,
      `${base}/sell.inquiry`,
      `${base}/sell.cancellation`,
      `${base}/sell.payment.dispute`,
      `${base}/commerce.notification.subscription`,
      `${base}/commerce.feedback`,
      `${base}/sell.listing`,
      `${base}/sell.account.readonly`,
    ]);
  });
});

describe('createEbayOAuthClient', () => {
  let request: ReturnType<typeof fakeRequest>;

  beforeEach(() => {
    request = fakeRequest();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('authorizationUrl', () => {
    it.each([
      [true, 'https://auth.sandbox.ebay.com/oauth2/authorize'],
      [false, 'https://auth.ebay.com/oauth2/authorize'],
    ])('should point directly at the eBay authorize endpoint (sandbox=%s)', (sandbox, base) => {
      const url = new URL(
        createEbayOAuthClient({ ...config, sandbox }, request).authorizationUrl('st'),
      );

      expect(`${url.origin}${url.pathname}`).toBe(base);
    });

    it('should encode client id, redirect uri, the single scope list, state and force the login', () => {
      const state = 'a&b=c#d+e f';
      const url = new URL(
        createEbayOAuthClient({ ...config, ruName: 'Ru&Name' }, request).authorizationUrl(state),
      );

      expect(Object.fromEntries(url.searchParams)).toEqual({
        client_id: config.appId,
        response_type: 'code',
        redirect_uri: 'Ru&Name',
        scope: EBAY_SCOPES.join(' '),
        state,
        prompt: 'login',
      });
    });

    it('should request the sell.fulfillment scope to read and ship orders', () => {
      // Given
      const client = createEbayOAuthClient(config, request);

      // When
      const url = new URL(client.authorizationUrl('st'));

      // Then
      expect(FULFILLMENT_SCOPE).toBe('https://api.ebay.com/oauth/api_scope/sell.fulfillment');
      expect(url.searchParams.get('scope')?.split(' ')).toContain(
        'https://api.ebay.com/oauth/api_scope/sell.fulfillment',
      );
    });

    it('should work with the default ebay-api HTTP layer (no request given)', () => {
      expect(createEbayOAuthClient(config).authorizationUrl('st')).toContain('state=st');
    });
  });

  describe('exchangeCode', () => {
    it('should post an authorization_code grant to the token endpoint with the app credentials', async () => {
      request.postForm.mockResolvedValue({
        data: { access_token: 'acc', refresh_token: 'ref', expires_in: 7200 },
      });

      await createEbayOAuthClient(config, request).exchangeCode('a&b=c#d', NOW);

      expect(request.postForm).toHaveBeenCalledTimes(1);
      const [url, body, options] = request.postForm.mock.calls[0];
      expect(url).toBe('https://api.sandbox.ebay.com/identity/v1/oauth2/token');
      expect(body).toEqual({
        grant_type: 'authorization_code',
        code: 'a&b=c#d',
        redirect_uri: config.ruName,
      });
      expect(options.auth).toEqual({ username: config.appId, password: config.certId });
    });

    it('should use the production token endpoint outside the sandbox', async () => {
      request.postForm.mockResolvedValue({
        data: { access_token: 'acc', refresh_token: 'ref', expires_in: 7200 },
      });

      await createEbayOAuthClient({ ...config, sandbox: false }, request).exchangeCode('c', NOW);

      expect(request.postForm.mock.calls[0][0]).toBe(
        'https://api.ebay.com/identity/v1/oauth2/token',
      );
    });

    it('should return the tokens with absolute expiry dates', async () => {
      request.postForm.mockResolvedValue({
        data: {
          access_token: 'acc',
          refresh_token: 'ref',
          expires_in: 7200,
          refresh_token_expires_in: 1000,
        },
      });

      await expect(
        createEbayOAuthClient(config, request).exchangeCode('code', NOW),
      ).resolves.toMatchObject({
        tokens: {
          accessToken: 'acc',
          accessTokenExpiresAt: new Date(NOW + 7200 * 1000),
          refreshToken: 'ref',
          refreshTokenExpiresAt: new Date(NOW + 1000 * 1000),
        },
      });
    });

    it('should leave the refresh token expiry null when eBay does not give it', async () => {
      request.postForm.mockResolvedValue({
        data: { access_token: 'acc', refresh_token: 'ref', expires_in: 7200 },
      });

      const { tokens } = await createEbayOAuthClient(config, request).exchangeCode('code', NOW);

      expect(tokens.refreshTokenExpiresAt).toBeNull();
    });

    it('should default to the current time', async () => {
      jest.spyOn(Date, 'now').mockReturnValue(NOW);
      request.postForm.mockResolvedValue({
        data: { access_token: 'acc', refresh_token: 'ref', expires_in: 10 },
      });

      const { tokens } = await createEbayOAuthClient(config, request).exchangeCode('code');

      expect(tokens.accessTokenExpiresAt).toEqual(new Date(NOW + 10_000));
    });

    it('should split the granted scopes on any whitespace and drop empty parts', async () => {
      // Given
      request.postForm.mockResolvedValue({
        data: { access_token: 'acc', refresh_token: 'ref', expires_in: 7200, scope: 'a  b\tc\n ' },
      });

      // When
      const { scopes } = await createEbayOAuthClient(config, request).exchangeCode('code', NOW);

      // Then
      expect(scopes).toEqual(['a', 'b', 'c']);
    });

    it('should return the scopes eBay granted when the response carries them', async () => {
      // Given
      request.postForm.mockResolvedValue({
        data: { access_token: 'acc', refresh_token: 'ref', expires_in: 7200, scope: 'a b' },
      });

      // When
      const { scopes } = await createEbayOAuthClient(config, request).exchangeCode('code', NOW);

      // Then
      expect(scopes).toEqual(['a', 'b']);
    });

    it.each([
      ['absent', undefined],
      ['empty', ''],
    ])(
      'should fall back to the requested scopes when the response scope is %s',
      async (_label, scope) => {
        // Given
        request.postForm.mockResolvedValue({
          data: { access_token: 'acc', refresh_token: 'ref', expires_in: 7200, scope },
        });
        const client = createEbayOAuthClient(config, request);

        // When
        const { scopes } = await client.exchangeCode('code', NOW);

        // Then
        expect(scopes).toEqual(client.scopes);
        expect(scopes).toEqual(EBAY_SCOPES);
      },
    );

    it('should translate an eBay failure into an AppError', async () => {
      request.postForm.mockRejectedValue(httpError(400, { error: 'invalid_request' }));

      const error = await rejectionOf(createEbayOAuthClient(config, request).exchangeCode('bad'));

      expect(error).toBeInstanceOf(AppError);
      expect(error.code).toBe('EBAY_API_ERROR');
    });

    it.each([
      ['no refresh token', { access_token: 'SECRET_ACC', expires_in: 7200 }],
      ['no access token', { refresh_token: 'SECRET_REF', expires_in: 7200 }],
      ['no expiry', { access_token: 'SECRET_ACC', refresh_token: 'SECRET_REF' }],
      ['no body', undefined],
    ])('should reject a response with %s, without echoing it', async (_label, data) => {
      request.postForm.mockResolvedValue({ data });

      const error = await rejectionOf(createEbayOAuthClient(config, request).exchangeCode('code'));

      expect(error.code).toBe('EBAY_API_ERROR');
      expect(error.message).not.toContain('SECRET');
    });
  });

  describe('fetchUserId', () => {
    it.each([
      [true, 'https://apiz.sandbox.ebay.com/commerce/identity/v1/user/'],
      [false, 'https://apiz.ebay.com/commerce/identity/v1/user/'],
    ])('should call getUser with the access token (sandbox=%s)', async (sandbox, url) => {
      request.get.mockResolvedValue({ data: { userId: 'ebay-user-1', username: 'seller' } });

      await expect(
        createEbayOAuthClient({ ...config, sandbox }, request).fetchUserId('acc'),
      ).resolves.toBe('ebay-user-1');

      const [calledUrl, options] = request.get.mock.calls[0];
      expect(calledUrl).toBe(url);
      expect(options.headers.Authorization).toBe('Bearer acc');
    });

    it('should translate an eBay failure into an AppError', async () => {
      request.get.mockRejectedValue(httpError(500));

      const error = await rejectionOf(createEbayOAuthClient(config, request).fetchUserId('acc'));

      expect(error.code).toBe('EBAY_API_ERROR');
    });

    it.each([
      ['no user id', {}],
      ['an empty user id', { userId: '' }],
      ['no body', undefined],
    ])('should reject a response with %s', async (_label, data) => {
      request.get.mockResolvedValue({ data });

      const error = await rejectionOf(createEbayOAuthClient(config, request).fetchUserId('acc'));

      expect(error.code).toBe('EBAY_API_ERROR');
    });
  });
});
