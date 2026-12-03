import type { AppConfig } from './config/env';

jest.mock('./config/env', () => ({
  ...jest.requireActual('./config/env'),
  loadConfig: jest.fn(),
}));
jest.mock('./http/app', () => ({ createApp: jest.fn() }));
jest.mock('./services/ebayService', () => ({ EbayService: jest.fn() }));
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

const EXIT = new Error('process.exit called');

/**
 * Loads src/index.ts in an isolated registry; returns the mocks of that registry
 * (the mocked modules are re-created for each isolated load).
 */
const startServer = () => {
  let mocks!: {
    env: typeof import('./config/env');
    createApp: jest.Mock;
    EbayService: jest.Mock;
    TokenStorage: jest.Mock;
    listen: jest.Mock;
    app: object;
  };
  let thrown: unknown;
  jest.isolateModules(() => {
    const env = require('./config/env') as typeof import('./config/env');
    const { createApp } = require('./http/app') as { createApp: jest.Mock };
    const { EbayService } = require('./services/ebayService') as { EbayService: jest.Mock };
    const { TokenStorage } = require('./store/tokenStorage') as { TokenStorage: jest.Mock };
    const listen = jest.fn();
    const app = { listen };
    createApp.mockReturnValue(app);
    mocks = { env, createApp, EbayService, TokenStorage, listen, app };
    setup(mocks.env);
    try {
      require('.');
    } catch (error) {
      thrown = error;
    }
  });
  return { ...mocks, thrown };
};

let setup: (env: typeof import('./config/env')) => void;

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
      setup = (env) => jest.mocked(env.loadConfig).mockReturnValue(config);
    });

    it('should wire TokenStorage and EbayService from the config', () => {
      const { thrown, TokenStorage, EbayService } = startServer();

      expect(thrown).toBeUndefined();
      expect(TokenStorage).toHaveBeenCalledTimes(1);
      expect(TokenStorage).toHaveBeenCalledWith('/data/tokens');
      expect(EbayService).toHaveBeenCalledTimes(1);
      expect(EbayService).toHaveBeenCalledWith(config.ebay, TokenStorage.mock.instances[0]);
    });

    it('should create the app with the service and listen on the configured port', () => {
      const { createApp, EbayService, listen } = startServer();

      expect(createApp).toHaveBeenCalledTimes(1);
      expect(createApp).toHaveBeenCalledWith({
        ebayService: EbayService.mock.instances[0],
        apiKey: 'test-gateway-api-key-0123456789abcdef',
      });
      expect(listen).toHaveBeenCalledWith(4321, expect.any(Function));
      expect(exitSpy).not.toHaveBeenCalled();
    });

    it('should log the port once listening', () => {
      const { listen } = startServer();
      const onListening = listen.mock.calls[0][1] as () => void;

      onListening();

      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('4321'));
    });

    it('should never log the gateway API key at startup', () => {
      const { listen } = startServer();
      const onListening = listen.mock.calls[0][1] as () => void;

      onListening();

      expect(logSpy).toHaveBeenCalled();
      for (const args of [...logSpy.mock.calls, ...errorSpy.mock.calls]) {
        expect(JSON.stringify(args)).not.toContain(config.gatewayApiKey);
      }
    });
  });

  describe('with an invalid config', () => {
    it('should print the ConfigError message and exit with code 1', () => {
      setup = (env) =>
        jest.mocked(env.loadConfig).mockImplementation(() => {
          throw new env.ConfigError(['EBAY_APP_ID: required']);
        });

      const { thrown, createApp, listen } = startServer();

      expect(thrown).toBe(EXIT);
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('EBAY_APP_ID'));
      expect(exitSpy).toHaveBeenCalledWith(1);
      expect(createApp).not.toHaveBeenCalled();
      expect(listen).not.toHaveBeenCalled();
    });

    it('should rethrow any other error without exiting', () => {
      const boom = new Error('boom');
      setup = (env) =>
        jest.mocked(env.loadConfig).mockImplementation(() => {
          throw boom;
        });

      const { thrown, createApp } = startServer();

      expect(thrown).toBe(boom);
      expect(exitSpy).not.toHaveBeenCalled();
      expect(errorSpy).not.toHaveBeenCalled();
      expect(createApp).not.toHaveBeenCalled();
    });
  });
});
