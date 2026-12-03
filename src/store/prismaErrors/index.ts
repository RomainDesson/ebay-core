import type { LogRedactor } from '../../errors';

/** What survives of a Prisma error once redacted: never its message (it echoes the query arguments). */
export interface RedactedPrismaError {
  name: string;
  /** Prisma error code (e.g. P2002), when there is one. */
  code?: string;
}

const PRISMA_CODE = /^P\d{4}$/;

/** True for errors thrown by the Prisma client (PrismaClientKnownRequestError, ...ValidationError, ...). */
export function isPrismaError(error: unknown): boolean {
  return error instanceof Error && error.name.startsWith('PrismaClient');
}

/** Keeps only the name and the Prisma code of an error; drops message, stack, meta and cause. */
export function redactPrismaError(error: unknown): RedactedPrismaError {
  if (!(error instanceof Error)) return { name: 'UnknownError' };
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' && PRISMA_CODE.test(code)
    ? { name: error.name, code }
    : { name: error.name };
}

/** Error raised by the store layer instead of a raw database error; carries no query data. */
export class StoreError extends Error {
  readonly operation: string;
  readonly prisma: RedactedPrismaError;

  constructor(operation: string, prisma: RedactedPrismaError) {
    const detail = prisma.code ? `${prisma.name} ${prisma.code}` : prisma.name;
    super(`Database operation failed: ${operation} (${detail})`);
    this.name = 'StoreError';
    this.operation = operation;
    this.prisma = prisma;
  }
}

/** Wraps any error from a database call into a StoreError (redacted). */
export function toStoreError(operation: string, error: unknown): StoreError {
  return new StoreError(operation, redactPrismaError(error));
}

/** Log redactor for the serializer built in index.ts: a Prisma error is reduced to name + code. */
export const redactPrismaLog: LogRedactor = (error) =>
  isPrismaError(error) ? { ...redactPrismaError(error) } : undefined;
