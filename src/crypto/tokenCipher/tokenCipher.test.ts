import { randomBytes } from 'node:crypto';
import { createTokenCipher, TokenDecryptionError } from '.';

const AAD = 'account-A';

const split = (payload: string) => payload.split(':');

/** Flips the first byte of the base64 part at `index` and returns the rebuilt payload. */
const tamper = (payload: string, index: number): string => {
  const parts = split(payload);
  const bytes = Buffer.from(parts[index], 'base64');
  bytes[0] ^= 0xff;
  parts[index] = bytes.toString('base64');
  return parts.join(':');
};

describe('createTokenCipher', () => {
  let key: Buffer;

  beforeEach(() => {
    jest.clearAllMocks();
    key = randomBytes(32);
  });

  it.each([
    ['a simple token', 'v^1.1#i^1#r^1#refresh-token'],
    ['a unicode string', 'jéton secret 🔐 日本語'],
    ['a long string', 'x'.repeat(10_000)],
    ['an empty string', ''],
  ])('should round-trip %s', (_label, plaintext) => {
    const cipher = createTokenCipher(key);

    expect(cipher.decrypt(cipher.encrypt(plaintext, AAD), AAD)).toBe(plaintext);
  });

  it('should decrypt with another cipher built from the same key', () => {
    const payload = createTokenCipher(key).encrypt('secret', AAD);

    expect(createTokenCipher(Buffer.from(key)).decrypt(payload, AAD)).toBe('secret');
  });

  it('should produce a different payload for each encryption of the same text', () => {
    const cipher = createTokenCipher(key);

    const first = cipher.encrypt('same-token', AAD);
    const second = cipher.encrypt('same-token', AAD);

    expect(first).not.toBe(second);
    expect(split(first)[1]).not.toBe(split(second)[1]);
  });

  it('should produce a v1:<iv>:<tag>:<ciphertext> payload without the plaintext', () => {
    const plaintext = 'my-refresh-token-in-clear';

    const payload = createTokenCipher(key).encrypt(plaintext, AAD);
    const parts = split(payload);

    expect(payload.startsWith('v1:')).toBe(true);
    expect(parts).toHaveLength(4);
    expect(parts[0]).toBe('v1');
    expect(Buffer.from(parts[1], 'base64')).toHaveLength(12);
    expect(Buffer.from(parts[2], 'base64')).toHaveLength(16);
    expect(Buffer.from(parts[3], 'base64').length).toBeGreaterThan(0);
    expect(payload).not.toContain(plaintext);
    expect(Buffer.from(parts[3], 'base64').toString('utf8')).not.toContain(plaintext);
  });

  it.each([
    ['iv', 1],
    ['tag', 2],
    ['ciphertext', 3],
  ])('should throw a TokenDecryptionError when the %s is altered', (_label, index) => {
    const cipher = createTokenCipher(key);
    const payload = cipher.encrypt('secret-token', AAD);

    expect(() => cipher.decrypt(tamper(payload, index), AAD)).toThrow(TokenDecryptionError);
  });

  it('should throw a TokenDecryptionError when decrypting with another key', () => {
    const payload = createTokenCipher(key).encrypt('secret-token', AAD);

    let thrown: unknown;
    try {
      createTokenCipher(randomBytes(32)).decrypt(payload, AAD);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(TokenDecryptionError);
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).name).toBe('TokenDecryptionError');
    expect((thrown as Error).message).not.toContain('secret-token');
  });

  it('should throw a TokenDecryptionError when decrypting with another associated data', () => {
    const cipher = createTokenCipher(key);
    const payload = cipher.encrypt('secret-token', 'account-A');

    expect(() => cipher.decrypt(payload, 'account-B')).toThrow(TokenDecryptionError);
  });

  it('should round-trip with the same associated data', () => {
    const cipher = createTokenCipher(key);
    const payload = cipher.encrypt('secret-token', 'account-B');

    expect(cipher.decrypt(payload, 'account-B')).toBe('secret-token');
  });

  it('should throw a TokenDecryptionError when the associated data is empty instead of the original', () => {
    const cipher = createTokenCipher(key);
    const payload = cipher.encrypt('secret-token', 'account-A');

    expect(() => cipher.decrypt(payload, '')).toThrow(TokenDecryptionError);
  });

  describe('with a malformed payload', () => {
    let valid: string;

    beforeEach(() => {
      valid = createTokenCipher(key).encrypt('secret-token', AAD);
    });

    it.each<[string, (payload: string) => string]>([
      ['an empty string', () => ''],
      ['a payload without separators', () => 'not-a-payload'],
      ['too few parts', (payload) => split(payload).slice(0, 3).join(':')],
      ['too many parts', (payload) => `${payload}:extra`],
      ['an unknown version', (payload) => payload.replace(/^v1:/, 'v2:')],
      ['a missing version', (payload) => payload.replace(/^v1:/, ':')],
      ['a truncated payload', (payload) => payload.slice(0, payload.length - 6)],
      [
        'an iv of the wrong length',
        (payload) => {
          const parts = split(payload);
          parts[1] = randomBytes(8).toString('base64');
          return parts.join(':');
        },
      ],
      [
        'a tag of the wrong length',
        (payload) => {
          const parts = split(payload);
          parts[2] = randomBytes(8).toString('base64');
          return parts.join(':');
        },
      ],
      [
        'an empty ciphertext',
        (payload) => {
          const parts = split(payload);
          parts[3] = '';
          return parts.join(':');
        },
      ],
    ])('should throw a TokenDecryptionError for %s', (_label, build) => {
      const cipher = createTokenCipher(key);

      expect(() => cipher.decrypt(build(valid), AAD)).toThrow(TokenDecryptionError);
    });
  });

  it.each([0, 16, 31, 33, 64])(
    'should reject a key of %p bytes with a message mentioning 32',
    (size) => {
      expect(() => createTokenCipher(randomBytes(size))).toThrow(/32/);
    },
  );
});
