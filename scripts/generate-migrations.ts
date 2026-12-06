// Generate SQL migrations for every service from its Drizzle schema.
//   npm run db:generate            all services
//   npm run db:generate -- exam    one service
import { execSync } from 'node:child_process';
import { existsSync } from 'node:fs';

const all = ['applicant', 'payment', 'exam', 'evaluation', 'query', 'notification'];
const wanted = process.argv.slice(2).length ? process.argv.slice(2) : all;

for (const svc of wanted) {
  const cfg = `src/services/${svc}/drizzle.config.ts`;
  if (!existsSync(cfg)) {
    console.log(`skip ${svc} (no drizzle config yet)`);
    continue;
  }
  console.log(`\n== ${svc}`);
  execSync(`npx drizzle-kit generate --config ${cfg}`, { stdio: 'inherit' });
}
