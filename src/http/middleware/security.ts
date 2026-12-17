import cors from 'cors';
import type { ErrorRequestHandler, Request, RequestHandler, Response } from 'express';
import rateLimit from 'express-rate-limit';
import helmet from 'helmet';
import { AppError } from '../../errors';

export interface RateLimitOptions {
  windowMs: number;
  /** Maximum per API key on authenticated routes, unless the key has its own (`res.locals.apiKeyRateLimitMax`). */
  max: number;
  /** Maximum per client IP on public routes and rejected requests (stricter). */
  publicMax: number;
}

const tooManyRequests: Parameters<typeof rateLimit>[0] = {
  standardHeaders: true,
  legacyHeaders: false,
  handler: (_req, _res, next) => {
    next(new AppError('RATE_LIMITED', 'Too many requests, please try again later'));
  },
};

const hasKey = (res: Response): boolean => res.locals.apiKeyFingerprint !== undefined;

/**
 * Rate limiting in the unified error format (429 RATE_LIMITED). Two independent counters:
 * - `byKey`: authenticated requests, counted per API key fingerprint (mount after requireApiKey);
 * - `byIp`: public routes and 401s, counted per client IP (needs `trust proxy` behind a proxy).
 * `byRejection` is the error-path counterpart: mount it right after requireApiKey so that
 * rejected requests (bruteforce of the key) feed the per-IP counter, and are cut off with 429.
 */
export function createRateLimiters({ windowMs, max, publicMax }: RateLimitOptions): {
  byKey: RequestHandler;
  byIp: RequestHandler;
  byRejection: ErrorRequestHandler;
} {
  const keyLimiter = rateLimit({
    ...tooManyRequests,
    windowMs,
    limit: (_req: Request, res: Response) => res.locals.apiKeyRateLimitMax ?? max,
    skip: (_req: Request, res: Response) => !hasKey(res),
    keyGenerator: (_req: Request, res: Response) => String(res.locals.apiKeyFingerprint),
  });
  const ipLimiter = rateLimit({ ...tooManyRequests, windowMs, limit: publicMax });

  return {
    byKey: keyLimiter,
    byIp: (req, res, next) => (hasKey(res) ? next() : ipLimiter(req, res, next)),
    byRejection: (err, req, res, next) =>
      ipLimiter(req, res, (limitError) => next(limitError ?? err)),
  };
}

/** CORS closed unless the exact origin is listed; never `*`. */
export const createCors = (origins: readonly string[]): RequestHandler =>
  cors({ origin: origins.length === 0 ? false : [...origins] });

export { helmet };
