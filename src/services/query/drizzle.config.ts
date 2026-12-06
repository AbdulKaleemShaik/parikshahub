import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'postgresql',
  schema: './src/services/query/schema.ts',
  out: './src/services/query/migrations',
  schemaFilter: ['query'],
});
