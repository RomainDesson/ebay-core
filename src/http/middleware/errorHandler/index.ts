import type { ErrorRequestHandler, RequestHandler } from 'express';
import { AppError, toAppError, toLogSafe } from '../../../errors';
import { HTTP_STATUS_BY_CODE } from '../../errorStatus';
import type { HttpLogger } from '../../logger';
import { HTML_ERRORS, renderHtmlPage } from '../../pages/htmlPage';
import { OAUTH_RETURN, type OAuthReturnTarget, oauthReturnLocation } from '../../pages/oauthReturn';

interface ClientRequestError {
  type?: unknown;
  status?: unknown;
  statusCode?: unknown;
  expose?: unknown;
}

/** 4xx errors raised by the body parser (they carry `status`/`statusCode` and `expose`). */
const fromClientRequestError = (error: unknown): AppError | undefined => {
  if (typeof error !== 'object' || error === null) return undefined;
  const { type, status, statusCode, expose } = error as ClientRequestError;
  const httpStatus = typeof status === 'number' ? status : statusCode;
  if (expose !== true || typeof httpStatus !== 'number' || httpStatus < 400 || httpStatus >= 500) {
    return undefined;
  }
  if (type === 'entity.parse.failed') {
    return new AppError('INVALID_JSON', 'Request body is not valid JSON', { cause: error });
  }
  if (httpStatus === 413) {
    return new AppError('PAYLOAD_TOO_LARGE', 'Request body is too large', { cause: error });
  }
  if (httpStatus === 415) {
    return new AppError('UNSUPPORTED_MEDIA_TYPE', 'Unsupported request body encoding', {
      cause: error,
    });
  }
  return new AppError('BAD_REQUEST', 'Bad request', { cause: error });
};

/**
 * Renders every error as `{ error: { code, message, details? } }` with the status from
 * HTTP_STATUS_BY_CODE. Errors >= 500 are logged through `serialize`, never as raw objects.
 * Only exception: routes opened in a browser (OAuth callback, `res.locals[HTML_ERRORS]`) get the
 * same code and message as a small HTML page, or a 303 to the client's return URL with the code.
 */
export const createErrorHandler =
  (logger: HttpLogger, serialize: (error: unknown) => unknown = toLogSafe): ErrorRequestHandler =>
  (error, req, res, next) => {
    if (res.headersSent) {
      next(error);
      return;
    }

    const appError = fromClientRequestError(error) ?? toAppError(error);
    const status = HTTP_STATUS_BY_CODE[appError.code];
    if (status >= 500) {
      logger.error(
        { method: req.method, path: req.path, error: serialize(error) },
        'request failed',
      );
    }
    // OAuth callback with a verified return URL: send the browser back with the code only.
    const target = res.locals?.[OAUTH_RETURN] as OAuthReturnTarget | undefined;
    if (target !== undefined) {
      res.redirect(303, oauthReturnLocation(target, { result: 'error', code: appError.code }));
      return;
    }
    if (res.locals?.[HTML_ERRORS] === true) {
      res
        .status(status)
        .type('html')
        .send(
          renderHtmlPage({
            title: 'eBay account connection failed',
            message: `${appError.message} (${appError.code})`,
          }),
        );
      return;
    }
    res.status(status).json({
      error: {
        code: appError.code,
        message: appError.message,
        ...(appError.details === undefined ? {} : { details: appError.details }),
      },
    });
  };

export const notFoundHandler: RequestHandler = (req, _res, next) => {
  next(new AppError('NOT_FOUND', `Route not found: ${req.method} ${req.path}`));
};
