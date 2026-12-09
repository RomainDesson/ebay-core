import { createHash } from 'node:crypto';
import { AppError } from '../../errors';
import { createInMemoryIdempotencyStore } from '../../testing/inMemoryIdempotencyStore';
import { IdempotencyGuard } from '.';

const ACCOUNT_ID = '11111111-2222-4333-8444-555555555555';
const ROUTE = 'POST /accounts/11111111-2222-4333-8444-555555555555/orders/27-12345-67890/shipping';
const BODY = { carrier: 'COLISSIMO', trackingNumber: '6A123' };
const NOW = new Date('2026-12-09T10:00:00Z');
const DAY_MS = 24 * 60 * 60 * 1000;

const setup = (options: { knownAccountIds?: string[] } = {}) => {
  const { store, entries } = createInMemoryIdempotencyStore(options);
  const now = jest.fn(() => NOW);
  const guard = new IdempotencyGuard({ store, now });
  const write = jest.fn().mockResolvedValue('written');
  const replay = jest.fn().mockResolvedValue('replayed');
  const run = (
    overrides: { key?: string; route?: string; body?: unknown; accountId?: string } = {},
  ) =>
    guard.run(
      {
        accountId: overrides.accountId ?? ACCOUNT_ID,
        key: 'key' in overrides ? overrides.key : 'key-1',
        route: overrides.route ?? ROUTE,
        body: 'body' in overrides ? overrides.body : BODY,
      },
      write,
      replay,
    );
  return { store, entries, write, replay, run };
};

const rejectionOf = async (promise: Promise<unknown>): Promise<AppError> => {
  try {
    await promise;
  } catch (error) {
    return error as AppError;
  }
  throw new Error('expected the promise to reject');
};

describe('IdempotencyGuard', () => {
  describe('without a key', () => {
    it('should only write and never touch the store', async () => {
      // Given
      const { store, write, replay, run } = setup();

      // When
      const result = await run({ key: undefined });

      // Then
      expect(result).toBe('written');
      expect(write).toHaveBeenCalledTimes(1);
      expect(replay).not.toHaveBeenCalled();
      expect(store.reserve).not.toHaveBeenCalled();
      expect(store.complete).not.toHaveBeenCalled();
      expect(store.release).not.toHaveBeenCalled();
    });

    it('should let a write failure through untouched', async () => {
      // Given
      const { store, write, run } = setup();
      write.mockRejectedValue(new AppError('EBAY_API_ERROR', 'down'));

      // When
      const error = await rejectionOf(run({ key: undefined }));

      // Then
      expect(error.code).toBe('EBAY_API_ERROR');
      expect(store.release).not.toHaveBeenCalled();
    });
  });

  describe('key format', () => {
    it.each([
      ['an empty key', ''],
      ['a key of 256 characters', 'a'.repeat(256)],
      ['a key with a control character', 'key\n1'],
      ['a key with a non-ASCII character', 'clé-1'],
    ])('should refuse %s with VALIDATION_ERROR, store and write untouched', async (_label, key) => {
      // Given
      const { store, write, run } = setup();

      // When
      const error = await rejectionOf(run({ key }));

      // Then
      expect(error.code).toBe('VALIDATION_ERROR');
      expect(store.reserve).not.toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();
    });

    it.each([
      ['a key of 255 characters', 'a'.repeat(255)],
      ['a key of 1 character', 'k'],
      ['a UUID', '3f1c2c3e-7b1a-4d0e-9c55-0a1b2c3d4e5f'],
      ['printable ASCII with spaces and symbols', ' ~!"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~ '],
    ])('should accept %s', async (_label, key) => {
      // Given
      const { write, run } = setup();

      // When
      const result = await run({ key });

      // Then
      expect(result).toBe('written');
      expect(write).toHaveBeenCalledTimes(1);
    });
  });

  describe('first call', () => {
    it('should reserve with the route, the SHA-256 of the canonical body and a 24 h expiry, then write and complete', async () => {
      // Given
      const { store, write, run } = setup();
      const expectedHash = createHash('sha256')
        .update('{"carrier":"COLISSIMO","trackingNumber":"6A123"}')
        .digest('hex');

      // When
      const result = await run();

      // Then
      expect(result).toBe('written');
      expect(store.reserve).toHaveBeenCalledWith({
        accountId: ACCOUNT_ID,
        key: 'key-1',
        route: ROUTE,
        bodyHash: expectedHash,
        now: NOW,
        expiresAt: new Date(NOW.getTime() + DAY_MS),
      });
      expect(write).toHaveBeenCalledTimes(1);
      expect(store.complete).toHaveBeenCalledWith(ACCOUNT_ID, 'key-1');
      expect(store.release).not.toHaveBeenCalled();
    });

    it('should hash the same canonical JSON whatever the order of the keys, nested ones included', async () => {
      // Given
      const { store, run } = setup();

      // When
      await run({ key: 'a', body: { a: 1, b: { c: 2, d: [{ y: 1, x: 2 }] } } });
      await run({ key: 'b', body: { b: { d: [{ x: 2, y: 1 }], c: 2 }, a: 1 } });

      // Then
      const [first, second] = store.reserve.mock.calls.map(([call]) => call.bodyHash);
      expect(first).toBe(second);
    });

    it('should hash two different bodies differently', async () => {
      // Given
      const { store, run } = setup();

      // When
      await run({ key: 'a', body: { price: '1.00' } });
      await run({ key: 'b', body: { price: '2.00' } });

      // Then
      const [first, second] = store.reserve.mock.calls.map(([call]) => call.bodyHash);
      expect(first).not.toBe(second);
    });

    it('should answer NOT_FOUND without writing when the store does not know the account', async () => {
      // Given
      const { write, run } = setup({ knownAccountIds: [] });

      // When
      const error = await rejectionOf(run());

      // Then
      expect(error.code).toBe('NOT_FOUND');
      expect(write).not.toHaveBeenCalled();
    });
  });

  describe('retry after a success', () => {
    it('should replay without writing again, for the same route and the same body', async () => {
      // Given
      const { write, replay, run } = setup();
      await run();

      // When
      const result = await run({ body: { trackingNumber: '6A123', carrier: 'COLISSIMO' } });

      // Then
      expect(result).toBe('replayed');
      expect(write).toHaveBeenCalledTimes(1);
      expect(replay).toHaveBeenCalledTimes(1);
    });

    it('should answer IDEMPOTENCY_KEY_REUSED when the body differs', async () => {
      // Given
      const { write, replay, run } = setup();
      await run();

      // When
      const error = await rejectionOf(run({ body: { ...BODY, trackingNumber: 'OTHER' } }));

      // Then
      expect(error.code).toBe('IDEMPOTENCY_KEY_REUSED');
      expect(write).toHaveBeenCalledTimes(1);
      expect(replay).not.toHaveBeenCalled();
    });

    it('should answer IDEMPOTENCY_KEY_REUSED when the route differs', async () => {
      // Given
      const { write, replay, run } = setup();
      await run();

      // When
      const error = await rejectionOf(run({ route: ROUTE.replace('67890', '67891') }));

      // Then
      expect(error.code).toBe('IDEMPOTENCY_KEY_REUSED');
      expect(write).toHaveBeenCalledTimes(1);
      expect(replay).not.toHaveBeenCalled();
    });

    it('should accept the same key for another account', async () => {
      // Given
      const { write, run } = setup();
      await run();

      // When
      await run({ accountId: '99999999-2222-4333-8444-555555555555' });

      // Then
      expect(write).toHaveBeenCalledTimes(2);
    });
  });

  describe('retry while the first call is in progress', () => {
    it('should answer IDEMPOTENCY_IN_PROGRESS without writing', async () => {
      // Given
      const { write, replay, run } = setup();
      let release: (value: string) => void = () => {};
      write.mockImplementationOnce(() => new Promise<string>((resolve) => (release = resolve)));
      const first = run();
      await new Promise((resolve) => setImmediate(resolve));

      // When
      const error = await rejectionOf(run());
      release('written');
      await first;

      // Then
      expect(error.code).toBe('IDEMPOTENCY_IN_PROGRESS');
      expect(write).toHaveBeenCalledTimes(1);
      expect(replay).not.toHaveBeenCalled();
    });

    it('should answer IDEMPOTENCY_KEY_REUSED, not IN_PROGRESS, when the body differs', async () => {
      // Given
      const { store, run } = setup();
      store.reserve.mockResolvedValueOnce({
        outcome: 'TAKEN',
        record: { route: ROUTE, bodyHash: 'another-hash', status: 'IN_PROGRESS' },
      });

      // When
      const error = await rejectionOf(run());

      // Then
      expect(error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    });

    it('should answer IDEMPOTENCY_IN_PROGRESS when the key vanished meanwhile (null record)', async () => {
      // Given
      const { store, write, run } = setup();
      store.reserve.mockResolvedValueOnce({ outcome: 'TAKEN', record: null });

      // When
      const error = await rejectionOf(run());

      // Then
      expect(error.code).toBe('IDEMPOTENCY_IN_PROGRESS');
      expect(write).not.toHaveBeenCalled();
    });
  });

  describe('first write fails', () => {
    it.each([
      'VALIDATION_ERROR',
      'INVALID_JSON',
      'BAD_REQUEST',
      'NOT_FOUND',
      'LISTING_ENDED',
      'LISTING_HAS_VARIATIONS',
      'ORDER_NOT_SHIPPABLE',
      'EBAY_AUTH_REQUIRED',
      'EBAY_REQUEST_REJECTED',
      'EBAY_CONFLICT',
    ])('should release the key and rethrow on %s, so that a retry writes', async (code) => {
      // Given
      const { store, write, run } = setup();
      write.mockRejectedValueOnce(new AppError(code as never, 'refused'));

      // When
      const error = await rejectionOf(run());
      const retry = await run();

      // Then
      expect(error.code).toBe(code);
      expect(store.release).toHaveBeenCalledWith(ACCOUNT_ID, 'key-1');
      expect(store.complete).toHaveBeenCalledTimes(1);
      expect(retry).toBe('written');
      expect(write).toHaveBeenCalledTimes(2);
    });

    it.each([
      ['EBAY_AUTH_EXPIRED', new AppError('EBAY_AUTH_EXPIRED', 'x')],
      ['EBAY_RATE_LIMIT', new AppError('EBAY_RATE_LIMIT', 'x')],
      ['EBAY_API_ERROR', new AppError('EBAY_API_ERROR', 'x')],
      ['INTERNAL_ERROR', new AppError('INTERNAL_ERROR', 'x')],
      ['a non-AppError', new Error('boom')],
    ])('should keep the key IN_PROGRESS and rethrow on %s', async (_label, failure) => {
      // Given
      const { store, entries, write, run } = setup();
      write.mockRejectedValueOnce(failure);

      // When
      const error = await rejectionOf(run());
      const retry = await rejectionOf(run());

      // Then
      expect(error).toBe(failure);
      expect(store.release).not.toHaveBeenCalled();
      expect(store.complete).not.toHaveBeenCalled();
      expect([...entries.values()][0].status).toBe('IN_PROGRESS');
      expect(retry.code).toBe('IDEMPOTENCY_IN_PROGRESS');
      expect(write).toHaveBeenCalledTimes(1);
    });
  });

  describe('write fails after onWritten', () => {
    it.each(['NOT_FOUND', 'EBAY_AUTH_REQUIRED'])(
      'should keep the key IN_PROGRESS on %s, so that a retry never writes again',
      async (code) => {
        // Given
        const { store, entries, write, run } = setup();
        write.mockImplementationOnce(async (onWritten: () => void) => {
          onWritten();
          throw new AppError(code as never, 'after the write');
        });

        // When
        const error = await rejectionOf(run());
        const retry = await rejectionOf(run());

        // Then
        expect(error.code).toBe(code);
        expect(store.release).not.toHaveBeenCalled();
        expect([...entries.values()][0].status).toBe('IN_PROGRESS');
        expect(retry.code).toBe('IDEMPOTENCY_IN_PROGRESS');
        expect(write).toHaveBeenCalledTimes(1);
      },
    );

    it('should still release the key on a refusal raised before onWritten is called', async () => {
      // Given
      const { store, write, run } = setup();
      write.mockImplementationOnce(async () => {
        throw new AppError('NOT_FOUND', 'before the write');
      });

      // When
      await rejectionOf(run());

      // Then
      expect(store.release).toHaveBeenCalledWith(ACCOUNT_ID, 'key-1');
    });

    it('should give write a callback to call even without a key', async () => {
      // Given
      const { write, run } = setup();

      // When
      await run({ key: undefined });

      // Then
      expect(write).toHaveBeenCalledWith(expect.any(Function));
    });
  });

  describe('replay', () => {
    it('should let a replay failure through without touching the key', async () => {
      // Given
      const { store, replay, run } = setup();
      await run();
      replay.mockRejectedValueOnce(new AppError('NOT_FOUND', 'gone'));

      // When
      const error = await rejectionOf(run());

      // Then
      expect(error.code).toBe('NOT_FOUND');
      expect(store.release).not.toHaveBeenCalled();
      expect(store.complete).toHaveBeenCalledTimes(1);
    });
  });

  describe('expiry', () => {
    it('should write again once the 24 h window is over', async () => {
      // Given
      const { store } = createInMemoryIdempotencyStore();
      const clock = { current: NOW };
      const guard = new IdempotencyGuard({ store, now: () => clock.current });
      const write = jest.fn().mockResolvedValue('written');
      const replay = jest.fn().mockResolvedValue('replayed');
      const request = { accountId: ACCOUNT_ID, key: 'key-1', route: ROUTE, body: BODY };
      await guard.run(request, write, replay);
      clock.current = new Date(NOW.getTime() + DAY_MS);

      // When
      const result = await guard.run(request, write, replay);

      // Then
      expect(result).toBe('written');
      expect(write).toHaveBeenCalledTimes(2);
    });

    it('should still replay just before the window is over', async () => {
      // Given
      const { store } = createInMemoryIdempotencyStore();
      const clock = { current: NOW };
      const guard = new IdempotencyGuard({ store, now: () => clock.current });
      const write = jest.fn().mockResolvedValue('written');
      const replay = jest.fn().mockResolvedValue('replayed');
      const request = { accountId: ACCOUNT_ID, key: 'key-1', route: ROUTE, body: BODY };
      await guard.run(request, write, replay);
      clock.current = new Date(NOW.getTime() + DAY_MS - 1);

      // When
      const result = await guard.run(request, write, replay);

      // Then
      expect(result).toBe('replayed');
    });
  });
});
