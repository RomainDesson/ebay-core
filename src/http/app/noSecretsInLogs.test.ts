import { inspect } from 'node:util';
import { AxiosError, AxiosHeaders, type InternalAxiosRequestConfig } from 'axios';
import request from 'supertest';
import type { EbayConfig } from '../../config/env';
import {
  createEbayClientFactory,
  createEbayGateway,
  createEbayOAuthClient,
  type EbayHttpRequest,
  redactEbayError,
} from '../../ebay';
import { createLogSerializer } from '../../errors';
import { AccountService } from '../../services/accountService';
import { EbayService } from '../../services/ebayService';
import { createOAuthStateSigner } from '../../services/oauthState';
import type { AccountStore } from '../../store/accountStore';
import type { TokenStore } from '../../store/tokenStore';
import { createApp } from '.';

const SECRETS = [
  'SECRET_ACCESS_MARKER',
  'SECRET_BASIC_MARKER',
  'SECRET_REFRESH_MARKER',
  'SECRET_BODY_MARKER',
  'SECRET_CODE_MARKER',
  'SECRET_GATEWAY_API_KEY_MARKER_0123456789',
  'SECRET_STATE_KEY_MARKER',
];

const API_KEY = 'SECRET_GATEWAY_API_KEY_MARKER_0123456789';

const config: EbayConfig = {
  appId: 'SecretApp-ABCDEFGHIJKLMNOP',
  certId: 'cert',
  devId: 'dev',
  ruName: 'Ru-Name',
  sandbox: true,
  marketplaceId: 'EBAY_FR',
};

/**
 * Real AxiosError shaped like the one axios throws: secrets in the request headers,
 * the request body, the raw request and the eBay response body.
 */
const secretAxiosError = (
  status: number,
  {
    method,
    url,
    authorization,
    data,
  }: { method: string; url: string; authorization: string; data?: string },
): AxiosError => {
  const requestConfig = {
    method,
    url,
    headers: new AxiosHeaders({ Authorization: authorization }),
    data,
  } as InternalAxiosRequestConfig;
  const rawRequest = {
    _header: `${method.toUpperCase()} ${url}\r\nAuthorization: ${authorization}`,
  };
  return new AxiosError(
    `Request failed with status code ${status}`,
    'ERR_BAD_RESPONSE',
    requestConfig,
    rawRequest,
    {
      status,
      statusText: 'eBay says no',
      headers: {},
      config: requestConfig,
      request: rawRequest,
      data: { errors: [{ message: 'SECRET_BODY_MARKER' }] },
    },
  );
};

const listingsError = (status: number) =>
  secretAxiosError(status, {
    method: 'get',
    url: 'https://api.sandbox.ebay.com/sell/marketplace/v1/item',
    authorization: 'Bearer SECRET_ACCESS_MARKER',
  });

const tokenError = (status: number, data: string) =>
  secretAxiosError(status, {
    method: 'post',
    url: 'https://api.sandbox.ebay.com/identity/v1/oauth2/token',
    authorization: 'Basic SECRET_BASIC_MARKER',
    data,
  });

const ACCOUNT_ID = '00000000-0000-4000-8000-000000000001';

const makeTokenStore = (accessTokenExpiresAt: Date | null): TokenStore => ({
  get: jest.fn().mockResolvedValue(
    accessTokenExpiresAt && {
      accessToken: 'SECRET_ACCESS_MARKER',
      accessTokenExpiresAt,
      refreshToken: 'SECRET_REFRESH_MARKER',
      refreshTokenExpiresAt: null,
    },
  ),
  save: jest.fn().mockResolvedValue(undefined),
});

const makeAccountStore = (): AccountStore => ({
  ensureDefaultAccount: jest.fn().mockResolvedValue(ACCOUNT_ID),
  setStatus: jest.fn().mockResolvedValue(undefined),
  create: jest.fn(),
  get: jest.fn().mockResolvedValue({
    id: ACCOUNT_ID,
    label: 'default',
    status: 'CONNECTED',
    ebayUserId: 'ebay-user-1',
    marketplaceId: 'EBAY_FR',
    scopes: ['scope'],
    createdAt: new Date(),
  }),
  list: jest.fn(),
  getDetails: jest.fn(),
  rename: jest.fn(),
  delete: jest.fn(),
  connect: jest.fn(),
});

const stateSigner = createOAuthStateSigner('SECRET_STATE_KEY_MARKER_0123456789abcdef');

/** Fake HTTP layer under ebay-api: the real eBay layer runs, nothing reaches eBay. */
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

let ebayRequest: ReturnType<typeof fakeRequest>;

/** Real services and eBay layer (tokens read on each call) mounted in the real app. */
const makeApp = async (accessTokenExpiresAt: Date | null) => {
  const tokenStore = makeTokenStore(accessTokenExpiresAt);
  const accountStore = makeAccountStore();
  const ebay = createEbayGateway({
    clients: createEbayClientFactory({ config, tokenStore, accountStore, request: ebayRequest }),
    config,
  });
  const ebayService = new EbayService(config, { ebay, tokenStore, accountId: ACCOUNT_ID });
  const accountService = new AccountService({
    accountStore,
    ebay,
    oauthClient: createEbayOAuthClient(config, ebayRequest),
    stateSigner,
    marketplaceId: config.marketplaceId,
    scopes: [],
    defaultAccountId: ACCOUNT_ID,
  });
  const app = createApp({
    services: { ebayService, accountService },
    http: {
      apiKey: API_KEY,
      rateLimit: { windowMs: 60_000, max: 1000, publicMax: 1000 },
      trustProxy: 1,
      corsOrigins: [],
    },
    logSerializer: createLogSerializer([redactEbayError]),
  });
  // Every request carries the gateway key, which must not reach the logs either.
  const agent = request.agent(app);
  agent.set('Authorization', `Bearer ${API_KEY}`);
  return agent;
};

// The service considers a token expired 5 minutes before its deadline.
const VALID = new Date(Date.now() + 60 * 60 * 1000);
const EXPIRED = new Date(Date.now() - 1000);

const CONSOLE_METHODS = ['log', 'info', 'warn', 'error', 'debug'] as const;

const loggedText = () =>
  CONSOLE_METHODS.flatMap((method) => jest.mocked(console[method]).mock.calls.flat())
    .map((arg) => inspect(arg, { depth: Infinity }))
    .join('\n');

const errorLogText = () =>
  jest
    .mocked(console.error)
    .mock.calls.flat()
    .map((arg) => inspect(arg, { depth: Infinity }))
    .join('\n');

const expectNoSecrets = (text: string) => {
  for (const secret of SECRETS) expect(text).not.toContain(secret);
};

describe('no secrets in logs (createApp + real services and eBay layer)', () => {
  let getSpy: jest.Mock;
  let postSpy: jest.Mock;

  beforeEach(() => {
    jest.clearAllMocks();
    for (const method of CONSOLE_METHODS) {
      jest.spyOn(console, method).mockImplementation(() => {});
    }
    ebayRequest = fakeRequest();
    getSpy = ebayRequest.get;
    postSpy = ebayRequest.postForm;
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('GET /api/listings success: logs neither the token nor the eBay response body', async () => {
    getSpy.mockResolvedValue({ data: { total: 1, items: [{ sku: 'SECRET_BODY_MARKER' }] } });

    const res = await (await makeApp(VALID)).get('/api/listings');

    expect(res.status).toBe(200);
    expectNoSecrets(loggedText());
  });

  it('GET /api/listings eBay 500: logs code and eBay status, no secrets', async () => {
    getSpy.mockRejectedValue(listingsError(500));

    const res = await (await makeApp(VALID)).get('/api/listings');

    expect(res.status).toBe(502);
    expect(res.text).toContain('EBAY_API_ERROR');
    expectNoSecrets(loggedText());
    expectNoSecrets(res.text);
    const errorLog = errorLogText();
    expect(errorLog).toContain('EBAY_API_ERROR');
    expect(errorLog).toContain('500');
  });

  it('GET /api/listings with a refused refresh token: no secrets logged', async () => {
    const error = tokenError(400, 'grant_type=refresh_token&refresh_token=SECRET_REFRESH_MARKER');
    (error.response as { data: unknown }).data = { error: 'invalid_grant' };
    postSpy.mockRejectedValue(error);

    const res = await (await makeApp(EXPIRED)).get('/api/listings');

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('EBAY_AUTH_REQUIRED');
    expectNoSecrets(loggedText());
    expectNoSecrets(res.text);
  });

  it('GET /api/listings with a refresh failing on eBay 503: logs code and status, no secrets', async () => {
    postSpy.mockRejectedValue(
      tokenError(503, 'grant_type=refresh_token&refresh_token=SECRET_REFRESH_MARKER'),
    );

    const res = await (await makeApp(EXPIRED)).get('/api/listings');

    expect(res.status).toBe(502);
    expectNoSecrets(loggedText());
    const errorLog = errorLogText();
    expect(errorLog).toContain('EBAY_API_ERROR');
    expect(errorLog).toContain('503');
  });

  it('GET /auth/ebay/callback with eBay 400: logs code and eBay status, no secrets', async () => {
    postSpy.mockRejectedValue(
      tokenError(400, 'grant_type=authorization_code&code=SECRET_CODE_MARKER'),
    );

    const state = stateSigner.sign(ACCOUNT_ID);
    const res = await (await makeApp(null)).get(
      `/auth/ebay/callback?code=SECRET_CODE_MARKER&state=${state}`,
    );

    expect(res.status).toBe(502);
    expect(res.text).toContain('EBAY_API_ERROR');
    expectNoSecrets(loggedText());
    expectNoSecrets(res.text);
    const errorLog = errorLogText();
    expect(errorLog).toContain('EBAY_API_ERROR');
    expect(errorLog).toContain('400');
  });

  it('GET /api/listings with an expired token: refresh then listings, no secrets logged', async () => {
    postSpy.mockResolvedValue({ data: { access_token: 'SECRET_ACCESS_MARKER', expires_in: 7200 } });
    getSpy.mockResolvedValue({ data: { items: [] } });

    const res = await (await makeApp(EXPIRED)).get('/api/listings');

    expect(res.status).toBe(200);
    expect(postSpy).toHaveBeenCalledTimes(1);
    expectNoSecrets(loggedText());
  });

  it('GET /accounts/:id/me success: answers the identity, never a token', async () => {
    getSpy.mockResolvedValue({
      data: { userId: 'ebay-user-1', username: 'seller', email: 'SECRET_BODY_MARKER' },
    });

    const res = await (await makeApp(VALID)).get(`/accounts/${ACCOUNT_ID}/me`);

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ebayUserId: 'ebay-user-1', username: 'seller' });
    expectNoSecrets(res.text);
    expectNoSecrets(loggedText());
  });

  it('GET /accounts/:id/me with eBay 500 (ebay-api error): logs code and status, no secrets', async () => {
    getSpy.mockRejectedValue(
      secretAxiosError(500, {
        method: 'get',
        url: 'https://apiz.sandbox.ebay.com/commerce/identity/v1/user/',
        authorization: 'Bearer SECRET_ACCESS_MARKER',
      }),
    );

    const res = await (await makeApp(VALID)).get(`/accounts/${ACCOUNT_ID}/me`);

    expect(res.status).toBe(502);
    expectNoSecrets(res.text);
    expectNoSecrets(loggedText());
    const errorLog = errorLogText();
    expect(errorLog).toContain('EBAY_API_ERROR');
    expect(errorLog).toContain('500');
  });

  it('GET /accounts/:id/me with a revoked refresh token: 409, no secrets logged', async () => {
    const error = tokenError(400, 'grant_type=refresh_token&refresh_token=SECRET_REFRESH_MARKER');
    (error.response as { data: unknown }).data = { error: 'invalid_grant' };
    postSpy.mockRejectedValue(error);

    const res = await (await makeApp(EXPIRED)).get(`/accounts/${ACCOUNT_ID}/me`);

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('EBAY_AUTH_REQUIRED');
    expectNoSecrets(res.text);
    expectNoSecrets(loggedText());
  });

  it('GET /auth/ebay/url: logs neither the full app id nor the full auth URL', async () => {
    const res = await (await makeApp(null)).get('/auth/ebay/url');

    expect(res.status).toBe(200);
    const output = loggedText();
    expect(output).not.toContain(config.appId);
    expect(output).not.toContain(res.body.authUrl);
  });
});
