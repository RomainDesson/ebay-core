import { randomBytes } from 'node:crypto';
import axios from 'axios';
import request from 'supertest';
import type { EbayConfig } from '../../config/env';
import { createTokenCipher } from '../../crypto/tokenCipher';
import { createApp } from '../../http/app';
import { HTTP_STATUS_BY_CODE } from '../../http/errorStatus';
import type { AccountServicePort } from '../../http/routes/types';
import { PrismaTokenStore } from '../../store/prismaTokenStore';
import { EbayService } from '.';

const ACCOUNT_A = 'aaaaaaaa-0000-4000-8000-000000000001';
const ACCOUNT_B = 'bbbbbbbb-0000-4000-8000-000000000002';

const config: EbayConfig = {
  appId: 'TestApp-1234567890',
  certId: 'cert',
  devId: 'dev',
  sandbox: true,
  marketplaceId: 'EBAY_FR',
  ruName: 'Test-RuName',
};

/** Flips the first byte of the ciphertext part of a v1 payload. */
const alterCiphertext = (payload: string): string => {
  const parts = payload.split(':');
  const bytes = Buffer.from(parts[3], 'base64');
  bytes[0] ^= 0xff;
  parts[3] = bytes.toString('base64');
  return parts.join(':');
};

const row = (accountId: string, refreshTokenEncrypted: string) => ({
  accountId,
  accessToken: `access-${accountId}`,
  accessTokenExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
  refreshTokenEncrypted,
  refreshTokenExpiresAt: null,
  updatedAt: new Date(),
});

const API_KEY = 'test-gateway-api-key-0123456789abcdef';
const AUTH = { Authorization: `Bearer ${API_KEY}` };

const createAccountStore = () => ({
  ensureDefaultAccount: jest.fn(),
  setStatus: jest.fn().mockResolvedValue(undefined),
});

describe('an account whose stored token cannot be decrypted', () => {
  let unhandled: unknown[];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };

  beforeEach(() => {
    jest.clearAllMocks();
    unhandled = [];
    process.on('unhandledRejection', onUnhandled);
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(axios, 'get').mockRejectedValue(new Error('unexpected axios.get'));
    jest.spyOn(axios, 'post').mockRejectedValue(new Error('unexpected axios.post'));
  });

  afterEach(() => {
    process.off('unhandledRejection', onUnhandled);
    jest.restoreAllMocks();
  });

  /** Real store and cipher; account A's row is unreadable, account B's row is valid. */
  const setUp = (unreadablePayloadForA: (key: Buffer) => string) => {
    const key = randomBytes(32);
    const cipher = createTokenCipher(key);
    const rows: Record<string, ReturnType<typeof row>> = {
      [ACCOUNT_A]: row(ACCOUNT_A, unreadablePayloadForA(key)),
      [ACCOUNT_B]: row(ACCOUNT_B, cipher.encrypt('refresh-B', ACCOUNT_B)),
    };
    const findUnique = jest.fn(
      async ({ where }: { where: { accountId: string } }) => rows[where.accountId] ?? null,
    );
    const prisma = {
      token: { findUnique, upsert: jest.fn().mockResolvedValue({}) },
    } as unknown as ConstructorParameters<typeof PrismaTokenStore>[0];
    const tokenStore = new PrismaTokenStore(prisma, cipher);
    const accountStore = createAccountStore();

    const serviceA = new EbayService(config, { tokenStore, accountStore, accountId: ACCOUNT_A });
    const serviceB = new EbayService(config, { tokenStore, accountStore, accountId: ACCOUNT_B });

    return { serviceA, serviceB, findUnique };
  };

  describe.each<[string, (key: Buffer) => string]>([
    [
      'encrypted with another key',
      () => createTokenCipher(randomBytes(32)).encrypt('refresh-A', ACCOUNT_A),
    ],
    [
      'with an altered payload',
      (key) => alterCiphertext(createTokenCipher(key).encrypt('refresh-A', ACCOUNT_A)),
    ],
    [
      'encrypted for another account',
      (key) => createTokenCipher(key).encrypt('refresh-A', ACCOUNT_B),
    ],
  ])('when the token of account A was %s', (_label, unreadablePayloadForA) => {
    it('should construct both services without reading the store', async () => {
      let built!: ReturnType<typeof setUp>;

      expect(() => {
        built = setUp(unreadablePayloadForA);
      }).not.toThrow();
      await new Promise((resolve) => setImmediate(resolve));

      expect(built.findUnique).not.toHaveBeenCalled();
      expect(unhandled).toEqual([]);
    });

    it('should answer EBAY_AUTH_REQUIRED on the listings and keep /health up', async () => {
      const { serviceA } = setUp(unreadablePayloadForA);
      const app = createApp({
        services: { ebayService: serviceA, accountService: {} as AccountServicePort },
        http: {
          apiKey: API_KEY,
          rateLimit: { windowMs: 60_000, max: 1000, publicMax: 1000 },
          trustProxy: 1,
          corsOrigins: [],
        },
      });

      const listings = await request(app).get('/api/listings').set(AUTH);
      const health = await request(app).get('/health');

      expect(listings.status).toBe(HTTP_STATUS_BY_CODE.EBAY_AUTH_REQUIRED);
      expect(listings.body.error.code).toBe('EBAY_AUTH_REQUIRED');
      expect(health.status).toBe(200);
      expect(axios.get).not.toHaveBeenCalled();
      expect(unhandled).toEqual([]);
    });

    it('should still give account B its access token', async () => {
      const { serviceA, serviceB } = setUp(unreadablePayloadForA);
      await serviceA.ensureValidToken().catch(() => undefined);

      await expect(serviceB.ensureValidToken()).resolves.toBe(`access-${ACCOUNT_B}`);
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    });
  });
});
