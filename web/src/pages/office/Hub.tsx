import { useState } from 'react';
import { api } from '../../api';
import { useAction } from '../../hooks';
import { Card, Message, Stats, Table } from '../../ui';

// Scanning hubs upload with their own software (here: the hub simulator,
// POST /sim/hub/upload). This page shows what the platform has received.
export default function Hub() {
  const [ref, setRef] = useState('');
  const [batch, setBatch] = useState<any>(null);
  const { busy, message, run } = useAction();
  return (
    <div className="stack">
      <Card title="Batch status">
        <p className="muted">
          Uploads are resumable: the hub asks which sheets the platform already has and sends only the rest. Re-sending a sheet
          is harmless (same checksum = duplicate, ignored).
        </p>
        <form className="form inline" onSubmit={(e) => { e.preventDefault(); void run(async () => setBatch(await api.get(`/evaluation/scan/batches/${encodeURIComponent(ref)}`))); }}>
          <label className="grow">Batch reference<input value={ref} onChange={(e) => setRef(e.target.value)} placeholder="S1-0" required /></label>
          <button className="primary" disabled={busy}>Show</button>
        </form>
        <Message message={message} />
      </Card>
      {batch && (
        <Card title={`Batch ${batch.batchRef}`}>
          <Stats items={[{ label: 'Declared', value: batch.declaredCount }, { label: 'Received', value: batch.received.length }, { label: 'Missing', value: batch.missing ?? Math.max(0, batch.declaredCount - batch.received.length) }]} />
          <Table rows={batch.received.slice(0, 200).map((id: string) => ({ id }))} columns={[{ key: 'id', label: 'Sheets received (first 200)' }]} />
        </Card>
      )}
    </div>
  );
}
