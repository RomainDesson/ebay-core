import { inspect } from 'node:util';
import { AxiosError, AxiosHeaders, type InternalAxiosRequestConfig } from 'axios';
import type { AppConfig } from './config/env';

jest.mock('./config/env', () => ({
  ...jest.requireActual('./config/env'),
  loadConfig: jest.fn(),
}));
jest.mock('./http/app', () => ({ createApp: jest.fn() }));
jest.mock('./services/ebayService', () => ({
  ...jest.requireActual('./services/ebayService'),
  EbayService: Object.assign(jest.fn(), { create: jest.fn() }),
}));
jest.mock('./store/tokenStorage', () => ({ TokenStorage: jest.fn() }));

const config: AppConfig = {
  server: { port: 4321 },
  http: { apiKey: 'test-gateway-api-key-0123456789abcdef', rateLimit: { windowMs: 1234, max: 56 } },
  storage: { path: '/data/tokens' },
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

/** Real AxiosError with secrets in its headers, request body and response body. */
const secretAxiosError = () => {
  const requestConfig = {
    method: 'get',
    url: 'https://api.ebay.com/sell/inventory?token=SECRET_QUERY_MARKER',
    headers: new AxiosHeaders({ Authorization: 'Bearer SECRET_ACCESS_MARKER' }),
    data: 'refresh_token=SECRET_REFRESH_MARKER',
  } as InternalAxiosRequestConfig;
  return new AxiosError(
    'Request failed',
    'ERR_BAD_RESPONSE',
    requestConfig,
    {},
    {
      status: 503,
      statusText: 'Unavailable',
      headers: {},
      config: requestConfig,
      data: 'SECRET_BODY_MARKER',
    },
  );
};

const SECRETS = [
  'SECRET_QUERY_MARKER',
  'SECRET_ACCESS_MARKER',
  'SECRET_REFRESH_MARKER',
  'SECRET_BODY_MARKER',
];

const serialize = (value: unknown) => inspect(value, { depth: Infinity });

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

      expect(createApp).toHaveBeenCalledWith({
        services: { ebayService: fakeService },
        http: config.http,
        logSerializer: expect.any(Function),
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

      expect(createApp).toHaveBeenCalledWith(
        expect.objectContaining({ services: { ebayService: fakeService } }),
      );
      expect(listen).toHaveBeenCalledTimes(1);
    });

    it('should give the app a log serializer that redacts axios errors', async () => {
      const { createApp } = startServer(validSetup);
      await flush();
      const { logSerializer } = createApp.mock.calls[0][0] as {
        logSerializer: (error: unknown) => unknown;
      };

      const output = serialize(logSerializer(secretAxiosError()));

      for (const secret of SECRETS) expect(output).not.toContain(secret);
      expect(output).toContain('https://api.ebay.com/sell/inventory');
      expect(output).toContain('503');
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
        expect(JSON.stringify(args)).not.toContain(config.http.apiKey);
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

    it('should log a startup failure through the redacting serializer', async () => {
      startServer((mocks) => {
        jest.mocked(mocks.env.loadConfig).mockReturnValue(config);
        mocks.EbayService.create.mockRejectedValue(secretAxiosError());
      });
      await flush();

      const output = errorSpy.mock.calls.flat().map(serialize).join('\n');
      for (const secret of SECRETS) expect(output).not.toContain(secret);
      expect(output).toContain('503');
      expect(exitSpy).toHaveBeenCalledWith(1);
    });

    it('should never log the raw startup error', async () => {
      const failure = Object.assign(new Error('disk error'), {
        password: 'SECRET_PASSWORD_MARKER',
      });
      startServer((mocks) => {
        jest.mocked(mocks.env.loadConfig).mockReturnValue(config);
        mocks.EbayService.create.mockRejectedValue(failure);
      });
      await flush();

      const output = errorSpy.mock.calls.flat().map(serialize).join('\n');
      expect(output).toContain('disk error');
      expect(output).not.toContain('SECRET_PASSWORD_MARKER');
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
