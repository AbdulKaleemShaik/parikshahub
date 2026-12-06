import { Badge, Card, dateTime, Table } from '../ui';

// Shared by the public lookup and the candidate's own page.
export function ResultView({ data }: { data: any }) {
  const r = data.result;
  const corrected = data.history?.length > 1;
  return (
    <Card title={`Result: ${data.name ?? ''} (${data.regNo ?? r?.regNo ?? ''})`}>
      {!r ? (
        <p>You are not in the merit list (absent, or no sheet was scored for you). Revision {data.revisionNo}.</p>
      ) : (
        <>
          <div className="stats">
            <div className="stat"><div className="stat-value">{r.rank}</div><div className="stat-label">Rank</div></div>
            <div className="stat"><div className="stat-value">{r.normalised}</div><div className="stat-label">Normalised marks</div></div>
            <div className="stat"><div className="stat-value">{r.raw}</div><div className="stat-label">Raw marks (shift {r.shift})</div></div>
            <div className="stat">
              <div className="stat-value">{r.selected ? <Badge tone="green">Selected</Badge> : <Badge>Not selected</Badge>}</div>
              <div className="stat-label">{r.selected ? `Department ${r.departmentCode}` : 'Outcome'}</div>
            </div>
          </div>
          <p className="muted">
            Wrong answers: {r.wrong}. Revision {data.revisionNo}, published {dateTime(data.publishedAt)}.
            {r.previous && ` Before this revision: ${r.previous.normalised} marks, rank ${r.previous.rank}.`}
          </p>
          {r.keyChanges?.length > 0 && (
            <>
              <h3>Why your marks differ from the provisional key</h3>
              <Table
                rows={r.keyChanges}
                columns={[
                  { key: 'q', label: 'Question' },
                  { key: 'yourAnswer', label: 'Your answer' },
                  { key: 'note', label: 'What changed' },
                  { key: 'deltaMarks', label: 'Marks', render: (c) => (c.deltaMarks > 0 ? `+${c.deltaMarks}` : c.deltaMarks) },
                ]}
              />
            </>
          )}
          {data.normalisation && (
            <details>
              <summary>How normalisation works</summary>
              <p>
                Each shift's paper was different, so marks are put on one scale: (your marks − your shift's mean) ÷ your shift's
                standard deviation × overall standard deviation + overall mean, rounded to 2 decimals.
              </p>
              <Table
                rows={Object.entries(data.normalisation.shifts).map(([s, v]: any) => ({ shift: s, ...v }))}
                columns={[
                  { key: 'shift', label: 'Shift' },
                  { key: 'n', label: 'Candidates' },
                  { key: 'mean', label: 'Mean', render: (x) => x.mean.toFixed(3) },
                  { key: 'sd', label: 'SD', render: (x) => x.sd.toFixed(3) },
                ]}
              />
            </details>
          )}
        </>
      )}
      {corrected && (
        <>
          <h3>Revisions</h3>
          <Table
            rows={data.history}
            columns={[
              { key: 'revisionNo', label: 'Revision' },
              { key: 'publishedAt', label: 'Published' },
              { key: 'reason', label: 'Reason' },
              { key: 'normalised', label: 'Normalised' },
              { key: 'rank', label: 'Rank' },
              { key: 'selected', label: 'Selected' },
            ]}
          />
        </>
      )}
    </Card>
  );
}
