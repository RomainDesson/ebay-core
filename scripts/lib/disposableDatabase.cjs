// Refuses to run destructive scripts and tests on anything but a disposable database.
// CommonJS so that both scripts/*.mjs and the Jest integration tests can load it.

const SUFFIXES = ['_test', '_ci'];

/**
 * Throws unless the database name ends with `_test` or `_ci` AND `allowWipe` is exactly '1'.
 * The message never contains the URL (password, host, database name).
 */
function assertDisposableDatabase(databaseUrl, allowWipe) {
  const refuse = (reason) => {
    throw new Error(
      `Refusing to use this database: ${reason}. It must be a disposable database whose name ends with ${SUFFIXES.join(' or ')}, and ALLOW_DISPOSABLE_DB_WIPE=1 must be set explicitly (the tests delete every account).`,
    );
  };

  let name;
  try {
    name = decodeURIComponent(new URL(databaseUrl ?? '').pathname.replace(/^\//, ''));
  } catch {
    return refuse('the database URL is missing or invalid');
  }
  if (!SUFFIXES.some((suffix) => name.endsWith(suffix))) {
    return refuse('its name does not end with a disposable suffix');
  }
  if (allowWipe !== '1') return refuse('ALLOW_DISPOSABLE_DB_WIPE=1 is not set');
}

module.exports = { assertDisposableDatabase };
