import express, { type Express } from 'express';
import { errorHandler, notFoundHandler } from '../middleware/errorHandler';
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
  rateLimit?: RateLimitOptions;
}

/** Builds the Express app without listening, so it can be tested with supertest. */
export function createApp({
  ebayService,
  rateLimit = DEFAULT_RATE_LIMIT,
}: AppDependencies): Express {
  const app = express();

  app.use(helmet());
  app.use(createRateLimiter(rateLimit));
  app.use(express.json());

  app.use(statusRouter(ebayService));
  app.use(listingsRouter(ebayService));
  app.use(authRouter(ebayService));

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
