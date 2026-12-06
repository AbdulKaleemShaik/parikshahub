import { useState } from 'react';
import { api } from '../../api';
import { useAction, useLoad } from '../../hooks';
import { Badge, Card, Message, Notice, Status, Table } from '../../ui';

// The publication minute must be a whole minute at least a minute ahead, in IST.
function defaultMinute() {
  const t = new Date(Math.ceil(Date.now() / 60_000) * 60_000 + 5 * 60_000);
  const ist = new Date(t.getTime() + 330 * 60_000);
  return ist.toISOString().slice(0, 16);
}

export default function ResultsAdmin() {
  const gate = useLoad(() => api.get('/evaluation/results/gate'), [], 5000);
  const revisions = useLoad(() => api.get('/evaluation/results/revisions'), [], 5000);
  const [form, setForm] = useState({ at: defaultMinute(), reason: 'Final result' });
  const [merit, setMerit] = useState<any>(null);
  const { busy, message, run } = useAction();

  return (
    <div className="stack">
      <Card title="Ready to publish?">
        {gate.data?.ok ? <Notice kind="ok">All checks pass.</Notice> : <Notice kind="warn">Not yet:<ul>{gate.data?.issues.map((i: string) => <li key={i}>{i}</li>)}</ul></Notice>}
        <p className="muted">Final keys: {Object.entries(gate.data?.finalKeys ?? {}).map(([s, v]) => `shift ${s} v${v}`).join(', ') || 'none'}</p>
      </Card>
      <Card title="Prepare a result revision">
        <p className="muted">
          Computes marks, normalisation and the merit list now and stages them everywhere; nothing is visible until the chosen minute,
          when it appears for everyone at once and notifications go out. A later revision is a correction: only changed candidates
          and affected departments are told.
        </p>
        <form
          className="form inline"
          onSubmit={(e) => {
            e.preventDefault();
            void run(async () => {
              const publishAt = new Date(`${form.at}:00+05:30`).toISOString();
              const r = await api.post('/evaluation/results/prepare', { publishAt, reason: form.reason });
              return `Preparing (request ${r.requestId.slice(0, 8)}). It appears below when staged.`;
            });
          }}
        >
          <label>Publish at (IST)<input type="datetime-local" step={60} value={form.at} onChange={(e) => setForm({ ...form, at: e.target.value })} required /></label>
          <label className="grow">Reason<input value={form.reason} onChange={(e) => setForm({ ...form, reason: e.target.value })} minLength={3} required /></label>
          <button className="primary" disabled={busy}>Prepare</button>
        </form>
        <Message message={message} />
      </Card>
      <Card title="Revisions">
        <Table
          rows={revisions.data}
          columns={[
            { key: 'revisionNo', label: 'No.' },
            { key: 'publishAt', label: 'Publishes' },
            { key: 'live', label: '', render: (r) => (r.published ? <Badge tone="green">live</Badge> : <Status value="scheduled" />) },
            { key: 'reason', label: 'Reason' },
            { key: 'entryCount', label: 'Candidates' },
            { key: 'isCorrection', label: 'Correction' },
            { key: 'checksum', label: 'Checksum', render: (r) => <code>{r.checksum.slice(0, 12)}</code> },
            { key: 'view', label: '', render: (r) => <button className="small" onClick={() => run(async () => setMerit(await api.get(`/query/merit?revision=${r.revisionNo}&limit=200`)))}>Merit list</button> },
          ]}
        />
      </Card>
      {merit && (
        <Card title={`Merit list, revision ${merit.revisionNo} (top 200)`}>
          <Table rows={merit.rows} columns={[{ key: 'rank', label: 'Rank' }, { key: 'regNo', label: 'Registration no.' }, { key: 'normalised', label: 'Normalised' }, { key: 'selected', label: 'Selected' }, { key: 'departmentCode', label: 'Department' }]} />
        </Card>
      )}
    </div>
  );
}
