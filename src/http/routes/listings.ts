import { Router } from 'express';
import { asyncHandler } from '../asyncHandler';
import type { EbayServicePort } from './types';

export function listingsRouter(ebayService: EbayServicePort): Router {
  const router = Router();

  // Active listings
  router.get(
    '/api/listings',
    asyncHandler(async (_req, res) => {
      res.json(await ebayService.getActiveListings());
    }),
  );

  return router;
}
