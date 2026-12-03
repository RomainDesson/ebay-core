import express, { type Express } from 'express';
import { helmet, limiter } from '../middleware/security';
import { authRouter } from '../routes/auth';
import { listingsRouter } from '../routes/listings';
import { statusRouter } from '../routes/status';
import type { EbayServicePort } from '../routes/types';

export interface AppDependencies {
  ebayService: EbayServicePort;
}

/** Builds the Express app without listening, so it can be tested with supertest. */
export function createApp({ ebayService }: AppDependencies): Express {
  const app = express();

  app.use(helmet());
  app.use(limiter);
  app.use(express.json());

  app.use(statusRouter(ebayService));
  app.use(listingsRouter(ebayService));
  app.use(authRouter(ebayService));

  return app;
}
