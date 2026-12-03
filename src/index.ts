import { type AppConfig, ConfigError, loadConfig } from './config/env';
import { createTokenCipher } from './crypto/tokenCipher';
import { createApp } from './http/app';
import { EBAY_SCOPES, EbayService } from './services/ebayService';
import { PrismaAccountStore } from './store/prismaAccountStore';
import { createPrismaClient } from './store/prismaClient';
import { PrismaTokenStore } from './store/prismaTokenStore';

function readConfigOrExit(): AppConfig {
  try {
    return loadConfig();
  } catch (error) {
    if (error instanceof ConfigError) {
      console.error(error.message);
      process.exit(1);
    }
    throw error;
  }
}

async function bootstrap(): Promise<void> {
  const config = readConfigOrExit();

  const prisma = createPrismaClient(config.database.url);
  const accountStore = new PrismaAccountStore(prisma);
  const tokenStore = new PrismaTokenStore(
    prisma,
    createTokenCipher(config.security.tokenEncryptionKey),
  );

  let accountId: string;
  try {
    // The legacy single-account OAuth flow stores its tokens on a default account.
    accountId = await accountStore.ensureDefaultAccount({
      marketplaceId: config.ebay.marketplaceId,
      scopes: EBAY_SCOPES,
    });
  } catch (error) {
    console.error(`Cannot reach the database: ${(error as Error).message}`);
    process.exit(1);
  }

  const ebayService = new EbayService(config.ebay, { tokenStore, accountStore, accountId });
  const app = createApp({ ebayService });

  app.listen(config.port, () => {
    console.log(`Server listening on port ${config.port}`);
    console.log(`Endpoint available: GET http://localhost:${config.port}/api/listings`);
  });
}

/** Bootstrap promise (awaited by tests). */
export const ready = bootstrap();
