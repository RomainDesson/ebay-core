import crypto from 'node:crypto';
import express, { type Express } from 'express';
import request from 'supertest';
import type { ScopedApiKey } from '../../../config/env';
import { makeTestLogger } from '../../../logging/testLogger';
import type { HttpLogger } from '../../logger';
import { createErrorHandler } from '../errorHandler';
import { type PublicRoute, requireApiKey, type ScopeRoutes } from '.';

const API_KEY = 'test-gateway-api-key-0123456789abcdef';

const READONLY_KEY = 'test-readonly-api-key-0123456789abcd';

const SCOPED_KEY = 'test-scoped-api-key-0123456789abcdef';
const SCOPED_KEY_2 = 'test-scoped-api-key-2-0123456789abcd';

const sha256 = (value: string) => crypto.createHash('sha256').update(value).digest('hex');

const scoped = (key: string, scopes: ScopedApiKey['scopes'], name = 'client'): ScopedApiKey => ({
  name,
  sha256: sha256(key),
  scopes,
});

const SCOPE_ROUTES: ScopeRoutes = {
  'accounts:connect': [
    { method: 'POST', path: '/accounts' },
    { method: 'POST', path: '/accounts/:id/reauth' },
  ],
  'listings:write': [
    { method: 'PATCH', path: '/accounts/:id/listings/:itemId' },
    { method: 'PATCH', path: '/accounts/:id/listings/:itemId/variations/:sku' },
  ],
  'listings:validate': [{ method: 'POST', path: '/accounts/:id/listings/validate' }],
  'messages:send': [{ method: 'POST', path: '/accounts/:id/messages' }],
  'messages:read': [],
};

const PUBLIC: readonly PublicRoute[] = [
  { method: 'GET', path: '/health' },
  { method: 'GET', path: '/open/callback' },
];

/** Small app protected by the middleware, with a few public and protected routes. */
const makeApp = (
  publicRoutes: readonly PublicRoute[] = PUBLIC,
  logger: HttpLogger = makeTestLogger().logger,
  readOnlyApiKey?: string,
  scopedKeys: readonly ScopedApiKey[] = [],
): Express => {
  const app = express();
  app.use(
    requireApiKey({
      apiKey: API_KEY,
      readOnlyApiKey,
      scopedKeys,
      scopeRoutes: SCOPE_ROUTES,
      publicRoutes,
    }),
  );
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
    res.json({ secret: true, fingerprint: res.locals.apiKeyFingerprint });
  });
  app.all('/accounts', (_req, res) => {
    res.json({ connected: true, fingerprint: res.locals.apiKeyFingerprint });
  });
  app.all('/accounts/:id/reauth', (_req, res) => {
    res.json({ reauth: true });
  });
  app.all('/accounts/:id/listings/:itemId', (_req, res) => {
    res.json({ listing: true });
  });
  app.all('/accounts/:id/listings/:itemId/variations/:sku', (_req, res) => {
    res.json({ variation: true });
  });
  app.all('/accounts/:id/listings/:itemId/end', (_req, res) => {
    res.json({ ended: true });
  });
  app.all('/accounts/:id', (_req, res) => {
    res.json({ account: true });
  });
  app.all('/write', (_req, res) => {
    res.json({ written: true, fingerprint: res.locals.apiKeyFingerprint });
  });
  // Same wiring as createApp: the 401 is rendered by the central error handler.
  app.use(createErrorHandler(logger));
  return app;
};

const UNAUTHORIZED_CASES: [string, Record<string, string>][] = [
  ['no Authorization header', {}],
  [
    'a Basic scheme',
    {
      Authorization: `Basic ${Buffer.from(`u:${API_KEY}`).toString('base64')}`,
    },
  ],
  ['the raw key without scheme', { Authorization: API_KEY }],
  ['a wrong key of the same length', { Authorization: `Bearer ${'x'.repeat(API_KEY.length)}` }],
  ['a shorter key', { Authorization: `Bearer ${API_KEY.slice(0, -1)}` }],
  ['a longer key', { Authorization: `Bearer ${API_KEY}0` }],
  ['Bearer without value', { Authorization: 'Bearer' }],
  ['Bearer followed by a space only', { Authorization: 'Bearer ' }],
];

describe('requireApiKey', () => {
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
      expect(res.body).toMatchObject({ secret: true });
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

  describe('read-only key', () => {
    const asReadOnly = { Authorization: `Bearer ${READONLY_KEY}` };
    const makeReadOnlyApp = () => makeApp(PUBLIC, makeTestLogger().logger, READONLY_KEY);

    it.each(['get', 'head'] as const)(
      'should let %s through with the read-only key',
      async (verb) => {
        // Given
        const app = makeReadOnlyApp();
        app.get('/other', (_req, res) => {
          res.json({});
        });

        // When
        const res = await request(app)[verb]('/private').set(asReadOnly);

        // Then
        expect(res.status).toBe(200);
      },
    );

    it.each(['post', 'put', 'patch', 'delete', 'options'] as const)(
      'should answer 403 API_KEY_READ_ONLY to %s with the read-only key',
      async (verb) => {
        // Given
        const app = makeReadOnlyApp();

        // When
        const res = await request(app)[verb]('/write').set(asReadOnly);

        // Then
        expect(res.status).toBe(403);
        if (verb !== 'options') {
          expect(res.body.error.code).toBe('API_KEY_READ_ONLY');
          expect(res.body.error.message.length).toBeGreaterThan(0);
        }
        expect(res.headers['www-authenticate']).toBeUndefined();
        expect(res.body.written).toBeUndefined();
      },
    );

    it('should never reach the handler on a refused write', async () => {
      // Given
      const app = makeReadOnlyApp();
      const handler = jest.fn();
      app.post('/spy', handler);

      // When
      await request(app).post('/spy').set(asReadOnly);

      // Then
      expect(handler).not.toHaveBeenCalled();
    });

    it('should let every method through with the main key', async () => {
      // Given
      const app = makeReadOnlyApp();

      // When
      const res = await request(app).post('/write').set('Authorization', `Bearer ${API_KEY}`);

      // Then
      expect(res.status).toBe(200);
      expect(res.body.written).toBe(true);
    });

    it('should answer 401, not 403, to a write with a wrong key', async () => {
      // Given
      const app = makeReadOnlyApp();

      // When
      const res = await request(app).post('/write').set('Authorization', 'Bearer wrong');

      // Then
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('UNAUTHORIZED');
    });

    it('should set a different fingerprint for each key', async () => {
      // Given
      const app = makeReadOnlyApp();

      // When
      const main = await request(app).get('/private').set('Authorization', `Bearer ${API_KEY}`);
      const readOnly = await request(app).get('/private').set(asReadOnly);

      // Then
      expect(typeof main.body.fingerprint).toBe('string');
      expect(typeof readOnly.body.fingerprint).toBe('string');
      expect(readOnly.body.fingerprint).not.toBe(main.body.fingerprint);
    });

    it('should compare the read-only key with crypto.timingSafeEqual', async () => {
      // Given
      const spy = jest.spyOn(crypto, 'timingSafeEqual');

      // When
      await request(makeReadOnlyApp()).get('/private').set(asReadOnly);

      // Then
      expect(spy).toHaveBeenCalled();
    });

    it('should never log anything', async () => {
      // Given
      const { logger, text } = makeTestLogger();
      const app = makeApp(PUBLIC, logger, READONLY_KEY);

      // When
      await request(app).get('/private').set(asReadOnly);
      await request(app).post('/write').set(asReadOnly);

      // Then
      expect(text()).toBe('');
    });
  });

  describe('scoped keys', () => {
    const bearer = (key: string) => ({ Authorization: `Bearer ${key}` });
    const makeScopedApp = (
      scopes: ScopedApiKey['scopes'],
      logger: HttpLogger = makeTestLogger().logger,
    ) => makeApp(PUBLIC, logger, READONLY_KEY, [scoped(SCOPED_KEY, scopes)]);

    it.each(['get', 'head'] as const)('should let %s through with the read scope', async (verb) => {
      // Given
      const app = makeScopedApp(['read']);

      // When
      const res = await request(app)[verb]('/private').set(bearer(SCOPED_KEY));

      // Then
      expect(res.status).toBe(200);
    });

    it.each(['get', 'head'] as const)(
      'should answer 403 API_KEY_SCOPE_MISSING (requiredScope read) to %s without the read scope',
      async (verb) => {
        // Given
        const app = makeScopedApp(['accounts:connect']);

        // When
        const res = await request(app)[verb]('/private').set(bearer(SCOPED_KEY));

        // Then
        expect(res.status).toBe(403);
        expect(res.headers['www-authenticate']).toBeUndefined();
        if (verb === 'get') {
          expect(res.body.error.code).toBe('API_KEY_SCOPE_MISSING');
          expect(res.body.error.details).toEqual({ requiredScope: 'read' });
          expect(res.body.secret).toBeUndefined();
        }
      },
    );

    it.each([
      ['POST', '/accounts'],
      ['POST', '/accounts/abc/reauth'],
    ])('should let %s %s through with accounts:connect', async (method, path) => {
      // Given
      const app = makeScopedApp(['accounts:connect']);

      // When
      const res = await request(app)[method.toLowerCase() as 'post'](path).set(bearer(SCOPED_KEY));

      // Then
      expect(res.status).toBe(200);
    });

    it.each([
      ['POST', '/accounts'],
      ['POST', '/accounts/abc/reauth'],
    ])(
      'should answer 403 requiredScope accounts:connect to %s %s with read only',
      async (method, path) => {
        // Given
        const app = makeScopedApp(['read']);

        // When
        const res = await request(app)
          [method.toLowerCase() as 'post'](path)
          .set(bearer(SCOPED_KEY));

        // Then
        expect(res.status).toBe(403);
        expect(res.body.error.code).toBe('API_KEY_SCOPE_MISSING');
        expect(res.body.error.details).toEqual({
          requiredScope: 'accounts:connect',
        });
      },
    );

    it.each([
      ['PATCH', '/accounts/abc'],
      ['DELETE', '/accounts/abc'],
      ['POST', '/accounts/'],
      ['POST', '/accounts/abc/reauth/'],
      ['POST', '/accounts/abc/def/reauth'],
      ['PUT', '/accounts'],
      ['POST', '/write'],
    ])(
      'should answer 403 requiredScope null to %s %s, reserved to the main key',
      async (method, path) => {
        // Given
        const app = makeScopedApp(['read', 'accounts:connect']);

        // When
        const res = await request(app)
          [method.toLowerCase() as 'post'](path)
          .set(bearer(SCOPED_KEY));

        // Then
        expect(res.status).toBe(403);
        expect(res.body.error.code).toBe('API_KEY_SCOPE_MISSING');
        expect(res.body.error.details).toEqual({ requiredScope: null });
        expect(res.body.written).toBeUndefined();
      },
    );

    it.each([
      ['PATCH', '/accounts/abc/listings/123'],
      ['PATCH', '/accounts/abc/listings/123/variations/SKU-1'],
      ['PATCH', '/accounts/a.b%2Fc/listings/1.2/variations/SKU%2F1.x'],
    ])('should let %s %s through with listings:write', async (method, path) => {
      // Given
      const app = makeScopedApp(['listings:write']);

      // When
      const res = await request(app)[method.toLowerCase() as 'patch'](path).set(bearer(SCOPED_KEY));

      // Then
      expect(res.status).toBe(200);
    });

    it.each([
      ['PATCH', '/accounts/abc/listings/123'],
      ['PATCH', '/accounts/abc/listings/123/variations/SKU-1'],
    ])(
      'should answer 403 requiredScope listings:write to %s %s with read only',
      async (method, path) => {
        // Given
        const app = makeScopedApp(['read']);

        // When
        const res = await request(app)
          [method.toLowerCase() as 'patch'](path)
          .set(bearer(SCOPED_KEY));

        // Then
        expect(res.status).toBe(403);
        expect(res.body.error.code).toBe('API_KEY_SCOPE_MISSING');
        expect(res.body.error.details).toEqual({
          requiredScope: 'listings:write',
        });
      },
    );

    it.each([
      ['PUT', '/accounts/abc/listings/123'],
      ['POST', '/accounts/abc/listings/123'],
      ['DELETE', '/accounts/abc/listings/123/variations/SKU-1'],
      ['POST', '/accounts/abc/listings/123/end'],
      ['PATCH', '/accounts/abc/listings/123/end'],
      ['PATCH', '/accounts/abc'],
      ['PATCH', '/accounts/abc/listings/123/'],
      ['PATCH', '/accounts/abc/listings/123/variations/SKU-1/'],
      ['PATCH', '/accounts/abc/listings/123/variations/SKU-1/extra'],
    ])(
      'should answer 403 requiredScope null to %s %s with listings:write, reserved to the main key',
      async (method, path) => {
        // Given
        const app = makeScopedApp(['read', 'listings:write']);

        // When
        const res = await request(app)
          [method.toLowerCase() as 'post'](path)
          .set(bearer(SCOPED_KEY));

        // Then
        expect(res.status).toBe(403);
        expect(res.body.error.code).toBe('API_KEY_SCOPE_MISSING');
        expect(res.body.error.details).toEqual({ requiredScope: null });
        expect(res.body.ended).toBeUndefined();
      },
    );

    it('should still answer 401 to an unknown token', async () => {
      // Given
      const app = makeScopedApp(['read', 'accounts:connect']);

      // When
      const res = await request(app).get('/private').set(bearer('unknown-token'));

      // Then
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('UNAUTHORIZED');
      expect(res.headers['www-authenticate']).toBe('Bearer');
    });

    it('should set the fingerprint of the scoped key, distinct from the other keys', async () => {
      // Given
      const app = makeApp(PUBLIC, makeTestLogger().logger, READONLY_KEY, [
        scoped(SCOPED_KEY, ['read']),
        scoped(SCOPED_KEY_2, ['read'], 'other'),
      ]);

      // When
      const get = async (key: string) =>
        (await request(app).get('/private').set(bearer(key))).body.fingerprint;
      const fingerprints = [
        await get(API_KEY),
        await get(READONLY_KEY),
        await get(SCOPED_KEY),
        await get(SCOPED_KEY_2),
      ];

      // Then
      expect(fingerprints[2]).toBe(sha256(SCOPED_KEY).slice(0, 16));
      expect(new Set(fingerprints).size).toBe(4);
    });

    it('should recognise any entry of the list, not only the first', async () => {
      // Given
      const app = makeApp(PUBLIC, makeTestLogger().logger, undefined, [
        scoped(SCOPED_KEY, ['read']),
        scoped(SCOPED_KEY_2, ['accounts:connect'], 'other'),
      ]);

      // When
      const res = await request(app).post('/accounts').set(bearer(SCOPED_KEY_2));

      // Then
      expect(res.status).toBe(200);
    });

    it('should compare scoped keys with crypto.timingSafeEqual on every entry', async () => {
      // Given
      const spy = jest.spyOn(crypto, 'timingSafeEqual');
      spy.mockClear();
      const app = makeApp(PUBLIC, makeTestLogger().logger, undefined, [
        scoped(SCOPED_KEY, ['read']),
        scoped(SCOPED_KEY_2, ['read'], 'other'),
      ]);

      // When
      await request(app).get('/private').set(bearer(SCOPED_KEY));

      // Then
      expect(spy.mock.calls.length).toBeGreaterThanOrEqual(3);
    });

    it('should never log anything', async () => {
      // Given
      const { logger, text } = makeTestLogger();
      const app = makeScopedApp(['read'], logger);

      // When
      await request(app).get('/private').set(bearer(SCOPED_KEY));
      await request(app).post('/write').set(bearer(SCOPED_KEY));

      // Then
      expect(text()).toBe('');
    });
  });

  it('should never log anything', async () => {
    // Given
    const { logger, text } = makeTestLogger();
    const app = makeApp(PUBLIC, logger);

    // When
    await request(app).get('/private');
    await request(app).get('/private').set('Authorization', 'Bearer wrong');
    await request(app).get('/private').set('Authorization', `Bearer ${API_KEY}`);
    await request(app).get('/health');

    // Then
    expect(text()).toBe('');
  });
});
