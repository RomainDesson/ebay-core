import { inspect } from 'node:util';
import { AxiosError, AxiosHeaders, type InternalAxiosRequestConfig } from 'axios';
import { EBayApiError } from 'ebay-api/lib/errors';
import type { AppConfig } from './config/env';
import type { EbayGateway } from './ebay';
import { EBAY_SCOPES } from './ebay';
import { Prisma } from './generated/prisma/client';
import { StoreError } from './store/prismaErrors';

jest.mock('./config/env', () => ({
  ...jest.requireActual('./config/env'),
  loadConfig: jest.fn(),
}));
jest.mock('./http/app', () => ({ createApp: jest.fn() }));
jest.mock('./services/ebayService', () => ({
  ...jest.requireActual('./services/ebayService'),
  EbayService: jest.fn(),
}));
jest.mock('./services/accountService', () => ({
  ...jest.requireActual('./services/accountService'),
  AccountService: jest.fn(),
}));
jest.mock('./store/prismaClient', () => ({ createPrismaClient: jest.fn() }));
jest.mock('./crypto/tokenCipher', () => ({ createTokenCipher: jest.fn() }));
jest.mock('./store/prismaTokenStore', () => ({ PrismaTokenStore: jest.fn() }));
jest.mock('./store/prismaAccountStore', () => ({ PrismaAccountStore: jest.fn() }));

const ACCOUNT_ID = '00000000-0000-4000-8000-000000000001';

const config: AppConfig = {
  server: { port: 4321 },
  http: {
    apiKey: 'test-gateway-api-key-0123456789abcdef',
    rateLimit: { windowMs: 1234, max: 56, publicMax: 56 },
    trustProxy: 1,
    corsOrigins: [],
  },
  storage: { path: '/data/tokens' },
  database: { url: 'postgresql://ebay:secret@localhost:5432/ebay_core' },
  tokenEncryption: { key: Buffer.alloc(32, 7) },
  oauth: { stateSecret: 'test-oauth-state-secret-0123456789abcdef' },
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
interface Mocks {
  env: EnvModule;
  createApp: jest.Mock;
  EbayService: jest.Mock;
  AccountService: jest.Mock;
  createPrismaClient: jest.Mock;
  createTokenCipher: jest.Mock;
  PrismaTokenStore: jest.Mock;
  PrismaAccountStore: jest.Mock;
  tokenStore: { get: jest.Mock; save: jest.Mock };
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
    const { EbayService } = require('./services/ebayService') as { EbayService: jest.Mock };
    const { AccountService } = require('./services/accountService') as {
      AccountService: jest.Mock;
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
    const tokenStore = { get: jest.fn(), save: jest.fn() };
    const accountStore: Record<string, jest.Mock> = {
      ensureDefaultAccount: jest.fn().mockResolvedValue(ACCOUNT_ID),
      setStatus: jest.fn(),
    };
    createApp.mockReturnValue({ listen });
    createPrismaClient.mockReturnValue(prisma);
    createTokenCipher.mockReturnValue(cipher);
    PrismaTokenStore.mockImplementation(() => tokenStore);
    PrismaAccountStore.mockImplementation(() => accountStore);
    mocks = {
      env,
      createApp,
      EbayService,
      AccountService,
      createPrismaClient,
      createTokenCipher,
      PrismaTokenStore,
      PrismaAccountStore,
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
const loggedErrors = (errorSpy: jest.SpyInstance) =>
  errorSpy.mock.calls.flat().map(serialize).join('\n');

const validSetup = (mocks: Mocks) => {
  jest.mocked(mocks.env.loadConfig).mockReturnValue(config);
};

const failingStartup = (failure: unknown) => (mocks: Mocks) => {
  jest.mocked(mocks.env.loadConfig).mockReturnValue(config);
  mocks.accountStore.ensureDefaultAccount.mockRejectedValue(failure);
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

    it('should ensure the default account exists with the marketplace and eBay scopes', async () => {
      const { accountStore } = startServer(validSetup);
      await flush();

      expect(accountStore.ensureDefaultAccount).toHaveBeenCalledTimes(1);
      expect(accountStore.ensureDefaultAccount).toHaveBeenCalledWith({
        marketplaceId: 'EBAY_FR',
        scopes: EBAY_SCOPES,
      });
    });

    it('should wire EbayService to the eBay gateway, the token store and the default account', async () => {
      const { EbayService, tokenStore } = startServer(validSetup);
      await flush();

      expect(EbayService).toHaveBeenCalledTimes(1);
      expect(EbayService).toHaveBeenCalledWith(config.ebay, {
        ebay: expect.objectContaining({ getActiveListings: expect.any(Function) }),
        tokenStore,
        accountId: ACCOUNT_ID,
      });
    });

    it('should give AccountService the same eBay gateway, the account store and the unified scopes', async () => {
      const { EbayService, AccountService, accountStore } = startServer(validSetup);
      await flush();

      expect(AccountService).toHaveBeenCalledTimes(1);
      const deps = AccountService.mock.calls[0][0];
      expect(deps).toMatchObject({
        accountStore,
        marketplaceId: 'EBAY_FR',
        scopes: EBAY_SCOPES,
        defaultAccountId: ACCOUNT_ID,
      });
      expect(deps.ebay).toBe(EbayService.mock.calls[0][1].ebay);
      expect((deps.ebay as EbayGateway).getSellerIdentity).toEqual(expect.any(Function));
      expect(deps.oauthClient.authorizationUrl('st')).toContain('auth.sandbox.ebay.com');
    });

    it('should build the eBay gateway on the token and account stores (no eBay call at startup)', async () => {
      const { EbayService, accountStore, tokenStore } = startServer(validSetup);
      await flush();
      const gateway = EbayService.mock.calls[0][1].ebay as EbayGateway;
      accountStore.get = jest.fn().mockResolvedValue(null);

      await expect(gateway.forAccount(ACCOUNT_ID)).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(accountStore.get).toHaveBeenCalledWith(ACCOUNT_ID);
      expect(tokenStore.get).not.toHaveBeenCalled();
    });

    it('should use the account id returned by ensureDefaultAccount', async () => {
      const { EbayService } = startServer((mocks) => {
        validSetup(mocks);
        mocks.accountStore.ensureDefaultAccount.mockResolvedValue('another-account-id');
      });
      await flush();

      expect(EbayService.mock.calls[0][1].accountId).toBe('another-account-id');
    });

    it('should never read nor write the tokens at startup', async () => {
      const { tokenStore, listen } = startServer(validSetup);
      await flush();

      expect(listen).toHaveBeenCalledTimes(1);
      expect(tokenStore.get).not.toHaveBeenCalled();
      expect(tokenStore.save).not.toHaveBeenCalled();
    });

    it('should create the app with the service, the http config and a log serializer', async () => {
      const { createApp, EbayService, AccountService, listen } = startServer(validSetup);
      await flush();

      expect(createApp).toHaveBeenCalledWith({
        services: {
          ebayService: EbayService.mock.instances[0],
          accountService: AccountService.mock.instances[0],
        },
        http: config.http,
        logSerializer: expect.any(Function),
      });
      expect(listen).toHaveBeenCalledWith(4321, expect.any(Function));
      expect(exitSpy).not.toHaveBeenCalled();
      expect(errorSpy).not.toHaveBeenCalled();
    });

    it('should only build the app and listen once the default account is ensured', async () => {
      let resolveAccount!: (accountId: string) => void;
      const { createApp, listen, EbayService } = startServer((mocks) => {
        validSetup(mocks);
        mocks.accountStore.ensureDefaultAccount.mockReturnValue(
          new Promise((resolve) => {
            resolveAccount = resolve;
          }),
        );
      });
      await flush();

      expect(EbayService).not.toHaveBeenCalled();
      expect(createApp).not.toHaveBeenCalled();
      expect(listen).not.toHaveBeenCalled();

      resolveAccount(ACCOUNT_ID);
      await flush();

      expect(createApp).toHaveBeenCalledTimes(1);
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
      const { createApp, listen, EbayService, createPrismaClient } = startServer((mocks) => {
        jest.mocked(mocks.env.loadConfig).mockImplementation(() => {
          throw new mocks.env.ConfigError(['EBAY_APP_ID: required']);
        });
      });
      await flush();

      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('EBAY_APP_ID'));
      expect(exitSpy).toHaveBeenCalledWith(1);
      expect(createPrismaClient).not.toHaveBeenCalled();
      expect(EbayService).not.toHaveBeenCalled();
      expect(createApp).not.toHaveBeenCalled();
      expect(listen).not.toHaveBeenCalled();
    });
  });

  describe('when the database is unreachable', () => {
    it('should log the error and exit with code 1 without starting the server', async () => {
      const { createApp, listen, EbayService } = startServer(
        failingStartup(new Error('connect ECONNREFUSED 127.0.0.1:5432')),
      );
      await flush();

      expect(errorSpy).toHaveBeenCalled();
      expect(loggedErrors(errorSpy)).toContain('ECONNREFUSED');
      expect(exitSpy).toHaveBeenCalledWith(1);
      expect(EbayService).not.toHaveBeenCalled();
      expect(createApp).not.toHaveBeenCalled();
      expect(listen).not.toHaveBeenCalled();
    });

    it('should log the StoreError message', async () => {
      const failure = new StoreError('ensure default account', {
        name: 'PrismaClientInitializationError',
      });
      startServer(failingStartup(failure));
      await flush();

      expect(loggedErrors(errorSpy)).toContain(failure.message);
      expect(exitSpy).toHaveBeenCalledWith(1);
    });

    it('should never log the message of a raw Prisma error, only its name and code', async () => {
      startServer(failingStartup(rawPrismaError()));
      await flush();

      const output = loggedErrors(errorSpy);
      expect(output).not.toContain(PRISMA_SECRET);
      expect(output).toContain('PrismaClientKnownRequestError');
      expect(output).toContain('P1001');
      expect(exitSpy).toHaveBeenCalledWith(1);
    });
  });

  describe('when the startup fails otherwise', () => {
    it('should log a startup failure through the redacting serializer', async () => {
      startServer(failingStartup(secretAxiosError()));
      await flush();

      const output = loggedErrors(errorSpy);
      for (const secret of SECRETS) expect(output).not.toContain(secret);
      expect(output).toContain('503');
      expect(exitSpy).toHaveBeenCalledWith(1);
    });

    it('should never log the raw startup error', async () => {
      const failure = Object.assign(new Error('disk error'), {
        password: 'SECRET_PASSWORD_MARKER',
      });
      startServer(failingStartup(failure));
      await flush();

      const output = loggedErrors(errorSpy);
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
