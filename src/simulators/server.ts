import { createHash, randomUUID } from 'node:crypto';
import express from 'express';
import { z } from 'zod';
import { config } from '../common/config';
import { drawSheet } from '../common/omrSheet';
import { logger } from '../common/logger';
import { rng, type Rng } from '../common/rng';
import { departmentSecret, sign, verify } from '../common/signing';

// Stand-ins for the outside world: payment gateway, SMS vendor, WhatsApp
// vendor, recruiting departments and scanning hubs. Each has switches
// (POST /sim/config) to inject the failures described in the brief.
// State is in memory; POST /sim/reset clears it.

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const defaults = () => ({
  gateway: {
    // Hold the create-order response this long (platform gives up at 5s).
    createDelayMs: 0,
    // normal | duplicate | none | duplicate_one_late
    callbackMode: 'normal' as 'normal' | 'duplicate' | 'none' | 'duplicate_one_late',
    // Status API reports "created" for this long after a capture.
    statusLagMs: 0,
  },
  sms: { ratePerSecond: 100, dropRate: 0.02, receiptDelayMs: [100, 1500] as [number, number], seed: 7 },
  whatsapp: { dropRate: 0, receiptDelayMs: [2000, 6000] as [number, number], seed: 11 },
  departments: { down: [] as string[] },
});

type SimConfig = ReturnType<typeof defaults>;

interface Order {
  orderId: string;
  merchantRef: string;
  customerRef: string;
  purpose: string;
  amount: number;
  callbackUrl: string;
  status: 'created' | 'captured' | 'failed';
  txnId: string | null;
  capturedAt: number | null;
}

function freshState() {
  const cfg = defaults();
  return {
    cfg,
    orders: new Map<string, Order>(),
    byMerchantRef: new Map<string, string>(),
    heldCallbacks: new Map<string, Order[]>(),
    refunds: new Map<string, { refundId: string; orderId: string; amount: number; at: number }>(),
    sms: new Map<string, { to: string; text: string; dropped: boolean; delivered: boolean }>(),
    smsRng: rng(cfg.sms.seed),
    smsWindow: { second: 0, count: 0 },
    smsRateLimited: 0,
    whatsapp: new Map<string, { to: string; text: string; dropped: boolean; delivered: boolean }>(),
    waRng: rng(cfg.whatsapp.seed),
    departments: new Map<string, { eventId: string; revision: string; signatureOk: boolean; at: string }[]>(),
    departmentRejected: 0,
  };
}

let state = freshState();

function merge(target: any, patch: any) {
  for (const [k, v] of Object.entries(patch ?? {})) {
    if (v && typeof v === 'object' && !Array.isArray(v) && typeof target[k] === 'object') merge(target[k], v);
    else target[k] = v;
  }
}

async function postJson(url: string, body: unknown, headers: Record<string, string> = {}, attempts = 3) {
  const raw = JSON.stringify(body);
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: raw, signal: AbortSignal.timeout(10_000) });
      if (res.ok) return res;
    } catch {
      // retried below
    }
    await sleep(500 * (i + 1));
  }
  return null;
}

// ---------------------------------------------------------------------------
// Payment gateway
// ---------------------------------------------------------------------------

function sendCallback(o: Order) {
  const body = { orderId: o.orderId, merchantRef: o.merchantRef, status: o.status, txnId: o.txnId };
  const raw = JSON.stringify(body);
  return postJson(o.callbackUrl, body, { 'x-signature': sign(config.gatewaySecret, raw) });
}

function gatewayRouter() {
  const r = express.Router();

  r.post('/orders', async (req, res) => {
    const b = z.object({ merchantRef: z.string(), customerRef: z.string(), purpose: z.string(), amount: z.number().int(), callbackUrl: z.string() }).parse(req.body);
    let id = state.byMerchantRef.get(b.merchantRef);
    if (!id) {
      id = `ord_${randomUUID().slice(0, 12)}`;
      state.orders.set(id, { orderId: id, ...b, status: 'created', txnId: null, capturedAt: null });
      state.byMerchantRef.set(b.merchantRef, id);
    }
    // The order exists even if we are slow to say so: that is the trap.
    if (state.cfg.gateway.createDelayMs) await sleep(state.cfg.gateway.createDelayMs);
    res.json(view(state.orders.get(id)!));
  });

  const view = (o: Order) => {
    const lagging = o.status === 'captured' && o.capturedAt && Date.now() - o.capturedAt < state.cfg.gateway.statusLagMs;
    return { orderId: o.orderId, merchantRef: o.merchantRef, status: lagging ? 'created' : o.status, txnId: lagging ? null : o.txnId, amount: o.amount };
  };

  r.get('/orders', (req, res) => {
    const id = state.byMerchantRef.get(String(req.query.merchantRef));
    res.json(id ? view(state.orders.get(id)!) : null);
  });
  r.get('/orders/:id', (req, res) => {
    const o = state.orders.get(req.params.id);
    if (!o) {
      res.status(404).json({ error: 'no such order' });
      return;
    }
    res.json(view(o));
  });

  // The candidate pays (or fails to). Capturing an order twice is impossible.
  const pay = async (orderId: string, outcome: 'success' | 'failure') => {
    const o = state.orders.get(orderId);
    if (!o) return null;
    if (o.status === 'created') {
      o.status = outcome === 'success' ? 'captured' : 'failed';
      o.txnId = outcome === 'success' ? `txn_${randomUUID().slice(0, 10)}` : null;
      o.capturedAt = outcome === 'success' ? Date.now() : null;
    }
    const mode = state.cfg.gateway.callbackMode;
    if (mode === 'normal') void sendCallback(o);
    if (mode === 'duplicate') {
      void sendCallback(o);
      void sendCallback(o);
    }
    if (mode === 'duplicate_one_late') {
      void sendCallback(o);
      state.heldCallbacks.set(o.orderId, [...(state.heldCallbacks.get(o.orderId) ?? []), { ...o }]);
    }
    return o;
  };

  r.post('/orders/:id/pay', async (req, res) => {
    const outcome = z.object({ outcome: z.enum(['success', 'failure']).default('success') }).parse(req.body ?? {}).outcome;
    const o = await pay(req.params.id, outcome);
    if (!o) {
      res.status(404).json({ error: 'no such order' });
      return;
    }
    res.json(view(o));
  });

  // Deliver callbacks that were held back ("an hour late").
  r.post('/orders/:id/release-held-callbacks', async (req, res) => {
    const held = state.heldCallbacks.get(req.params.id) ?? [];
    state.heldCallbacks.delete(req.params.id);
    for (const o of held) await sendCallback(o);
    res.json({ released: held.length });
  });

  r.post('/refunds', (req, res) => {
    const b = z.object({ idempotencyKey: z.string(), orderId: z.string(), amount: z.number().int() }).parse(req.body);
    const existing = state.refunds.get(b.idempotencyKey);
    if (existing) {
      res.json({ refundId: existing.refundId, status: 'processed', repeated: true });
      return;
    }
    const o = state.orders.get(b.orderId);
    if (!o || o.status !== 'captured') {
      res.status(409).json({ error: 'order not captured' });
      return;
    }
    const refundId = `rfd_${randomUUID().slice(0, 10)}`;
    state.refunds.set(b.idempotencyKey, { refundId, orderId: b.orderId, amount: b.amount, at: Date.now() });
    res.json({ refundId, status: 'processed' });
  });

  // What actually happened to money, per customer: the ground truth our
  // invariant checks compare the platform against.
  r.get('/ledger', (_req, res) => {
    const per = new Map<string, { customerRef: string; purpose: string; captured: number; refunded: number }>();
    for (const o of state.orders.values()) {
      if (o.status !== 'captured') continue;
      const key = `${o.customerRef}|${o.purpose}|${o.purpose === 'exam_fee' ? '' : o.merchantRef}`;
      const row = per.get(key) ?? { customerRef: o.customerRef, purpose: o.purpose, captured: 0, refunded: 0 };
      row.captured += o.amount;
      per.set(key, row);
    }
    for (const rf of state.refunds.values()) {
      const o = state.orders.get(rf.orderId)!;
      const key = `${o.customerRef}|${o.purpose}|${o.purpose === 'exam_fee' ? '' : o.merchantRef}`;
      per.get(key)!.refunded += rf.amount;
    }
    const rows = [...per.values()];
    res.json({
      orders: state.orders.size,
      refunds: state.refunds.size,
      // exam fee is Rs 500: anyone net-charged more than that was charged twice
      overchargedExamFee: rows.filter((r) => r.purpose === 'exam_fee' && r.captured - r.refunded > 500),
      totals: rows.reduce((a, r) => ({ captured: a.captured + r.captured, refunded: a.refunded + r.refunded }), { captured: 0, refunded: 0 }),
    });
  });

  // A tiny checkout page so the web UI can "pay".
  r.get('/checkout/:id', (req, res) => {
    const o = state.orders.get(req.params.id);
    if (!o) {
      res.status(404).send('Unknown order');
      return;
    }
    res.type('html').send(`<!doctype html><html><body style="font-family:sans-serif;max-width:480px;margin:40px auto">
      <h2>Payment Gateway (simulator)</h2><p>Order ${o.orderId}<br>Amount: Rs ${o.amount}<br>Status: ${o.status}</p>
      <form method="post" action="${req.params.id}/submit"><button name="outcome" value="success">Pay Rs ${o.amount}</button>
      <button name="outcome" value="failure">Simulate failure</button></form></body></html>`);
  });
  r.post('/checkout/:id/submit', express.urlencoded({ extended: false }), async (req, res) => {
    await pay(req.params.id, req.body.outcome === 'failure' ? 'failure' : 'success');
    res.redirect(`${config.publicUrl}/candidate?paid=${req.params.id}`);
  });
  return r;
}

// ---------------------------------------------------------------------------
// SMS and WhatsApp vendors
// ---------------------------------------------------------------------------

function vendorRouter(kind: 'sms' | 'whatsapp') {
  const r = express.Router();
  r.post('/send', (req, res) => {
    const b = z.object({ to: z.string(), text: z.string(), ref: z.string(), receiptUrl: z.string() }).parse(req.body);
    const store = kind === 'sms' ? state.sms : state.whatsapp;
    const cfg = kind === 'sms' ? state.cfg.sms : state.cfg.whatsapp;
    const random: Rng = kind === 'sms' ? state.smsRng : state.waRng;

    if (kind === 'sms') {
      const sec = Math.floor(Date.now() / 1000);
      if (state.smsWindow.second !== sec) state.smsWindow = { second: sec, count: 0 };
      if (++state.smsWindow.count > state.cfg.sms.ratePerSecond) {
        state.smsRateLimited++;
        res.status(429).json({ error: 'rate limit: 100 messages per second' });
        return;
      }
    }
    if (store.has(b.ref)) {
      res.json({ vendorId: `${kind}-${b.ref}`, repeated: true });
      return;
    }
    const dropped = random.chance(cfg.dropRate);
    const rec = { to: b.to, text: b.text, dropped, delivered: false };
    store.set(b.ref, rec);
    if (!dropped) {
      const [lo, hi] = cfg.receiptDelayMs;
      setTimeout(async () => {
        rec.delivered = true;
        await postJson(b.receiptUrl, { ref: b.ref, status: 'delivered' }, { 'x-vendor-token': process.env.VENDOR_WEBHOOK_TOKEN ?? 'vendor-dev-token' });
      }, lo + Math.floor(random.next() * (hi - lo)));
    }
    // Dropped messages get the same happy answer: the vendor "drops about 2%
    // without telling us".
    res.json({ vendorId: `${kind}-${b.ref}` });
  });

  r.get('/stats', (_req, res) => {
    const store = kind === 'sms' ? state.sms : state.whatsapp;
    const perPhoneText = new Map<string, number>();
    let dropped = 0;
    let delivered = 0;
    for (const m of store.values()) {
      if (m.dropped) dropped++;
      if (m.delivered) delivered++;
      if (!m.dropped) perPhoneText.set(`${m.to}|${m.text}`, (perPhoneText.get(`${m.to}|${m.text}`) ?? 0) + 1);
    }
    res.json({
      accepted: store.size,
      dropped,
      delivered,
      rateLimited: kind === 'sms' ? state.smsRateLimited : 0,
      // Same text to the same phone more than once: a duplicate as the candidate sees it.
      duplicates: [...perPhoneText.values()].filter((n) => n > 1).length,
    });
  });

  // Phone numbers that received at least one message (for "was everyone reached").
  r.get('/reached', (_req, res) => {
    const store = kind === 'sms' ? state.sms : state.whatsapp;
    res.json([...new Set([...store.values()].filter((m) => m.delivered).map((m) => m.to))]);
  });
  return r;
}

// ---------------------------------------------------------------------------
// Recruiting departments
// ---------------------------------------------------------------------------

function departmentRouter() {
  const r = express.Router();
  r.post('/:code/hook', (req, res) => {
    const code = req.params.code;
    const down = state.cfg.departments.down;
    if (down.includes(code) || down.includes('*')) {
      state.departmentRejected++;
      res.status(503).json({ error: 'department server down' });
      return;
    }
    // This is exactly how a department should verify us (docs/events.md).
    const ok = verify(departmentSecret(config.departmentSigningSecret, code), req.rawBody ?? '', req.header('x-signature'));
    const list = state.departments.get(code) ?? [];
    list.push({ eventId: String(req.header('x-event-id')), revision: String(req.header('x-revision')), signatureOk: ok, at: new Date().toISOString() });
    state.departments.set(code, list);
    if (!ok) {
      res.status(401).json({ error: 'bad signature' });
      return;
    }
    res.json({ received: true });
  });
  r.get('/received', (_req, res) => {
    res.json(Object.fromEntries(state.departments));
  });
  r.get('/:code/received', (req, res) => {
    res.json(state.departments.get(req.params.code) ?? []);
  });
  return r;
}

// ---------------------------------------------------------------------------
// Scanning hub: uploads generated answer sheets over a flaky connection.
// ---------------------------------------------------------------------------

const hubTokens = new Map<string, string>();

async function hubToken(hubId: string) {
  const cached = hubTokens.get(hubId);
  if (cached) return cached;
  const res = await fetch(`${config.platformUrl}/api/applicant/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: hubId.toLowerCase(), password: process.env.HUB_PASSWORD ?? 'hub@123' }),
  });
  if (!res.ok) throw new Error(`hub login failed: ${res.status}`);
  const { token } = (await res.json()) as { token: string };
  hubTokens.set(hubId, token);
  return token;
}

const sheetSchema = z.object({
  sheetId: z.string(),
  regNo: z.string(),
  shift: z.number().int(),
  answers: z.array(z.string().nullable()),
  faint: z.array(z.number().int()).optional(),
  regConfidence: z.number().optional(),
  corrupt: z.boolean().optional(),
});

function hubRouter() {
  const r = express.Router();
  r.post('/upload', async (req, res) => {
    const b = z
      .object({
        hubId: z.string(),
        batchRef: z.string(),
        sheets: z.array(sheetSchema),
        // Connection breaks after this many sheets (the next one arrives cut short).
        breakAfter: z.number().int().optional(),
        concurrency: z.number().int().min(1).max(32).default(8),
      })
      .parse(req.body);
    const token = await hubToken(b.hubId);
    const api = `${config.platformUrl}/api/evaluation/scan/batches/${encodeURIComponent(b.batchRef)}`;
    const auth = { authorization: `Bearer ${token}` };

    const open = await fetch(api, { method: 'PUT', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ declaredCount: b.sheets.length }) });
    if (!open.ok) {
      res.status(502).json({ error: `could not open batch: ${open.status} ${await open.text()}` });
      return;
    }
    // Resume: skip what the platform already has.
    const status = (await open.json()) as { received: string[] };
    const have = new Set(status.received);
    const todo = b.sheets.filter((s) => !have.has(s.sheetId));

    let uploaded = 0;
    let duplicates = 0;
    let broken: string | null = null;
    const results: Record<string, number> = {};
    const limit = b.breakAfter ?? Infinity;

    const uploadOne = async (s: z.infer<typeof sheetSchema>, truncate: boolean) => {
      let svg = drawSheet(s);
      if (s.corrupt) svg = svg.slice(0, Math.floor(svg.length / 3)); // a damaged scan, uploaded intact
      const body = Buffer.from(svg);
      const sha = createHash('sha256').update(body).digest('hex');
      const sent = truncate ? body.subarray(0, Math.floor(body.length / 2)) : body;
      const resp = await fetch(`${api}/sheets/${s.sheetId}`, {
        method: 'PUT',
        headers: { ...auth, 'content-type': 'image/svg+xml', 'x-content-sha256': sha },
        body: sent,
      });
      results[resp.status] = (results[resp.status] ?? 0) + 1;
      if (resp.ok) {
        const out = (await resp.json()) as { result: string };
        if (out.result === 'duplicate') duplicates++;
        else uploaded++;
      }
    };

    let i = 0;
    const work = async () => {
      while (i < todo.length) {
        const idx = i++;
        if (idx >= limit) {
          if (idx === limit && !broken) {
            broken = todo[idx].sheetId;
            await uploadOne(todo[idx], true); // the connection dies mid-sheet
          }
          return;
        }
        await uploadOne(todo[idx], false);
      }
    };
    await Promise.all(Array.from({ length: b.concurrency }, work));
    res.json({ batchRef: b.batchRef, alreadyThere: have.size, attempted: todo.length, uploaded, duplicates, brokenAt: broken, httpStatuses: results });
  });

  // Attendance from a centre, which may be hours late and out of order.
  r.post('/attendance', async (req, res) => {
    const b = z.object({ hubId: z.string(), centreCode: z.string(), shift: z.number().int(), records: z.array(z.any()) }).parse(req.body);
    const token = await hubToken(b.hubId);
    const resp = await fetch(`${config.platformUrl}/api/exam/attendance`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ centreCode: b.centreCode, shift: b.shift, records: b.records }),
    });
    res.status(resp.status).json(await resp.json());
  });
  return r;
}

// ---------------------------------------------------------------------------

// Mountable app: on its own (SERVICE=simulators) or under /sim in the
// single-process deployment (EMBED_SIMULATORS=1).
export function createSimulatorApp() {
  const app = express();
  app.use(
    express.json({
      limit: '50mb',
      verify: (req, _res, buf) => {
        (req as express.Request).rawBody = buf.toString('utf8');
      },
    }),
  );
  app.get('/', (_req, res) => {
    res.json({ simulators: ['gateway', 'sms', 'whatsapp', 'departments', 'hub'], config: state.cfg });
  });
  app.get('/healthz', (_req, res) => {
    res.json({ ok: true });
  });
  app.get('/sim/config', (_req, res) => {
    res.json(state.cfg);
  });
  app.post('/sim/config', (req, res) => {
    merge(state.cfg, req.body);
    if (req.body?.sms?.seed !== undefined) state.smsRng = rng(state.cfg.sms.seed);
    if (req.body?.whatsapp?.seed !== undefined) state.waRng = rng(state.cfg.whatsapp.seed);
    logger.info({ cfg: state.cfg }, 'simulator config changed');
    res.json(state.cfg);
  });
  app.post('/sim/reset', (_req, res) => {
    state = freshState();
    hubTokens.clear();
    res.json({ ok: true, config: state.cfg as SimConfig });
  });
  app.use('/gateway', gatewayRouter());
  app.use('/sms', vendorRouter('sms'));
  app.use('/whatsapp', vendorRouter('whatsapp'));
  app.use('/departments', departmentRouter());
  app.use('/hub', hubRouter());
  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    logger.error({ err }, 'simulator error');
    res.status(err instanceof z.ZodError ? 400 : 500).json({ error: String((err as Error).message ?? err) });
  });
  return app;
}

export async function start() {
  const port = Number(process.env.PORT ?? 4000);
  createSimulatorApp().listen(port, () => logger.info({ port }, 'simulators listening'));
}
