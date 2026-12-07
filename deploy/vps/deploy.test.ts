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
const SECRETS = ['secret-marker-gateway', 'secret-marker-pg'];
const HEALTH_URL = 'http://127.0.0.1:3000/health';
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
running=$(cat "$STATE_FILE" 2>/dev/null)
echo "curl :: $*" >> "$CALL_LOG"
[ "\${FAKE_CURL_FAIL_TAG-}" = "$running" ] && exit 22
if [ "\${FAKE_CURL_BAD_BODY_TAG-}" = "$running" ]; then printf '{"status":"down"}'; exit 0; fi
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

/** A scratch VPS directory with the real deploy.sh, fake docker/curl/backup and a call log. */
class DeployHarness {
  private readonly dir = mkdtempSync(path.join(tmpdir(), 'deploy-test-'));
  private readonly envFile = path.join(this.dir, '.env.production');
  private readonly callLog = path.join(this.dir, 'calls.log');
  readonly initialEnv: string;

  constructor(previousTag?: string) {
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
    this.initialEnv =
      `GATEWAY_API_KEY=${SECRETS[0]}\n${tagLine}POSTGRES_PASSWORD=${SECRETS[1]}\nLOG_LEVEL=info\n`;
    writeFileSync(this.envFile, this.initialEnv, { mode: 0o600 });
    chmodSync(this.envFile, 0o600);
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

  /** Calls reduced to `flock`, `backup`, `pull:<tag>`, `up:<tag>`, `prune`, `curl`. */
  steps(): string[] {
    return this.calls().map((line) => {
      const tag = /tag=(\S*)/.exec(line)?.[1] ?? '';
      if (line === 'flock') return 'flock';
      if (line === 'backup') return 'backup';
      if (line.startsWith('curl')) return 'curl';
      if (line.startsWith('docker pull')) return `pull:${tag}`;
      if (line.startsWith('docker up')) return `up:${tag}`;
      if (line.startsWith('docker prune')) return 'prune';
      return line;
    });
  }

  env(): string {
    return readFileSync(this.envFile, 'utf8');
  }

  envMode(): number {
    return statSync(this.envFile).mode & 0o777;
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

describe('deploy.sh', () => {
  const harnesses: DeployHarness[] = [];

  const start = (previousTag?: string) => {
    const harness = new DeployHarness(previousTag);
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
      const vps = start(PREVIOUS_SHA);

      // When
      const result = vps.run({ ssh: input });

      // Then
      expect(result.status).not.toBe(0);
      expect(result.stderr).not.toBe('');
      expect(result.stdout + result.stderr).not.toContain(leak);
      expect(vps.calls()).toEqual([]);
      expect(vps.env()).toBe(vps.initialEnv);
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

  describe('successful deploy', () => {
    it('should backup, pull, start, check health and prune in order', () => {
      // Given
      const vps = start(PREVIOUS_SHA);

      // When
      const result = vps.run({ ssh: SHA });

      // Then
      expect(result.status).toBe(0);
      expect(vps.steps()).toEqual([
        'flock',
        'backup',
        `pull:${SHA}`,
        `up:${SHA}`,
        'curl',
        'prune',
      ]);
      const calls = vps.calls();
      expect(calls[2]).toContain('compose --env-file .env.production');
      expect(calls[3]).toContain('compose --env-file .env.production');
      expect(calls[3]).toContain('up -d --wait');
      expect(calls[3]).toMatch(WAIT_TIMEOUT);
      expect(calls[4]).toContain(HEALTH_URL);
      expect(calls[5]).toContain('image prune');
      expect(result.stdout).toContain(SHA);
      expectNoSecrets(result);
    });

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

    it('should replace the tag line and keep the other lines and the 600 mode', () => {
      // Given
      const vps = start(PREVIOUS_SHA);

      // When
      vps.run({ ssh: SHA });

      // Then
      expect(vps.env()).toBe(vps.initialEnv.replace(PREVIOUS_SHA, SHA));
      expect(vps.envMode()).toBe(0o600);
    });

    it('should add a single tag line when the file had none', () => {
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
      const vps = start(PREVIOUS_SHA);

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
      const vps = start(PREVIOUS_SHA);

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
      const vps = start(PREVIOUS_SHA);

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
      const vps = start(PREVIOUS_SHA);

      // When
      const result = vps.run({ ssh: SHA, fake: { FAKE_UP_FAIL_TAGS: SHA } });

      // Then
      expect(result.status).not.toBe(0);
      expect(vps.steps()).toEqual(['flock', 'backup', `pull:${SHA}`, `up:${SHA}`, `up:${PREVIOUS_SHA}`]);
      expect(vps.calls()[4]).toContain('up -d --wait');
      expect(vps.calls()[3]).toMatch(WAIT_TIMEOUT);
      expect(vps.calls()[4]).toMatch(WAIT_TIMEOUT);
      expect(vps.env()).toBe(vps.initialEnv);
      expect(result.stdout + result.stderr).toMatch(/rolled back/i);
      expectNoSecrets(result);
    });

    it.each([
      ['curl fails', { FAKE_CURL_FAIL_TAG: SHA }],
      ['the body is wrong', { FAKE_CURL_BAD_BODY_TAG: SHA }],
    ])('should restart the previous version when the health check fails: %s', (_name, fake) => {
      // Given
      const vps = start(PREVIOUS_SHA);

      // When
      const result = vps.run({ ssh: SHA, fake });

      // Then
      expect(result.status).not.toBe(0);
      expect(vps.steps()).toEqual([
        'flock',
        'backup',
        `pull:${SHA}`,
        `up:${SHA}`,
        'curl',
        `up:${PREVIOUS_SHA}`,
      ]);
      expect(vps.env()).toBe(vps.initialEnv);
      expect(result.stdout + result.stderr).toMatch(/rolled back/i);
      expectNoSecrets(result);
    });

    it('should report when the rollback itself fails', () => {
      // Given
      const vps = start(PREVIOUS_SHA);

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
    ])('should not start another version when up fails (%s)', (_name, previous) => {
      // Given
      const vps = start(previous);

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
    ])('should not start another version when the health check fails (%s)', (_name, previous) => {
      // Given
      const vps = start(previous);

      // When
      const result = vps.run({ ssh: SHA, fake: { FAKE_CURL_FAIL_TAG: SHA } });

      // Then
      expect(result.status).not.toBe(0);
      expect(vps.steps()).toEqual(['flock', 'backup', `pull:${SHA}`, `up:${SHA}`, 'curl']);
      expect(vps.env()).toBe(vps.initialEnv);
      expect(result.stdout + result.stderr).toMatch(/no previous version/i);
      expectNoSecrets(result);
    });
  });
});
