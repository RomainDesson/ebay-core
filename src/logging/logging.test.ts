import { makeTestLogger } from './testLogger';

describe('createLogger', () => {
  it('should write one JSON object per line', () => {
    // Given
    const { logger, lines, text } = makeTestLogger();

    // When
    logger.info({ port: 3000 }, 'server listening');

    // Then
    expect(text().endsWith('\n')).toBe(true);
    expect(lines()).toEqual([expect.objectContaining({ port: 3000, msg: 'server listening' })]);
  });

  it('should respect the configured level', () => {
    // Given
    const { logger, lines } = makeTestLogger('warn');

    // When
    logger.info('hidden');
    logger.warn('shown');

    // Then
    expect(lines().map((line) => line.msg)).toEqual(['shown']);
  });

  it('should write nothing at the silent level', () => {
    // Given
    const { logger, text } = makeTestLogger('silent');

    // When
    logger.fatal('hidden');
    logger.error('hidden');

    // Then
    expect(text()).toBe('');
  });
});
