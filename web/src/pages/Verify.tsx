import { useParams } from 'react-router-dom';
import { api } from '../api';
import { useLoad } from '../hooks';
import { Card, Loading } from '../ui';

// Opened by scanning the admit card's QR code at the centre gate.
export default function Verify() {
  const { cardId } = useParams();
  const { data, error, loading } = useLoad(() => api.get(`/query/verify/${cardId}`), [cardId], 30_000);
  return (
    <Card title="Admit card check">
      <Loading error={error} loading={loading && !data} />
      {data && (
        <div className={`verify ${data.valid ? 'ok' : 'bad'}`}>
          <div className="verify-status">{data.valid ? '✓ VALID' : '✗ NOT VALID'}</div>
          <p>Registration number <strong>{data.regNo}</strong></p>
          {data.valid ? (
            <p>Centre: {data.centre} · Shift {data.shift}</p>
          ) : (
            <p>{data.reason ?? 'This card has been replaced.'} Do not admit with this card; ask the candidate for the new one.</p>
          )}
        </div>
      )}
    </Card>
  );
}
