import { z } from 'zod';

const DEFAULT_PAGE_SIZE = 25;
const MAX_PAGE_SIZE = 100;

/** One page of a list, shared by every paginated use case (listings, orders). */
export type Page<T> = { items: T[]; page: number; pageSize: number; total: number };

// Numeric strings (query string) or numbers (MCP); '' is rejected, not read as 0.
const integer = z.union([z.number(), z.string().regex(/^\d+$/).transform(Number)]);

/** `page` from 1, `pageSize` from 1 to 100. */
export const paginationSchema = z.object({
  page: integer.pipe(z.int().min(1)).default(1),
  pageSize: integer.pipe(z.int().min(1).max(MAX_PAGE_SIZE)).default(DEFAULT_PAGE_SIZE),
});

export type Pagination = z.infer<typeof paginationSchema>;
