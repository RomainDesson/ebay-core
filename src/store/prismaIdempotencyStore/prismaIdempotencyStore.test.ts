import { Prisma } from '../../generated/prisma/client';
import { StoreError } from '../prismaErrors';
import { PrismaIdempotencyStore } from '.';

type IdempotencyPrisma = ConstructorParameters<typeof PrismaIdempotencyStore>[0];

const ACCOUNT_ID = '11111111-2222-4333-8444-555555555555';
const NOW = new Date('2026-12-09T10:00:00Z');
const EXPIRES_AT = new Date('2026-12-10T10:00:00Z');
const RESERVATION = {
  accountId: ACCOUNT_ID,
  key: 'key-1',
  route: 'POST /accounts/x/orders/1/shipping',
  bodyHash: 'hash-1',
  now: NOW,
  expiresAt: EXPIRES_AT,
};

const prismaError = (code: string) =>
  new Prisma.PrismaClientKnownRequestError('failed', { code, clientVersion: '7.10.1' });

/** Only `idempotencyKey` is given: any other access would throw. */
const createFakePrisma = () => {
  const fake = {
    idempotencyKey: {
      deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      create: jest.fn().mockResolvedValue({}),
      findUnique: jest.fn().mockResolvedValue(null),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
  };
  return { fake, prisma: fake as unknown as IdempotencyPrisma };
};

const rejectionOf = async (promise: Promise<unknown>): Promise<Error> => {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error('expected the promise to reject');
};

describe('PrismaIdempotencyStore', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('reserve', () => {
    it('should delete the expired keys of every account, then insert the key as IN_PROGRESS', async () => {
      // Given
      const { fake, prisma } = createFakePrisma();
      const order: string[] = [];
      fake.idempotencyKey.deleteMany.mockImplementation(async () => {
        order.push('delete');
        return { count: 2 };
      });
      fake.idempotencyKey.create.mockImplementation(async () => {
        order.push('create');
        return {};
      });

      // When
      const outcome = await new PrismaIdempotencyStore(prisma).reserve(RESERVATION);

      // Then
      expect(outcome).toEqual({ outcome: 'RESERVED' });
      expect(order).toEqual(['delete', 'create']);
      expect(fake.idempotencyKey.deleteMany).toHaveBeenCalledWith({
        where: { expiresAt: { lte: NOW } },
      });
      expect(fake.idempotencyKey.create).toHaveBeenCalledWith({
        data: {
          accountId: ACCOUNT_ID,
          key: 'key-1',
          route: RESERVATION.route,
          bodyHash: 'hash-1',
          status: 'IN_PROGRESS',
          expiresAt: EXPIRES_AT,
        },
      });
    });

    it('should answer TAKEN with the stored record on a unique conflict', async () => {
      // Given
      const { fake, prisma } = createFakePrisma();
      fake.idempotencyKey.create.mockRejectedValue(prismaError('P2002'));
      fake.idempotencyKey.findUnique.mockResolvedValue({
        route: 'PATCH /accounts/x/listings/1',
        bodyHash: 'other-hash',
        status: 'DONE',
      });

      // When
      const outcome = await new PrismaIdempotencyStore(prisma).reserve(RESERVATION);

      // Then
      expect(outcome).toEqual({
        outcome: 'TAKEN',
        record: { route: 'PATCH /accounts/x/listings/1', bodyHash: 'other-hash', status: 'DONE' },
      });
      expect(fake.idempotencyKey.findUnique).toHaveBeenCalledWith({
        where: { accountId_key: { accountId: ACCOUNT_ID, key: 'key-1' } },
        select: { route: true, bodyHash: true, status: true },
      });
    });

    it('should answer TAKEN with a null record when the key vanished meanwhile', async () => {
      // Given
      const { fake, prisma } = createFakePrisma();
      fake.idempotencyKey.create.mockRejectedValue(prismaError('P2002'));
      fake.idempotencyKey.findUnique.mockResolvedValue(null);

      // When
      const outcome = await new PrismaIdempotencyStore(prisma).reserve(RESERVATION);

      // Then
      expect(outcome).toEqual({ outcome: 'TAKEN', record: null });
    });

    it('should answer ACCOUNT_NOT_FOUND on a foreign key violation', async () => {
      // Given
      const { fake, prisma } = createFakePrisma();
      fake.idempotencyKey.create.mockRejectedValue(prismaError('P2003'));

      // When
      const outcome = await new PrismaIdempotencyStore(prisma).reserve(RESERVATION);

      // Then
      expect(outcome).toEqual({ outcome: 'ACCOUNT_NOT_FOUND' });
    });

    it.each([
      ['another Prisma error', () => prismaError('P1001')],
      ['an unknown error', () => new Error('boom')],
    ])('should raise a StoreError on %s while inserting', async (_label, makeError) => {
      // Given
      const { fake, prisma } = createFakePrisma();
      fake.idempotencyKey.create.mockRejectedValue(makeError());

      // When
      const error = await rejectionOf(new PrismaIdempotencyStore(prisma).reserve(RESERVATION));

      // Then
      expect(error).toBeInstanceOf(StoreError);
    });

    it('should raise a StoreError when the cleanup fails', async () => {
      // Given
      const { fake, prisma } = createFakePrisma();
      fake.idempotencyKey.deleteMany.mockRejectedValue(prismaError('P1001'));

      // When
      const error = await rejectionOf(new PrismaIdempotencyStore(prisma).reserve(RESERVATION));

      // Then
      expect(error).toBeInstanceOf(StoreError);
      expect(fake.idempotencyKey.create).not.toHaveBeenCalled();
    });

    it('should raise a StoreError when reading the existing key fails', async () => {
      // Given
      const { fake, prisma } = createFakePrisma();
      fake.idempotencyKey.create.mockRejectedValue(prismaError('P2002'));
      fake.idempotencyKey.findUnique.mockRejectedValue(prismaError('P1001'));

      // When
      const error = await rejectionOf(new PrismaIdempotencyStore(prisma).reserve(RESERVATION));

      // Then
      expect(error).toBeInstanceOf(StoreError);
    });
  });

  describe('complete', () => {
    it('should mark the key DONE only while it is IN_PROGRESS', async () => {
      // Given
      const { fake, prisma } = createFakePrisma();

      // When
      await new PrismaIdempotencyStore(prisma).complete(ACCOUNT_ID, 'key-1');

      // Then
      expect(fake.idempotencyKey.updateMany).toHaveBeenCalledWith({
        where: { accountId: ACCOUNT_ID, key: 'key-1', status: 'IN_PROGRESS' },
        data: { status: 'DONE' },
      });
    });

    it('should raise a StoreError when the write fails', async () => {
      // Given
      const { fake, prisma } = createFakePrisma();
      fake.idempotencyKey.updateMany.mockRejectedValue(prismaError('P1001'));

      // When
      const error = await rejectionOf(
        new PrismaIdempotencyStore(prisma).complete(ACCOUNT_ID, 'key-1'),
      );

      // Then
      expect(error).toBeInstanceOf(StoreError);
    });
  });

  describe('release', () => {
    it('should delete the key only while it is IN_PROGRESS', async () => {
      // Given
      const { fake, prisma } = createFakePrisma();

      // When
      await new PrismaIdempotencyStore(prisma).release(ACCOUNT_ID, 'key-1');

      // Then
      expect(fake.idempotencyKey.deleteMany).toHaveBeenCalledWith({
        where: { accountId: ACCOUNT_ID, key: 'key-1', status: 'IN_PROGRESS' },
      });
    });

    it('should raise a StoreError when the delete fails', async () => {
      // Given
      const { fake, prisma } = createFakePrisma();
      fake.idempotencyKey.deleteMany.mockRejectedValue(prismaError('P1001'));

      // When
      const error = await rejectionOf(
        new PrismaIdempotencyStore(prisma).release(ACCOUNT_ID, 'key-1'),
      );

      // Then
      expect(error).toBeInstanceOf(StoreError);
    });
  });
});
