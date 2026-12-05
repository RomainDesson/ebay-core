import { randomBytes, randomUUID } from 'node:crypto';
import { createTokenCipher } from '../crypto/tokenCipher';
import type { PrismaClient } from '../generated/prisma/client';
import {
  type Account,
  AccountNotConnectableError,
  EbayAccountAlreadyLinkedError,
  EbayAccountMismatchError,
} from './accountStore';
import { PrismaAccountStore } from './prismaAccountStore';
import { createPrismaClient } from './prismaClient';
import { PrismaTokenStore } from './prismaTokenStore';
import { type AccountTokens, UnreadableTokenError } from './tokenStore';

const { assertDisposableDatabase } = require('../../scripts/lib/disposableDatabase.cjs') as {
  assertDisposableDatabase: (
    databaseUrl: string | undefined,
    allowWipe: string | undefined,
  ) => void;
};

const databaseUrl = process.env.INTEGRATION_DATABASE_URL;
// Refuse any non-disposable database before a Prisma client exists (the tests wipe accounts).
assertDisposableDatabase(databaseUrl, process.env.INTEGRATION_ALLOW_WIPE);
if (!databaseUrl)
  throw new Error('INTEGRATION_DATABASE_URL is not set: run `npm run test:integration`');

const SCOPES = ['scope.a', 'scope.b'];

const tokensOf = (name: string): AccountTokens => ({
  accessToken: `access-${name}`,
  accessTokenExpiresAt: new Date('2030-01-01T00:00:00.000Z'),
  refreshToken: `refresh-${name}`,
  refreshTokenExpiresAt: new Date('2031-01-01T00:00:00.000Z'),
});

/** Real stores on a real Prisma client, built from an encryption key. */
class Stores {
  readonly prisma: PrismaClient;
  readonly accounts: PrismaAccountStore;
  readonly tokens: PrismaTokenStore;

  constructor(key: Buffer) {
    const cipher = createTokenCipher(key);
    this.prisma = createPrismaClient(databaseUrl as string);
    this.accounts = new PrismaAccountStore(this.prisma, cipher);
    this.tokens = new PrismaTokenStore(this.prisma, cipher);
  }

  createAccount(label = 'shop'): Promise<Account> {
    return this.accounts.create({ label, marketplaceId: 'EBAY_FR', scopes: SCOPES });
  }

  async createConnected(label: string, ebayUserId: string): Promise<Account> {
    const account = await this.createAccount(label);
    await this.accounts.connect(account.id, {
      tokens: tokensOf(label),
      ebayUserId,
      scopes: SCOPES,
    });
    return account;
  }

  async createNeedsReauth(label: string, ebayUserId: string): Promise<Account> {
    const account = await this.createConnected(label, ebayUserId);
    await this.accounts.markNeedsReauth(account.id);
    return account;
  }

  async statusOf(accountId: string) {
    return (await this.accounts.get(accountId))?.status;
  }
}

describe('store on Postgres', () => {
  const key = randomBytes(32);
  let stores: Stores;

  beforeAll(() => {
    stores = new Stores(key);
  });

  beforeEach(async () => {
    await stores.prisma.account.deleteMany();
  });

  afterAll(async () => {
    await stores.prisma.account.deleteMany();
    await stores.prisma.$disconnect();
  });

  describe('migrations', () => {
    it('should let an account be created and read back on the migrated empty base', async () => {
      // Given
      const created = await stores.createAccount('first');

      // When
      const found = await stores.accounts.get(created.id);

      // Then
      expect(found).toEqual(expect.objectContaining({ label: 'first', status: 'PENDING' }));
      expect(found?.ebayUserId).toBeNull();
      expect(found?.scopes).toEqual(SCOPES);
    });
  });

  describe('connect guard', () => {
    it('should connect a PENDING account with tokens, seller and scopes in one write', async () => {
      // Given
      const account = await stores.createAccount();

      // When
      const connected = await stores.accounts.connect(account.id, {
        tokens: tokensOf('one'),
        ebayUserId: 'seller-1',
        scopes: ['granted.scope'],
      });

      // Then
      expect(connected).toEqual(
        expect.objectContaining({
          status: 'CONNECTED',
          ebayUserId: 'seller-1',
          scopes: ['granted.scope'],
        }),
      );
      expect(await stores.tokens.get(account.id)).toEqual(tokensOf('one'));
    });

    it('should reconnect a NEEDS_REAUTH account with the same seller', async () => {
      // Given
      const account = await stores.createNeedsReauth('one', 'seller-1');

      // When
      const connected = await stores.accounts.connect(account.id, {
        tokens: tokensOf('new'),
        ebayUserId: 'seller-1',
        scopes: SCOPES,
      });

      // Then
      expect(connected?.status).toBe('CONNECTED');
      expect(await stores.tokens.get(account.id)).toEqual(tokensOf('new'));
    });

    it('should refuse a NEEDS_REAUTH account with another seller and write nothing', async () => {
      // Given
      const account = await stores.createNeedsReauth('one', 'seller-1');

      // When
      const attempt = stores.accounts.connect(account.id, {
        tokens: tokensOf('intruder'),
        ebayUserId: 'seller-2',
        scopes: SCOPES,
      });

      // Then
      await expect(attempt).rejects.toBeInstanceOf(EbayAccountMismatchError);
      expect(await stores.tokens.get(account.id)).toEqual(tokensOf('one'));
      expect(await stores.accounts.get(account.id)).toEqual(
        expect.objectContaining({ status: 'NEEDS_REAUTH', ebayUserId: 'seller-1' }),
      );
    });

    it('should refuse a replayed connect on a CONNECTED account and keep its tokens', async () => {
      // Given
      const account = await stores.createConnected('one', 'seller-1');

      // When
      const attempt = stores.accounts.connect(account.id, {
        tokens: tokensOf('replay'),
        ebayUserId: 'seller-1',
        scopes: SCOPES,
      });

      // Then
      await expect(attempt).rejects.toBeInstanceOf(AccountNotConnectableError);
      expect(await stores.tokens.get(account.id)).toEqual(tokensOf('one'));
    });

    it('should return null for a deleted account', async () => {
      // Given
      const account = await stores.createAccount();
      await stores.accounts.delete(account.id);

      // When
      const connected = await stores.accounts.connect(account.id, {
        tokens: tokensOf('late'),
        ebayUserId: 'seller-1',
        scopes: SCOPES,
      });

      // Then
      expect(connected).toBeNull();
      expect(await stores.tokens.get(account.id)).toBeNull();
    });
  });

  describe('unique ebayUserId', () => {
    it('should refuse a seller already linked to another account and write nothing', async () => {
      // Given
      const first = await stores.createConnected('one', 'seller-1');
      const second = await stores.createAccount('two');

      // When
      const attempt = stores.accounts.connect(second.id, {
        tokens: tokensOf('two'),
        ebayUserId: 'seller-1',
        scopes: SCOPES,
      });

      // Then
      await expect(attempt).rejects.toEqual(
        expect.objectContaining({
          name: EbayAccountAlreadyLinkedError.name,
          linkedAccountId: first.id,
        }),
      );
      expect(await stores.accounts.get(second.id)).toEqual(
        expect.objectContaining({ status: 'PENDING', ebayUserId: null }),
      );
      expect(await stores.tokens.get(second.id)).toBeNull();
    });

    it('should let several PENDING accounts coexist without seller', async () => {
      // Given / When
      const accounts = await Promise.all([
        stores.createAccount('a'),
        stores.createAccount('b'),
        stores.createAccount('c'),
      ]);

      // Then
      expect(await stores.accounts.list()).toHaveLength(accounts.length);
    });
  });

  describe('conditional refresh writes', () => {
    it('should replace the tokens when the stored access token is the expected one', async () => {
      // Given
      const account = await stores.createConnected('one', 'seller-1');

      // When
      const written = await stores.tokens.replace(account.id, 'access-one', tokensOf('refreshed'));

      // Then
      expect(written).toBe(true);
      expect(await stores.tokens.get(account.id)).toEqual(tokensOf('refreshed'));
    });

    it('should refuse to replace the tokens when the stored access token differs', async () => {
      // Given
      const account = await stores.createConnected('one', 'seller-1');

      // When
      const written = await stores.tokens.replace(account.id, 'access-stale', tokensOf('late'));

      // Then
      expect(written).toBe(false);
      expect(await stores.tokens.get(account.id)).toEqual(tokensOf('one'));
    });

    it('should mark NEEDS_REAUTH when the observed access token is still the stored one', async () => {
      // Given
      const account = await stores.createConnected('one', 'seller-1');

      // When
      const marked = await stores.accounts.markNeedsReauth(account.id, 'access-one');

      // Then
      expect(marked).toBe(true);
      expect(await stores.statusOf(account.id)).toBe('NEEDS_REAUTH');
    });

    it('should refuse to mark NEEDS_REAUTH when the stored access token changed', async () => {
      // Given
      const account = await stores.createConnected('one', 'seller-1');
      await stores.tokens.replace(account.id, 'access-one', tokensOf('refreshed'));

      // When
      const marked = await stores.accounts.markNeedsReauth(account.id, 'access-one');

      // Then
      expect(marked).toBe(false);
      expect(await stores.statusOf(account.id)).toBe('CONNECTED');
    });

    it('should refuse to mark NEEDS_REAUTH on an account that is not CONNECTED', async () => {
      // Given
      const pending = await stores.createAccount();
      const needsReauth = await stores.createNeedsReauth('one', 'seller-1');

      // When
      const markedPending = await stores.accounts.markNeedsReauth(pending.id);
      const markedAgain = await stores.accounts.markNeedsReauth(needsReauth.id, 'access-one');

      // Then
      expect(markedPending).toBe(false);
      expect(markedAgain).toBe(false);
      expect(await stores.statusOf(pending.id)).toBe('PENDING');
    });

    it('should mark NEEDS_REAUTH without access token as soon as the account is CONNECTED', async () => {
      // Given
      const account = await stores.createConnected('one', 'seller-1');

      // When
      const marked = await stores.accounts.markNeedsReauth(account.id);

      // Then
      expect(marked).toBe(true);
      expect(await stores.statusOf(account.id)).toBe('NEEDS_REAUTH');
    });

    it('should request reauth only when a required scope is missing', async () => {
      // Given
      const missing = await stores.createConnected('one', 'seller-1');
      const complete = await stores.createConnected('two', 'seller-2');

      // When
      const requestedMissing = await stores.accounts.requestReauth(missing.id, [
        'scope.a',
        'scope.new',
      ]);
      const requestedComplete = await stores.accounts.requestReauth(complete.id, ['scope.a']);

      // Then
      expect(requestedMissing).toBe(true);
      expect(requestedComplete).toBe(false);
      expect(await stores.statusOf(missing.id)).toBe('NEEDS_REAUTH');
      expect(await stores.statusOf(complete.id)).toBe('CONNECTED');
    });
  });

  describe('delete', () => {
    it('should delete the account and cascade to its token row', async () => {
      // Given
      const account = await stores.createConnected('one', 'seller-1');
      expect(await stores.prisma.token.count({ where: { accountId: account.id } })).toBe(1);

      // When
      const deleted = await stores.accounts.delete(account.id);

      // Then
      expect(deleted).toBe(true);
      expect(await stores.accounts.get(account.id)).toBeNull();
      expect(await stores.prisma.token.count({ where: { accountId: account.id } })).toBe(0);
      expect(await stores.tokens.get(account.id)).toBeNull();
    });

    it('should return false for an unknown account', async () => {
      // Given
      const unknownId = randomUUID();

      // When
      const deleted = await stores.accounts.delete(unknownId);

      // Then
      expect(deleted).toBe(false);
    });
  });

  describe('restart', () => {
    it('should read and decrypt every account tokens with a new client built from the same key', async () => {
      // Given
      const one = await stores.createConnected('one', 'seller-1');
      const two = await stores.createConnected('two', 'seller-2');
      const restarted = new Stores(key);

      try {
        // When
        const tokensOne = await restarted.tokens.get(one.id);
        const tokensTwo = await restarted.tokens.get(two.id);
        const accountOne = await restarted.accounts.get(one.id);
        const accountTwo = await restarted.accounts.get(two.id);

        // Then
        expect(tokensOne).toEqual(tokensOf('one'));
        expect(tokensTwo).toEqual(tokensOf('two'));
        expect(accountOne).toEqual(
          expect.objectContaining({ status: 'CONNECTED', ebayUserId: 'seller-1', scopes: SCOPES }),
        );
        expect(accountTwo).toEqual(
          expect.objectContaining({ status: 'CONNECTED', ebayUserId: 'seller-2', scopes: SCOPES }),
        );
      } finally {
        await restarted.prisma.$disconnect();
      }
    });

    it('should fail to read the tokens with another key, for those accounts only', async () => {
      // Given
      const one = await stores.createConnected('one', 'seller-1');
      const pending = await stores.createAccount('pending');
      const rekeyed = new Stores(randomBytes(32));

      try {
        // When
        const unreadable = rekeyed.tokens.get(one.id);

        // Then
        await expect(unreadable).rejects.toBeInstanceOf(UnreadableTokenError);
        expect(await rekeyed.tokens.get(pending.id)).toBeNull();
        expect(await rekeyed.accounts.get(pending.id)).toEqual(
          expect.objectContaining({ id: pending.id }),
        );
      } finally {
        await rekeyed.prisma.$disconnect();
      }
    });
  });
});
