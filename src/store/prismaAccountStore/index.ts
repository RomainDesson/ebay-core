import type { TokenCipher } from '../../crypto/tokenCipher';
import type { PrismaClient } from '../../generated/prisma/client';
import {
  type Account,
  AccountNotConnectableError,
  type AccountStatus,
  type AccountStore,
  CONNECTABLE_STATUSES,
  DEFAULT_ACCOUNT_ID,
  DEFAULT_ACCOUNT_LABEL,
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

  async ensureDefaultAccount({
    marketplaceId,
    scopes,
  }: {
    marketplaceId: string;
    scopes: string[];
  }): Promise<string> {
    try {
      await this.prisma.account.upsert({
        where: { id: DEFAULT_ACCOUNT_ID },
        create: { id: DEFAULT_ACCOUNT_ID, label: DEFAULT_ACCOUNT_LABEL, marketplaceId, scopes },
        update: {},
      });
    } catch (error) {
      throw toStoreError('ensure default account', error);
    }
    return DEFAULT_ACCOUNT_ID;
  }

  async setStatus(accountId: string, status: AccountStatus): Promise<void> {
    try {
      await this.prisma.account.update({ where: { id: accountId }, data: { status } });
    } catch (error) {
      throw toStoreError('set account status', error);
    }
  }

  async create(account: {
    label: string;
    marketplaceId: string;
    scopes: string[];
  }): Promise<Account> {
    try {
      return toAccount(
        await this.prisma.account.create({ data: { ...account, status: 'PENDING' } }),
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

  /**
   * One update with a nested token upsert: Prisma runs nested writes in a single transaction. The
   * status filter is part of that update, so a replayed state can never overwrite a connected
   * account (no read-then-write race).
   */
  async connect(
    accountId: string,
    { tokens, ebayUserId }: { tokens: AccountTokens; ebayUserId: string },
  ): Promise<Account> {
    const token = toTokenRow(this.cipher, accountId, tokens);
    try {
      const row = await this.prisma.account.update({
        where: { id: accountId, status: { in: [...CONNECTABLE_STATUSES] } },
        data: {
          status: 'CONNECTED',
          ebayUserId,
          token: { upsert: { create: token, update: token } },
        },
      });
      return toAccount(row);
    } catch (error) {
      // P2025: no account with this id in a connectable status.
      if (redactPrismaError(error).code === 'P2025')
        throw new AccountNotConnectableError(accountId);
      throw toStoreError('connect account', error);
    }
  }
}
