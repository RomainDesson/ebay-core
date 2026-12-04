import { Router } from 'express';
import { AppError } from '../../errors';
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

  router.get(
    '/accounts',
    asyncHandler(async (_req, res) => {
      res.json({ accounts: await accountService.listAccounts() });
    }),
  );

  router.get(
    '/accounts/:id',
    asyncHandler(async (req, res) => {
      res.json(await accountService.getAccount(req.params.id));
    }),
  );

  router.patch(
    '/accounts/:id',
    asyncHandler(async (req, res) => {
      const { label } = req.body as { label?: unknown };
      res.json(await accountService.renameAccount(req.params.id, label));
    }),
  );

  // New authorization URL, e.g. for a NEEDS_REAUTH account.
  router.post(
    '/accounts/:id/reauth',
    asyncHandler(async (req, res) => {
      res.json(await accountService.reauthorizeAccount(req.params.id));
    }),
  );

  router.delete(
    '/accounts/:id',
    asyncHandler(async (req, res) => {
      await accountService.deleteAccount(req.params.id);
      res.json({ id: req.params.id, deleted: true });
    }),
  );

  // Seller identity read from eBay with the account tokens (refreshed if needed).
  router.get(
    '/accounts/:id/me',
    asyncHandler(async (req, res) => {
      res.json(await accountService.getSellerIdentity(req.params.id));
    }),
  );

  // Rebuilt in phase 4 with a normalized format.
  router.get('/accounts/:id/listings', (_req, _res, next) => {
    next(new AppError('NOT_IMPLEMENTED', 'Listings are not available yet'));
  });

  return router;
}
