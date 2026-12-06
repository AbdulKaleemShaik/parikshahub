import { useState } from 'react';
import { districtName } from '../../../../src/common/reference';
import { api } from '../../api';
import { useAction } from '../../hooks';
import { Card, dateTime, Message, Notice, Status, Table } from '../../ui';

// "Where is my admit card / why did my marks change / did you message me?"
export default function Helpdesk() {
  const [q, setQ] = useState('');
  const [matches, setMatches] = useState<any[] | null>(null);
  const [c, setC] = useState<any>(null);
  const { busy, message, run } = useAction();

  const open = (regNo: string) =>
    run(async () => {
      const [view, exam, messages] = await Promise.all([
        api.get(`/query/helpdesk/candidates/${regNo}`),
        api.get(`/exam/admin/candidates/${regNo}`).catch(() => null),
        api.get(`/notification/helpdesk/${regNo}`).catch(() => []),
      ]);
      setC({ view, exam, messages });
    });

  return (
    <div className="stack">
      <Card title="Find a candidate">
        <form
          className="form inline"
          onSubmit={(e) => {
            e.preventDefault();
            void run(async () => {
              setC(null);
              const found = await api.get(`/applicant/admin/applicants?q=${encodeURIComponent(q.trim())}`);
              setMatches(found);
              if (found.length === 1) await open(found[0].regNo);
            });
          }}
        >
          <label className="grow">Registration number or name<input value={q} onChange={(e) => setQ(e.target.value)} minLength={4} required /></label>
          <button className="primary" disabled={busy}>Search</button>
        </form>
        <Message message={message} />
        {matches && matches.length > 1 && (
          <Table rows={matches} columns={[{ key: 'regNo', label: 'Reg. no.' }, { key: 'name', label: 'Name' }, { key: 'feeStatus', label: 'Fee', render: (m) => <Status value={m.feeStatus} /> }, { key: 'open', label: '', render: (m) => <button className="small" onClick={() => open(m.regNo)}>Open</button> }]} />
        )}
      </Card>
      {c && <CandidateFile c={c} />}
    </div>
  );
}

function CandidateFile({ c }: { c: any }) {
  const { view, exam, messages } = c;
  const card = view.admitCard;
  return (
    <>
      <Card title={`${view.name} (${view.regNo}), born ${view.dob}`}>
        {exam && !exam.eligible && <Notice kind="warn">Not eligible yet: exam fee not paid.</Notice>}
        {exam?.unplaced && <Notice kind="error">Could not be seated: {exam.unplaced.reason}</Notice>}
        <dl className="facts">
          <dt>Seat</dt>
          <dd>{card?.centreCode ? `${card.centreName} (${card.centreCode}), ${districtName(card.district)}, shift ${card.shift}, seat ${card.seatNo}` : 'not allocated'}</dd>
          <dt>Admit card</dt>
          <dd><Status value={card?.cardStatus} /> {card?.updatedAt && `updated ${dateTime(card.updatedAt)}`}</dd>
          <dt>Result</dt>
          <dd>{view.result?.result ? `Rank ${view.result.result.rank}, ${view.result.result.normalised} marks, revision ${view.result.revisionNo}` : 'not published / not ranked'}</dd>
        </dl>
      </Card>
      {exam?.history?.length > 0 && (
        <Card title="Seat history">
          <Table rows={exam.history} columns={[{ key: 'createdAt', label: 'When' }, { key: 'version', label: 'Version' }, { key: 'centreCode', label: 'Centre' }, { key: 'shift', label: 'Shift' }, { key: 'seatNo', label: 'Seat' }, { key: 'reason', label: 'Why' }]} />
        </Card>
      )}
      <Card title="Admit cards issued">
        <Table rows={view.cards} columns={[{ key: 'cardId', label: 'Card', render: (k) => <a href={`/verify/${k.cardId}`} target="_blank" rel="noreferrer"><code>{k.cardId.slice(0, 8)}</code></a> }, { key: 'status', label: 'Status', render: (k) => <Status value={k.status} /> }, { key: 'centreCode', label: 'Centre' }, { key: 'reason', label: 'Revoked because' }]} />
      </Card>
      <Card title="Messages sent">
        <Table rows={messages} empty="No messages." columns={[{ key: 'kind', label: 'About' }, { key: 'channel', label: 'Channel' }, { key: 'status', label: 'Status', render: (m) => <Status value={m.status} /> }, { key: 'attemptAt', label: 'Sent' }, { key: 'deliveredAt', label: 'Delivered' }]} />
      </Card>
      {view.result?.result?.keyChanges?.length > 0 && (
        <Card title="Why the marks changed (key revisions)">
          <Table rows={view.result.result.keyChanges} columns={[{ key: 'q', label: 'Q' }, { key: 'yourAnswer', label: 'Answer' }, { key: 'note', label: 'Change' }, { key: 'deltaMarks', label: 'Marks' }]} />
        </Card>
      )}
    </>
  );
}
