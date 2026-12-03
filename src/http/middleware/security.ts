import rateLimit from 'express-rate-limit';
import helmet from 'helmet';
import { AppError } from '../../errors';

export interface RateLimitOptions {
  windowMs: number;
  max: number;
}

/** One limiter per app, answering in the unified error format. */
export const createRateLimiter = ({ windowMs, max }: RateLimitOptions) =>
  rateLimit({
    windowMs,
    limit: max,
    handler: (_req, _res, next) => {
      next(new AppError('RATE_LIMITED', 'Too many requests, please try again later'));
    },
  });

export { helmet };
