import type { RequestHandler } from 'express';
import type { HttpLogger } from '../../logger';

/**
 * Logs one line per request when the response is sent: method, path (no query string, which
 * carries the OAuth `code` and `state`), status and duration. Never headers nor body.
 */
export const requestLogger =
  (logger: HttpLogger): RequestHandler =>
  (req, res, next) => {
    const startedAt = process.hrtime.bigint();
    const { method, path } = req;
    res.on('finish', () => {
      const durationMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
      logger.info({ method, path, status: res.statusCode, durationMs }, 'request');
    });
    next();
  };
