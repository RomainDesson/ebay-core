import { type Request, Router } from 'express';
import { asyncHandler } from '../asyncHandler';
import type {
  AccountServicePort,
  FeedbackServicePort,
  ListingServicePort,
  OrderServicePort,
} from './types';

/** The Idempotency-Key header, as sent (validated by the service); undefined when absent. */
const idempotencyKeyOf = (req: Request): string | undefined => req.get('Idempotency-Key');

export function accountsRouter(
  accountService: AccountServicePort,
  listingService: ListingServicePort,
  orderService: OrderServicePort,
  feedbackService: FeedbackServicePort,
): Router {
  const router = Router();
  // Writes match their exact path: a trailing slash finds no route (NOT_FOUND). Reads stay lenient.
  const writes = Router({ strict: true });

  // Creates a PENDING account; the seller then opens `authUrl` to connect it.
  writes.post(
    '/accounts',
    asyncHandler(async (req, res) => {
      // express.json() always leaves an object (or array) in req.body.
      const { label, returnUrl } = req.body as { label?: unknown; returnUrl?: unknown };
      // 200, not 201: statuses are only set by the error handler (architecture.test.ts).
      res.json(await accountService.createAccount(label, returnUrl));
    }),
  );

  router.get(
    '/accounts',
    asyncHandler(async (req, res) => {
      res.json(await accountService.listAccounts(req.query));
    }),
  );

  router.get(
    '/accounts/:id',
    asyncHandler(async (req, res) => {
      res.json(await accountService.getAccount(req.params.id));
    }),
  );

  writes.patch(
    '/accounts/:id',
    asyncHandler(async (req, res) => {
      const { label } = req.body as { label?: unknown };
      res.json(await accountService.renameAccount(req.params.id, label));
    }),
  );

  // New authorization URL: PENDING or NEEDS_REAUTH account, or CONNECTED one lacking a scope.
  writes.post(
    '/accounts/:id/reauth',
    asyncHandler(async (req, res) => {
      const { returnUrl } = req.body as { returnUrl?: unknown };
      res.json(await accountService.reauthorizeAccount(req.params.id, returnUrl));
    }),
  );

  writes.delete(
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

  // Active listings, one page: ?status=active&page=&pageSize= (validated by the service).
  router.get(
    '/accounts/:id/listings',
    asyncHandler(async (req, res) => {
      res.json(await listingService.listListings(req.params.id, req.query));
    }),
  );

  // One listing of the seller, active or ended, with its content: ?include=compatibilities,details.
  router.get(
    '/accounts/:id/listings/:itemId',
    asyncHandler(async (req, res) => {
      res.json(await listingService.getListing(req.params.id, req.params.itemId, req.query));
    }),
  );

  // Changes the price and/or quantity of a listing: { "price"?, "quantityAvailable"? }; never replayed.
  // Optional Idempotency-Key header (same for the variation and shipping writes below).
  writes.patch(
    '/accounts/:id/listings/:itemId',
    asyncHandler(async (req, res) => {
      const { id, itemId } = req.params;
      res.json(await listingService.updateListing(id, itemId, req.body, idempotencyKeyOf(req)));
    }),
  );

  // Changes the price and/or quantity of one variation, by SKU: same body; never replayed.
  writes.patch(
    '/accounts/:id/listings/:itemId/variations/:sku',
    asyncHandler(async (req, res) => {
      const { id, itemId, sku } = req.params;
      res.json(
        await listingService.updateVariation(id, itemId, sku, req.body, idempotencyKeyOf(req)),
      );
    }),
  );

  // Ends a listing early: { "reason"? }; an already ended listing answers 200 without any write.
  writes.post(
    '/accounts/:id/listings/:itemId/end',
    asyncHandler(async (req, res) => {
      res.json(await listingService.endListing(req.params.id, req.params.itemId, req.body));
    }),
  );

  // eBay checks a listing before its creation, for the account :id; nothing is published. Never replayed.
  writes.post(
    '/accounts/:id/listings/validate',
    asyncHandler(async (req, res) => {
      res.json(await listingService.validateListing(req.params.id, req.body));
    }),
  );

  // Seller orders, one page: ?status=&since=|modifiedSince=&include=&page=&pageSize= (validated by the service).
  router.get(
    '/accounts/:id/orders',
    asyncHandler(async (req, res) => {
      res.json(await orderService.listOrders(req.params.id, req.query));
    }),
  );

  // Feedback received by the seller, one page: ?type=&since=&page=&pageSize= (validated by the service).
  router.get(
    '/accounts/:id/feedback',
    asyncHandler(async (req, res) => {
      res.json(await feedbackService.listFeedback(req.params.id, req.query));
    }),
  );

  // One order of the seller, with the shipping address (only the detail exposes it).
  router.get(
    '/accounts/:id/orders/:orderId',
    asyncHandler(async (req, res) => {
      res.json(await orderService.getOrder(req.params.id, req.params.orderId));
    }),
  );

  // Ships the whole order with a tracking number: { carrier, trackingNumber, shippedAt? }.
  // 200, not 201: statuses are only set by the error handler (architecture.test.ts).
  writes.post(
    '/accounts/:id/orders/:orderId/shipping',
    asyncHandler(async (req, res) => {
      const { id, orderId } = req.params;
      res.json(await orderService.shipOrder(id, orderId, req.body, idempotencyKeyOf(req)));
    }),
  );

  // Sends a message to the buyer of an order: { orderId, text }; mandatory Idempotency-Key, never replayed.
  writes.post(
    '/accounts/:id/messages',
    asyncHandler(async (req, res) => {
      res.json(await orderService.sendMessage(req.params.id, req.body, idempotencyKeyOf(req)));
    }),
  );

  router.use(writes);
  return router;
}
