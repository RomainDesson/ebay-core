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
const DIGEST_HEX = 'c'.repeat(64);
const DIGEST = `sha256:${DIGEST_HEX}`;
const PREVIOUS_DIGEST = `sha256:${'d'.repeat(64)}`;
const WRONG_DIGEST = `sha256:${'e'.repeat(64)}`;
const OTHER_DIGEST = `sha256:${'f'.repeat(64)}`;
const TAG = `${SHA}@${DIGEST}`;
const PREVIOUS_TAG = `${PREVIOUS_SHA}@${PREVIOUS_DIGEST}`;
const INPUT = `${SHA} ${DIGEST}`;
const IMAGE = 'ghcr.io/romaindesson/ebay-core';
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
  case "$a" in pull|up|prune|ps) kind=$a;; esac
done
[ "$1" = inspect ] && kind=inspect
[ "$1" = image ] && [ "$2" = inspect ] && kind=imageinspect
services=()
if [ "$kind" = pull ]; then
  after=0
  for a in "$@"; do
    if [ "$after" = 1 ]; then case "$a" in -*) ;; *) services+=("$a");; esac; fi
    [ "$a" = pull ] && after=1
  done
fi
suffix=""
[ "$kind" = pull ] && suffix=" => services=\${services[*]}"
echo "docker $kind tag=\${EBAY_CORE_TAG-} :: $*$suffix" >> "$CALL_LOG"
last="\${!#}"
if [ "$kind" = pull ]; then
  [ "\${#services[@]}" -eq 0 ] && exit 1
  for svc in "\${services[@]}"; do [ "$svc" = postgres ] && exit 1; done
fi
[ "$kind" = pull ] && [ -n "\${FAKE_PULL_FAIL-}" ] && exit 1
if [ "$kind" = up ]; then
  case " \${FAKE_UP_FAIL_TAGS-} " in *" \${EBAY_CORE_TAG-} "*) exit 1;; esac
  echo "\${EBAY_CORE_TAG-}" > "$STATE_FILE"
fi
if [ "$kind" = ps ]; then
  [ "\${FAKE_DIGEST_FAIL-}" = "ps:$last" ] && exit 1
  echo "cid-$last"
fi
if [ "$kind" = inspect ]; then
  svc="\${last#cid-}"
  [ "\${FAKE_DIGEST_FAIL-}" = "inspect:$svc" ] && exit 1
  echo "img-$svc"
fi
if [ "$kind" = imageinspect ]; then
  svc="\${last#img-}"
  [ "\${FAKE_DIGEST_FAIL-}" = "image:$svc" ] && exit 1
  if [ -n "\${FAKE_DIGEST_OVERRIDE+set}" ] && [[ "\${FAKE_DIGEST_OVERRIDE-}" == "$svc="* ]]; then
    [ -n "\${FAKE_DIGEST_OVERRIDE#*=}" ] && echo "\${FAKE_DIGEST_OVERRIDE#*=}"
  else
    running="$(cat "$STATE_FILE" 2>/dev/null || true)"
    echo "${IMAGE}-other@${OTHER_DIGEST}"
    echo "${IMAGE}@\${running#*@}"
  fi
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

  /** The services named by the pull call, in order. */
  pulledServices(): string[] {
    const line = this.calls().find((call) => call.startsWith('docker pull'));
    const services = /=> services=(.*)$/.exec(line ?? '')?.[1] ?? '';
    return services.split(' ').filter(Boolean);
  }

  /** Calls reduced to `flock`, `backup`, `pull:<tag>`, `up:<tag>`, `digest:<service>`, `prune`, `curl:<port>`. */
  steps(): string[] {
    return this.calls().flatMap((line) => {
      const tag = /tag=(\S*)/.exec(line)?.[1] ?? '';
      if (line === 'flock') return ['flock'];
      if (line === 'backup') return ['backup'];
      if (line.startsWith('curl')) return [`curl:${/:(\d+)\/health/.exec(line)?.[1] ?? '?'}`];
      if (line.startsWith('docker pull')) return [`pull:${tag}`];
      if (line.startsWith('docker up')) return [`up:${tag}`];
      if (line.startsWith('docker prune')) return ['prune'];
      if (line.startsWith('docker ps')) return [`digest:${/ps -q (\S+)/.exec(line)?.[1] ?? '?'}`];
      if (/^docker (inspect|imageinspect) /.test(line)) return [];
      return [line];
    });
  }

  /** The docker arguments of the three digest-check commands, in call order. */
  digestCommands(): string[] {
    return this.calls()
      .filter((line) => /^docker (ps|inspect|imageinspect) /.test(line))
      .map((line) => line.split(' :: ')[1] ?? '');
  }

  /** Steps up to and including the new version's health checks. */
  stepsUntilHealth(): string[] {
    return [
      ...this.stepsUntilDigest(),
      'curl:3000',
      ...(this.production ? ['curl:3001'] : []),
    ];
  }

  /** Steps up to and including the running digest check of each instance. */
  stepsUntilDigest(): string[] {
    return [
      'flock',
      'backup',
      `pull:${TAG}`,
      `up:${TAG}`,
      'digest:app-sandbox',
      ...(this.production ? ['digest:app-production'] : []),
    ];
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

  const wrongDigestOn = (service: string) => ({
    FAKE_DIGEST_OVERRIDE: `${service}=${IMAGE}@${WRONG_DIGEST}`,
  });

  afterEach(() => {
    for (const harness of harnesses.splice(0)) harness.cleanup();
  });

  describe('input refusal', () => {
    it.each([
      ['another command', 'ls', 'ls'],
      ['a sha alone (the old format)', SHA, SHA],
      ['a digest alone', DIGEST, DIGEST_HEX],
      ['the digest before the sha', `${DIGEST} ${SHA}`, SHA],
      ['two spaces between the words', `${SHA}  ${DIGEST}`, SHA],
      ['a trailing space', `${INPUT} `, SHA],
      ['a tab between the words', `${SHA}\t${DIGEST}`, SHA],
      ['an uppercase sha', `${SHA.replace(/a/g, 'A')} ${DIGEST}`, 'AAAA'],
      ['an uppercase digest', `${SHA} sha256:${DIGEST_HEX.toUpperCase()}`, 'CCCC'],
      ['a 39-character sha', `${SHA.slice(1)} ${DIGEST}`, SHA.slice(1)],
      ['a 63-character digest', `${SHA} ${DIGEST.slice(0, -1)}`, DIGEST_HEX.slice(1)],
      ['a sha512 digest', `${SHA} sha512:${DIGEST_HEX}`, 'sha512'],
      ['a digest without the sha256 prefix', `${SHA} ${DIGEST_HEX}`, DIGEST_HEX],
      ['a third word', `${INPUT} extra`, 'extra'],
      ['a newline and a command after the digest', `${INPUT}\nwhoami`, 'whoami'],
      ['an empty command', '', '\u0000'],
    ])('should refuse %s and do nothing', (_name, input, leak) => {
      // Given
      const vps = start({ previousTag: PREVIOUS_TAG, production: true });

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

    it.each([
      ['only the sha', [SHA], SHA],
      ['an invalid digest', [SHA, `sha256:${DIGEST_HEX.slice(1)}`], DIGEST_HEX.slice(1)],
      ['three arguments', [SHA, DIGEST, 'extra'], 'extra'],
    ])('should refuse %s given by hand and do nothing', (_name, args, leak) => {
      // Given
      const vps = start({ previousTag: PREVIOUS_TAG });

      // When
      const result = vps.run({ args });

      // Then
      expect(result.status).not.toBe(0);
      expect(result.stderr).not.toBe('');
      expect(result.stdout + result.stderr).not.toContain(leak);
      expect(vps.calls()).toEqual([]);
      expect(vps.env()).toBe(vps.initialEnv);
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

    it('should ignore the arguments when SSH_ORIGINAL_COMMAND is set, even empty', () => {
      // Given
      const vps = start();
      const ssh = '';

      // When
      const result = vps.run({ ssh, args: [SHA, DIGEST] });

      // Then
      expect(result.status).not.toBe(0);
      expect(vps.calls()).toEqual([]);
    });
  });

  describe('sandbox-only behaviour shared by both setups', () => {
    describe('successful deploy', () => {
      it('should deploy the sha and digest given as arguments when SSH_ORIGINAL_COMMAND is unset', () => {
        // Given
        const vps = start();

        // When
        const result = vps.run({ args: [SHA, DIGEST] });

        // Then
        expect(result.status).toBe(0);
        expect(vps.steps()).toContain(`up:${TAG}`);
      });

      it('should deploy SSH_ORIGINAL_COMMAND and ignore the arguments', () => {
        // Given
        const vps = start();

        // When
        const result = vps.run({ ssh: INPUT, args: [PREVIOUS_SHA, PREVIOUS_DIGEST] });

        // Then
        expect(result.status).toBe(0);
        expect(vps.steps()).toContain(`up:${TAG}`);
        expect(vps.steps()).not.toContain(`up:${PREVIOUS_TAG}`);
      });

      it('should replace the tag line in .env and keep the other lines and the 600 mode', () => {
        // Given
        const vps = start({ previousTag: PREVIOUS_TAG });

        // When
        vps.run({ ssh: INPUT });

        // Then
        expect(vps.env()).toBe(vps.initialEnv.replace(PREVIOUS_TAG, TAG));
        expect(vps.envMode()).toBe(0o600);
      });

      it('should add a single tag line to .env when it had none', () => {
        // Given
        const vps = start();

        // When
        vps.run({ ssh: INPUT });

        // Then
        const lines = vps.env().split('\n');
        expect(lines.filter((line) => line.startsWith('EBAY_CORE_TAG='))).toEqual([
          `EBAY_CORE_TAG=${TAG}`,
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
        const vps = start({ previousTag: PREVIOUS_TAG });

        // When
        const result = vps.run({ ssh: INPUT, fake: { FAKE_LOCK_BUSY: '1' } });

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
        const vps = start({ previousTag: PREVIOUS_TAG });

        // When
        const result = vps.run({ ssh: INPUT, fake: { FAKE_BACKUP_FAIL: '1' } });

        // Then
        expect(result.status).not.toBe(0);
        expect(vps.steps()).toEqual(['flock', 'backup']);
        expect(vps.env()).toBe(vps.initialEnv);
        expectNoSecrets(result);
      });

      it('should stop when the pull fails', () => {
        // Given
        const vps = start({ previousTag: PREVIOUS_TAG });

        // When
        const result = vps.run({ ssh: INPUT, fake: { FAKE_PULL_FAIL: '1' } });

        // Then
        expect(result.status).not.toBe(0);
        expect(vps.steps()).toEqual(['flock', 'backup', `pull:${TAG}`]);
        expect(vps.env()).toBe(vps.initialEnv);
        expectNoSecrets(result);
      });
    });

    describe('rollback', () => {
      it('should restart the previous version when up fails', () => {
        // Given
        const vps = start({ previousTag: PREVIOUS_TAG });

        // When
        const result = vps.run({ ssh: INPUT, fake: { FAKE_UP_FAIL_TAGS: TAG } });

        // Then
        expect(result.status).not.toBe(0);
        expect(vps.steps()).toEqual(['flock', 'backup', `pull:${TAG}`, `up:${TAG}`, `up:${PREVIOUS_TAG}`]);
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
        const vps = start({ previousTag: PREVIOUS_TAG });

        // When
        const result = vps.run({ ssh: INPUT, fake });

        // Then
        expect(result.status).not.toBe(0);
        expect(vps.steps()).toEqual([...vps.stepsUntilHealth(), `up:${PREVIOUS_TAG}`]);
        expect(vps.env()).toBe(vps.initialEnv);
        expect(result.stdout + result.stderr).toMatch(/rolled back/i);
        expectNoSecrets(result);
      });

      it('should use a previous version pinned as a bare sha as the rollback target', () => {
        // Given
        const vps = start({ previousTag: PREVIOUS_SHA });

        // When
        const result = vps.run({ ssh: INPUT, fake: { FAKE_CURL_FAIL_URL: SANDBOX_URL } });

        // Then
        expect(result.status).not.toBe(0);
        expect(vps.steps()).toEqual([...vps.stepsUntilHealth(), `up:${PREVIOUS_SHA}`]);
        expect(vps.env()).toBe(vps.initialEnv);
        expect(result.stdout + result.stderr).toMatch(/rolled back/i);
      });

      it('should report when the rollback itself fails', () => {
        // Given
        const vps = start({ previousTag: PREVIOUS_TAG });

        // When
        const result = vps.run({
          ssh: INPUT,
          fake: { FAKE_UP_FAIL_TAGS: `${TAG} ${PREVIOUS_TAG}` },
        });

        // Then
        expect(result.status).not.toBe(0);
        expect(vps.steps()).toEqual(['flock', 'backup', `pull:${TAG}`, `up:${TAG}`, `up:${PREVIOUS_TAG}`]);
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
        const result = vps.run({ ssh: INPUT, fake: { FAKE_UP_FAIL_TAGS: TAG } });

        // Then
        expect(result.status).not.toBe(0);
        expect(vps.steps()).toEqual(['flock', 'backup', `pull:${TAG}`, `up:${TAG}`]);
        expect(vps.env()).toBe(vps.initialEnv);
        expect(result.stdout + result.stderr).toMatch(/no previous version/i);
        expectNoSecrets(result);
      });

      it.each([
        ['no tag line', undefined],
        ['EBAY_CORE_TAG=main', 'main'],
      ])('should not start another version when the running digest is wrong (%s)', (_name, previousTag) => {
        // Given
        const vps = start({ previousTag });

        // When
        const result = vps.run({ ssh: INPUT, fake: wrongDigestOn('app-sandbox') });

        // Then
        expect(result.status).not.toBe(0);
        expect(vps.steps()).toEqual(vps.stepsUntilDigest());
        expect(vps.env()).toBe(vps.initialEnv);
        expect(result.stdout + result.stderr).toMatch(/no previous version/i);
        expect(result.stdout + result.stderr).toMatch(/digest/i);
        expectNoSecrets(result);
      });
    });

    describe('running digest check', () => {
      it.each([
        ['another digest', wrongDigestOn('app-sandbox')],
        ['no digest at all', { FAKE_DIGEST_OVERRIDE: 'app-sandbox=' }],
        ['docker compose ps failing', { FAKE_DIGEST_FAIL: 'ps:app-sandbox' }],
        ['docker image inspect failing', { FAKE_DIGEST_FAIL: 'image:app-sandbox' }],
      ])('should roll back without checking health when the sandbox shows %s', (_name, fake) => {
        // Given
        const vps = start({ previousTag: PREVIOUS_TAG });

        // When
        const result = vps.run({ ssh: INPUT, fake });

        // Then
        expect(result.status).not.toBe(0);
        expect(vps.steps()).toEqual([...vps.stepsUntilDigest(), `up:${PREVIOUS_TAG}`]);
        expect(vps.env()).toBe(vps.initialEnv);
        expect(result.stdout + result.stderr).toMatch(/digest/i);
        expect(result.stdout + result.stderr).toMatch(/rolled back/i);
        expectNoSecrets(result);
      });
    });
  });

  describe('successful deploy order', () => {
    it.each(SETUPS)('should backup, pull, start, check the digest and health, and prune in order (%s)', (_setup, production) => {
      // Given
      const vps = start({ previousTag: PREVIOUS_TAG, production });

      // When
      const result = vps.run({ ssh: INPUT });

      // Then
      expect(result.status).toBe(0);
      expect(vps.steps()).toEqual([...vps.stepsUntilHealth(), 'prune']);
      const calls = vps.calls();
      expect(calls[2]).toContain(':: compose ');
      expect(calls[3]).toContain(':: compose ');
      expect(calls[3]).toContain('up -d --wait');
      expect(calls[3]).toMatch(WAIT_TIMEOUT);
      const curls = calls.filter((line) => line.startsWith('curl'));
      expect(curls[0]).toContain(SANDBOX_URL);
      if (production) expect(curls[1]).toContain(PRODUCTION_URL);
      expect(calls[calls.length - 1]).toContain('image prune');
      expect(calls.join('\n')).not.toContain('--env-file');
      expect(result.stdout).toContain(SHA);
      expect(result.stdout).toContain(DIGEST);
      expect(vps.changedAppEnvs()).toEqual([]);
      expectNoSecrets(result);
    });

    it.each(SETUPS)('should ask docker for the running image digest of each instance (%s)', (_setup, production) => {
      // Given
      const vps = start({ previousTag: PREVIOUS_TAG, production });
      const profile = production ? '--profile production ' : '';
      const commandsOf = (service: string) => [
        `compose ${profile}ps -q ${service}`,
        `inspect --format {{.Image}} cid-${service}`,
        `image inspect --format {{range .RepoDigests}}{{println .}}{{end}} img-${service}`,
      ];

      // When
      vps.run({ ssh: INPUT });

      // Then
      expect(vps.digestCommands()).toEqual([
        ...commandsOf('app-sandbox'),
        ...(production ? commandsOf('app-production') : []),
      ]);
    });
  });

  describe('pull scope', () => {
    it('should pull app-sandbox only, without profile, when production is not configured', () => {
      // Given
      const vps = start({ previousTag: PREVIOUS_TAG });

      // When
      const result = vps.run({ ssh: INPUT });

      // Then
      expect(result.status).toBe(0);
      expect(vps.pulledServices()).toEqual(['app-sandbox']);
    });

    it('should pull app-sandbox and app-production only, with the profile, when production is configured', () => {
      // Given
      const vps = start({ previousTag: PREVIOUS_TAG, production: true });

      // When
      const result = vps.run({ ssh: INPUT });

      // Then
      expect(result.status).toBe(0);
      expect(vps.pulledServices()).toEqual(['app-sandbox', 'app-production']);
      expect(vps.calls().find((call) => call.startsWith('docker pull'))).toContain(
        'compose --profile production pull -q app-sandbox app-production',
      );
    });
  });

  describe('production not configured', () => {
    it('should say production is skipped, check sandbox only and use no profile', () => {
      // Given
      const vps = start({ previousTag: PREVIOUS_TAG });

      // When
      const result = vps.run({ ssh: INPUT });

      // Then
      expect(result.status).toBe(0);
      expect(result.stdout).toMatch(/production.*not configured/i);
      expect(vps.steps()).not.toContain('curl:3001');
      expect(vps.steps()).not.toContain('digest:app-production');
      expect(vps.calls().join('\n')).not.toContain('--profile');
      expectNoSecrets(result);
    });

    it('should use no profile when rolling back', () => {
      // Given
      const vps = start({ previousTag: PREVIOUS_TAG });

      // When
      vps.run({ ssh: INPUT, fake: { FAKE_CURL_FAIL_URL: SANDBOX_URL } });

      // Then
      expect(vps.steps()).toContain(`up:${PREVIOUS_TAG}`);
      expect(vps.calls().join('\n')).not.toContain('--profile');
    });
  });

  describe('production configured', () => {
    it('should pull and start with the production profile and not mention a skip', () => {
      // Given
      const vps = start({ previousTag: PREVIOUS_TAG, production: true });

      // When
      const result = vps.run({ ssh: INPUT });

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
      const vps = start({ previousTag: PREVIOUS_TAG, production: true });

      // When
      const result = vps.run({ ssh: INPUT, fake });

      // Then
      expect(result.status).not.toBe(0);
      expect(vps.steps()).toEqual([...vps.stepsUntilHealth(), `up:${PREVIOUS_TAG}`]);
      const rollback = vps.composeCalls().pop();
      expect(rollback).toContain('--profile production');
      expect(rollback).toContain('up -d --wait');
      expect(vps.env()).toBe(vps.initialEnv);
      expect(result.stdout + result.stderr).toMatch(/rolled back/i);
      expectNoSecrets(result);
    });

    it('should not check production health when the sandbox one fails', () => {
      // Given
      const vps = start({ previousTag: PREVIOUS_TAG, production: true });

      // When
      const result = vps.run({ ssh: INPUT, fake: { FAKE_CURL_FAIL_URL: SANDBOX_URL } });

      // Then
      expect(result.status).not.toBe(0);
      expect(vps.steps()).not.toContain('curl:3001');
      expect(vps.composeCalls().pop()).toContain('--profile production');
    });

    it.each([
      ['another digest', wrongDigestOn('app-production')],
    ])('should roll back both instances without checking health when production shows %s', (_name, fake) => {
      // Given
      const vps = start({ previousTag: PREVIOUS_TAG, production: true });

      // When
      const result = vps.run({ ssh: INPUT, fake });

      // Then
      expect(result.status).not.toBe(0);
      expect(vps.steps()).toEqual([...vps.stepsUntilDigest(), `up:${PREVIOUS_TAG}`]);
      const rollback = vps.composeCalls().pop();
      expect(rollback).toContain('--profile production');
      expect(rollback).toContain('up -d --wait');
      expect(vps.env()).toBe(vps.initialEnv);
      expect(result.stdout + result.stderr).toMatch(/digest/i);
      expect(result.stdout + result.stderr).toMatch(/rolled back/i);
      expectNoSecrets(result);
    });

    it('should not check the production digest when the sandbox one is wrong', () => {
      // Given
      const vps = start({ previousTag: PREVIOUS_TAG, production: true });

      // When
      const result = vps.run({ ssh: INPUT, fake: wrongDigestOn('app-sandbox') });

      // Then
      expect(result.status).not.toBe(0);
      expect(vps.steps()).toEqual([
        'flock',
        'backup',
        `pull:${TAG}`,
        `up:${TAG}`,
        'digest:app-sandbox',
        `up:${PREVIOUS_TAG}`,
      ]);
      expect(vps.composeCalls().pop()).toContain('--profile production');
      expect(result.stdout + result.stderr).toMatch(/rolled back/i);
    });
  });
});
