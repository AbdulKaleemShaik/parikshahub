import { api, ApiError } from '../api';
import { useLoad } from '../hooks';
import { Badge, Card, dateTime, Loading, Notice, Table } from '../ui';

export default function Department() {
  const sel = useLoad(async () => {
    try {
      return await api.get('/query/departments/me/selection');
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) return null;
      throw e;
    }
  }, [], 30_000);
  if (sel.loading && !sel.data) return <Loading error={sel.error} loading />;
  if (!sel.data) return <Notice>No result has been published yet. Selections will appear here (and be pushed to your endpoint) at the publication minute.</Notice>;
  const d = sel.data;
  return (
    <div className="stack">
      <h1>Department {d.department}: selected candidates</h1>
      <Card title={`Revision ${d.revisionNo}, published ${dateTime(d.publishedAt)}`}>
        <p>{d.reason}</p>
        <Table
          rows={d.revisions}
          columns={[
            { key: 'revisionNo', label: 'Revision' },
            { key: 'publishedAt', label: 'Published' },
            { key: 'reason', label: 'Reason' },
            { key: 'affectedThisDepartment', label: 'Changed your list', render: (r) => (r.affectedThisDepartment ? <Badge tone="amber">yes</Badge> : 'no') },
          ]}
        />
      </Card>
      <Card title={`${d.selected.length} selected`}>
        <Table rows={d.selected} columns={[{ key: 'rank', label: 'Merit rank' }, { key: 'regNo', label: 'Registration no.' }, { key: 'normalised', label: 'Normalised marks' }]} />
      </Card>
    </div>
  );
}
