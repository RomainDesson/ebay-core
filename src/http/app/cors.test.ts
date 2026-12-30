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
import { createApp } from '.';

const ORIGIN = 'https://app.example.com';
const API_KEY = 'cors-test-gateway-api-key-0123456789';

const makeAccountService = (): jest.Mocked<AccountServicePort> => ({
  createAccount: jest.fn(),
  completeAuthorization: jest.fn(),
  callbackReturn: jest.fn(),
  getSellerIdentity: jest.fn(),
  listAccounts: jest.fn().mockResolvedValue([]),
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

const makeApp = (accountService: AccountServicePort) => {
  const http: AppConfig['http'] = {
    apiKey: API_KEY,
    rateLimit: { windowMs: 60_000, max: 1000, publicMax: 1000 },
    trustProxy: 0,
    corsOrigins: [ORIGIN],
    scopedApiKeys: [],
  };
  return createApp({
    services: {
      accountService,
      listingService: makeListingService(),
      orderService: makeOrderService(),
      feedbackService: makeFeedbackService(),
    },
    http,
    logSerializer: toLogSafe,
    logger: makeTestLogger().logger,
  });
};

const preflight = (app: ReturnType<typeof makeApp>, origin: string) =>
  request(app)
    .options('/accounts')
    .set('Origin', origin)
    .set('Access-Control-Request-Method', 'GET')
    .set('Access-Control-Request-Headers', 'authorization');

describe('CORS preflight', () => {
  describe('allowed origin', () => {
    it('should answer the OPTIONS without key, echoing the origin, and call no service', async () => {
      // Given
      const accountService = makeAccountService();
      const app = makeApp(accountService);

      // When
      const res = await preflight(app, ORIGIN);

      // Then
      expect(res.status).toBe(204);
      expect(res.headers['access-control-allow-origin']).toBe(ORIGIN);
      for (const method of Object.values(accountService)) expect(method).not.toHaveBeenCalled();
    });

    it('should still reject a real GET without key', async () => {
      // Given
      const accountService = makeAccountService();
      const app = makeApp(accountService);

      // When
      const res = await request(app).get('/accounts').set('Origin', ORIGIN);

      // Then
      expect(res.status).toBe(401);
      expect(accountService.listAccounts).not.toHaveBeenCalled();
    });
  });

  describe('origin not allowed', () => {
    it('should not send any Access-Control-Allow-Origin header and call no service', async () => {
      // Given
      const accountService = makeAccountService();
      const app = makeApp(accountService);

      // When
      const res = await preflight(app, 'https://evil.example.com');

      // Then
      expect(res.headers['access-control-allow-origin']).toBeUndefined();
      for (const method of Object.values(accountService)) expect(method).not.toHaveBeenCalled();
    });

    it('should still reject a real GET without key', async () => {
      // Given
      const accountService = makeAccountService();
      const app = makeApp(accountService);

      // When
      const res = await request(app).get('/accounts').set('Origin', 'https://evil.example.com');

      // Then
      expect(res.status).toBe(401);
      expect(res.headers['access-control-allow-origin']).toBeUndefined();
      expect(accountService.listAccounts).not.toHaveBeenCalled();
    });
  });
});
