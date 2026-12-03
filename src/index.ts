import { type AppConfig, ConfigError, loadConfig } from './config/env';
import { createApp } from './http/app';
import { EbayService } from './services/ebayService';
import { TokenStorage } from './store/tokenStorage';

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

const config = readConfigOrExit();
const ebayService = new EbayService(config.ebay, new TokenStorage(config.storagePath));
const app = createApp({ ebayService, apiKey: config.gatewayApiKey });

app.listen(config.port, () => {
  console.log(`Serveur démarré sur le port ${config.port}`);
  console.log(`Endpoint disponible: GET http://localhost:${config.port}/api/listings`);
});
