import { createHash } from 'node:crypto';
import request from 'supertest';
import type { AppConfig, ScopedApiKey } from '../../config/env';
import { toLogSafe } from '../../errors';
import { makeTestLogger } from '../../logging/testLogger';
import type {
  AccountServicePort,
  FeedbackServicePort,
  ListingServicePort,
  OrderServicePort,
} from '../routes/types';
import { createApp, PUBLIC_ROUTES, SCOPE_ROUTES } from '.';
import { describeRoute, enumerateRoutes, type RouteEntry, urlFor } from './testRoutes';

const API_KEY = 'test-gateway-api-key-0123456789abcdef';
const READ_KEY = 'test-scoped-read-key-0123456789abcdef';
const CONNECT_KEY = 'test-scoped-connect-key-0123456789ab';
const LISTINGS_KEY = 'test-scoped-listings-key-0123456789a';
const BOTH_KEY = 'test-scoped-both-key-0123456789abcde';
const READ_LISTINGS_KEY = 'test-scoped-read-listings-key-012345';
const VALIDATE_KEY = 'test-scoped-validate-key-0123456789a';
const MESSAGES_KEY = 'test-scoped-messages-key-0123456789a';
const MESSAGES_ROUTE = 'POST /accounts/:id/messages';
const MESSAGES_PATH = '/accounts/acc-1/messages';
const ALL_BUT_MESSAGES_KEY = 'test-scoped-all-but-messages-key-012';
const MESSAGES_READ_KEY = 'test-scoped-messages-read-key-012345';
const MESSAGING_ROUTE = /conversations|messages/i;
const VALIDATE_ROUTE = 'POST /accounts/:id/listings/validate';
const VALIDATE_PATH = '/accounts/acc-1/listings/validate';

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

const SCOPED: ScopedApiKey[] = [
  { name: 'reader', sha256: sha256(READ_KEY), scopes: ['read'] },
  {
    name: 'connector',
    sha256: sha256(CONNECT_KEY),
    scopes: ['accounts:connect'],
  },
  { name: 'lister', sha256: sha256(LISTINGS_KEY), scopes: ['listings:write'] },
  {
    name: 'both',
    sha256: sha256(BOTH_KEY),
    scopes: ['accounts:connect', 'listings:write'],
  },
  {
    name: 'read-lister',
    sha256: sha256(READ_LISTINGS_KEY),
    scopes: ['read', 'listings:write'],
  },
  { name: 'validator', sha256: sha256(VALIDATE_KEY), scopes: ['listings:validate'] },
  { name: 'messenger', sha256: sha256(MESSAGES_KEY), scopes: ['messages:send'] },
  { name: 'message-reader', sha256: sha256(MESSAGES_READ_KEY), scopes: ['messages:read'] },
  {
    name: 'all-but-messages',
    sha256: sha256(ALL_BUT_MESSAGES_KEY),
    scopes: ['read', 'accounts:connect', 'listings:write', 'listings:validate'],
  },
];

const HTTP: AppConfig['http'] = {
  apiKey: API_KEY,
  scopedApiKeys: SCOPED,
  rateLimit: { windowMs: 60_000, max: 1000, publicMax: 1000 },
  trustProxy: 0,
  corsOrigins: [],
};

const makeAccountService = (): jest.Mocked<AccountServicePort> => ({
  createAccount: jest.fn(),
  completeAuthorization: jest.fn(),
  callbackReturn: jest.fn(),
  getSellerIdentity: jest.fn(),
  listAccounts: jest.fn().mockResolvedValue({ items: [], page: 1, pageSize: 25, total: 0 }),
  getAccount: jest.fn(),
  renameAccount: jest.fn(),
  reauthorizeAccount: jest.fn(),
  deleteAccount: jest.fn(),
});

const makeListingService = (): jest.Mocked<ListingServicePort> => ({
  listListings: jest.fn(),
  getListing: jest.fn(),
  updateListing: jest.fn(),
  updateVariation: jest.fn(),
  endListing: jest.fn(),
  validateListing: jest.fn(),
});

const makeOrderService = (): jest.Mocked<OrderServicePort> => ({
  listOrders: jest.fn(),
  getOrder: jest.fn(),
  shipOrder: jest.fn(),
  sendMessage: jest.fn(),
  listConversations: jest.fn(),
  getConversation: jest.fn(),
});

const makeFeedbackService = (): jest.Mocked<FeedbackServicePort> => ({
  listFeedback: jest.fn(),
});

/** The app with mocked service ports, called with scoped keys. */
class ScopedKeyPage {
  readonly accountService = makeAccountService();
  readonly listingService = makeListingService();
  readonly orderService = makeOrderService();
  readonly feedbackService = makeFeedbackService();
  readonly app: ReturnType<typeof createApp>;

  constructor(http: AppConfig['http'] = HTTP) {
    this.app = createApp({
      services: {
        accountService: this.accountService,
        listingService: this.listingService,
        orderService: this.orderService,
        feedbackService: this.feedbackService,
      },
      http,
      logSerializer: toLogSafe,
      logger: makeTestLogger().logger,
    });
  }

  get routes(): RouteEntry[] {
    return enumerateRoutes(this.app);
  }

  /** Non-public routes whose method is not GET or HEAD (a USE entry counts as a GET). */
  get writeRoutes(): RouteEntry[] {
    return this.routes.filter(
      (route) => !this.isPublic(route) && !['GET', 'HEAD', 'USE'].includes(route.method),
    );
  }

  get readRoutes(): RouteEntry[] {
    return this.routes.filter(
      (route) => !this.isPublic(route) && ['GET', 'USE'].includes(route.method),
    );
  }

  /** The scope whose SCOPE_ROUTES entry matches this route, or null. */
  scopeOf({ method, path }: RouteEntry): string | null {
    for (const [scope, routes] of Object.entries(SCOPE_ROUTES)) {
      if (routes.some((route) => route.method === method && route.path === path)) return scope;
    }
    return null;
  }

  call(route: RouteEntry, key: string) {
    const verb = route.method.toLowerCase() as 'get' | 'post' | 'patch' | 'put' | 'delete';
    const call = request(this.app)[verb](urlFor(route)).set('Authorization', `Bearer ${key}`);
    return verb === 'get' || verb === 'delete' ? call : call.send({});
  }

  get(path: string, key: string) {
    return request(this.app).get(path).set('Authorization', `Bearer ${key}`);
  }

  serviceCalls(): unknown[] {
    return [this.accountService, this.listingService, this.orderService, this.feedbackService]
      .flatMap((service) => Object.values(service))
      .flatMap((method) => (jest.isMockFunction(method) ? method.mock.calls : []));
  }

  private isPublic({ method, path }: RouteEntry) {
    return PUBLIC_ROUTES.some((route) => route.method === method && route.path === path);
  }
}

const writeCases = new ScopedKeyPage().writeRoutes.map(
  (route) => [describeRoute(route), route] as const,
);
const readCases = new ScopedKeyPage().readRoutes.map(
  (route) => [describeRoute(route), route] as const,
);
const casesOf = (scope: string) =>
  writeCases.filter(([name]) =>
    (Object.entries(SCOPE_ROUTES).find(([key]) => key === scope)?.[1] ?? []).some(
      (route) => `${route.method} ${route.path}` === name,
    ),
  );
const messagingReadCases = readCases.filter(([name]) => MESSAGING_ROUTE.test(name));
const otherReadCases = readCases.filter(([name]) => !MESSAGING_ROUTE.test(name));
const connectCases = casesOf('accounts:connect');
const listingsCases = casesOf('listings:write');
const scopedWriteCases = [...connectCases, ...listingsCases];
const validateCases = writeCases.filter(([name]) => name === VALIDATE_ROUTE);
const messageCases = writeCases.filter(([name]) => name === MESSAGES_ROUTE);
const otherWriteCases = writeCases.filter(
  ([name]) =>
    name !== VALIDATE_ROUTE &&
    name !== MESSAGES_ROUTE &&
    !scopedWriteCases.some(([n]) => n === name),
);
const notMessageCases = writeCases.filter(([name]) => name !== MESSAGES_ROUTE);
const notValidateCases = writeCases.filter(([name]) => name !== VALIDATE_ROUTE);
const notConnectCases = writeCases.filter(([name]) => !connectCases.some(([n]) => n === name));
const notListingsCases = writeCases.filter(([name]) => !listingsCases.some(([n]) => n === name));

describe('scoped API keys at the app level', () => {
  describe('SCOPE_ROUTES', () => {
    it('should declare POST /accounts and POST /accounts/:id/reauth for accounts:connect', () => {
      // Given / When
      const routes = SCOPE_ROUTES['accounts:connect'];

      // Then
      expect(routes).toEqual([
        { method: 'POST', path: '/accounts' },
        { method: 'POST', path: '/accounts/:id/reauth' },
      ]);
    });

    it('should declare the two PATCH listing routes, in this order, for listings:write', () => {
      // Given / When
      const routes = SCOPE_ROUTES['listings:write'];

      // Then
      expect(routes).toEqual([
        { method: 'PATCH', path: '/accounts/:id/listings/:itemId' },
        {
          method: 'PATCH',
          path: '/accounts/:id/listings/:itemId/variations/:sku',
        },
      ]);
    });

    it('should declare only the validation route for listings:validate', () => {
      // Given / When
      const routes = SCOPE_ROUTES['listings:validate'];

      // Then
      expect(routes).toEqual([{ method: 'POST', path: '/accounts/:id/listings/validate' }]);
    });

    it('should only declare routes that exist in the app', () => {
      // Given
      const page = new ScopedKeyPage();
      const existing = page.routes.map(describeRoute);

      // When
      const declared = Object.values(SCOPE_ROUTES)
        .flat()
        .map((route) => `${route.method} ${route.path}`);

      // Then
      expect(declared).not.toHaveLength(0);
      for (const route of declared) {
        expect(existing).toContain(route);
      }
    });
  });

  describe('key with the read scope only', () => {
    it.each(writeCases)(
      '%s: should answer 403 API_KEY_SCOPE_MISSING and call no service',
      async (_name, route) => {
        // Given
        const page = new ScopedKeyPage();

        // When
        const res = await page.call(route, READ_KEY);

        // Then
        expect(res.status).toBe(403);
        expect(res.body.error.code).toBe('API_KEY_SCOPE_MISSING');
        expect(res.body.error.details).toEqual({
          requiredScope: page.scopeOf(route),
        });
        expect(res.headers['www-authenticate']).toBeUndefined();
        expect(page.serviceCalls()).toEqual([]);
      },
    );

    it('should reach every read route outside the messaging', async () => {
      // Given
      const page = new ScopedKeyPage();

      // When
      const statuses = await Promise.all(
        otherReadCases.map(async ([, route]) => (await page.call(route, READ_KEY)).status),
      );

      // Then
      expect(statuses).not.toHaveLength(0);
      for (const status of statuses) {
        expect([401, 403]).not.toContain(status);
      }
    });
  });

  describe('key with accounts:connect only', () => {
    it.each(connectCases)('%s: should reach the route', async (_name, route) => {
      // Given
      const page = new ScopedKeyPage();

      // When
      const res = await page.call(route, CONNECT_KEY);

      // Then
      expect(res.status).not.toBe(401);
      expect(res.status).not.toBe(403);
    });

    it('should open exactly the routes of SCOPE_ROUTES among the write routes', () => {
      // Given
      const declared = Object.values(SCOPE_ROUTES)
        .flat()
        .filter((route) => route.method !== 'GET').length;

      // When / Then
      expect(connectCases).toHaveLength(SCOPE_ROUTES['accounts:connect'].length);
      expect(listingsCases).toHaveLength(SCOPE_ROUTES['listings:write'].length);
      expect(validateCases).toHaveLength(SCOPE_ROUTES['listings:validate'].length);
      expect(messageCases).toHaveLength(1);
      expect(scopedWriteCases.length + validateCases.length + messageCases.length).toBe(declared);
      expect(otherWriteCases).not.toHaveLength(0);
    });

    it.each(notConnectCases)(
      '%s: should answer 403 API_KEY_SCOPE_MISSING with the scope that opens it, or null',
      async (_name, route) => {
        // Given
        const page = new ScopedKeyPage();

        // When
        const res = await page.call(route, CONNECT_KEY);

        // Then
        expect(res.status).toBe(403);
        expect(res.body.error.code).toBe('API_KEY_SCOPE_MISSING');
        expect(res.body.error.details).toEqual({ requiredScope: page.scopeOf(route) });
        expect(page.serviceCalls()).toEqual([]);
      },
    );

    it.each(readCases)(
      '%s: should answer 403 API_KEY_SCOPE_MISSING with the scope of this read',
      async (_name, route) => {
        // Given
        const page = new ScopedKeyPage();

        // When
        const res = await page.call(route, CONNECT_KEY);

        // Then
        expect(res.status).toBe(403);
        expect(res.body.error.code).toBe('API_KEY_SCOPE_MISSING');
        expect(res.body.error.details).toEqual({ requiredScope: page.scopeOf(route) ?? 'read' });
        expect(page.serviceCalls()).toEqual([]);
      },
    );
  });

  describe('key with listings:write only', () => {
    it.each(listingsCases)('%s: should reach the route', async (_name, route) => {
      // Given
      const page = new ScopedKeyPage();

      // When
      const res = await page.call(route, LISTINGS_KEY);

      // Then
      expect(res.status).not.toBe(401);
      expect(res.status).not.toBe(403);
    });

    it.each(notListingsCases)(
      '%s: should answer 403 API_KEY_SCOPE_MISSING with the scope that opens it, or null',
      async (_name, route) => {
        // Given
        const page = new ScopedKeyPage();

        // When
        const res = await page.call(route, LISTINGS_KEY);

        // Then
        expect(res.status).toBe(403);
        expect(res.body.error.code).toBe('API_KEY_SCOPE_MISSING');
        expect(res.body.error.details).toEqual({ requiredScope: page.scopeOf(route) });
        expect(page.serviceCalls()).toEqual([]);
      },
    );

    it.each(readCases)(
      '%s: should answer 403 API_KEY_SCOPE_MISSING with the scope of this read',
      async (_name, route) => {
        // Given
        const page = new ScopedKeyPage();

        // When
        const res = await page.call(route, LISTINGS_KEY);

        // Then
        expect(res.status).toBe(403);
        expect(res.body.error.code).toBe('API_KEY_SCOPE_MISSING');
        expect(res.body.error.details).toEqual({ requiredScope: page.scopeOf(route) ?? 'read' });
        expect(page.serviceCalls()).toEqual([]);
      },
    );

    it.each(['/accounts/acc-1/listings/123/', '/accounts/acc-1/listings/123/variations/SKU-1/'])(
      'PATCH %s: should not match a trailing slash',
      async (path) => {
        // Given
        const page = new ScopedKeyPage();

        // When
        const res = await request(page.app)
          .patch(path)
          .set('Authorization', `Bearer ${LISTINGS_KEY}`)
          .send({});

        // Then
        expect(res.status).toBe(403);
        expect(res.body.error.code).toBe('API_KEY_SCOPE_MISSING');
        expect(res.body.error.details).toEqual({ requiredScope: null });
        expect(page.serviceCalls()).toEqual([]);
      },
    );
  });

  describe('key with accounts:connect and listings:write', () => {
    it.each(scopedWriteCases)('%s: should reach the route', async (_name, route) => {
      // Given
      const page = new ScopedKeyPage();

      // When
      const res = await page.call(route, BOTH_KEY);

      // Then
      expect(res.status).not.toBe(401);
      expect(res.status).not.toBe(403);
    });

    it.each(otherWriteCases)(
      '%s: should answer 403 API_KEY_SCOPE_MISSING with requiredScope null',
      async (_name, route) => {
        // Given
        const page = new ScopedKeyPage();

        // When
        const res = await page.call(route, BOTH_KEY);

        // Then
        expect(res.status).toBe(403);
        expect(res.body.error.details).toEqual({ requiredScope: null });
        expect(page.serviceCalls()).toEqual([]);
      },
    );
  });

  describe('key with read and listings:write', () => {
    it('should still reach every read route outside the messaging', async () => {
      // Given
      const page = new ScopedKeyPage();

      // When
      const statuses = await Promise.all(
        otherReadCases.map(async ([, route]) => (await page.call(route, READ_LISTINGS_KEY)).status),
      );

      // Then
      for (const status of statuses) {
        expect([401, 403]).not.toContain(status);
      }
    });
  });

  describe('key with listings:validate only', () => {
    it('should reach the validation route', async () => {
      // Given
      const page = new ScopedKeyPage();

      // When
      const res = await request(page.app)
        .post(VALIDATE_PATH)
        .set('Authorization', `Bearer ${VALIDATE_KEY}`)
        .send({});

      // Then
      expect(res.status).not.toBe(401);
      expect(res.status).not.toBe(403);
      expect(page.listingService.validateListing).toHaveBeenCalledTimes(1);
    });

    it.each(notValidateCases)(
      '%s: should answer 403 API_KEY_SCOPE_MISSING with the scope that opens it, or null',
      async (_name, route) => {
        // Given
        const page = new ScopedKeyPage();

        // When
        const res = await page.call(route, VALIDATE_KEY);

        // Then
        expect(res.status).toBe(403);
        expect(res.body.error.code).toBe('API_KEY_SCOPE_MISSING');
        expect(res.body.error.details).toEqual({ requiredScope: page.scopeOf(route) });
        expect(page.serviceCalls()).toEqual([]);
      },
    );

    it.each(readCases)(
      '%s: should answer 403 API_KEY_SCOPE_MISSING with the scope of this read',
      async (_name, route) => {
        // Given
        const page = new ScopedKeyPage();

        // When
        const res = await page.call(route, VALIDATE_KEY);

        // Then
        expect(res.status).toBe(403);
        expect(res.body.error.details).toEqual({ requiredScope: page.scopeOf(route) ?? 'read' });
        expect(page.serviceCalls()).toEqual([]);
      },
    );

    it.each([
      ['read', READ_KEY],
      ['accounts:connect', CONNECT_KEY],
      ['listings:write', LISTINGS_KEY],
    ])(
      'should keep the validation route closed to a key with %s, naming listings:validate',
      async (_scope, key) => {
        // Given
        const page = new ScopedKeyPage();

        // When
        const res = await request(page.app)
          .post(VALIDATE_PATH)
          .set('Authorization', `Bearer ${key}`)
          .send({});

        // Then
        expect(res.status).toBe(403);
        expect(res.body.error.details).toEqual({ requiredScope: 'listings:validate' });
        expect(page.serviceCalls()).toEqual([]);
      },
    );
  });

  describe('key with messages:send only', () => {
    it('should reach the message route', async () => {
      // Given
      const page = new ScopedKeyPage();

      // When
      const res = await request(page.app)
        .post(MESSAGES_PATH)
        .set('Authorization', `Bearer ${MESSAGES_KEY}`)
        .send({});

      // Then
      expect(res.status).not.toBe(401);
      expect(res.status).not.toBe(403);
      expect(page.orderService.sendMessage).toHaveBeenCalledTimes(1);
    });

    it.each(notMessageCases)(
      '%s: should answer 403 API_KEY_SCOPE_MISSING with the scope that opens it, or null',
      async (_name, route) => {
        // Given
        const page = new ScopedKeyPage();

        // When
        const res = await page.call(route, MESSAGES_KEY);

        // Then
        expect(res.status).toBe(403);
        expect(res.body.error.code).toBe('API_KEY_SCOPE_MISSING');
        expect(res.body.error.details).toEqual({ requiredScope: page.scopeOf(route) });
        expect(page.serviceCalls()).toEqual([]);
      },
    );

    it.each(readCases)(
      '%s: should answer 403 API_KEY_SCOPE_MISSING with the scope of this read',
      async (_name, route) => {
        // Given
        const page = new ScopedKeyPage();

        // When
        const res = await page.call(route, MESSAGES_KEY);

        // Then
        expect(res.status).toBe(403);
        expect(res.body.error.details).toEqual({ requiredScope: page.scopeOf(route) ?? 'read' });
        expect(page.serviceCalls()).toEqual([]);
      },
    );

    it('should keep the message route closed to a key with every other scope', async () => {
      // Given
      const page = new ScopedKeyPage();

      // When
      const res = await request(page.app)
        .post(MESSAGES_PATH)
        .set('Authorization', `Bearer ${ALL_BUT_MESSAGES_KEY}`)
        .send({});

      // Then
      expect(res.status).toBe(403);
      expect(res.body.error.details).toEqual({ requiredScope: 'messages:send' });
      expect(page.serviceCalls()).toEqual([]);
    });
  });

  describe('messaging reads', () => {
    it.each([
      ['the read scope', READ_KEY],
      ['every scope but the message ones', ALL_BUT_MESSAGES_KEY],
      ['read and listings:write', READ_LISTINGS_KEY],
      ['messages:send', MESSAGES_KEY],
    ])('should keep every messaging GET route closed to %s', async (_name, key) => {
      // Given
      const page = new ScopedKeyPage();

      // When
      const answers = await Promise.all(
        messagingReadCases.map(async ([, route]) => {
          const res = await page.call(route, key);
          return [res.status, res.body.error?.details?.requiredScope];
        }),
      );

      // Then
      expect(answers).toEqual([
        [403, 'messages:read'],
        [403, 'messages:read'],
      ]);
      expect(page.serviceCalls()).toEqual([]);
    });

    it('should declare the two conversation reads for messages:read', () => {
      // Given / When
      const routes = SCOPE_ROUTES['messages:read'];

      // Then
      expect(routes).toEqual([
        { method: 'GET', path: '/accounts/:id/conversations' },
        { method: 'GET', path: '/accounts/:id/conversations/:conversationId' },
      ]);
    });
  });

  describe('key with messages:read only', () => {
    it.each(otherReadCases)(
      '%s: should answer 403 API_KEY_SCOPE_MISSING with requiredScope read',
      async (_name, route) => {
        // Given
        const page = new ScopedKeyPage();

        // When
        const res = await page.call(route, MESSAGES_READ_KEY);

        // Then
        expect(res.status).toBe(403);
        expect(res.body.error.details).toEqual({ requiredScope: 'read' });
        expect(page.serviceCalls()).toEqual([]);
      },
    );

    it.each(writeCases)(
      '%s: should answer 403 API_KEY_SCOPE_MISSING with the scope that opens it, or null',
      async (_name, route) => {
        // Given
        const page = new ScopedKeyPage();

        // When
        const res = await page.call(route, MESSAGES_READ_KEY);

        // Then
        expect(res.status).toBe(403);
        expect(res.body.error.details).toEqual({ requiredScope: page.scopeOf(route) });
        expect(page.serviceCalls()).toEqual([]);
      },
    );
  });

  describe('main key', () => {
    it.each(writeCases)('%s: should not answer 403 to the main key', async (_name, route) => {
      // Given
      const page = new ScopedKeyPage();

      // When
      const res = await page.call(route, API_KEY);

      // Then
      expect(res.status).not.toBe(403);
      expect(res.status).not.toBe(401);
    });
  });

  describe('rate limit', () => {
    const LIMITED: AppConfig['http'] = {
      ...HTTP,
      rateLimit: { windowMs: 60_000, max: 1, publicMax: 1000 },
    };

    it('should count each scoped key on its own', async () => {
      // Given
      const page = new ScopedKeyPage(LIMITED);
      await page.get('/accounts', READ_KEY);
      const blocked = await page.get('/accounts', READ_KEY);

      // When
      const other = await page.get('/health', API_KEY);
      const main = await page.get('/accounts', API_KEY);

      // Then
      expect(blocked.status).toBe(429);
      expect(other.status).toBe(200);
      expect(main.status).toBe(200);
    });

    it('should not block a second scoped key when the first one is exhausted', async () => {
      // Given
      const both: ScopedApiKey[] = [
        { name: 'one', sha256: sha256(READ_KEY), scopes: ['read'] },
        { name: 'two', sha256: sha256(CONNECT_KEY), scopes: ['read'] },
      ];
      const page = new ScopedKeyPage({ ...LIMITED, scopedApiKeys: both });
      await page.get('/accounts', READ_KEY);
      const blocked = await page.get('/accounts', READ_KEY);

      // When
      const res = await page.get('/accounts', CONNECT_KEY);

      // Then
      expect(blocked.status).toBe(429);
      expect(res.status).toBe(200);
    });

    describe('rateLimitMax on a scoped key', () => {
      const withKeys = (max: number, rateLimitMax: number): AppConfig['http'] => ({
        ...HTTP,
        rateLimit: { windowMs: 60_000, max, publicMax: 1000 },
        scopedApiKeys: [
          { name: 'one', sha256: sha256(READ_KEY), scopes: ['read'], rateLimitMax },
          { name: 'two', sha256: sha256(CONNECT_KEY), scopes: ['read'] },
        ],
      });

      it('should let the key use its own limit above rateLimit.max', async () => {
        // Given
        const page = new ScopedKeyPage(withKeys(1, 3));

        // When
        const statuses: number[] = [];
        for (let i = 0; i < 4; i += 1) {
          statuses.push((await page.get('/accounts', READ_KEY)).status);
        }

        // Then
        expect(statuses).toEqual([200, 200, 200, 429]);
      });

      it('should keep rateLimit.max for another scoped key without rateLimitMax', async () => {
        // Given
        const page = new ScopedKeyPage(withKeys(1, 3));

        // When
        const first = await page.get('/accounts', CONNECT_KEY);
        const second = await page.get('/accounts', CONNECT_KEY);

        // Then
        expect(first.status).toBe(200);
        expect(second.status).toBe(429);
        expect(second.body.error.code).toBe('RATE_LIMITED');
      });

      it('should apply a rateLimitMax lower than rateLimit.max', async () => {
        // Given
        const page = new ScopedKeyPage(withKeys(5, 1));

        // When
        const first = await page.get('/accounts', READ_KEY);
        const second = await page.get('/accounts', READ_KEY);

        // Then
        expect(first.status).toBe(200);
        expect(second.status).toBe(429);
      });
    });
  });
});
