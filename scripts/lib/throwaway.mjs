// Helpers shared by the scripts that need a throwaway Postgres or child processes.
// Never prints connection strings nor secrets.
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import disposableDatabase from './disposableDatabase.cjs';

const { assertDisposableDatabase } = disposableDatabase;

const cleanups = [];
let cleaned = false;

/** Registers something to undo when the script ends (run in reverse order). */
export const onCleanup = (cleanup) => cleanups.push(cleanup);

export async function runCleanups() {
  if (cleaned) return;
  cleaned = true;
  for (const cleanup of cleanups.reverse()) await cleanup();
}

/** Cleans up on SIGINT/SIGTERM too, then exits with the conventional 128 + signal code. */
export function cleanupOnSignals() {
  for (const [signal, code] of [
    ['SIGINT', 130],
    ['SIGTERM', 143],
  ]) {
    process.on(signal, async () => {
      await runCleanups();
      process.exit(code);
    });
  }
}

export const secret = () => randomBytes(32).toString('base64');

export const freePort = () =>
  new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });

/**
 * URL of a throwaway Postgres: `existingUrl` when given (e.g. a CI service container), only if it
 * passes the disposable-database guard (name ending with _test or _ci, ALLOW_DISPOSABLE_DB_WIPE=1);
 * otherwise a Docker container on a free port, stopped at cleanup.
 */
export async function startDatabase(label, existingUrl) {
  if (existingUrl) {
    assertDisposableDatabase(existingUrl, process.env.ALLOW_DISPOSABLE_DB_WIPE);
    return existingUrl;
  }
  const port = await freePort();
  const password = randomBytes(12).toString('hex');
  const name = `ebay-core-${label}-${process.pid}`;
  const run = spawnSync(
    'docker',
    ['run', '-d', '--rm', '--name', name, '-p', `127.0.0.1:${port}:5432`]
      .concat(['-e', 'POSTGRES_USER=throwaway', '-e', `POSTGRES_PASSWORD=${password}`])
      .concat(['-e', 'POSTGRES_DB=throwaway_test', 'postgres:17-alpine']),
    { encoding: 'utf8' },
  );
  if (run.status !== 0)
    throw new Error('Could not start the throwaway Postgres (is Docker running?)');
  onCleanup(() => spawnSync('docker', ['stop', name], { stdio: 'ignore' }));
  for (let i = 0; i < 60; i += 1) {
    const ready = spawnSync('docker', [
      'exec',
      name,
      'pg_isready',
      '-U',
      'throwaway',
      '-d',
      'throwaway_test',
    ]);
    if (ready.status === 0) {
      return `postgresql://throwaway:${password}@127.0.0.1:${port}/throwaway_test`;
    }
    await sleep(1000);
  }
  throw new Error('The throwaway Postgres did not become ready');
}

/**
 * Stops a child started with `detached: true` (own process group): SIGTERM to the group, then
 * SIGKILL after `graceMs`. Only touches that group.
 */
export async function killGroup(child, isExited, graceMs = 5000) {
  if (isExited()) return;
  try {
    process.kill(-child.pid, 'SIGTERM');
  } catch {
    return;
  }
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    await sleep(100);
    if (isExited()) return;
  }
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    // already gone
  }
}
