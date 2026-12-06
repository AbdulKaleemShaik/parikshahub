import { useState } from 'react';
import { api } from '../../api';
import { useAction, useLoad } from '../../hooks';
import { Card, Message, Status, Table } from '../../ui';

export default function Payments() {
  const summary = useLoad(() => api.get('/payment/admin/summary'), [], 5000);
  const { busy, message, run } = useAction();
  const [regNo, setRegNo] = useState('');
  const [detail, setDetail] = useState<any>(null);

  return (
    <div className="stack">
      <Card
        title="Payments"
        actions={
          <button disabled={busy} onClick={() => run(async () => { const r = await api.post('/payment/admin/reconcile'); await summary.reload(); return `Checked ${r.checked} open orders with the gateway; ${r.changed} changed.`; })}>
            Reconcile with gateway now
          </button>
        }
      >
        <p className="muted">Open orders are also checked automatically every 15 seconds. A second capture for the same fee is refunded automatically.</p>
        <Message message={message} />
        <Table rows={summary.data?.payments} columns={[{ key: 'purpose', label: 'Purpose' }, { key: 'status', label: 'Status', render: (r) => <Status value={r.status} /> }, { key: 'n', label: 'Count' }, { key: 'amount', label: 'Rs' }]} />
        <h3>Refunds</h3>
        <Table rows={summary.data?.refunds} empty="No refunds." columns={[{ key: 'status', label: 'Status', render: (r) => <Status value={r.status} /> }, { key: 'n', label: 'Count' }, { key: 'amount', label: 'Rs' }]} />
      </Card>
      <Card title="One candidate's payments">
        <form
          className="form inline"
          onSubmit={(e) => {
            e.preventDefault();
            void run(async () => {
              const [a] = await api.get(`/applicant/admin/applicants?q=${encodeURIComponent(regNo.trim())}`);
              if (!a) throw new Error('No such candidate');
              setDetail({ applicant: a, ...(await api.get(`/payment/admin/payments?applicantId=${a.applicantId}`)) });
            });
          }}
        >
          <label>Registration number<input value={regNo} onChange={(e) => setRegNo(e.target.value)} required /></label>
          <button>Look up</button>
        </form>
        {detail && (
          <>
            <p>{detail.applicant.name} ({detail.applicant.regNo})</p>
            <Table rows={detail.payments} columns={[{ key: 'purpose', label: 'Purpose' }, { key: 'amount', label: 'Rs' }, { key: 'status', label: 'Status', render: (p) => <Status value={p.status} /> }, { key: 'gatewayOrderId', label: 'Gateway order' }, { key: 'createdAt', label: 'Created' }, { key: 'capturedAt', label: 'Captured' }]} />
            <Table rows={detail.refunds} empty="No refunds." columns={[{ key: 'amount', label: 'Rs' }, { key: 'status', label: 'Status', render: (r) => <Status value={r.status} /> }, { key: 'reason', label: 'Reason' }, { key: 'createdAt', label: 'Created' }]} />
          </>
        )}
      </Card>
    </div>
  );
}
