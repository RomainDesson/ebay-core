import 'dotenv/config';
import { defineConfig } from 'prisma/config';

// Only used by the Prisma CLI (generate, migrate, studio). The app reads DATABASE_URL
// through src/config/env. `generate` does not need a database, hence the fallback.
export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations' },
  datasource: { url: process.env.DATABASE_URL ?? '' },
});
