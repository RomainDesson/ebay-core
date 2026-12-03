import type { ErrorRequestHandler, RequestHandler } from 'express';
import { AppError, toLogSafe } from '../../../errors';

const isJsonParseError = (error: unknown): boolean =>
  typeof error === 'object' &&
  error !== null &&
  (error as { type?: unknown }).type === 'entity.parse.failed';

const toAppError = (error: unknown): AppError => {
  if (error instanceof AppError) return error;
  if (isJsonParseError(error)) {
    return new AppError('INVALID_JSON', 400, 'Request body is not valid JSON', { cause: error });
  }
  return new AppError('INTERNAL_ERROR', 500, 'Internal server error', { cause: error });
};

/** Renders every error as `{ error: { code, message } }`; details of 5xx go to the logs only. */
export const errorHandler: ErrorRequestHandler = (error, req, res, _next) => {
  const appError = toAppError(error);
  if (appError.status >= 500) {
    console.error(`${req.method} ${req.path} failed:`, toLogSafe(error));
  }
  res.status(appError.status).json({ error: { code: appError.code, message: appError.message } });
};

export const notFoundHandler: RequestHandler = (req, _res, next) => {
  next(new AppError('NOT_FOUND', 404, `Route not found: ${req.method} ${req.path}`));
};
