import express, { type Express } from 'express';
import { errorHandler, notFoundHandler } from '../middleware/errorHandler';
import { type PublicRoute, requireApiKey } from '../middleware/requireApiKey';
import {
  createRateLimiter,
  DEFAULT_RATE_LIMIT,
  helmet,
  type RateLimitOptions,
} from '../middleware/security';
import { authRouter } from '../routes/auth';
import { listingsRouter } from '../routes/listings';
import { statusRouter } from '../routes/status';
import type { EbayServicePort } from '../routes/types';

export interface AppDependencies {
  ebayService: EbayServicePort;
  apiKey: string;
  rateLimit?: RateLimitOptions;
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
export function createApp({
  ebayService,
  apiKey,
  rateLimit = DEFAULT_RATE_LIMIT,
}: AppDependencies): Express {
  const app = express();

  app.use(helmet());
  app.use(createRateLimiter(rateLimit));
  app.use(requireApiKey({ apiKey, publicRoutes: PUBLIC_ROUTES }));
  app.use(express.json());

  app.use(statusRouter(ebayService));
  app.use(listingsRouter(ebayService));
  app.use(authRouter(ebayService));

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
