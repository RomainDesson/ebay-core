import { inspect } from 'node:util';
import type { Express } from 'express';
import request, { type Response } from 'supertest';
import type { AppConfig } from '../../config/env';
import { AppError, createLogSerializer, toLogSafe } from '../../errors';
import type { AccountServicePort } from '../routes/types';
import { createApp } from '.';

const ACCESS_TOKEN = 'LEAKCHECK_ACCESS_TOKEN_7f3a91c2';
const REFRESH_TOKEN = 'LEAKCHECK_REFRESH_TOKEN_5b8d04e6';
const API_KEY = 'LEAKCHECK_GATEWAY_API_KEY_a1c9e377d2';
const CERT_ID = 'LEAKCHECK_CERT_ID_90d2b6f4';
const STATE_SECRET = 'LEAKCHECK_STATE_SECRET_c43e18aa';
const SECRETS = [ACCESS_TOKEN, REFRESH_TOKEN, API_KEY, CERT_ID, STATE_SECRET];

const UUID = '11111111-2222-4333-8444-555555555555';
const HTTP: AppConfig['http'] = {
  apiKey: API_KEY,
  rateLimit: { windowMs: 60_000, max: 10_000, publicMax: 10_000 },
  trustProxy: 0,
  corsOrigins: [],
};

type Failure = 'none' | 'app-error' | 'raw-error';

const SUMMARY = {
  id: UUID,
  label: 'Shop',
  ebayUserId: 'ebay-user-1',
  status: 'CONNECTED' as const,
  marketplaceId: 'EBAY_FR',
  createdAt: new Date('2026-12-03T10:00:00Z'),
};

/** Raw error whose message and properties carry every secret, as a careless adapter would. */
const rawErrorWithSecrets = () =>
  Object.assign(new Error(`upstream failed: ${SECRETS.join(' ')}`), {
    config: { headers: { Authorization: `Bearer ${ACCESS_TOKEN}` } },
    response: { data: { refresh_token: REFRESH_TOKEN, cert: CERT_ID } },
  });

/** Service port whose success values are clean and whose failures are trapped with secrets. */
const makeAccountService = (failure: Failure): jest.Mocked<AccountServicePort> => {
  const answer = (value: unknown) => {
    if (failure === 'app-error') {
      // The cause and details carry secrets: the handler must not echo the cause.
      return jest.fn().mockRejectedValue(
        new AppError('EBAY_API_ERROR', 'eBay request failed', {
          cause: rawErrorWithSecrets(),
        }),
      );
    }
    if (failure === 'raw-error') return jest.fn().mockRejectedValue(rawErrorWithSecrets());
    return jest.fn().mockResolvedValue(value);
  };
  return {
    createAccount: answer({ account: SUMMARY, authUrl: 'https://auth.example/?state=signed' }),
    completeAuthorization: answer(SUMMARY),
    getSellerIdentity: answer({ ebayUserId: 'ebay-user-1', username: 'seller' }),
    listAccounts: answer([SUMMARY]),
    getAccount: answer(SUMMARY),
    renameAccount: answer(SUMMARY),
    reauthorizeAccount: answer({ account: SUMMARY, authUrl: 'https://auth.example/?state=signed' }),
    deleteAccount: answer(undefined),
  } as jest.Mocked<AccountServicePort>;
};

type Layer = {
  route?: { path: string; methods: Record<string, boolean> };
  name: string;
  regexp: RegExp & { fast_slash?: boolean };
  handle: { stack?: Layer[] };
};

// Express 4 keeps the mount path of a router only as a regexp: "^\/foo\/?(?=\/|$)".
const mountPath = (layer: Layer): string =>
  layer.regexp.fast_slash === true
    ? ''
    : layer.regexp.source.replace('^', '').replace('\\/?(?=\\/|$)', '').replace(/\\\//g, '/');

type RouteEntry = { method: string; path: string };

/** Lists every method + path registered in the app, walking nested routers. */
const enumerateRoutes = (app: Express): RouteEntry[] => {
  const walk = (stack: Layer[], prefix: string): RouteEntry[] =>
    stack.flatMap((layer): RouteEntry[] => {
      if (layer.route) {
        const { path, methods } = layer.route;
        return Object.keys(methods).map((method) => ({
          method: method.toUpperCase(),
          path: `${prefix}${path}`,
        }));
      }
      if (layer.name === 'router' && layer.handle.stack) {
        return walk(layer.handle.stack, `${prefix}${mountPath(layer)}`);
      }
      return [];
    });
  const router = (app as unknown as { _router: { stack: Layer[] } })._router;
  return walk(router.stack, '');
};

const concretePath = (path: string) => path.replace(/:[A-Za-z]+/g, UUID);

const leakText = (res: Pick<Response, 'text' | 'headers'>) =>
  [res.text, ...Object.entries(res.headers).flat()].join('\n');

/** Throws when a secret marker appears in the body or in any header (name or value). */
const assertNoLeak = (res: Pick<Response, 'text' | 'headers'>) => {
  const text = leakText(res);
  for (const secret of SECRETS) {
    if (text.includes(secret)) throw new Error(`Secret leaked in response: ${secret}`);
  }
};

const callRoute = (app: Express, { method, path }: RouteEntry, withKey: boolean) => {
  const url =
    path === '/auth/ebay/callback'
      ? `${path}?code=${ACCESS_TOKEN}&state=${STATE_SECRET}`
      : concretePath(path);
  const call = request(app)[method.toLowerCase() as 'get' | 'post' | 'patch' | 'delete'](url);
  if (withKey) call.set('Authorization', `Bearer ${API_KEY}`);
  return method === 'POST' || method === 'PATCH' ? call.send({ label: 'x' }) : call;
};

const ROUTES = enumerateRoutes(
  createApp({ services: { accountService: makeAccountService('none') }, http: HTTP }),
);
const SERVICE_ROUTES = ROUTES.filter((route) => route.path !== '/health');

describe('route enumeration', () => {
  it('should find the routes registered in the app, including the public ones', () => {
    // Given / When
    const found = ROUTES.map((route) => `${route.method} ${route.path}`);

    // Then
    expect(found.length).toBeGreaterThan(0);
    expect(found).toEqual(expect.arrayContaining(['GET /health', 'GET /auth/ebay/callback']));
  });
});

describe('assertNoLeak', () => {
  it.each(SECRETS)('should throw when %s is in the body', (secret) => {
    expect(() => assertNoLeak({ text: `{"token":"${secret}"}`, headers: {} })).toThrow();
  });

  it.each(SECRETS)('should throw when %s is in a header value', (secret) => {
    expect(() => assertNoLeak({ text: '', headers: { 'x-debug': `Bearer ${secret}` } })).toThrow();
  });

  it('should throw when a secret is in a header name', () => {
    expect(() => assertNoLeak({ text: '', headers: { [ACCESS_TOKEN]: '1' } })).toThrow();
  });

  it('should accept a clean response', () => {
    expect(() => assertNoLeak({ text: '{"status":"ok"}', headers: { 'x-a': 'b' } })).not.toThrow();
  });
});

describe('no secret in any response of any route', () => {
  beforeEach(() => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each(ROUTES.map((route) => [`${route.method} ${route.path}`, route] as const))(
    '%s: success answer with the key',
    async (_name, route) => {
      // Given
      const app = createApp({
        services: { accountService: makeAccountService('none') },
        http: HTTP,
      });

      // When
      const res = await callRoute(app, route, true);

      // Then
      expect(res.status).not.toBe(401);
      assertNoLeak(res);
    },
  );

  it.each(ROUTES.map((route) => [`${route.method} ${route.path}`, route] as const))(
    '%s: answer without the key',
    async (_name, route) => {
      // Given
      const app = createApp({
        services: { accountService: makeAccountService('none') },
        http: HTTP,
      });

      // When
      const res = await callRoute(app, route, false);

      // Then
      const isPublic = ['GET /health', 'GET /auth/ebay/callback'].includes(
        `${route.method} ${route.path}`,
      );
      expect(res.status).toBe(isPublic ? 200 : 401);
      assertNoLeak(res);
    },
  );

  describe.each<[string, Failure]>([
    ['an AppError carrying secrets in its cause', 'app-error'],
    ['a raw Error carrying secrets in message and properties', 'raw-error'],
  ])('when the service rejects with %s', (_label, failure) => {
    beforeEach(() => {
      jest.spyOn(console, 'error').mockImplementation(() => {});
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it.each(SERVICE_ROUTES.map((route) => [`${route.method} ${route.path}`, route] as const))(
      '%s: error answer',
      async (_name, route) => {
        // Given
        const accountService = makeAccountService(failure);
        const app = createApp({ services: { accountService }, http: HTTP });

        // When
        const res = await callRoute(app, route, true);

        // Then
        assertNoLeak(res);
      },
    );
  });

  it('should never reach a service without the key', async () => {
    // Given
    const accountService = makeAccountService('none');
    const app = createApp({ services: { accountService }, http: HTTP });

    // When
    for (const route of SERVICE_ROUTES.filter((r) => r.path !== '/auth/ebay/callback')) {
      await callRoute(app, route, false);
    }

    // Then
    for (const method of Object.values(accountService)) {
      if (method !== accountService.completeAuthorization) expect(method).not.toHaveBeenCalled();
    }
  });
});

describe('no secret in the HTML callback page', () => {
  beforeEach(() => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each<[string, Failure, number]>([
    ['success', 'none', 200],
    ['an AppError failure', 'app-error', 502],
    ['a raw Error failure', 'raw-error', 500],
  ])('should render %s without any secret', async (_label, failure, status) => {
    // Given
    const app = createApp({
      services: { accountService: makeAccountService(failure) },
      http: HTTP,
    });

    // When
    const res = await request(app).get(
      `/auth/ebay/callback?code=${ACCESS_TOKEN}&state=${STATE_SECRET}`,
    );

    // Then
    expect(res.status).toBe(status);
    expect(res.type).toBe('text/html');
    assertNoLeak(res);
  });
});

describe('no Authorization header in the logs', () => {
  const WRONG_BEARER = 'LEAKCHECK_WRONG_BEARER_44e0d1';
  const LOG_SECRETS = [API_KEY, WRONG_BEARER, ACCESS_TOKEN];
  const CONSOLE_METHODS = ['log', 'info', 'warn', 'error', 'debug'] as const;

  let writes: string[];

  const everythingLogged = () =>
    [
      ...CONSOLE_METHODS.flatMap((method) => jest.mocked(console[method]).mock.calls.flat()).map(
        (arg) => inspect(arg, { depth: Infinity }),
      ),
      ...writes,
    ].join('\n');

  beforeEach(() => {
    writes = [];
    for (const method of CONSOLE_METHODS) {
      jest.spyOn(console, method).mockImplementation(() => {});
    }
    for (const stream of [process.stdout, process.stderr]) {
      jest.spyOn(stream, 'write').mockImplementation((chunk: unknown) => {
        writes.push(String(chunk));
        return true;
      });
    }
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const failingError = () =>
    Object.assign(new Error('boom'), {
      config: { headers: { Authorization: `Bearer ${API_KEY}` } },
      request: { _header: `GET /x\r\nAuthorization: Bearer ${ACCESS_TOKEN}` },
    });

  it('should not log the key nor a wrong Bearer on 401, 200 and a logged 5xx', async () => {
    // Given
    const accountService = makeAccountService('none');
    accountService.listAccounts.mockRejectedValue(failingError());
    const app = createApp({
      services: { accountService },
      http: HTTP,
      logSerializer: createLogSerializer(),
    });

    // When
    await request(app).get('/accounts').set('Authorization', `Bearer ${WRONG_BEARER}`);
    await request(app).get('/accounts');
    await request(app).get('/health').set('Authorization', `Bearer ${WRONG_BEARER}`);
    await request(app).get(`/accounts/${UUID}`).set('Authorization', `Bearer ${API_KEY}`);
    const failed = await request(app).get('/accounts').set('Authorization', `Bearer ${API_KEY}`);

    // Then
    expect(failed.status).toBe(500);
    expect(console.error).toHaveBeenCalled();
    for (const secret of LOG_SECRETS) expect(everythingLogged()).not.toContain(secret);
  });

  it.each([
    ['toLogSafe', toLogSafe],
    ['createLogSerializer with no redactor', createLogSerializer([])],
  ])('should drop the Authorization header of an error serialized by %s', (_name, serialize) => {
    // Given
    const error = failingError();

    // When
    const output = inspect(serialize(error), { depth: Infinity });

    // Then
    expect(output).not.toContain(API_KEY);
    expect(output).not.toContain(ACCESS_TOKEN);
    expect(output).not.toMatch(/authorization/i);
  });
});
