import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const SECRETS = ['secret-marker-gateway', 'secret-marker-pg'];
const CHECK_DB = 'ebay_core_restore_check';

const FAKE_DOCKER = `#!/bin/bash
echo "docker :: $*" >> "$CALL_LOG"
case "$*" in
  *dropdb*) ;;
  *createdb*) ;;
  *pg_restore*)
    n=$(ls -1 "$STDIN_DIR" | wc -l | tr -d ' ')
    cat > "$STDIN_DIR/restore-$n"
    [ -n "\${FAKE_RESTORE_FAIL-}" ] && exit 1
    ;;
  *Account*) echo "\${FAKE_COUNT_ACCOUNT-\${FAKE_COUNT-3}}";;
  *Token*) echo "\${FAKE_COUNT_TOKEN-\${FAKE_COUNT-3}}";;
esac
exit 0
`;

type Result = { status: number | null; stdout: string; stderr: string };

/** A scratch VPS directory with the real restore-check.sh, a fake docker and a data volume. */
class RestoreHarness {
  readonly dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'restore-test-')));
  private readonly dataDir = path.join(this.dir, 'data');
  private readonly callLog = path.join(this.dir, 'calls.log');
  private readonly stdinDir = path.join(this.dir, 'stdin');
  readonly backupsDir = path.join(this.dataDir, 'backups');

  constructor() {
    mkdirSync(path.join(this.dir, 'bin'));
    try {
      copyFileSync(path.join(__dirname, 'restore-check.sh'), path.join(this.dir, 'restore-check.sh'));
    } catch (error) {
      this.cleanup();
      throw error;
    }
    chmodSync(path.join(this.dir, 'restore-check.sh'), 0o755);
    const docker = path.join(this.dir, 'bin', 'docker');
    writeFileSync(docker, FAKE_DOCKER);
    chmodSync(docker, 0o755);
    writeFileSync(
      path.join(this.dir, '.env.production'),
      `GATEWAY_API_KEY=${SECRETS[0]}\nPOSTGRES_PASSWORD=${SECRETS[1]}\n`,
      { mode: 0o600 },
    );
    mkdirSync(this.stdinDir);
    mkdirSync(this.dataDir);
    mkdirSync(this.backupsDir);
  }

  run(options: { args?: string[]; fake?: Record<string, string> } = {}): Result {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined) env[key] = value;
    }
    Object.assign(env, options.fake ?? {}, {
      PATH: `${path.join(this.dir, 'bin')}:${process.env.PATH ?? ''}`,
      CALL_LOG: this.callLog,
      STDIN_DIR: this.stdinDir,
      EBAY_CORE_DATA_DIR: this.dataDir,
    });
    const result = spawnSync(
      'bash',
      [path.join(this.dir, 'restore-check.sh'), ...(options.args ?? [])],
      { env, encoding: 'utf8' },
    );
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  }

  /** Writes a file and returns its content (a fake dump unless told otherwise). */
  write(file: string, content?: string): string {
    const text = content ?? `PGDMP fake dump of ${path.basename(file)}\n`;
    writeFileSync(file, text);
    return text;
  }

  seed(name: string, content?: string): string {
    return this.write(path.join(this.backupsDir, name), content);
  }

  calls(): string[] {
    return existsSync(this.callLog)
      ? readFileSync(this.callLog, 'utf8').split('\n').filter(Boolean)
      : [];
  }

  /** Calls reduced to `dropdb`, `createdb`, `pg_restore`, `count:Account`, `count:Token`. */
  steps(): string[] {
    return this.calls().map((line) => {
      if (line.includes('dropdb')) return 'dropdb';
      if (line.includes('createdb')) return 'createdb';
      if (line.includes('pg_restore')) return 'pg_restore';
      if (line.includes('Account')) return 'count:Account';
      if (line.includes('Token')) return 'count:Token';
      return line;
    });
  }

  /** What each pg_restore received on stdin, in order. */
  restored(): string[] {
    return readdirSync(this.stdinDir)
      .sort()
      .map((name) => readFileSync(path.join(this.stdinDir, name), 'utf8'));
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

describe('restore-check.sh', () => {
  const harnesses: RestoreHarness[] = [];

  const start = () => {
    const harness = new RestoreHarness();
    harnesses.push(harness);
    return harness;
  };

  afterEach(() => {
    for (const harness of harnesses.splice(0)) harness.cleanup();
  });

  describe('without argument', () => {
    it('should check the newest dump of each database', () => {
      // Given
      const vps = start();
      vps.seed('ebay_core-20250101T000000Z.dump');
      const coreNewest = vps.seed('ebay_core-20250103T000000Z.dump');
      const prodNewest = vps.seed('ebay_core_production-20250102T000000Z.dump');
      vps.seed('ebay_core_production-20241231T000000Z.dump');
      const otherNewest = vps.seed('other-20241231T000000Z.dump');
      vps.seed('ebay_core-20250104T000000Z.dump.partial');

      // When
      const result = vps.run();

      // Then
      expect(result.status).toBe(0);
      expect(result.stdout.split('\n').filter((line) => line.startsWith('restore ok:'))).toEqual([
        'restore ok: ebay_core-20250103T000000Z.dump (accounts: 3, tokens: 3)',
        'restore ok: ebay_core_production-20250102T000000Z.dump (accounts: 3, tokens: 3)',
        'restore ok: other-20241231T000000Z.dump (accounts: 3, tokens: 3)',
      ]);
      expect(vps.restored().sort()).toEqual([coreNewest, prodNewest, otherNewest].sort());
      expectNoSecrets(result);
    });

    it('should fail without calling docker when the backups directory has no dump', () => {
      // Given
      const vps = start();
      vps.seed('notes.txt');

      // When
      const result = vps.run();

      // Then
      expect(result.status).not.toBe(0);
      expect(result.stderr).not.toBe('');
      expect(vps.calls()).toEqual([]);
    });
  });

  describe('with a path', () => {
    it('should check only that file, even outside the backups directory', () => {
      // Given
      const vps = start();
      vps.seed('ebay_core-20250101T000000Z.dump');
      const file = path.join(vps.dir, 'downloaded.dump');
      const content = vps.write(file);

      // When
      const result = vps.run({ args: [file] });

      // Then
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('restore ok: downloaded.dump (accounts: 3, tokens: 3)');
      expect(vps.restored()).toEqual([content]);
    });
  });

  describe('docker commands', () => {
    it('should drop, create, restore on stdin, count accounts then tokens, and drop again', () => {
      // Given
      const vps = start();
      vps.seed('ebay_core-20250101T000000Z.dump');

      // When
      const result = vps.run({ fake: { FAKE_COUNT_ACCOUNT: '1', FAKE_COUNT_TOKEN: '2' } });

      // Then
      expect(result.status).toBe(0);
      expect(vps.steps()).toEqual([
        'dropdb',
        'createdb',
        'pg_restore',
        'count:Account',
        'count:Token',
        'dropdb',
      ]);
      expect(result.stdout).toContain(
        'restore ok: ebay_core-20250101T000000Z.dump (accounts: 1, tokens: 2)',
      );
    });

    it('should work on the throwaway database only, with the user taken from the container', () => {
      // Given
      const vps = start();
      vps.seed('ebay_core-20250101T000000Z.dump');

      // When
      vps.run();

      // Then
      const calls = vps.calls();
      expect(calls).toHaveLength(6);
      for (const call of calls) {
        expect(call).toMatch(/^docker :: compose /);
        expect(call).toContain('exec -T postgres');
        expect(call).toContain('$POSTGRES_USER');
        expect(call).not.toMatch(/-U ebay(\s|$)/);
        expect(call.endsWith(` ${CHECK_DB}`)).toBe(true);
      }
    });

    it('should drop the throwaway database and fail when the restore fails', () => {
      // Given
      const vps = start();
      vps.seed('ebay_core-20250101T000000Z.dump');

      // When
      const result = vps.run({ fake: { FAKE_RESTORE_FAIL: '1' } });

      // Then
      expect(result.status).not.toBe(0);
      expect(vps.steps()).toEqual(['dropdb', 'createdb', 'pg_restore', 'dropdb']);
      expect(result.stdout).not.toContain('restore ok');
      expectNoSecrets(result);
    });
  });

  describe('refused files', () => {
    it.each([
      ['a missing file', 'missing.dump', undefined, /./],
      ['an encrypted file named .age', 'backup.dump.age', 'PGDMP then age\n', /encrypted/i],
      [
        'an encrypted file by its header',
        'backup.dump',
        'age-encryption.org/v1\nciphertext\n',
        /encrypted/i,
      ],
      ['a file that is not a dump', 'notes.dump', 'hello\n', /custom-format/i],
      ['an empty file', 'empty.dump', '', /custom-format/i],
    ])('should refuse %s before any docker call', (_name, file, content, message) => {
      // Given
      const vps = start();
      const target = path.join(vps.dir, file);
      if (content !== undefined) vps.write(target, content);

      // When
      const result = vps.run({ args: [target] });

      // Then
      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(message);
      expect(vps.calls()).toEqual([]);
    });
  });
});
