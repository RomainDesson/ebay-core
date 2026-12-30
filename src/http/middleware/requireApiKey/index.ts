import { createHash, timingSafeEqual } from 'node:crypto';
import type { RequestHandler } from 'express';
import type { ApiKeyScope, ScopedApiKey } from '../../../config/env';
import { AppError } from '../../../errors';

/** A route reachable without API key: method and path must both match exactly. */
export interface PublicRoute {
  method: string;
  path: string;
}

/** A route opened by a scope: method exact, path in Express form (`:param` = one segment). */
export type ScopedRoute = { method: string; path: string };

/** Routes of each scope but `read` (which opens the other GET and HEAD). Every scope must declare its routes. */
export type ScopeRoutes = Record<Exclude<ApiKeyScope, 'read'>, readonly ScopedRoute[]>;

export interface RequireApiKeyOptions {
  apiKey: string;
  /** Optional second key: GET and HEAD only, except the reads that have their own scope. */
  readOnlyApiKey?: string;
  /** Keys that open the routes of their scopes only (SHA-256 fingerprints). */
  scopedKeys: readonly ScopedApiKey[];
  scopeRoutes: ScopeRoutes;
  publicRoutes: readonly PublicRoute[];
}

const READ_METHODS = new Set(['GET', 'HEAD']);

const BEARER = /^Bearer +(\S+)$/i;

/** SHA-256 digests always have the same length, so timingSafeEqual never throws or leaks length. */
const digest = (value: string): Buffer => createHash('sha256').update(value).digest();

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** `/accounts/:id/reauth` → /^\/accounts\/[^/]+\/reauth$/ (exact, no trailing slash). */
const pathPattern = (path: string): RegExp =>
  new RegExp(
    `^${path
      .split('/')
      .map((segment) => (segment.startsWith(':') ? '[^/]+' : escapeRegExp(segment)))
      .join('/')}$`,
  );

/** What the key of the request opens: everything (main key), or the routes of these scopes. */
type KeyAccess = 'all' | ReadonlySet<ApiKeyScope>;

const READ_ONLY_ACCESS: KeyAccess = new Set<ApiKeyScope>(['read']);

/** API_KEY_SCOPE_MISSING unless the key opens `scope`; null: a route of the main key only. */
const scopeError = (access: KeyAccess, scope: ApiKeyScope | null): AppError | undefined =>
  access === 'all' || (scope !== null && access.has(scope))
    ? undefined
    : new AppError('API_KEY_SCOPE_MISSING', 'This API key lacks the scope required by this route', {
        details: { requiredScope: scope },
      });

/**
 * Checks `scope` on the route itself, whatever path led to it. Needs requireApiKey before it:
 * without the access it sets, this throws (500), never lets the request through.
 */
export const requireScope =
  (scope: ApiKeyScope): RequestHandler =>
  (_req, res, next) =>
    next(scopeError(res.locals.apiKeyAccess as KeyAccess, scope));

type CompiledScopedKey = {
  digest: Buffer;
  scopes: ReadonlySet<ApiKeyScope>;
  rateLimitMax?: number;
};

/**
 * Requires `Authorization: Bearer <key>` on every route except the explicit public ones.
 * The main key opens everything, the read-only key GET and HEAD (but not the reads that have
 * their own scope), a scoped key the routes of its scopes. Never logs the received or expected
 * key. Must be mounted before the routes and the errorHandler.
 */
export function requireApiKey({
  apiKey,
  readOnlyApiKey,
  scopedKeys,
  scopeRoutes,
  publicRoutes,
}: RequireApiKeyOptions): RequestHandler {
  const expected = digest(apiKey);
  const expectedReadOnly = readOnlyApiKey === undefined ? undefined : digest(readOnlyApiKey);
  const scoped: CompiledScopedKey[] = scopedKeys.map((key) => ({
    digest: Buffer.from(key.sha256, 'hex'),
    scopes: new Set(key.scopes),
    rateLimitMax: key.rateLimitMax,
  }));
  const routesByScope = (
    Object.entries(scopeRoutes) as [ApiKeyScope, readonly ScopedRoute[]][]
  ).flatMap(([scope, routes]) =>
    routes.map((route) => ({ scope, method: route.method, pattern: pathPattern(route.path) })),
  );

  /** The scope declaring this route, else `read` for GET/HEAD, else null (main key only). */
  const requiredScope = (method: string, path: string): ApiKeyScope | null => {
    // Express answers HEAD with the GET route.
    const routeMethod = method === 'HEAD' ? 'GET' : method;
    const declared = routesByScope.find(
      (route) => route.method === routeMethod && route.pattern.test(path),
    );
    return declared?.scope ?? (READ_METHODS.has(method) ? 'read' : null);
  };

  /** Scans every entry (no early exit) and compares in constant time. */
  const findScopedKey = (received: Buffer): CompiledScopedKey | undefined => {
    let found: CompiledScopedKey | undefined;
    for (const key of scoped) {
      if (timingSafeEqual(received, key.digest) && found === undefined) found = key;
    }
    return found;
  };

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
    if (received !== undefined) {
      const isMain = timingSafeEqual(received, expected);
      const isReadOnly =
        expectedReadOnly !== undefined && timingSafeEqual(received, expectedReadOnly);
      const scopedKey = findScopedKey(received);
      if (isMain || isReadOnly || scopedKey !== undefined) {
        // Rate limiting counts by fingerprint, never by the raw key: one counter per key.
        res.locals.apiKeyFingerprint = received.toString('hex').slice(0, 16);
        // Own limit of a scoped key, read by the per-key limiter (absent → the common max).
        res.locals.apiKeyRateLimitMax = scopedKey?.rateLimitMax;
        const access: KeyAccess = isMain ? 'all' : (scopedKey?.scopes ?? READ_ONLY_ACCESS);
        res.locals.apiKeyAccess = access;
        next(
          isReadOnly && !READ_METHODS.has(req.method)
            ? new AppError('API_KEY_READ_ONLY', 'This API key is read-only: GET and HEAD only')
            : scopeError(access, requiredScope(req.method, req.path)),
        );
        return;
      }
    }

    // Same error whatever the reason (missing, malformed or wrong key): reveal nothing.
    // Rendered by the central error handler (401 from HTTP_STATUS_BY_CODE), which does not log 4xx (the key never reaches logs).
    res.set('WWW-Authenticate', 'Bearer');
    next(new AppError('UNAUTHORIZED', 'Missing or invalid API key'));
  };
}
