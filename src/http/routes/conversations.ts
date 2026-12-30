import { type RequestHandler, Router } from 'express';
import { asyncHandler } from '../asyncHandler';
import { requireScope } from '../middleware/requireApiKey';
import type { OrderServicePort } from './types';

const CONVERSATIONS_PATH = /\/conversations(\/|$)/i;

/** Private messages are never cached. Mounted before the API key check: its 401 and 403 count too. */
export const noStoreConversations: RequestHandler = (req, res, next) => {
  if (CONVERSATIONS_PATH.test(req.path)) res.set('Cache-Control', 'no-store');
  next();
};

/**
 * Private messages, for the main key and `messages:read` only. Exact paths (no trailing slash,
 * case-sensitive), and each route checks the scope itself: whatever path led here, `read` and the
 * read-only key are refused.
 */
export function conversationsRouter(orderService: OrderServicePort): Router {
  const router = Router({ strict: true, caseSensitive: true });
  const messagesRead = requireScope('messages:read');

  // Conversations with buyers, one page: ?since=&page=&pageSize= (validated by the service).
  router.get(
    '/accounts/:id/conversations',
    messagesRead,
    asyncHandler(async (req, res) => {
      res.json(await orderService.listConversations(req.params.id, req.query));
    }),
  );

  // Every message of one conversation, oldest first.
  router.get(
    '/accounts/:id/conversations/:conversationId',
    messagesRead,
    asyncHandler(async (req, res) => {
      res.json(await orderService.getConversation(req.params.id, req.params.conversationId));
    }),
  );

  return router;
}
