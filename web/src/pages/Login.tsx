import { useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { homeFor } from '../App';
import { api, saveSession } from '../api';
import { useAction } from '../hooks';
import { Card, Message } from '../ui';

const DEMO = [
  ['admin', 'admin@123', 'Everything'],
  ['controller', 'controller@123', 'Centres, seats, admit cards, attendance'],
  ['finance', 'finance@123', 'Payments, refunds, reconciliation'],
  ['expert', 'expert@123', 'Answer keys, objections'],
  ['reviewer', 'reviewer@123', 'Manual review of unreadable sheets'],
  ['helpdesk', 'helpdesk@123', 'Look up any candidate'],
  ['hub01', 'hub@123', 'Scanning hub (district 1)'],
  ['d01', 'dept@123', 'Recruiting department D01'],
];

export default function Login() {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const { busy, message, run } = useAction();
  const navigate = useNavigate();
  const from = (useLocation().state as { from?: string } | null)?.from;

  const submit = (u = username, p = password) =>
    run(async () => {
      const res = await api.post('/applicant/auth/login', { username: u, password: p });
      saveSession(res.token, res.user);
      navigate(from ?? homeFor(res.user));
    });

  return (
    <div className="grid-2">
      <Card title="Sign in">
        <form
          className="form"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <label>
            Registration number or username
            <input value={username} onChange={(e) => setUsername(e.target.value)} placeholder="SSRB26xxxxxxx" autoFocus required />
          </label>
          <label>
            Password
            <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} required />
          </label>
          <button className="primary" disabled={busy}>{busy ? 'Signing in…' : 'Sign in'}</button>
          <Message message={message} />
        </form>
      </Card>
      <Card title="Demo logins">
        <p className="muted">One per role. Candidates sign in with the registration number they got when applying.</p>
        <table>
          <tbody>
            {DEMO.map(([u, p, what]) => (
              <tr key={u}>
                <td><code>{u}</code></td>
                <td><code>{p}</code></td>
                <td>{what}</td>
                <td><button className="small" onClick={() => void submit(u, p)}>Use</button></td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
    </div>
  );
}
