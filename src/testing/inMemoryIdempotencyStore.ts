import { IdempotencyGuard } from '../services/idempotency';
import type {
  IdempotencyRecord,
  IdempotencyReservation,
  IdempotencyStore,
} from '../store/idempotencyStore';

type Entry = IdempotencyRecord & { expiresAt: Date };

/** In-memory `IdempotencyStore` with the same contract as the Prisma one; calls are spied on. */
export const createInMemoryIdempotencyStore = (options: { knownAccountIds?: string[] } = {}) => {
  const entries = new Map<string, Entry>();
  const idOf = (accountId: string, key: string) => `${accountId}\u0000${key}`;

  const store: jest.Mocked<IdempotencyStore> = {
    reserve: jest.fn(
      async ({
        accountId,
        key,
        route,
        bodyHash,
        now,
        expiresAt,
      }): Promise<IdempotencyReservation> => {
        if (options.knownAccountIds && !options.knownAccountIds.includes(accountId)) {
          return { outcome: 'ACCOUNT_NOT_FOUND' };
        }
        for (const [id, entry] of entries) {
          if (entry.expiresAt.getTime() <= now.getTime()) entries.delete(id);
        }
        const existing = entries.get(idOf(accountId, key));
        if (existing) {
          const { route: r, bodyHash: h, status } = existing;
          return { outcome: 'TAKEN', record: { route: r, bodyHash: h, status } };
        }
        entries.set(idOf(accountId, key), { route, bodyHash, status: 'IN_PROGRESS', expiresAt });
        return { outcome: 'RESERVED' };
      },
    ),
    complete: jest.fn(async (accountId, key) => {
      const entry = entries.get(idOf(accountId, key));
      if (entry?.status === 'IN_PROGRESS') entry.status = 'DONE';
    }),
    release: jest.fn(async (accountId, key) => {
      if (entries.get(idOf(accountId, key))?.status === 'IN_PROGRESS') {
        entries.delete(idOf(accountId, key));
      }
    }),
  };
  return { store, entries };
};

/** A real guard over a fresh in-memory store, for tests that do not look at idempotency. */
export const createTestIdempotencyGuard = () =>
  new IdempotencyGuard({ store: createInMemoryIdempotencyStore().store });
