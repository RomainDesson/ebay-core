import { ConfigError, loadConfig } from './config/env';
import { createTokenCipher } from './crypto/tokenCipher';
import {
  createEbayClientFactory,
  createEbayGateway,
  createEbayOAuthClient,
  redactEbayError,
} from './ebay';
import { createLogSerializer } from './errors';
import { createApp } from './http/app';
import { AccountService } from './services/accountService';
import { ListingService } from './services/listingService';
import { createOAuthStateSigner } from './services/oauthState';
import { OrderService } from './services/orderService';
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

  // Tokens are read on each eBay call, never at startup: an unreadable account blocks nothing.
  const ebay = createEbayGateway({
    clients: createEbayClientFactory({ config: config.ebay, tokenStore, accountStore }),
  });
  const accountService = new AccountService({
    accountStore,
    oauthClient: createEbayOAuthClient(config.ebay),
    ebay,
    stateSigner: createOAuthStateSigner(config.oauth.stateSecret),
    marketplaceId: config.ebay.marketplaceId,
  });
  const listingService = new ListingService({ ebay });
  const orderService = new OrderService({ ebay });
  const app = createApp({
    services: { accountService, listingService, orderService },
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
