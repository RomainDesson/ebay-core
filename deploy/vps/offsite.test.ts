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
const USER = 'u000000-sub1';
const HOST = 'storagebox.invalid';
const RECIPIENT = `age1${'q'.repeat(58)}`;
const AGE_HEADER = 'age-encryption.org/v1';
const REMOTE_DIR = 'ebay-core';

const FAKE_AGE = `#!/bin/bash
echo "age :: $*" >> "$CALL_LOG.age"
[ -n "\${FAKE_AGE_FAIL-}" ] && exit 1
out=
in=
while [ $# -gt 0 ]; do
  case "$1" in
    -r) shift 2;;
    -o) out=$2; shift 2;;
    *) in=$1; shift;;
  esac
done
{ echo 'age-encryption.org/v1'; base64 < "$in" | rev; } > "$out"
`;

const FAKE_SFTP = `#!/bin/bash
set -f
echo "sftp :: $*" >> "$CALL_LOG.sftp"
batch=
prev=
for a in "$@"; do
  [ "$prev" = -b ] && batch=$a
  prev=$a
done
content=$(cat "$batch")
n=$(ls -1 "$BATCH_DIR" | wc -l | tr -d ' ')
printf '%s\\n' "$content" > "$BATCH_DIR/batch-$(printf %03d "$n")"
[ -n "\${FAKE_SFTP_FAIL_CONNECT-}" ] && exit 255
cwd="$REMOTE_ROOT"
while IFS= read -r line; do
  [ -z "$line" ] && continue
  ignore=0
  case "$line" in -*) ignore=1; line=\${line#-};; esac
  line=\${line//\\"/}
  set -- $line
  cmd=$1
  shift
  rc=0
  case "$cmd" in
    mkdir) mkdir "$cwd/$1" 2>/dev/null || rc=1;;
    cd) if [ -d "$cwd/$1" ]; then cwd="$cwd/$1"; else rc=1; fi;;
    ls) set +f; for f in "$cwd"/*; do [ -e "$f" ] && basename "$f"; done; set -f;;
    put)
      if [ -n "\${FAKE_SFTP_FAIL_PUT-}" ]; then rc=1; else cp "$1" "$cwd/$2" || rc=1; fi;;
    rename) mv "$cwd/$1" "$cwd/$2" || rc=1;;
    rm)
      set +f
      for f in "$cwd"/$1; do
        if [ -e "$f" ]; then rm -f -- "$f"; else rc=1; fi
      done
      set -f;;
    *) echo "fake sftp: unsupported command $cmd" >&2; rc=1;;
  esac
  if [ $rc -ne 0 ] && [ $ignore -eq 0 ]; then exit 1; fi
done <<< "$content"
exit 0
`;

type Result = { status: number | null; stdout: string; stderr: string };

const configWith = (overrides: Record<string, string | null> = {}, extra: string[] = []) => {
  const merged: Record<string, string | null> = {
    STORAGE_BOX_USER: USER,
    STORAGE_BOX_HOST: HOST,
    AGE_RECIPIENT: RECIPIENT,
    ...overrides,
  };
  return [
    ...Object.entries(merged)
      .filter(([, value]) => value !== null)
      .map(([key, value]) => `${key}=${value}`),
    ...extra,
  ];
};

const decrypt = (encrypted: string) => {
  const [header, ...body] = encrypted.split('\n');
  expect(header).toBe(AGE_HEADER);
  const reversed = body.map((line) => [...line].reverse().join('')).join('\n');
  return Buffer.from(reversed, 'base64').toString('utf8');
};

const dumpName = (db: string, stamp: string) => `${db}-${stamp}.dump`;

/** A scratch VPS directory with the real offsite.sh, a fake age and sftp over a fake remote disk. */
class OffsiteHarness {
  readonly dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'offsite-test-')));
  readonly keyFile = path.join(this.dir, 'home', '.ssh', 'storagebox_ed25519');
  readonly knownHosts = path.join(this.dir, 'storagebox_known_hosts');
  private readonly dataDir = path.join(this.dir, 'data');
  private readonly backupsDir = path.join(this.dataDir, 'backups');
  private readonly remoteRoot = path.join(this.dir, 'remote');
  private readonly batchDir = path.join(this.dir, 'batches');
  private readonly tmpDir = path.join(this.dir, 'tmp');
  private readonly callLog = path.join(this.dir, 'calls.log');

  constructor(options: { noKey?: boolean; noKnownHosts?: boolean; envFile?: boolean } = {}) {
    try {
      mkdirSync(path.join(this.dir, 'bin'));
      copyFileSync(path.join(__dirname, 'offsite.sh'), path.join(this.dir, 'offsite.sh'));
    } catch (error) {
      this.cleanup();
      throw error;
    }
    chmodSync(path.join(this.dir, 'offsite.sh'), 0o755);
    this.writeExecutable('bin/age', FAKE_AGE);
    this.writeExecutable('bin/sftp', FAKE_SFTP);
    for (const folder of [this.dataDir, this.backupsDir, this.remoteRoot, this.batchDir, this.tmpDir]) {
      mkdirSync(folder);
    }
    mkdirSync(path.dirname(this.keyFile), { recursive: true });
    if (!options.noKey) writeFileSync(this.keyFile, 'fake private key\n', { mode: 0o600 });
    if (!options.noKnownHosts) writeFileSync(this.knownHosts, `${HOST} ssh-ed25519 AAAAfake\n`);
    if (options.envFile) {
      writeFileSync(
        path.join(this.dir, '.env.production'),
        `GATEWAY_API_KEY=${SECRETS[0]}\nPOSTGRES_PASSWORD=${SECRETS[1]}\n`,
        { mode: 0o600 },
      );
    }
    this.writeConfig(configWith());
  }

  private writeExecutable(name: string, content: string) {
    const file = path.join(this.dir, name);
    writeFileSync(file, content);
    chmodSync(file, 0o755);
  }

  writeConfig(lines: string[] | null, mode = 0o600) {
    const file = path.join(this.dir, 'offsite.env');
    if (lines === null) {
      rmSync(file, { force: true });
      return;
    }
    writeFileSync(file, `${lines.join('\n')}\n`);
    chmodSync(file, mode);
  }

  run(fake: Record<string, string> = {}): Result {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined) env[key] = value;
    }
    Object.assign(env, fake, {
      PATH: `${path.join(this.dir, 'bin')}:${process.env.PATH ?? ''}`,
      HOME: path.join(this.dir, 'home'),
      TMPDIR: this.tmpDir,
      CALL_LOG: this.callLog,
      BATCH_DIR: this.batchDir,
      REMOTE_ROOT: this.remoteRoot,
      EBAY_CORE_DATA_DIR: this.dataDir,
    });
    const result = spawnSync('bash', [path.join(this.dir, 'offsite.sh')], { env, encoding: 'utf8' });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  }

  /** Forgets the calls of the previous run. */
  resetLogs() {
    rmSync(`${this.callLog}.age`, { force: true });
    rmSync(`${this.callLog}.sftp`, { force: true });
    rmSync(this.batchDir, { recursive: true, force: true });
    mkdirSync(this.batchDir);
  }

  /** Writes a local dump; returns its content. */
  seedLocal(name: string): string {
    const content = `PGDMP fake dump of ${name}\n`;
    writeFileSync(path.join(this.backupsDir, name), content);
    return content;
  }

  seedLocalOther(name: string) {
    writeFileSync(path.join(this.backupsDir, name), `other ${name}\n`);
  }

  seedRemote(names: string[], dir = REMOTE_DIR) {
    mkdirSync(path.join(this.remoteRoot, dir), { recursive: true });
    for (const name of names) writeFileSync(path.join(this.remoteRoot, dir, name), `remote ${name}\n`);
  }

  remoteFiles(dir = REMOTE_DIR): string[] {
    const folder = path.join(this.remoteRoot, dir);
    return existsSync(folder) ? readdirSync(folder).sort() : [];
  }

  remoteContent(name: string, dir = REMOTE_DIR): string {
    return readFileSync(path.join(this.remoteRoot, dir, name), 'utf8');
  }

  /** Everything on the fake remote disk, with its relative path. */
  remoteEverything(): string[] {
    return readdirSync(this.remoteRoot, { recursive: true, encoding: 'utf8' }).sort();
  }

  localFiles(): string[] {
    return readdirSync(this.backupsDir).sort();
  }

  localSnapshot(): Record<string, string> {
    return Object.fromEntries(
      this.localFiles().map((name) => [name, readFileSync(path.join(this.backupsDir, name), 'utf8')]),
    );
  }

  tmpLeftovers(): string[] {
    return readdirSync(this.tmpDir);
  }

  private lines(file: string): string[] {
    return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];
  }

  sftpCalls(): string[] {
    return this.lines(`${this.callLog}.sftp`);
  }

  ageCalls(): string[] {
    return this.lines(`${this.callLog}.age`);
  }

  /** Each sftp session as its batch lines (double quotes removed). */
  batches(): string[][] {
    return readdirSync(this.batchDir)
      .sort()
      .map((name) =>
        readFileSync(path.join(this.batchDir, name), 'utf8')
          .split('\n')
          .map((line) => line.replace(/"/g, '').trim())
          .filter(Boolean),
      );
  }

  batchLines(): string[] {
    return this.batches().flat();
  }

  putLines(): string[] {
    return this.batchLines().filter((line) => /^-?put /.test(line));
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

describe('ebay-core-backup.service', () => {
  it('should run the dump then the off-site copy, in that order', () => {
    // Given
    const unit = readFileSync(path.join(__dirname, 'ebay-core-backup.service'), 'utf8');

    // When
    const execStarts = unit.split('\n').filter((line) => line.startsWith('ExecStart='));

    // Then
    expect(execStarts).toEqual([
      'ExecStart=/opt/ebay-core/backup.sh',
      'ExecStart=/opt/ebay-core/offsite.sh',
    ]);
  });
});

describe('offsite.sh', () => {
  const harnesses: OffsiteHarness[] = [];

  const start = (options?: ConstructorParameters<typeof OffsiteHarness>[0]) => {
    const harness = new OffsiteHarness(options);
    harnesses.push(harness);
    return harness;
  };

  afterEach(() => {
    for (const harness of harnesses.splice(0)) harness.cleanup();
  });

  const expectRefused = (vps: OffsiteHarness, result: Result, before: Record<string, string>) => {
    expect(result.status).not.toBe(0);
    expect(result.stderr).not.toBe('');
    expect(vps.sftpCalls()).toEqual([]);
    expect(vps.ageCalls()).toEqual([]);
    expect(vps.remoteEverything()).toEqual([]);
    expect(vps.localSnapshot()).toEqual(before);
    expect(vps.tmpLeftovers()).toEqual([]);
  };

  const seedOneDump = (vps: OffsiteHarness) => {
    vps.seedLocal(dumpName('ebay_core', '20250101T000000Z'));
    return vps.localSnapshot();
  };

  describe('configuration file', () => {
    it('should refuse a missing offsite.env', () => {
      // Given
      const vps = start();
      const before = seedOneDump(vps);
      vps.writeConfig(null);

      // When
      const result = vps.run();

      // Then
      expectRefused(vps, result, before);
    });

    it.each([
      ['group-readable', 0o640],
      ['group-writable', 0o620],
      ['world-readable', 0o644],
      ['world-writable', 0o606],
      ['open to everyone', 0o666],
    ])('should refuse an offsite.env that is %s', (_name, mode) => {
      // Given
      const vps = start();
      const before = seedOneDump(vps);
      vps.writeConfig(configWith(), mode);

      // When
      const result = vps.run();

      // Then
      expectRefused(vps, result, before);
    });

    it('should accept a read-only offsite.env, comments and blank lines', () => {
      // Given
      const vps = start();
      seedOneDump(vps);
      vps.writeConfig(['# Storage Box', '', ...configWith(), '', '# end'], 0o400);

      // When
      const result = vps.run();

      // Then
      expect(result.status).toBe(0);
    });

    it('should refuse an unknown key and name it without its value', () => {
      // Given
      const vps = start();
      const before = seedOneDump(vps);
      vps.writeConfig(configWith({}, ['UNEXPECTED_KEY=sentinel-value']));

      // When
      const result = vps.run();

      // Then
      expectRefused(vps, result, before);
      expect(result.stderr).toContain('UNEXPECTED_KEY');
      expect(result.stdout + result.stderr).not.toContain('sentinel-value');
    });

    it.each(['STORAGE_BOX_USER', 'STORAGE_BOX_HOST', 'AGE_RECIPIENT'])(
      'should refuse a missing %s and name it',
      (key) => {
        // Given
        const vps = start();
        const before = seedOneDump(vps);
        vps.writeConfig(configWith({ [key]: null }));

        // When
        const result = vps.run();

        // Then
        expectRefused(vps, result, before);
        expect(result.stderr).toContain(key);
      },
    );

    it.each([
      ['STORAGE_BOX_USER', ''],
      ['STORAGE_BOX_USER', 'Bad_User'],
      ['STORAGE_BOX_USER', 'u1;rm'],
      ['STORAGE_BOX_HOST', 'host/evil'],
      ['STORAGE_BOX_HOST', 'Upper.Example'],
      ['AGE_RECIPIENT', 'not-an-age-key'],
      ['AGE_RECIPIENT', 'age1UPPER'],
      ['REMOTE_DIR', 'sub/dir'],
      ['REMOTE_DIR', '../escape'],
      ['REMOTE_KEEP', 'many-days'],
      ['REMOTE_KEEP', '0'],
      ['REMOTE_KEEP', '1.5'],
    ])('should refuse %s=%j and name the key without its value', (key, value) => {
      // Given
      const vps = start();
      const before = seedOneDump(vps);
      vps.writeConfig(configWith({ [key]: value }));

      // When
      const result = vps.run();

      // Then
      expectRefused(vps, result, before);
      expect(result.stderr).toContain(key);
      if (value.length > 3) expect(result.stdout + result.stderr).not.toContain(value);
    });

    it('should parse the file and never execute a value', () => {
      // Given
      const vps = start();
      const before = seedOneDump(vps);
      const pwned = path.join(vps.dir, 'pwned');
      vps.writeConfig(configWith({ REMOTE_DIR: `$(touch ${pwned})` }));

      // When
      const result = vps.run();

      // Then
      expectRefused(vps, result, before);
      expect(existsSync(pwned)).toBe(false);
    });

    it('should refuse when the default SSH key does not exist', () => {
      // Given
      const vps = start({ noKey: true });
      const before = seedOneDump(vps);

      // When
      const result = vps.run();

      // Then
      expectRefused(vps, result, before);
    });

    it('should refuse when the configured SSH_KEY does not exist', () => {
      // Given
      const vps = start();
      const before = seedOneDump(vps);
      vps.writeConfig(configWith({ SSH_KEY: path.join(vps.dir, 'missing_key') }));

      // When
      const result = vps.run();

      // Then
      expectRefused(vps, result, before);
      expect(result.stderr).toContain('SSH_KEY');
    });

    it('should refuse when the default known_hosts file does not exist', () => {
      // Given
      const vps = start({ noKnownHosts: true });
      const before = seedOneDump(vps);

      // When
      const result = vps.run();

      // Then
      expectRefused(vps, result, before);
    });

    it('should refuse when the configured KNOWN_HOSTS does not exist', () => {
      // Given
      const vps = start();
      const before = seedOneDump(vps);
      vps.writeConfig(configWith({ KNOWN_HOSTS: path.join(vps.dir, 'missing_hosts') }));

      // When
      const result = vps.run();

      // Then
      expectRefused(vps, result, before);
      expect(result.stderr).toContain('KNOWN_HOSTS');
    });

    it('should use the configured SSH_KEY and KNOWN_HOSTS', () => {
      // Given
      const vps = start();
      seedOneDump(vps);
      const key = path.join(vps.dir, 'custom_key');
      const hosts = path.join(vps.dir, 'custom_hosts');
      writeFileSync(key, 'key\n');
      writeFileSync(hosts, 'hosts\n');
      vps.writeConfig(configWith({ SSH_KEY: key, KNOWN_HOSTS: hosts }));

      // When
      const result = vps.run();

      // Then
      expect(result.status).toBe(0);
      for (const call of vps.sftpCalls()) {
        expect(call).toContain(`-i ${key}`);
        expect(call).toContain(`UserKnownHostsFile=${hosts}`);
      }
    });

    it('should use a configured REMOTE_DIR', () => {
      // Given
      const vps = start();
      seedOneDump(vps);
      vps.writeConfig(configWith({ REMOTE_DIR: 'custom-dir' }));

      // When
      const result = vps.run();

      // Then
      expect(result.status).toBe(0);
      expect(vps.remoteFiles('custom-dir')).toEqual(['ebay_core-20250101T000000Z.dump.age']);
      expect(vps.remoteEverything()).not.toContain(REMOTE_DIR);
    });
  });

  describe('local dumps', () => {
    it('should fail when there is no dump at all', () => {
      // Given
      const vps = start();
      vps.seedLocalOther('notes.txt');

      // When
      const result = vps.run();

      // Then
      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/^offsite failed/);
      expect(vps.putLines()).toEqual([]);
      expect(vps.ageCalls()).toEqual([]);
    });

    it('should only send complete dumps and ignore partial and other files', () => {
      // Given
      const vps = start();
      vps.seedLocal(dumpName('ebay_core', '20250101T000000Z'));
      vps.seedLocalOther('ebay_core-20250102T000000Z.dump.partial');
      vps.seedLocalOther('.ebay_core-20250103T000000Z.dump.partial');
      vps.seedLocalOther('notes.txt');

      // When
      const result = vps.run();

      // Then
      expect(result.status).toBe(0);
      expect(vps.remoteFiles()).toEqual(['ebay_core-20250101T000000Z.dump.age']);
    });
  });

  describe('first upload', () => {
    const LOCAL = [
      dumpName('ebay_core', '20250101T000000Z'),
      dumpName('ebay_core', '20250102T000000Z'),
      dumpName('ebay_core_production', '20250101T000000Z'),
      dumpName('ebay_core_production', '20250102T000000Z'),
    ];
    const NEWEST = [LOCAL[1], LOCAL[3]];
    const OLDER = [LOCAL[0], LOCAL[2]];

    it('should upload only the newest dump of each database, encrypted with the age header and the original content', () => {
      // Given
      const vps = start();
      const contents = Object.fromEntries(LOCAL.map((name) => [name, vps.seedLocal(name)]));

      // When
      const result = vps.run();

      // Then
      expect(result.status).toBe(0);
      expect(vps.remoteFiles()).toEqual(NEWEST.map((name) => `${name}.age`).sort());
      for (const name of NEWEST) {
        const remote = vps.remoteContent(`${name}.age`);
        expect(remote.startsWith(AGE_HEADER)).toBe(true);
        expect(remote).not.toContain('PGDMP fake dump');
        expect(decrypt(remote)).toBe(contents[name]);
      }
      expect(result.stdout).toMatch(/^offsite ok: 2 uploaded/m);
    });

    it('should never send the older local dumps of a database, nor encrypt them', () => {
      // Given
      const vps = start();
      for (const name of LOCAL) vps.seedLocal(name);

      // When
      vps.run();

      // Then
      const remote = vps.remoteFiles();
      const calls = vps.ageCalls();
      expect(calls).toHaveLength(2);
      for (const name of OLDER) {
        expect(remote).not.toContain(`${name}.age`);
        expect(calls.filter((call) => call.includes(name))).toEqual([]);
        expect(vps.putLines().filter((line) => line.includes(name))).toEqual([]);
      }
      for (const name of NEWEST) {
        expect(calls.filter((call) => call.endsWith(`/${name}`))).toHaveLength(1);
      }
    });

    it('should encrypt with age for the recipient only, never with a passphrase', () => {
      // Given
      const vps = start();
      for (const name of LOCAL) vps.seedLocal(name);

      // When
      vps.run();

      // Then
      const calls = vps.ageCalls();
      expect(calls).toHaveLength(2);
      for (const call of calls) {
        expect(call).toContain(`-r ${RECIPIENT}`);
        expect(call).toContain('-o ');
        expect(call).not.toMatch(/\s-[pid](\s|$)/);
      }
    });

    it('should connect with the pinned host key, the key file and port 23', () => {
      // Given
      const vps = start();
      for (const name of LOCAL) vps.seedLocal(name);

      // When
      vps.run();

      // Then
      const calls = vps.sftpCalls();
      expect(calls.length).toBeGreaterThan(0);
      for (const call of calls) {
        expect(call).toMatch(/-b \S+/);
        expect(call).toContain('-P 23');
        expect(call).toContain(`-i ${vps.keyFile}`);
        expect(call).toContain('IdentitiesOnly=yes');
        expect(call).toContain('BatchMode=yes');
        expect(call).toContain('StrictHostKeyChecking=yes');
        expect(call).toContain(`UserKnownHostsFile=${vps.knownHosts}`);
        expect(call).not.toContain('StrictHostKeyChecking=no');
        expect(call.endsWith(` ${USER}@${HOST}`)).toBe(true);
      }
    });

    it('should open the first session by creating, entering and listing the remote directory', () => {
      // Given
      const vps = start();
      for (const name of LOCAL) vps.seedLocal(name);

      // When
      vps.run();

      // Then
      expect(vps.batches()[0].slice(0, 3)).toEqual([`-mkdir ${REMOTE_DIR}`, `cd ${REMOTE_DIR}`, 'ls -1']);
    });

    it('should upload under a .partial name then rename it', () => {
      // Given
      const vps = start();
      for (const name of LOCAL) vps.seedLocal(name);

      // When
      vps.run();

      // Then
      const lines = vps.batchLines();
      for (const name of NEWEST) {
        const put = lines.findIndex((line) =>
          new RegExp(`^put \\S+ ${name}\\.age\\.partial$`).test(line),
        );
        const rename = lines.findIndex(
          (line) => line === `rename ${name}.age.partial ${name}.age`,
        );
        expect(put).toBeGreaterThanOrEqual(0);
        expect(rename).toBeGreaterThan(put);
      }
      expect(vps.remoteFiles().filter((name) => name.endsWith('.partial'))).toEqual([]);
    });

    it('should encrypt in a temporary directory and leave nothing behind', () => {
      // Given
      const vps = start();
      for (const name of LOCAL) vps.seedLocal(name);
      const before = vps.localSnapshot();

      // When
      vps.run();

      // Then
      for (const call of vps.ageCalls()) {
        const out = /-o (\S+)/.exec(call)?.[1] ?? '';
        expect(out).not.toBe('');
        expect(path.dirname(out)).not.toBe(path.join(vps.dir, 'data', 'backups'));
        expect(existsSync(out)).toBe(false);
      }
      expect(vps.tmpLeftovers()).toEqual([]);
      expect(vps.localSnapshot()).toEqual(before);
    });

    it('should run without .env.production in its directory', () => {
      // Given
      const vps = start();
      for (const name of LOCAL) vps.seedLocal(name);

      // When
      const result = vps.run();

      // Then
      expect(existsSync(path.join(vps.dir, '.env.production'))).toBe(false);
      expect(result.status).toBe(0);
    });

    it('should never print the secrets of .env.production', () => {
      // Given
      const vps = start({ envFile: true });
      for (const name of LOCAL) vps.seedLocal(name);

      // When
      const success = vps.run();
      const failure = vps.run({ FAKE_AGE_FAIL: '1' });

      // Then
      expectNoSecrets(success);
      expectNoSecrets(failure);
    });
  });

  describe('what is already remote', () => {
    it('should send nothing on a second run with nothing new', () => {
      // Given
      const vps = start();
      vps.seedLocal(dumpName('ebay_core', '20250101T000000Z'));
      vps.run();
      vps.resetLogs();

      // When
      const result = vps.run();

      // Then
      expect(result.status).toBe(0);
      expect(result.stdout).toMatch(/^offsite ok: .*0/m);
      expect(vps.putLines()).toEqual([]);
      expect(vps.ageCalls()).toEqual([]);
    });

    it('should send only the newest local dump, and only when newer than the newest remote one', () => {
      // Given
      const vps = start();
      vps.seedRemote([`${dumpName('ebay_core', '20250102T000000Z')}.age`]);
      vps.seedLocal(dumpName('ebay_core', '20250101T000000Z'));
      vps.seedLocal(dumpName('ebay_core', '20250102T000000Z'));
      vps.seedLocal(dumpName('ebay_core', '20250103T000000Z'));
      vps.seedLocal(dumpName('ebay_core', '20250104T000000Z'));

      // When
      const result = vps.run();

      // Then
      expect(result.status).toBe(0);
      expect(vps.putLines()).toHaveLength(1);
      expect(vps.putLines()[0]).toContain('ebay_core-20250104T000000Z.dump.age.partial');
      expect(vps.ageCalls()).toHaveLength(1);
    });

    it('should never re-send a dump older than the remote one, decided per database', () => {
      // Given
      const vps = start();
      vps.seedRemote([`${dumpName('ebay_core', '20250105T000000Z')}.age`]);
      vps.seedLocal(dumpName('ebay_core', '20250101T000000Z'));
      vps.seedLocal(dumpName('ebay_core', '20250106T000000Z'));
      vps.seedLocal(dumpName('ebay_core_production', '20250101T000000Z'));
      vps.seedLocal(dumpName('other_db', '20250101T000000Z'));

      // When
      const result = vps.run();

      // Then
      expect(result.status).toBe(0);
      expect(vps.remoteFiles()).toEqual([
        'ebay_core-20250105T000000Z.dump.age',
        'ebay_core-20250106T000000Z.dump.age',
        'ebay_core_production-20250101T000000Z.dump.age',
        'other_db-20250101T000000Z.dump.age',
      ]);
    });

    it('should remove stale .partial files and leave other remote files alone', () => {
      // Given
      const vps = start();
      vps.seedRemote([
        'ebay_core-20240101T000000Z.dump.age.partial',
        'ebay_core-20240102T000000Z.dump.age.partial',
        'notes.txt',
      ]);
      vps.seedLocal(dumpName('ebay_core', '20250101T000000Z'));

      // When
      const result = vps.run();

      // Then
      expect(result.status).toBe(0);
      expect(vps.remoteFiles()).toEqual(['ebay_core-20250101T000000Z.dump.age', 'notes.txt']);
    });
  });

  describe('remote retention', () => {
    it('should keep the newest REMOTE_KEEP dumps of each database and nothing else changes', () => {
      // Given
      const vps = start();
      vps.writeConfig(configWith({ REMOTE_KEEP: '2' }));
      vps.seedRemote([
        'ebay_core-20240101T000000Z.dump.age',
        'ebay_core-20240102T000000Z.dump.age',
        'ebay_core-20240103T000000Z.dump.age',
        'ebay_core_production-20240101T000000Z.dump.age',
        'ebay_core_production-20240102T000000Z.dump.age',
        'notes.txt',
      ]);
      vps.seedLocal(dumpName('ebay_core', '20250101T000000Z'));

      // When
      const result = vps.run();

      // Then
      expect(result.status).toBe(0);
      expect(vps.remoteFiles()).toEqual([
        'ebay_core-20240103T000000Z.dump.age',
        'ebay_core-20250101T000000Z.dump.age',
        'ebay_core_production-20240101T000000Z.dump.age',
        'ebay_core_production-20240102T000000Z.dump.age',
        'notes.txt',
      ]);
    });

    it('should keep 30 dumps per database by default', () => {
      // Given
      const vps = start();
      const old = Array.from(
        { length: 32 },
        (_, i) => `ebay_core-20200101T0000${String(i + 10)}Z.dump.age`,
      );
      vps.seedRemote(old);
      vps.seedLocal(dumpName('ebay_core', '20250101T000000Z'));

      // When
      const result = vps.run();

      // Then
      expect(result.status).toBe(0);
      expect(vps.remoteFiles()).toEqual(
        [...old.slice(3), 'ebay_core-20250101T000000Z.dump.age'].sort(),
      );
    });

    it('should delete nothing remote when an upload fails', () => {
      // Given
      const vps = start();
      vps.writeConfig(configWith({ REMOTE_KEEP: '1' }));
      const old = [
        'ebay_core-20240101T000000Z.dump.age',
        'ebay_core-20240102T000000Z.dump.age',
        'ebay_core-20240103T000000Z.dump.age',
      ];
      vps.seedRemote(old);
      vps.seedLocal(dumpName('ebay_core', '20250101T000000Z'));

      // When
      const result = vps.run({ FAKE_SFTP_FAIL_PUT: '1' });

      // Then
      expect(result.status).not.toBe(0);
      expect(vps.remoteFiles()).toEqual(old);
    });
  });

  describe('failures', () => {
    it.each([
      ['age fails', { FAKE_AGE_FAIL: '1' }],
      ['the connection fails', { FAKE_SFTP_FAIL_CONNECT: '1' }],
      ['an upload fails', { FAKE_SFTP_FAIL_PUT: '1' }],
    ])('should report offsite failed and keep the local dumps when %s', (_name, fake) => {
      // Given
      const vps = start();
      vps.seedLocal(dumpName('ebay_core', '20250101T000000Z'));
      vps.seedLocal(dumpName('ebay_core', '20250102T000000Z'));
      const before = vps.localSnapshot();

      // When
      const result = vps.run(fake);

      // Then
      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/^offsite failed/);
      expect(result.stdout).not.toContain('offsite ok');
      expect(vps.localSnapshot()).toEqual(before);
      expect(vps.tmpLeftovers()).toEqual([]);
    });
  });
});
