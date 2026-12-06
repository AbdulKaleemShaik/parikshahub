import { useState } from 'react';
import { api, fetchBlobUrl } from '../../api';
import { useAction, useLoad } from '../../hooks';
import { Card, Message, Notice, Stats } from '../../ui';

// Sheets the machine would not decide on: a person looks at the scan and
// types what they see. Claims are leased, so two reviewers never get the same sheet.
export default function Review() {
  const stats = useLoad(() => api.get('/evaluation/review/stats'), [], 5000);
  const [item, setItem] = useState<any>(null);
  const [image, setImage] = useState<string | null>(null);
  const [regNo, setRegNo] = useState('');
  const [answers, setAnswers] = useState<string[]>([]);
  const { busy, message, run } = useAction();

  const claim = () =>
    run(async () => {
      const next = await api.post('/evaluation/review/claim');
      if (!next) {
        setItem(null);
        return 'The review queue is empty.';
      }
      setItem(next);
      setRegNo(next.regNo ?? '');
      setAnswers((next.answers ?? Array(150).fill(null)).map((a: string | null) => a ?? ''));
      setImage(await fetchBlobUrl(`/evaluation/review/sheets/${next.id}/image`));
    });

  return (
    <div className="stack">
      <Card title="Answer sheets" actions={<button className="primary" disabled={busy} onClick={claim}>Review next sheet</button>}>
        <Stats items={Object.entries(stats.data ?? {}).map(([k, v]) => ({ label: k.replace(/_/g, ' '), value: v as number }))} />
        <Message message={message} />
      </Card>
      {item && (
        <Card title={`Sheet ${item.id} from ${item.hubId}`}>
          <Notice kind="warn">Why it is here: {item.issue}</Notice>
          <div className="review">
            {image && <img className="sheet" src={image} alt="Scanned sheet" />}
            <form
              className="form"
              onSubmit={(e) => {
                e.preventDefault();
                void run(async () => {
                  const r = await api.post(`/evaluation/review/sheets/${item.id}`, { regNo: regNo.trim().toUpperCase(), answers: answers.map((a) => a.trim().toUpperCase() || null) });
                  setItem(null);
                  setImage(null);
                  await stats.reload();
                  return `Saved: ${r.status}.`;
                });
              }}
            >
              <label>Registration number<input value={regNo} onChange={(e) => setRegNo(e.target.value)} required /></label>
              <p className="muted">Answers as read (blank = not marked; two letters = two bubbles filled).</p>
              <div className="answer-grid">
                {answers.map((a, i) => (
                  <label key={i}>
                    <span>{i + 1}</span>
                    <input value={a} maxLength={4} onChange={(e) => setAnswers(answers.map((x, j) => (j === i ? e.target.value : x)))} />
                  </label>
                ))}
              </div>
              <button className="primary" disabled={busy}>Confirm sheet</button>
            </form>
          </div>
        </Card>
      )}
    </div>
  );
}
