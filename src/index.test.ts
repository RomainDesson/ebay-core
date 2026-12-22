import { inspect } from 'node:util';
import { AxiosError, AxiosHeaders, type InternalAxiosRequestConfig } from 'axios';
import { EBayApiError } from 'ebay-api/lib/errors';
import type { AppConfig } from './config/env';
import type { EbayGateway } from './ebay';
import { Prisma } from './generated/prisma/client';
import { StoreError } from './store/prismaErrors';

jest.mock('./config/env', () => ({
  ...jest.requireActual('./config/env'),
  loadConfig: jest.fn(),
}));
jest.mock('./http/app', () => ({ createApp: jest.fn() }));
jest.mock('./logging', () => ({ createLogger: jest.fn() }));
jest.mock('./services/accountService', () => ({
  ...jest.requireActual('./services/accountService'),
  AccountService: jest.fn(),
}));
jest.mock('./services/listingService', () => ({
  ...jest.requireActual('./services/listingService'),
  ListingService: jest.fn(),
}));
jest.mock('./services/orderService', () => ({
  ...jest.requireActual('./services/orderService'),
  OrderService: jest.fn(),
}));
jest.mock('./services/feedbackService', () => ({
  ...jest.requireActual('./services/feedbackService'),
  FeedbackService: jest.fn(),
}));
jest.mock('./store/prismaClient', () => ({ createPrismaClient: jest.fn() }));
jest.mock('./crypto/tokenCipher', () => ({ createTokenCipher: jest.fn() }));
jest.mock('./store/prismaTokenStore', () => ({ PrismaTokenStore: jest.fn() }));
jest.mock('./store/prismaAccountStore', () => ({ PrismaAccountStore: jest.fn() }));
jest.mock('./store/prismaIdempotencyStore', () => ({ PrismaIdempotencyStore: jest.fn() }));
jest.mock('./services/idempotency', () => ({
  ...jest.requireActual('./services/idempotency'),
  IdempotencyGuard: jest.fn(),
}));

const ACCOUNT_ID = '5b0e7c1e-0000-4000-8000-000000000001';

const config: AppConfig = {
  server: { port: 4321 },
  http: {
    apiKey: 'test-gateway-api-key-0123456789abcdef',
    rateLimit: { windowMs: 1234, max: 56, publicMax: 56 },
    trustProxy: 0,
    corsOrigins: [],
    scopedApiKeys: [],
  },
  database: { url: 'postgresql://ebay:secret@localhost:5432/ebay_core' },
  log: { level: 'debug' },
  tokenEncryption: { key: Buffer.alloc(32, 7) },
  oauth: {
    stateSecret: 'test-oauth-state-secret-0123456789abcdef',
    returnUrls: ['https://app.example.com/connected'],
  },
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
type FakeLogger = { info: jest.Mock; warn: jest.Mock; error: jest.Mock };
const fakeLogger = (): FakeLogger => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() });
interface Mocks {
  env: EnvModule;
  createApp: jest.Mock;
  createLogger: jest.Mock;
  bootstrapLogger: FakeLogger;
  logger: FakeLogger;
  AccountService: jest.Mock;
  ListingService: jest.Mock;
  OrderService: jest.Mock;
  FeedbackService: jest.Mock;
  createPrismaClient: jest.Mock;
  createTokenCipher: jest.Mock;
  PrismaTokenStore: jest.Mock;
  PrismaAccountStore: jest.Mock;
  PrismaIdempotencyStore: jest.Mock;
  IdempotencyGuard: jest.Mock;
  idempotencyStore: object;
  idempotencyGuard: object;
  tokenStore: { get: jest.Mock; replace: jest.Mock };
  accountStore: Record<string, jest.Mock>;
  listen: jest.Mock;
  prisma: object;
  cipher: object;
}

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
    const { createLogger } = require('./logging') as { createLogger: jest.Mock };
    const { AccountService } = require('./services/accountService') as {
      AccountService: jest.Mock;
    };
    const { ListingService } = require('./services/listingService') as {
      ListingService: jest.Mock;
    };
    const { OrderService } = require('./services/orderService') as {
      OrderService: jest.Mock;
    };
    const { FeedbackService } = require('./services/feedbackService') as {
      FeedbackService: jest.Mock;
    };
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
    const tokenStore = { get: jest.fn(), replace: jest.fn() };
    const accountStore: Record<string, jest.Mock> = {
      markNeedsReauth: jest.fn(),
    };
    const bootstrapLogger = fakeLogger();
    const logger = fakeLogger();
    createLogger.mockReturnValueOnce(bootstrapLogger).mockReturnValueOnce(logger);
    createApp.mockReturnValue({ listen });
    createPrismaClient.mockReturnValue(prisma);
    createTokenCipher.mockReturnValue(cipher);
    PrismaTokenStore.mockImplementation(() => tokenStore);
    PrismaAccountStore.mockImplementation(() => accountStore);
    const { PrismaIdempotencyStore } = require('./store/prismaIdempotencyStore') as {
      PrismaIdempotencyStore: jest.Mock;
    };
    const { IdempotencyGuard } = require('./services/idempotency') as {
      IdempotencyGuard: jest.Mock;
    };
    const idempotencyStore = { reserve: jest.fn(), complete: jest.fn(), release: jest.fn() };
    const idempotencyGuard = { run: jest.fn() };
    PrismaIdempotencyStore.mockImplementation(() => idempotencyStore);
    IdempotencyGuard.mockImplementation(() => idempotencyGuard);
    mocks = {
      env,
      createApp,
      createLogger,
      bootstrapLogger,
      logger,
      AccountService,
      ListingService,
      OrderService,
      FeedbackService,
      createPrismaClient,
      createTokenCipher,
      PrismaTokenStore,
      PrismaAccountStore,
      PrismaIdempotencyStore,
      IdempotencyGuard,
      idempotencyStore,
      idempotencyGuard,
      tokenStore,
      accountStore,
      listen,
      prisma,
      cipher,
    };
    setup(mocks);
    require('.');
  });
  return mocks;
};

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

/** Raw Prisma error whose message echoes query arguments (as Prisma does). */
const PRISMA_SECRET = 'SECRET_PRISMA_QUERY_MARKER';
const rawPrismaError = () =>
  new Prisma.PrismaClientKnownRequestError(
    `Can't reach database server: upsert({ refreshToken: "${PRISMA_SECRET}" })`,
    { code: 'P1001', clientVersion: '7.10.1' },
  );

const serialize = (value: unknown) => inspect(value, { depth: Infinity });
/** Everything either logger received at error level (and warn), as text. */
const loggedErrors = ({ bootstrapLogger, logger }: Mocks) =>
  [...bootstrapLogger.error.mock.calls, ...logger.error.mock.calls]
    .flat()
    .map(serialize)
    .join('\n');

const validSetup = (mocks: Mocks) => {
  jest.mocked(mocks.env.loadConfig).mockReturnValue(config);
};

const failingStartup = (failure: unknown) => (mocks: Mocks) => {
  jest.mocked(mocks.env.loadConfig).mockReturnValue(config);
  mocks.createPrismaClient.mockImplementation(() => {
    throw failure;
  });
};

describe('src/index (server bootstrap)', () => {
  let exitSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    // Does not throw: an async bootstrap would turn a throw into an unhandled rejection.
    exitSpy = jest.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('with a valid config', () => {
    it('should connect prisma and build the encrypted token store from the config', async () => {
      const { createPrismaClient, createTokenCipher, PrismaTokenStore, prisma, cipher } =
        startServer(validSetup);
      await flush();

      expect(createPrismaClient).toHaveBeenCalledTimes(1);
      expect(createPrismaClient).toHaveBeenCalledWith(config.database.url);
      expect(createTokenCipher).toHaveBeenCalledTimes(1);
      expect(createTokenCipher).toHaveBeenCalledWith(config.tokenEncryption.key);
      expect(PrismaTokenStore).toHaveBeenCalledTimes(1);
      expect(PrismaTokenStore).toHaveBeenCalledWith(prisma, cipher);
    });

    it('should build the account store from the prisma client', async () => {
      const { PrismaAccountStore, prisma, cipher } = startServer(validSetup);
      await flush();

      expect(PrismaAccountStore).toHaveBeenCalledTimes(1);
      expect(PrismaAccountStore).toHaveBeenCalledWith(prisma, cipher);
    });

    it('should build the idempotency store on the Prisma client and the guard on that store', async () => {
      const { PrismaIdempotencyStore, IdempotencyGuard, prisma, idempotencyStore } =
        startServer(validSetup);
      await flush();

      expect(PrismaIdempotencyStore).toHaveBeenCalledTimes(1);
      expect(PrismaIdempotencyStore).toHaveBeenCalledWith(prisma);
      expect(IdempotencyGuard).toHaveBeenCalledTimes(1);
      expect(IdempotencyGuard).toHaveBeenCalledWith({ store: idempotencyStore });
    });

    it('should give ListingService the eBay gateway', async () => {
      const { ListingService, idempotencyGuard } = startServer(validSetup);
      await flush();

      expect(ListingService).toHaveBeenCalledTimes(1);
      const deps = ListingService.mock.calls[0][0];
      expect((deps.ebay as EbayGateway).listActiveListings).toEqual(expect.any(Function));
      expect(deps.idempotency).toBe(idempotencyGuard);
    });

    it('should give OrderService the eBay gateway', async () => {
      const { OrderService, idempotencyGuard } = startServer(validSetup);
      await flush();

      expect(OrderService).toHaveBeenCalledTimes(1);
      const deps = OrderService.mock.calls[0][0];
      expect((deps.ebay as EbayGateway).listOrders).toEqual(expect.any(Function));
      expect(deps.idempotency).toBe(idempotencyGuard);
    });

    it('should give AccountService the eBay gateway and the account store, without its own scopes', async () => {
      const { AccountService, accountStore } = startServer(validSetup);
      await flush();

      expect(AccountService).toHaveBeenCalledTimes(1);
      const deps = AccountService.mock.calls[0][0];
      expect(deps).toMatchObject({
        accountStore,
        marketplaceId: 'EBAY_FR',
        returnUrls: ['https://app.example.com/connected'],
      });
      expect(deps).not.toHaveProperty('scopes');
      expect(deps).not.toHaveProperty('defaultAccountId');
      expect((deps.ebay as EbayGateway).getSellerIdentity).toEqual(expect.any(Function));
      expect(deps.oauthClient.authorizationUrl('st')).toContain('auth.sandbox.ebay.com');
    });

    it('should build the eBay gateway on the token and account stores (no eBay call at startup)', async () => {
      const { AccountService, accountStore, tokenStore } = startServer(validSetup);
      await flush();
      const gateway = AccountService.mock.calls[0][0].ebay as EbayGateway;
      accountStore.get = jest.fn().mockResolvedValue(null);

      await expect(gateway.getSellerIdentity(ACCOUNT_ID)).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
      expect(accountStore.get).toHaveBeenCalledWith(ACCOUNT_ID);
      expect(tokenStore.get).not.toHaveBeenCalled();
    });

    it('should never read nor write the tokens at startup', async () => {
      const { tokenStore, listen } = startServer(validSetup);
      await flush();

      expect(listen).toHaveBeenCalledTimes(1);
      expect(tokenStore.get).not.toHaveBeenCalled();
      expect(tokenStore.replace).not.toHaveBeenCalled();
    });

    it('should create the app with the service, the http config and a log serializer', async () => {
      const {
        createApp,
        AccountService,
        ListingService,
        OrderService,
        FeedbackService,
        listen,
        logger,
        ...mocks
      } = startServer(validSetup);
      await flush();

      expect(createApp).toHaveBeenCalledWith({
        services: {
          accountService: AccountService.mock.instances[0],
          listingService: ListingService.mock.instances[0],
          orderService: OrderService.mock.instances[0],
          feedbackService: FeedbackService.mock.instances[0],
        },
        http: config.http,
        logSerializer: expect.any(Function),
        logger,
      });
      expect(listen).toHaveBeenCalledWith(4321, expect.any(Function));
      expect(exitSpy).not.toHaveBeenCalled();
      expect(mocks.bootstrapLogger.error).not.toHaveBeenCalled();
      expect(logger.error).not.toHaveBeenCalled();
    });

    it('should create a bootstrap logger first, then the real one from config.log', async () => {
      const { createLogger, bootstrapLogger, logger, env } = startServer(validSetup);
      await flush();

      expect(createLogger).toHaveBeenCalledTimes(2);
      expect(createLogger).toHaveBeenNthCalledWith(1, { level: 'info' });
      expect(createLogger).toHaveBeenNthCalledWith(2, config.log);
      expect(jest.mocked(env.loadConfig).mock.invocationCallOrder[0]).toBeGreaterThan(
        createLogger.mock.invocationCallOrder[0],
      );
      expect(bootstrapLogger.info).not.toHaveBeenCalled();
      expect(logger.error).not.toHaveBeenCalled();
    });

    it('should route the config warnings to the bootstrap logger', async () => {
      const { env, bootstrapLogger } = startServer(validSetup);
      await flush();
      const { warn } = jest.mocked(env.loadConfig).mock.calls[0][0] as {
        warn: (message: string) => void;
      };

      warn('DEBUG is enabled');

      expect(bootstrapLogger.warn).toHaveBeenCalledWith('DEBUG is enabled');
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

    it('should give the app a log serializer that redacts ebay-api errors', async () => {
      const { createApp } = startServer(validSetup);
      await flush();
      const { logSerializer } = createApp.mock.calls[0][0] as {
        logSerializer: (error: unknown) => unknown;
      };
      const libError = new EBayApiError('SECRET_BODY_MARKER', 'SECRET_BODY_MARKER', {
        req: { headers: { Authorization: 'Bearer SECRET_ACCESS_MARKER' }, url: 'https://x/y' },
        res: { status: 503, data: 'SECRET_BODY_MARKER' },
      } as never);

      const output = serialize(logSerializer(libError));

      for (const secret of SECRETS) expect(output).not.toContain(secret);
      expect(output).toContain('503');
    });

    it('should give the app a log serializer that redacts raw Prisma errors', async () => {
      const { createApp } = startServer(validSetup);
      await flush();
      const { logSerializer } = createApp.mock.calls[0][0] as {
        logSerializer: (error: unknown) => unknown;
      };

      expect(logSerializer(rawPrismaError())).toStrictEqual({
        name: 'PrismaClientKnownRequestError',
        code: 'P1001',
      });
    });

    it('should log the port once listening, through the real logger', async () => {
      const { listen, logger } = startServer(validSetup);
      await flush();
      const onListening = listen.mock.calls[0][1] as () => void;

      onListening();

      expect(logger.info).toHaveBeenCalledWith({ port: 4321 }, 'server listening');
    });

    it('should never log the gateway API key at startup', async () => {
      const { listen, logger, bootstrapLogger } = startServer(validSetup);
      await flush();
      const onListening = listen.mock.calls[0][1] as () => void;

      onListening();

      expect(logger.info).toHaveBeenCalled();
      for (const fake of [logger, bootstrapLogger]) {
        for (const args of [
          ...fake.info.mock.calls,
          ...fake.warn.mock.calls,
          ...fake.error.mock.calls,
        ]) {
          expect(JSON.stringify(args)).not.toContain(config.http.apiKey);
        }
      }
    });
  });

  describe('with an invalid config', () => {
    it('should log the ConfigError issues through the bootstrap logger and exit with code 1', async () => {
      const mocks = startServer((mocks) => {
        jest.mocked(mocks.env.loadConfig).mockImplementation(() => {
          throw new mocks.env.ConfigError(['EBAY_APP_ID: required']);
        });
      });
      await flush();

      const { createApp, listen, createPrismaClient, bootstrapLogger, logger } = mocks;
      expect(bootstrapLogger.error).toHaveBeenCalledTimes(1);
      expect(loggedErrors(mocks)).toContain('EBAY_APP_ID');
      expect(logger.error).not.toHaveBeenCalled();
      expect(exitSpy).toHaveBeenCalledWith(1);
      expect(createPrismaClient).not.toHaveBeenCalled();
      expect(createApp).not.toHaveBeenCalled();
      expect(listen).not.toHaveBeenCalled();
    });
  });

  describe('when the database is unreachable', () => {
    it('should log the error and exit with code 1 without starting the server', async () => {
      const mocks = startServer(failingStartup(new Error('connect ECONNREFUSED 127.0.0.1:5432')));
      await flush();

      const { createApp, listen } = mocks;
      expect(loggedErrors(mocks)).toContain('ECONNREFUSED');
      expect(exitSpy).toHaveBeenCalledWith(1);
      expect(createApp).not.toHaveBeenCalled();
      expect(listen).not.toHaveBeenCalled();
    });

    it('should log the StoreError message', async () => {
      const failure = new StoreError('list accounts', {
        name: 'PrismaClientInitializationError',
      });
      const mocks = startServer(failingStartup(failure));
      await flush();

      expect(loggedErrors(mocks)).toContain(failure.message);
      expect(exitSpy).toHaveBeenCalledWith(1);
    });

    it('should never log the message of a raw Prisma error, only its name and code', async () => {
      const mocks = startServer(failingStartup(rawPrismaError()));
      await flush();

      const output = loggedErrors(mocks);
      expect(output).not.toContain(PRISMA_SECRET);
      expect(output).toContain('PrismaClientKnownRequestError');
      expect(output).toContain('P1001');
      expect(exitSpy).toHaveBeenCalledWith(1);
    });
  });

  describe('when the startup fails otherwise', () => {
    it('should log a startup failure through the redacting serializer', async () => {
      const mocks = startServer(failingStartup(secretAxiosError()));
      await flush();

      const output = loggedErrors(mocks);
      for (const secret of SECRETS) expect(output).not.toContain(secret);
      expect(output).toContain('503');
      expect(exitSpy).toHaveBeenCalledWith(1);
    });

    it('should never log the raw startup error', async () => {
      const failure = Object.assign(new Error('disk error'), {
        password: 'SECRET_PASSWORD_MARKER',
      });
      const mocks = startServer(failingStartup(failure));
      await flush();

      const output = loggedErrors(mocks);
      expect(output).toContain('disk error');
      expect(output).not.toContain('SECRET_PASSWORD_MARKER');
    });

    it('should log the error and exit with code 1 when loadConfig throws a non-config error', async () => {
      const mocks = startServer((mocks) => {
        jest.mocked(mocks.env.loadConfig).mockImplementation(() => {
          throw new Error('boom');
        });
      });
      await flush();

      const { createApp } = mocks;
      expect(loggedErrors(mocks)).toContain('boom');
      expect(exitSpy).toHaveBeenCalledWith(1);
      expect(createApp).not.toHaveBeenCalled();
    });
  });
});
