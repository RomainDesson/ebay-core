import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { AppError } from '../../errors';

/** Lifetime of an OAuth `state`: the seller has this long to log in on eBay. */
export const OAUTH_STATE_TTL_MS = 15 * 60 * 1000;

const NONCE_BYTES = 16;

/** Signs and verifies the OAuth `state` that ties an eBay callback to one of our accounts. */
export interface OAuthStateSigner {
  /**
   * `base64url(payload).base64url(HMAC-SHA256(payload))`, payload = account id, expiry, nonce
   * and the client's return URL when given.
   */
  sign(accountId: string, now?: number, returnUrl?: string): string;
  /** Returns the account id of a valid state; throws VALIDATION_ERROR otherwise. */
  verify(state: unknown, now?: number): string;
  /** Same checks as `verify`, with the signed return URL (absent when none was signed). */
  verifyPayload(state: unknown, now?: number): { accountId: string; returnUrl?: string };
}

interface StatePayload {
  a: string;
  e: number;
  n: string;
  r?: string;
}

const invalidState = () => new AppError('VALIDATION_ERROR', 'Invalid OAuth state');

const parsePayload = (encoded: string): StatePayload => {
  let payload: unknown;
  try {
    payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
  } catch {
    throw invalidState();
  }
  const { a, e, r } = (payload ?? {}) as Partial<StatePayload>;
  if (typeof a !== 'string' || a === '' || typeof e !== 'number') throw invalidState();
  if (r !== undefined && typeof r !== 'string') throw invalidState();
  return payload as StatePayload;
};

export function createOAuthStateSigner(secret: string): OAuthStateSigner {
  const mac = (payload: string) => createHmac('sha256', secret).update(payload).digest();

  const verifyPayload = (state: unknown, now = Date.now()) => {
    if (typeof state !== 'string') throw invalidState();
    const parts = state.split('.');
    if (parts.length !== 2) throw invalidState();
    const [encoded, signature] = parts;
    const expected = mac(encoded);
    const given = Buffer.from(signature, 'base64url');
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      throw invalidState();
    }
    const payload = parsePayload(encoded);
    if (now >= payload.e) {
      throw new AppError('VALIDATION_ERROR', 'Expired OAuth state: start the connection again');
    }
    return payload.r === undefined
      ? { accountId: payload.a }
      : { accountId: payload.a, returnUrl: payload.r };
  };

  return {
    sign(accountId, now = Date.now(), returnUrl) {
      const payload: StatePayload = {
        a: accountId,
        e: now + OAUTH_STATE_TTL_MS,
        n: randomBytes(NONCE_BYTES).toString('base64url'),
        ...(returnUrl === undefined ? {} : { r: returnUrl }),
      };
      const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
      return `${encoded}.${mac(encoded).toString('base64url')}`;
    },

    verify: (state, now) => verifyPayload(state, now).accountId,

    verifyPayload,
  };
}
