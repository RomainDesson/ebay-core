import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const ALGORITHM = 'aes-256-gcm';
const VERSION = 'v1';
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;

/** Thrown when a payload cannot be decrypted (altered, truncated, wrong key). */
export class TokenDecryptionError extends Error {
  constructor() {
    super('Cannot decrypt the token');
    this.name = 'TokenDecryptionError';
  }
}

/**
 * `associatedData` (the account id) is authenticated but not encrypted: a payload only decrypts
 * with the same value, so a token cannot be moved from one account to another.
 */
export interface TokenCipher {
  encrypt(plaintext: string, associatedData: string): string;
  decrypt(payload: string, associatedData: string): string;
}

/** Strict base64 decoding (Buffer.from silently skips invalid characters). */
const decodeBase64 = (value: string): Buffer => {
  const bytes = Buffer.from(value, 'base64');
  if (bytes.toString('base64') !== value) throw new TokenDecryptionError();
  return bytes;
};

/**
 * AES-256-GCM cipher; `key` must be 32 bytes. A random IV is drawn for each encryption.
 * The associated data is bound to the payload (AES-GCM AAD). Payload format: `v1:<iv base64>:<auth tag base64>:<ciphertext base64>`.
 */
export function createTokenCipher(key: Buffer): TokenCipher {
  if (key.length !== KEY_BYTES) {
    throw new Error(`The encryption key must be ${KEY_BYTES} bytes (got ${key.length})`);
  }

  return {
    encrypt(plaintext, associatedData) {
      const iv = randomBytes(IV_BYTES);
      const cipher = createCipheriv(ALGORITHM, key, iv);
      cipher.setAAD(Buffer.from(associatedData, 'utf8'));
      const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
      const tag = cipher.getAuthTag();
      return [VERSION, iv, tag, ciphertext]
        .map((part) => (typeof part === 'string' ? part : part.toString('base64')))
        .join(':');
    },

    decrypt(payload, associatedData) {
      const parts = payload.split(':');
      if (parts.length !== 4 || parts[0] !== VERSION) throw new TokenDecryptionError();
      const [iv, tag, ciphertext] = parts.slice(1).map(decodeBase64);
      if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) throw new TokenDecryptionError();
      try {
        const decipher = createDecipheriv(ALGORITHM, key, iv);
        decipher.setAAD(Buffer.from(associatedData, 'utf8'));
        decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
      } catch {
        throw new TokenDecryptionError();
      }
    },
  };
}
