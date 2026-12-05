import pino from 'pino';

/** JSON logger on stdout (or `destination`, for tests). Callers log only serialized data, never raw errors. */
export function createLogger({ level }: { level: string }, destination?: pino.DestinationStream) {
  return pino({ level }, destination);
}
