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
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const SECRETS = ['secret-marker-gateway', 'secret-marker-pg'];

const FAKE_DOCKER = `#!/bin/bash
set -f
echo "docker :: $*" >> "$CALL_LOG"
last="\${@: -1}"
case "$*" in
  *pg_database*)
    [ -n "\${FAKE_LIST_FAIL-}" ] && exit 1
    for d in $FAKE_DATABASES; do echo "$d"; done
    ;;
  *pg_dump*)
    ls -1a "$BACKUPS_DIR" | grep 'partial$' >> "$PARTIAL_LOG"
    case " \${FAKE_DUMP_FAIL_DBS-} " in *" $last "*) printf 'PGDMP part'; exit 1;; esac
    case " \${FAKE_DUMP_GARBAGE_DBS-} " in *" $last "*) echo garbage; exit 0;; esac
    echo "PGDMP fake dump of $last"
    ;;
  *pg_restore*)
    data=$(cat)
    case "$data" in PGDMP*) ;; *) exit 1;; esac
    ;;
esac
exit 0
`;

type Result = { status: number | null; stdout: string; stderr: string };

const oldStamp = (day: number) => `202001${String(day).padStart(2, '0')}T000000Z`;

/** A scratch VPS directory with the real backup.sh, a fake docker and a data volume. */
class BackupHarness {
  private readonly dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'backup-test-')));
  private readonly dataDir = path.join(this.dir, 'data');
  private readonly callLog = path.join(this.dir, 'calls.log');
  private readonly partialLog = path.join(this.dir, 'partials.log');
  readonly backupsDir = path.join(this.dataDir, 'backups');

  constructor(options: { backupsDir?: boolean } = {}) {
    mkdirSync(path.join(this.dir, 'bin'));
    try {
      copyFileSync(path.join(__dirname, 'backup.sh'), path.join(this.dir, 'backup.sh'));
    } catch (error) {
      this.cleanup();
      throw error;
    }
    chmodSync(path.join(this.dir, 'backup.sh'), 0o755);
    const docker = path.join(this.dir, 'bin', 'docker');
    writeFileSync(docker, FAKE_DOCKER);
    chmodSync(docker, 0o755);
    writeFileSync(
      path.join(this.dir, '.env.production'),
      `GATEWAY_API_KEY=${SECRETS[0]}\nPOSTGRES_PASSWORD=${SECRETS[1]}\n`,
      { mode: 0o600 },
    );
    mkdirSync(this.dataDir);
    if (options.backupsDir !== false) {
      mkdirSync(this.backupsDir);
      chmodSync(this.backupsDir, 0o755);
    }
  }

  run(options: { databases?: string; fake?: Record<string, string>; keep?: string } = {}): Result {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined) env[key] = value;
    }
    delete env.BACKUP_KEEP;
    Object.assign(env, options.fake ?? {}, {
      PATH: `${path.join(this.dir, 'bin')}:${process.env.PATH ?? ''}`,
      CALL_LOG: this.callLog,
      PARTIAL_LOG: this.partialLog,
      BACKUPS_DIR: this.backupsDir,
      EBAY_CORE_DATA_DIR: this.dataDir,
      FAKE_DATABASES: options.databases ?? 'ebay_core',
      TZ: 'Pacific/Auckland',
    });
    if (options.keep !== undefined) env.BACKUP_KEEP = options.keep;
    const result = spawnSync('bash', [path.join(this.dir, 'backup.sh')], { env, encoding: 'utf8' });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  }

  seed(name: string) {
    writeFileSync(path.join(this.backupsDir, name), `old ${name}\n`);
  }

  seedOld(db: string, days: number[]) {
    for (const day of days) this.seed(`${db}-${oldStamp(day)}.dump`);
  }

  files(): string[] {
    return readdirSync(this.backupsDir).sort();
  }

  filesOf(db: string): string[] {
    return this.files().filter((name) => name.startsWith(`${db}-`) && name.endsWith('.dump'));
  }

  read(name: string): string {
    return readFileSync(path.join(this.backupsDir, name), 'utf8');
  }

  mode(name: string): number {
    return statSync(path.join(this.backupsDir, name)).mode & 0o777;
  }

  backupsDirMode(): number {
    return statSync(this.backupsDir).mode & 0o777;
  }

  calls(): string[] {
    return existsSync(this.callLog)
      ? readFileSync(this.callLog, 'utf8').split('\n').filter(Boolean)
      : [];
  }

  dumpCalls(): string[] {
    return this.calls().filter((line) => line.includes('pg_dump'));
  }

  partialsSeenByDump(): string[] {
    return existsSync(this.partialLog)
      ? readFileSync(this.partialLog, 'utf8').split('\n').filter(Boolean)
      : [];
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

describe('backup.sh', () => {
  const harnesses: BackupHarness[] = [];

  const start = (options?: { backupsDir?: boolean }) => {
    const harness = new BackupHarness(options);
    harnesses.push(harness);
    return harness;
  };

  afterEach(() => {
    for (const harness of harnesses.splice(0)) harness.cleanup();
  });

  describe('data volume', () => {
    it('should fail without calling docker when the backups directory is missing', () => {
      // Given
      const vps = start({ backupsDir: false });

      // When
      const result = vps.run();

      // Then
      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/missing/i);
      expect(vps.calls()).toEqual([]);
    });
  });

  describe('docker commands', () => {
    it('should reach postgres through docker compose with the user taken from the container', () => {
      // Given
      const vps = start();

      // When
      const result = vps.run({ databases: 'ebay_core' });

      // Then
      expect(result.status).toBe(0);
      const calls = vps.calls();
      expect(calls.length).toBeGreaterThan(0);
      for (const call of calls) {
        expect(call).toMatch(/^docker :: compose /);
        expect(call).toContain('exec -T postgres');
        expect(call).not.toMatch(/-U ebay(\s|$)/);
      }
      const list = calls.find((call) => call.includes('pg_database'));
      expect(list).toContain('$POSTGRES_USER');
      const dump = vps.dumpCalls();
      expect(dump).toHaveLength(1);
      expect(dump[0]).toContain('$POSTGRES_USER');
      expect(dump[0].endsWith(' ebay_core')).toBe(true);
    });
  });

  describe('database discovery', () => {
    it('should skip postgres, the templates and the restore-check database', () => {
      // Given
      const vps = start();

      // When
      const result = vps.run({
        databases: 'postgres template0 template1 ebay_core ebay_core_restore_check other_db',
      });

      // Then
      expect(result.status).toBe(0);
      expect(vps.dumpCalls().map((call) => call.split(' ').at(-1))).toEqual([
        'ebay_core',
        'other_db',
      ]);
      expect(vps.filesOf('ebay_core')).toHaveLength(1);
      expect(vps.filesOf('other_db')).toHaveLength(1);
      expect(vps.files()).toHaveLength(2);
    });

    it('should fail when no database is left to dump', () => {
      // Given
      const vps = start();

      // When
      const result = vps.run({
        databases: 'postgres template0 template1 ebay_core_restore_check',
      });

      // Then
      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/no database/i);
      expect(vps.dumpCalls()).toEqual([]);
      expect(vps.files()).toEqual([]);
    });

    it('should fail and write nothing when listing the databases fails', () => {
      // Given
      const vps = start();

      // When
      const result = vps.run({ fake: { FAKE_LIST_FAIL: '1' } });

      // Then
      expect(result.status).not.toBe(0);
      expect(vps.dumpCalls()).toEqual([]);
      expect(vps.files()).toEqual([]);
    });

    it.each([
      ['a semicolon', 'bad;name'],
      ['an uppercase letter', 'EbayCore'],
      ['a dash', 'ebay-core'],
    ])('should fail a database name with %s without dumping or echoing it', (_name, bad) => {
      // Given
      const vps = start();

      // When
      const result = vps.run({ databases: `ebay_core ${bad}` });

      // Then
      expect(result.status).not.toBe(0);
      expect(vps.filesOf('ebay_core')).toHaveLength(1);
      expect(vps.files()).toHaveLength(1);
      expect(vps.calls().join('\n')).not.toContain(bad);
      expect(result.stdout + result.stderr).not.toContain(bad);
    });
  });

  describe('dumping', () => {
    it('should write one verified dump per database named with a UTC stamp, mode 600', () => {
      // Given
      const vps = start();
      const before = Date.now();

      // When
      const result = vps.run({ databases: 'alpha beta' });

      // Then
      expect(result.status).toBe(0);
      expect(vps.files().map((name) => name.replace(/\d{8}T\d{6}Z/, 'STAMP'))).toEqual([
        'alpha-STAMP.dump',
        'beta-STAMP.dump',
      ]);
      for (const db of ['alpha', 'beta']) {
        const [name] = vps.filesOf(db);
        const [, y, mo, d, h, mi, s] =
          /(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z/.exec(name) ?? [];
        const stampTime = Date.UTC(+y, +mo - 1, +d, +h, +mi, +s);
        expect(Math.abs(stampTime - before)).toBeLessThan(5 * 60 * 1000);
        expect(vps.read(name)).toBe(`PGDMP fake dump of ${db}\n`);
        expect(vps.mode(name)).toBe(0o600);
      }
      const verifies = vps.calls().filter((call) => call.includes('pg_restore --list'));
      expect(verifies).toHaveLength(2);
    });

    it('should dump to a .partial file first and leave none behind', () => {
      // Given
      const vps = start();

      // When
      const result = vps.run({ databases: 'ebay_core' });

      // Then
      expect(result.status).toBe(0);
      expect(vps.partialsSeenByDump()).toHaveLength(1);
      expect(vps.files().filter((name) => name.endsWith('.partial'))).toEqual([]);
    });

    it('should not touch the mode of the backups directory', () => {
      // Given
      const vps = start();

      // When
      vps.run();

      // Then
      expect(vps.backupsDirMode()).toBe(0o755);
    });

    it('should reject a dump that pg_restore --list cannot read and keep nothing of it', () => {
      // Given
      const vps = start();

      // When
      const result = vps.run({
        databases: 'ebay_core',
        fake: { FAKE_DUMP_GARBAGE_DBS: 'ebay_core' },
      });

      // Then
      expect(result.status).not.toBe(0);
      expect(vps.files()).toEqual([]);
    });
  });

  describe('a database whose dump fails', () => {
    it('should still dump the others, name the failed one and exit non-zero', () => {
      // Given
      const vps = start();

      // When
      const result = vps.run({
        databases: 'alpha beta gamma',
        fake: { FAKE_DUMP_FAIL_DBS: 'beta' },
      });

      // Then
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('beta');
      expect(vps.filesOf('alpha')).toHaveLength(1);
      expect(vps.filesOf('gamma')).toHaveLength(1);
      expect(vps.files()).toHaveLength(2);
      expect(result.stdout).toMatch(/^backup ok: alpha-/m);
      expect(result.stdout).toMatch(/^backup ok: gamma-/m);
      expect(result.stdout).not.toMatch(/backup ok: beta/);
    });

    it('should keep all its old dumps while the others are trimmed', () => {
      // Given
      const vps = start();
      vps.seedOld('alpha', [1, 2, 3, 4]);
      vps.seedOld('beta', [1, 2, 3, 4]);

      // When
      vps.run({
        databases: 'alpha beta',
        keep: '2',
        fake: { FAKE_DUMP_FAIL_DBS: 'alpha' },
      });

      // Then
      expect(vps.filesOf('alpha')).toHaveLength(4);
      expect(vps.filesOf('beta')).toHaveLength(2);
    });
  });

  describe('retention', () => {
    it('should keep the newest BACKUP_KEEP dumps of each database independently', () => {
      // Given
      const vps = start();
      vps.seedOld('ebay_core', [1, 2, 3, 4, 5]);
      vps.seedOld('ebay_core_production', [1, 2, 3, 4, 5]);

      // When
      const result = vps.run({ databases: 'ebay_core ebay_core_production', keep: '3' });

      // Then
      expect(result.status).toBe(0);
      for (const db of ['ebay_core', 'ebay_core_production']) {
        const files = vps.filesOf(db);
        expect(files).toHaveLength(3);
        expect(files).toContain(`${db}-${oldStamp(5)}.dump`);
        expect(files).toContain(`${db}-${oldStamp(4)}.dump`);
        expect(files).not.toContain(`${db}-${oldStamp(3)}.dump`);
      }
    });

    it('should never touch unrelated files or dumps of databases that are not listed', () => {
      // Given
      const vps = start();
      vps.seedOld('ebay_core', [1, 2, 3]);
      vps.seed('unlisted-20190101T000000Z.dump');
      vps.seed('notes.txt');

      // When
      vps.run({ databases: 'ebay_core', keep: '1' });

      // Then
      expect(vps.files()).toContain('unlisted-20190101T000000Z.dump');
      expect(vps.files()).toContain('notes.txt');
      expect(vps.filesOf('ebay_core')).toHaveLength(1);
    });

    it('should keep 14 dumps by default', () => {
      // Given
      const vps = start();
      vps.seedOld(
        'ebay_core',
        Array.from({ length: 16 }, (_, i) => i + 1),
      );

      // When
      vps.run({ databases: 'ebay_core' });

      // Then
      const files = vps.filesOf('ebay_core');
      expect(files).toHaveLength(14);
      expect(files).not.toContain(`ebay_core-${oldStamp(3)}.dump`);
      expect(files).toContain(`ebay_core-${oldStamp(4)}.dump`);
    });
  });

  describe('output', () => {
    it('should print one ok line per database with the number of dumps kept', () => {
      // Given
      const vps = start();
      vps.seedOld('ebay_core', [1, 2, 3, 4]);

      // When
      const result = vps.run({ databases: 'ebay_core other_db', keep: '3' });

      // Then
      expect(result.stdout).toMatch(/^backup ok: ebay_core-\d{8}T\d{6}Z\.dump \(3 kept\)$/m);
      expect(result.stdout).toMatch(/^backup ok: other_db-\d{8}T\d{6}Z\.dump \(1 kept\)$/m);
    });

    it('should never print the secrets of .env.production', () => {
      // Given
      const vps = start();

      // When
      const success = vps.run({ databases: 'ebay_core other_db' });
      const failure = vps.run({ fake: { FAKE_DUMP_FAIL_DBS: 'ebay_core' } });

      // Then
      expectNoSecrets(success);
      expectNoSecrets(failure);
    });
  });
});
