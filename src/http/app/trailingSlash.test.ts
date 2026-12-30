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

const HTTP: AppConfig['http'] = {
  apiKey: API_KEY,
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
  listAccounts: jest.fn(),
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

/** The app with mocked service ports, called on every write route with a trailing slash. */
class TrailingSlashPage {
  readonly services = [
    makeAccountService(),
    makeListingService(),
    makeOrderService(),
    makeFeedbackService(),
  ];
  readonly app = createApp({
    services: {
      accountService: this.services[0] as AccountServicePort,
      listingService: this.services[1] as ListingServicePort,
      orderService: this.services[2] as OrderServicePort,
      feedbackService: this.services[3] as FeedbackServicePort,
    },
    http: HTTP,
    logSerializer: toLogSafe,
    logger: makeTestLogger().logger,
  });

  /** Non-public routes that are neither GET, HEAD nor a mounted middleware. */
  get writeRoutes(): RouteEntry[] {
    return enumerateRoutes(this.app).filter(
      (route) =>
        !['GET', 'HEAD', 'USE'].includes(route.method) &&
        !PUBLIC_ROUTES.some((p) => p.method === route.method && p.path === route.path),
    );
  }

  callWithSlash(route: RouteEntry) {
    const verb = route.method.toLowerCase() as 'post' | 'patch' | 'put' | 'delete';
    const call = request(this.app)
      [verb](`${urlFor(route)}/`)
      .set('Authorization', `Bearer ${API_KEY}`);
    return verb === 'delete' ? call : call.send({});
  }

  serviceCalls(): unknown[] {
    return this.services
      .flatMap((service) => Object.values(service))
      .flatMap((method) => (jest.isMockFunction(method) ? method.mock.calls : []));
  }
}

describe('write routes with a trailing slash', () => {
  it('should find the known write routes', () => {
    // Given / When
    const found = new TrailingSlashPage().writeRoutes.map(describeRoute);

    // Then
    expect(found).toEqual(
      expect.arrayContaining([
        'POST /accounts',
        'PATCH /accounts/:id',
        'DELETE /accounts/:id',
        'POST /accounts/:id/reauth',
        'PATCH /accounts/:id/listings/:itemId',
        'PATCH /accounts/:id/listings/:itemId/variations/:sku',
        'POST /accounts/:id/listings/:itemId/end',
        'POST /accounts/:id/listings/validate',
        'POST /accounts/:id/orders/:orderId/shipping',
        'POST /accounts/:id/messages',
      ]),
    );
  });

  it.each(
    new TrailingSlashPage().writeRoutes.map((route) => [describeRoute(route), route] as const),
  )('should refuse a trailing slash on %s', async (_name, route) => {
    // Given
    const page = new TrailingSlashPage();

    // When
    const res = await page.callWithSlash(route);

    // Then
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
    expect(page.serviceCalls()).toEqual([]);
  });
});
