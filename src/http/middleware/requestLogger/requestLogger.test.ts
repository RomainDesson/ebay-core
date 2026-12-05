import express from 'express';
import request from 'supertest';
import { makeTestLogger } from '../../../logging/testLogger';
import { requestLogger } from '.';

const API_KEY = 'REQUEST_LOGGER_API_KEY_MARKER';

const makeApp = () => {
  const testLogger = makeTestLogger();
  const app = express();
  app.use(requestLogger(testLogger.logger));
  app.get('/ok', (_req, res) => {
    res.json({ ok: true });
  });
  app.post('/ok', express.json(), (_req, res) => {
    res.status(201).json({ created: true });
  });
  app.get('/limited', (_req, res) => {
    res.status(429).json({});
  });
  return { app, testLogger };
};

describe('requestLogger', () => {
  it('should log one line per request with method, path, status and duration', async () => {
    // Given
    const { app, testLogger } = makeApp();

    // When
    await request(app).get('/ok');

    // Then
    const lines = testLogger.lines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ msg: 'request', method: 'GET', path: '/ok', status: 200 });
    expect(typeof lines[0]?.durationMs).toBe('number');
    expect(lines[0]?.durationMs as number).toBeGreaterThanOrEqual(0);
  });

  it('should log the path without the query string', async () => {
    // Given
    const { app, testLogger } = makeApp();

    // When
    await request(app).get('/ok?code=QUERY_CODE_MARKER&state=QUERY_STATE_MARKER');

    // Then
    expect(testLogger.lines()[0]?.path).toBe('/ok');
    expect(testLogger.text()).not.toContain('QUERY_CODE_MARKER');
    expect(testLogger.text()).not.toContain('QUERY_STATE_MARKER');
  });

  it('should never log headers nor the body', async () => {
    // Given
    const { app, testLogger } = makeApp();

    // When
    await request(app)
      .post('/ok')
      .set('Authorization', `Bearer ${API_KEY}`)
      .set('Cookie', 'session=COOKIE_MARKER')
      .send({ secret: 'BODY_MARKER' });

    // Then
    expect(testLogger.lines()[0]).toMatchObject({ method: 'POST', status: 201 });
    for (const marker of [API_KEY, 'COOKIE_MARKER', 'BODY_MARKER']) {
      expect(testLogger.text()).not.toContain(marker);
    }
  });

  it.each([
    ['/missing', 404],
    ['/limited', 429],
  ])('should log %s answered with status %i', async (path, status) => {
    // Given
    const { app, testLogger } = makeApp();

    // When
    await request(app).get(path);

    // Then
    expect(testLogger.lines()).toEqual([expect.objectContaining({ path, status })]);
  });
});
