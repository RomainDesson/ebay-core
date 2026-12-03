import type { AppConfig } from './config/env';

jest.mock('./config/env', () => ({
  ...jest.requireActual('./config/env'),
  loadConfig: jest.fn(),
}));
jest.mock('./http/app', () => ({ createApp: jest.fn() }));
jest.mock('./services/ebayService', () => ({
  EbayService: jest.fn(),
  EBAY_SCOPES: ['scope-a', 'scope-b'],
}));
jest.mock('./store/prismaClient', () => ({ createPrismaClient: jest.fn() }));
jest.mock('./crypto/tokenCipher', () => ({ createTokenCipher: jest.fn() }));
jest.mock('./store/prismaTokenStore', () => ({ PrismaTokenStore: jest.fn() }));
jest.mock('./store/prismaAccountStore', () => ({ PrismaAccountStore: jest.fn() }));

const ACCOUNT_ID = '00000000-0000-4000-8000-000000000001';

const config: AppConfig = {
  port: 4321,
  storagePath: '/data/tokens',
  database: { url: 'postgresql://ebay:secret@localhost:5432/ebay_core' },
  security: { tokenEncryptionKey: Buffer.alloc(32, 7) },
  ebay: {
    appId: 'App',
    certId: 'Cert',
    devId: 'Dev',
    ruName: 'RuName',
    sandbox: true,
    marketplaceId: 'EBAY_FR',
  },
};

const EXIT = new Error('process.exit called');

interface Mocks {
  env: typeof import('./config/env');
  createApp: jest.Mock;
  EbayService: jest.Mock;
  createPrismaClient: jest.Mock;
  createTokenCipher: jest.Mock;
  PrismaTokenStore: jest.Mock;
  PrismaAccountStore: jest.Mock;
  tokenStore: { get: jest.Mock; save: jest.Mock };
  accountStore: { ensureDefaultAccount: jest.Mock; setStatus: jest.Mock };
  ensureDefaultAccount: jest.Mock;
  listen: jest.Mock;
  prisma: object;
  cipher: object;
}

let setup: (mocks: Mocks) => void;

/**
 * Loads src/index.ts in an isolated registry; returns the mocks of that registry
 * (the mocked modules are re-created for each isolated load) and the `ready` promise.
 */
const startServer = () => {
  let mocks!: Mocks;
  let ready!: Promise<void>;
  jest.isolateModules(() => {
    const env = require('./config/env') as typeof import('./config/env');
    const { createApp } = require('./http/app') as { createApp: jest.Mock };
    const { EbayService } = require('./services/ebayService') as { EbayService: jest.Mock };
    const { createPrismaClient } = require('./store/prismaClient') as {
      createPrismaClient: jest.Mock;
    };
    const { createTokenCipher } = require('./crypto/tokenCipher') as {
      createTokenCipher: jest.Mock;
    };
    const { PrismaTokenStore } = require('./store/prismaTokenStore') as {
      PrismaTokenStore: jest.Mock;
    };
    const { PrismaAccountStore } = require('./store/prismaAccountStore') as {
      PrismaAccountStore: jest.Mock;
    };
    const listen = jest.fn();
    const prisma = { kind: 'prisma' };
    const cipher = { kind: 'cipher' };
    createApp.mockReturnValue({ listen });
    createPrismaClient.mockReturnValue(prisma);
    createTokenCipher.mockReturnValue(cipher);
    const tokenStore = { get: jest.fn(), save: jest.fn() };
    const accountStore = {
      ensureDefaultAccount: jest.fn().mockResolvedValue(ACCOUNT_ID),
      setStatus: jest.fn(),
    };
    const ensureDefaultAccount = accountStore.ensureDefaultAccount;
    PrismaTokenStore.mockImplementation(() => tokenStore);
    PrismaAccountStore.mockImplementation(() => accountStore);
    mocks = {
      env,
      createApp,
      EbayService,
      createPrismaClient,
      createTokenCipher,
      PrismaTokenStore,
      PrismaAccountStore,
      tokenStore,
      accountStore,
      ensureDefaultAccount,
      listen,
      prisma,
      cipher,
    };
    setup(mocks);
    ({ ready } = require('.') as { ready: Promise<void> });
  });
  return { ...mocks, ready };
};

describe('src/index (server bootstrap)', () => {
  let logSpy: jest.SpyInstance;
  let errorSpy: jest.SpyInstance;
  let exitSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    exitSpy = jest.spyOn(process, 'exit').mockImplementation(() => {
      throw EXIT;
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('with a valid config', () => {
    beforeEach(() => {
      setup = ({ env }) => jest.mocked(env.loadConfig).mockReturnValue(config);
    });

    it('should export a ready promise that resolves once the server is started', async () => {
      const { ready } = startServer();

      expect(ready).toBeInstanceOf(Promise);
      await expect(ready).resolves.toBeUndefined();
      expect(exitSpy).not.toHaveBeenCalled();
    });

    it('should connect prisma and build the encrypted token store from the config', async () => {
      const { ready, createPrismaClient, createTokenCipher, PrismaTokenStore, prisma, cipher } =
        startServer();
      await ready;

      expect(createPrismaClient).toHaveBeenCalledTimes(1);
      expect(createPrismaClient).toHaveBeenCalledWith(config.database.url);
      expect(createTokenCipher).toHaveBeenCalledTimes(1);
      expect(createTokenCipher).toHaveBeenCalledWith(config.security.tokenEncryptionKey);
      expect(PrismaTokenStore).toHaveBeenCalledTimes(1);
      expect(PrismaTokenStore).toHaveBeenCalledWith(prisma, cipher);
    });

    it('should build the account store from the prisma client', async () => {
      const { ready, PrismaAccountStore, prisma } = startServer();
      await ready;

      expect(PrismaAccountStore).toHaveBeenCalledTimes(1);
      expect(PrismaAccountStore).toHaveBeenCalledWith(prisma);
    });

    it('should ensure the default account exists with the marketplace and eBay scopes', async () => {
      const { ready, ensureDefaultAccount } = startServer();
      await ready;

      expect(ensureDefaultAccount).toHaveBeenCalledTimes(1);
      expect(ensureDefaultAccount).toHaveBeenCalledWith({
        marketplaceId: 'EBAY_FR',
        scopes: ['scope-a', 'scope-b'],
      });
    });

    it('should wire EbayService to the token store, the account store and the default account', async () => {
      const { ready, EbayService, tokenStore, accountStore } = startServer();
      await ready;

      expect(EbayService).toHaveBeenCalledTimes(1);
      expect(EbayService).toHaveBeenCalledWith(config.ebay, {
        tokenStore,
        accountStore,
        accountId: ACCOUNT_ID,
      });
    });

    it('should never read the tokens at startup', async () => {
      const { ready, tokenStore } = startServer();
      await ready;

      expect(tokenStore.get).not.toHaveBeenCalled();
      expect(tokenStore.save).not.toHaveBeenCalled();
    });

    it('should use the account id returned by ensureDefaultAccount', async () => {
      setup = ({ env, ensureDefaultAccount }) => {
        jest.mocked(env.loadConfig).mockReturnValue(config);
        ensureDefaultAccount.mockResolvedValue('another-account-id');
      };
      const { ready, EbayService } = startServer();
      await ready;

      expect(EbayService.mock.calls[0][1].accountId).toBe('another-account-id');
    });

    it('should create the app with the service and listen on the configured port', async () => {
      const { ready, createApp, EbayService, listen } = startServer();
      await ready;

      expect(createApp).toHaveBeenCalledWith({ ebayService: EbayService.mock.instances[0] });
      expect(listen).toHaveBeenCalledWith(4321, expect.any(Function));
    });

    it('should log the port once listening', async () => {
      const { ready, listen } = startServer();
      await ready;
      const onListening = listen.mock.calls[0][1] as () => void;

      onListening();

      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('4321'));
    });
  });

  describe('when the database is unreachable', () => {
    it('should print an error about the database and exit with code 1', async () => {
      setup = ({ env, ensureDefaultAccount }) => {
        jest.mocked(env.loadConfig).mockReturnValue(config);
        ensureDefaultAccount.mockRejectedValue(new Error('connect ECONNREFUSED 127.0.0.1:5432'));
      };

      const { ready, createApp, listen, EbayService } = startServer();

      await expect(ready).rejects.toBe(EXIT);
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('database'));
      expect(exitSpy).toHaveBeenCalledWith(1);
      expect(EbayService).not.toHaveBeenCalled();
      expect(createApp).not.toHaveBeenCalled();
      expect(listen).not.toHaveBeenCalled();
    });

    it('should log the StoreError message and only strings', async () => {
      const { StoreError } = jest.requireActual(
        './store/prismaErrors',
      ) as typeof import('./store/prismaErrors');
      const failure = new StoreError('ensure default account', {
        name: 'PrismaClientInitializationError',
      });
      setup = ({ env, ensureDefaultAccount }) => {
        jest.mocked(env.loadConfig).mockReturnValue(config);
        ensureDefaultAccount.mockRejectedValue(failure);
      };

      const { ready } = startServer();

      await expect(ready).rejects.toBe(EXIT);
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('database'));
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(failure.message));
      for (const args of errorSpy.mock.calls) {
        for (const arg of args) {
          expect(typeof arg).toBe('string');
        }
      }
    });
  });

  describe('with an invalid config', () => {
    it('should print the ConfigError message and exit with code 1', async () => {
      setup = ({ env }) =>
        jest.mocked(env.loadConfig).mockImplementation(() => {
          throw new env.ConfigError(['EBAY_APP_ID: required']);
        });

      const { ready, createApp, listen, createPrismaClient } = startServer();

      await expect(ready).rejects.toBe(EXIT);
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('EBAY_APP_ID'));
      expect(exitSpy).toHaveBeenCalledWith(1);
      expect(createPrismaClient).not.toHaveBeenCalled();
      expect(createApp).not.toHaveBeenCalled();
      expect(listen).not.toHaveBeenCalled();
    });

    it('should reject ready with any other error without exiting', async () => {
      const boom = new Error('boom');
      setup = ({ env }) =>
        jest.mocked(env.loadConfig).mockImplementation(() => {
          throw boom;
        });

      const { ready, createApp } = startServer();

      await expect(ready).rejects.toBe(boom);
      expect(exitSpy).not.toHaveBeenCalled();
      expect(errorSpy).not.toHaveBeenCalled();
      expect(createApp).not.toHaveBeenCalled();
    });
  });
});
