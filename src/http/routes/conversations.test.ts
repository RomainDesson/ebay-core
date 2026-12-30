import { createHash } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { API_KEY_SCOPES, type ApiKeyScope } from '../../config/env';
import { toLogSafe } from '../../errors';
import { makeTestLogger } from '../../logging/testLogger';
import { createErrorHandler } from '../middleware/errorHandler';
import { requireApiKey, type ScopeRoutes } from '../middleware/requireApiKey';
import { conversationsRouter } from './conversations';
import type { OrderServicePort } from './types';

const API_KEY = 'router-test-gateway-api-key-0123456789';
const READONLY_KEY = 'router-test-readonly-api-key-012345678';
const keyOf = (scope: ApiKeyScope) => `router-test-scoped-key-${scope}-0123456789`;

const PATHS = [
  '/accounts/acc-1/conversations',
  '/accounts/acc-1/conversations/1000000000001',
] as const;

/**
 * A first check too permissive on purpose: it declares the conversation routes for `opened`, so
 * that key passes it and only the router's own check is left (`read` and read-only pass anyway).
 */
const permissiveRoutes = (opened: ApiKeyScope): ScopeRoutes => {
  const none: ScopeRoutes = {
    'accounts:connect': [],
    'listings:write': [],
    'listings:validate': [],
    'messages:send': [],
    'messages:read': [],
  };
  if (opened === 'read') return none;
  return {
    ...none,
    [opened]: [
      { method: 'GET', path: '/accounts/:id/conversations' },
      { method: 'GET', path: '/accounts/:id/conversations/:conversationId' },
    ],
  };
};

/** The conversations router alone, or behind a permissive API key check. */
class ConversationsRouterPage {
  readonly listConversations = jest.fn().mockResolvedValue({});
  readonly getConversation = jest.fn().mockResolvedValue({});
  private readonly app = express();

  /** `opened`: the scope the API key check lets through; absent: no API key check at all. */
  constructor(opened?: ApiKeyScope) {
    if (opened) {
      this.app.use(
        requireApiKey({
          apiKey: API_KEY,
          readOnlyApiKey: READONLY_KEY,
          scopedKeys: API_KEY_SCOPES.map((scope) => ({
            name: scope.replace(':', '-'),
            sha256: createHash('sha256').update(keyOf(scope)).digest('hex'),
            scopes: [scope],
          })),
          scopeRoutes: permissiveRoutes(opened),
          publicRoutes: [],
        }),
      );
    }
    this.app.use(
      conversationsRouter({
        listConversations: this.listConversations,
        getConversation: this.getConversation,
      } as unknown as OrderServicePort),
    );
    this.app.use(createErrorHandler(makeTestLogger().logger, toLogSafe));
  }

  get(path: string, key: string) {
    return request(this.app).get(path).set('Authorization', `Bearer ${key}`);
  }

  head(path: string, key: string) {
    return request(this.app).head(path).set('Authorization', `Bearer ${key}`);
  }

  serviceCalls(): unknown[] {
    return [...this.listConversations.mock.calls, ...this.getConversation.mock.calls];
  }
}

describe('conversationsRouter scope check', () => {
  describe.each(PATHS)('on %s', (path) => {
    it('should open nothing without the API key check in front', async () => {
      // Given
      const page = new ConversationsRouterPage();

      // When
      const get = await page.get(path, API_KEY);
      const head = await page.head(path, API_KEY);

      // Then
      expect(get.status).toBe(500);
      expect(head.status).toBe(500);
      expect(page.serviceCalls()).toEqual([]);
    });

    it.each<[string, string, ApiKeyScope]>([
      ['the main key', API_KEY, 'read'],
      ['messages:read', keyOf('messages:read'), 'messages:read'],
    ])('should open to %s', async (_name, key, opened) => {
      // Given
      const page = new ConversationsRouterPage(opened);

      // When
      const res = await page.get(path, key);

      // Then
      expect(res.status).toBe(200);
      expect(page.serviceCalls()).toHaveLength(1);
    });

    it.each<[string, string, ApiKeyScope]>([
      ['the read-only key', READONLY_KEY, 'read'],
      ...API_KEY_SCOPES.filter((scope) => scope !== 'messages:read').map(
        (scope): [string, string, ApiKeyScope] => [scope, keyOf(scope), scope],
      ),
    ])('should stay closed to %s by itself', async (_name, key, opened) => {
      // Given
      const page = new ConversationsRouterPage(opened);

      // When
      const get = await page.get(path, key);
      const head = await page.head(path, key);

      // Then
      expect(get.status).toBe(403);
      expect(get.body.error).toMatchObject({
        code: 'API_KEY_SCOPE_MISSING',
        details: { requiredScope: 'messages:read' },
      });
      expect(head.status).toBe(403);
      expect(page.serviceCalls()).toEqual([]);
    });
  });
});
