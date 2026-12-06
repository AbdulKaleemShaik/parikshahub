import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'postgresql',
  schema: './src/services/applicant/schema.ts',
  out: './src/services/applicant/migrations',
  schemaFilter: ['applicant'],
});
