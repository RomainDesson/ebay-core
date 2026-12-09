export type IdempotencyStatus = 'IN_PROGRESS' | 'DONE';

/** What the gateway keeps of a write sent with an Idempotency-Key: never its response. */
export interface IdempotencyRecord {
  /** Method + path of the write, e.g. "POST /accounts/<id>/orders/<orderId>/shipping". */
  route: string;
  /** SHA-256 (hex) of the canonical JSON body. */
  bodyHash: string;
  status: IdempotencyStatus;
}

export type IdempotencyReservation =
  | { outcome: 'RESERVED' }
  | { outcome: 'ACCOUNT_NOT_FOUND' }
  /** The key is already taken; `record` is null if it was released or expired meanwhile. */
  | { outcome: 'TAKEN'; record: IdempotencyRecord | null };

/** Persistence of the Idempotency-Keys, unique per account (account + key). */
export interface IdempotencyStore {
  /**
   * Deletes every expired key (`expiresAt <= now`), then reserves the key IN_PROGRESS in one
   * conditional insert (unique account + key): never read then write.
   */
  reserve(entry: {
    accountId: string;
    key: string;
    route: string;
    bodyHash: string;
    now: Date;
    expiresAt: Date;
  }): Promise<IdempotencyReservation>;
  /** IN_PROGRESS → DONE: the write succeeded. */
  complete(accountId: string, key: string): Promise<void>;
  /** Deletes an IN_PROGRESS key: the write was refused, the client may send it again. */
  release(accountId: string, key: string): Promise<void>;
}
