import { type ChildProcess, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTokenCipher } from '../crypto/tokenCipher';
import { EBAY_SCOPES, INVENTORY_SCOPE } from '../ebay/scopes';
import type { PrismaClient } from '../generated/prisma/client';
import {
  type Account,
  AccountNotConnectableError,
  EbayAccountAlreadyLinkedError,
  EbayAccountMismatchError,
} from './accountStore';
import { PrismaAccountStore } from './prismaAccountStore';
import { createPrismaClient } from './prismaClient';
import { PrismaIdempotencyStore } from './prismaIdempotencyStore';
import { PrismaTokenStore } from './prismaTokenStore';
import { type AccountTokens, UnreadableTokenError } from './tokenStore';

const databaseUrl = process.env.INTEGRATION_DATABASE_URL;
// The disposable-database guard runs in the Jest globalSetup (the tests wipe accounts).
if (!databaseUrl)
  throw new Error('INTEGRATION_DATABASE_URL is not set: run `npm run test:integration`');

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });

/** The real gateway (`src/index.ts`) in its own Node process, on the test database. */
class GatewayProcess {
  private constructor(
    private readonly child: ChildProcess,
    readonly baseUrl: string,
    readonly apiKey: string,
    private readonly fakeEbayLog: string,
  ) {}

  static async start(key: Buffer): Promise<GatewayProcess> {
    const port = await freePort();
    const apiKey = randomBytes(24).toString('base64');
    const fakeEbayLog = join(mkdtempSync(join(tmpdir(), 'fake-ebay-')), 'calls.log');
    const child = spawn(
      process.execPath,
      ['--require', './scripts/lib/fakeEbay.cjs', '--import', 'tsx', 'src/index.ts'],
      {
        env: {
          ...process.env,
          PORT: String(port),
          DATABASE_URL: databaseUrl,
          GATEWAY_API_KEY: apiKey,
          TOKEN_ENCRYPTION_KEY: key.toString('base64'),
          OAUTH_STATE_SECRET: randomBytes(24).toString('base64'),
          EBAY_SANDBOX: 'true',
          EBAY_APP_ID: 'test-app',
          EBAY_CERT_ID: 'test-cert',
          EBAY_DEV_ID: 'test-dev',
          EBAY_RUNAME: 'test-runame',
          DEBUG: '',
          FAKE_EBAY_LOG: fakeEbayLog,
        },
        stdio: 'ignore',
      },
    );
    const gateway = new GatewayProcess(child, `http://127.0.0.1:${port}`, apiKey, fakeEbayLog);
    for (let i = 0; i < 60; i += 1) {
      if (child.exitCode !== null) throw new Error('The gateway exited before answering');
      try {
        if ((await fetch(`${gateway.baseUrl}/health`)).status === 200) return gateway;
      } catch {
        // not listening yet
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    await gateway.stop().catch(() => undefined);
    throw new Error('The gateway did not answer /health in time');
  }

  async listAccounts(): Promise<{ id: string; status: string }[]> {
    const response = await fetch(`${this.baseUrl}/accounts`, {
      headers: { Authorization: `Bearer ${this.apiKey}` },
    });
    return ((await response.json()) as { items: { id: string; status: string }[] }).items;
  }

  /** Lists the orders of an account: the gateway reads its tokens, then calls the fake eBay. */
  async listOrders(accountId: string): Promise<number> {
    const response = await fetch(`${this.baseUrl}/accounts/${accountId}/orders`, {
      headers: { Authorization: `Bearer ${this.apiKey}` },
    });
    return response.status;
  }

  /** Asks for a new eBay authorization URL. */
  async reauthorize(accountId: string): Promise<{ status: number; authUrl: string }> {
    const response = await fetch(`${this.baseUrl}/accounts/${accountId}/reauth`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.apiKey}` },
    });
    const { authUrl } = (await response.json()) as { authUrl: string };
    return { status: response.status, authUrl };
  }

  /** The browser coming back from eBay after the seller refused. */
  async refuseOnEbay(authUrl: string): Promise<void> {
    const state = new URL(authUrl).searchParams.get('state') ?? '';
    const query = new URLSearchParams({ error: 'access_denied', state });
    await fetch(`${this.baseUrl}/auth/ebay/callback?${query}`);
  }

  /** Authorization headers the fake eBay received, one per call. */
  eBayCalls(): string[] {
    return readFileSync(this.fakeEbayLog, 'utf8').split('\n').filter(Boolean);
  }

  /** SIGTERM, then SIGKILL after the grace period; fails unless it ended by SIGTERM or exit 0. */
  async stop(graceMs = 10000): Promise<void> {
    if (this.child.exitCode !== null || this.child.signalCode !== null) return;
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
      this.child.once('exit', (code, signal) => resolve({ code, signal })),
    );
    this.child.kill('SIGTERM');
    const timer = setTimeout(() => this.child.kill('SIGKILL'), graceMs);
    const { code, signal } = await exited;
    clearTimeout(timer);
    // Killed by SIGTERM is exit status 143 for a shell; exit 0 is a clean exit.
    if (code !== 0 && signal !== 'SIGTERM') {
      throw new Error(`The gateway did not stop on SIGTERM (code ${code}, signal ${signal})`);
    }
  }
}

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
  readonly idempotency: PrismaIdempotencyStore;

  constructor(key: Buffer) {
    const cipher = createTokenCipher(key);
    this.prisma = createPrismaClient(databaseUrl as string);
    this.accounts = new PrismaAccountStore(this.prisma, cipher);
    this.tokens = new PrismaTokenStore(this.prisma, cipher);
    this.idempotency = new PrismaIdempotencyStore(this.prisma);
  }

  createAccount(label = 'shop'): Promise<Account> {
    return this.accounts.create({ label, marketplaceId: 'EBAY_FR', scopes: SCOPES });
  }

  async createConnected(
    label: string,
    ebayUserId: string,
    scopes: string[] = SCOPES,
  ): Promise<Account> {
    const account = await this.createAccount(label);
    await this.accounts.connect(account.id, {
      tokens: tokensOf(label),
      ebayUserId,
      scopes,
      requiredScopes: SCOPES,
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
        requiredScopes: SCOPES,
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
        requiredScopes: SCOPES,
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
        requiredScopes: SCOPES,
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
        requiredScopes: SCOPES,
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
        requiredScopes: SCOPES,
      });

      // Then
      expect(connected).toBeNull();
      expect(await stores.tokens.get(account.id)).toBeNull();
    });
  });

  describe('reconnection of a CONNECTED account lacking a scope', () => {
    const REQUIRED = [...SCOPES, 'scope.new'];
    const reconnection = (name: string, ebayUserId: string) => ({
      tokens: tokensOf(name),
      ebayUserId,
      scopes: REQUIRED,
      requiredScopes: REQUIRED,
    });

    it('should write the new tokens and scopes for the same seller, still CONNECTED', async () => {
      // Given
      const account = await stores.createConnected('one', 'seller-1');

      // When
      const connected = await stores.accounts.connect(account.id, reconnection('new', 'seller-1'));

      // Then
      expect(connected).toEqual(expect.objectContaining({ status: 'CONNECTED', scopes: REQUIRED }));
      expect(await stores.tokens.get(account.id)).toEqual(tokensOf('new'));
    });

    it('should refuse another seller and write nothing', async () => {
      // Given
      const account = await stores.createConnected('one', 'seller-1');

      // When
      const attempt = stores.accounts.connect(account.id, reconnection('intruder', 'seller-2'));

      // Then
      await expect(attempt).rejects.toBeInstanceOf(EbayAccountMismatchError);
      expect(await stores.tokens.get(account.id)).toEqual(tokensOf('one'));
      expect(await stores.accounts.get(account.id)).toEqual(
        expect.objectContaining({ status: 'CONNECTED', ebayUserId: 'seller-1', scopes: SCOPES }),
      );
    });

    it('should keep the reconnected tokens when a refresh started before ends after', async () => {
      // Given
      const account = await stores.createConnected('one', 'seller-1');
      await stores.accounts.connect(account.id, reconnection('new', 'seller-1'));

      // When
      const written = await stores.tokens.replace(account.id, 'access-one', tokensOf('late'));
      const marked = await stores.accounts.markNeedsReauth(account.id, 'access-one');

      // Then
      expect(written).toBe(false);
      expect(marked).toBe(false);
      expect(await stores.tokens.get(account.id)).toEqual(tokensOf('new'));
      expect(await stores.statusOf(account.id)).toBe('CONNECTED');
    });
  });

  describe('reauthorization through the gateway', () => {
    it('should keep serving a CONNECTED account lacking a scope, during and after a refusal on eBay', async () => {
      // Given
      const granted = EBAY_SCOPES.filter((scope) => scope !== INVENTORY_SCOPE);
      const account = await stores.createConnected('one', 'seller-1', granted);
      const gateway = await GatewayProcess.start(key);

      try {
        // When
        const { status, authUrl } = await gateway.reauthorize(account.id);
        const ordersDuring = await gateway.listOrders(account.id);
        await gateway.refuseOnEbay(authUrl);
        const ordersAfter = await gateway.listOrders(account.id);

        // Then
        expect(status).toBe(200);
        expect(ordersDuring).toBe(200);
        expect(ordersAfter).toBe(200);
        expect(await stores.accounts.get(account.id)).toEqual(
          expect.objectContaining({ status: 'CONNECTED', scopes: granted }),
        );
        expect(await stores.tokens.get(account.id)).toEqual(tokensOf('one'));
      } finally {
        await gateway.stop();
      }
    }, 60000);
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
        requiredScopes: SCOPES,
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
  });

  describe('a reconnection against a refresh giving up', () => {
    const REQUIRED = [...SCOPES, 'scope.new'];

    /** Resolves once `count` sessions of this database wait on a lock. */
    const lockWaiters = async (count: number) => {
      const deadline = Date.now() + 10_000;
      for (;;) {
        const [{ waiting }] = await stores.prisma.$queryRaw<{ waiting: number }[]>`
          SELECT count(*)::int AS waiting FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'`;
        if (waiting >= count) return;
        if (Date.now() > deadline) {
          throw new Error(`Expected ${count} sessions waiting on a lock, saw ${waiting}`);
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    };

    /**
     * Marks the account while a reconnection is not committed yet: a third session holds the token
     * row, so `connect` stops after its account update, and the mark queues behind it.
     */
    const markDuringReconnection = async (accountId: string, observed: string | Date) => {
      const blocker = createPrismaClient(databaseUrl as string);
      let release = () => {};
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      let locked = () => {};
      const isLocked = new Promise<void>((resolve) => {
        locked = resolve;
      });
      const holding = blocker.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT 1 FROM "Token" WHERE "accountId" = ${accountId}::uuid FOR UPDATE`;
          locked();
          await released;
        },
        { timeout: 30_000 },
      );
      try {
        await Promise.race([isLocked, holding]);
        const connecting = stores.accounts.connect(accountId, {
          tokens: tokensOf('new'),
          ebayUserId: 'seller-1',
          scopes: REQUIRED,
          requiredScopes: REQUIRED,
        });
        await lockWaiters(1);
        const marking = stores.accounts.markNeedsReauth(accountId, observed);
        await lockWaiters(2);
        release();
        const [, marked] = await Promise.all([connecting, marking]);
        return marked;
      } finally {
        release();
        await holding;
        await blocker.$disconnect();
      }
    };

    /** The version of the token row, as reported by a read that cannot decrypt it. */
    const unreadableVersion = async (accountId: string): Promise<Date> => {
      const rekeyed = new Stores(randomBytes(32));
      try {
        const error: unknown = await rekeyed.tokens.get(accountId).catch((reason) => reason);
        expect(error).toBeInstanceOf(UnreadableTokenError);
        return (error as UnreadableTokenError).tokenUpdatedAt;
      } finally {
        await rekeyed.prisma.$disconnect();
      }
    };

    it('should keep the account CONNECTED when the old refresh answers invalid_grant before the commit', async () => {
      // Given
      const account = await stores.createConnected('one', 'seller-1');

      // When
      const marked = await markDuringReconnection(account.id, 'access-one');

      // Then
      expect(marked).toBe(false);
      expect(await stores.statusOf(account.id)).toBe('CONNECTED');
      expect(await stores.tokens.get(account.id)).toEqual(tokensOf('new'));
    }, 30_000);

    it('should keep the account CONNECTED when the unreadable tokens are replaced before the commit', async () => {
      // Given
      const account = await stores.createConnected('one', 'seller-1');
      const version = await unreadableVersion(account.id);

      // When
      const marked = await markDuringReconnection(account.id, version);

      // Then
      expect(marked).toBe(false);
      expect(await stores.statusOf(account.id)).toBe('CONNECTED');
      expect(await stores.tokens.get(account.id)).toEqual(tokensOf('new'));
    }, 30_000);

    it('should still mark NEEDS_REAUTH when the unreadable tokens did not change', async () => {
      // Given
      const account = await stores.createConnected('one', 'seller-1');
      const version = await unreadableVersion(account.id);

      // When
      const marked = await stores.accounts.markNeedsReauth(account.id, version);

      // Then
      expect(version).toBeInstanceOf(Date);
      expect(marked).toBe(true);
      expect(await stores.statusOf(account.id)).toBe('NEEDS_REAUTH');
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

  describe('idempotency keys', () => {
    const NOW = new Date('2026-12-09T10:00:00Z');
    const reservation = (accountId: string, overrides: Record<string, unknown> = {}) => ({
      accountId,
      key: 'key-1',
      route: 'POST /accounts/x/orders/1/shipping',
      bodyHash: 'hash-1',
      now: NOW,
      expiresAt: new Date(NOW.getTime() + 24 * 60 * 60 * 1000),
      ...overrides,
    });

    it('should reserve a key once when two reservations race', async () => {
      // Given
      const account = await stores.createAccount();

      // When
      const outcomes = await Promise.all([
        stores.idempotency.reserve(reservation(account.id)),
        stores.idempotency.reserve(reservation(account.id)),
      ]);

      // Then
      expect(outcomes.map((o) => o.outcome).sort()).toEqual(['RESERVED', 'TAKEN']);
    });

    it('should answer TAKEN with the stored route, hash and status', async () => {
      // Given
      const account = await stores.createAccount();
      await stores.idempotency.reserve(reservation(account.id));

      // When
      const second = await stores.idempotency.reserve(reservation(account.id));

      // Then
      expect(second).toEqual({
        outcome: 'TAKEN',
        record: {
          route: 'POST /accounts/x/orders/1/shipping',
          bodyHash: 'hash-1',
          status: 'IN_PROGRESS',
        },
      });
    });

    it('should delete an expired key and reserve it again', async () => {
      // Given
      const account = await stores.createAccount();
      await stores.idempotency.reserve(reservation(account.id));
      const later = new Date(NOW.getTime() + 24 * 60 * 60 * 1000);

      // When
      const again = await stores.idempotency.reserve(
        reservation(account.id, {
          now: later,
          expiresAt: new Date(later.getTime() + 24 * 60 * 60 * 1000),
          bodyHash: 'hash-2',
        }),
      );

      // Then
      expect(again).toEqual({ outcome: 'RESERVED' });
      const row = await stores.prisma.idempotencyKey.findUniqueOrThrow({
        where: { accountId_key: { accountId: account.id, key: 'key-1' } },
      });
      expect(row.bodyHash).toBe('hash-2');
    });

    it('should delete the expired keys of the other accounts too', async () => {
      // Given
      const other = await stores.createAccount('other');
      const account = await stores.createAccount('mine');
      await stores.idempotency.reserve(reservation(other.id));
      const later = new Date(NOW.getTime() + 25 * 60 * 60 * 1000);

      // When
      await stores.idempotency.reserve(
        reservation(account.id, {
          now: later,
          expiresAt: new Date(later.getTime() + 24 * 60 * 60 * 1000),
        }),
      );

      // Then
      expect(await stores.prisma.idempotencyKey.count({ where: { accountId: other.id } })).toBe(0);
    });

    it('should answer TAKEN DONE once the key is completed', async () => {
      // Given
      const account = await stores.createAccount();
      await stores.idempotency.reserve(reservation(account.id));
      await stores.idempotency.complete(account.id, 'key-1');

      // When
      const second = await stores.idempotency.reserve(reservation(account.id));

      // Then
      expect(second).toEqual({
        outcome: 'TAKEN',
        record: expect.objectContaining({ status: 'DONE' }),
      });
    });

    it('should reserve a key again once it is released', async () => {
      // Given
      const account = await stores.createAccount();
      await stores.idempotency.reserve(reservation(account.id));
      await stores.idempotency.release(account.id, 'key-1');

      // When
      const second = await stores.idempotency.reserve(reservation(account.id));

      // Then
      expect(second).toEqual({ outcome: 'RESERVED' });
    });

    it('should not release a completed key', async () => {
      // Given
      const account = await stores.createAccount();
      await stores.idempotency.reserve(reservation(account.id));
      await stores.idempotency.complete(account.id, 'key-1');

      // When
      await stores.idempotency.release(account.id, 'key-1');

      // Then
      const second = await stores.idempotency.reserve(reservation(account.id));
      expect(second.outcome).toBe('TAKEN');
    });

    it('should answer ACCOUNT_NOT_FOUND for an unknown account', async () => {
      // When
      const outcome = await stores.idempotency.reserve(reservation(randomUUID()));

      // Then
      expect(outcome).toEqual({ outcome: 'ACCOUNT_NOT_FOUND' });
    });

    it('should delete the keys of a deleted account', async () => {
      // Given
      const account = await stores.createAccount();
      await stores.idempotency.reserve(reservation(account.id));

      // When
      await stores.accounts.delete(account.id);

      // Then
      expect(await stores.prisma.idempotencyKey.count({ where: { accountId: account.id } })).toBe(
        0,
      );
    });

    it('should accept the same key on two accounts', async () => {
      // Given
      const first = await stores.createAccount('first');
      const second = await stores.createAccount('second');

      // When
      const outcomes = await Promise.all([
        stores.idempotency.reserve(reservation(first.id)),
        stores.idempotency.reserve(reservation(second.id)),
      ]);

      // Then
      expect(outcomes).toEqual([{ outcome: 'RESERVED' }, { outcome: 'RESERVED' }]);
    });
  });

  describe('restart', () => {
    it('should read and decrypt every account tokens with a new Prisma client built from the same key', async () => {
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

    it('should serve both accounts and use their tokens again from a new gateway process', async () => {
      // Given
      const one = await stores.createConnected('one', 'seller-1', [...EBAY_SCOPES]);
      const two = await stores.createConnected('two', 'seller-2');
      const first = await GatewayProcess.start(key);
      let before: { id: string; status: string }[];
      try {
        before = await first.listAccounts();
      } finally {
        await first.stop();
      }

      // When
      const second = await GatewayProcess.start(key);

      try {
        const after = await second.listAccounts();
        const ordersStatus = await second.listOrders(one.id);

        // Then
        const expected = [
          expect.objectContaining({ id: one.id, status: 'CONNECTED' }),
          expect.objectContaining({ id: two.id, status: 'CONNECTED' }),
        ];
        expect(before).toEqual(expect.arrayContaining(expected));
        expect(after).toEqual(expect.arrayContaining(expected));
        expect(after).toHaveLength(2);
        // The refresh token was decrypted for the call, and the stored access token was sent.
        expect(ordersStatus).toBe(200);
        expect(second.eBayCalls()).toEqual(['Bearer access-one']);
      } finally {
        await second.stop();
      }
    }, 60000);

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
