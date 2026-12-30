import { z } from 'zod';

const DEFAULT_PAGE_SIZE = 25;
const MAX_PAGE_SIZE = 100;

export type { Page } from '../../contract';

// Numeric strings (query string) or numbers (MCP); '' is rejected, not read as 0.
const integer = z.union([z.number(), z.string().regex(/^\d+$/).transform(Number)]);

/** `pageSize` from 1 to `max` (a list whose eBay page is smaller than the common maximum). */
export const pageSizeSchema = (max: number) =>
  integer.pipe(z.int().min(1).max(max)).default(DEFAULT_PAGE_SIZE).describe('Items per page');

/** `page` from 1, `pageSize` from 1 to 100. */
export const paginationSchema = z.object({
  page: integer.pipe(z.int().min(1)).default(1).describe('Page number, from 1'),
  pageSize: pageSizeSchema(MAX_PAGE_SIZE),
});

export type Pagination = z.infer<typeof paginationSchema>;
