import { randomBytes } from 'node:crypto';
import request from 'supertest';
import type { EbayConfig } from '../../config/env';
import { createTokenCipher } from '../../crypto/tokenCipher';
import { createEbayOAuthClient, type EbayHttpRequest } from '../../ebay';
import { toLogSafe } from '../../errors';
import { Prisma } from '../../generated/prisma/client';
import { AccountService } from '../../services/accountService';
import { createOAuthStateSigner } from '../../services/oauthState';
import { PrismaAccountStore } from '../../store/prismaAccountStore';
import type { PrismaTokenStore } from '../../store/prismaTokenStore';
import { createApp } from '.';

const API_KEY = 'test-gateway-api-key-0123456789abcdef';
const ACCOUNT_ID = '00000000-0000-4000-8000-000000000001';
const ACCESS_MARKER = 'MARKER-ACCESS-123';
const REFRESH_MARKER = 'MARKER-REFRESH-456';
const MARKERS = [ACCESS_MARKER, REFRESH_MARKER];

/** What Prisma puts in its messages: the failing call echoed with its arguments. */
const ECHOED_CALL = `Invalid \`prisma.token.upsert()\` invocation:
prisma.token.upsert({ create: { accessToken: "${ACCESS_MARKER}", refreshToken: "${REFRESH_MARKER}" } })`;

const config: EbayConfig = {
  appId: 'TestApp-1234567890',
  certId: 'cert',
  devId: 'dev',
  sandbox: true,
  marketplaceId: 'EBAY_FR',
  ruName: 'Test-RuName',
};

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

let ebayRequest: ReturnType<typeof fakeRequest>;

/** Like a PrismaPromise: lazy, it only rejects once awaited (never an unhandled rejection). */
const lazyRejection = (error: unknown): PromiseLike<never> => ({
  // biome-ignore lint/suspicious/noThenProperty: mimics the lazy PrismaPromise thenable
  then: (onFulfilled, onRejected) => Promise.reject(error).then(onFulfilled, onRejected),
});

/** The account update (nested token upsert) rejects with the given error, as Prisma would. */
const createFakePrisma = (failure: Error) => {
  const fake = {
    account: {
      findUnique: jest.fn().mockResolvedValue({ id: ACCOUNT_ID, label: 'Shop' }),
      findUniqueOrThrow: jest.fn().mockResolvedValue({ id: ACCOUNT_ID }),
      update: jest.fn().mockReturnValue(lazyRejection(failure)),
    },
    token: { findUnique: jest.fn().mockResolvedValue(null) },
  };
  return fake as unknown as ConstructorParameters<typeof PrismaAccountStore>[0] &
    ConstructorParameters<typeof PrismaTokenStore>[0];
};

/** Deep, cycle-safe text dump of a value, including Error message, stack, cause and own props. */
const serialize = (value: unknown, seen = new Set<unknown>()): string => {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return String(value);
  if (typeof value !== 'object' && typeof value !== 'function') return String(value);
  if (seen.has(value)) return '';
  seen.add(value);
  const parts: string[] = [];
  if (value instanceof Error) {
    parts.push(value.name, value.message, String(value.stack), serialize(value.cause, seen));
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    parts.push(key, serialize((value as Record<string, unknown>)[key], seen));
  }
  return parts.join('\n');
};

describe('token leak through Prisma errors (OAuth callback)', () => {
  let consoleSpies: jest.SpyInstance[];

  beforeEach(() => {
    jest.clearAllMocks();
    consoleSpies = (['error', 'log', 'warn'] as const).map((method) =>
      jest.spyOn(console, method).mockImplementation(() => {}),
    );
    ebayRequest = fakeRequest();
    ebayRequest.postForm.mockResolvedValue({
      data: { access_token: ACCESS_MARKER, refresh_token: REFRESH_MARKER, expires_in: 7200 },
    });
    ebayRequest.get.mockResolvedValue({ data: { userId: 'ebay-user-1' } });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const callCallback = async (failure: Error) => {
    const prisma = createFakePrisma(failure);
    const cipher = createTokenCipher(randomBytes(32));
    const accountStore = new PrismaAccountStore(prisma, cipher);
    const stateSigner = createOAuthStateSigner('test-oauth-state-secret-0123456789abcdef');
    const accountService = new AccountService({
      accountStore,
      oauthClient: createEbayOAuthClient(config, ebayRequest),
      ebay: { getSellerIdentity: jest.fn() },
      stateSigner,
      marketplaceId: config.marketplaceId,
    });
    const app = createApp({
      services: {
        accountService,
        listingService: {
          listListings: jest.fn(),
          getListing: jest.fn(),
          updateListing: jest.fn(),
        },
        orderService: { listOrders: jest.fn(), getOrder: jest.fn() },
      },
      http: {
        apiKey: API_KEY,
        rateLimit: { windowMs: 60_000, max: 1000, publicMax: 1000 },
        trustProxy: 0,
        corsOrigins: [],
      },
      logSerializer: toLogSafe,
    });
    return request(app).get(`/auth/ebay/callback?code=abc&state=${stateSigner.sign(ACCOUNT_ID)}`);
  };

  const expectNoMarkerAnywhere = (response: request.Response) => {
    for (const marker of MARKERS) {
      expect(response.text).not.toContain(marker);
    }
    const logged = consoleSpies.flatMap((spy) =>
      spy.mock.calls.flatMap((args: unknown[]) => args.map((arg) => serialize(arg))),
    );
    for (const text of logged) {
      for (const marker of MARKERS) {
        expect(text).not.toContain(marker);
      }
    }
  };

  const expectServerErrorWithoutMarker = (response: request.Response) => {
    expect(response.status).toBeGreaterThanOrEqual(500);
    expect(response.status).toBeLessThan(600);
    expectNoMarkerAnywhere(response);
  };

  it('should leak no token when the save fails with a PrismaClientValidationError', async () => {
    const response = await callCallback(
      new Prisma.PrismaClientValidationError(ECHOED_CALL, { clientVersion: '7.10.1' }),
    );

    expect(ebayRequest.postForm).toHaveBeenCalledTimes(1);
    expectServerErrorWithoutMarker(response);
  });

  it('should leak no token when the save fails with a PrismaClientKnownRequestError P2002', async () => {
    const response = await callCallback(
      new Prisma.PrismaClientKnownRequestError(ECHOED_CALL, {
        code: 'P2002',
        clientVersion: '7.10.1',
        meta: { target: ['accountId'], accessToken: ACCESS_MARKER, refreshToken: REFRESH_MARKER },
      }),
    );

    expect(ebayRequest.postForm).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(409);
    expect(response.text).toContain('EBAY_ACCOUNT_ALREADY_LINKED');
    expectNoMarkerAnywhere(response);
  });
});
