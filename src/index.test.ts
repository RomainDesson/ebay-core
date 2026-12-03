import type { AppConfig } from './config/env';

jest.mock('./config/env', () => ({
  ...jest.requireActual('./config/env'),
  loadConfig: jest.fn(),
}));
jest.mock('./http/app', () => ({ createApp: jest.fn() }));
jest.mock('./services/ebayService', () => ({
  EbayService: Object.assign(jest.fn(), { create: jest.fn() }),
}));
jest.mock('./store/tokenStorage', () => ({ TokenStorage: jest.fn() }));

const config: AppConfig = {
  port: 4321,
  storagePath: '/data/tokens',
  gatewayApiKey: 'test-gateway-api-key-0123456789abcdef',
  ebay: {
    appId: 'App',
    certId: 'Cert',
    devId: 'Dev',
    ruName: 'RuName',
    sandbox: true,
    marketplaceId: 'EBAY_FR',
  },
};

type EnvModule = typeof import('./config/env');
type Mocks = {
  env: EnvModule;
  createApp: jest.Mock;
  EbayService: jest.Mock & { create: jest.Mock };
  TokenStorage: jest.Mock;
  listen: jest.Mock;
};

/** Lets the async bootstrap run until it settles. */
const flush = async () => {
  for (let i = 0; i < 10; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
};

/**
 * Loads src/index.ts in an isolated registry (mocked modules are re-created for each load).
 * `setup` configures the fresh mocks before the module runs.
 */
const startServer = (setup: (mocks: Mocks) => void): Mocks => {
  let mocks!: Mocks;
  jest.isolateModules(() => {
    const env = require('./config/env') as EnvModule;
    const { createApp } = require('./http/app') as { createApp: jest.Mock };
    const { EbayService } = require('./services/ebayService') as {
      EbayService: Mocks['EbayService'];
    };
    const { TokenStorage } = require('./store/tokenStorage') as { TokenStorage: jest.Mock };
    const listen = jest.fn();
    createApp.mockReturnValue({ listen });
    mocks = { env, createApp, EbayService, TokenStorage, listen };
    setup(mocks);
    require('.');
  });
  return mocks;
};

const fakeService = { fake: 'ebayService' };

const validSetup = (mocks: Mocks) => {
  jest.mocked(mocks.env.loadConfig).mockReturnValue(config);
  mocks.EbayService.create.mockResolvedValue(fakeService);
};

describe('src/index (server bootstrap)', () => {
  let logSpy: jest.SpyInstance;
  let errorSpy: jest.SpyInstance;
  let exitSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    // Does not throw: an async bootstrap would turn a throw into an unhandled rejection.
    exitSpy = jest.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('with a valid config', () => {
    it('should create the EbayService through its async factory with a TokenStorage', async () => {
      const { TokenStorage, EbayService } = startServer(validSetup);
      await flush();

      expect(TokenStorage).toHaveBeenCalledTimes(1);
      expect(TokenStorage).toHaveBeenCalledWith('/data/tokens');
      expect(EbayService.create).toHaveBeenCalledTimes(1);
      expect(EbayService.create).toHaveBeenCalledWith(config.ebay, TokenStorage.mock.instances[0]);
      expect(EbayService).not.toHaveBeenCalled();
    });

    it('should create the app with the created service and listen on the configured port', async () => {
      const { createApp, listen } = startServer(validSetup);
      await flush();

      expect(createApp).toHaveBeenCalledTimes(1);
      expect(createApp).toHaveBeenCalledWith({
        ebayService: fakeService,
        apiKey: 'test-gateway-api-key-0123456789abcdef',
      });
      expect(listen).toHaveBeenCalledWith(4321, expect.any(Function));
      expect(exitSpy).not.toHaveBeenCalled();
      expect(errorSpy).not.toHaveBeenCalled();
    });

    it('should only build the app and listen once EbayService.create has resolved', async () => {
      let resolveCreate!: (service: unknown) => void;
      const { createApp, listen } = startServer((mocks) => {
        jest.mocked(mocks.env.loadConfig).mockReturnValue(config);
        mocks.EbayService.create.mockReturnValue(
          new Promise((resolve) => {
            resolveCreate = resolve;
          }),
        );
      });
      await flush();

      expect(createApp).not.toHaveBeenCalled();
      expect(listen).not.toHaveBeenCalled();

      resolveCreate(fakeService);
      await flush();

      expect(createApp).toHaveBeenCalledWith({
        ebayService: fakeService,
        apiKey: config.gatewayApiKey,
      });
      expect(listen).toHaveBeenCalledTimes(1);
    });

    it('should log the port once listening', async () => {
      const { listen } = startServer(validSetup);
      await flush();
      const onListening = listen.mock.calls[0][1] as () => void;

      onListening();

      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('4321'));
    });

    it('should never log the gateway API key at startup', async () => {
      const { listen } = startServer(validSetup);
      await flush();
      const onListening = listen.mock.calls[0][1] as () => void;

      onListening();

      expect(logSpy).toHaveBeenCalled();
      for (const args of [...logSpy.mock.calls, ...errorSpy.mock.calls]) {
        expect(JSON.stringify(args)).not.toContain(config.gatewayApiKey);
      }
    });
  });

  describe('with an invalid config', () => {
    it('should print the ConfigError message and exit with code 1', async () => {
      const { createApp, listen, EbayService } = startServer((mocks) => {
        jest.mocked(mocks.env.loadConfig).mockImplementation(() => {
          throw new mocks.env.ConfigError(['EBAY_APP_ID: required']);
        });
      });
      await flush();

      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('EBAY_APP_ID'));
      expect(exitSpy).toHaveBeenCalledWith(1);
      expect(EbayService.create).not.toHaveBeenCalled();
      expect(createApp).not.toHaveBeenCalled();
      expect(listen).not.toHaveBeenCalled();
    });
  });

  describe('when the startup fails otherwise', () => {
    it('should log the error and exit with code 1 when EbayService.create rejects', async () => {
      const failure = new Error('storage unavailable');
      const { createApp, listen } = startServer((mocks) => {
        jest.mocked(mocks.env.loadConfig).mockReturnValue(config);
        mocks.EbayService.create.mockRejectedValue(failure);
      });
      await flush();

      expect(errorSpy).toHaveBeenCalled();
      expect(exitSpy).toHaveBeenCalledWith(1);
      expect(createApp).not.toHaveBeenCalled();
      expect(listen).not.toHaveBeenCalled();
    });

    it('should log the error and exit with code 1 when loadConfig throws a non-config error', async () => {
      const { createApp } = startServer((mocks) => {
        jest.mocked(mocks.env.loadConfig).mockImplementation(() => {
          throw new Error('boom');
        });
      });
      await flush();

      expect(errorSpy).toHaveBeenCalled();
      expect(exitSpy).toHaveBeenCalledWith(1);
      expect(createApp).not.toHaveBeenCalled();
    });
  });
});
