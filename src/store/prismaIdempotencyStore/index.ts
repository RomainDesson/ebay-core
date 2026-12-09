import type { PrismaClient } from '../../generated/prisma/client';
import type { IdempotencyReservation, IdempotencyStore } from '../idempotencyStore';
import { redactPrismaError, toStoreError } from '../prismaErrors';

export class PrismaIdempotencyStore implements IdempotencyStore {
  constructor(private readonly prisma: Pick<PrismaClient, 'idempotencyKey'>) {}

  /** The primary key (account + key) decides: the insert itself is the reservation. */
  async reserve({
    accountId,
    key,
    route,
    bodyHash,
    now,
    expiresAt,
  }: Parameters<IdempotencyStore['reserve']>[0]): Promise<IdempotencyReservation> {
    try {
      await this.prisma.idempotencyKey.deleteMany({ where: { expiresAt: { lte: now } } });
      await this.prisma.idempotencyKey.create({
        data: { accountId, key, route, bodyHash, status: 'IN_PROGRESS', expiresAt },
      });
      return { outcome: 'RESERVED' };
    } catch (error) {
      const { code } = redactPrismaError(error);
      // P2003: foreign key, no account with this id.
      if (code === 'P2003') return { outcome: 'ACCOUNT_NOT_FOUND' };
      if (code !== 'P2002') throw toStoreError('reserve idempotency key', error);
    }
    // P2002: the key is taken; this read only tells the caller by which request.
    try {
      const record = await this.prisma.idempotencyKey.findUnique({
        where: { accountId_key: { accountId, key } },
        select: { route: true, bodyHash: true, status: true },
      });
      return { outcome: 'TAKEN', record };
    } catch (error) {
      throw toStoreError('reserve idempotency key', error);
    }
  }

  async complete(accountId: string, key: string): Promise<void> {
    try {
      await this.prisma.idempotencyKey.updateMany({
        where: { accountId, key, status: 'IN_PROGRESS' },
        data: { status: 'DONE' },
      });
    } catch (error) {
      throw toStoreError('complete idempotency key', error);
    }
  }

  async release(accountId: string, key: string): Promise<void> {
    try {
      await this.prisma.idempotencyKey.deleteMany({
        where: { accountId, key, status: 'IN_PROGRESS' },
      });
    } catch (error) {
      throw toStoreError('release idempotency key', error);
    }
  }
}
