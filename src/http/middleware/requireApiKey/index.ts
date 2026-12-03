import { createHash, timingSafeEqual } from 'node:crypto';
import type { RequestHandler, Response } from 'express';

/** A route reachable without API key: method and path must both match exactly. */
export interface PublicRoute {
  method: string;
  path: string;
}

export interface RequireApiKeyOptions {
  apiKey: string;
  publicRoutes: readonly PublicRoute[];
}

const BEARER = /^Bearer +(\S+)$/i;

/** SHA-256 digests always have the same length, so timingSafeEqual never throws or leaks length. */
const digest = (value: string): Buffer => createHash('sha256').update(value).digest();

/**
 * Builds the 401 response. Kept in one place so it can be switched to the unified
 * error format (phase 1 / ticket 03) without touching the middleware logic.
 * Same response whatever the reason (missing, malformed or wrong key).
 */
function sendUnauthorized(res: Response): void {
  res
    .status(401)
    .set('WWW-Authenticate', 'Bearer')
    .json({ error: { code: 'UNAUTHORIZED', message: 'Clé API absente ou invalide' } });
}

/**
 * Requires `Authorization: Bearer <apiKey>` on every route except the explicit public ones.
 * Never logs the received or expected key.
 */
export function requireApiKey({ apiKey, publicRoutes }: RequireApiKeyOptions): RequestHandler {
  const expected = digest(apiKey);

  return (req, res, next) => {
    const isPublic = publicRoutes.some(
      (route) => route.method === req.method && route.path === req.path,
    );
    if (isPublic) {
      next();
      return;
    }

    const token = BEARER.exec(req.get('authorization') ?? '')?.[1];
    if (token !== undefined && timingSafeEqual(digest(token), expected)) {
      next();
      return;
    }

    sendUnauthorized(res);
  };
}
