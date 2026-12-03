import { ConfigError, loadConfig } from './config/env';
import { createTokenCipher } from './crypto/tokenCipher';
import { createLogSerializer } from './errors';
import { createApp } from './http/app';
import { EBAY_SCOPES, EbayService, redactAxiosError } from './services/ebayService';
import { PrismaAccountStore } from './store/prismaAccountStore';
import { createPrismaClient } from './store/prismaClient';
import { redactPrismaLog } from './store/prismaErrors';
import { PrismaTokenStore } from './store/prismaTokenStore';

const logSafe = createLogSerializer([redactAxiosError, redactPrismaLog]);

async function main(): Promise<void> {
  const config = loadConfig();
  const prisma = createPrismaClient(config.database.url);
  const accountStore = new PrismaAccountStore(prisma);
  const tokenStore = new PrismaTokenStore(prisma, createTokenCipher(config.tokenEncryption.key));

  // The legacy single-account OAuth flow stores its tokens on a default account.
  const accountId = await accountStore.ensureDefaultAccount({
    marketplaceId: config.ebay.marketplaceId,
    scopes: EBAY_SCOPES,
  });
  // Tokens are read on first use: an unreadable account never blocks the startup.
  const ebayService = new EbayService(config.ebay, { tokenStore, accountStore, accountId });
  const app = createApp({ services: { ebayService }, http: config.http, logSerializer: logSafe });

  app.listen(config.server.port, () => {
    console.log(`Server listening on port ${config.server.port}`);
  });
}

main().catch((error: unknown) => {
  if (error instanceof ConfigError) {
    console.error(error.message);
  } else {
    console.error('Server failed to start:', logSafe(error));
  }
  process.exit(1);
});
