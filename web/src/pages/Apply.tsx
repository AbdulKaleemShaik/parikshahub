import { useState } from 'react';
import { Link } from 'react-router-dom';
import { DISTRICTS } from '../../../src/common/reference';
import { api, saveSession } from '../api';
import { useAction } from '../hooks';
import { Card, Message, Notice } from '../ui';

const WAIVERS = [
  ['none', 'None: I will pay Rs 500'],
  ['sc_st', 'SC / ST'],
  ['pwd', 'Person with disability'],
  ['ex_serviceman', 'Ex-serviceman'],
  ['women_ews', 'Women (EWS)'],
];

export default function Apply() {
  const [form, setForm] = useState({ name: '', dob: '', phone: '', email: '', password: '', prefs: [1, 2, 3], needsGroundFloor: false, needsScribe: false, waiverCategory: 'none' });
  const [done, setDone] = useState<{ regNo: string; feeStatus: string } | null>(null);
  const { busy, message, run } = useAction();
  const set = (k: string, v: unknown) => setForm((f) => ({ ...f, [k]: v }));

  if (done) {
    return (
      <Card title="Application received">
        <Notice kind="ok">
          Your registration number is <strong className="big">{done.regNo}</strong>. Use it with your password to sign in.
        </Notice>
        <p>{done.feeStatus === 'waived' ? 'Your fee is waived.' : 'Next: pay the Rs 500 exam fee from your application page.'}</p>
        <Link className="button primary" to="/candidate">Go to my application</Link>
      </Card>
    );
  }

  return (
    <Card title="Apply for the Combined Recruitment Examination 2026">
      <form
        className="form two-col"
        onSubmit={(e) => {
          e.preventDefault();
          void run(async () => {
            if (new Set(form.prefs).size !== 3) throw new Error('Choose three different districts');
            const res = await api.post('/applicant/applications', {
              name: form.name,
              dob: form.dob,
              phone: form.phone,
              email: form.email || undefined,
              password: form.password,
              districtPrefs: form.prefs,
              needsGroundFloor: form.needsGroundFloor,
              needsScribe: form.needsScribe,
              waiverCategory: form.waiverCategory,
            });
            saveSession(res.token, { sub: res.applicantId, name: form.name, role: 'candidate', applicantId: res.applicantId });
            setDone(res);
          });
        }}
      >
        <label>
          Full name
          <input value={form.name} onChange={(e) => set('name', e.target.value)} required minLength={3} />
        </label>
        <label>
          Date of birth
          <input type="date" value={form.dob} onChange={(e) => set('dob', e.target.value)} required />
        </label>
        <label>
          Mobile number
          <input value={form.phone} onChange={(e) => set('phone', e.target.value)} pattern="[6-9][0-9]{9}" title="10-digit Indian mobile number" required />
        </label>
        <label>
          Email (optional)
          <input type="email" value={form.email} onChange={(e) => set('email', e.target.value)} />
        </label>
        <label>
          Choose a password
          <input type="password" value={form.password} onChange={(e) => set('password', e.target.value)} minLength={8} required />
        </label>
        <label>
          Fee waiver
          <select value={form.waiverCategory} onChange={(e) => set('waiverCategory', e.target.value)}>
            {WAIVERS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
          </select>
        </label>
        {[0, 1, 2].map((i) => (
          <label key={i}>
            District preference {i + 1}
            <select
              value={form.prefs[i]}
              onChange={(e) => set('prefs', form.prefs.map((p, j) => (j === i ? Number(e.target.value) : p)))}
            >
              {DISTRICTS.map((d, j) => <option key={d} value={j + 1}>{d}</option>)}
            </select>
          </label>
        ))}
        <fieldset className="full">
          <legend>Accessibility</legend>
          <label className="check">
            <input type="checkbox" checked={form.needsGroundFloor} onChange={(e) => set('needsGroundFloor', e.target.checked)} /> I need a ground-floor seat
          </label>
          <label className="check">
            <input type="checkbox" checked={form.needsScribe} onChange={(e) => set('needsScribe', e.target.checked)} /> I need a scribe (you will also be seated on the ground floor)
          </label>
        </fieldset>
        <div className="full">
          <button className="primary" disabled={busy}>{busy ? 'Submitting…' : 'Submit application'}</button>
          <Message message={message} />
        </div>
      </form>
    </Card>
  );
}
