import { inspect } from 'node:util';
import axios, { AxiosError, AxiosHeaders, type InternalAxiosRequestConfig } from 'axios';
import request from 'supertest';
import type { EbayConfig } from '../../config/env';
import { createLogSerializer } from '../../errors';
import { AccountService } from '../../services/accountService';
import { createEbayOAuthClient, EbayService } from '../../services/ebayService';
import { redactAxiosError } from '../../services/ebayService/ebayErrors';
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
  get: jest.fn().mockResolvedValue({ id: ACCOUNT_ID, label: 'default' }),
  connect: jest.fn(),
});

const stateSigner = createOAuthStateSigner('SECRET_STATE_KEY_MARKER_0123456789abcdef');

/** Real EbayService (tokens loaded on first use) mounted in the real app. */
const makeApp = async (accessTokenExpiresAt: Date | null) => {
  const ebayService = new EbayService(config, {
    tokenStore: makeTokenStore(accessTokenExpiresAt),
    accountStore: makeAccountStore(),
    accountId: ACCOUNT_ID,
  });
  const accountService = new AccountService({
    accountStore: makeAccountStore(),
    oauthClient: createEbayOAuthClient(config),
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
    logSerializer: createLogSerializer([redactAxiosError]),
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

describe('no secrets in logs (createApp + real EbayService)', () => {
  let getSpy: jest.SpyInstance;
  let postSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    for (const method of CONSOLE_METHODS) {
      jest.spyOn(console, method).mockImplementation(() => {});
    }
    getSpy = jest.spyOn(axios, 'get').mockRejectedValue(new Error('unexpected axios.get'));
    postSpy = jest.spyOn(axios, 'post').mockRejectedValue(new Error('unexpected axios.post'));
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
    postSpy.mockRejectedValue(
      tokenError(400, 'grant_type=refresh_token&refresh_token=SECRET_REFRESH_MARKER'),
    );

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

  it('GET /auth/ebay/url: logs neither the full app id nor the full auth URL', async () => {
    const res = await (await makeApp(null)).get('/auth/ebay/url');

    expect(res.status).toBe(200);
    const output = loggedText();
    expect(output).not.toContain(config.appId);
    expect(output).not.toContain(res.body.authUrl);
  });
});
