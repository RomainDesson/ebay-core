// Runs the integration tests (*.integration.test.ts) against a throwaway Postgres: Docker on a
// free port, or INTEGRATION_DATABASE_URL (e.g. a CI service container; it must be disposable).
// The tests receive the URL as INTEGRATION_DATABASE_URL. Never prints the URL.
import { spawn, spawnSync } from 'node:child_process';
import { cleanupOnSignals, runCleanups, startDatabase } from './lib/throwaway.mjs';

cleanupOnSignals();
let code = 1;
try {
  const databaseUrl = await startDatabase('integration', process.env.INTEGRATION_DATABASE_URL);
  // Our own container is disposable by construction; an external database must opt in itself.
  const allowWipe = process.env.INTEGRATION_DATABASE_URL
    ? process.env.ALLOW_DISPOSABLE_DB_WIPE
    : '1';
  const env = {
    ...process.env,
    DATABASE_URL: databaseUrl,
    INTEGRATION_DATABASE_URL: databaseUrl,
    ALLOW_DISPOSABLE_DB_WIPE: allowWipe,
  };

  const migrate = spawnSync('npx', ['prisma', 'migrate', 'deploy'], { env, encoding: 'utf8' });
  if (migrate.status !== 0) {
    console.error('prisma migrate deploy failed');
    console.error(migrate.stderr.replace(databaseUrl, '<database url>'));
  } else {
    const jest = spawn(
      'npx',
      ['jest', '-c', 'jest.integration.config.js', ...process.argv.slice(2)],
      {
        env,
        stdio: 'inherit',
      },
    );
    code = await new Promise((resolve) => jest.on('exit', (status) => resolve(status ?? 1)));
  }
} catch (error) {
  console.error(error.message);
} finally {
  await runCleanups();
}
process.exit(code);
