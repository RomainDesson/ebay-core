import { randomBytes } from 'node:crypto';
import request from 'supertest';
import { createTokenCipher } from '../../crypto/tokenCipher';
import { createEbayOAuthClient, type EbayHttpRequest } from '../../ebay';
import { toLogSafe } from '../../errors';
import { Prisma } from '../../generated/prisma/client';
import { makeTestLogger } from '../../logging/testLogger';
import { AccountService } from '../../services/accountService';
import { createOAuthStateSigner } from '../../services/oauthState';
import { PrismaAccountStore } from '../../store/prismaAccountStore';
import { EBAY_CONFIG } from '../../testing/fixtures';
import { createApp } from '.';

const ACCOUNT_ID = '11111111-2222-4333-8444-555555555555';
const config = EBAY_CONFIG;

/** Fake HTTP layer under ebay-api: nothing reaches eBay. */
const fakeRequest = () => {
  const request = {
    instance: {},
    get: jest.fn().mockRejectedValue(new Error('unexpected get')),
    post: jest.fn().mockRejectedValue(new Error('unexpected post')),
    postForm: jest.fn().mockRejectedValue(new Error('unexpected postForm')),
    put: jest.fn().mockRejectedValue(new Error('unexpected put')),
    delete: jest.fn().mockRejectedValue(new Error('unexpected delete')),
  };
  return request as typeof request & EbayHttpRequest;
};

interface Row {
  id: string;
  label: string;
  status: string;
  ebayUserId: string | null;
  marketplaceId: string;
  scopes: string[];
  createdAt: Date;
  token: Record<string, unknown> | null;
}

/** In-memory account table honouring the `OR` filter of `update` (with `NOT` `hasEvery`) like Postgres. */
const createStatefulPrisma = () => {
  const row: Row = {
    id: ACCOUNT_ID,
    label: 'Shop',
    status: 'PENDING',
    ebayUserId: null,
    marketplaceId: 'EBAY_FR',
    scopes: [],
    createdAt: new Date(),
    token: null,
  };
  const prisma = {
    account: {
      findUnique: jest.fn(async () => ({ ...row })),
      update: jest.fn(
        async ({
          where,
          data,
        }: {
          where: {
            id: string;
            OR: {
              status: string;
              ebayUserId?: string | null;
              NOT?: { scopes: { hasEvery: string[] } };
            }[];
          };
          data: {
            status: string;
            ebayUserId: string;
            scopes: string[];
            token: { upsert: { update: Record<string, unknown> } };
          };
        }) => {
          const matches = where.OR.some(
            (clause) =>
              clause.status === row.status &&
              (clause.ebayUserId === undefined || clause.ebayUserId === row.ebayUserId) &&
              !clause.NOT?.scopes.hasEvery.every((scope) => row.scopes.includes(scope)),
          );
          if (where.id !== row.id || !matches) {
            throw new Prisma.PrismaClientKnownRequestError('No record was found for an update.', {
              code: 'P2025',
              clientVersion: '7.10.1',
            });
          }
          row.status = data.status;
          row.ebayUserId = data.ebayUserId;
          row.scopes = data.scopes;
          row.token = data.token.upsert.update;
          return { ...row };
        },
      ),
    },
  };
  return { row, prisma: prisma as unknown as ConstructorParameters<typeof PrismaAccountStore>[0] };
};

describe('OAuth state replay', () => {
  it.each([
    ['another seller', 'attacker-ebay-user'],
    ['the same seller', 'victim-ebay-user'],
  ])(
    'should refuse a second callback with the same state by %s and write nothing',
    async (_label, replaySeller) => {
      const ebayRequest = fakeRequest();
      ebayRequest.postForm
        .mockResolvedValueOnce({
          data: {
            access_token: 'victim-access',
            refresh_token: 'victim-refresh',
            expires_in: 7200,
          },
        })
        .mockResolvedValueOnce({
          data: {
            access_token: 'attacker-access',
            refresh_token: 'attacker-ref',
            expires_in: 7200,
          },
        });
      ebayRequest.get
        .mockResolvedValueOnce({ data: { userId: 'victim-ebay-user' } })
        .mockResolvedValueOnce({ data: { userId: replaySeller } });
      const { row, prisma } = createStatefulPrisma();
      const stateSigner = createOAuthStateSigner('test-oauth-state-secret-0123456789abcdef');
      const accountService = new AccountService({
        returnUrls: [],
        accountStore: new PrismaAccountStore(prisma, createTokenCipher(randomBytes(32))),
        oauthClient: createEbayOAuthClient(config, ebayRequest),
        ebay: { getSellerIdentity: jest.fn() },
        stateSigner,
        marketplaceId: 'EBAY_FR',
      });
      const app = createApp({
        services: {
          accountService,
          listingService: {
            listListings: jest.fn(),
            getListing: jest.fn(),
            updateListing: jest.fn(),
            updateVariation: jest.fn(),
            endListing: jest.fn(),
            validateListing: jest.fn(),
          },
          orderService: {
            listOrders: jest.fn(),
            getOrder: jest.fn(),
            shipOrder: jest.fn(),
            sendMessage: jest.fn(),
            listConversations: jest.fn(),
            getConversation: jest.fn(),
          },
          feedbackService: { listFeedback: jest.fn() },
        },
        http: {
          apiKey: 'test-gateway-api-key-0123456789abcdef',
          rateLimit: { windowMs: 60_000, max: 1000, publicMax: 1000 },
          trustProxy: 0,
          corsOrigins: [],
          scopedApiKeys: [],
        },
        logSerializer: toLogSafe,
        logger: makeTestLogger().logger,
      });
      const state = stateSigner.sign(ACCOUNT_ID);

      const first = await request(app).get(`/auth/ebay/callback?code=victim&state=${state}`);
      const tokenAfterFirst = row.token;
      const scopesAfterFirst = row.scopes;
      const replay = await request(app).get(`/auth/ebay/callback?code=attacker&state=${state}`);

      expect(first.status).toBe(200);
      expect(replay.status).toBe(409);
      expect(replay.type).toBe('text/html');
      expect(replay.text).toContain('ACCOUNT_ALREADY_CONNECTED');
      expect(replay.text).not.toContain('attacker');
      expect(row.status).toBe('CONNECTED');
      expect(row.ebayUserId).toBe('victim-ebay-user');
      expect(row.token).toBe(tokenAfterFirst);
      expect(row.scopes).toBe(scopesAfterFirst);
      expect(row.token).toMatchObject({ accessToken: 'victim-access' });
    },
  );
});
