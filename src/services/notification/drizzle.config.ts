import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'postgresql',
  schema: './src/services/notification/schema.ts',
  out: './src/services/notification/migrations',
  schemaFilter: ['notification'],
});
