import { ConfigError, loadConfig } from './config/env';
import { createLogSerializer } from './errors';
import { createApp } from './http/app';
import { EbayService, redactAxiosError } from './services/ebayService';
import { TokenStorage } from './store/tokenStorage';

const logSafe = createLogSerializer([redactAxiosError]);

async function main(): Promise<void> {
  const config = loadConfig();
  // Saved tokens are loaded before the server accepts any request.
  const ebayService = await EbayService.create(config.ebay, new TokenStorage(config.storage.path));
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
