import type { NextFunction, Request, RequestHandler, Response } from 'express';

/** Forwards rejected promises of an async handler to `next` (Express 4 does not). */
export const asyncHandler =
  (fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>): RequestHandler =>
  (req, res, next) => {
    fn(req, res, next).catch(next);
  };
