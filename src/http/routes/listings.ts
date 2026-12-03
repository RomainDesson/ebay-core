import { Router } from 'express';
import type { EbayServicePort } from './types';

export function listingsRouter(ebayService: EbayServicePort): Router {
  const router = Router();

  // Active listings
  router.get('/api/listings', async (_req, res) => {
    try {
      const listings = await ebayService.getActiveListings();
      res.json(listings);
    } catch (error) {
      res.status(500).json({ error: (error as Error).message });
    }
  });

  return router;
}
