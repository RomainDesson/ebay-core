import type { TokenCipher } from '../../crypto/tokenCipher';
import type { PrismaClient } from '../../generated/prisma/client';
import { toStoreError } from '../prismaErrors';
import { type AccountTokens, type TokenStore, UnreadableTokenError } from '../tokenStore';

/** Token row of an account: the refresh token is encrypted, bound to the account id. */
export function toTokenRow(cipher: TokenCipher, accountId: string, tokens: AccountTokens) {
  return {
    accessToken: tokens.accessToken,
    accessTokenExpiresAt: tokens.accessTokenExpiresAt,
    refreshTokenEncrypted: cipher.encrypt(tokens.refreshToken, accountId),
    refreshTokenExpiresAt: tokens.refreshTokenExpiresAt,
  };
}

/**
 * Postgres token store. The refresh token is only ever stored encrypted, bound to its account id
 * (AES-GCM associated data). Database errors come out as redacted StoreErrors.
 */
export class PrismaTokenStore implements TokenStore {
  constructor(
    private readonly prisma: Pick<PrismaClient, 'token'>,
    private readonly cipher: TokenCipher,
  ) {}

  /** The access token filter is part of the update: no read-then-write race (never creates a row). */
  async replace(
    accountId: string,
    expectedAccessToken: string,
    tokens: AccountTokens,
  ): Promise<boolean> {
    const data = toTokenRow(this.cipher, accountId, tokens);
    try {
      const { count } = await this.prisma.token.updateMany({
        where: { accountId, accessToken: expectedAccessToken },
        data,
      });
      return count > 0;
    } catch (error) {
      throw toStoreError('replace tokens', error);
    }
  }

  /** Rejects with UnreadableTokenError when the stored refresh token cannot be decrypted. */
  async get(accountId: string): Promise<AccountTokens | null> {
    let row: Awaited<ReturnType<typeof this.prisma.token.findUnique>>;
    try {
      row = await this.prisma.token.findUnique({ where: { accountId } });
    } catch (error) {
      throw toStoreError('get tokens', error);
    }
    if (!row) return null;
    return {
      accessToken: row.accessToken,
      accessTokenExpiresAt: row.accessTokenExpiresAt,
      refreshToken: this.decryptRefreshToken(row),
      refreshTokenExpiresAt: row.refreshTokenExpiresAt,
    };
  }

  private decryptRefreshToken({
    accountId,
    refreshTokenEncrypted,
    updatedAt,
  }: {
    accountId: string;
    refreshTokenEncrypted: string;
    updatedAt: Date;
  }): string {
    try {
      return this.cipher.decrypt(refreshTokenEncrypted, accountId);
    } catch {
      // The cipher only throws TokenDecryptionError (altered payload, other key or account).
      throw new UnreadableTokenError(accountId, updatedAt);
    }
  }
}
