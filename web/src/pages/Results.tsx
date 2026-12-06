import { useState } from 'react';
import { api } from '../api';
import { useAction, useLoad } from '../hooks';
import { Card, dateTime, Message, Notice } from '../ui';
import { ResultView } from './ResultView';

export default function Results() {
  const status = useLoad(() => api.get('/query/results-status'), [], 10_000);
  const [regNo, setRegNo] = useState('');
  const [dob, setDob] = useState('');
  const [result, setResult] = useState<any>(null);
  const { busy, message, run } = useAction();

  return (
    <div className="stack">
      <Card title="Check your result">
        {status.data && !status.data.published.length && (
          <Notice>{status.data.next ? `Results will be published at ${dateTime(status.data.next.publishAt)}.` : 'Results have not been announced yet.'}</Notice>
        )}
        <form
          className="form inline"
          onSubmit={(e) => {
            e.preventDefault();
            void run(async () => {
              setResult(null);
              setResult(await api.get(`/query/results/${encodeURIComponent(regNo.trim())}?dob=${dob}`));
            });
          }}
        >
          <label>
            Registration number
            <input value={regNo} onChange={(e) => setRegNo(e.target.value)} placeholder="SSRB26xxxxxxx" required />
          </label>
          <label>
            Date of birth
            <input type="date" value={dob} onChange={(e) => setDob(e.target.value)} required />
          </label>
          <button className="primary" disabled={busy}>{busy ? 'Looking up…' : 'Show result'}</button>
        </form>
        <Message message={message} />
      </Card>
      {result && <ResultView data={result} />}
    </div>
  );
}
