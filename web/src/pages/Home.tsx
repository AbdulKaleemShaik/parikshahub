import { Link } from 'react-router-dom';
import { api } from '../api';
import { useLoad } from '../hooks';
import { Card, dateTime } from '../ui';

export default function Home() {
  const status = useLoad(() => api.get('/query/results-status'), [], 15_000);
  const latest = status.data?.published?.at(-1);
  return (
    <div className="stack">
      <section className="hero">
        <h1>Combined Recruitment Examination 2026</h1>
        <p>
          One written exam for 3,200 posts across 40 state departments. 150 questions, three shifts on 13 and 14 February 2027,
          at centres in all 30 districts.
        </p>
        <div className="row">
          <Link className="button primary" to="/apply">Apply now</Link>
          <Link className="button" to="/login">Sign in</Link>
          <Link className="button" to="/results">Check result</Link>
        </div>
      </section>
      <div className="grid-3">
        <Card title="1. Apply and pay">
          <p>Register with your mobile number, choose three districts and pay the Rs 500 fee. You get a registration number to sign in with.</p>
        </Card>
        <Card title="2. Admit card">
          <p>Your seat is allocated in one of your districts. Download the admit card; its QR code lets the centre check it is still valid.</p>
        </Card>
        <Card title="3. Keys, objections, result">
          <p>See your own answer sheet against the provisional key, object to a question (Rs 100, refunded if upheld), then see your result.</p>
        </Card>
      </div>
      <Card title="Result status">
        {latest ? (
          <p>
            Revision {latest.revisionNo} published {dateTime(latest.publishedAt)}: {latest.reason}. <Link to="/results">Look up your result</Link>
          </p>
        ) : status.data?.next ? (
          <p>Results will be published at {dateTime(status.data.next.publishAt)}.</p>
        ) : (
          <p className="muted">Results have not been announced yet.</p>
        )}
      </Card>
    </div>
  );
}
