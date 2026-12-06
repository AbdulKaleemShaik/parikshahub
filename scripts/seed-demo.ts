import { api, as, sim, sleep, waitFor } from '../scenarios/client';
import {
  allocations,
  clearReviewQueue,
  keyItems,
  makeCtx,
  makeTruth,
  nextPublishMinute,
  now,
  planSheets,
  prepareResults,
  provisionalTweak,
  publishKey,
  recordAttendance,
  releaseCards,
  resetAll,
  runAllocation,
  seedApplicants,
  seedCentres,
  uploadSheets,
  waitForCards,
  waitForScoringIdle,
  waitForSeatsEverywhere,
  waitForSheetsRead,
} from '../scenarios/fixtures';

// Demo data for the live site: a whole exam cycle, through the public APIs,
// ending with results published a few minutes after the seed finishes.
// Idempotent: does nothing if there are already applicants. --fresh wipes
// everything first (needs ALLOW_TEST_ENDPOINTS), e.g. after a scenario run.
//
//   DEMO_APPLICANTS=3000 npm run seed:demo [-- --fresh]
//
// Demo candidates (fictional): SSRB260000001 / candidate@123, born 1999-08-15
//                              SSRB260000002 / candidate@123, born 2000-01-26 (ground floor)

const APPLICANTS = Number(process.env.DEMO_APPLICANTS ?? 3000);

async function main() {
  await waitFor('platform', async () => (await api.get('/api/query/clock')).now, 300_000, 2000);
  await waitFor('demo users', () => as('admin'), 120_000, 2000);
  if (process.argv.includes('--fresh')) await resetAll();
  const stats = await api.get('/api/applicant/admin/stats', await as('admin'));
  if (Object.values(stats as Record<string, number>).some((n) => n > 0)) {
    console.log('Demo data already present; nothing to do.');
    return;
  }

  const ctx = makeCtx(2026, 'small');
  console.log('Seeding demo data ...');

  // The two demo candidates go first so their registration numbers are known.
  const asha = await api.post('/api/applicant/applications', {
    name: 'Asha Kumari',
    dob: '1999-08-15',
    phone: '9000000001',
    password: 'candidate@123',
    districtPrefs: [1, 2, 3],
    waiverCategory: 'none',
  });
  const ravi = await api.post('/api/applicant/applications', {
    name: 'Ravi Teja',
    dob: '2000-01-26',
    phone: '9000000002',
    password: 'candidate@123',
    districtPrefs: [2, 1, 4],
    needsGroundFloor: true,
    waiverCategory: 'pwd',
  });
  console.log(`  demo candidates ${asha.regNo}, ${ravi.regNo}`);

  // Asha pays her fee through the gateway simulator.
  const order = await waitFor('fee order', async () => {
    try {
      return await api.post('/api/payment/fee/order', {}, asha.token);
    } catch {
      return null;
    }
  });
  await sim.post(`/gateway/orders/${order.orderId}/pay`, { outcome: 'success' });
  await waitFor('fee captured', async () => (await api.get('/api/payment/me', asha.token)).payments.some((p: any) => p.status === 'captured'));

  await seedCentres(ctx, { centresPerDistrict: 2, minSeats: Math.ceil(APPLICANTS / 120), maxSeats: Math.ceil(APPLICANTS / 70) });
  await seedApplicants(ctx, APPLICANTS);
  await waitFor('exam knows Asha paid', async () => (await api.get(`/api/exam/admin/candidates/${asha.regNo}`, await as('controller'))).eligible);

  const run = await runAllocation(ctx);
  await waitForSeatsEverywhere(run.allocated);
  await releaseCards(ctx);
  await waitForCards(ctx, 1_800_000);

  // Exam day: attendance and scanned sheets (a few unreadable, for review).
  const seats = await allocations();
  const absent = new Set(seats.filter((_, i) => i % 40 === 7 && i > 2).map((s) => s.regNo));
  await recordAttendance(seats, absent, new Date((await now()).getTime()).toISOString());
  const keys = makeTruth(ctx.seed);
  const plans = planSheets(ctx, seats, keys, { unreadable: 12, absent });
  await uploadSheets(plans);
  await waitForSheetsRead(plans.length, 1_800_000);
  const reviewed = await clearReviewQueue(plans);
  console.log(`  ${plans.length} sheets uploaded, ${reviewed} reviewed by hand`);

  for (const s of [1, 2, 3]) await publishKey(s, 'provisional', keyItems(keys.truth[s], provisionalTweak(keys.truth[s])), 'Provisional answer key');
  await waitForScoringIdle(1_800_000);

  // Asha objects to Q10 (wrong in the provisional key) and pays Rs 100.
  const mySeat = seats.find((s) => s.regNo === asha.regNo)!;
  const objection = await api.post('/api/evaluation/objections', { questionNo: 10, claimedAnswer: keys.truth[mySeat.shift][9] }, asha.token);
  const objOrder = await waitFor('objection order', async () => {
    try {
      return await api.post(`/api/payment/objections/${objection.objectionId}/order`, {}, asha.token);
    } catch {
      return null;
    }
  });
  await sim.post(`/gateway/orders/${objOrder.orderId}/pay`, { outcome: 'success' });
  await waitFor('objection filed', async () => (await api.get('/api/evaluation/me/objections', asha.token)).some((o: any) => o.status === 'filed'));

  // Final keys: the three provisional mistakes fixed, Q40 dropped.
  for (const s of [1, 2, 3]) await publishKey(s, 'final', keyItems(keys.truth[s], { drop: [40] }), 'Final key after objections: Q10, Q20, Q30 corrected, Q40 dropped');
  await waitForScoringIdle(1_800_000);

  const publishAt = await nextPublishMinute(2);
  const rev = await prepareResults(publishAt, 'Final result');
  console.log(`  revision ${rev.revisionNo} (${rev.entryCount} candidates) publishes at ${publishAt}`);

  // Give the notification and department pushes something to show.
  await sleep(500);
  console.log(`Done. Demo candidate: ${asha.regNo} / candidate@123 (born 1999-08-15).`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
