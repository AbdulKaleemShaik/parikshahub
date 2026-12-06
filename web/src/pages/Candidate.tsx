import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { districtName, FEES, SHIFTS } from '../../../src/common/reference';
import { api, ApiError, fetchBlobUrl } from '../api';
import { useAction, useLoad } from '../hooks';
import { Card, dateTime, Loading, Message, Notice, Status, Table } from '../ui';
import { ResultView } from './ResultView';

export default function Candidate() {
  const me = useLoad(() => api.get('/applicant/me'));
  if (!me.data) return <Loading error={me.error} loading={me.loading} />;
  const a = me.data;
  return (
    <div className="stack">
      <h1>
        {a.name} <small className="muted">{a.regNo}</small>
      </h1>
      <MyResult />
      <div className="grid-2">
        <Application a={a} />
        <Fee a={a} onPaid={me.reload} />
      </div>
      <div className="grid-2">
        <AdmitCard />
        <Photo version={a.photoVersion} onChange={me.reload} />
      </div>
      <Responses />
    </div>
  );
}

function Application({ a }: { a: any }) {
  return (
    <Card title="Application">
      <dl className="facts">
        <dt>Date of birth</dt>
        <dd>{a.dob}</dd>
        <dt>Mobile</dt>
        <dd>{a.phone}</dd>
        <dt>Districts</dt>
        <dd>{a.districtPrefs.map(districtName).join(' → ')}</dd>
        <dt>Accessibility</dt>
        <dd>{[a.needsGroundFloor && 'ground-floor seat', a.needsScribe && 'scribe'].filter(Boolean).join(', ') || 'none'}</dd>
        <dt>Submitted</dt>
        <dd>{dateTime(a.submittedAt)}</dd>
      </dl>
    </Card>
  );
}

function Fee({ a, onPaid }: { a: any; onPaid: () => void }) {
  const pay = useLoad(() => api.get('/payment/me'), [], 5000);
  const { busy, message, run } = useAction();
  const [params] = useSearchParams();
  const examPayments = (pay.data?.payments ?? []).filter((p: any) => p.purpose === 'exam_fee');
  const paid = a.feeStatus !== 'pending' || examPayments.some((p: any) => p.status === 'captured');

  useEffect(() => {
    if (paid && a.feeStatus === 'pending') onPaid();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paid]);

  return (
    <Card title="Exam fee">
      <p>
        Status: <Status value={paid ? (a.feeStatus === 'waived' ? 'waived' : 'paid') : 'pending'} />
        {a.feeStatus === 'waived' && <span className="muted"> ({a.waiverCategory.replace('_', ' ')})</span>}
      </p>
      {params.get('paid') && !paid && <Notice>Waiting for the bank to confirm your payment. This page updates by itself.</Notice>}
      {!paid && (
        <button
          className="primary"
          disabled={busy}
          onClick={() =>
            run(async () => {
              const order = await api.post('/payment/fee/order');
              if (order.checkoutUrl) {
                window.location.href = order.checkoutUrl;
                return;
              }
              return order.message;
            })
          }
        >
          Pay Rs {FEES.examFee}
        </button>
      )}
      <Message message={message} />
      {examPayments.length > 0 && (
        <Table
          rows={examPayments}
          columns={[
            { key: 'createdAt', label: 'Started' },
            { key: 'amount', label: 'Rs' },
            { key: 'status', label: 'Status', render: (p) => <Status value={p.status} /> },
            {
              key: 'check',
              label: '',
              render: (p) =>
                ['created', 'pending'].includes(p.status) && (
                  <button className="small" onClick={() => run(async () => { await api.post(`/payment/payments/${p.paymentId}/check`); await pay.reload(); return 'Checked with the bank.'; })}>
                    I paid, check again
                  </button>
                ),
            },
          ]}
        />
      )}
      {pay.data?.refunds?.length > 0 && <Notice kind="ok">Refunds: {pay.data.refunds.map((r: any) => `Rs ${r.amount} (${r.status}, ${r.reason})`).join('; ')}</Notice>}
    </Card>
  );
}

function Photo({ version, onChange }: { version: number; onChange: () => void }) {
  const [url, setUrl] = useState<string | null>(null);
  const { busy, message, run } = useAction();
  useEffect(() => {
    if (version > 0) fetchBlobUrl('/applicant/me/photo').then(setUrl).catch(() => setUrl(null));
  }, [version]);
  return (
    <Card title="Photo">
      {url ? <img className="photo" src={url} alt="Your photo" /> : <p className="muted">No photo uploaded yet.</p>}
      <label className="file">
        {version > 0 ? 'Replace photo' : 'Upload photo'} (JPEG or PNG, up to 500 KB)
        <input
          type="file"
          accept="image/jpeg,image/png"
          disabled={busy}
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) void run(async () => { await api.upload('/applicant/me/photo', f); onChange(); return 'Photo saved. If your admit card was already issued, a new one is being made.'; });
          }}
        />
      </label>
      <Message message={message} />
    </Card>
  );
}

function AdmitCard() {
  const card = useLoad(() => api.get('/query/me/admit-card'), [], 5000);
  const { message, run } = useAction();
  const c = card.data;
  const shift = SHIFTS.find((s) => s.id === c?.shift);
  return (
    <Card title="Admit card">
      <Loading error={card.error} loading={card.loading && !c} />
      {c && (
        <>
          <p>
            <Status value={c.status} /> {c.message}
          </p>
          {c.progress && (
            <div className="progress">
              <div style={{ width: `${Math.round((100 * c.progress.issued) / Math.max(1, c.progress.total))}%` }} />
              <span>{c.progress.issued.toLocaleString('en-IN')} of {c.progress.total.toLocaleString('en-IN')} cards generated</span>
            </div>
          )}
          {c.centre && (
            <dl className="facts">
              <dt>Centre</dt>
              <dd>{c.centre.name} ({c.centre.code}), {districtName(c.centre.district)}</dd>
              <dt>Shift</dt>
              <dd>{shift?.label ?? c.shift} ({shift?.date})</dd>
              <dt>Seat</dt>
              <dd>{c.seatNo}</dd>
            </dl>
          )}
          {c.status === 'ready' && (
            <button className="primary" onClick={() => run(async () => { window.open(await fetchBlobUrl('/query/me/admit-card/download'), '_blank'); })}>
              Download admit card (PDF)
            </button>
          )}
          <Message message={message} />
        </>
      )}
    </Card>
  );
}

function Responses() {
  const resp = useLoad(async () => {
    try {
      return await api.get('/evaluation/me/responses');
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) return null;
      throw e;
    }
  });
  const objections = useLoad(() => api.get('/evaluation/me/objections'), [], 5000);
  const [sheetUrl, setSheetUrl] = useState<string | null>(null);
  const [q, setQ] = useState(1);
  const [ans, setAns] = useState('A');
  const { busy, message, run } = useAction();
  const r = resp.data;
  if (!r) return null;

  const keyFor = (n: number) => r.provisionalKey?.items.find((i: any) => i.q === n);
  const objectAndPay = () =>
    run(async () => {
      const o = await api.post('/evaluation/objections', { questionNo: q, claimedAnswer: ans });
      // Payment learns about the objection through an event: retry briefly.
      for (let i = 0; i < 10; i++) {
        try {
          const order = await api.post(`/payment/objections/${o.objectionId}/order`);
          if (order.checkoutUrl) window.location.href = order.checkoutUrl;
          return order.message;
        } catch (e) {
          if (!(e instanceof ApiError && e.code === 'not_ready')) throw e;
          await new Promise((res) => setTimeout(res, 700));
        }
      }
      await objections.reload();
      return 'Objection recorded. Pay the fee from the list below.';
    });

  return (
    <Card title={`Your answer sheet (shift ${r.shift})`} actions={<button className="small" onClick={async () => setSheetUrl(await fetchBlobUrl('/evaluation/me/sheet-image'))}>View scanned sheet</button>}>
      {sheetUrl && <img className="sheet" src={sheetUrl} alt="Your scanned answer sheet" />}
      {!r.provisionalKey ? (
        <p className="muted">The provisional answer key has not been published yet.</p>
      ) : (
        <>
          <p className="muted">Provisional key version {r.provisionalKey.version}. Green: matches the key. Red: does not.</p>
          <div className="answers">
            {r.answers.map((a: string | null, i: number) => {
              const k = keyFor(i + 1);
              const ok = a && k && !k.dropped && k.correct.includes(a);
              return (
                <div key={i} className={`ans ${!a ? 'blank' : ok ? 'right' : 'wrong'}`} title={`Q${i + 1}: you ${a ?? '—'}, key ${k?.dropped ? 'dropped' : k?.correct.join('/')}`}>
                  <span>{i + 1}</span>
                  {a ?? '·'}
                </div>
              );
            })}
          </div>
          {r.objectionsOpen ? (
            <>
          <h3>Object to a question</h3>
          <p className="muted">Rs {FEES.objectionPerQuestion} per question, refunded if your objection is upheld when the final key is published.</p>
          <div className="form inline">
            <label>
              Question
              <input type="number" min={1} max={150} value={q} onChange={(e) => setQ(Number(e.target.value))} />
            </label>
            <label>
              Correct answer should be
              <select value={ans} onChange={(e) => setAns(e.target.value)}>
                {['A', 'B', 'C', 'D'].map((o) => <option key={o}>{o}</option>)}
              </select>
            </label>
            <button className="primary" disabled={busy} onClick={objectAndPay}>Object and pay</button>
          </div>
          <Message message={message} />
            </>
          ) : (
            <p className="muted">The final answer key is published; the objection window has closed.</p>
          )}
        </>
      )}
      <Table
        rows={objections.data}
        empty="No objections filed."
        columns={[
          { key: 'questionNo', label: 'Question' },
          { key: 'claimedAnswer', label: 'Claimed' },
          { key: 'status', label: 'Status', render: (o) => <Status value={o.status} /> },
          { key: 'decisionReason', label: 'Decision' },
          {
            key: 'pay',
            label: '',
            render: (o) =>
              o.status === 'awaiting_payment' && (
                <button className="small" onClick={() => run(async () => { const order = await api.post(`/payment/objections/${o.id}/order`); if (order.checkoutUrl) window.location.href = order.checkoutUrl; return order.message; })}>
                  Pay Rs {FEES.objectionPerQuestion}
                </button>
              ),
          },
        ]}
      />
    </Card>
  );
}

function MyResult() {
  const res = useLoad(async () => {
    try {
      return await api.get('/query/me/result');
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) return null;
      throw e;
    }
  }, [], 15_000);
  if (!res.data) return null;
  return <ResultView data={res.data} />;
}
