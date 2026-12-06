import { api } from '../../api';
import { useLoad } from '../../hooks';
import { Card, Stats } from '../../ui';

const safe = <T,>(p: Promise<T>) => p.catch(() => null);

export default function Overview() {
  const d = useLoad(async () => {
    const [applicants, exam, evaluation, query] = await Promise.all([
      safe(api.get('/applicant/admin/stats')),
      safe(api.get('/exam/admin/summary')),
      safe(api.get('/evaluation/admin/summary')),
      safe(api.get('/query/admin/overview')),
    ]);
    return { applicants, exam, evaluation, query };
  }, [], 5000);
  const { applicants: a, exam: e, evaluation: v, query: q } = d.data ?? ({} as any);
  const n = (x: unknown) => (typeof x === 'number' ? x.toLocaleString('en-IN') : '—');
  return (
    <div className="stack">
      <Card title="Applications">
        <Stats items={[
          { label: 'Applicants', value: n(a ? Object.values(a as Record<string, number>).reduce((x, y) => x + y, 0) : null) },
          { label: 'Fee paid', value: n(a?.paid) },
          { label: 'Fee waived', value: n(a?.waived) },
          { label: 'Fee pending', value: n(a?.pending) },
        ]} />
      </Card>
      <Card title="Seats and admit cards">
        <Stats items={[
          { label: 'Eligible', value: n(e?.eligible) },
          { label: 'Seated', value: n(e?.allocated) },
          { label: 'Unplaced', value: n(e?.unplaced) },
          { label: 'Active centres', value: n(e?.active_centres) },
          { label: 'Cards ready', value: n(e?.cards_ready) },
          { label: 'Cards queued', value: n(e?.cards_queued) },
        ]} />
      </Card>
      <Card title="Answer sheets">
        <Stats items={Object.entries(v?.sheets ?? {}).map(([k, val]) => ({ label: k.replace(/_/g, ' '), value: n(val) }))} />
      </Card>
      <Card title="Read side (what candidates see)">
        <Stats items={[
          { label: 'Candidates', value: n(q?.candidates) },
          { label: 'With seat', value: n(q?.seated) },
          { label: 'Cards downloadable', value: n(q?.cards_ready) },
          { label: 'Result revisions', value: n(q?.revisions?.length) },
          { label: 'Events applied', value: n(q?.events_seen) },
        ]} />
      </Card>
    </div>
  );
}
