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
import { createLogger } from './logging';
import { AccountService } from './services/accountService';
import { FeedbackService } from './services/feedbackService';
import { IdempotencyGuard } from './services/idempotency';
import { ListingService } from './services/listingService';
import { createOAuthStateSigner } from './services/oauthState';
import { OrderService } from './services/orderService';
import { PrismaAccountStore } from './store/prismaAccountStore';
import { createPrismaClient } from './store/prismaClient';
import { redactPrismaLog } from './store/prismaErrors';
import { PrismaIdempotencyStore } from './store/prismaIdempotencyStore';
import { PrismaTokenStore } from './store/prismaTokenStore';

const logSafe = createLogSerializer([redactEbayError, redactPrismaLog]);

// Created before the config is read, so that a config failure is logged like everything else.
const bootstrapLogger = createLogger({ level: 'info' });

async function main(): Promise<void> {
  const config = loadConfig({ warn: (message) => bootstrapLogger.warn(message) });
  const logger = createLogger(config.log);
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
    returnUrls: config.oauth.returnUrls,
    marketplaceId: config.ebay.marketplaceId,
  });
  const idempotency = new IdempotencyGuard({ store: new PrismaIdempotencyStore(prisma) });
  const listingService = new ListingService({ ebay, idempotency });
  const orderService = new OrderService({ ebay, idempotency });
  const feedbackService = new FeedbackService({ ebay });
  const app = createApp({
    services: { accountService, listingService, orderService, feedbackService },
    http: config.http,
    logger,
    logSerializer: logSafe,
  });

  app.listen(config.server.port, () => {
    logger.info({ port: config.server.port }, 'server listening');
  });
}

main().catch((error: unknown) => {
  if (error instanceof ConfigError) {
    bootstrapLogger.error({ issues: error.issues }, 'Invalid configuration');
  } else {
    bootstrapLogger.error({ error: logSafe(error) }, 'Server failed to start');
  }
  process.exit(1);
});
