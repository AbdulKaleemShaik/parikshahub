import { randomUUID } from 'node:crypto';
import path from 'node:path';
import bcrypt from 'bcryptjs';
import express from 'express';
import { eq, ilike, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { candidateId, requireRole, signToken, type AuthUser, type Role } from '../../common/auth';
import { clock } from '../../common/clock';
import { config } from '../../common/config';
import { createDb } from '../../common/db';
import { badRequest, conflict, forbidden, notFound, unauthorized } from '../../common/errors';
import type { ApplicantV1 } from '../../common/events';
import { logger } from '../../common/logger';
import { makeOutbox } from '../../common/outbox';
import { departmentRoster, HUBS } from '../../common/reference';
import { rng } from '../../common/rng';
import { getObject, putObject } from '../../common/s3';
import type { ServiceDefinition } from '../../common/service';
import * as schema from './schema';
import { applicants, inbox, outbox, regNoSeq, users } from './schema';

const { db } = createDb('applicant', schema);
const box = makeOutbox(outbox);

const WAIVER_CATEGORIES = ['none', 'sc_st', 'pwd', 'ex_serviceman', 'women_ews'] as const;

const applicationInput = z.object({
  name: z.string().trim().min(2).max(100),
  dob: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  phone: z.string().regex(/^[6-9]\d{9}$/, '10-digit mobile number'),
  email: z.string().email().optional(),
  password: z.string().min(8),
  districtPrefs: z
    .array(z.number().int().min(1).max(30))
    .length(3)
    .refine((p) => new Set(p).size === 3, 'Choose three different districts'),
  needsGroundFloor: z.boolean().default(false),
  needsScribe: z.boolean().default(false),
  waiverCategory: z.enum(WAIVER_CATEGORIES).default('none'),
});

type ApplicantRow = typeof applicants.$inferSelect;

function toEvent(a: ApplicantRow): ApplicantV1 {
  return {
    applicantId: a.id,
    regNo: a.regNo,
    name: a.name,
    dob: a.dob,
    phone: a.phone,
    districtPrefs: a.districtPrefs,
    // A candidate who needs a scribe is also seated on the ground floor.
    needsGroundFloor: a.needsGroundFloor || a.needsScribe,
    needsScribe: a.needsScribe,
    feeWaived: a.feeStatus === 'waived',
    submittedAt: a.submittedAt.toISOString(),
    photoKey: a.photoKey,
    photoVersion: a.photoVersion,
  };
}

// Events are written against the latest shape; buildEventData() turns them
// into whatever version this producer is pinned to.
function registeredEvent(a: ApplicantRow) {
  const v1 = toEvent(a);
  return {
    applicantId: v1.applicantId,
    regNo: v1.regNo,
    fullName: v1.name,
    dob: v1.dob,
    contact: { phone: v1.phone, email: a.email },
    districtPrefs: v1.districtPrefs,
    accessibility: { groundFloor: v1.needsGroundFloor, scribe: v1.needsScribe },
    feeWaived: v1.feeWaived,
    submittedAt: v1.submittedAt,
    photoKey: v1.photoKey,
    photoVersion: v1.photoVersion,
  };
}

async function nextRegNo(tx: typeof db) {
  const res = await tx.execute<{ n: string }>(sql`select nextval(${sql.raw(`'applicant.${regNoSeq.seqName}'`)}) as n`);
  return `SSRB26${String(res.rows[0].n).padStart(7, '0')}`;
}

// ---------------------------------------------------------------------------
// Demo staff accounts (one per role). Passwords are in the README; they are
// demo credentials, not secrets.
// ---------------------------------------------------------------------------
async function ensureDemoUsers() {
  const staff: { username: string; role: Role; name: string; departmentCode?: string; hubId?: string; pw: string }[] = [
    { username: 'admin', role: 'admin', name: 'Board IT Cell', pw: 'admin@123' },
    { username: 'controller', role: 'controller', name: 'Controller of Examinations', pw: 'controller@123' },
    { username: 'finance', role: 'finance', name: 'Finance Officer', pw: 'finance@123' },
    { username: 'expert', role: 'expert', name: 'Subject Expert Panel', pw: 'expert@123' },
    { username: 'reviewer', role: 'reviewer', name: 'Sheet Reviewer', pw: 'reviewer@123' },
    { username: 'helpdesk', role: 'helpdesk', name: 'Candidate Helpdesk', pw: 'helpdesk@123' },
    ...HUBS.map((h) => ({ username: h.id.toLowerCase(), role: 'hub' as Role, name: `Scanning ${h.id}`, hubId: h.id, pw: 'hub@123' })),
    ...departmentRoster().map((d) => ({
      username: d.code.toLowerCase(),
      role: 'department' as Role,
      name: `${d.name} Department`,
      departmentCode: d.code,
      pw: 'dept@123',
    })),
  ];
  const hashes = new Map<string, string>();
  for (const s of staff) {
    if (!hashes.has(s.pw)) hashes.set(s.pw, await bcrypt.hash(s.pw, 10));
  }
  await db
    .insert(users)
    .values(
      staff.map((s) => ({
        id: randomUUID(),
        username: s.username,
        passwordHash: hashes.get(s.pw)!,
        role: s.role,
        displayName: s.name,
        departmentCode: s.departmentCode ?? null,
        hubId: s.hubId ?? null,
      })),
    )
    .onConflictDoNothing();
}

const definition: ServiceDefinition = {
  name: 'applicant',
  db,
  migrationsFolder: path.join(import.meta.dirname, 'migrations'),
  outbox,
  inbox,
  queues: [],

  handlers: {
    'payment.fee_paid': {
      version: 1,
      // Idempotent: setting "paid" twice is the same as once. A fee_paid
      // that arrives before... cannot happen: the applicant row is created
      // before the candidate can start a payment.
      handle: async (tx, data: { applicantId: string }) => {
        await tx.update(applicants).set({ feeStatus: 'paid' }).where(eq(applicants.id, data.applicantId));
      },
    },
  },

  background: () => {
    ensureDemoUsers().catch((err) => logger.error({ err }, 'could not create demo users'));
  },

  onReset: async () => {
    await db.execute(sql.raw(`alter sequence applicant.${regNoSeq.seqName} restart with 1`));
    await ensureDemoUsers();
  },

  routes: (r) => {
    r.post('/auth/login', async (req, res) => {
      const { username, password } = z.object({ username: z.string(), password: z.string() }).parse(req.body);
      const [u] = await db.select().from(users).where(eq(users.username, username.toLowerCase().trim()));
      // Candidates log in with their registration number, which is upper case.
      const user = u ?? (await db.select().from(users).where(eq(users.username, username.trim().toUpperCase())))[0];
      if (!user || !(await bcrypt.compare(password, user.passwordHash))) throw unauthorized('Wrong username or password');
      const claims: AuthUser = {
        sub: user.id,
        name: user.displayName,
        role: user.role as Role,
        applicantId: user.applicantId ?? undefined,
        departmentCode: user.departmentCode ?? undefined,
        hubId: user.hubId ?? undefined,
      };
      res.json({ token: signToken(claims), user: claims });
    });

    // Public: submit an application. Creates the candidate's login too.
    r.post('/applications', async (req, res) => {
      const input = applicationInput.parse(req.body);
      const id = randomUUID();
      const passwordHash = await bcrypt.hash(input.password, 10);
      const created = await db.transaction(async (tx) => {
        const dupe = await tx.select({ id: applicants.id }).from(applicants).where(eq(applicants.phone, input.phone));
        if (dupe.length) throw conflict('An application already exists for this mobile number');
        const regNo = await nextRegNo(tx as unknown as typeof db);
        const [row] = await tx
          .insert(applicants)
          .values({
            id,
            regNo,
            name: input.name,
            dob: input.dob,
            phone: input.phone,
            email: input.email ?? null,
            districtPrefs: input.districtPrefs,
            needsGroundFloor: input.needsGroundFloor,
            needsScribe: input.needsScribe,
            waiverCategory: input.waiverCategory,
            feeStatus: input.waiverCategory === 'none' ? 'pending' : 'waived',
            submittedAt: clock.now(),
          })
          .returning();
        await tx.insert(users).values({
          id: randomUUID(),
          username: regNo,
          passwordHash,
          role: 'candidate',
          displayName: input.name,
          applicantId: id,
        });
        await box.event(tx, 'applicant.registered', registeredEvent(row));
        return row;
      });
      const claims: AuthUser = { sub: id, name: created.name, role: 'candidate', applicantId: id };
      res.status(201).json({ regNo: created.regNo, applicantId: id, feeStatus: created.feeStatus, token: signToken(claims) });
    });

    r.get('/me', requireRole('candidate'), async (req, res) => {
      const [a] = await db.select().from(applicants).where(eq(applicants.id, candidateId(req)));
      if (!a) throw notFound();
      res.json({
        applicantId: a.id,
        regNo: a.regNo,
        name: a.name,
        dob: a.dob,
        phone: a.phone,
        email: a.email,
        districtPrefs: a.districtPrefs,
        needsGroundFloor: a.needsGroundFloor,
        needsScribe: a.needsScribe,
        waiverCategory: a.waiverCategory,
        feeStatus: a.feeStatus,
        photoVersion: a.photoVersion,
        submittedAt: a.submittedAt,
      });
    });

    // Upload or replace the photo. The body is the raw image.
    r.put(
      '/me/photo',
      requireRole('candidate'),
      express.raw({ type: ['image/jpeg', 'image/png'], limit: '2mb' }),
      async (req, res) => {
        const id = candidateId(req);
        const body = req.body as Buffer;
        if (!Buffer.isBuffer(body) || body.length < 100) throw badRequest('Send a JPEG or PNG image as the request body');
        const ext = req.header('content-type') === 'image/png' ? 'png' : 'jpg';
        const updated = await db.transaction(async (tx) => {
          // Row lock serialises two uploads from the same candidate.
          const [a] = await tx.select().from(applicants).where(eq(applicants.id, id)).for('update');
          if (!a) throw notFound();
          const version = a.photoVersion + 1;
          const key = `photos/${id}/v${version}.${ext}`;
          await putObject(key, body, req.header('content-type')!);
          await tx.update(applicants).set({ photoKey: key, photoVersion: version }).where(eq(applicants.id, id));
          await box.event(tx, 'applicant.photo_updated', { applicantId: id, photoKey: key, photoVersion: version });
          return { photoVersion: version };
        });
        res.json(updated);
      },
    );

    r.get('/me/photo', requireRole('candidate'), async (req, res) => {
      const [a] = await db.select().from(applicants).where(eq(applicants.id, candidateId(req)));
      if (!a?.photoKey) throw notFound('No photo uploaded yet');
      res.type(a.photoKey.endsWith('.png') ? 'png' : 'jpeg').send(await getObject(a.photoKey));
    });

    // Helpdesk / admin search. Returns no photo and no contact details.
    r.get('/admin/applicants', requireRole('helpdesk', 'admin', 'controller', 'finance'), async (req, res) => {
      const q = String(req.query.q ?? '').trim();
      if (q.length < 4) throw badRequest('Search needs at least 4 characters');
      const rows = await db
        .select({
          applicantId: applicants.id,
          regNo: applicants.regNo,
          name: applicants.name,
          feeStatus: applicants.feeStatus,
          photoVersion: applicants.photoVersion,
          submittedAt: applicants.submittedAt,
        })
        .from(applicants)
        .where(or(eq(applicants.regNo, q.toUpperCase()), ilike(applicants.name, `%${q}%`)))
        .limit(20);
      res.json(rows);
    });

    // Test hook (scenario 17): re-announce a registration in an older event
    // shape, exactly as a not-yet-upgraded instance of this service would.
    r.post('/admin/replay-registered/:regNo', requireRole('admin'), async (req, res) => {
      if (!config.allowTestEndpoints) throw forbidden('Test endpoints are disabled');
      const { version } = z.object({ version: z.number().int().min(1) }).parse(req.body);
      const [row] = await db.select().from(applicants).where(eq(applicants.regNo, String(req.params.regNo)));
      if (!row) throw notFound();
      const eventId = await db.transaction((tx) => box.event(tx, 'applicant.registered', registeredEvent(row), version));
      res.json({ eventId, version });
    });

    r.get('/admin/stats', requireRole('admin', 'controller', 'finance', 'helpdesk'), async (_req, res) => {
      const rows = await db.execute<{ fee_status: string; n: number }>(
        sql`select fee_status, count(*)::int as n from applicant.applicants group by fee_status`,
      );
      res.json(Object.fromEntries(rows.rows.map((r) => [r.fee_status, r.n])));
    });

    // Test fixture: many synthetic applicants quickly, announced in batches.
    // They are fee-waived so they are eligible without going through the
    // payment simulator; payment flows are tested separately.
    r.post('/admin/bulk', requireRole('admin'), async (req, res) => {
      if (!config.allowFixtures) throw forbidden('Fixtures are disabled');
      const { count, seed, groundFloorRatio, scribeRatio } = z
        .object({
          count: z.number().int().min(1).max(1_000_000),
          seed: z.number().int().default(1),
          groundFloorRatio: z.number().min(0).max(1).default(0.02),
          scribeRatio: z.number().min(0).max(1).default(0.005),
        })
        .parse(req.body);
      const r0 = rng(seed);
      const base = clock.nowMs() - count * 1000;
      let made = 0;
      for (let start = 0; start < count; start += 1000) {
        const size = Math.min(1000, count - start);
        await db.transaction(async (tx) => {
          const seqRes = await tx.execute<{ n: string }>(
            sql`select nextval(${sql.raw(`'applicant.${regNoSeq.seqName}'`)}) as n from generate_series(1, ${size})`,
          );
          const rows = seqRes.rows.map((s, i) => {
            const prefs = new Set<number>();
            while (prefs.size < 3) prefs.add(r0.int(1, 30));
            const scribe = r0.chance(scribeRatio);
            return {
              id: randomUUID(),
              regNo: `SSRB26${String(s.n).padStart(7, '0')}`,
              name: `Candidate ${s.n}`,
              dob: `${r0.int(1990, 2004)}-${String(r0.int(1, 12)).padStart(2, '0')}-${String(r0.int(1, 28)).padStart(2, '0')}`,
              phone: `9${String(Number(s.n)).padStart(9, '0')}`,
              email: null,
              districtPrefs: [...prefs],
              needsGroundFloor: scribe || r0.chance(groundFloorRatio),
              needsScribe: scribe,
              waiverCategory: 'pwd',
              feeStatus: 'waived',
              // Spread application times; one second apart, in order.
              submittedAt: new Date(base + (start + i) * 1000),
            };
          });
          const inserted = await tx.insert(applicants).values(rows).onConflictDoNothing().returning();
          await box.event(tx, 'applicant.registered_batch', { applicants: inserted.map(toEvent) });
          made += inserted.length;
        });
      }
      res.json({ created: made });
    });
  },
};

export default definition;
