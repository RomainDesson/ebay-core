import express, { type Express } from 'express';
import type { HttpConfig } from '../../config/env';
import type { HttpLogger } from '../logger';
import { createErrorHandler, notFoundHandler } from '../middleware/errorHandler';
import { requestLogger } from '../middleware/requestLogger';
import { type PublicRoute, requireApiKey, type ScopeRoutes } from '../middleware/requireApiKey';
import { createCors, createRateLimiters, helmet } from '../middleware/security';
import { accountsRouter } from '../routes/accounts';
import { authRouter } from '../routes/auth';
import { conversationsRouter, noStoreConversations } from '../routes/conversations';
import { healthRouter } from '../routes/health';
import type {
  AccountServicePort,
  FeedbackServicePort,
  ListingServicePort,
  OrderServicePort,
} from '../routes/types';

export interface AppDependencies {
  services: {
    accountService: AccountServicePort;
    listingService: ListingServicePort;
    orderService: OrderServicePort;
    feedbackService: FeedbackServicePort;
  };
  http: HttpConfig;
  logger: HttpLogger;
  /** Serializer used to log errors >= 500, with each source's redactors (required: no default). */
  logSerializer: (error: unknown) => unknown;
}

/**
 * The only routes reachable without API key. Everything else, including routes added
 * later, requires `Authorization: Bearer <GATEWAY_API_KEY>`.
 */
export const PUBLIC_ROUTES: readonly PublicRoute[] = [
  // Probe route (Docker HEALTHCHECK, hosts): GET, plus HEAD which Express answers via the GET handler.
  { method: 'GET', path: '/health' },
  { method: 'HEAD', path: '/health' },
  // Called by the browser when eBay redirects back after login.
  { method: 'GET', path: '/auth/ebay/callback' },
];

/**
 * Routes opened by each scope of a scoped key. `read` opens GET and HEAD, except the reads listed
 * here: those need their own scope, for the read-only key too. A write listed nowhere stays closed to every scoped key: only the main key reaches it.
 */
export const SCOPE_ROUTES: ScopeRoutes = {
  'accounts:connect': [
    { method: 'POST', path: '/accounts' },
    { method: 'POST', path: '/accounts/:id/reauth' },
  ],
  'listings:write': [
    { method: 'PATCH', path: '/accounts/:id/listings/:itemId' },
    { method: 'PATCH', path: '/accounts/:id/listings/:itemId/variations/:sku' },
  ],
  'listings:validate': [{ method: 'POST', path: '/accounts/:id/listings/validate' }],
  'messages:send': [{ method: 'POST', path: '/accounts/:id/messages' }],
  // Private messages: each of these routes also checks the scope itself (conversationsRouter).
  'messages:read': [
    { method: 'GET', path: '/accounts/:id/conversations' },
    { method: 'GET', path: '/accounts/:id/conversations/:conversationId' },
  ],
};

const JSON_BODY_LIMIT = '100kb';

/** Builds the Express app without listening, so it can be tested with supertest. */
export function createApp({ services, http, logger, logSerializer }: AppDependencies): Express {
  const { accountService, listingService, orderService, feedbackService } = services;
  const app = express();

  app.disable('x-powered-by');
  // Behind a proxy, req.ip must be the client's (X-Forwarded-For); 0 by default (no proxy).
  app.set('trust proxy', http.trustProxy);

  const limiters = createRateLimiters(http.rateLimit);
  // First, so that rejected requests (401, 429) are logged too.
  app.use(requestLogger(logger));
  app.use(helmet());
  app.use(noStoreConversations);
  app.use(createCors(http.corsOrigins));
  app.use(
    requireApiKey({
      apiKey: http.apiKey,
      readOnlyApiKey: http.readOnlyApiKey,
      scopedKeys: http.scopedApiKeys,
      scopeRoutes: SCOPE_ROUTES,
      publicRoutes: PUBLIC_ROUTES,
    }),
  );
  // Before the limiters: a probe every few seconds must never hit the per-IP limit.
  app.use(healthRouter());
  app.use(limiters.byRejection);
  app.use(limiters.byKey);
  app.use(limiters.byIp);
  app.use(express.json({ limit: JSON_BODY_LIMIT }));

  app.use(authRouter(accountService));
  app.use(conversationsRouter(orderService));
  app.use(accountsRouter(accountService, listingService, orderService, feedbackService));

  app.use(notFoundHandler);
  app.use(createErrorHandler(logger, logSerializer));

  return app;
}
