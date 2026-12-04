import { Router } from 'express';
import { asyncHandler } from '../asyncHandler';
import type { AccountServicePort } from './types';

export function accountsRouter(accountService: AccountServicePort): Router {
  const router = Router();

  // Creates a PENDING account; the seller then opens `authUrl` to connect it.
  router.post(
    '/accounts',
    asyncHandler(async (req, res) => {
      // express.json() always leaves an object (or array) in req.body.
      const { label } = req.body as { label?: unknown };
      // 200, not 201: statuses are only set by the error handler (architecture.test.ts).
      res.json(await accountService.createAccount(label));
    }),
  );

  // Seller identity read from eBay with the account tokens (refreshed if needed).
  router.get(
    '/accounts/:id/me',
    asyncHandler(async (req, res) => {
      res.json(await accountService.getSellerIdentity(req.params.id));
    }),
  );

  return router;
}
