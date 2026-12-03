import type { PrismaClient } from '../../generated/prisma/client';

/** Fixed id of the account the legacy single-account OAuth flow attaches its tokens to. */
export const DEFAULT_ACCOUNT_ID = '00000000-0000-4000-8000-000000000001';
export const DEFAULT_ACCOUNT_LABEL = 'default';

export type DefaultAccountPrisma = Pick<PrismaClient, 'account'>;

/** Creates the default account if missing (never overwrites it) and returns its id. */
export async function ensureDefaultAccount(
  prisma: DefaultAccountPrisma,
  { marketplaceId, scopes }: { marketplaceId: string; scopes: string[] },
): Promise<string> {
  await prisma.account.upsert({
    where: { id: DEFAULT_ACCOUNT_ID },
    create: { id: DEFAULT_ACCOUNT_ID, label: DEFAULT_ACCOUNT_LABEL, marketplaceId, scopes },
    update: {},
  });
  return DEFAULT_ACCOUNT_ID;
}
