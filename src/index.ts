import { ConfigError, loadConfig } from './config/env';
import { createTokenCipher } from './crypto/tokenCipher';
import { createLogSerializer } from './errors';
import { createApp } from './http/app';
import { AccountService } from './services/accountService';
import {
  ACCOUNT_SCOPES,
  createEbayOAuthClient,
  EBAY_SCOPES,
  EbayService,
  redactAxiosError,
} from './services/ebayService';
import { createOAuthStateSigner } from './services/oauthState';
import { PrismaAccountStore } from './store/prismaAccountStore';
import { createPrismaClient } from './store/prismaClient';
import { redactPrismaLog } from './store/prismaErrors';
import { PrismaTokenStore } from './store/prismaTokenStore';

const logSafe = createLogSerializer([redactAxiosError, redactPrismaLog]);

async function main(): Promise<void> {
  const config = loadConfig();
  const prisma = createPrismaClient(config.database.url);
  const cipher = createTokenCipher(config.tokenEncryption.key);
  const accountStore = new PrismaAccountStore(prisma, cipher);
  const tokenStore = new PrismaTokenStore(prisma, cipher);

  // The legacy single-account OAuth flow stores its tokens on a default account.
  const accountId = await accountStore.ensureDefaultAccount({
    marketplaceId: config.ebay.marketplaceId,
    scopes: EBAY_SCOPES,
  });
  // Tokens are read on first use: an unreadable account never blocks the startup.
  const ebayService = new EbayService(config.ebay, { tokenStore, accountStore, accountId });
  const accountService = new AccountService({
    accountStore,
    oauthClient: createEbayOAuthClient(config.ebay),
    stateSigner: createOAuthStateSigner(config.oauth.stateSecret),
    marketplaceId: config.ebay.marketplaceId,
    scopes: ACCOUNT_SCOPES,
    defaultAccountId: accountId,
  });
  const app = createApp({
    services: { ebayService, accountService },
    http: config.http,
    logSerializer: logSafe,
  });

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
