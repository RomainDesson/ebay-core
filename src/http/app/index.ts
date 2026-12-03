import express, { type Express } from 'express';
import type { HttpConfig } from '../../config/env';
import { toLogSafe } from '../../errors';
import { createErrorHandler, notFoundHandler } from '../middleware/errorHandler';
import { type PublicRoute, requireApiKey } from '../middleware/requireApiKey';
import { createRateLimiter, helmet } from '../middleware/security';
import { accountsRouter } from '../routes/accounts';
import { authRouter } from '../routes/auth';
import { listingsRouter } from '../routes/listings';
import { statusRouter } from '../routes/status';
import type { AccountServicePort, EbayServicePort } from '../routes/types';

export interface AppDependencies {
  services: { ebayService: EbayServicePort; accountService: AccountServicePort };
  http: HttpConfig;
  /** Serializer used to log errors >= 500 (defaults to the generic toLogSafe). */
  logSerializer?: (error: unknown) => unknown;
}

/**
 * The only routes reachable without API key. Everything else, including routes added
 * later, requires `Authorization: Bearer <GATEWAY_API_KEY>`.
 */
export const PUBLIC_ROUTES: readonly PublicRoute[] = [
  { method: 'GET', path: '/health' },
  // Called by the browser when eBay redirects back after login.
  { method: 'GET', path: '/auth/ebay/callback' },
];

/** Builds the Express app without listening, so it can be tested with supertest. */
export function createApp({ services, http, logSerializer = toLogSafe }: AppDependencies): Express {
  const { ebayService, accountService } = services;
  const app = express();

  app.use(helmet());
  app.use(createRateLimiter(http.rateLimit));
  app.use(requireApiKey({ apiKey: http.apiKey, publicRoutes: PUBLIC_ROUTES }));
  app.use(express.json());

  app.use(statusRouter(ebayService));
  app.use(listingsRouter(ebayService));
  app.use(authRouter(accountService));
  app.use(accountsRouter(accountService));

  app.use(notFoundHandler);
  app.use(createErrorHandler(logSerializer));

  return app;
}
