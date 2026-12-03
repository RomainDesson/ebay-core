import { ConfigError, loadConfig } from './config/env';
import { toLogSafe } from './errors';
import { createApp } from './http/app';
import { EbayService } from './services/ebayService';
import { TokenStorage } from './store/tokenStorage';

async function main(): Promise<void> {
  const config = loadConfig();
  // Saved tokens are loaded before the server accepts any request.
  const ebayService = await EbayService.create(config.ebay, new TokenStorage(config.storagePath));
  const app = createApp({ ebayService, apiKey: config.gatewayApiKey });

  app.listen(config.port, () => {
    console.log(`Server listening on port ${config.port}`);
  });
}

main().catch((error: unknown) => {
  if (error instanceof ConfigError) {
    console.error(error.message);
  } else {
    console.error('Server failed to start:', toLogSafe(error));
  }
  process.exit(1);
});
