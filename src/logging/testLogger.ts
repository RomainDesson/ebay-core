import { Writable } from 'node:stream';
import { createLogger } from '.';

/** Real logger writing to memory: tests read exactly what would reach stdout. */
export const makeTestLogger = (level = 'info') => {
  let output = '';
  const destination = new Writable({
    write(chunk, _encoding, callback) {
      output += chunk.toString();
      callback();
    },
  });
  const logger = createLogger({ level }, destination);
  return {
    logger,
    text: () => output,
    lines: (): Record<string, unknown>[] =>
      output
        .split('\n')
        .filter((line) => line !== '')
        .map((line) => JSON.parse(line) as Record<string, unknown>),
  };
};
