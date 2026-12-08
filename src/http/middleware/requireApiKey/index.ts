import { createHash, timingSafeEqual } from 'node:crypto';
import type { RequestHandler } from 'express';
import { AppError } from '../../../errors';

/** A route reachable without API key: method and path must both match exactly. */
export interface PublicRoute {
  method: string;
  path: string;
}

export interface RequireApiKeyOptions {
  apiKey: string;
  /** Optional second key that opens GET and HEAD only. */
  readOnlyApiKey?: string;
  publicRoutes: readonly PublicRoute[];
}

const READ_METHODS = new Set(['GET', 'HEAD']);

const BEARER = /^Bearer +(\S+)$/i;

/** SHA-256 digests always have the same length, so timingSafeEqual never throws or leaks length. */
const digest = (value: string): Buffer => createHash('sha256').update(value).digest();

/**
 * Requires `Authorization: Bearer <apiKey>` on every route except the explicit public ones.
 * Never logs the received or expected key. Must be mounted before the routes and the
 * errorHandler.
 */
export function requireApiKey({
  apiKey,
  readOnlyApiKey,
  publicRoutes,
}: RequireApiKeyOptions): RequestHandler {
  const expected = digest(apiKey);
  const expectedReadOnly = readOnlyApiKey === undefined ? undefined : digest(readOnlyApiKey);

  return (req, res, next) => {
    const isPublic = publicRoutes.some(
      (route) => route.method === req.method && route.path === req.path,
    );
    if (isPublic) {
      next();
      return;
    }

    const token = BEARER.exec(req.get('authorization') ?? '')?.[1];
    const received = token === undefined ? undefined : digest(token);
    const isMain = received !== undefined && timingSafeEqual(received, expected);
    const isReadOnly =
      received !== undefined &&
      expectedReadOnly !== undefined &&
      timingSafeEqual(received, expectedReadOnly);
    if (received !== undefined && (isMain || isReadOnly)) {
      // Rate limiting counts by fingerprint, never by the raw key: one counter per key.
      res.locals.apiKeyFingerprint = received.toString('hex').slice(0, 16);
      if (isReadOnly && !READ_METHODS.has(req.method)) {
        next(new AppError('API_KEY_READ_ONLY', 'This API key is read-only: GET and HEAD only'));
        return;
      }
      next();
      return;
    }

    // Same error whatever the reason (missing, malformed or wrong key): reveal nothing.
    // Rendered by the central error handler (401 from HTTP_STATUS_BY_CODE), which does not log 4xx (the key never reaches logs).
    res.set('WWW-Authenticate', 'Bearer');
    next(new AppError('UNAUTHORIZED', 'Missing or invalid API key'));
  };
}
