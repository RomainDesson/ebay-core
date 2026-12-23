import { AxiosError, AxiosHeaders, type InternalAxiosRequestConfig } from 'axios';
import { AppError } from '../../errors';
import type { Account, AccountStore } from '../../store/accountStore';
import { type AccountTokens, type TokenStore, UnreadableTokenError } from '../../store/tokenStore';
import { EBAY_CONFIG } from '../../testing/fixtures';
import { type EbayApiClient, type EbayHttpRequest, fetchEbayUser } from '../ebayApi';
import { EBAY_SCOPES, FULFILLMENT_SCOPE } from '../scopes';
import { createEbayClientFactory, type EbayClientFactory } from '.';

const config = EBAY_CONFIG;

const NOW = 1_800_000_000_000;
const MINUTE = 60 * 1000;
const ACCOUNT_ID = '11111111-2222-4333-8444-555555555555';
const OTHER_ACCOUNT_ID = '66666666-7777-4888-8999-aaaaaaaaaaaa';
const REFRESH_EXPIRY = new Date(NOW + 365 * 24 * 60 * MINUTE);

const account = (overrides: Partial<Account> = {}): Account => ({
  id: ACCOUNT_ID,
  label: 'Shop',
  status: 'CONNECTED',
  ebayUserId: 'ebay-user-1',
  marketplaceId: 'EBAY_DE',
  scopes: ['scope/a', 'scope/b'],
  createdAt: new Date(NOW - 1000),
  ...overrides,
});

const tokens = (accessTokenExpiresAt: Date, overrides: Partial<AccountTokens> = {}) => ({
  accessToken: 'old-access',
  accessTokenExpiresAt,
  refreshToken: 'the-refresh',
  refreshTokenExpiresAt: REFRESH_EXPIRY,
  ...overrides,
});

const VALID = new Date(NOW + 60 * MINUTE);
/** Version of the token row an unreadable read reports. */
const STORED_AT = new Date(NOW - 10 * MINUTE);
// Access tokens are refreshed 5 minutes before eBay's deadline.
const ALMOST_EXPIRED = new Date(NOW + 4 * MINUTE);
const EXPIRED = new Date(NOW - MINUTE);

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

const tokenEndpointError = (status: number, data: unknown) => {
  const requestConfig = {
    headers: new AxiosHeaders({ Authorization: 'Basic creds' }),
    data: 'grant_type=refresh_token&refresh_token=the-refresh',
  } as InternalAxiosRequestConfig;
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

const INVALID_GRANT = () =>
  tokenEndpointError(400, {
    error: 'invalid_grant',
    error_description:
      'the provided authorization refresh token is invalid or was issued to another client',
  });

const refreshed = (data: Record<string, unknown> = {}) => ({
  data: { access_token: 'new-access', expires_in: 7200, token_type: 'User Access Token', ...data },
});

/** A promise resolved (or rejected) by the test, to hold a refresh in flight. */
const deferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const rejectionOf = async (promise: Promise<unknown>): Promise<AppError> => {
  try {
    await promise;
  } catch (error) {
    return error as AppError;
  }
  throw new Error('expected the promise to reject');
};

/** The client `withAccount` hands to the call (token read or refreshed first). */
const clientOf = (
  factory: EbayClientFactory,
  accountId: string,
  options?: Parameters<EbayClientFactory['withAccount']>[2],
) => factory.withAccount(accountId, async (client) => client, options);

const setup = ({
  stored = tokens(VALID) as AccountTokens | null,
  found = account() as Account | null,
} = {}) => {
  const tokenStore = {
    get: jest.fn().mockResolvedValue(stored),
    replace: jest.fn().mockResolvedValue(true),
  } satisfies TokenStore;
  const accountStore = {
    get: jest.fn().mockResolvedValue(found),
    markNeedsReauth: jest.fn().mockResolvedValue(true),
  } satisfies Pick<AccountStore, 'get' | 'markNeedsReauth'>;
  const request = fakeRequest();
  const factory = createEbayClientFactory({
    config,
    tokenStore,
    accountStore,
    request,
    now: () => NOW,
  });
  return { factory, tokenStore, accountStore, request };
};

describe('createEbayClientFactory().withAccount (required scopes, tokens and refresh)', () => {
  describe('required scopes', () => {
    const REQUIRED = ['scope/orders'];

    it('should reject a CONNECTED account lacking a scope with EBAY_AUTH_REQUIRED pointing to /reauth, touching nothing', async () => {
      // Given
      const { factory, tokenStore, accountStore, request } = setup();

      // When
      const error = await rejectionOf(clientOf(factory, ACCOUNT_ID, { requiredScopes: REQUIRED }));

      // Then
      expect(error.code).toBe('EBAY_AUTH_REQUIRED');
      expect(error.message).toContain('/reauth');
      expect(tokenStore.get).not.toHaveBeenCalled();
      expect(accountStore.markNeedsReauth).not.toHaveBeenCalled();
      expect(request.get).not.toHaveBeenCalled();
      expect(request.postForm).not.toHaveBeenCalled();
    });

    it('should not refresh an expired token when a scope is missing', async () => {
      // Given
      const { factory, request, tokenStore } = setup({ stored: tokens(EXPIRED) });

      // When
      const error = await rejectionOf(clientOf(factory, ACCOUNT_ID, { requiredScopes: REQUIRED }));

      // Then
      expect(error.code).toBe('EBAY_AUTH_REQUIRED');
      expect(request.postForm).not.toHaveBeenCalled();
      expect(tokenStore.replace).not.toHaveBeenCalled();
    });

    it('should reject withAccount on a CONNECTED account lacking a scope, without calling anything', async () => {
      // Given
      const { factory, tokenStore, accountStore, request } = setup();
      const call = jest.fn();

      // When
      const error = await rejectionOf(
        factory.withAccount(ACCOUNT_ID, call, { requiredScopes: REQUIRED }),
      );

      // Then
      expect(error.code).toBe('EBAY_AUTH_REQUIRED');
      expect(error.message).toContain('/reauth');
      expect(call).not.toHaveBeenCalled();
      expect(tokenStore.get).not.toHaveBeenCalled();
      expect(accountStore.markNeedsReauth).not.toHaveBeenCalled();
      expect(request.get).not.toHaveBeenCalled();
      expect(request.postForm).not.toHaveBeenCalled();
    });

    it('should return a client when the account has every required scope', async () => {
      // Given
      const { factory } = setup({ found: account({ scopes: ['scope/a', 'scope/orders'] }) });

      // When
      const client = await clientOf(factory, ACCOUNT_ID, { requiredScopes: REQUIRED });

      // Then
      expect(client.OAuth2.getUserAccessToken()).toBe('old-access');
    });

    it('should call eBay for an account holding the unified EBAY_SCOPES when orders are required', async () => {
      // Given
      const { factory } = setup({ found: account({ scopes: [...EBAY_SCOPES] }) });
      const call = jest.fn().mockResolvedValue('done');

      // When
      const result = await factory.withAccount(ACCOUNT_ID, call, {
        requiredScopes: [FULFILLMENT_SCOPE],
      });

      // Then
      expect(call).toHaveBeenCalledTimes(1);
      expect(result).toBe('done');
    });

    it('should not check any scope when none is required', async () => {
      // Given
      const { factory } = setup();

      // When
      const client = await clientOf(factory, ACCOUNT_ID, {});

      // Then
      expect(client.OAuth2.getUserAccessToken()).toBe('old-access');
    });
  });

  describe('account lookup', () => {
    it('should reject an unknown account with NOT_FOUND, without reading tokens', async () => {
      const { factory, tokenStore } = setup({ found: null });

      const error = await rejectionOf(clientOf(factory, ACCOUNT_ID));

      expect(error).toBeInstanceOf(AppError);
      expect(error.code).toBe('NOT_FOUND');
      expect(tokenStore.get).not.toHaveBeenCalled();
    });

    it('should accept an upper-case UUID', async () => {
      const { factory, accountStore } = setup();

      await clientOf(factory, ACCOUNT_ID.toUpperCase());

      expect(accountStore.get).toHaveBeenCalledWith(ACCOUNT_ID.toUpperCase());
    });

    it.each(['PENDING', 'NEEDS_REAUTH'] as const)(
      'should reject a %s account with EBAY_AUTH_REQUIRED, without reading tokens',
      async (status) => {
        const { factory, tokenStore, request } = setup({ found: account({ status }) });

        const error = await rejectionOf(clientOf(factory, ACCOUNT_ID));

        expect(error.code).toBe('EBAY_AUTH_REQUIRED');
        expect(tokenStore.get).not.toHaveBeenCalled();
        expect(request.postForm).not.toHaveBeenCalled();
      },
    );

    it('should propagate an account store failure', async () => {
      const { factory, accountStore } = setup();
      const failure = new Error('database down');
      accountStore.get.mockRejectedValue(failure);

      await expect(clientOf(factory, ACCOUNT_ID)).rejects.toBe(failure);
    });
  });

  describe('token loading', () => {
    it('should read the tokens of the account on every call (no client cache)', async () => {
      const { factory, tokenStore } = setup();

      await clientOf(factory, ACCOUNT_ID);
      await clientOf(factory, ACCOUNT_ID);

      expect(tokenStore.get).toHaveBeenCalledTimes(2);
      expect(tokenStore.get).toHaveBeenCalledWith(ACCOUNT_ID);
    });

    it('should return a client using the stored access token and the account marketplace', async () => {
      const { factory, request } = setup();

      const client = await clientOf(factory, ACCOUNT_ID);

      expect(client.OAuth2.getUserAccessToken()).toBe('old-access');
      expect(client.config.marketplaceId).toBe('EBAY_DE');
      expect(client.config.sandbox).toBe(true);
      expect(client.config.autoRefreshToken).toBe(false);
      expect(request.postForm).not.toHaveBeenCalled();
    });

    it('should reject an account without tokens with EBAY_AUTH_REQUIRED, status unchanged', async () => {
      const { factory, accountStore } = setup({ stored: null });

      const error = await rejectionOf(clientOf(factory, ACCOUNT_ID));

      expect(error.code).toBe('EBAY_AUTH_REQUIRED');
      expect(accountStore.markNeedsReauth).not.toHaveBeenCalled();
    });

    it('should mark an account with unreadable tokens NEEDS_REAUTH and answer EBAY_AUTH_REQUIRED', async () => {
      const { factory, tokenStore, accountStore } = setup();
      tokenStore.get.mockRejectedValue(new UnreadableTokenError(ACCOUNT_ID, STORED_AT));

      const error = await rejectionOf(clientOf(factory, ACCOUNT_ID));

      expect(error.code).toBe('EBAY_AUTH_REQUIRED');
      expect(accountStore.markNeedsReauth).toHaveBeenCalledWith(ACCOUNT_ID, STORED_AT);
    });

    it('should propagate any other token store failure without changing the status', async () => {
      const { factory, tokenStore, accountStore } = setup();
      const failure = new Error('database down');
      tokenStore.get.mockRejectedValue(failure);

      await expect(clientOf(factory, ACCOUNT_ID)).rejects.toBe(failure);
      expect(accountStore.markNeedsReauth).not.toHaveBeenCalled();
    });
  });

  describe('refresh', () => {
    it.each([
      ['expired', EXPIRED],
      ['expiring within 5 minutes', ALMOST_EXPIRED],
    ])('should refresh an %s access token with the account scopes', async (_label, expiresAt) => {
      const { factory, request } = setup({ stored: tokens(expiresAt) });
      request.postForm.mockResolvedValue(refreshed());

      await clientOf(factory, ACCOUNT_ID);

      expect(request.postForm).toHaveBeenCalledTimes(1);
      const [url, body, options] = request.postForm.mock.calls[0];
      expect(url).toBe('https://api.sandbox.ebay.com/identity/v1/oauth2/token');
      expect(body).toEqual({
        grant_type: 'refresh_token',
        refresh_token: 'the-refresh',
        scope: 'scope/a scope/b',
      });
      expect(options.auth).toEqual({ username: config.appId, password: config.certId });
    });

    it('should save the new access token and keep the refresh token and its expiry', async () => {
      const { factory, request, tokenStore } = setup({ stored: tokens(EXPIRED) });
      request.postForm.mockResolvedValue(refreshed({ expires_in: 7200 }));

      const client = await clientOf(factory, ACCOUNT_ID);

      expect(tokenStore.replace).toHaveBeenCalledTimes(1);
      expect(tokenStore.replace).toHaveBeenCalledWith(ACCOUNT_ID, 'old-access', {
        accessToken: 'new-access',
        accessTokenExpiresAt: new Date(NOW + 7200 * 1000),
        refreshToken: 'the-refresh',
        refreshTokenExpiresAt: REFRESH_EXPIRY,
      });
      expect(client.OAuth2.getUserAccessToken()).toBe('new-access');
    });

    it('should save a refresh token rotated by eBay with its new expiry', async () => {
      const { factory, request, tokenStore } = setup({ stored: tokens(EXPIRED) });
      request.postForm.mockResolvedValue(
        refreshed({ refresh_token: 'rotated', refresh_token_expires_in: 1000 }),
      );

      await clientOf(factory, ACCOUNT_ID);

      expect(tokenStore.replace).toHaveBeenCalledWith(
        ACCOUNT_ID,
        'old-access',
        expect.objectContaining({
          refreshToken: 'rotated',
          refreshTokenExpiresAt: new Date(NOW + 1000 * 1000),
        }),
      );
    });

    it('should leave the expiry of a rotated refresh token null when eBay does not give it', async () => {
      const { factory, request, tokenStore } = setup({ stored: tokens(EXPIRED) });
      request.postForm.mockResolvedValue(refreshed({ refresh_token: 'rotated' }));

      await clientOf(factory, ACCOUNT_ID);

      expect(tokenStore.replace).toHaveBeenCalledWith(
        ACCOUNT_ID,
        'old-access',
        expect.objectContaining({ refreshToken: 'rotated', refreshTokenExpiresAt: null }),
      );
    });

    it('should use the current time by default', async () => {
      jest.spyOn(Date, 'now').mockReturnValue(NOW);
      const tokenStore = {
        get: jest.fn().mockResolvedValue(tokens(EXPIRED)),
        replace: jest.fn().mockResolvedValue(true),
      };
      const request = fakeRequest();
      request.postForm.mockResolvedValue(refreshed({ expires_in: 10 }));
      const factory = createEbayClientFactory({
        config,
        tokenStore,
        accountStore: {
          get: jest.fn().mockResolvedValue(account()),
          markNeedsReauth: jest.fn(),
        },
        request,
      });

      await clientOf(factory, ACCOUNT_ID);

      expect(tokenStore.replace.mock.calls[0][2].accessTokenExpiresAt).toEqual(
        new Date(NOW + 10_000),
      );
      jest.restoreAllMocks();
    });

    it.each([
      ['no access token', { access_token: undefined }],
      ['no expiry', { expires_in: undefined }],
    ])('should reject a refresh response with %s and save nothing', async (_label, data) => {
      const { factory, request, tokenStore } = setup({ stored: tokens(EXPIRED) });
      request.postForm.mockResolvedValue(refreshed(data));

      const error = await rejectionOf(clientOf(factory, ACCOUNT_ID));

      expect(error.code).toBe('EBAY_API_ERROR');
      expect(error.message).not.toContain('the-refresh');
      expect(tokenStore.replace).not.toHaveBeenCalled();
    });

    it('should propagate a failure to save the new tokens (never swallowed)', async () => {
      const { factory, request, tokenStore } = setup({ stored: tokens(EXPIRED) });
      request.postForm.mockResolvedValue(refreshed());
      const failure = new Error('write failed');
      tokenStore.replace.mockRejectedValue(failure);

      await expect(clientOf(factory, ACCOUNT_ID)).rejects.toBe(failure);
    });

    it('should mark the account NEEDS_REAUTH on invalid_grant and answer EBAY_AUTH_REQUIRED', async () => {
      const { factory, request, tokenStore, accountStore } = setup({ stored: tokens(EXPIRED) });
      request.postForm.mockRejectedValue(INVALID_GRANT());

      const error = await rejectionOf(clientOf(factory, ACCOUNT_ID));

      expect(error).toBeInstanceOf(AppError);
      expect(error.code).toBe('EBAY_AUTH_REQUIRED');
      expect(error.message).not.toContain('the-refresh');
      expect(accountStore.markNeedsReauth).toHaveBeenCalledWith(ACCOUNT_ID, 'old-access');
      expect(tokenStore.replace).not.toHaveBeenCalled();
    });

    it.each([
      ['eBay unavailable', tokenEndpointError(503, {}), 'EBAY_API_ERROR'],
      [
        'another OAuth error',
        tokenEndpointError(401, { error: 'invalid_client' }),
        'EBAY_AUTH_EXPIRED',
      ],
      ['a network error', new Error('socket hang up'), 'INTERNAL_ERROR'],
    ])(
      'should translate a refresh failing with %s, status unchanged',
      async (_label, failure, code) => {
        const { factory, request, accountStore } = setup({ stored: tokens(EXPIRED) });
        request.postForm.mockRejectedValue(failure);

        const error = await rejectionOf(clientOf(factory, ACCOUNT_ID));

        expect(error.code).toBe(code);
        expect(accountStore.markNeedsReauth).not.toHaveBeenCalled();
      },
    );
  });

  describe('refresh lock (one refresh per account at a time)', () => {
    it('should refresh only once for two concurrent calls with an expired token', async () => {
      const { factory, request, tokenStore } = setup({ stored: tokens(EXPIRED) });
      const response = deferred<unknown>();
      request.postForm.mockReturnValue(response.promise);

      const first = clientOf(factory, ACCOUNT_ID);
      const second = clientOf(factory, ACCOUNT_ID);
      // Let both calls reach the refresh before eBay answers.
      await new Promise((resolve) => setImmediate(resolve));
      response.resolve(refreshed());
      const clients = await Promise.all([first, second]);

      expect(request.postForm).toHaveBeenCalledTimes(1);
      expect(tokenStore.replace).toHaveBeenCalledTimes(1);
      expect(clients.map((client) => client.OAuth2.getUserAccessToken())).toEqual([
        'new-access',
        'new-access',
      ]);
    });

    it('should reject every concurrent caller on invalid_grant with a single refresh attempt', async () => {
      const { factory, request, accountStore } = setup({ stored: tokens(EXPIRED) });
      const response = deferred<unknown>();
      request.postForm.mockReturnValue(response.promise);

      const calls = [clientOf(factory, ACCOUNT_ID), clientOf(factory, ACCOUNT_ID)].map(rejectionOf);
      await new Promise((resolve) => setImmediate(resolve));
      response.reject(INVALID_GRANT());
      const errors = await Promise.all(calls);

      expect(errors.map((error) => error.code)).toEqual([
        'EBAY_AUTH_REQUIRED',
        'EBAY_AUTH_REQUIRED',
      ]);
      expect(request.postForm).toHaveBeenCalledTimes(1);
      expect(accountStore.markNeedsReauth).toHaveBeenCalledTimes(1);
    });

    it('should release the lock once the refresh is over (success or failure)', async () => {
      const { factory, request } = setup({ stored: tokens(EXPIRED) });
      request.postForm
        .mockRejectedValueOnce(tokenEndpointError(503, {}))
        .mockResolvedValueOnce(refreshed())
        .mockResolvedValueOnce(refreshed());

      await expect(clientOf(factory, ACCOUNT_ID)).rejects.toBeInstanceOf(AppError);
      await clientOf(factory, ACCOUNT_ID);
      await clientOf(factory, ACCOUNT_ID);

      expect(request.postForm).toHaveBeenCalledTimes(3);
    });

    it('should not refresh when the tokens re-read under the lock are already fresh', async () => {
      const { factory, request, tokenStore } = setup();
      // Read before the lock: expired; re-read under the lock: another call refreshed it.
      tokenStore.get
        .mockResolvedValueOnce(tokens(EXPIRED))
        .mockResolvedValueOnce(tokens(VALID, { accessToken: 'fresh-access' }));

      const client = await clientOf(factory, ACCOUNT_ID);

      expect(request.postForm).not.toHaveBeenCalled();
      expect(tokenStore.replace).not.toHaveBeenCalled();
      expect(client.OAuth2.getUserAccessToken()).toBe('fresh-access');
    });

    it('should lock per account: two accounts refresh in parallel', async () => {
      const { factory, request, accountStore } = setup({ stored: tokens(EXPIRED) });
      accountStore.get.mockImplementation(async (id: string) => account({ id }));
      request.postForm.mockResolvedValue(refreshed());

      await Promise.all([clientOf(factory, ACCOUNT_ID), clientOf(factory, OTHER_ACCOUNT_ID)]);

      expect(request.postForm).toHaveBeenCalledTimes(2);
    });
  });
});

describe('createEbayClientFactory().withAccount', () => {
  const USER = { userId: 'ebay-user-1', username: 'seller' };
  const getUser = (client: EbayApiClient) => client.commerce.identity.getUser();

  const unauthorized = () => tokenEndpointError(401, { errors: [{ errorId: 1001 }] });

  const bearerOf = (request: ReturnType<typeof fakeRequest>, call: number) =>
    request.get.mock.calls[call][1].headers.Authorization;

  /** eBay answers 401 to the old access token and succeeds with any other one. */
  const rejectOldToken = (request: ReturnType<typeof fakeRequest>) =>
    request.get.mockImplementation(async (_url: string, options) =>
      options.headers.Authorization === 'Bearer old-access'
        ? Promise.reject(unauthorized())
        : { data: USER },
    );

  describe('without a 401', () => {
    it('should return the result of the call made with a client using the stored access token', async () => {
      // Given
      const { factory, request, tokenStore } = setup();
      request.get.mockResolvedValue({ data: USER });

      // When
      const result = await factory.withAccount(ACCOUNT_ID, getUser);

      // Then
      expect(result).toEqual(USER);
      expect(bearerOf(request, 0)).toBe('Bearer old-access');
      expect(request.postForm).not.toHaveBeenCalled();
      expect(tokenStore.replace).not.toHaveBeenCalled();
    });
  });

  describe('a 401 on a still valid access token', () => {
    it.each([
      ['a raw eBay error', getUser],
      ['an error already translated by the call', fetchEbayUser],
    ])('should refresh once and replay the call once (%s)', async (_label, call) => {
      // Given
      const { factory, request, tokenStore } = setup();
      rejectOldToken(request);
      request.postForm.mockResolvedValue(refreshed());

      // When
      const result = await factory.withAccount(ACCOUNT_ID, call);

      // Then
      expect(result).toMatchObject({ userId: 'ebay-user-1' });
      expect(request.postForm).toHaveBeenCalledTimes(1);
      expect(tokenStore.replace).toHaveBeenCalledTimes(1);
      expect(tokenStore.replace).toHaveBeenCalledWith(
        ACCOUNT_ID,
        'old-access',
        expect.objectContaining({ accessToken: 'new-access' }),
      );
      expect(request.get).toHaveBeenCalledTimes(2);
      expect(bearerOf(request, 0)).toBe('Bearer old-access');
      expect(bearerOf(request, 1)).toBe('Bearer new-access');
    });

    it.each([
      ['a raw eBay error', getUser],
      ['an error already translated by the call', fetchEbayUser],
    ])(
      'should answer EBAY_AUTH_EXPIRED after a second 401, without looping (%s)',
      async (_label, call) => {
        // Given
        const { factory, request } = setup();
        request.get.mockRejectedValue(unauthorized());
        request.postForm.mockResolvedValue(refreshed());

        // When
        const error = await rejectionOf(factory.withAccount(ACCOUNT_ID, call));

        // Then
        expect(error).toBeInstanceOf(AppError);
        expect(error.code).toBe('EBAY_AUTH_EXPIRED');
        expect(request.get).toHaveBeenCalledTimes(2);
        expect(request.postForm).toHaveBeenCalledTimes(1);
      },
    );

    it('should mark the account NEEDS_REAUTH and not replay when the refresh gives invalid_grant', async () => {
      // Given
      const { factory, request, accountStore, tokenStore } = setup();
      request.get.mockRejectedValue(unauthorized());
      request.postForm.mockRejectedValue(INVALID_GRANT());

      // When
      const error = await rejectionOf(factory.withAccount(ACCOUNT_ID, getUser));

      // Then
      expect(error.code).toBe('EBAY_AUTH_REQUIRED');
      expect(accountStore.markNeedsReauth).toHaveBeenCalledWith(ACCOUNT_ID, 'old-access');
      expect(tokenStore.replace).not.toHaveBeenCalled();
      expect(request.get).toHaveBeenCalledTimes(1);
    });

    it('should propagate a refresh failing for another reason without replaying', async () => {
      // Given
      const { factory, request, accountStore } = setup();
      request.get.mockRejectedValue(unauthorized());
      request.postForm.mockRejectedValue(tokenEndpointError(500, {}));

      // When
      const error = await rejectionOf(factory.withAccount(ACCOUNT_ID, getUser));

      // Then
      expect(error.code).toBe('EBAY_API_ERROR');
      expect(accountStore.markNeedsReauth).not.toHaveBeenCalled();
      expect(request.get).toHaveBeenCalledTimes(1);
    });
  });

  describe('a 401 on a write', () => {
    it.each([
      ['a raw eBay error', getUser],
      ['an error already translated by the call', fetchEbayUser],
    ])(
      'should refresh once, then answer EBAY_AUTH_EXPIRED without replaying the call (%s)',
      async (_label, call) => {
        // Given
        const { factory, request, tokenStore } = setup();
        request.get.mockRejectedValue(unauthorized());
        request.postForm.mockResolvedValue(refreshed());

        // When
        const error = await rejectionOf(factory.withAccount(ACCOUNT_ID, call, { write: true }));

        // Then
        expect(error).toBeInstanceOf(AppError);
        expect(error.code).toBe('EBAY_AUTH_EXPIRED');
        expect(request.get).toHaveBeenCalledTimes(1);
        expect(request.postForm).toHaveBeenCalledTimes(1);
        expect(tokenStore.replace).toHaveBeenCalledWith(
          ACCOUNT_ID,
          'old-access',
          expect.objectContaining({ accessToken: 'new-access' }),
        );
      },
    );

    it('should let the next call use the refreshed token', async () => {
      // Given
      const { factory, request, tokenStore } = setup();
      rejectOldToken(request);
      request.postForm.mockResolvedValue(refreshed());
      await rejectionOf(factory.withAccount(ACCOUNT_ID, getUser, { write: true }));
      tokenStore.get.mockResolvedValue(tokens(VALID, { accessToken: 'new-access' }));

      // When
      const result = await factory.withAccount(ACCOUNT_ID, getUser, { write: true });

      // Then
      expect(result).toEqual(USER);
      expect(bearerOf(request, 1)).toBe('Bearer new-access');
    });

    it('should share the refresh lock with concurrent calls', async () => {
      // Given
      const { factory, request } = setup();
      rejectOldToken(request);
      const response = deferred<unknown>();
      request.postForm.mockReturnValue(response.promise);

      // When
      const calls = [
        rejectionOf(factory.withAccount(ACCOUNT_ID, getUser, { write: true })),
        factory.withAccount(ACCOUNT_ID, getUser),
      ];
      await new Promise((resolve) => setImmediate(resolve));
      response.resolve(refreshed());
      const [error, result] = await Promise.all(calls);

      // Then
      expect(error).toMatchObject({ code: 'EBAY_AUTH_EXPIRED' });
      expect(result).toEqual(USER);
      expect(request.postForm).toHaveBeenCalledTimes(1);
    });
  });

  describe('forced refresh and the refresh lock', () => {
    it('should refresh only once for two concurrent calls taking a 401', async () => {
      // Given
      const { factory, request, tokenStore } = setup();
      rejectOldToken(request);
      const response = deferred<unknown>();
      request.postForm.mockReturnValue(response.promise);

      // When
      const calls = [
        factory.withAccount(ACCOUNT_ID, getUser),
        factory.withAccount(ACCOUNT_ID, getUser),
      ];
      await new Promise((resolve) => setImmediate(resolve));
      response.resolve(refreshed());
      const results = await Promise.all(calls);

      // Then
      expect(results).toEqual([USER, USER]);
      expect(request.postForm).toHaveBeenCalledTimes(1);
      expect(tokenStore.replace).toHaveBeenCalledTimes(1);
    });

    it('should not refresh again when the stored token is no longer the one that took the 401', async () => {
      // Given
      const { factory, request, tokenStore } = setup();
      rejectOldToken(request);
      // First read: the token that will take the 401; then someone else refreshed.
      tokenStore.get
        .mockResolvedValueOnce(tokens(VALID))
        .mockResolvedValue(tokens(VALID, { accessToken: 'other-access' }));

      // When
      const result = await factory.withAccount(ACCOUNT_ID, getUser);

      // Then
      expect(result).toEqual(USER);
      expect(request.postForm).not.toHaveBeenCalled();
      expect(tokenStore.replace).not.toHaveBeenCalled();
      expect(bearerOf(request, 1)).toBe('Bearer other-access');
    });
  });

  describe('errors other than 401', () => {
    it.each([
      [429, 'EBAY_RATE_LIMIT'],
      [500, 'EBAY_API_ERROR'],
    ])('should translate an eBay %i into %s without refresh nor replay', async (status, code) => {
      // Given
      const { factory, request } = setup();
      request.get.mockRejectedValue(tokenEndpointError(status, {}));

      // When
      const error = await rejectionOf(factory.withAccount(ACCOUNT_ID, getUser));

      // Then
      expect(error).toBeInstanceOf(AppError);
      expect(error.code).toBe(code);
      expect(request.get).toHaveBeenCalledTimes(1);
      expect(request.postForm).not.toHaveBeenCalled();
    });

    it('should not retry an AppError other than EBAY_AUTH_EXPIRED thrown by the call', async () => {
      // Given
      const { factory, request } = setup();
      const failure = new AppError('EBAY_RATE_LIMIT', 'slow down');
      const call = jest.fn().mockRejectedValue(failure);

      // When
      const error = await rejectionOf(factory.withAccount(ACCOUNT_ID, call));

      // Then
      expect(error).toBe(failure);
      expect(call).toHaveBeenCalledTimes(1);
      expect(request.postForm).not.toHaveBeenCalled();
    });

    it('should answer INTERNAL_ERROR for a non-eBay failure, without retry', async () => {
      // Given
      const { factory, request } = setup();
      const call = jest.fn().mockRejectedValue(new Error('boom'));

      // When
      const error = await rejectionOf(factory.withAccount(ACCOUNT_ID, call));

      // Then
      expect(error.code).toBe('INTERNAL_ERROR');
      expect(call).toHaveBeenCalledTimes(1);
      expect(request.postForm).not.toHaveBeenCalled();
    });
  });
});

describe('createEbayClientFactory() with writes racing a refresh', () => {
  const flush = () => new Promise((resolve) => setImmediate(resolve));

  /** In-memory stores honouring the conditional-write contract of TokenStore and AccountStore. */
  const memoryStores = ({
    stored = tokens(EXPIRED) as AccountTokens | null,
    found = account() as Account | null,
  } = {}) => {
    const state = { account: found, tokens: stored, unreadable: false, updatedAt: STORED_AT };
    const tokenStore = {
      get: jest.fn(async (): Promise<AccountTokens | null> => {
        if (state.unreadable) throw new UnreadableTokenError(ACCOUNT_ID, state.updatedAt);
        return state.tokens;
      }),
      replace: jest.fn(async (_id: string, expected: string, next: AccountTokens) => {
        if (!state.tokens || state.tokens.accessToken !== expected) return false;
        state.tokens = next;
        return true;
      }),
    } satisfies TokenStore;
    const accountStore = {
      get: jest.fn(async () => state.account),
      markNeedsReauth: jest.fn(async (_id: string, observed?: string | Date) => {
        if (state.account?.status !== 'CONNECTED') return false;
        if (typeof observed === 'string' && state.tokens?.accessToken !== observed) return false;
        if (observed instanceof Date && observed.getTime() !== state.updatedAt.getTime()) {
          return false;
        }
        state.account = { ...state.account, status: 'NEEDS_REAUTH' };
        return true;
      }),
    } satisfies Pick<AccountStore, 'get' | 'markNeedsReauth'>;
    const clock = { now: NOW };
    const request = fakeRequest();
    const factory = createEbayClientFactory({
      config,
      tokenStore,
      accountStore,
      request,
      now: () => clock.now,
    });
    return { factory, state, tokenStore, accountStore, request, clock };
  };

  const reconnect = (state: { tokens: AccountTokens | null }) => {
    state.tokens = tokens(VALID, {
      accessToken: 'reconnected-access',
      refreshToken: 'reconnected-refresh',
    });
  };

  const remove = (state: { account: Account | null; tokens: AccountTokens | null }) => {
    state.account = null;
    state.tokens = null;
  };

  describe('reconnection during a refresh', () => {
    it('should keep the reconnected tokens and proceed with them when the refresh succeeds', async () => {
      // Given
      const { factory, state, request } = memoryStores();
      const response = deferred<unknown>();
      request.postForm.mockReturnValue(response.promise);
      const call = clientOf(factory, ACCOUNT_ID);
      await flush();

      // When
      reconnect(state);
      response.resolve(refreshed());
      const client = await call;

      // Then
      expect(state.tokens?.accessToken).toBe('reconnected-access');
      expect(state.tokens?.refreshToken).toBe('reconnected-refresh');
      expect(client.OAuth2.getUserAccessToken()).toBe('reconnected-access');
    });

    it('should keep the account CONNECTED with its new tokens when the refresh answers invalid_grant', async () => {
      // Given
      const { factory, state, request } = memoryStores();
      const response = deferred<unknown>();
      request.postForm.mockReturnValue(response.promise);
      const call = clientOf(factory, ACCOUNT_ID);
      await flush();

      // When
      reconnect(state);
      response.reject(INVALID_GRANT());
      const client = await call;

      // Then
      expect(state.account?.status).toBe('CONNECTED');
      expect(state.tokens?.accessToken).toBe('reconnected-access');
      expect(client.OAuth2.getUserAccessToken()).toBe('reconnected-access');
    });
  });

  describe('deletion during a refresh', () => {
    it('should answer NOT_FOUND and recreate nothing when the refresh succeeds', async () => {
      // Given
      const { factory, state, request } = memoryStores();
      const response = deferred<unknown>();
      request.postForm.mockReturnValue(response.promise);
      const call = rejectionOf(clientOf(factory, ACCOUNT_ID));
      await flush();

      // When
      remove(state);
      response.resolve(refreshed());
      const error = await call;

      // Then
      expect(error).toBeInstanceOf(AppError);
      expect(error.code).toBe('NOT_FOUND');
      expect(state.account).toBeNull();
      expect(state.tokens).toBeNull();
    });

    it('should answer NOT_FOUND when the refresh answers invalid_grant', async () => {
      // Given
      const { factory, state, request } = memoryStores();
      const response = deferred<unknown>();
      request.postForm.mockReturnValue(response.promise);
      const call = rejectionOf(clientOf(factory, ACCOUNT_ID));
      await flush();

      // When
      remove(state);
      response.reject(INVALID_GRANT());
      const error = await call;

      // Then
      expect(error.code).toBe('NOT_FOUND');
      expect(state.account).toBeNull();
    });

    it('should answer NOT_FOUND when the account is deleted during a forced refresh', async () => {
      // Given
      const { factory, state, request } = memoryStores({ stored: tokens(VALID) });
      request.get.mockRejectedValue(tokenEndpointError(401, { errors: [{ errorId: 1001 }] }));
      const response = deferred<unknown>();
      request.postForm.mockReturnValue(response.promise);
      const call = rejectionOf(
        factory.withAccount(ACCOUNT_ID, (client) => client.commerce.identity.getUser()),
      );
      await flush();

      // When
      remove(state);
      response.resolve(refreshed());
      const error = await call;

      // Then
      expect(error.code).toBe('NOT_FOUND');
      expect(state.tokens).toBeNull();
      expect(request.get).toHaveBeenCalledTimes(1);
    });
  });

  describe('reauthorization requested during a refresh', () => {
    it('should answer EBAY_AUTH_REQUIRED and leave the status NEEDS_REAUTH on invalid_grant', async () => {
      // Given
      const { factory, state, request } = memoryStores();
      const response = deferred<unknown>();
      request.postForm.mockReturnValue(response.promise);
      const call = rejectionOf(clientOf(factory, ACCOUNT_ID));
      await flush();

      // When
      state.account = account({ status: 'NEEDS_REAUTH' });
      response.reject(INVALID_GRANT());
      const error = await call;

      // Then
      expect(error.code).toBe('EBAY_AUTH_REQUIRED');
      expect(state.account?.status).toBe('NEEDS_REAUTH');
    });
  });

  describe('successive refreshes', () => {
    it('should let the second refresh replace the tokens stored by the first one', async () => {
      // Given
      const { factory, state, request, tokenStore, clock } = memoryStores();
      request.postForm.mockResolvedValueOnce(refreshed({ access_token: 'first-access' }));
      await clientOf(factory, ACCOUNT_ID);
      clock.now = NOW + 3 * 60 * MINUTE;
      request.postForm.mockResolvedValueOnce(refreshed({ access_token: 'second-access' }));

      // When
      const client = await clientOf(factory, ACCOUNT_ID);

      // Then
      expect(tokenStore.replace).toHaveBeenNthCalledWith(
        2,
        ACCOUNT_ID,
        'first-access',
        expect.objectContaining({ accessToken: 'second-access' }),
      );
      expect(state.tokens?.accessToken).toBe('second-access');
      expect(client.OAuth2.getUserAccessToken()).toBe('second-access');
    });
  });

  describe('tokens missing or unreadable', () => {
    it('should answer NOT_FOUND when there are no tokens because the account was deleted', async () => {
      // Given
      const { factory, accountStore } = memoryStores({ stored: null });
      // Found when the call starts, gone when the missing tokens are explained.
      accountStore.get
        .mockImplementationOnce(async () => account())
        .mockImplementation(async () => null);

      // When
      const error = await rejectionOf(clientOf(factory, ACCOUNT_ID));

      // Then
      expect(error.code).toBe('NOT_FOUND');
    });

    it('should answer EBAY_AUTH_REQUIRED and write nothing when the account is no longer CONNECTED', async () => {
      // Given
      const { factory, state, accountStore, tokenStore } = memoryStores();
      state.unreadable = true;
      accountStore.get.mockImplementationOnce(async () => account());
      state.account = account({ status: 'NEEDS_REAUTH' });

      // When
      const error = await rejectionOf(clientOf(factory, ACCOUNT_ID));

      // Then
      expect(error.code).toBe('EBAY_AUTH_REQUIRED');
      expect(accountStore.markNeedsReauth).toHaveBeenCalledWith(ACCOUNT_ID, STORED_AT);
      expect(state.account?.status).toBe('NEEDS_REAUTH');
      expect(tokenStore.replace).not.toHaveBeenCalled();
    });
  });

  describe('reconnection after an unreadable read', () => {
    it('should keep the account CONNECTED and proceed with the new tokens', async () => {
      // Given
      const { factory, state, tokenStore } = memoryStores();
      tokenStore.get.mockImplementationOnce(async () => {
        // The reconnection lands between this read and the status write.
        reconnect(state);
        state.updatedAt = new Date(NOW);
        throw new UnreadableTokenError(ACCOUNT_ID, STORED_AT);
      });

      // When
      const outcome = await clientOf(factory, ACCOUNT_ID).then(
        (client) => client.OAuth2.getUserAccessToken(),
        (error: AppError) => error.code,
      );

      // Then
      expect(outcome).toBe('reconnected-access');
      expect(state.account?.status).toBe('CONNECTED');
    });
  });

  describe('re-read after a refused write', () => {
    /** The write is refused; the 3rd token read (after the refresh's own two) gives `outcome`. */
    const refusedWriteThenRead = async (outcome: () => Promise<AccountTokens | null>) => {
      const stores = memoryStores();
      stores.tokenStore.replace.mockResolvedValue(false);
      stores.request.postForm.mockResolvedValue(refreshed());
      stores.tokenStore.get
        .mockResolvedValueOnce(tokens(EXPIRED))
        .mockResolvedValueOnce(tokens(EXPIRED))
        .mockImplementationOnce(outcome);
      return stores;
    };

    it('should answer EBAY_AUTH_REQUIRED without a second write when the tokens are unreadable', async () => {
      // Given
      const { factory, accountStore } = await refusedWriteThenRead(async () => {
        throw new UnreadableTokenError(ACCOUNT_ID, STORED_AT);
      });

      // When
      const error = await rejectionOf(clientOf(factory, ACCOUNT_ID));

      // Then
      expect(error.code).toBe('EBAY_AUTH_REQUIRED');
      expect(accountStore.markNeedsReauth).not.toHaveBeenCalled();
    });

    it('should propagate any other failure of the re-read as is', async () => {
      // Given
      const failure = new Error('database down');
      const { factory, accountStore } = await refusedWriteThenRead(async () => {
        throw failure;
      });

      // When
      const error = clientOf(factory, ACCOUNT_ID);

      // Then
      await expect(error).rejects.toBe(failure);
      expect(accountStore.markNeedsReauth).not.toHaveBeenCalled();
    });

    it('should answer EBAY_AUTH_REQUIRED when the re-read finds no tokens', async () => {
      // Given
      const { factory, accountStore } = await refusedWriteThenRead(async () => null);

      // When
      const error = await rejectionOf(clientOf(factory, ACCOUNT_ID));

      // Then
      expect(error.code).toBe('EBAY_AUTH_REQUIRED');
      expect(accountStore.markNeedsReauth).not.toHaveBeenCalled();
    });
  });
});
