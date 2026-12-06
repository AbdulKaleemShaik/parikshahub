import { useState } from 'react';
import { api } from '../../api';
import { useAction, useLoad } from '../../hooks';
import { Card, Message, Status, Table } from '../../ui';

// Answers are typed as 150 letters (A-D). Several accepted answers for one
// question: list them in "Extra accepted" as 12=A/C. Dropped questions by number.
function parseKey(letters: string, extra: string, dropped: string) {
  const clean = letters.toUpperCase().replace(/[^ABCD]/g, '');
  if (clean.length !== 150) throw new Error(`Need exactly 150 answers (A-D); got ${clean.length}`);
  const drop = new Set(dropped.split(/[,\s]+/).filter(Boolean).map(Number));
  const multi = new Map(
    extra
      .split(/[,\s]+/)
      .filter(Boolean)
      .map((p) => {
        const [q, opts] = p.split('=');
        return [Number(q), opts.toUpperCase().split('/')] as const;
      }),
  );
  return [...clean].map((c, i) => {
    const q = i + 1;
    return drop.has(q) ? { q, correct: [], dropped: true } : { q, correct: multi.get(q) ?? [c], dropped: false };
  });
}

export default function Keys() {
  const keys = useLoad(() => api.get('/evaluation/keys'), [], 5000);
  const runs = useLoad(() => api.get('/evaluation/score-runs'), [], 3000);
  const objections = useLoad(() => api.get('/evaluation/objections/summary'), [], 10_000);
  const { busy, message, run } = useAction();
  const [form, setForm] = useState({ shift: '1', stage: 'provisional', letters: '', extra: '', dropped: '', reason: '' });
  const set = (k: string, v: string) => setForm((f) => ({ ...f, [k]: v }));

  const loadLatest = (shift: string) =>
    run(async () => {
      const mine = (keys.data ?? []).filter((k: any) => String(k.shift) === shift);
      if (!mine.length) return 'No key for this shift yet.';
      const k = await api.get(`/evaluation/keys/${mine[mine.length - 1].id}`);
      set('letters', k.items.map((i: any) => i.correct[0] ?? 'A').join(''));
      set('dropped', k.items.filter((i: any) => i.dropped).map((i: any) => i.q).join(', '));
      set('extra', k.items.filter((i: any) => i.correct.length > 1).map((i: any) => `${i.q}=${i.correct.join('/')}`).join(', '));
      return `Loaded version ${k.version} (${k.stage}) to edit.`;
    });

  return (
    <div className="stack">
      <Card title="Publish an answer key">
        <p className="muted">
          Publishing a key scores every sheet of that shift against it in the background. A final key also decides objections
          (upheld ones are refunded). Results only ever use final keys.
        </p>
        <form
          className="form two-col"
          onSubmit={(e) => {
            e.preventDefault();
            void run(async () => {
              const items = parseKey(form.letters, form.extra, form.dropped);
              const r = await api.post('/evaluation/keys', { shift: Number(form.shift), stage: form.stage, items, reason: form.reason });
              await keys.reload();
              return `Published shift ${form.shift} ${form.stage} key v${r.version}; scoring ${r.sheetsToScore} sheets${r.objectionsDecided ? `, ${r.objectionsDecided} objections decided` : ''}.`;
            });
          }}
        >
          <label>Shift<select value={form.shift} onChange={(e) => set('shift', e.target.value)}><option>1</option><option>2</option><option>3</option></select></label>
          <label>Stage<select value={form.stage} onChange={(e) => set('stage', e.target.value)}><option value="provisional">provisional</option><option value="final">final</option></select></label>
          <label className="full">
            150 answers (A-D), in order <button type="button" className="small" onClick={() => void loadLatest(form.shift)}>Load latest for this shift</button>
            <textarea rows={3} value={form.letters} onChange={(e) => set('letters', e.target.value)} placeholder="ABCDDCBA…" className="mono" />
          </label>
          <label>Extra accepted answers<input value={form.extra} onChange={(e) => set('extra', e.target.value)} placeholder="12=A/C, 40=B/D" /></label>
          <label>Dropped questions<input value={form.dropped} onChange={(e) => set('dropped', e.target.value)} placeholder="40, 77" /></label>
          <label className="full">Reason (shown to candidates)<input value={form.reason} onChange={(e) => set('reason', e.target.value)} required minLength={3} placeholder="Final key after objections" /></label>
          <div className="full"><button className="primary" disabled={busy}>Publish key</button></div>
        </form>
        <Message message={message} />
      </Card>
      <Card title="Published keys">
        <Table rows={keys.data} columns={[{ key: 'shift', label: 'Shift' }, { key: 'version', label: 'Version' }, { key: 'stage', label: 'Stage', render: (k) => <Status value={k.stage} /> }, { key: 'reason', label: 'Reason' }, { key: 'createdAt', label: 'Published' }]} />
      </Card>
      <Card title="Scoring runs">
        <Table
          rows={runs.data}
          columns={[
            { key: 'id', label: 'Run', render: (r) => <code>{r.id.slice(0, 8)}</code> },
            { key: 'shift', label: 'Shift' },
            { key: 'keyId', label: 'Key' },
            { key: 'status', label: 'Status', render: (r) => <Status value={r.status} /> },
            { key: 'doneChunks', label: 'Chunks done', render: (r) => `${r.doneChunks} / ${r.totalChunks}` },
            { key: 'createdAt', label: 'Started' },
          ]}
        />
      </Card>
      <Card title="Objections by question">
        <Table rows={objections.data} empty="No objections." columns={[{ key: 'shift', label: 'Shift' }, { key: 'question_no', label: 'Question' }, { key: 'status', label: 'Status', render: (o) => <Status value={o.status} /> }, { key: 'n', label: 'Count' }]} />
      </Card>
    </div>
  );
}
