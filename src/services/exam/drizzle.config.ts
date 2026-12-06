import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'postgresql',
  schema: './src/services/exam/schema.ts',
  out: './src/services/exam/migrations',
  schemaFilter: ['exam'],
});
