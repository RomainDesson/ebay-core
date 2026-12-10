import express, {
  type ErrorRequestHandler,
  type Express,
  type Request,
  type Response,
} from 'express';
import request from 'supertest';
import { AppError, type ErrorCode } from '../../../errors';
import { makeTestLogger } from '../../../logging/testLogger';
import type { HttpLogger } from '../../logger';
import { HTML_ERRORS } from '../../pages/htmlPage';
import { OAUTH_RETURN } from '../../pages/oauthReturn';
import { createErrorHandler, notFoundHandler } from '.';

/** Minimal app throwing `error` on GET /fail, wired like createApp. */
const buildApp = (
  error: unknown,
  serialize?: (e: unknown) => unknown,
  logger: HttpLogger = makeTestLogger().logger,
): Express => {
  const app = express();
  app.get('/fail', () => {
    throw error;
  });
  app.use(notFoundHandler);
  app.use(createErrorHandler(logger, serialize));
  return app;
};

/** Shape of the errors raised by express.json() / body-parser (http-errors). */
const parserError = (type: string, status: number, expose = true) =>
  Object.assign(new Error(`parser: ${type}`), { type, status, statusCode: status, expose });

describe('createErrorHandler', () => {
  let testLogger: ReturnType<typeof makeTestLogger>;
  let app: (error: unknown, serialize?: (e: unknown) => unknown) => Express;

  const loggedText = () => testLogger.text();
  const errorLines = () => testLogger.lines().filter((line) => line.level === 50);

  beforeEach(() => {
    testLogger = makeTestLogger();
    app = (error, serialize) => buildApp(error, serialize, testLogger.logger);
  });

  describe('AppError rendering', () => {
    it.each<[ErrorCode, number]>([
      ['UNAUTHORIZED', 401],
      ['EBAY_AUTH_REQUIRED', 409],
      ['EBAY_AUTH_EXPIRED', 502],
      ['EBAY_RATE_LIMIT', 429],
      ['VALIDATION_ERROR', 400],
      ['INTERNAL_ERROR', 500],
    ])('should render %s with status %i from the status table', async (code, status) => {
      const res = await request(app(new AppError(code, 'Something failed'))).get('/fail');

      expect(res.status).toBe(status);
      expect(res.headers['content-type']).toMatch(/json/);
      expect(res.body).toEqual({ error: { code, message: 'Something failed' } });
    });

    it('should render the details of an AppError', async () => {
      const details = [{ field: 'code', issue: 'required' }];

      const res = await request(
        app(new AppError('VALIDATION_ERROR', 'Invalid input', { details })),
      ).get('/fail');

      expect(res.status).toBe(400);
      expect(res.body).toEqual({
        error: { code: 'VALIDATION_ERROR', message: 'Invalid input', details },
      });
    });
  });

  describe('OAuth return redirect', () => {
    const TARGET = {
      accountId: '11111111-2222-4333-8444-555555555555',
      returnUrl: 'https://app.example.com/connected?tab=ebay',
    };

    /** Same wiring as the callback route: the target is posted in res.locals before the failure. */
    const redirectApp = (error: unknown, { html = false }: { html?: boolean } = {}): Express => {
      const app = express();
      app.get('/fail', (_req, res) => {
        res.locals[OAUTH_RETURN] = TARGET;
        if (html) res.locals[HTML_ERRORS] = true;
        throw error;
      });
      app.use(createErrorHandler(testLogger.logger));
      return app;
    };

    const locationOf = (res: request.Response) => new URL(res.headers.location);

    it('should redirect with 303 to the return URL carrying the account id and the error code', async () => {
      // Given
      const app = redirectApp(new AppError('EBAY_ACCOUNT_MISMATCH', 'Secret message here'));

      // When
      const res = await request(app).get('/fail');

      // Then
      expect(res.status).toBe(303);
      const location = locationOf(res);
      expect(location.origin + location.pathname).toBe('https://app.example.com/connected');
      expect(location.searchParams.get('tab')).toBe('ebay');
      expect(location.searchParams.get('accountId')).toBe(TARGET.accountId);
      expect(location.searchParams.get('result')).toBe('error');
      expect(location.searchParams.get('code')).toBe('EBAY_ACCOUNT_MISMATCH');
    });

    it('should never put the message or the details in the Location', async () => {
      // Given
      const app = redirectApp(
        new AppError('EBAY_ACCOUNT_ALREADY_LINKED', 'Secret message here', {
          details: { accountId: 'LINKED-DETAIL-MARKER' },
        }),
      );

      // When
      const res = await request(app).get('/fail');

      // Then
      expect(res.headers.location).not.toContain('Secret');
      expect(res.headers.location).not.toContain('LINKED-DETAIL-MARKER');
      expect(res.text).not.toContain('LINKED-DETAIL-MARKER');
    });

    it('should use INTERNAL_ERROR for an unknown error and still log it', async () => {
      // Given
      const app = redirectApp(new Error('secret internal detail'));

      // When
      const res = await request(app).get('/fail');

      // Then
      expect(res.status).toBe(303);
      expect(locationOf(res).searchParams.get('code')).toBe('INTERNAL_ERROR');
      expect(res.headers.location).not.toContain('secret');
      expect(errorLines()).toHaveLength(1);
    });

    it('should take priority over the HTML error page', async () => {
      // Given
      const app = redirectApp(new AppError('VALIDATION_ERROR', 'Invalid OAuth state'), {
        html: true,
      });

      // When
      const res = await request(app).get('/fail');

      // Then
      expect(res.status).toBe(303);
      expect(res.headers.location).toContain('code=VALIDATION_ERROR');
      expect(res.headers['content-type']).not.toMatch(/html/);
    });
  });

  describe('body parser errors', () => {
    it.each([
      ['encoding.unsupported', 415, 'UNSUPPORTED_MEDIA_TYPE', 415],
      ['request.aborted', 400, 'BAD_REQUEST', 400],
      ['request.size.invalid', 400, 'BAD_REQUEST', 400],
    ])('should map an exposed %s (%i) to %s / %i', async (type, parserStatus, code, status) => {
      const res = await request(app(parserError(type, parserStatus))).get('/fail');

      expect(res.status).toBe(status);
      expect(res.body.error.code).toBe(code);
      expect(typeof res.body.error.message).toBe('string');
      expect(errorLines()).toEqual([]);
    });

    it('should accept errors only carrying statusCode', async () => {
      const error = Object.assign(new Error('too big'), {
        type: 'entity.too.large',
        statusCode: 413,
        expose: true,
      });

      const res = await request(app(error)).get('/fail');

      expect(res.status).toBe(413);
      expect(res.body.error.code).toBe('PAYLOAD_TOO_LARGE');
    });

    it('should not trust a 4xx error that is not exposed', async () => {
      const res = await request(app(parserError('entity.parse.failed', 400, false))).get('/fail');

      expect(res.status).toBe(500);
      expect(res.body.error.code).toBe('INTERNAL_ERROR');
    });

    it('should not trust an exposed error with a 5xx status', async () => {
      const res = await request(app(parserError('server.failure', 503))).get('/fail');

      expect(res.status).toBe(500);
      expect(res.body.error.code).toBe('INTERNAL_ERROR');
    });
  });

  describe('unexpected errors', () => {
    it('should hide them behind a generic 500 INTERNAL_ERROR', async () => {
      const res = await request(app(new Error('secret internal detail'))).get('/fail');

      expect(res.status).toBe(500);
      expect(res.body).toEqual({
        error: { code: 'INTERNAL_ERROR', message: 'Internal server error' },
      });
      expect(res.text).not.toContain('secret internal detail');
      expect(res.text).not.toMatch(/at .*\(.*:\d+:\d+\)/);
    });

    it('should log them with message and stack', async () => {
      await request(app(new Error('secret internal detail'))).get('/fail');

      const output = loggedText();
      expect(output).toContain('secret internal detail');
      expect(output).toContain('errorHandler.test.ts');
      expect(errorLines()[0]).toMatchObject({
        msg: 'request failed',
        method: 'GET',
        path: '/fail',
      });
    });

    it('should handle thrown non-Error values without logging their content', async () => {
      const res = await request(app({ token: 'SECRET_VALUE_MARKER' })).get('/fail');

      expect(res.status).toBe(500);
      expect(res.body.error.code).toBe('INTERNAL_ERROR');
      expect(loggedText()).not.toContain('SECRET_VALUE_MARKER');
    });
  });

  describe('thrown primitives', () => {
    it('should answer a thrown string with 500 INTERNAL_ERROR without leaking it', async () => {
      const res = await request(app('SECRET_STRING_MARKER')).get('/fail');

      expect(res.status).toBe(500);
      expect(res.body).toEqual({
        error: { code: 'INTERNAL_ERROR', message: 'Internal server error' },
      });
      expect(res.text).not.toContain('SECRET_STRING_MARKER');
      expect(errorLines()).toHaveLength(1);
      expect(loggedText()).not.toContain('SECRET_STRING_MARKER');
    });

    it('should answer a null error with 500 INTERNAL_ERROR', () => {
      const res = {
        headersSent: false,
        status: jest.fn().mockReturnThis(),
        json: jest.fn().mockReturnThis(),
      };
      const next = jest.fn();

      createErrorHandler(testLogger.logger)(
        null,
        { method: 'GET', path: '/x' } as Request,
        res as unknown as Response,
        next,
      );

      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({
        error: { code: 'INTERNAL_ERROR', message: 'Internal server error' },
      });
      expect(next).not.toHaveBeenCalled();
    });
  });

  describe('logging', () => {
    it('should log errors with a status >= 500 through the default serializer (toLogSafe)', async () => {
      const error = Object.assign(new Error('boom'), { password: 'SECRET_PASSWORD_MARKER' });

      await request(app(new AppError('EBAY_API_ERROR', 'eBay down', { cause: error }))).get(
        '/fail',
      );

      const output = loggedText();
      expect(output).toContain('EBAY_API_ERROR');
      expect(output).toContain('boom');
      expect(output).not.toContain('SECRET_PASSWORD_MARKER');
    });

    it('should not log 4xx errors', async () => {
      await request(app(new AppError('VALIDATION_ERROR', 'Bad input'))).get('/fail');
      await request(app(new AppError('EBAY_AUTH_REQUIRED', 'Login'))).get('/fail');

      expect(errorLines()).toEqual([]);
    });

    it('should log through the injected serializer', async () => {
      const error = new AppError('EBAY_API_ERROR', 'eBay down');
      const serialize = jest.fn(() => ({ serialized: 'SERIALIZED_MARKER' }));

      await request(app(error, serialize)).get('/fail');

      expect(serialize).toHaveBeenCalledWith(error);
      expect(errorLines()).toEqual([
        expect.objectContaining({
          msg: 'request failed',
          method: 'GET',
          path: '/fail',
          error: { serialized: 'SERIALIZED_MARKER' },
        }),
      ]);
    });

    it('should never log the raw error object', async () => {
      const error = new Error('boom');

      await request(app(error)).get('/fail');

      expect(errorLines()).toHaveLength(1);
      expect(errorLines()[0]?.error).not.toBe(error);
      expect(errorLines()[0]).not.toHaveProperty('err');
    });
  });

  describe('when the response has already started', () => {
    it('should delegate to next(err) without writing anything', () => {
      const handler = createErrorHandler(testLogger.logger);
      const error = new AppError('INTERNAL_ERROR', 'late failure');
      const res = {
        headersSent: true,
        status: jest.fn().mockReturnThis(),
        json: jest.fn().mockReturnThis(),
        send: jest.fn().mockReturnThis(),
        end: jest.fn(),
      };
      const next = jest.fn();

      handler(error, { method: 'GET', path: '/x' } as Request, res as unknown as Response, next);

      expect(next).toHaveBeenCalledWith(error);
      expect(res.status).not.toHaveBeenCalled();
      expect(res.json).not.toHaveBeenCalled();
      expect(res.send).not.toHaveBeenCalled();
    });

    it('should pass a streamed failure to the next error middleware', async () => {
      // Express only treats 4-parameter functions as error middlewares.
      const seen: unknown[] = [];
      const witness: ErrorRequestHandler = (err, _req, res, _next) => {
        seen.push(err);
        res.end(' [aborted]');
      };
      const failure = new Error('stream broke');
      const app = express();
      app.get('/stream', (_req, res, next) => {
        res.write('partial');
        next(failure);
      });
      app.use(createErrorHandler(testLogger.logger));
      app.use(witness);

      const res = await request(app).get('/stream');

      expect(seen).toHaveLength(1);
      expect(seen[0]).toBe(failure);
      expect(res.text).toBe('partial [aborted]');
    });
  });
});

describe('notFoundHandler', () => {
  it('should answer unknown routes with 404 NOT_FOUND naming method and path', async () => {
    const res = await request(buildApp(new Error('unused'))).delete('/missing/thing');

    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
    expect(res.body.error.message).toContain('DELETE /missing/thing');
  });
});
