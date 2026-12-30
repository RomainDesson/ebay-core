import { createHash } from 'node:crypto';
import dotenv from 'dotenv';
import { API_KEY_SCOPES, ConfigError, loadConfig, parseConfig } from '.';

// Never read the real .env file from tests.
jest.mock('dotenv');

const VALID_KEY = Buffer.alloc(32, 7);
const GATEWAY_API_KEY = 'test-gateway-api-key-0123456789abcdef';
const OAUTH_STATE_SECRET = 'test-oauth-state-secret-0123456789abcdef';

const validEnv = (overrides: Record<string, string | undefined> = {}) => ({
  EBAY_APP_ID: 'App-123',
  EBAY_CERT_ID: 'Cert-456',
  EBAY_DEV_ID: 'Dev-789',
  EBAY_RUNAME: 'My-RuName',
  EBAY_SANDBOX: 'true',
  EBAY_MARKETPLACE_ID: 'EBAY_DE',
  PORT: '8080',
  RATE_LIMIT_WINDOW_MS: '60000',
  RATE_LIMIT_MAX: '50',
  RATE_LIMIT_PUBLIC_MAX: '5',
  TRUST_PROXY: '2',
  CORS_ORIGINS: 'https://a.example, https://b.example,',
  GATEWAY_API_KEY,
  DATABASE_URL: 'postgresql://ebay:secret@localhost:5432/ebay_core',
  TOKEN_ENCRYPTION_KEY: VALID_KEY.toString('base64'),
  OAUTH_STATE_SECRET,
  ...overrides,
});

/** Runs parseConfig and returns the thrown ConfigError (fails if nothing / something else is thrown). */
const captureConfigError = (env: Record<string, string | undefined>): ConfigError => {
  try {
    parseConfig(env);
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return error as ConfigError;
  }
  throw new Error('Expected parseConfig to throw a ConfigError');
};

const REQUIRED_VARS = [
  'EBAY_APP_ID',
  'EBAY_CERT_ID',
  'EBAY_DEV_ID',
  'EBAY_RUNAME',
  'EBAY_SANDBOX',
  'GATEWAY_API_KEY',
  'DATABASE_URL',
  'TOKEN_ENCRYPTION_KEY',
  'OAUTH_STATE_SECRET',
] as const;

describe('parseConfig', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('should map a complete valid environment to a typed config', () => {
    expect(parseConfig(validEnv())).toEqual({
      server: { port: 8080 },
      http: {
        apiKey: GATEWAY_API_KEY,
        rateLimit: { windowMs: 60000, max: 50, publicMax: 5 },
        trustProxy: 2,
        corsOrigins: ['https://a.example', 'https://b.example'],
        scopedApiKeys: [],
      },
      database: { url: 'postgresql://ebay:secret@localhost:5432/ebay_core' },
      tokenEncryption: { key: VALID_KEY },
      oauth: { stateSecret: OAUTH_STATE_SECRET, returnUrls: [] },
      ebay: {
        appId: 'App-123',
        certId: 'Cert-456',
        devId: 'Dev-789',
        ruName: 'My-RuName',
        sandbox: true,
        marketplaceId: 'EBAY_DE',
      },
      log: { level: 'info' },
    });
  });

  it('should reject an OAUTH_STATE_SECRET shorter than 32 characters without echoing it', () => {
    const short = 'short-state-secret-MARKER';
    const error = captureConfigError(validEnv({ OAUTH_STATE_SECRET: short }));

    expect(error.issues).toHaveLength(1);
    expect(error.issues[0]).toContain('OAUTH_STATE_SECRET');
    expect(error.issues[0]).toContain('32');
    expect(error.message).not.toContain(short);
  });

  it('should parse EBAY_SANDBOX "false" as false', () => {
    expect(parseConfig(validEnv({ EBAY_SANDBOX: 'false' })).ebay.sandbox).toBe(false);
  });

  it('should apply defaults for optional variables', () => {
    const config = parseConfig(
      validEnv({
        PORT: undefined,
        EBAY_MARKETPLACE_ID: undefined,
        RATE_LIMIT_WINDOW_MS: undefined,
        RATE_LIMIT_MAX: undefined,
        RATE_LIMIT_PUBLIC_MAX: undefined,
        TRUST_PROXY: undefined,
        CORS_ORIGINS: undefined,
      }),
    );

    expect(config.server.port).toBe(3000);
    expect(config.ebay.marketplaceId).toBe('EBAY_FR');
    expect(config.http.rateLimit).toEqual({
      windowMs: 900000,
      max: 100,
      publicMax: 20,
    });
    expect(config.http.trustProxy).toBe(0);
    expect(config.http.corsOrigins).toEqual([]);
  });

  it('should not read process.env', () => {
    const original = process.env.EBAY_APP_ID;
    process.env.EBAY_APP_ID = 'from-process-env';
    try {
      expect(parseConfig(validEnv()).ebay.appId).toBe('App-123');
      const error = captureConfigError(validEnv({ EBAY_APP_ID: undefined }));
      expect(error.message).toContain('EBAY_APP_ID');
    } finally {
      if (original === undefined) delete process.env.EBAY_APP_ID;
      else process.env.EBAY_APP_ID = original;
    }
  });

  describe.each(REQUIRED_VARS)('required variable %s', (name) => {
    it('should throw a ConfigError naming the variable when missing', () => {
      const error = captureConfigError(validEnv({ [name]: undefined }));

      expect(error.message).toContain(name);
      expect(error.issues).toHaveLength(1);
      expect(error.issues[0]).toContain(name);
    });

    it('should throw a ConfigError naming the variable when empty', () => {
      const error = captureConfigError(validEnv({ [name]: '' }));

      expect(error.message).toContain(name);
      expect(error.issues).toHaveLength(1);
      expect(error.issues[0]).toContain(name);
    });
  });

  it.each(['oui', '1', 'TRUE', 'yes', 'False'])(
    'should reject EBAY_SANDBOX=%p with an error naming EBAY_SANDBOX',
    (value) => {
      const error = captureConfigError(validEnv({ EBAY_SANDBOX: value }));

      expect(error.issues).toHaveLength(1);
      expect(error.issues[0]).toContain('EBAY_SANDBOX');
      expect(error.message).toContain('EBAY_SANDBOX');
    },
  );

  it.each(['abc', '0', '-1', '3.5'])('should reject PORT=%p with an error naming PORT', (value) => {
    const error = captureConfigError(validEnv({ PORT: value }));

    expect(error.issues).toHaveLength(1);
    expect(error.issues[0]).toContain('PORT');
    expect(error.message).toContain('PORT');
  });

  it.each([
    'postgres://ebay:secret@db:5432/ebay_core',
    'postgresql://ebay:secret@localhost:5432/ebay_core?schema=public',
  ])('should accept DATABASE_URL=%p', (value) => {
    expect(parseConfig(validEnv({ DATABASE_URL: value })).database.url).toBe(value);
  });

  it.each(['mysql://x', 'localhost:5432', 'http://localhost:5432/db', 'postgres:/x'])(
    'should reject DATABASE_URL=%p with an error naming DATABASE_URL',
    (value) => {
      const error = captureConfigError(validEnv({ DATABASE_URL: value }));

      expect(error.issues).toHaveLength(1);
      expect(error.issues[0]).toContain('DATABASE_URL');
      expect(error.message).toContain('DATABASE_URL');
    },
  );

  it('should decode TOKEN_ENCRYPTION_KEY into a 32-byte Buffer', () => {
    const key = parseConfig(validEnv()).tokenEncryption.key;

    expect(Buffer.isBuffer(key)).toBe(true);
    expect(key).toHaveLength(32);
    expect(key.equals(VALID_KEY)).toBe(true);
  });

  it.each([
    ['a 16-byte key', Buffer.alloc(16, 1).toString('base64')],
    ['a 31-byte key', Buffer.alloc(31, 1).toString('base64')],
    ['a 33-byte key', Buffer.alloc(33, 1).toString('base64')],
    ['a 64-byte key', Buffer.alloc(64, 1).toString('base64')],
  ])(
    'should reject TOKEN_ENCRYPTION_KEY as %s with an error mentioning 32 bytes',
    (_label, value) => {
      const error = captureConfigError(validEnv({ TOKEN_ENCRYPTION_KEY: value }));

      expect(error.issues).toHaveLength(1);
      expect(error.issues[0]).toContain('TOKEN_ENCRYPTION_KEY');
      expect(error.issues[0]).toContain('32 bytes');
    },
  );

  it.each([
    ['not base64', 'not base64!!'],
    ['a 44-char string with invalid chars', `${'*'.repeat(43)}=`],
    [
      'a 44-char string with an inner space',
      `${VALID_KEY.toString('base64').slice(0, 20)} ${VALID_KEY.toString('base64').slice(21)}`,
    ],
  ])('should reject TOKEN_ENCRYPTION_KEY as %s', (_label, value) => {
    const error = captureConfigError(validEnv({ TOKEN_ENCRYPTION_KEY: value }));

    expect(error.issues).toHaveLength(1);
    expect(error.issues[0]).toContain('TOKEN_ENCRYPTION_KEY');
    expect(error.message).toContain('TOKEN_ENCRYPTION_KEY');
  });

  describe.each(['RATE_LIMIT_WINDOW_MS', 'RATE_LIMIT_MAX', 'RATE_LIMIT_PUBLIC_MAX'])(
    'optional variable %s',
    (name) => {
      it.each(['abc', '0', '-1', '3.5', ''])(
        'should reject %p with an error naming it',
        (value) => {
          const error = captureConfigError(validEnv({ [name]: value }));

          expect(error.issues).toHaveLength(1);
          expect(error.issues[0]).toContain(name);
          expect(error.message).toContain(name);
        },
      );
    },
  );

  describe('GATEWAY_API_KEY', () => {
    it('should accept a 32-character key and expose it as http.apiKey', () => {
      const key = 'k'.repeat(32);

      expect(parseConfig(validEnv({ GATEWAY_API_KEY: key })).http.apiKey).toBe(key);
    });

    it.each([
      ['missing', undefined],
      ['empty', ''],
      ['31 characters long', 'k'.repeat(31)],
    ])('should throw a ConfigError when %s', (_label, value) => {
      const error = captureConfigError(validEnv({ GATEWAY_API_KEY: value }));

      expect(error.issues).toHaveLength(1);
      expect(error.issues[0].startsWith('GATEWAY_API_KEY')).toBe(true);
      expect(error.message).toContain('GATEWAY_API_KEY');
    });

    it('should never include the key value in the error message', () => {
      const tooShort = 'short-secret-value-xyz';

      const error = captureConfigError(validEnv({ GATEWAY_API_KEY: tooShort }));

      expect(error.message).not.toContain(tooShort);
      for (const issue of error.issues) {
        expect(issue).not.toContain(tooShort);
      }
    });
  });

  describe('GATEWAY_READONLY_API_KEY', () => {
    const readOnly = 'r'.repeat(32);

    it.each([
      ['absent', undefined],
      ['empty', ''],
    ])('should leave http.readOnlyApiKey undefined when %s', (_label, value) => {
      // Given / When
      const config = parseConfig(validEnv({ GATEWAY_READONLY_API_KEY: value }));

      // Then
      expect(config.http.readOnlyApiKey).toBeUndefined();
    });

    it('should expose the key as http.readOnlyApiKey', () => {
      // Given / When
      const config = parseConfig(validEnv({ GATEWAY_READONLY_API_KEY: readOnly }));

      // Then
      expect(config.http.readOnlyApiKey).toBe(readOnly);
      expect(config.http.apiKey).toBe(GATEWAY_API_KEY);
    });

    it('should reject a key shorter than 32 characters without echoing it', () => {
      // Given
      const tooShort = 'short-readonly-MARKER';

      // When
      const error = captureConfigError(validEnv({ GATEWAY_READONLY_API_KEY: tooShort }));

      // Then
      expect(error.issues).toHaveLength(1);
      expect(error.issues[0].startsWith('GATEWAY_READONLY_API_KEY:')).toBe(true);
      expect(error.message).not.toContain(tooShort);
    });

    it('should reject a key equal to GATEWAY_API_KEY without echoing it', () => {
      // Given / When
      const error = captureConfigError(validEnv({ GATEWAY_READONLY_API_KEY: GATEWAY_API_KEY }));

      // Then
      expect(error.issues).toHaveLength(1);
      expect(error.issues[0].startsWith('GATEWAY_READONLY_API_KEY:')).toBe(true);
      expect(error.issues[0]).toContain('GATEWAY_API_KEY');
      expect(error.message).not.toContain(GATEWAY_API_KEY);
    });
  });

  describe('GATEWAY_SCOPED_KEYS', () => {
    const sha = (value: string) => createHash('sha256').update(value).digest('hex');
    const HASH = 'a'.repeat(64);
    const entry = (overrides: Record<string, unknown> = {}) => ({
      name: 'facturbay',
      sha256: HASH,
      scopes: ['read', 'accounts:connect'],
      ...overrides,
    });
    const envWith = (value: unknown, extra: Record<string, string | undefined> = {}) =>
      validEnv({
        GATEWAY_SCOPED_KEYS: typeof value === 'string' ? value : JSON.stringify(value),
        ...extra,
      });

    it.each([
      ['absent', undefined],
      ['empty', ''],
    ])('should expose an empty http.scopedApiKeys when %s', (_label, value) => {
      // Given / When
      const config = parseConfig(validEnv({ GATEWAY_SCOPED_KEYS: value }));

      // Then
      expect(config.http.scopedApiKeys).toEqual([]);
    });

    it('should expose a valid entry as http.scopedApiKeys', () => {
      // Given
      const other = entry({
        name: 'reader-2',
        sha256: 'b'.repeat(64),
        scopes: ['read'],
      });

      // When
      const config = parseConfig(envWith([entry(), other]));

      // Then
      expect(config.http.scopedApiKeys).toEqual([
        {
          name: 'facturbay',
          sha256: HASH,
          scopes: ['read', 'accounts:connect'],
        },
        { name: 'reader-2', sha256: 'b'.repeat(64), scopes: ['read'] },
      ]);
    });

    it('should expose the known scopes', () => {
      // Given / When / Then
      expect(API_KEY_SCOPES).toEqual([
        'read',
        'accounts:connect',
        'listings:write',
        'listings:validate',
        'messages:send',
        'messages:read',
      ]);
    });

    it('should accept the listings:validate scope', () => {
      // Given
      const scopes = ['listings:validate'];

      // When
      const config = parseConfig(envWith([entry({ scopes })]));

      // Then
      expect(config.http.scopedApiKeys).toEqual([{ name: 'facturbay', sha256: HASH, scopes }]);
    });

    it('should accept the messages:send scope', () => {
      // Given
      const scopes = ['messages:send'];

      // When
      const config = parseConfig(envWith([entry({ scopes })]));

      // Then
      expect(config.http.scopedApiKeys).toEqual([{ name: 'facturbay', sha256: HASH, scopes }]);
    });

    it('should accept the listings:write scope', () => {
      // Given
      const scopes = ['read', 'listings:write'];

      // When
      const config = parseConfig(envWith([entry({ scopes })]));

      // Then
      expect(config.http.scopedApiKeys).toEqual([{ name: 'facturbay', sha256: HASH, scopes }]);
    });

    it.each([
      ['unreadable JSON', 'not-json-MARKER'],
      ['a JSON object', '{"name":"x-MARKER"}'],
      ['a name with an uppercase letter', [entry({ name: 'Bad-MARKER' })]],
      ['a name starting with a dash', [entry({ name: '-bad-marker' })]],
      ['a name of 41 characters', [entry({ name: `a${'b'.repeat(40)}` })]],
      ['an empty name', [entry({ name: '' })]],
      ['a sha256 of 63 characters', [entry({ sha256: 'a'.repeat(63) })]],
      ['an uppercase sha256', [entry({ sha256: 'A'.repeat(64) })]],
      ['a non-hex sha256', [entry({ sha256: 'g'.repeat(64) })]],
      ['empty scopes', [entry({ scopes: [] })]],
      ['an unknown scope', [entry({ scopes: ['read', 'admin-MARKER'] })]],
      ['a duplicated scope', [entry({ scopes: ['read', 'read'] })]],
      ['missing scopes', [{ name: 'facturbay', sha256: HASH }]],
      ['an unknown entry key', [entry({ extra: 'MARKER' })]],
      ['two equal names', [entry(), entry({ sha256: 'b'.repeat(64) })]],
      ['two equal sha256', [entry(), entry({ name: 'other' })]],
    ])(
      'should refuse %s with a GATEWAY_SCOPED_KEYS issue that never echoes the value',
      (_label, value) => {
        // Given / When
        const error = captureConfigError(envWith(value));

        // Then
        expect(error.issues.length).toBeGreaterThan(0);
        for (const issue of error.issues) {
          expect(issue.startsWith('GATEWAY_SCOPED_KEYS:')).toBe(true);
        }
        expect(error.message).not.toContain('MARKER');
        expect(error.message).not.toContain('marker');
        expect(error.message).not.toContain(HASH);
      },
    );

    it('should expose a valid rateLimitMax on its entry', () => {
      // Given / When
      const config = parseConfig(envWith([entry({ rateLimitMax: 600 })]));

      // Then
      expect(config.http.scopedApiKeys).toEqual([
        {
          name: 'facturbay',
          sha256: HASH,
          scopes: ['read', 'accounts:connect'],
          rateLimitMax: 600,
        },
      ]);
    });

    it('should not add a rateLimitMax key to an entry that has none', () => {
      // Given / When
      const config = parseConfig(envWith([entry()]));

      // Then
      expect(config.http.scopedApiKeys[0]).not.toHaveProperty('rateLimitMax');
    });

    it.each([
      ['zero', 0],
      ['negative', -5],
      ['non-integer', 1.5],
      ['a string', '600'],
    ])('should refuse a rateLimitMax that is %s without echoing the value', (_label, value) => {
      // Given / When
      const error = captureConfigError(envWith([entry({ rateLimitMax: value })]));

      // Then
      expect(error.issues.length).toBeGreaterThan(0);
      for (const issue of error.issues) {
        expect(issue.startsWith('GATEWAY_SCOPED_KEYS:')).toBe(true);
      }
      expect(error.message).not.toContain(HASH);
      expect(error.message).not.toContain(String(value));
    });

    it('should refuse a sha256 equal to the fingerprint of GATEWAY_API_KEY', () => {
      // Given
      const value = [entry({ sha256: sha(GATEWAY_API_KEY) })];

      // When
      const error = captureConfigError(envWith(value));

      // Then
      expect(error.issues[0].startsWith('GATEWAY_SCOPED_KEYS:')).toBe(true);
      expect(error.message).not.toContain(sha(GATEWAY_API_KEY));
      expect(error.message).not.toContain(GATEWAY_API_KEY);
    });

    it('should refuse a sha256 equal to the fingerprint of GATEWAY_READONLY_API_KEY', () => {
      // Given
      const readOnly = 'r'.repeat(32);
      const value = [entry({ sha256: sha(readOnly) })];

      // When
      const error = captureConfigError(envWith(value, { GATEWAY_READONLY_API_KEY: readOnly }));

      // Then
      expect(error.issues[0].startsWith('GATEWAY_SCOPED_KEYS:')).toBe(true);
      expect(error.message).not.toContain(sha(readOnly));
      expect(error.message).not.toContain(readOnly);
    });
  });

  describe('OAUTH_RETURN_URLS', () => {
    it.each([
      ['absent', undefined],
      ['empty', ''],
      ['only separators and blanks', ' , ,'],
    ])('should default oauth.returnUrls to [] when %s', (_label, value) => {
      // Given / When
      const config = parseConfig(validEnv({ OAUTH_RETURN_URLS: value }));

      // Then
      expect(config.oauth.returnUrls).toEqual([]);
    });

    it('should split on commas, trim and keep each URL as written', () => {
      // Given
      const value = ' https://app.example.com/connected?tab=ebay , https://b.example/done/,';

      // When
      const config = parseConfig(validEnv({ OAUTH_RETURN_URLS: value }));

      // Then
      expect(config.oauth.returnUrls).toEqual([
        'https://app.example.com/connected?tab=ebay',
        'https://b.example/done/',
      ]);
    });

    it.each([
      ['an http: URL', 'http://app.example.com/done'],
      ['a non-URL', 'not a url'],
      ['a relative URL', '/done'],
      ['a URL with a fragment', 'https://app.example.com/done#top'],
      ['a good URL followed by a bad one', 'https://app.example.com/done,http://bad.example'],
    ])('should refuse %s with an OAUTH_RETURN_URLS issue', (_label, value) => {
      // Given / When
      const error = captureConfigError(validEnv({ OAUTH_RETURN_URLS: value }));

      // Then
      expect(error.issues.length).toBeGreaterThan(0);
      expect(error.issues[0].startsWith('OAUTH_RETURN_URLS:')).toBe(true);
    });
  });

  it('should never include the TOKEN_ENCRYPTION_KEY value in the error message', () => {
    const shortKey = Buffer.alloc(16, 9).toString('base64');

    const error = captureConfigError(validEnv({ TOKEN_ENCRYPTION_KEY: shortKey }));

    expect(error.message).not.toContain(shortKey);
  });

  it('should list every invalid variable at once', () => {
    const error = captureConfigError(
      validEnv({
        EBAY_APP_ID: undefined,
        EBAY_RUNAME: '',
        EBAY_SANDBOX: 'oui',
        PORT: 'abc',
        RATE_LIMIT_MAX: '0',
      }),
    );

    expect(error.issues).toHaveLength(5);
    for (const name of ['EBAY_APP_ID', 'EBAY_RUNAME', 'EBAY_SANDBOX', 'PORT', 'RATE_LIMIT_MAX']) {
      expect(error.issues.some((issue) => issue.includes(name))).toBe(true);
      expect(error.message).toContain(name);
    }
  });

  it('should report all required variables for an empty environment', () => {
    const error = captureConfigError({});

    expect(error.issues).toHaveLength(REQUIRED_VARS.length);
    for (const name of REQUIRED_VARS) {
      expect(error.message).toContain(name);
    }
  });

  it('should ignore the legacy _1 suffixed variables', () => {
    const error = captureConfigError({
      EBAY_APP_ID_1: 'App-123',
      EBAY_CERT_ID_1: 'Cert-456',
      EBAY_DEV_ID_1: 'Dev-789',
      EBAY_RUNAME_1: 'My-RuName',
      EBAY_USERNAME_1: 'seller',
      EBAY_SANDBOX: 'true',
    });

    for (const name of ['EBAY_APP_ID', 'EBAY_CERT_ID', 'EBAY_DEV_ID', 'EBAY_RUNAME']) {
      expect(error.issues.some((issue) => issue.includes(name))).toBe(true);
    }
    expect(error.issues.some((issue) => issue.includes('EBAY_SANDBOX'))).toBe(false);
  });
});

describe('loadConfig', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env = {};
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it('should load .env with dotenv then validate process.env', () => {
    jest.mocked(dotenv.config).mockImplementation(() => {
      Object.assign(process.env, validEnv({ EBAY_SANDBOX: 'false', PORT: undefined }));
      return { parsed: {} };
    });

    const config = loadConfig();

    expect(dotenv.config).toHaveBeenCalledTimes(1);
    expect(config.ebay.appId).toBe('App-123');
    expect(config.ebay.sandbox).toBe(false);
    expect(config.server.port).toBe(3000);
  });

  it('should throw a ConfigError when process.env is invalid', () => {
    jest.mocked(dotenv.config).mockReturnValue({ parsed: {} });
    Object.assign(process.env, validEnv({ EBAY_CERT_ID: undefined }));

    expect(() => loadConfig()).toThrow(ConfigError);
    expect(() => loadConfig()).toThrow(/EBAY_CERT_ID/);
  });
});

describe('DEBUG guard', () => {
  const ENABLING = [
    'ebay:*',
    'ebay:request',
    'ebay:oauth2',
    'ebay:xml:*',
    'foo,ebay:*',
    'foo ebay:request',
    '*',
    'e*',
    'eb*',
    '*bay:*',
    '*,-express:*',
    '*,-ebay:request',
  ];
  const NOT_ENABLING = [
    undefined,
    '',
    'express:*',
    '-ebay:*',
    'foo',
    'EBAY:*',
    '*,-ebay:*',
    'ebay:*,-ebay:*',
    'e*,-ebay:*',
    'ebay:foo',
    'ebayx:*',
    'ebay:*,-ebay:request,-ebay:error,-ebay:oauth2,-ebay:authNAuth,-ebay:xml:request',
  ];

  describe('in production', () => {
    it.each(ENABLING)('should refuse DEBUG=%s without echoing it', (debug) => {
      // Given
      const env = validEnv({ EBAY_SANDBOX: 'false', DEBUG: debug });

      // When
      const error = captureConfigError(env);

      // Then
      const issue = error.issues.find((line) => line.startsWith('DEBUG'));
      expect(issue).toBeDefined();
      expect(issue).not.toContain(debug);
      expect(error.message).not.toContain(debug);
    });

    it('should report the DEBUG issue together with the other issues', () => {
      // Given
      const env = validEnv({
        EBAY_SANDBOX: 'false',
        DEBUG: 'ebay:*',
        EBAY_CERT_ID: undefined,
      });

      // When
      const error = captureConfigError(env);

      // Then
      expect(error.issues.some((line) => line.startsWith('DEBUG'))).toBe(true);
      expect(error.issues.some((line) => line.startsWith('EBAY_CERT_ID'))).toBe(true);
    });

    it.each(NOT_ENABLING)('should accept DEBUG=%j', (debug) => {
      // Given
      const env = validEnv({ EBAY_SANDBOX: 'false', DEBUG: debug });

      // When
      const config = parseConfig(env);

      // Then
      expect(config.ebay.sandbox).toBe(false);
    });
  });

  describe('in sandbox', () => {
    it.each(ENABLING)('should warn once about DEBUG=%s without echoing it', (debug) => {
      // Given
      const warn = jest.fn();

      // When
      parseConfig(validEnv({ EBAY_SANDBOX: 'true', DEBUG: debug }), { warn });

      // Then
      expect(warn).toHaveBeenCalledTimes(1);
      const message = warn.mock.calls[0][0] as string;
      expect(message).toContain('DEBUG');
      expect(message).toMatch(/sandbox/i);
      expect(message).not.toContain(debug);
    });

    it.each(NOT_ENABLING)('should not warn for DEBUG=%j', (debug) => {
      // Given
      const warn = jest.fn();

      // When
      parseConfig(validEnv({ EBAY_SANDBOX: 'true', DEBUG: debug }), { warn });

      // Then
      expect(warn).not.toHaveBeenCalled();
    });

    it('should not require a warn option', () => {
      // Given
      const env = validEnv({ EBAY_SANDBOX: 'true', DEBUG: 'ebay:*' });

      // When / Then
      expect(() => parseConfig(env)).not.toThrow();
    });
  });

  describe('loadConfig', () => {
    const originalEnv = process.env;

    beforeEach(() => {
      jest.clearAllMocks();
      jest.mocked(dotenv.config).mockReturnValue({ parsed: {} });
      process.env = {};
    });

    afterEach(() => {
      process.env = originalEnv;
      jest.restoreAllMocks();
    });

    it('should warn through the injected callback in sandbox', () => {
      // Given
      const warn = jest.fn();
      Object.assign(process.env, validEnv({ EBAY_SANDBOX: 'true', DEBUG: 'ebay:*' }));

      // When
      loadConfig({ warn });

      // Then
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toContain('DEBUG');
    });

    it('should not warn anywhere without a callback', () => {
      // Given
      const consoleWarn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      Object.assign(process.env, validEnv({ EBAY_SANDBOX: 'true', DEBUG: 'ebay:*' }));

      // When
      loadConfig();

      // Then
      expect(consoleWarn).not.toHaveBeenCalled();
    });
  });
});

describe('parseConfig TRUST_PROXY and CORS_ORIGINS', () => {
  const parse = (extra: Record<string, string>) => parseConfig(validEnv(extra));

  it.each([
    ['0', 0],
    ['2', 2],
    ['false', false],
    ['loopback', 'loopback'],
    ['10.0.0.0/8,127.0.0.1', '10.0.0.0/8,127.0.0.1'],
  ])('should parse TRUST_PROXY=%s', (value, expected) => {
    expect(parse({ TRUST_PROXY: value }).http.trustProxy).toBe(expected);
  });

  it.each(['true', ' true '])(
    'should refuse TRUST_PROXY=%j and say what to use instead',
    (value) => {
      // Given
      const env = validEnv({ TRUST_PROXY: value });

      // When
      const error = captureConfigError(env);

      // Then
      const issue = error.issues.find((line) => line.startsWith('TRUST_PROXY'));
      expect(issue).toMatch(/number/i);
      expect(issue).toMatch(/address/i);
    },
  );

  it('should reject an empty TRUST_PROXY', () => {
    expect(() => parse({ TRUST_PROXY: ' ' })).toThrow(/TRUST_PROXY/);
  });

  it('should reject a wildcard in CORS_ORIGINS', () => {
    expect(() => parse({ CORS_ORIGINS: 'https://a.example,*' })).toThrow(/CORS_ORIGINS/);
  });
});

describe('LOG_LEVEL', () => {
  it.each(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])(
    'should accept LOG_LEVEL=%s and expose it as config.log.level',
    (level) => {
      // Given
      const env = validEnv({ LOG_LEVEL: level });

      // When
      const config = parseConfig(env);

      // Then
      expect(config.log).toEqual({ level });
    },
  );

  it('should default to info when LOG_LEVEL is absent', () => {
    // Given
    const env = validEnv({ LOG_LEVEL: undefined });

    // When
    const config = parseConfig(env);

    // Then
    expect(config.log.level).toBe('info');
  });

  it.each(['verbose', 'INFO'])('should reject LOG_LEVEL=%j', (level) => {
    // Given
    const env = validEnv({ LOG_LEVEL: level });

    // When
    const error = captureConfigError(env);

    // Then
    expect(error.issues).toHaveLength(1);
    expect(error.issues[0]).toMatch(/^LOG_LEVEL: must be one of/);
  });
});
