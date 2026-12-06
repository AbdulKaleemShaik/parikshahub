import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'postgresql',
  schema: './src/services/payment/schema.ts',
  out: './src/services/payment/migrations',
  schemaFilter: ['payment'],
});
