import { inspect } from 'node:util';
import { AxiosError, AxiosHeaders, type InternalAxiosRequestConfig } from 'axios';
import express, { type Express } from 'express';
import request from 'supertest';
import { AppError, fromEbayError } from '../../../errors';
import { errorHandler, notFoundHandler } from '.';

const SECRETS = [
  'SECRET_ACCESS_MARKER',
  'SECRET_BASIC_MARKER',
  'SECRET_REFRESH_MARKER',
  'SECRET_BODY_MARKER',
  'SECRET_QUERY_MARKER',
];

/** Real AxiosError carrying secrets in headers, request body, raw request, query and response body. */
const secretAxiosError = (status: number): AxiosError => {
  const config = {
    method: 'post',
    url: 'https://api.ebay.com/identity/v1/oauth2/token?token=SECRET_QUERY_MARKER',
    headers: new AxiosHeaders({
      Authorization: 'Bearer SECRET_ACCESS_MARKER',
      'X-Basic': 'Basic SECRET_BASIC_MARKER',
    }),
    data: 'grant_type=refresh_token&refresh_token=SECRET_REFRESH_MARKER',
  } as InternalAxiosRequestConfig;
  const req = { _header: 'POST /token\r\nAuthorization: Bearer SECRET_ACCESS_MARKER' };
  return new AxiosError(
    `Request failed with status code ${status}`,
    'ERR_BAD_RESPONSE',
    config,
    req,
    {
      status,
      statusText: 'Server Error',
      headers: { 'set-cookie': ['SECRET_BODY_MARKER'] },
      config,
      request: req,
      data: { errors: [{ message: 'SECRET_BODY_MARKER' }] },
    },
  );
};

/** Minimal app with routes that fail in different ways, wired like createApp. */
const buildApp = (): Express => {
  const app = express();
  app.get('/app-error', () => {
    throw new AppError('VALIDATION_ERROR', 400, 'Bad input');
  });
  app.get('/app-error-5xx', () => {
    throw new AppError('EBAY_API_ERROR', 502, 'eBay is down');
  });
  app.get('/ebay-api-failure', () => {
    throw fromEbayError(secretAxiosError(500));
  });
  app.get('/raw-axios', () => {
    throw secretAxiosError(503);
  });
  app.get('/crash', () => {
    throw new Error('secret internal detail');
  });
  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
};

describe('errorHandler', () => {
  let errorSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('should not log 4xx errors', async () => {
    await request(buildApp()).get('/app-error');

    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('should log AppErrors with a 5xx status', async () => {
    const res = await request(buildApp()).get('/app-error-5xx');

    expect(res.status).toBe(502);
    expect(res.body).toEqual({ error: { code: 'EBAY_API_ERROR', message: 'eBay is down' } });
    expect(errorSpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ code: 'EBAY_API_ERROR' }),
    );
  });

  it('should hide unexpected errors behind a generic 500 INTERNAL_ERROR', async () => {
    const res = await request(buildApp()).get('/crash');

    expect(res.status).toBe(500);
    expect(res.body).toEqual({
      error: { code: 'INTERNAL_ERROR', message: 'Internal server error' },
    });
    expect(res.text).not.toContain('secret internal detail');
    expect(res.text).not.toMatch(/at .*\(.*:\d+:\d+\)/);
  });

  it('should log unexpected errors with the original error', async () => {
    await request(buildApp()).get('/crash');

    expect(errorSpy).toHaveBeenCalled();
    const output = errorSpy.mock.calls
      .flat()
      .map((arg) => inspect(arg, { depth: Infinity }))
      .join('\n');
    expect(output).toContain('secret internal detail');
    // The stack trace is kept for diagnosis (a frame of this test file shows up).
    expect(output).toContain('errorHandler.test.ts');
  });
});

describe('errorHandler logs (no secret leaks)', () => {
  let errorSpy: jest.SpyInstance;

  const loggedText = () =>
    errorSpy.mock.calls
      .flat()
      .map((arg) => inspect(arg, { depth: Infinity }))
      .join('\n');

  beforeEach(() => {
    jest.clearAllMocks();
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('should log a raw AxiosError without its secrets', async () => {
    const res = await request(buildApp()).get('/raw-axios');

    expect(res.status).toBe(500);
    expect(res.body.error.code).toBe('INTERNAL_ERROR');
    const output = loggedText();
    for (const secret of SECRETS) expect(output).not.toContain(secret);
    expect(output).toContain('503');
  });

  it('should not leak secrets in the response body', async () => {
    const res = await request(buildApp()).get('/ebay-api-failure');

    for (const secret of SECRETS) expect(res.text).not.toContain(secret);
  });
});

describe('notFoundHandler', () => {
  it('should name the actual method and path in the 404 message', async () => {
    const res = await request(buildApp()).delete('/missing/thing');

    expect(res.status).toBe(404);
    expect(res.body.error.message).toContain('DELETE /missing/thing');
  });
});
