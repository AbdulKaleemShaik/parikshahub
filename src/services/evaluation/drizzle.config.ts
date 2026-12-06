import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'postgresql',
  schema: './src/services/evaluation/schema.ts',
  out: './src/services/evaluation/migrations',
  schemaFilter: ['evaluation'],
});
