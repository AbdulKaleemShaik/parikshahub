import { useState } from 'react';
import { api } from '../../api';
import { useAction, useLoad } from '../../hooks';
import { Badge, Card, dateTime, Message, Status, Table } from '../../ui';

const SERVICES = ['applicant', 'payment', 'exam', 'evaluation', 'query', 'notification'];

export default function System() {
  const inv = useLoad(() => Promise.all(SERVICES.filter((s) => s !== 'applicant').map((s) => api.get(`/${s}/ops/invariants`).catch((e) => ({ service: s, ok: false, results: [{ id: 'unreachable', description: e.message, ok: false }] })))), [], 10_000);
  const queues = useLoad(async () => {
    const all = await Promise.all(SERVICES.map((s) => api.get(`/${s}/ops/queues`).then((q) => ({ service: s, q })).catch(() => ({ service: s, q: {} }))));
    return all.flatMap(({ service, q }) => Object.entries(q as Record<string, any>).map(([name, c]) => ({ service, name, ...c })));
  }, [], 3000);
  const alerts = useLoad(() => api.get('/query/admin/alerts'), [], 5000);
  const clock = useLoad(() => api.get('/query/clock'), [], 1000);
  const notifications = useLoad(() => api.get('/notification/admin/summary'), [], 5000);
  const [at, setAt] = useState('');
  const { busy, message, run } = useAction();

  return (
    <div className="stack">
      <Card title="Invariants">
        {inv.data?.flatMap((s: any) => s.results.map((r: any) => ({ service: s.service, ...r }))).length ? (
          <Table
            rows={inv.data!.flatMap((s: any) => s.results.map((r: any) => ({ service: s.service, ...r })))}
            columns={[
              { key: 'ok', label: '', render: (r) => (r.ok ? <Badge tone="green">holds</Badge> : <Badge tone="red">broken</Badge>) },
              { key: 'id', label: 'Invariant' },
              { key: 'description', label: 'Meaning' },
              { key: 'service', label: 'Checked by' },
            ]}
          />
        ) : <p className="muted">Loading…</p>}
      </Card>
      <Card title="Queues">
        <Table
          rows={queues.data}
          columns={[
            { key: 'name', label: 'Queue' },
            { key: 'waiting', label: 'Waiting' },
            { key: 'active', label: 'Active' },
            { key: 'delayed', label: 'Retrying' },
            { key: 'failed', label: 'Failed' },
            {
              key: 'redrive',
              label: '',
              render: (q) =>
                q.name.endsWith('.dlq') && q.waiting > 0 && (
                  <button className="small" onClick={() => run(async () => { const r = await api.post(`/${q.service}/ops/dlq/${q.name.replace(/\.dlq$/, '')}/redrive`); await queues.reload(); return `${r.redriven} jobs sent back to ${q.name.replace(/\.dlq$/, '')}.`; })}>
                    Redrive
                  </button>
                ),
            },
          ]}
        />
        <Message message={message} />
      </Card>
      <Card title="Notifications">
        <Table rows={notifications.data?.messages} empty="No messages." columns={[{ key: 'kind', label: 'About' }, { key: 'channel', label: 'Channel' }, { key: 'status', label: 'Status', render: (m) => <Status value={m.status} /> }, { key: 'n', label: 'Count' }]} />
        <Table rows={notifications.data?.departments} empty="No department deliveries." columns={[{ key: 'status', label: 'Department pushes', render: (m) => <Status value={m.status} /> }, { key: 'n', label: 'Count' }, { key: 'max_attempts', label: 'Most attempts' }]} />
      </Card>
      <Card title="Alerts">
        <Table rows={alerts.data} empty="No alerts." columns={[{ key: 'at', label: 'When' }, { key: 'severity', label: 'Severity', render: (a) => <Status value={a.severity === 'critical' ? 'failed' : 'pending'} /> }, { key: 'source', label: 'Source' }, { key: 'message', label: 'Message' }]} />
      </Card>
      <Card title={`System clock: ${dateTime(clock.data?.now)}`}>
        <p className="muted">Test and demo only (disabled in production): move the clock to see scheduled publication, receipt timeouts and retries happen.</p>
        <div className="form inline">
          <label>Set to (IST)<input type="datetime-local" value={at} onChange={(e) => setAt(e.target.value)} /></label>
          <button disabled={busy || !at} onClick={() => run(async () => { await api.post('/query/clock', { at: new Date(`${at}:00+05:30`).toISOString() }); return 'Clock moved.'; })}>Set</button>
          <button disabled={busy} onClick={() => run(async () => { await api.post('/query/clock', { advanceMs: 3600_000 }); return 'Advanced one hour.'; })}>+1 hour</button>
          <button disabled={busy} onClick={() => run(async () => { await api.post('/query/clock', { reset: true }); return 'Back to real time.'; })}>Reset</button>
          <button disabled={busy} onClick={() => run(async () => { const r = await api.post('/query/admin/rebuild'); return `Read models rebuilt from ${r.replayed} events.`; })}>Rebuild read models</button>
        </div>
      </Card>
    </div>
  );
}
