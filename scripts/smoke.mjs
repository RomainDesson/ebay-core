// Smoke test of the built gateway (`npm run build` first). Never prints the API key nor URLs.
//
// Local mode (default): starts `npm run start:prod` on a free port against a throwaway Postgres
// (SMOKE_DATABASE_URL if given, e.g. a CI service container, otherwise a Docker container on a
// free port), runs every check, then stops only the processes it started.
// Remote mode (SMOKE_URL + SMOKE_API_KEY): read-only checks against an already deployed gateway.
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';

const REMOTE_URL = process.env.SMOKE_URL;
const REMOTE_KEY = process.env.SMOKE_API_KEY;
const isRemote = REMOTE_URL !== undefined && REMOTE_KEY !== undefined;
if ((REMOTE_URL === undefined) !== (REMOTE_KEY === undefined)) {
  console.error('Remote mode needs both SMOKE_URL and SMOKE_API_KEY.');
  process.exit(1);
}

const secret = () => randomBytes(32).toString('base64');
const freePort = () =>
  new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });

const cleanups = [];
let childOutput = '';

async function startDatabase() {
  if (process.env.SMOKE_DATABASE_URL) return process.env.SMOKE_DATABASE_URL;
  const port = await freePort();
  const password = randomBytes(12).toString('hex');
  const name = `ebay-core-smoke-${process.pid}`;
  const run = spawnSync(
    'docker',
    ['run', '-d', '--rm', '--name', name, '-p', `127.0.0.1:${port}:5432`]
      .concat(['-e', 'POSTGRES_USER=smoke', '-e', `POSTGRES_PASSWORD=${password}`])
      .concat(['-e', 'POSTGRES_DB=smoke', 'postgres:17-alpine']),
    { encoding: 'utf8' },
  );
  if (run.status !== 0)
    throw new Error('Could not start the throwaway Postgres (is Docker running?)');
  cleanups.push(() => spawnSync('docker', ['stop', name], { stdio: 'ignore' }));
  for (let i = 0; i < 60; i += 1) {
    const ready = spawnSync('docker', ['exec', name, 'pg_isready', '-U', 'smoke', '-d', 'smoke']);
    if (ready.status === 0) return `postgresql://smoke:${password}@127.0.0.1:${port}/smoke`;
    await sleep(1000);
  }
  throw new Error('The throwaway Postgres did not become ready');
}

async function startGateway(databaseUrl) {
  const port = await freePort();
  const apiKey = secret();
  const child = spawn('npm', ['run', 'start:prod'], {
    // Own process group: killing it stops npm, prisma and node, and nothing else.
    detached: true,
    env: {
      ...process.env,
      PORT: String(port),
      DATABASE_URL: databaseUrl,
      GATEWAY_API_KEY: apiKey,
      TOKEN_ENCRYPTION_KEY: secret(),
      OAUTH_STATE_SECRET: secret(),
      EBAY_SANDBOX: 'true',
      EBAY_APP_ID: 'smoke-app',
      EBAY_CERT_ID: 'smoke-cert',
      EBAY_DEV_ID: 'smoke-dev',
      EBAY_RUNAME: 'smoke-runame',
      DEBUG: '',
    },
  });
  child.stdout.on('data', (chunk) => {
    childOutput += chunk;
  });
  child.stderr.on('data', (chunk) => {
    childOutput += chunk;
  });
  let exited = false;
  child.on('exit', () => {
    exited = true;
  });
  cleanups.push(() => {
    if (!exited) process.kill(-child.pid, 'SIGTERM');
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 90; i += 1) {
    if (exited) throw new Error('The gateway exited before answering');
    try {
      if ((await fetch(`${baseUrl}/health`)).status === 200) return { baseUrl, apiKey };
    } catch {
      // not listening yet
    }
    await sleep(1000);
  }
  throw new Error('The gateway did not answer /health in time');
}

let failures = 0;
const check = async (name, run) => {
  try {
    await run();
    console.log(`ok   ${name}`);
  } catch (error) {
    failures += 1;
    console.log(`FAIL ${name}: ${error.message}`);
  }
};
const expectStatus = (response, expected) => {
  if (response.status !== expected) throw new Error(`expected ${expected}, got ${response.status}`);
};

async function runChecks({ baseUrl, apiKey }, { write }) {
  const auth = { Authorization: `Bearer ${apiKey}` };
  await check('GET /health -> 200', async () =>
    expectStatus(await fetch(`${baseUrl}/health`), 200),
  );
  await check('HEAD /health -> 200', async () =>
    expectStatus(await fetch(`${baseUrl}/health`, { method: 'HEAD' }), 200),
  );
  await check('GET /accounts without key -> 401', async () =>
    expectStatus(await fetch(`${baseUrl}/accounts`), 401),
  );
  await check('GET /accounts with key -> 200', async () =>
    expectStatus(await fetch(`${baseUrl}/accounts`, { headers: auth }), 200),
  );
  if (!write) return;

  let accountId;
  await check('POST /accounts -> PENDING account and eBay authUrl', async () => {
    const response = await fetch(`${baseUrl}/accounts`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: 'smoke' }),
    });
    expectStatus(response, 200);
    const body = await response.json();
    if (body.account?.status !== 'PENDING') throw new Error('account is not PENDING');
    if (!/^https:\/\/.*ebay\./.test(body.authUrl ?? ''))
      throw new Error('authUrl is not an eBay URL');
    accountId = body.account.id;
  });
  await check('DELETE /accounts/:id -> account deleted', async () => {
    if (accountId === undefined) throw new Error('no account was created');
    const url = `${baseUrl}/accounts/${accountId}`;
    const deleted = await fetch(url, { method: 'DELETE', headers: auth });
    if (deleted.status >= 300) throw new Error(`delete answered ${deleted.status}`);
    expectStatus(await fetch(url, { headers: auth }), 404);
  });
}

async function main() {
  if (isRemote) {
    await runChecks(
      { baseUrl: REMOTE_URL.replace(/\/+$/, ''), apiKey: REMOTE_KEY },
      { write: false },
    );
    return;
  }
  const databaseUrl = await startDatabase();
  await runChecks(await startGateway(databaseUrl), { write: true });
}

try {
  await main();
} catch (error) {
  failures += 1;
  console.log(`FAIL ${error.message}`);
  if (childOutput !== '') console.log(`--- gateway output ---\n${childOutput}`);
} finally {
  for (const cleanup of cleanups.reverse()) cleanup();
}
console.log(failures === 0 ? 'Smoke test passed' : `Smoke test failed (${failures})`);
process.exit(failures === 0 ? 0 : 1);
