// Smoke test of the built gateway (`npm run build` first). Never prints the API key nor URLs.
//
// Local mode (default): starts `npm run start:prod` (or the Docker image SMOKE_IMAGE) on a free port against a throwaway Postgres
// (SMOKE_DATABASE_URL if given, e.g. a CI service container, otherwise a Docker container on a
// free port), runs every check, then stops only the processes it started.
// Remote mode (SMOKE_URL + SMOKE_API_KEY): read-only checks against an already deployed gateway.
import { spawn, spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  cleanupOnSignals,
  freePort,
  killGroup,
  onCleanup,
  runCleanups,
  secret,
  startDatabase,
} from './lib/throwaway.mjs';

const REMOTE_URL = process.env.SMOKE_URL;
const REMOTE_KEY = process.env.SMOKE_API_KEY;
const isRemote = REMOTE_URL !== undefined && REMOTE_KEY !== undefined;
if ((REMOTE_URL === undefined) !== (REMOTE_KEY === undefined)) {
  console.error('Remote mode needs both SMOKE_URL and SMOKE_API_KEY.');
  process.exit(1);
}

let childOutput = '';
let gatewayChild;
let gatewayExitCode;

const IMAGE = process.env.SMOKE_IMAGE;
const CONTAINER = `ebay-core-smoke-image-${process.pid}`;

/** Starts `npm run start:prod`, or the Docker image `SMOKE_IMAGE` (published on a free port). */
function spawnGateway(port, gatewayEnv, databaseUrl) {
  if (IMAGE === undefined) {
    // Own process group: killing it stops npm, prisma and node, and nothing else.
    return spawn('npm', ['run', 'start:prod'], {
      detached: true,
      env: { ...process.env, ...gatewayEnv, PORT: String(port), DATABASE_URL: databaseUrl },
    });
  }
  const name = CONTAINER;
  onCleanup(() => spawnSync('docker', ['stop', name], { stdio: 'ignore' }));
  // `-e NAME` without a value takes it from our environment: no secret in the process list.
  const env = {
    ...process.env,
    ...gatewayEnv,
    PORT: '3000',
    // The database listens on the host; the container reaches it through host.docker.internal.
    DATABASE_URL: databaseUrl.replace('127.0.0.1', 'host.docker.internal'),
  };
  const passed = [...Object.keys(gatewayEnv), 'PORT', 'DATABASE_URL'].flatMap((key) => ['-e', key]);
  return spawn(
    'docker',
    ['run', '--rm', '--name', name, '--add-host', 'host.docker.internal:host-gateway'].concat(
      ['-p', `127.0.0.1:${port}:3000`],
      passed,
      [IMAGE],
    ),
    { detached: true, env },
  );
}

async function startGateway(databaseUrl) {
  const port = await freePort();
  const apiKey = secret();
  const gatewayEnv = {
    GATEWAY_API_KEY: apiKey,
    TOKEN_ENCRYPTION_KEY: secret(),
    OAUTH_STATE_SECRET: secret(),
    EBAY_SANDBOX: 'true',
    EBAY_APP_ID: 'smoke-app',
    EBAY_CERT_ID: 'smoke-cert',
    EBAY_DEV_ID: 'smoke-dev',
    EBAY_RUNAME: 'smoke-runame',
    DEBUG: '',
  };
  const child = spawnGateway(port, gatewayEnv, databaseUrl);
  gatewayChild = child;
  child.stdout.on('data', (chunk) => {
    childOutput += chunk;
  });
  child.stderr.on('data', (chunk) => {
    childOutput += chunk;
  });
  let exited = false;
  child.on('exit', (code) => {
    exited = true;
    gatewayExitCode = code;
  });
  onCleanup(() => killGroup(child, () => exited));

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
  cleanupOnSignals();
  const databaseUrl = await startDatabase('smoke', process.env.SMOKE_DATABASE_URL);
  await runChecks(await startGateway(databaseUrl), { write: true });
  if (IMAGE !== undefined) await checkGracefulStop();
}

// docker stop sends SIGTERM, then SIGKILL after the grace period: a prompt stop with exit code 143
// (128 + SIGTERM) means the signal reached the server through tini.
async function checkGracefulStop() {
  await check('docker stop -> server ends on SIGTERM, not SIGKILL', async () => {
    const start = Date.now();
    const stop = spawnSync('docker', ['stop', '--time', '20', CONTAINER], { encoding: 'utf8' });
    if (stop.status !== 0) throw new Error('docker stop failed');
    const elapsed = Date.now() - start;
    await sleep(500);
    // `docker run` exits with the container's code: 143 = SIGTERM (128 + 15), 0 = clean exit.
    if (gatewayExitCode !== 0 && gatewayExitCode !== 143)
      throw new Error(`exit code ${gatewayExitCode} (137 would mean SIGKILL)`);
    if (elapsed > 10000)
      throw new Error(`stop took ${elapsed} ms (SIGKILL after the grace period?)`);
  });
}

try {
  await main();
} catch (error) {
  failures += 1;
  console.log(`FAIL ${error.message}`);
  if (childOutput !== '') console.log(`--- gateway output ---\n${childOutput}`);
} finally {
  await runCleanups();
}
console.log(failures === 0 ? 'Smoke test passed' : `Smoke test failed (${failures})`);
process.exit(failures === 0 ? 0 : 1);
