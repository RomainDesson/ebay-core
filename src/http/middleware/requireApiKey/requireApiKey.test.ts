import crypto from 'node:crypto';
import express, { type Express } from 'express';
import request from 'supertest';
import { createErrorHandler } from '../errorHandler';
import { type PublicRoute, requireApiKey } from '.';

const API_KEY = 'test-gateway-api-key-0123456789abcdef';

const PUBLIC: readonly PublicRoute[] = [
  { method: 'GET', path: '/health' },
  { method: 'GET', path: '/open/callback' },
];

/** Small app protected by the middleware, with a few public and protected routes. */
const makeApp = (publicRoutes: readonly PublicRoute[] = PUBLIC): Express => {
  const app = express();
  app.use(requireApiKey({ apiKey: API_KEY, publicRoutes }));
  app.get('/health', (_req, res) => {
    res.json({ status: 'ok' });
  });
  app.post('/health', (_req, res) => {
    res.json({ posted: true });
  });
  app.get('/open/callback', (_req, res) => {
    res.json({ callback: true });
  });
  app.get('/private', (_req, res) => {
    res.json({ secret: true });
  });
  // Same wiring as createApp: the 401 is rendered by the central error handler.
  app.use(createErrorHandler());
  return app;
};

const UNAUTHORIZED_CASES: [string, Record<string, string>][] = [
  ['no Authorization header', {}],
  ['a Basic scheme', { Authorization: `Basic ${Buffer.from(`u:${API_KEY}`).toString('base64')}` }],
  ['the raw key without scheme', { Authorization: API_KEY }],
  ['a wrong key of the same length', { Authorization: `Bearer ${'x'.repeat(API_KEY.length)}` }],
  ['a shorter key', { Authorization: `Bearer ${API_KEY.slice(0, -1)}` }],
  ['a longer key', { Authorization: `Bearer ${API_KEY}0` }],
  ['Bearer without value', { Authorization: 'Bearer' }],
  ['Bearer followed by a space only', { Authorization: 'Bearer ' }],
];

describe('requireApiKey', () => {
  let consoleSpies: jest.SpyInstance[];

  beforeEach(() => {
    consoleSpies = (['log', 'warn', 'error', 'info'] as const).map((method) =>
      jest.spyOn(console, method).mockImplementation(() => {}),
    );
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('protected routes', () => {
    it.each(UNAUTHORIZED_CASES)('should return 401 with %s', async (_label, headers) => {
      const res = await request(makeApp()).get('/private').set(headers);

      expect(res.status).toBe(401);
      expect(res.headers['www-authenticate']).toBe('Bearer');
      expect(res.body).toEqual({
        error: { code: 'UNAUTHORIZED', message: expect.any(String) },
      });
      expect(res.body.error.message.length).toBeGreaterThan(0);
      expect(res.body.secret).toBeUndefined();
    });

    it('should return a strictly identical response for every rejection reason', async () => {
      const responses = await Promise.all(
        UNAUTHORIZED_CASES.map(([, headers]) => request(makeApp()).get('/private').set(headers)),
      );

      const shapes = responses.map((res) => ({
        status: res.status,
        body: res.body,
        wwwAuthenticate: res.headers['www-authenticate'],
      }));
      expect(shapes[0].status).toBe(401);
      for (const shape of shapes) {
        expect(shape).toEqual(shapes[0]);
      }
    });

    it('should call next() with the right key', async () => {
      const res = await request(makeApp())
        .get('/private')
        .set('Authorization', `Bearer ${API_KEY}`);

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ secret: true });
    });

    it('should accept the Bearer scheme case-insensitively', async () => {
      for (const scheme of ['bearer', 'BEARER', 'BeArEr']) {
        const res = await request(makeApp())
          .get('/private')
          .set('Authorization', `${scheme} ${API_KEY}`);

        expect(res.status).toBe(200);
      }
    });

    it('should compare keys with crypto.timingSafeEqual', async () => {
      const spy = jest.spyOn(crypto, 'timingSafeEqual');

      await request(makeApp()).get('/private').set('Authorization', `Bearer ${API_KEY}`);

      expect(spy).toHaveBeenCalled();
    });

    it('should protect unknown routes', async () => {
      const res = await request(makeApp()).get('/does-not-exist');

      expect(res.status).toBe(401);
    });

    it('should let an authorized request reach a 404 on unknown routes', async () => {
      const res = await request(makeApp())
        .get('/does-not-exist')
        .set('Authorization', `Bearer ${API_KEY}`);

      expect(res.status).toBe(404);
    });
  });

  describe('public routes', () => {
    it.each(PUBLIC.map((route) => route.path))(
      'should let GET %s through without a key',
      async (path) => {
        const res = await request(makeApp()).get(path);

        expect(res.status).toBe(200);
      },
    );

    it('should let a public route through even with a wrong key', async () => {
      const res = await request(makeApp()).get('/health').set('Authorization', 'Bearer nope');

      expect(res.status).toBe(200);
    });

    it('should ignore the query string when matching a public route', async () => {
      const res = await request(makeApp()).get('/open/callback?code=xyz');

      expect(res.status).toBe(200);
    });

    it('should protect a public path called with another method', async () => {
      const res = await request(makeApp()).post('/health');

      expect(res.status).toBe(401);
      expect(res.body.posted).toBeUndefined();
    });

    it('should only match the exact public path', async () => {
      const app = makeApp();
      app.get('/health/details', (_req, res) => {
        res.json({ details: true });
      });
      app.get('/healthz', (_req, res) => {
        res.json({ z: true });
      });

      expect((await request(app).get('/health/details')).status).toBe(401);
      expect((await request(app).get('/healthz')).status).toBe(401);
    });

    it('should protect everything when there is no public route', async () => {
      const res = await request(makeApp([])).get('/health');

      expect(res.status).toBe(401);
    });
  });

  it('should never log anything', async () => {
    const app = makeApp();

    await request(app).get('/private');
    await request(app).get('/private').set('Authorization', 'Bearer wrong');
    await request(app).get('/private').set('Authorization', `Bearer ${API_KEY}`);
    await request(app).get('/health');

    for (const spy of consoleSpies) {
      expect(spy).not.toHaveBeenCalled();
    }
  });
});
