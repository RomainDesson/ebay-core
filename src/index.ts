import { ConfigError, loadConfig } from './config/env';
import { createTokenCipher } from './crypto/tokenCipher';
import {
  createEbayClientFactory,
  createEbayGateway,
  createEbayOAuthClient,
  EBAY_SCOPES,
  redactEbayError,
} from './ebay';
import { createLogSerializer } from './errors';
import { createApp } from './http/app';
import { AccountService } from './services/accountService';
import { EbayService } from './services/ebayService';
import { createOAuthStateSigner } from './services/oauthState';
import { PrismaAccountStore } from './store/prismaAccountStore';
import { createPrismaClient } from './store/prismaClient';
import { redactPrismaLog } from './store/prismaErrors';
import { PrismaTokenStore } from './store/prismaTokenStore';

const logSafe = createLogSerializer([redactEbayError, redactPrismaLog]);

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
  // Tokens are read on each eBay call, never at startup: an unreadable account blocks nothing.
  const ebay = createEbayGateway({
    clients: createEbayClientFactory({ config: config.ebay, tokenStore, accountStore }),
    config: config.ebay,
  });
  const ebayService = new EbayService(config.ebay, { ebay, tokenStore, accountId });
  const accountService = new AccountService({
    accountStore,
    oauthClient: createEbayOAuthClient(config.ebay),
    ebay,
    stateSigner: createOAuthStateSigner(config.oauth.stateSecret),
    marketplaceId: config.ebay.marketplaceId,
    scopes: EBAY_SCOPES,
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
