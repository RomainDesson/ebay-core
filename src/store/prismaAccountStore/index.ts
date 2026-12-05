import type { TokenCipher } from '../../crypto/tokenCipher';
import type { PrismaClient } from '../../generated/prisma/client';
import {
  type Account,
  type AccountDetails,
  AccountNotConnectableError,
  type AccountStatus,
  type AccountStore,
  EbayAccountAlreadyLinkedError,
  EbayAccountMismatchError,
} from '../accountStore';
import { redactPrismaError, toStoreError } from '../prismaErrors';
import { toTokenRow } from '../prismaTokenStore';
import type { AccountTokens } from '../tokenStore';

interface AccountRow {
  id: string;
  label: string;
  status: AccountStatus;
  ebayUserId: string | null;
  marketplaceId: string;
  scopes: string[];
  createdAt: Date;
}

const toAccount = (row: AccountRow): Account => ({
  id: row.id,
  label: row.label,
  status: row.status,
  ebayUserId: row.ebayUserId,
  marketplaceId: row.marketplaceId,
  scopes: row.scopes,
  createdAt: row.createdAt,
});

export class PrismaAccountStore implements AccountStore {
  constructor(
    private readonly prisma: Pick<PrismaClient, 'account'>,
    private readonly cipher: TokenCipher,
  ) {}

  /** Status and token filters are part of the update: a reconnection or a delete wins. */
  async markNeedsReauth(accountId: string, observedAccessToken?: string): Promise<boolean> {
    try {
      const { count } = await this.prisma.account.updateMany({
        where: {
          id: accountId,
          status: 'CONNECTED',
          ...(observedAccessToken !== undefined && {
            token: { is: { accessToken: observedAccessToken } },
          }),
        },
        data: { status: 'NEEDS_REAUTH' },
      });
      return count > 0;
    } catch (error) {
      throw toStoreError('mark account needs reauth', error);
    }
  }

  async create(account: {
    label: string;
    marketplaceId: string;
    scopes: readonly string[];
  }): Promise<Account> {
    try {
      return toAccount(
        await this.prisma.account.create({
          data: { ...account, scopes: [...account.scopes], status: 'PENDING' },
        }),
      );
    } catch (error) {
      throw toStoreError('create account', error);
    }
  }

  async get(accountId: string): Promise<Account | null> {
    try {
      const row = await this.prisma.account.findUnique({ where: { id: accountId } });
      return row && toAccount(row);
    } catch (error) {
      throw toStoreError('get account', error);
    }
  }

  async list(): Promise<Account[]> {
    try {
      const rows = await this.prisma.account.findMany({
        // Same createdAt: the id breaks the tie, so pages never overlap.
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      });
      return rows.map(toAccount);
    } catch (error) {
      throw toStoreError('list accounts', error);
    }
  }

  async getDetails(accountId: string): Promise<AccountDetails | null> {
    try {
      const row = await this.prisma.account.findUnique({
        where: { id: accountId },
        include: { token: { select: { refreshTokenExpiresAt: true } } },
      });
      if (!row) return null;
      return {
        ...toAccount(row),
        refreshTokenExpiresAt: row.token?.refreshTokenExpiresAt ?? null,
      };
    } catch (error) {
      throw toStoreError('get account details', error);
    }
  }

  async rename(accountId: string, label: string): Promise<Account | null> {
    try {
      return toAccount(
        await this.prisma.account.update({ where: { id: accountId }, data: { label } }),
      );
    } catch (error) {
      if (redactPrismaError(error).code === 'P2025') return null;
      throw toStoreError('rename account', error);
    }
  }

  /** Tokens are deleted with the account (`onDelete: Cascade`). */
  async delete(accountId: string): Promise<boolean> {
    try {
      const { count } = await this.prisma.account.deleteMany({ where: { id: accountId } });
      return count > 0;
    } catch (error) {
      throw toStoreError('delete account', error);
    }
  }

  /** The scope filter is part of the update: no read-then-write race with a reconnection. */
  async requestReauth(accountId: string, requiredScopes: readonly string[]): Promise<boolean> {
    try {
      const { count } = await this.prisma.account.updateMany({
        where: {
          id: accountId,
          status: 'CONNECTED',
          NOT: { scopes: { hasEvery: [...requiredScopes] } },
        },
        data: { status: 'NEEDS_REAUTH' },
      });
      return count > 0;
    } catch (error) {
      throw toStoreError('request reauth', error);
    }
  }

  /**
   * One update with a nested token upsert: Prisma runs nested writes in a single transaction. The
   * status and seller filters are part of that update, so a replayed state can never overwrite a
   * connected account, nor another seller a NEEDS_REAUTH one (no read-then-write race). The reads
   * after a refused write only pick the error.
   */
  async connect(
    accountId: string,
    { tokens, ebayUserId, scopes }: { tokens: AccountTokens; ebayUserId: string; scopes: string[] },
  ): Promise<Account | null> {
    const token = toTokenRow(this.cipher, accountId, tokens);
    try {
      const row = await this.prisma.account.update({
        where: {
          id: accountId,
          OR: [
            { status: 'PENDING' },
            { status: 'NEEDS_REAUTH', ebayUserId: null },
            { status: 'NEEDS_REAUTH', ebayUserId },
          ],
        },
        data: {
          status: 'CONNECTED',
          ebayUserId,
          // A refresh asks for the stored scopes: keep those the seller just granted.
          scopes,
          token: { upsert: { create: token, update: token } },
        },
      });
      return toAccount(row);
    } catch (error) {
      const { code } = redactPrismaError(error);
      // P2025: no account with this id in a connectable status (or with this seller).
      // P2002: unique ebayUserId, the seller is linked to another account.
      if (code === 'P2025' || code === 'P2002') {
        const refused = await this.refusedConnectionError(accountId, ebayUserId, code);
        if (refused === null) return null;
        throw refused;
      }
      throw toStoreError('connect account', error);
    }
  }

  /** Reads only to pick the error of a refused connection: nothing is written. */
  private async refusedConnectionError(
    accountId: string,
    ebayUserId: string,
    code: 'P2025' | 'P2002',
  ): Promise<Error | null> {
    try {
      if (code === 'P2002') {
        const linked = await this.prisma.account.findUniqueOrThrow({
          where: { ebayUserId },
          select: { id: true },
        });
        return new EbayAccountAlreadyLinkedError(accountId, linked.id);
      }
      const row = await this.prisma.account.findUnique({
        where: { id: accountId },
        select: { status: true, ebayUserId: true },
      });
      // Deleted during the callback: absent, like rename.
      if (row === null) return null;
      return row.status === 'NEEDS_REAUTH'
        ? new EbayAccountMismatchError(accountId)
        : new AccountNotConnectableError(accountId);
    } catch (error) {
      return toStoreError('connect account', error);
    }
  }
}
