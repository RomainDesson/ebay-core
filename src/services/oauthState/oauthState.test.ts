import { createHmac } from 'node:crypto';
import { AppError } from '../../errors';
import { createOAuthStateSigner, OAUTH_STATE_TTL_MS } from '.';

const SECRET = 'test-oauth-state-secret-0123456789abcdef';
const ACCOUNT_ID = '11111111-2222-4333-8444-555555555555';
const NOW = 1_800_000_000_000;

const signer = createOAuthStateSigner(SECRET);

const verifyError = (state: unknown, now = NOW): AppError => {
  try {
    signer.verify(state, now);
  } catch (error) {
    return error as AppError;
  }
  throw new Error('expected verify to throw');
};

const b64url = (value: string | Buffer) => Buffer.from(value).toString('base64url');
const sign = (payload: string, secret = SECRET) =>
  `${payload}.${createHmac('sha256', secret).update(payload).digest('base64url')}`;

describe('createOAuthStateSigner', () => {
  it('should expire states after about 15 minutes', () => {
    expect(OAUTH_STATE_TTL_MS).toBe(15 * 60 * 1000);
  });

  it('should round-trip the account id', () => {
    expect(signer.verify(signer.sign(ACCOUNT_ID, NOW), NOW)).toBe(ACCOUNT_ID);
  });

  it('should still accept a state just before its expiry', () => {
    const state = signer.sign(ACCOUNT_ID, NOW);
    expect(signer.verify(state, NOW + OAUTH_STATE_TTL_MS - 1)).toBe(ACCOUNT_ID);
  });

  it('should produce URL-safe states with a fresh nonce each time', () => {
    const first = signer.sign(ACCOUNT_ID, NOW);
    const second = signer.sign(ACCOUNT_ID, NOW);

    expect(first).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    expect(first).not.toBe(second);
  });

  it('should reject an expired state with a VALIDATION_ERROR mentioning the expiry', () => {
    const error = verifyError(signer.sign(ACCOUNT_ID, NOW), NOW + OAUTH_STATE_TTL_MS);

    expect(error).toBeInstanceOf(AppError);
    expect(error.code).toBe('VALIDATION_ERROR');
    expect(error.message).toMatch(/expired/i);
  });

  it('should reject a state signed with another secret', () => {
    const other = createOAuthStateSigner('another-oauth-state-secret-0123456789');
    const error = verifyError(other.sign(ACCOUNT_ID, NOW));

    expect(error.code).toBe('VALIDATION_ERROR');
    expect(error.message).toMatch(/invalid/i);
  });

  it('should reject a state whose payload was altered', () => {
    const [payload, mac] = signer.sign(ACCOUNT_ID, NOW).split('.');
    const decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    const altered = b64url(
      JSON.stringify({ ...decoded, a: '99999999-2222-4333-8444-555555555555' }),
    );

    expect(verifyError(`${altered}.${mac}`).code).toBe('VALIDATION_ERROR');
  });

  it.each([
    ['missing', undefined],
    ['not a string', ['a', 'b']],
    ['empty', ''],
    ['without signature', 'abc'],
    ['with three parts', 'a.b.c'],
    ['with a short signature', `${b64url('{}')}.abc`],
  ])('should reject a state %s', (_label, state) => {
    expect(verifyError(state).code).toBe('VALIDATION_ERROR');
  });

  it.each([
    ['not JSON', 'not-json'],
    ['a JSON array', '[1]'],
    ['JSON null', 'null'],
    ['without account id', JSON.stringify({ e: NOW + 1000, n: 'x' })],
    ['with a non-numeric expiry', JSON.stringify({ a: ACCOUNT_ID, e: 'later', n: 'x' })],
  ])('should reject a correctly signed payload %s', (_label, json) => {
    expect(verifyError(sign(b64url(json))).code).toBe('VALIDATION_ERROR');
  });

  describe('return URL', () => {
    const RETURN_URL = 'https://app.example.com/connected?tab=ebay';

    it('should round-trip the account id and the return URL with verifyPayload', () => {
      // Given
      const state = signer.sign(ACCOUNT_ID, NOW, RETURN_URL);

      // When
      const payload = signer.verifyPayload(state, NOW);

      // Then
      expect(payload).toEqual({ accountId: ACCOUNT_ID, returnUrl: RETURN_URL });
    });

    it('should not carry a return URL when none was given', () => {
      // Given
      const state = signer.sign(ACCOUNT_ID, NOW);

      // When
      const payload = signer.verifyPayload(state, NOW);
      const decoded = JSON.parse(Buffer.from(state.split('.')[0], 'base64url').toString('utf8'));

      // Then
      expect(payload.accountId).toBe(ACCOUNT_ID);
      expect(payload.returnUrl).toBeUndefined();
      expect('r' in decoded).toBe(false);
    });

    it('should still return the account id from verify when the state has a return URL', () => {
      // Given
      const state = signer.sign(ACCOUNT_ID, NOW, RETURN_URL);

      // When / Then
      expect(signer.verify(state, NOW)).toBe(ACCOUNT_ID);
    });

    it('should reject an expired state in verifyPayload', () => {
      // Given
      const state = signer.sign(ACCOUNT_ID, NOW, RETURN_URL);

      // When
      const act = () => signer.verifyPayload(state, NOW + OAUTH_STATE_TTL_MS);

      // Then
      expect(act).toThrow(expect.objectContaining({ code: 'VALIDATION_ERROR' }));
    });

    it('should reject a tampered return URL in verifyPayload', () => {
      // Given
      const [payload, mac] = signer.sign(ACCOUNT_ID, NOW, RETURN_URL).split('.');
      const decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
      const altered = b64url(JSON.stringify({ ...decoded, r: 'https://evil.example.com/' }));

      // When
      const act = () => signer.verifyPayload(`${altered}.${mac}`, NOW);

      // Then
      expect(act).toThrow(expect.objectContaining({ code: 'VALIDATION_ERROR' }));
    });

    it('should reject a correctly signed payload whose return URL is not a string', () => {
      // Given
      const json = JSON.stringify({ a: ACCOUNT_ID, e: NOW + 1000, n: 'x', r: 42 });

      // When
      const act = () => signer.verifyPayload(sign(b64url(json)), NOW);

      // Then
      expect(act).toThrow(expect.objectContaining({ code: 'VALIDATION_ERROR' }));
    });
  });
});
