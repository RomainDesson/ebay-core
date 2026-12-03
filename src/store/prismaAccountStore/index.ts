import type { PrismaClient } from '../../generated/prisma/client';
import {
  type AccountStatus,
  type AccountStore,
  DEFAULT_ACCOUNT_ID,
  DEFAULT_ACCOUNT_LABEL,
} from '../accountStore';
import { toStoreError } from '../prismaErrors';

export class PrismaAccountStore implements AccountStore {
  constructor(private readonly prisma: Pick<PrismaClient, 'account'>) {}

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
}
