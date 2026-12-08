import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const SHA = 'a'.repeat(39) + '1';
const PREVIOUS_SHA = 'b'.repeat(39) + '2';
const SECRET_COMPOSE = 'secret-marker-pg';
const SECRET_SANDBOX = 'secret-marker-sandbox';
const SECRET_PRODUCTION = 'secret-marker-production';
const SECRETS = [SECRET_COMPOSE, SECRET_SANDBOX, SECRET_PRODUCTION];
const SANDBOX_URL = 'http://127.0.0.1:3000/health';
const PRODUCTION_URL = 'http://127.0.0.1:3001/health';
const WAIT_TIMEOUT = /--wait-timeout[ =][1-9][0-9]*(\s|$)/;

const FAKE_DOCKER = `#!/bin/bash
kind=other
for a in "$@"; do
  case "$a" in pull|up|prune) kind=$a;; esac
done
echo "docker $kind tag=\${EBAY_CORE_TAG-} :: $*" >> "$CALL_LOG"
[ "$kind" = pull ] && [ -n "\${FAKE_PULL_FAIL-}" ] && exit 1
if [ "$kind" = up ]; then
  case " \${FAKE_UP_FAIL_TAGS-} " in *" \${EBAY_CORE_TAG-} "*) exit 1;; esac
  echo "\${EBAY_CORE_TAG-}" > "$STATE_FILE"
fi
exit 0
`;

const FAKE_CURL = `#!/bin/bash
echo "curl :: $*" >> "$CALL_LOG"
[ -n "\${FAKE_CURL_FAIL_URL-}" ] && case "$*" in *"$FAKE_CURL_FAIL_URL"*) exit 22;; esac
if [ -n "\${FAKE_CURL_BAD_BODY_URL-}" ]; then
  case "$*" in *"$FAKE_CURL_BAD_BODY_URL"*) printf '{"status":"down"}'; exit 0;; esac
fi
printf '{"status":"ok"}'
`;

const FAKE_BACKUP = `#!/bin/bash
echo "backup" >> "$CALL_LOG"
[ -n "\${FAKE_BACKUP_FAIL-}" ] && exit 1
exit 0
`;

const FAKE_FLOCK = `#!/bin/bash
echo "flock" >> "$CALL_LOG"
[ -n "\${FAKE_LOCK_BUSY-}" ] && exit 1
exit 0
`;

type Result = { status: number | null; stdout: string; stderr: string };
type Setup = { previousTag?: string; production?: boolean };

/** A scratch VPS directory with the real deploy.sh, its three env files, fake docker/curl/backup and a call log. */
class DeployHarness {
  private readonly dir = mkdtempSync(path.join(tmpdir(), 'deploy-test-'));
  private readonly envFile = path.join(this.dir, '.env');
  private readonly callLog = path.join(this.dir, 'calls.log');
  private readonly appEnvs: Record<string, string> = {};
  readonly initialEnv: string;
  readonly production: boolean;

  constructor({ previousTag, production = false }: Setup = {}) {
    this.production = production;
    mkdirSync(path.join(this.dir, 'bin'));
    const script = path.join(this.dir, 'deploy.sh');
    try {
      copyFileSync(path.join(__dirname, 'deploy.sh'), script);
    } catch (error) {
      this.cleanup();
      throw error;
    }
    chmodSync(script, 0o755);
    this.writeExecutable('backup.sh', FAKE_BACKUP);
    this.writeExecutable('bin/docker', FAKE_DOCKER);
    this.writeExecutable('bin/curl', FAKE_CURL);
    this.writeExecutable('bin/flock', FAKE_FLOCK);
    const tagLine = previousTag ? `EBAY_CORE_TAG=${previousTag}\n` : '';
    this.initialEnv = `POSTGRES_PASSWORD=${SECRET_COMPOSE}\n${tagLine}LOG_LEVEL=info\n`;
    writeFileSync(this.envFile, this.initialEnv, { mode: 0o600 });
    chmodSync(this.envFile, 0o600);
    this.writeAppEnv('.env.sandbox', `GATEWAY_API_KEY=${SECRET_SANDBOX}\n`);
    if (production) this.writeAppEnv('.env.production', `GATEWAY_API_KEY=${SECRET_PRODUCTION}\n`);
  }

  private writeAppEnv(name: string, content: string) {
    writeFileSync(path.join(this.dir, name), content, { mode: 0o600 });
    this.appEnvs[name] = content;
  }

  private writeExecutable(name: string, content: string) {
    const file = path.join(this.dir, name);
    writeFileSync(file, content);
    chmodSync(file, 0o755);
  }

  run(options: { ssh?: string; args?: string[]; fake?: Record<string, string> }): Result {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined) env[key] = value;
    }
    delete env.SSH_ORIGINAL_COMMAND;
    delete env.EBAY_CORE_TAG;
    Object.assign(env, options.fake ?? {}, {
      PATH: `${path.join(this.dir, 'bin')}:${process.env.PATH ?? ''}`,
      CALL_LOG: this.callLog,
      STATE_FILE: path.join(this.dir, 'running-tag'),
    });
    if (options.ssh !== undefined) env.SSH_ORIGINAL_COMMAND = options.ssh;
    const result = spawnSync('bash', [path.join(this.dir, 'deploy.sh'), ...(options.args ?? [])], {
      env,
      encoding: 'utf8',
    });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  }

  calls(): string[] {
    return existsSync(this.callLog)
      ? readFileSync(this.callLog, 'utf8').split('\n').filter(Boolean)
      : [];
  }

  /** Docker calls that pull or start the stack. */
  composeCalls(): string[] {
    return this.calls().filter((line) => /^docker (pull|up) /.test(line));
  }

  /** Calls reduced to `flock`, `backup`, `pull:<tag>`, `up:<tag>`, `prune`, `curl:<port>`. */
  steps(): string[] {
    return this.calls().map((line) => {
      const tag = /tag=(\S*)/.exec(line)?.[1] ?? '';
      if (line === 'flock') return 'flock';
      if (line === 'backup') return 'backup';
      if (line.startsWith('curl')) return `curl:${/:(\d+)\/health/.exec(line)?.[1] ?? '?'}`;
      if (line.startsWith('docker pull')) return `pull:${tag}`;
      if (line.startsWith('docker up')) return `up:${tag}`;
      if (line.startsWith('docker prune')) return 'prune';
      return line;
    });
  }

  /** Steps up to and including the new version's health checks. */
  stepsUntilHealth(): string[] {
    return ['flock', 'backup', `pull:${SHA}`, `up:${SHA}`, 'curl:3000', ...(this.production ? ['curl:3001'] : [])];
  }

  env(): string {
    return readFileSync(this.envFile, 'utf8');
  }

  envMode(): number {
    return statSync(this.envFile).mode & 0o777;
  }

  /** Names of the sandbox / production app files whose content differs from the start. */
  changedAppEnvs(): string[] {
    return Object.entries(this.appEnvs)
      .filter(([name, content]) => readFileSync(path.join(this.dir, name), 'utf8') !== content)
      .map(([name]) => name);
  }

  cleanup() {
    rmSync(this.dir, { recursive: true, force: true });
  }
}

const expectNoSecrets = (result: Result) => {
  for (const secret of SECRETS) {
    expect(result.stdout + result.stderr).not.toContain(secret);
  }
};

const SETUPS = [
  ['sandbox only', false],
  ['sandbox and production', true],
] as const;

describe('deploy.sh', () => {
  const harnesses: DeployHarness[] = [];

  const start = (setup: Setup = {}) => {
    const harness = new DeployHarness(setup);
    harnesses.push(harness);
    return harness;
  };

  afterEach(() => {
    for (const harness of harnesses.splice(0)) harness.cleanup();
  });

  describe('input refusal', () => {
    it.each([
      ['another command', 'ls', 'ls'],
      ['a shell', 'bash', 'bash'],
      ['a file read', 'cat .env.production', 'cat .env.production'],
      ['a sha followed by a command', `${SHA}; id`, SHA],
      ['a sha with an extra word', `${SHA} extra`, 'extra'],
      ['a sha with surrounding spaces', ` ${SHA} `, SHA],
      ['an uppercase sha', SHA.replace(/a/g, 'A'), 'AAAA'],
      ['a 39-character sha', SHA.slice(1), SHA.slice(1)],
      ['a 41-character sha', `${SHA}0`, `${SHA}0`],
      ['an empty command', '', '\u0000'],
      ['a sha followed by a newline and a command', `${SHA}\nid`, 'id'],
    ])('should refuse %s and do nothing', (_name, input, leak) => {
      // Given
      const vps = start({ previousTag: PREVIOUS_SHA, production: true });

      // When
      const result = vps.run({ ssh: input });

      // Then
      expect(result.status).not.toBe(0);
      expect(result.stderr).not.toBe('');
      expect(result.stdout + result.stderr).not.toContain(leak);
      expect(vps.calls()).toEqual([]);
      expect(vps.env()).toBe(vps.initialEnv);
      expect(vps.changedAppEnvs()).toEqual([]);
      expectNoSecrets(result);
    });

    it('should refuse when there is no input at all', () => {
      // Given
      const vps = start();

      // When
      const result = vps.run({});

      // Then
      expect(result.status).not.toBe(0);
      expect(result.stderr).not.toBe('');
      expect(vps.calls()).toEqual([]);
      expect(vps.env()).toBe(vps.initialEnv);
    });

    it('should ignore the argument when SSH_ORIGINAL_COMMAND is set', () => {
      // Given
      const vps = start();

      // When
      const result = vps.run({ ssh: 'ls', args: [SHA] });

      // Then
      expect(result.status).not.toBe(0);
      expect(vps.calls()).toEqual([]);
    });
  });

  describe('sandbox-only behaviour shared by both setups', () => {
    describe('successful deploy', () => {
      it('should deploy the sha given as argument when SSH_ORIGINAL_COMMAND is unset', () => {
        // Given
        const vps = start();

        // When
        const result = vps.run({ args: [SHA] });

        // Then
        expect(result.status).toBe(0);
        expect(vps.steps()).toContain(`up:${SHA}`);
      });

      it('should deploy SSH_ORIGINAL_COMMAND and ignore the argument', () => {
        // Given
        const vps = start();

        // When
        const result = vps.run({ ssh: SHA, args: [PREVIOUS_SHA] });

        // Then
        expect(result.status).toBe(0);
        expect(vps.steps()).toContain(`up:${SHA}`);
        expect(vps.steps()).not.toContain(`up:${PREVIOUS_SHA}`);
      });

      it('should replace the tag line in .env and keep the other lines and the 600 mode', () => {
        // Given
        const vps = start({ previousTag: PREVIOUS_SHA });

        // When
        vps.run({ ssh: SHA });

        // Then
        expect(vps.env()).toBe(vps.initialEnv.replace(PREVIOUS_SHA, SHA));
        expect(vps.envMode()).toBe(0o600);
      });

      it('should add a single tag line to .env when it had none', () => {
        // Given
        const vps = start();

        // When
        vps.run({ ssh: SHA });

        // Then
        const lines = vps.env().split('\n');
        expect(lines.filter((line) => line.startsWith('EBAY_CORE_TAG='))).toEqual([
          `EBAY_CORE_TAG=${SHA}`,
        ]);
        for (const line of vps.initialEnv.split('\n').filter(Boolean)) {
          expect(lines).toContain(line);
        }
        expect(vps.envMode()).toBe(0o600);
      });
    });

    describe('lock', () => {
      it('should refuse and do nothing when another deploy holds the lock', () => {
        // Given
        const vps = start({ previousTag: PREVIOUS_SHA });

        // When
        const result = vps.run({ ssh: SHA, fake: { FAKE_LOCK_BUSY: '1' } });

        // Then
        expect(result.status).not.toBe(0);
        expect(result.stderr).toMatch(/another deploy/i);
        expect(vps.steps()).toEqual(['flock']);
        expect(vps.env()).toBe(vps.initialEnv);
        expectNoSecrets(result);
      });
    });

    describe('failures before the new version runs', () => {
      it('should stop when the backup fails', () => {
        // Given
        const vps = start({ previousTag: PREVIOUS_SHA });

        // When
        const result = vps.run({ ssh: SHA, fake: { FAKE_BACKUP_FAIL: '1' } });

        // Then
        expect(result.status).not.toBe(0);
        expect(vps.steps()).toEqual(['flock', 'backup']);
        expect(vps.env()).toBe(vps.initialEnv);
        expectNoSecrets(result);
      });

      it('should stop when the pull fails', () => {
        // Given
        const vps = start({ previousTag: PREVIOUS_SHA });

        // When
        const result = vps.run({ ssh: SHA, fake: { FAKE_PULL_FAIL: '1' } });

        // Then
        expect(result.status).not.toBe(0);
        expect(vps.steps()).toEqual(['flock', 'backup', `pull:${SHA}`]);
        expect(vps.env()).toBe(vps.initialEnv);
        expectNoSecrets(result);
      });
    });

    describe('rollback', () => {
      it('should restart the previous sha when up fails', () => {
        // Given
        const vps = start({ previousTag: PREVIOUS_SHA });

        // When
        const result = vps.run({ ssh: SHA, fake: { FAKE_UP_FAIL_TAGS: SHA } });

        // Then
        expect(result.status).not.toBe(0);
        expect(vps.steps()).toEqual(['flock', 'backup', `pull:${SHA}`, `up:${SHA}`, `up:${PREVIOUS_SHA}`]);
        expect(vps.calls()[4]).toContain('up -d --wait');
        expect(vps.calls()[3]).toMatch(WAIT_TIMEOUT);
        expect(vps.calls()[4]).toMatch(WAIT_TIMEOUT);
        expect(vps.env()).toBe(vps.initialEnv);
        expect(vps.changedAppEnvs()).toEqual([]);
        expect(result.stdout + result.stderr).toMatch(/rolled back/i);
        expectNoSecrets(result);
      });

      it.each([
        ['curl fails', { FAKE_CURL_FAIL_URL: SANDBOX_URL }],
        ['the body is wrong', { FAKE_CURL_BAD_BODY_URL: SANDBOX_URL }],
      ])('should restart the previous version when the sandbox health check fails: %s', (_name, fake) => {
        // Given
        const vps = start({ previousTag: PREVIOUS_SHA });

        // When
        const result = vps.run({ ssh: SHA, fake });

        // Then
        expect(result.status).not.toBe(0);
        expect(vps.steps()).toEqual(['flock', 'backup', `pull:${SHA}`, `up:${SHA}`, 'curl:3000', `up:${PREVIOUS_SHA}`]);
        expect(vps.env()).toBe(vps.initialEnv);
        expect(result.stdout + result.stderr).toMatch(/rolled back/i);
        expectNoSecrets(result);
      });

      it('should report when the rollback itself fails', () => {
        // Given
        const vps = start({ previousTag: PREVIOUS_SHA });

        // When
        const result = vps.run({
          ssh: SHA,
          fake: { FAKE_UP_FAIL_TAGS: `${SHA} ${PREVIOUS_SHA}` },
        });

        // Then
        expect(result.status).not.toBe(0);
        expect(vps.steps()).toEqual(['flock', 'backup', `pull:${SHA}`, `up:${SHA}`, `up:${PREVIOUS_SHA}`]);
        expect(result.stdout + result.stderr).toMatch(/rollback failed/i);
        expectNoSecrets(result);
      });
    });

    describe('first deploy without a reliable previous version', () => {
      it.each([
        ['no tag line', undefined],
        ['EBAY_CORE_TAG=main', 'main'],
      ])('should not start another version when up fails (%s)', (_name, previousTag) => {
        // Given
        const vps = start({ previousTag });

        // When
        const result = vps.run({ ssh: SHA, fake: { FAKE_UP_FAIL_TAGS: SHA } });

        // Then
        expect(result.status).not.toBe(0);
        expect(vps.steps()).toEqual(['flock', 'backup', `pull:${SHA}`, `up:${SHA}`]);
        expect(vps.env()).toBe(vps.initialEnv);
        expect(result.stdout + result.stderr).toMatch(/no previous version/i);
        expectNoSecrets(result);
      });

      it.each([
        ['no tag line', undefined],
        ['EBAY_CORE_TAG=main', 'main'],
      ])('should not start another version when the health check fails (%s)', (_name, previousTag) => {
        // Given
        const vps = start({ previousTag });

        // When
        const result = vps.run({ ssh: SHA, fake: { FAKE_CURL_FAIL_URL: SANDBOX_URL } });

        // Then
        expect(result.status).not.toBe(0);
        expect(vps.steps()).toEqual(['flock', 'backup', `pull:${SHA}`, `up:${SHA}`, 'curl:3000']);
        expect(vps.env()).toBe(vps.initialEnv);
        expect(result.stdout + result.stderr).toMatch(/no previous version/i);
        expectNoSecrets(result);
      });
    });
  });

  describe('successful deploy order', () => {
    it.each(SETUPS)('should backup, pull, start, check health and prune in order (%s)', (_setup, production) => {
      // Given
      const vps = start({ previousTag: PREVIOUS_SHA, production });

      // When
      const result = vps.run({ ssh: SHA });

      // Then
      expect(result.status).toBe(0);
      expect(vps.steps()).toEqual([...vps.stepsUntilHealth(), 'prune']);
      const calls = vps.calls();
      expect(calls[2]).toContain(':: compose ');
      expect(calls[3]).toContain(':: compose ');
      expect(calls[3]).toContain('up -d --wait');
      expect(calls[3]).toMatch(WAIT_TIMEOUT);
      expect(calls[4]).toContain(SANDBOX_URL);
      if (production) expect(calls[5]).toContain(PRODUCTION_URL);
      expect(calls[calls.length - 1]).toContain('image prune');
      expect(calls.join('\n')).not.toContain('--env-file');
      expect(result.stdout).toContain(SHA);
      expect(vps.changedAppEnvs()).toEqual([]);
      expectNoSecrets(result);
    });
  });

  describe('production not configured', () => {
    it('should say production is skipped, check sandbox only and use no profile', () => {
      // Given
      const vps = start({ previousTag: PREVIOUS_SHA });

      // When
      const result = vps.run({ ssh: SHA });

      // Then
      expect(result.status).toBe(0);
      expect(result.stdout).toMatch(/production.*not configured/i);
      expect(vps.steps()).not.toContain('curl:3001');
      expect(vps.calls().join('\n')).not.toContain('--profile');
      expectNoSecrets(result);
    });

    it('should use no profile when rolling back', () => {
      // Given
      const vps = start({ previousTag: PREVIOUS_SHA });

      // When
      vps.run({ ssh: SHA, fake: { FAKE_CURL_FAIL_URL: SANDBOX_URL } });

      // Then
      expect(vps.steps()).toContain(`up:${PREVIOUS_SHA}`);
      expect(vps.calls().join('\n')).not.toContain('--profile');
    });
  });

  describe('production configured', () => {
    it('should pull and start with the production profile and not mention a skip', () => {
      // Given
      const vps = start({ previousTag: PREVIOUS_SHA, production: true });

      // When
      const result = vps.run({ ssh: SHA });

      // Then
      expect(result.status).toBe(0);
      const compose = vps.composeCalls();
      expect(compose).toHaveLength(2);
      for (const call of compose) expect(call).toContain('--profile production');
      expect(result.stdout).not.toMatch(/not configured/i);
      expect(vps.changedAppEnvs()).toEqual([]);
      expectNoSecrets(result);
    });

    it.each([
      ['curl fails', { FAKE_CURL_FAIL_URL: PRODUCTION_URL }],
      ['the body is wrong', { FAKE_CURL_BAD_BODY_URL: PRODUCTION_URL }],
    ])('should roll back both instances when the production health check fails: %s', (_name, fake) => {
      // Given
      const vps = start({ previousTag: PREVIOUS_SHA, production: true });

      // When
      const result = vps.run({ ssh: SHA, fake });

      // Then
      expect(result.status).not.toBe(0);
      expect(vps.steps()).toEqual([...vps.stepsUntilHealth(), `up:${PREVIOUS_SHA}`]);
      const rollback = vps.composeCalls().pop();
      expect(rollback).toContain('--profile production');
      expect(rollback).toContain('up -d --wait');
      expect(vps.env()).toBe(vps.initialEnv);
      expect(result.stdout + result.stderr).toMatch(/rolled back/i);
      expectNoSecrets(result);
    });

    it('should not check production health when the sandbox one fails', () => {
      // Given
      const vps = start({ previousTag: PREVIOUS_SHA, production: true });

      // When
      const result = vps.run({ ssh: SHA, fake: { FAKE_CURL_FAIL_URL: SANDBOX_URL } });

      // Then
      expect(result.status).not.toBe(0);
      expect(vps.steps()).not.toContain('curl:3001');
      expect(vps.composeCalls().pop()).toContain('--profile production');
    });
  });
});
