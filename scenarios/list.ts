import { api, ApiError, as, login, sim, sleep, waitFor } from './client';
import {
  advanceClock,
  allocations,
  clearReviewQueue,
  cycleToExamTaken,
  finalKeysAndPublish,
  keyItems,
  makeTruth,
  nextPublishMinute,
  now,
  planSheets,
  prepareResults,
  publishKey,
  recordAttendance,
  registerCandidate,
  releaseCards,
  resetAll,
  runAllocation,
  seedApplicants,
  seedCentres,
  setClock,
  sheetStats,
  uploadSheets,
  waitForCards,
  waitForRevisionStaged,
  waitForScoringIdle,
  waitForSeatsEverywhere,
  waitForSheetsRead,
  type Ctx,
} from './fixtures';

export interface Scenario {
  id: number;
  title: string;
  // Needs workers in separate processes (it kills one).
  killsWorkers?: boolean;
  run: (ctx: Ctx) => Promise<Record<string, unknown>>;
}

function expect(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`Expectation failed: ${msg}`);
}

const NO_CHAOS = process.env.NO_CHAOS === '1';

async function chaos(queue: string, crashes: number, afterMs: number) {
  if (NO_CHAOS) return;
  await api.post('/api/query/admin/chaos', { queue, crashes, afterMs }, await as('admin'));
}

async function myPayments(token: string) {
  return api.get('/api/payment/me', token);
}

async function openFeeOrder(token: string) {
  return waitFor('payment service to know the applicant', async () => {
    try {
      return await api.post('/api/payment/fee/order', {}, token);
    } catch (err) {
      if (err instanceof ApiError && err.body?.error === 'not_ready') return null;
      throw err;
    }
  }, 60_000);
}

// Seats + released and generated admit cards, with some real candidates.
async function cycleToCards(ctx: Ctx, realCandidates = 3) {
  await seedCentres(ctx);
  const real = [];
  for (let i = 0; i < realCandidates; i++) real.push(await registerCandidate(ctx, { waiverCategory: 'pwd' }));
  await seedApplicants(ctx);
  const run = await runAllocation(ctx);
  await waitForSeatsEverywhere(run.allocated);
  return { real, run };
}

async function publishAndGoLive(ctx: Ctx, keys: ReturnType<typeof makeTruth>) {
  const { rev, publishAt } = await finalKeysAndPublish(ctx, keys);
  await setClock(publishAt);
  await sleep(700);
  return { rev, publishAt };
}

export const scenarios: Scenario[] = [
  {
    id: 1,
    title: 'Payment: gateway times out, then the success callback arrives twice, once an hour late',
    run: async (ctx) => {
      await resetAll();
      const cand = await registerCandidate(ctx);
      await sim.post('/sim/config', { gateway: { createDelayMs: 7000, callbackMode: 'duplicate_one_late' } });

      const first = await openFeeOrder(cand.token);
      expect(first.status === 'created', 'first order attempt should report the gateway timeout');
      ctx.log('gateway timed out on create; platform kept the order open', first);
      // The candidate retries straight away (still slow): same payment, not a new one.
      const retry = await api.post('/api/payment/fee/order', {}, cand.token);
      expect(retry.paymentId === first.paymentId, 'a retry must reuse the open payment');

      // The order did get created at the gateway; the candidate pays it.
      await sim.post('/sim/config', { gateway: { createDelayMs: 0 } });
      const order = await sim.get(`/gateway/orders?merchantRef=${first.paymentId}`);
      expect(order, 'gateway should have the order');
      await sim.post(`/gateway/orders/${order.orderId}/pay`, { outcome: 'success' });
      await waitFor('payment captured', async () => (await myPayments(cand.token)).payments.some((p: any) => p.status === 'captured'));
      ctx.log('first callback applied: payment captured');

      // An hour later the second copy of the callback turns up.
      await advanceClock(3600_000);
      await sim.post(`/gateway/orders/${order.orderId}/release-held-callbacks`);
      await api.post('/api/payment/admin/reconcile', {}, await as('finance'));
      // And the candidate, confused, tries to pay again.
      const again = await api.post('/api/payment/fee/order', {}, cand.token).catch((e: ApiError) => e);
      expect(again instanceof ApiError && again.status === 409, 'paying again must be refused');

      const mine = await myPayments(cand.token);
      const captured = mine.payments.filter((p: any) => p.status === 'captured');
      expect(captured.length === 1, 'exactly one captured payment');
      expect(mine.refunds.length === 0, 'nothing to refund: only one charge happened');
      await waitFor('exam service sees the fee as paid', async () => (await api.get(`/api/exam/admin/candidates/${cand.regNo}`, await as('controller'))).eligible);
      const ledger = await sim.get('/gateway/ledger');
      return { payments: mine.payments.length, captured: captured.length, gatewayTotals: ledger.totals };
    },
  },
  {
    id: 2,
    title: 'Allocation: nobody overfilled, accessibility met, re-run identical',
    run: async (ctx) => {
      await resetAll();
      await seedCentres(ctx);
      await seedApplicants(ctx);
      const first = await runAllocation(ctx);
      expect(first.status === 'completed', 'first run should complete');
      const second = await runAllocation(ctx);
      expect(second.status === 'identical', `re-run on the same data should be identical, got ${second.status}`);
      expect(second.checksum === first.checksum, 'checksums must match');
      const seats = await allocations();
      const perCentreShift = new Map<string, number>();
      for (const s of seats) perCentreShift.set(`${s.centreCode}|${s.shift}`, (perCentreShift.get(`${s.centreCode}|${s.shift}`) ?? 0) + 1);
      return { allocated: first.allocated, unallocated: first.unallocated, checksum: first.checksum, rerun: second.status, centreShifts: perCentreShift.size };
    },
  },
  {
    id: 3,
    title: 'Centre cancelled three days before: candidates moved, cards reissued, old cards invalid, one SMS each',
    run: async (ctx) => {
      await resetAll();
      await cycleToCards(ctx, 0);
      await releaseCards(ctx);
      await waitForCards(ctx);
      const before = await allocations();
      const byCentre = new Map<string, number>();
      for (const s of before) byCentre.set(s.centreCode, (byCentre.get(s.centreCode) ?? 0) + 1);
      const [code, count] = [...byCentre.entries()].sort((a, b) => b[1] - a[1])[0];
      const controller = await as('controller');
      const oldCards = new Map<string, string>();
      for (const s of before.filter((x) => x.centreCode === code)) {
        const info = await api.get(`/api/exam/admin/candidates/${s.regNo}`, controller);
        oldCards.set(s.regNo, info.cards.find((c: any) => c.status === 'ready').id);
      }
      await setClock('2027-02-10T04:30:00.000Z'); // three days before the exam
      const res = await api.post(`/api/exam/admin/centres/${code}/cancel`, { reason: 'Building declared unsafe' }, controller);
      ctx.log(`cancelled ${code}`, res);
      expect(res.moved === count && res.unplaced === 0, 'everyone at the centre is moved');

      const after = await allocations();
      const beforeBy = new Map(before.map((s) => [s.regNo, s]));
      const disturbed = after.filter((s) => beforeBy.get(s.regNo)!.centreCode !== code && (beforeBy.get(s.regNo)!.centreCode !== s.centreCode || beforeBy.get(s.regNo)!.seatNo !== s.seatNo || beforeBy.get(s.regNo)!.shift !== s.shift));
      expect(disturbed.length === 0, `nobody else moved (${disturbed.length} did)`);
      await waitForCards(ctx);
      for (const [regNo, cardId] of [...oldCards.entries()].slice(0, 20)) {
        const v = await api.get(`/api/query/verify/${cardId}`);
        expect(!v.valid, `old card of ${regNo} must verify as INVALID`);
      }
      const admin = await as('admin');
      await waitFor('one reissue SMS per moved candidate', async () => {
        const sum = await api.get('/api/notification/admin/summary', admin);
        const n = sum.messages.filter((m: any) => m.kind === 'admit_card_reissued').reduce((a: number, m: any) => a + m.n, 0);
        return n === count ? n : null;
      });
      return { centre: code, moved: res.moved, cardsReissued: res.cardsReissued, othersDisturbed: disturbed.length };
    },
  },
  {
    id: 4,
    title: 'Admit cards in the background; a worker is killed halfway; no gaps, no duplicates',
    killsWorkers: true,
    run: async (ctx) => {
      await resetAll();
      const { run } = await cycleToCards(ctx, 0);
      await chaos('exam-admit-cards', 2, 1500);
      await releaseCards(ctx);
      const s = await waitForCards(ctx, 900_000);
      expect(s.cards_ready === run.allocated, `every seated candidate has a card (${s.cards_ready}/${run.allocated})`);
      expect(s.cards_revoked === 0, 'no duplicate or replaced cards');
      return { allocated: run.allocated, ready: s.cards_ready, chaos: !NO_CHAOS };
    },
  },
  {
    id: 5,
    title: 'Photo changed after card generation: only that card is redone, ahead of the bulk run',
    run: async (ctx) => {
      await resetAll();
      const { real } = await cycleToCards(ctx, 1);
      const cand = real[0];
      await releaseCards(ctx);
      // Bulk run in progress; the candidate uploads a new photo.
      const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(200, 1)]);
      await api.put('/api/applicant/me/photo', png, cand.token, { 'content-type': 'image/png' });
      const controller = await as('controller');
      const readyWhileBulkRunning = await waitFor('reissued card ready', async () => {
        const info = await api.get(`/api/exam/admin/candidates/${cand.regNo}`, controller);
        const live = info.cards.find((c: any) => c.status === 'ready' && c.photoVersion === 1);
        if (!live) return null;
        const sum = await api.get('/api/exam/admin/summary', controller);
        return { card: live, stillQueued: sum.cards_queued };
      }, 120_000, 200);
      ctx.log('reissued card ready', readyWhileBulkRunning);
      const s = await waitForCards(ctx);
      expect(s.cards_revoked === 1, `only one card replaced (got ${s.cards_revoked})`);
      return { stillQueuedWhenReady: readyWhileBulkRunning.stillQueued, revoked: s.cards_revoked, ready: s.cards_ready };
    },
  },
  {
    id: 6,
    title: 'Thousands check their admit card while generation runs: everyone sees where theirs is',
    run: async (ctx) => {
      await resetAll();
      const { real } = await cycleToCards(ctx, 20);
      await releaseCards(ctx);
      const statuses: Record<string, number> = {};
      let errors = 0;
      const started = Date.now();
      const total = 2000;
      let i = 0;
      await Promise.all(
        Array.from({ length: 50 }, async () => {
          while (i < total) {
            const t = real[i++ % real.length].token;
            try {
              const r = await api.get('/api/query/me/admit-card', t);
              statuses[r.status] = (statuses[r.status] ?? 0) + 1;
            } catch {
              errors++;
            }
          }
        }),
      );
      const ms = Date.now() - started;
      expect(errors === 0, `no failed lookups (${errors})`);
      await waitForCards(ctx);
      return { lookups: total, ms, perSecond: Math.round((total / ms) * 1000), statuses };
    },
  },
  {
    id: 7,
    title: 'Hub upload breaks halfway then resumes; the same batch is uploaded twice',
    run: async (ctx) => {
      await resetAll();
      await seedCentres(ctx);
      await seedApplicants(ctx);
      const run = await runAllocation(ctx);
      await waitForSeatsEverywhere(run.allocated);
      const seats = await allocations();
      await recordAttendance(seats, new Set(), (await now()).toISOString());
      const plans = planSheets(ctx, seats, makeTruth(ctx.seed));
      const half = Math.floor(plans.length / 2);
      const broken = await uploadSheets(plans, { breakAfter: 40 });
      ctx.log('first attempt broke', broken.slice(0, 2));
      expect(broken.some((b: any) => b.brokenAt), 'the connection should have broken');
      const resumed = await uploadSheets(plans);
      const duplicate = await uploadSheets(plans);
      const dupCount = duplicate.reduce((a: number, b: any) => a + b.alreadyThere, 0);
      expect(dupCount === plans.length, 'second full upload finds every sheet already there');
      const stats = await waitForSheetsRead(plans.length);
      const total = Object.values(stats as Record<string, number>).reduce((a, b) => a + b, 0);
      expect(total === plans.length, `exactly one row per sheet (${total} vs ${plans.length})`);
      return { sheets: plans.length, half, resumedUploaded: resumed.reduce((a: number, b: any) => a + b.uploaded, 0), secondBatchAlreadyThere: dupCount, stats };
    },
  },
  {
    id: 8,
    title: 'Unreadable sheets go to people; scoring does not wait for them unless it must',
    run: async (ctx) => {
      await resetAll();
      const unreadable = Math.max(10, Math.round(0.03 * 1500));
      const { plans, keys } = await cycleToExamTaken(ctx, { unreadable });
      const stats = await waitForSheetsRead(plans.length);
      expect(stats.needs_review >= unreadable * 0.9, `unreadable sheets queued for review (${stats.needs_review})`);
      await waitForScoringIdle();
      ctx.log('provisional scoring finished while sheets wait for review', stats);
      for (const s of [1, 2, 3]) await publishKey(s, 'final', keyItems(keys.truth[s]), 'Final key');
      await waitForScoringIdle();
      const gate = await api.get('/api/evaluation/results/gate', await as('admin'));
      expect(!gate.ok && gate.issues.some((i: string) => i.includes('manual review')), 'publication must wait for the review queue');
      const reviewed = await clearReviewQueue(plans);
      await waitForScoringIdle();
      const gate2 = await api.get('/api/evaluation/results/gate', await as('admin'));
      expect(gate2.ok, `gate opens once reviewed: ${gate2.issues}`);
      return { needsReview: stats.needs_review, reviewed, gateBefore: gate.issues, gateAfter: gate2.ok };
    },
  },
  {
    id: 9,
    title: 'Objections filed and paid; upheld ones refunded exactly once',
    run: async (ctx) => {
      await resetAll();
      await seedCentres(ctx);
      const real = [];
      for (let i = 0; i < 12; i++) real.push(await registerCandidate(ctx, { waiverCategory: 'pwd' }));
      await seedApplicants(ctx);
      const run = await runAllocation(ctx);
      await waitForSeatsEverywhere(run.allocated);
      const seats = await allocations();
      const keys = makeTruth(ctx.seed);
      await recordAttendance(seats, new Set(), (await now()).toISOString());
      const plans = planSheets(ctx, seats, keys);
      await uploadSheets(plans);
      await waitForSheetsRead(plans.length);
      for (const s of [1, 2, 3]) await publishKey(s, 'provisional', keyItems(keys.truth[s], { change: { 10: [keys.truth[s][9] === 'A' ? 'B' : 'A'] } }), 'Provisional');
      await sim.post('/sim/config', { gateway: { callbackMode: 'duplicate' } });

      let filed = 0;
      for (const c of real) {
        const me = await waitFor('seat known', async () => (await api.get('/api/query/me/admit-card', c.token)).shift);
        // Q10 is wrong in the provisional key (will be upheld); Q11 is right (rejected).
        for (const [q, ans] of [[10, keys.truth[me][9]], [11, keys.truth[me][10] === 'A' ? 'B' : 'A']] as const) {
          const o = await api.post('/api/evaluation/objections', { questionNo: q, claimedAnswer: ans }, c.token);
          const order = await waitFor('objection order', async () => {
            try {
              return await api.post(`/api/payment/objections/${o.objectionId}/order`, {}, c.token);
            } catch (err) {
              if (err instanceof ApiError && err.body?.error === 'not_ready') return null;
              throw err;
            }
          });
          await sim.post(`/gateway/orders/${order.orderId}/pay`, { outcome: 'success' });
          filed++;
        }
      }
      await waitFor('all objections filed', async () => {
        const rows = await api.get('/api/evaluation/objections/summary', await as('expert'));
        return rows.filter((r: any) => r.status === 'filed').reduce((a: number, r: any) => a + r.n, 0) === filed;
      });
      for (const s of [1, 2, 3]) await publishKey(s, 'final', keyItems(keys.truth[s]), 'Final key: Q10 corrected');
      const finance = await as('finance');
      const summary = await waitFor('refunds processed', async () => {
        const sum = await api.get('/api/payment/admin/summary', finance);
        const processed = sum.refunds.find((r: any) => r.status === 'processed');
        return processed?.n === real.length ? sum : null;
      });
      const ledger = await sim.get('/gateway/ledger');
      expect(ledger.totals.refunded === real.length * 100, `gateway refunded exactly Rs 100 x upheld (${ledger.totals.refunded})`);
      return { objections: filed, upheld: real.length, refunds: summary.refunds, gateway: ledger.totals };
    },
  },
  {
    id: 10,
    title: 'Revised key changes 3 answers and drops 1: re-scored, re-normalised, explained',
    run: async (ctx) => {
      await resetAll();
      const { keys, plans, absent } = await cycleToExamTaken(ctx);
      await waitForSheetsRead(plans.length);
      await waitForScoringIdle();
      const { rev } = await publishAndGoLive(ctx, keys);
      const seats = await allocations();
      const sample = seats.filter((s) => !absent.has(s.regNo)).slice(0, 30);
      const dobOf = async (regNo: string) => (await api.get(`/api/query/helpdesk/candidates/${regNo}`, await as('helpdesk'))).result;
      let explained = 0;
      for (const s of sample) {
        const r = await dobOf(s.regNo);
        const changes = r.result.keyChanges as any[];
        if (changes.length) {
          explained++;
          expect(changes.every((c) => [10, 20, 30, 40].includes(c.q) && c.note), 'only the changed questions are explained, each with a note');
        }
        expect(r.result.trace.keyVersion === 2 && r.result.trace.normalisationVersion >= 1, 'marks trace to key and normalisation versions');
      }
      expect(explained > 0, 'candidates can see why their marks changed');
      return { revision: rev.revisionNo, entries: rev.entryCount, sampled: sample.length, withExplanation: explained };
    },
  },
  {
    id: 11,
    title: 'A scoring worker crashes halfway through re-scoring',
    killsWorkers: true,
    run: async (ctx) => {
      await resetAll();
      const { keys, plans } = await cycleToExamTaken(ctx);
      await waitForSheetsRead(plans.length);
      await waitForScoringIdle();
      await chaos('eval-scoring', 2, 50);
      for (const s of [1, 2, 3]) await publishKey(s, 'final', keyItems(keys.truth[s], { drop: [40] }), 'Final key');
      await waitForScoringIdle(900_000);
      const gate = await api.get('/api/evaluation/results/gate', await as('admin'));
      expect(gate.ok, `every sheet scored against the final key: ${gate.issues}`);
      return { sheets: plans.length, gate: gate.ok, chaos: !NO_CHAOS };
    },
  },
  {
    id: 12,
    title: 'Results go live at the announced minute for everyone; lookups survive scoring being down',
    run: async (ctx) => {
      await resetAll();
      const { keys, plans, seats, absent } = await cycleToExamTaken(ctx);
      await waitForSheetsRead(plans.length);
      const { publishAt } = await finalKeysAndPublish(ctx, keys);
      const someone = seats.find((s) => !absent.has(s.regNo))!;
      const dob = await dobFor(someone.regNo);
      const lookup = async () => api.get(`/api/query/results/${someone.regNo}?dob=${dob}`).then(() => 200).catch((e: ApiError) => e.status);
      await setClock(new Date(Date.parse(publishAt) - 1000).toISOString());
      await sleep(700);
      const early = await lookup();
      expect(early === 404, `one second early must show nothing (got ${early})`);
      await setClock(publishAt);
      await sleep(700);
      const onTime = await lookup();
      expect(onTime === 200, `at the minute the result is there (got ${onTime})`);
      return { publishAt, oneSecondEarly: early, atTheMinute: onTime, note: 'Lookups are served only by the query service; run scripts/chaos.sh stop-scoring to watch it with evaluation stopped' };
    },
  },
  {
    id: 13,
    title: 'SMS vendor at 100/s drops 2% silently: the missed are reached on WhatsApp, no duplicates',
    run: async (ctx) => {
      await resetAll();
      await sim.post('/sim/config', { sms: { dropRate: 0.02, seed: ctx.seed } });
      const { keys, plans } = await cycleToExamTaken(ctx);
      await waitForSheetsRead(plans.length);
      const { rev } = await publishAndGoLive(ctx, keys);
      const admin = await as('admin');
      const msgs = async () => (await api.get('/api/notification/admin/summary', admin)).messages.filter((m: any) => m.kind === 'result_published');
      await waitFor('all result SMS handed to vendor', async () => {
        const m = await msgs();
        return m.length && !m.some((x: any) => ['scheduled', 'queued', 'sending'].includes(x.status)) ? m : null;
      }, 600_000, 1000);
      await sleep(3000); // receipts
      const smsStats = await sim.get('/sms/stats');
      await advanceClock(11 * 60_000); // past the SMS receipt timeout
      await api.post('/api/notification/admin/tick', {}, admin);
      await waitFor('every candidate confirmed on some channel', async () => {
        const m = await msgs();
        const delivered = m.filter((x: any) => x.status === 'delivered').reduce((a: number, x: any) => a + x.n, 0);
        return delivered >= rev.entryCount ? m : null;
      }, 300_000, 1000);
      const wa = await sim.get('/whatsapp/stats');
      expect(smsStats.dropped > 0, 'the vendor did drop some');
      expect(wa.accepted >= smsStats.dropped, 'each dropped SMS was followed up on WhatsApp');
      return { candidates: rev.entryCount, sms: smsStats, whatsapp: wa };
    },
  },
  {
    id: 14,
    title: 'Normalisation found wrong after publication: corrected revision, ranks change, departments told (one down for a day)',
    run: async (ctx) => {
      await resetAll();
      const { keys, plans } = await cycleToExamTaken(ctx);
      await waitForSheetsRead(plans.length);
      for (const s of [1, 2, 3]) await publishKey(s, 'final', keyItems(keys.truth[s], { drop: [40] }), 'Final key');
      await waitForScoringIdle();
      await sim.post('/sim/config', { departments: { down: ['D03'] } });
      const t1 = await nextPublishMinute();
      const rev1 = await prepareResults(t1, 'Final result', { shift: 2, meanOffset: 6 });
      await waitForRevisionStaged(rev1.revisionNo);
      await setClock(t1);
      const admin = await as('admin');
      await api.post('/api/notification/admin/tick', {}, admin);
      const t2 = await nextPublishMinute(2);
      const rev2 = await prepareResults(t2, 'Correction: shift 2 normalisation used a wrong mean');
      expect(rev2.isCorrection && rev2.revisionNo === 2, 'correction is revision 2');
      ctx.log('correction prepared', { departmentsAffected: rev2.departmentsAffected.length });
      await waitForRevisionStaged(2);
      await setClock(t2);
      await sleep(500);
      await api.post('/api/notification/admin/tick', {}, admin);
      // A day later D03 is back up.
      await advanceClock(24 * 3600_000);
      await sim.post('/sim/config', { departments: { down: [] } });
      const deliveries = await waitFor('every department delivery made', async () => {
        await api.post('/api/notification/admin/tick', {}, admin);
        const d = await api.get('/api/notification/admin/departments', admin);
        return d.every((x: any) => x.status === 'delivered') ? d : null;
      }, 120_000, 1000);
      const d03 = await sim.get('/departments/D03/received');
      const ok = d03.filter((x: any) => x.signatureOk);
      expect(rev2.departmentsAffected.includes('D03') ? ok.map((x: any) => x.revision).join(',') === '1,2' : ok.length >= 1, `D03 got revision 1 then 2 (${ok.map((x: any) => x.revision)})`);
      const changed = await api.get('/api/query/merit?revision=2&limit=5', admin);
      return { rev1: rev1.checksum.slice(0, 12), rev2: rev2.checksum.slice(0, 12), departmentsAffected: rev2.departmentsAffected, d03Attempts: deliveries.find((x: any) => x.departmentCode === 'D03')?.attempts, top: changed.rows.slice(0, 3) };
    },
  },
  {
    id: 15,
    title: 'Attendance arrives hours late and out of order; a sheet from an absent candidate is flagged, not scored',
    run: async (ctx) => {
      await resetAll();
      await seedCentres(ctx);
      await seedApplicants(ctx);
      const run = await runAllocation(ctx);
      await waitForSeatsEverywhere(run.allocated);
      const seats = await allocations();
      const keys = makeTruth(ctx.seed);
      const plans = planSheets(ctx, seats, keys);
      const victim = seats[3];
      // Sheets first (centre offline), attendance hours later.
      await uploadSheets(plans);
      await waitForSheetsRead(plans.length);
      const t0 = Date.parse('2027-02-13T04:00:00Z');
      await recordAttendance(seats.filter((s) => s.regNo !== victim.regNo), new Set(), new Date(t0).toISOString());
      // The victim: "absent" recorded at 10:30 arrives first, then an older "present" (10:05).
      const controller = await as('controller');
      await api.post('/api/exam/attendance', { centreCode: victim.centreCode, shift: victim.shift, records: [{ regNo: victim.regNo, status: 'absent', recordedAt: new Date(t0 + 1800_000).toISOString() }] }, controller);
      const late = await api.post('/api/exam/attendance', { centreCode: victim.centreCode, shift: victim.shift, records: [{ regNo: victim.regNo, status: 'present', recordedAt: new Date(t0 + 300_000).toISOString() }] }, controller);
      expect(late.ignoredAsOlder === 1, 'the older record is ignored');
      const stats = await waitFor('victim sheet flagged', async () => {
        const s = await sheetStats();
        return s.flagged_absent === 1 ? s : null;
      });
      for (const s of [1, 2, 3]) await publishKey(s, 'final', keyItems(keys.truth[s]), 'Final key');
      await waitForScoringIdle();
      const publishAt = await nextPublishMinute();
      const rev = await prepareResults(publishAt, 'Final result');
      expect(rev.entryCount === plans.length - 1, 'the absent candidate is not in the merit list');
      return { flagged: stats.flagged_absent, inMerit: rev.entryCount, sheets: plans.length };
    },
  },
  {
    id: 16,
    title: 'A corrupt sheet image does not block anything behind it, and someone is told',
    run: async (ctx) => {
      await resetAll();
      const { plans } = await cycleToExamTaken(ctx, { corrupt: 2 });
      const stats = await waitForSheetsRead(plans.length);
      expect(stats.corrupt === 2, `two corrupt sheets (${stats.corrupt})`);
      const alerts = await api.get('/api/query/admin/alerts', await as('admin'));
      const told = alerts.filter((a: any) => a.message.includes('corrupt'));
      expect(told.length >= 2, 'an alert was raised for each');
      // The hub re-scans them.
      const fixed = plans.filter((p) => p.corrupt).map((p) => ({ ...p, corrupt: false }));
      await uploadSheets(fixed, { batchSuffix: '-rescan' });
      const after = await waitFor('re-scanned sheets read', async () => {
        const s = await sheetStats();
        return !s.corrupt && !s.received ? s : null;
      });
      return { readWhileCorruptPending: stats.read, corrupt: stats.corrupt, alerts: told.length, afterRescan: after };
    },
  },
  {
    id: 17,
    title: 'An event changes shape: old and new consumers and producers run side by side',
    run: async (ctx) => {
      await resetAll();
      // Producer emits applicant.registered v2 (+ v1 in compat). Exam reads v2,
      // notification is pinned to v1 and reads the compat copy.
      const cand = await registerCandidate(ctx, { waiverCategory: 'pwd' });
      const admin = await as('admin');
      // And an old producer instance emits the same fact as v1.
      await api.post(`/api/applicant/admin/replay-registered/${cand.regNo}`, { version: 1 }, admin);
      await waitFor('exam knows the candidate', async () => api.get(`/api/exam/admin/candidates/${cand.regNo}`, admin));
      const contact = await waitFor('notification knows the phone', async () => (await api.get(`/api/notification/admin/contacts/${cand.regNo}`, admin)).known);
      const dlq: Record<string, number> = {};
      for (const s of ['exam', 'notification', 'evaluation', 'query', 'payment']) {
        const q = await api.get(`/api/${s}/ops/queues`, admin);
        for (const [name, c] of Object.entries(q as Record<string, any>)) if (name.endsWith('.dlq')) dlq[name] = c.waiting;
      }
      expect(Object.values(dlq).every((n) => n === 0), 'nothing dead-lettered');
      return { regNo: cand.regNo, notificationReadV1: contact, deadLetters: dlq };
    },
  },
  {
    id: 18,
    title: 'The merit list is deleted and rebuilt from history; it matches the published one exactly',
    run: async (ctx) => {
      await resetAll();
      const { keys, plans } = await cycleToExamTaken(ctx);
      await waitForSheetsRead(plans.length);
      const { rev } = await publishAndGoLive(ctx, keys);
      const admin = await as('admin');
      const before = await api.get('/api/query/merit?limit=50', admin);
      const del = await api.del(`/api/evaluation/admin/merit/${rev.revisionNo}`, admin);
      const broken = await api.get('/api/evaluation/ops/invariants');
      expect(!broken.ok, 'invariant notices the missing merit list');
      const rebuilt = await api.post(`/api/evaluation/admin/merit/${rev.revisionNo}/rebuild`, {}, admin);
      expect(rebuilt.match && rebuilt.restored === del.deleted, 'rebuilt list matches the published checksum');
      // The read model too: throw it away and replay events.
      const replay = await api.post('/api/query/admin/rebuild', {}, admin);
      const after = await api.get('/api/query/merit?limit=50', admin);
      expect(JSON.stringify(after.rows) === JSON.stringify(before.rows), 'served merit list identical after read-model rebuild');
      return { deleted: del.deleted, rebuilt, readModelReplayed: replay.replayed };
    },
  },
];

async function dobFor(regNo: string) {
  const r = await api.get(`/api/query/helpdesk/candidates/${regNo}`, await as('helpdesk'));
  return r.dob as string;
}

export async function loginCandidate(regNo: string) {
  return login(regNo, 'candidate@123');
}
