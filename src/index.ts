import ebayConfig from './config/ebayConfig';
import { createApp } from './http/app';
import { EbayService } from './services/ebayService';

const port = process.env.PORT || 3000;

const ebayService = new EbayService(ebayConfig.accounts.account1);
const app = createApp({ ebayService });

app.listen(port, () => {
  console.log(`Serveur démarré sur le port ${port}`);
  console.log(`Endpoint disponible: GET http://localhost:${port}/api/listings`);
});
