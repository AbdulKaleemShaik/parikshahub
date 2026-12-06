import type { ReactNode } from 'react';

export function Card({ title, children, actions }: { title?: ReactNode; children: ReactNode; actions?: ReactNode }) {
  return (
    <section className="card">
      {(title || actions) && (
        <header className="card-head">
          {title && <h2>{title}</h2>}
          {actions && <div className="card-actions">{actions}</div>}
        </header>
      )}
      {children}
    </section>
  );
}

export function Notice({ kind = 'info', children }: { kind?: 'info' | 'ok' | 'error' | 'warn'; children: ReactNode }) {
  return <div className={`notice notice-${kind}`}>{children}</div>;
}

export function Message({ message }: { message: { kind: 'ok' | 'error'; text: string } | null }) {
  if (!message) return null;
  return <Notice kind={message.kind === 'ok' ? 'ok' : 'error'}>{message.text}</Notice>;
}

export function Badge({ children, tone = 'grey' }: { children: ReactNode; tone?: 'grey' | 'green' | 'amber' | 'red' | 'blue' }) {
  return <span className={`badge badge-${tone}`}>{children}</span>;
}

const statusTone: Record<string, 'grey' | 'green' | 'amber' | 'red' | 'blue'> = {
  paid: 'green', waived: 'green', captured: 'green', ready: 'green', delivered: 'green', valid: 'green', read: 'green', completed: 'green', processed: 'green', upheld: 'green', ranked: 'green', VALID: 'green',
  pending: 'amber', queued: 'amber', created: 'amber', needs_review: 'amber', scheduled: 'amber', sending: 'amber', running: 'amber', filed: 'amber', awaiting_payment: 'amber',
  failed: 'red', corrupt: 'red', revoked: 'red', rejected: 'red', INVALID: 'red', unconfirmed: 'red', flagged_absent: 'red', duplicate_captured: 'red',
};

export function Status({ value }: { value: string | null | undefined }) {
  if (!value) return <Badge>—</Badge>;
  return <Badge tone={statusTone[value] ?? 'blue'}>{value.replace(/_/g, ' ')}</Badge>;
}

export function Table({ rows, columns, empty = 'Nothing yet.' }: { rows: any[] | null | undefined; columns: { key: string; label: string; render?: (row: any) => ReactNode }[]; empty?: string }) {
  if (!rows?.length) return <p className="muted">{empty}</p>;
  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr>{columns.map((c) => <th key={c.key}>{c.label}</th>)}</tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i}>{columns.map((c) => <td key={c.key}>{c.render ? c.render(r) : fmt(r[c.key])}</td>)}</tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function Stats({ items }: { items: { label: string; value: ReactNode }[] }) {
  return (
    <div className="stats">
      {items.map((i) => (
        <div key={i.label} className="stat">
          <div className="stat-value">{i.value ?? '—'}</div>
          <div className="stat-label">{i.label}</div>
        </div>
      ))}
    </div>
  );
}

export function fmt(v: unknown): ReactNode {
  if (v === null || v === undefined) return '—';
  if (typeof v === 'boolean') return v ? 'yes' : 'no';
  if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(v)) return dateTime(v);
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

export function dateTime(v: string | Date | null | undefined) {
  if (!v) return '—';
  return new Date(v).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Kolkata' });
}

export function Loading({ error, loading }: { error: string | null; loading: boolean }) {
  if (error) return <Notice kind="error">{error}</Notice>;
  if (loading) return <p className="muted">Loading…</p>;
  return null;
}
