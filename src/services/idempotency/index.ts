import { createHash } from 'node:crypto';
import { AppError } from '../../errors';
import type { IdempotencyStore } from '../../store/idempotencyStore';
import { parseWith } from '../../validation';
import { idempotencyKeySchema } from './schemas';

/** How long a key protects a write. */
export const IDEMPOTENCY_WINDOW_MS = 24 * 60 * 60 * 1000;

// Refused before any write, or by eBay: the key is released and the client may send it again.
// Any other error, or any error once eBay accepted the write (the read after it), leaves the
// key IN_PROGRESS until it expires.
const NOT_WRITTEN = new Set<string>([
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
]);

/** JSON with keys sorted at every level: the same body hashes the same in any key order. */
const canonicalJson = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.keys(value)
      .sort()
      .map(
        (key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`,
      );
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value);
};

const hashOf = (body: unknown): string =>
  createHash('sha256').update(canonicalJson(body)).digest('hex');

export interface IdempotentRequest {
  accountId: string;
  /** Idempotency-Key header; undefined: no key, the write runs as before. */
  key: string | undefined;
  /** Method + path of the write. */
  route: string;
  body: unknown;
}

export interface IdempotencyGuardDependencies {
  store: IdempotencyStore;
  now?: () => Date;
}

/** Runs a write at most once per Idempotency-Key; a retry after success reads the resource again. */
export class IdempotencyGuard {
  private readonly now: () => Date;

  constructor(private readonly deps: IdempotencyGuardDependencies) {
    this.now = deps.now ?? (() => new Date());
  }

  async run<T>(
    { accountId, key, route, body }: IdempotentRequest,
    write: (onWritten: () => void) => Promise<T>,
    replay: () => Promise<T>,
  ): Promise<T> {
    if (key === undefined) return write(() => undefined);
    parseWith(
      idempotencyKeySchema,
      key,
      'Invalid Idempotency-Key header: 1 to 255 printable ASCII characters',
    );
    const bodyHash = hashOf(body);
    const now = this.now();
    const reservation = await this.deps.store.reserve({
      accountId,
      key,
      route,
      bodyHash,
      now,
      expiresAt: new Date(now.getTime() + IDEMPOTENCY_WINDOW_MS),
    });

    if (reservation.outcome === 'ACCOUNT_NOT_FOUND') {
      throw new AppError('NOT_FOUND', 'Account not found');
    }
    if (reservation.outcome === 'TAKEN') {
      const { record } = reservation;
      if (record !== null && (record.route !== route || record.bodyHash !== bodyHash)) {
        throw new AppError(
          'IDEMPOTENCY_KEY_REUSED',
          'This Idempotency-Key was already used for another request',
        );
      }
      if (record === null || record.status === 'IN_PROGRESS') {
        throw new AppError(
          'IDEMPOTENCY_IN_PROGRESS',
          'A request with this Idempotency-Key is in progress: retry later',
        );
      }
      // Already written: read the resource again, never write twice.
      return replay();
    }

    let written = false;
    let result: T;
    try {
      result = await write(() => {
        written = true;
      });
    } catch (error) {
      if (!written && error instanceof AppError && NOT_WRITTEN.has(error.code)) {
        await this.deps.store.release(accountId, key);
      }
      throw error;
    }
    await this.deps.store.complete(accountId, key);
    return result;
  }
}
