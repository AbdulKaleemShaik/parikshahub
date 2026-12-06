import { useState } from 'react';
import { districtName } from '../../../../src/common/reference';
import { api } from '../../api';
import { useAction, useLoad } from '../../hooks';
import { Card, Message, Status, Table } from '../../ui';

export default function Seats() {
  const runs = useLoad(() => api.get('/exam/admin/allocation/runs'), [], 3000);
  const progress = useLoad(() => api.get('/exam/admin/admit-cards/progress'), [], 3000);
  const centres = useLoad(() => api.get('/exam/admin/centres'), [], 10_000);
  const { busy, message, run } = useAction();
  const [cancel, setCancel] = useState({ code: '', reason: '' });
  const [lookup, setLookup] = useState({ centreCode: '', shift: '1' });
  const [seatList, setSeatList] = useState<any[] | null>(null);

  return (
    <div className="stack">
      <Card
        title="Seat allocation"
        actions={
          <>
            <button className="primary" disabled={busy} onClick={() => run(async () => { const r = await api.post('/exam/admin/allocation/run', { force: false }); await runs.reload(); return `Allocation run ${r.runId.slice(0, 8)} queued.`; })}>
              Run allocation
            </button>
            <button disabled={busy} onClick={() => confirm('Re-run even though admit cards may be out? Every changed seat gets a new card.') && run(async () => { await api.post('/exam/admin/allocation/run', { force: true }); await runs.reload(); return 'Forced re-run queued.'; })}>
              Force re-run
            </button>
          </>
        }
      >
        <p className="muted">Deterministic: running it again on the same applicants and centres gives the identical result (same checksum) and changes nothing.</p>
        <Message message={message} />
        <Table
          rows={runs.data}
          columns={[
            { key: 'createdAt', label: 'Started' },
            { key: 'status', label: 'Status', render: (r) => <Status value={r.status} /> },
            { key: 'candidateCount', label: 'Eligible' },
            { key: 'allocated', label: 'Seated' },
            { key: 'unallocated', label: 'Unplaced' },
            { key: 'checksum', label: 'Checksum', render: (r) => <code>{r.checksum?.slice(0, 12) ?? '—'}</code> },
            { key: 'note', label: 'Note' },
          ]}
        />
      </Card>

      <Card
        title="Admit cards"
        actions={
          <button className="primary" disabled={busy} onClick={() => run(async () => { const r = await api.post('/exam/admin/admit-cards/release'); await progress.reload(); return `Released: ${r.total.toLocaleString('en-IN')} cards in ${r.jobs} batches.`; })}>
            Release admit cards
          </button>
        }
      >
        <Table
          rows={progress.data?.runs}
          empty="Not released yet."
          columns={[
            { key: 'created_at', label: 'Released' },
            { key: 'total', label: 'Cards' },
            { key: 'ready', label: 'Ready' },
            { key: 'queued', label: 'In queue' },
          ]}
        />
        <Table
          rows={progress.data?.byStatus}
          columns={[
            { key: 'status', label: 'Card status', render: (r) => <Status value={r.status} /> },
            { key: 'reissue', label: 'Reissue' },
            { key: 'n', label: 'Count' },
          ]}
        />
      </Card>

      <Card title="Cancel a centre">
        <p className="muted">Its candidates are moved to free seats (same shift, same district first); nobody else moves. New admit cards are issued, old ones stop verifying, and each moved candidate gets one SMS.</p>
        <div className="form inline">
          <label>Centre code<input value={cancel.code} onChange={(e) => setCancel({ ...cancel, code: e.target.value.toUpperCase() })} placeholder="C0101" /></label>
          <label className="grow">Reason<input value={cancel.reason} onChange={(e) => setCancel({ ...cancel, reason: e.target.value })} placeholder="Building declared unsafe" /></label>
          <button
            className="danger"
            disabled={busy || !cancel.code || cancel.reason.length < 3}
            onClick={() =>
              confirm(`Cancel centre ${cancel.code}?`) &&
              run(async () => {
                const r = await api.post(`/exam/admin/centres/${cancel.code}/cancel`, { reason: cancel.reason });
                await centres.reload();
                return `${r.moved} moved, ${r.unplaced} could not be placed, ${r.cardsReissued} cards reissued.`;
              })
            }
          >
            Cancel centre
          </button>
        </div>
      </Card>

      <Card title="Seating list">
        <div className="form inline">
          <label>Centre<input value={lookup.centreCode} onChange={(e) => setLookup({ ...lookup, centreCode: e.target.value.toUpperCase() })} placeholder="C0101" /></label>
          <label>Shift<select value={lookup.shift} onChange={(e) => setLookup({ ...lookup, shift: e.target.value })}><option>1</option><option>2</option><option>3</option></select></label>
          <button onClick={() => run(async () => { setSeatList(await api.get(`/exam/admin/allocations?centreCode=${lookup.centreCode}&shift=${lookup.shift}&limit=2000`)); })}>Show</button>
        </div>
        {seatList && <Table rows={seatList} columns={[{ key: 'seatNo', label: 'Seat' }, { key: 'regNo', label: 'Registration no.' }, { key: 'version', label: 'Seat version' }]} />}
      </Card>

      <Card title={`Centres (${centres.data?.length ?? 0})`}>
        <Table
          rows={centres.data}
          columns={[
            { key: 'code', label: 'Code' },
            { key: 'name', label: 'Name' },
            { key: 'district', label: 'District', render: (c) => districtName(c.district) },
            { key: 'status', label: 'Status', render: (c) => <Status value={c.status} /> },
            { key: 'seats', label: 'Seats (3 shifts)' },
            { key: 'allocated', label: 'Seated' },
            { key: 'cancel_reason', label: 'Cancel reason' },
          ]}
        />
      </Card>
    </div>
  );
}
