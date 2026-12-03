import express, { type Express } from 'express';
import { type PublicRoute, requireApiKey } from '../middleware/requireApiKey';
import { helmet, limiter } from '../middleware/security';
import { authRouter } from '../routes/auth';
import { listingsRouter } from '../routes/listings';
import { statusRouter } from '../routes/status';
import type { EbayServicePort } from '../routes/types';

export interface AppDependencies {
  ebayService: EbayServicePort;
  apiKey: string;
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
export function createApp({ ebayService, apiKey }: AppDependencies): Express {
  const app = express();

  app.use(helmet());
  app.use(limiter);
  app.use(requireApiKey({ apiKey, publicRoutes: PUBLIC_ROUTES }));
  app.use(express.json());

  app.use(statusRouter(ebayService));
  app.use(listingsRouter(ebayService));
  app.use(authRouter(ebayService));

  return app;
}
