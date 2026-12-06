import type { ReactElement } from 'react';
import { NavLink, Navigate, Route, Routes } from 'react-router-dom';
import { session, type User } from '../../api';
import Helpdesk from './Helpdesk';
import Hub from './Hub';
import Keys from './Keys';
import Overview from './Overview';
import Payments from './Payments';
import ResultsAdmin from './ResultsAdmin';
import Review from './Review';
import Seats from './Seats';
import System from './System';

type Role = User['role'];
const TABS: { path: string; label: string; roles: Role[]; element: ReactElement }[] = [
  { path: 'overview', label: 'Overview', roles: ['admin', 'controller', 'helpdesk'], element: <Overview /> },
  { path: 'seats', label: 'Seats & admit cards', roles: ['admin', 'controller'], element: <Seats /> },
  { path: 'keys', label: 'Answer keys', roles: ['admin', 'expert'], element: <Keys /> },
  { path: 'review', label: 'Sheet review', roles: ['admin', 'reviewer'], element: <Review /> },
  { path: 'payments', label: 'Payments', roles: ['admin', 'finance'], element: <Payments /> },
  { path: 'results', label: 'Results', roles: ['admin'], element: <ResultsAdmin /> },
  { path: 'helpdesk', label: 'Helpdesk', roles: ['admin', 'helpdesk'], element: <Helpdesk /> },
  { path: 'hub', label: 'Scanning hub', roles: ['admin', 'hub'], element: <Hub /> },
  { path: 'system', label: 'System', roles: ['admin'], element: <System /> },
];

export default function Office() {
  const role = session()!.user.role;
  const tabs = TABS.filter((t) => t.roles.includes(role));
  return (
    <div className="office">
      <nav className="tabs">
        {tabs.map((t) => (
          <NavLink key={t.path} to={`/office/${t.path}`}>{t.label}</NavLink>
        ))}
      </nav>
      <Routes>
        {tabs.map((t) => <Route key={t.path} path={t.path} element={t.element} />)}
        <Route path="*" element={<Navigate to={`/office/${tabs[0]?.path ?? ''}`} replace />} />
      </Routes>
    </div>
  );
}
