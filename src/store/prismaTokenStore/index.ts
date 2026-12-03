import type { TokenCipher } from '../../crypto/tokenCipher';
import type { PrismaClient } from '../../generated/prisma/client';
import { AccountStatus } from '../../generated/prisma/enums';
import type { AccountTokens, TokenStore } from '../tokenStore';

/** Subset of the Prisma client used by the store (easy to mock in tests). */
export type TokenStorePrisma = Pick<PrismaClient, '$transaction' | 'token' | 'account'>;

/** Postgres token store; the refresh token is only ever stored encrypted. */
export class PrismaTokenStore implements TokenStore {
  constructor(
    private readonly prisma: TokenStorePrisma,
    private readonly cipher: TokenCipher,
  ) {}

  /** Saves the tokens and marks the account CONNECTED, in one transaction. */
  async save(accountId: string, tokens: AccountTokens): Promise<void> {
    const data = {
      accessToken: tokens.accessToken,
      accessTokenExpiresAt: tokens.accessTokenExpiresAt,
      refreshTokenEncrypted: this.cipher.encrypt(tokens.refreshToken),
      refreshTokenExpiresAt: tokens.refreshTokenExpiresAt,
    };
    await this.prisma.$transaction([
      this.prisma.token.upsert({
        where: { accountId },
        create: { accountId, ...data },
        update: data,
      }),
      this.prisma.account.update({
        where: { id: accountId },
        data: { status: AccountStatus.CONNECTED },
      }),
    ]);
  }

  async get(accountId: string): Promise<AccountTokens | null> {
    const row = await this.prisma.token.findUnique({ where: { accountId } });
    if (!row) return null;
    return {
      accessToken: row.accessToken,
      accessTokenExpiresAt: row.accessTokenExpiresAt,
      refreshToken: this.cipher.decrypt(row.refreshTokenEncrypted),
      refreshTokenExpiresAt: row.refreshTokenExpiresAt,
    };
  }
}
