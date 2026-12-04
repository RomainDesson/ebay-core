import { AxiosError, AxiosHeaders, type InternalAxiosRequestConfig } from 'axios';
import type { EbayConfig } from '../../config/env';
import { AppError } from '../../errors';
import type { Account, AccountStore } from '../../store/accountStore';
import { type AccountTokens, type TokenStore, UnreadableTokenError } from '../../store/tokenStore';
import { type EbayApiClient, type EbayHttpRequest, fetchEbayUser } from '../ebayApi';
import { createEbayClientFactory } from '.';

const config: EbayConfig = {
  appId: 'TestApp-1234567890',
  certId: 'cert',
  devId: 'dev',
  sandbox: true,
  marketplaceId: 'EBAY_FR',
  ruName: 'Test-RuName',
};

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

const setup = ({
  stored = tokens(VALID) as AccountTokens | null,
  found = account() as Account | null,
} = {}) => {
  const tokenStore = {
    get: jest.fn().mockResolvedValue(stored),
    save: jest.fn().mockResolvedValue(undefined),
  } satisfies TokenStore;
  const accountStore = {
    get: jest.fn().mockResolvedValue(found),
    setStatus: jest.fn().mockResolvedValue(undefined),
  } satisfies Pick<AccountStore, 'get' | 'setStatus'>;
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

describe('createEbayClientFactory().forAccount', () => {
  describe('required scopes', () => {
    const REQUIRED = ['scope/orders'];

    it('should reject a CONNECTED account lacking a scope with EBAY_AUTH_REQUIRED pointing to /reauth, touching nothing', async () => {
      // Given
      const { factory, tokenStore, accountStore, request } = setup();

      // When
      const error = await rejectionOf(factory.forAccount(ACCOUNT_ID, { requiredScopes: REQUIRED }));

      // Then
      expect(error.code).toBe('EBAY_AUTH_REQUIRED');
      expect(error.message).toContain('/reauth');
      expect(tokenStore.get).not.toHaveBeenCalled();
      expect(accountStore.setStatus).not.toHaveBeenCalled();
      expect(request.get).not.toHaveBeenCalled();
      expect(request.postForm).not.toHaveBeenCalled();
    });

    it('should not refresh an expired token when a scope is missing', async () => {
      // Given
      const { factory, request, tokenStore } = setup({ stored: tokens(EXPIRED) });

      // When
      const error = await rejectionOf(factory.forAccount(ACCOUNT_ID, { requiredScopes: REQUIRED }));

      // Then
      expect(error.code).toBe('EBAY_AUTH_REQUIRED');
      expect(request.postForm).not.toHaveBeenCalled();
      expect(tokenStore.save).not.toHaveBeenCalled();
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
      expect(accountStore.setStatus).not.toHaveBeenCalled();
      expect(request.get).not.toHaveBeenCalled();
      expect(request.postForm).not.toHaveBeenCalled();
    });

    it('should return a client when the account has every required scope', async () => {
      // Given
      const { factory } = setup({ found: account({ scopes: ['scope/a', 'scope/orders'] }) });

      // When
      const client = await factory.forAccount(ACCOUNT_ID, { requiredScopes: REQUIRED });

      // Then
      expect(client.OAuth2.getUserAccessToken()).toBe('old-access');
    });

    it('should not check any scope when none is required', async () => {
      // Given
      const { factory } = setup();

      // When
      const client = await factory.forAccount(ACCOUNT_ID, {});

      // Then
      expect(client.OAuth2.getUserAccessToken()).toBe('old-access');
    });
  });

  describe('account lookup', () => {
    it('should reject an unknown account with NOT_FOUND, without reading tokens', async () => {
      const { factory, tokenStore } = setup({ found: null });

      const error = await rejectionOf(factory.forAccount(ACCOUNT_ID));

      expect(error).toBeInstanceOf(AppError);
      expect(error.code).toBe('NOT_FOUND');
      expect(tokenStore.get).not.toHaveBeenCalled();
    });

    it.each([
      ['not a UUID', 'not-a-uuid'],
      ['an empty id', ''],
      ['a UUID with trailing text', `${ACCOUNT_ID}x`],
      ['an all-a pseudo UUID', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'],
    ])('should reject %s with NOT_FOUND without querying the stores', async (_label, id) => {
      const { factory, accountStore, tokenStore } = setup();

      const error = await rejectionOf(factory.forAccount(id));

      expect(error.code).toBe('NOT_FOUND');
      expect(accountStore.get).not.toHaveBeenCalled();
      expect(tokenStore.get).not.toHaveBeenCalled();
    });

    it('should accept an upper-case UUID', async () => {
      const { factory, accountStore } = setup();

      await factory.forAccount(ACCOUNT_ID.toUpperCase());

      expect(accountStore.get).toHaveBeenCalledWith(ACCOUNT_ID.toUpperCase());
    });

    it.each(['PENDING', 'NEEDS_REAUTH'] as const)(
      'should reject a %s account with EBAY_AUTH_REQUIRED, without reading tokens',
      async (status) => {
        const { factory, tokenStore, request } = setup({ found: account({ status }) });

        const error = await rejectionOf(factory.forAccount(ACCOUNT_ID));

        expect(error.code).toBe('EBAY_AUTH_REQUIRED');
        expect(tokenStore.get).not.toHaveBeenCalled();
        expect(request.postForm).not.toHaveBeenCalled();
      },
    );

    it('should propagate an account store failure', async () => {
      const { factory, accountStore } = setup();
      const failure = new Error('database down');
      accountStore.get.mockRejectedValue(failure);

      await expect(factory.forAccount(ACCOUNT_ID)).rejects.toBe(failure);
    });
  });

  describe('token loading', () => {
    it('should read the tokens of the account on every call (no client cache)', async () => {
      const { factory, tokenStore } = setup();

      await factory.forAccount(ACCOUNT_ID);
      await factory.forAccount(ACCOUNT_ID);

      expect(tokenStore.get).toHaveBeenCalledTimes(2);
      expect(tokenStore.get).toHaveBeenCalledWith(ACCOUNT_ID);
    });

    it('should return a client using the stored access token and the account marketplace', async () => {
      const { factory, request } = setup();

      const client = await factory.forAccount(ACCOUNT_ID);

      expect(client.OAuth2.getUserAccessToken()).toBe('old-access');
      expect(client.config.marketplaceId).toBe('EBAY_DE');
      expect(client.config.sandbox).toBe(true);
      expect(client.config.autoRefreshToken).toBe(false);
      expect(request.postForm).not.toHaveBeenCalled();
    });

    it('should reject an account without tokens with EBAY_AUTH_REQUIRED, status unchanged', async () => {
      const { factory, accountStore } = setup({ stored: null });

      const error = await rejectionOf(factory.forAccount(ACCOUNT_ID));

      expect(error.code).toBe('EBAY_AUTH_REQUIRED');
      expect(accountStore.setStatus).not.toHaveBeenCalled();
    });

    it('should mark an account with unreadable tokens NEEDS_REAUTH and answer EBAY_AUTH_REQUIRED', async () => {
      const { factory, tokenStore, accountStore } = setup();
      tokenStore.get.mockRejectedValue(new UnreadableTokenError(ACCOUNT_ID));

      const error = await rejectionOf(factory.forAccount(ACCOUNT_ID));

      expect(error.code).toBe('EBAY_AUTH_REQUIRED');
      expect(accountStore.setStatus).toHaveBeenCalledWith(ACCOUNT_ID, 'NEEDS_REAUTH');
    });

    it('should propagate any other token store failure without changing the status', async () => {
      const { factory, tokenStore, accountStore } = setup();
      const failure = new Error('database down');
      tokenStore.get.mockRejectedValue(failure);

      await expect(factory.forAccount(ACCOUNT_ID)).rejects.toBe(failure);
      expect(accountStore.setStatus).not.toHaveBeenCalled();
    });
  });

  describe('refresh', () => {
    it.each([
      ['expired', EXPIRED],
      ['expiring within 5 minutes', ALMOST_EXPIRED],
    ])('should refresh an %s access token with the account scopes', async (_label, expiresAt) => {
      const { factory, request } = setup({ stored: tokens(expiresAt) });
      request.postForm.mockResolvedValue(refreshed());

      await factory.forAccount(ACCOUNT_ID);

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

      const client = await factory.forAccount(ACCOUNT_ID);

      expect(tokenStore.save).toHaveBeenCalledTimes(1);
      expect(tokenStore.save).toHaveBeenCalledWith(ACCOUNT_ID, {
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

      await factory.forAccount(ACCOUNT_ID);

      expect(tokenStore.save).toHaveBeenCalledWith(
        ACCOUNT_ID,
        expect.objectContaining({
          refreshToken: 'rotated',
          refreshTokenExpiresAt: new Date(NOW + 1000 * 1000),
        }),
      );
    });

    it('should leave the expiry of a rotated refresh token null when eBay does not give it', async () => {
      const { factory, request, tokenStore } = setup({ stored: tokens(EXPIRED) });
      request.postForm.mockResolvedValue(refreshed({ refresh_token: 'rotated' }));

      await factory.forAccount(ACCOUNT_ID);

      expect(tokenStore.save).toHaveBeenCalledWith(
        ACCOUNT_ID,
        expect.objectContaining({ refreshToken: 'rotated', refreshTokenExpiresAt: null }),
      );
    });

    it('should use the current time by default', async () => {
      jest.spyOn(Date, 'now').mockReturnValue(NOW);
      const tokenStore = {
        get: jest.fn().mockResolvedValue(tokens(EXPIRED)),
        save: jest.fn().mockResolvedValue(undefined),
      };
      const request = fakeRequest();
      request.postForm.mockResolvedValue(refreshed({ expires_in: 10 }));
      const factory = createEbayClientFactory({
        config,
        tokenStore,
        accountStore: {
          get: jest.fn().mockResolvedValue(account()),
          setStatus: jest.fn(),
        },
        request,
      });

      await factory.forAccount(ACCOUNT_ID);

      expect(tokenStore.save.mock.calls[0][1].accessTokenExpiresAt).toEqual(new Date(NOW + 10_000));
      jest.restoreAllMocks();
    });

    it.each([
      ['no access token', { access_token: undefined }],
      ['no expiry', { expires_in: undefined }],
    ])('should reject a refresh response with %s and save nothing', async (_label, data) => {
      const { factory, request, tokenStore } = setup({ stored: tokens(EXPIRED) });
      request.postForm.mockResolvedValue(refreshed(data));

      const error = await rejectionOf(factory.forAccount(ACCOUNT_ID));

      expect(error.code).toBe('EBAY_API_ERROR');
      expect(error.message).not.toContain('the-refresh');
      expect(tokenStore.save).not.toHaveBeenCalled();
    });

    it('should propagate a failure to save the new tokens (never swallowed)', async () => {
      const { factory, request, tokenStore } = setup({ stored: tokens(EXPIRED) });
      request.postForm.mockResolvedValue(refreshed());
      const failure = new Error('write failed');
      tokenStore.save.mockRejectedValue(failure);

      await expect(factory.forAccount(ACCOUNT_ID)).rejects.toBe(failure);
    });

    it('should mark the account NEEDS_REAUTH on invalid_grant and answer EBAY_AUTH_REQUIRED', async () => {
      const { factory, request, tokenStore, accountStore } = setup({ stored: tokens(EXPIRED) });
      request.postForm.mockRejectedValue(INVALID_GRANT());

      const error = await rejectionOf(factory.forAccount(ACCOUNT_ID));

      expect(error).toBeInstanceOf(AppError);
      expect(error.code).toBe('EBAY_AUTH_REQUIRED');
      expect(error.message).not.toContain('the-refresh');
      expect(accountStore.setStatus).toHaveBeenCalledWith(ACCOUNT_ID, 'NEEDS_REAUTH');
      expect(tokenStore.save).not.toHaveBeenCalled();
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

        const error = await rejectionOf(factory.forAccount(ACCOUNT_ID));

        expect(error.code).toBe(code);
        expect(accountStore.setStatus).not.toHaveBeenCalled();
      },
    );
  });

  describe('refresh lock (one refresh per account at a time)', () => {
    it('should refresh only once for two concurrent calls with an expired token', async () => {
      const { factory, request, tokenStore } = setup({ stored: tokens(EXPIRED) });
      const response = deferred<unknown>();
      request.postForm.mockReturnValue(response.promise);

      const first = factory.forAccount(ACCOUNT_ID);
      const second = factory.forAccount(ACCOUNT_ID);
      // Let both calls reach the refresh before eBay answers.
      await new Promise((resolve) => setImmediate(resolve));
      response.resolve(refreshed());
      const clients = await Promise.all([first, second]);

      expect(request.postForm).toHaveBeenCalledTimes(1);
      expect(tokenStore.save).toHaveBeenCalledTimes(1);
      expect(clients.map((client) => client.OAuth2.getUserAccessToken())).toEqual([
        'new-access',
        'new-access',
      ]);
    });

    it('should reject every concurrent caller on invalid_grant with a single refresh attempt', async () => {
      const { factory, request, accountStore } = setup({ stored: tokens(EXPIRED) });
      const response = deferred<unknown>();
      request.postForm.mockReturnValue(response.promise);

      const calls = [factory.forAccount(ACCOUNT_ID), factory.forAccount(ACCOUNT_ID)].map(
        rejectionOf,
      );
      await new Promise((resolve) => setImmediate(resolve));
      response.reject(INVALID_GRANT());
      const errors = await Promise.all(calls);

      expect(errors.map((error) => error.code)).toEqual([
        'EBAY_AUTH_REQUIRED',
        'EBAY_AUTH_REQUIRED',
      ]);
      expect(request.postForm).toHaveBeenCalledTimes(1);
      expect(accountStore.setStatus).toHaveBeenCalledTimes(1);
    });

    it('should release the lock once the refresh is over (success or failure)', async () => {
      const { factory, request } = setup({ stored: tokens(EXPIRED) });
      request.postForm
        .mockRejectedValueOnce(tokenEndpointError(503, {}))
        .mockResolvedValueOnce(refreshed())
        .mockResolvedValueOnce(refreshed());

      await expect(factory.forAccount(ACCOUNT_ID)).rejects.toBeInstanceOf(AppError);
      await factory.forAccount(ACCOUNT_ID);
      await factory.forAccount(ACCOUNT_ID);

      expect(request.postForm).toHaveBeenCalledTimes(3);
    });

    it('should not refresh when the tokens re-read under the lock are already fresh', async () => {
      const { factory, request, tokenStore } = setup();
      // Read before the lock: expired; re-read under the lock: another call refreshed it.
      tokenStore.get
        .mockResolvedValueOnce(tokens(EXPIRED))
        .mockResolvedValueOnce(tokens(VALID, { accessToken: 'fresh-access' }));

      const client = await factory.forAccount(ACCOUNT_ID);

      expect(request.postForm).not.toHaveBeenCalled();
      expect(tokenStore.save).not.toHaveBeenCalled();
      expect(client.OAuth2.getUserAccessToken()).toBe('fresh-access');
    });

    it('should lock per account: two accounts refresh in parallel', async () => {
      const { factory, request, accountStore } = setup({ stored: tokens(EXPIRED) });
      accountStore.get.mockImplementation(async (id: string) => account({ id }));
      request.postForm.mockResolvedValue(refreshed());

      await Promise.all([factory.forAccount(ACCOUNT_ID), factory.forAccount(OTHER_ACCOUNT_ID)]);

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
      expect(tokenStore.save).not.toHaveBeenCalled();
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
      expect(tokenStore.save).toHaveBeenCalledTimes(1);
      expect(tokenStore.save).toHaveBeenCalledWith(
        ACCOUNT_ID,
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
      expect(accountStore.setStatus).toHaveBeenCalledWith(ACCOUNT_ID, 'NEEDS_REAUTH');
      expect(tokenStore.save).not.toHaveBeenCalled();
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
      expect(accountStore.setStatus).not.toHaveBeenCalled();
      expect(request.get).toHaveBeenCalledTimes(1);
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
      expect(tokenStore.save).toHaveBeenCalledTimes(1);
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
      expect(tokenStore.save).not.toHaveBeenCalled();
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
