import request from 'supertest';
import type { AppConfig } from '../../config/env';
import { toLogSafe } from '../../errors';
import { makeTestLogger } from '../../logging/testLogger';
import type {
  AccountServicePort,
  FeedbackServicePort,
  ListingServicePort,
  OrderServicePort,
} from '../routes/types';
import { createApp, PUBLIC_ROUTES } from '.';
import { describeRoute, enumerateRoutes, type RouteEntry, urlFor } from './testRoutes';

const API_KEY = 'test-gateway-api-key-0123456789abcdef';
const READONLY_API_KEY = 'test-readonly-api-key-0123456789abcd';

const MESSAGING_ROUTE = /conversations|messages/i;

const HTTP: AppConfig['http'] = {
  apiKey: API_KEY,
  readOnlyApiKey: READONLY_API_KEY,
  rateLimit: { windowMs: 60_000, max: 1000, publicMax: 1000 },
  trustProxy: 0,
  corsOrigins: [],
  scopedApiKeys: [],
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

/** The app with mocked service ports, called with the main key or the read-only key. */
class ReadOnlyKeyPage {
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

const writeCases = new ReadOnlyKeyPage().writeRoutes.map(
  (route) => [describeRoute(route), route] as const,
);

describe('read-only API key at the app level', () => {
  describe('route enumeration', () => {
    it('should find write routes', () => {
      // Given
      const page = new ReadOnlyKeyPage();

      // When
      const writes = page.writeRoutes;

      // Then
      expect(writes).not.toHaveLength(0);
    });

    it('should leave no route without a URL', () => {
      // Given
      const page = new ReadOnlyKeyPage();

      // When
      const unsupported = page.routes.filter((route) => route.unsupported).map(describeRoute);

      // Then
      expect(unsupported).toEqual([]);
    });
  });

  describe('write routes', () => {
    it.each(writeCases)(
      '%s: should answer 403 API_KEY_READ_ONLY to the read-only key',
      async (_name, route) => {
        // Given
        const page = new ReadOnlyKeyPage();

        // When
        const res = await page.call(route, READONLY_API_KEY);

        // Then
        expect(res.status).toBe(403);
        expect(res.body.error.code).toBe('API_KEY_READ_ONLY');
        expect(res.headers['www-authenticate']).toBeUndefined();
        expect(page.serviceCalls()).toEqual([]);
      },
    );

    it.each(writeCases)('%s: should not answer 403 to the main key', async (_name, route) => {
      // Given
      const page = new ReadOnlyKeyPage();

      // When
      const res = await page.call(route, API_KEY);

      // Then
      expect(res.status).not.toBe(403);
      expect(res.status).not.toBe(401);
    });
  });

  describe('read routes', () => {
    it('should let the read-only key reach every GET route outside the messaging', async () => {
      // Given
      const page = new ReadOnlyKeyPage();
      const reads = page.readRoutes.filter((route) => !MESSAGING_ROUTE.test(route.path));

      // When
      const statuses = await Promise.all(
        reads.map(async (route) => (await page.call(route, READONLY_API_KEY)).status),
      );

      // Then
      expect(reads).not.toHaveLength(0);
      for (const status of statuses) {
        expect([401, 403]).not.toContain(status);
      }
    });

    it('should keep every messaging GET route closed to the read-only key', async () => {
      // Given
      const page = new ReadOnlyKeyPage();
      const reads = page.readRoutes.filter((route) => MESSAGING_ROUTE.test(route.path));

      // When
      const answers = await Promise.all(
        reads.map(async (route) => {
          const res = await page.call(route, READONLY_API_KEY);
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

    it('should serve GET /accounts to the read-only key', async () => {
      // Given
      const page = new ReadOnlyKeyPage();

      // When
      const res = await page.get('/accounts', READONLY_API_KEY);

      // Then
      expect(res.status).toBe(200);
      expect(page.accountService.listAccounts).toHaveBeenCalledTimes(1);
    });
  });

  describe('rate limit', () => {
    const LIMITED: AppConfig['http'] = {
      ...HTTP,
      rateLimit: { windowMs: 60_000, max: 1, publicMax: 1000 },
    };

    it('should not block the read-only key when the main key quota is exhausted', async () => {
      // Given
      const page = new ReadOnlyKeyPage(LIMITED);
      await page.get('/accounts', API_KEY);
      const blocked = await page.get('/accounts', API_KEY);

      // When
      const res = await page.get('/accounts', READONLY_API_KEY);

      // Then
      expect(blocked.status).toBe(429);
      expect(res.status).toBe(200);
    });

    it('should not block the main key when the read-only key quota is exhausted', async () => {
      // Given
      const page = new ReadOnlyKeyPage(LIMITED);
      await page.get('/accounts', READONLY_API_KEY);
      const blocked = await page.get('/accounts', READONLY_API_KEY);

      // When
      const res = await page.get('/accounts', API_KEY);

      // Then
      expect(blocked.status).toBe(429);
      expect(res.status).toBe(200);
    });
  });

  describe('without a read-only key configured', () => {
    it('should answer 401 to the read-only key value', async () => {
      // Given
      const page = new ReadOnlyKeyPage({ ...HTTP, readOnlyApiKey: undefined });

      // When
      const res = await page.get('/accounts', READONLY_API_KEY);

      // Then
      expect(res.status).toBe(401);
    });
  });
});
