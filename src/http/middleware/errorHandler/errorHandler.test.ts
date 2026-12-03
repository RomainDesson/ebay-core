import express, { type Express } from 'express';
import request from 'supertest';
import { AppError } from '../../../errors';
import { errorHandler, notFoundHandler } from '.';

/** Minimal app with routes that fail in different ways, wired like createApp. */
const buildApp = (): Express => {
  const app = express();
  app.get('/app-error', () => {
    throw new AppError('VALIDATION_ERROR', 400, 'Bad input');
  });
  app.get('/app-error-5xx', () => {
    throw new AppError('EBAY_API_ERROR', 502, 'eBay is down');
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
    const loggedErrors = errorSpy.mock.calls.flat().filter((arg) => arg instanceof Error);
    expect(loggedErrors.map((e: Error) => e.message)).toContain('secret internal detail');
  });
});

describe('notFoundHandler', () => {
  it('should name the actual method and path in the 404 message', async () => {
    const res = await request(buildApp()).delete('/missing/thing');

    expect(res.status).toBe(404);
    expect(res.body.error.message).toContain('DELETE /missing/thing');
  });
});
