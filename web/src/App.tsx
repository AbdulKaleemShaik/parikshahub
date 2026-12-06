import { useEffect, useState, type ReactElement } from 'react';
import { Link, Navigate, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { clearSession, session, type User } from './api';
import Apply from './pages/Apply';
import Candidate from './pages/Candidate';
import Department from './pages/Department';
import Home from './pages/Home';
import Login from './pages/Login';
import Office from './pages/office/Office';
import Results from './pages/Results';
import Verify from './pages/Verify';

export function homeFor(user: User) {
  if (user.role === 'candidate') return '/candidate';
  if (user.role === 'department') return '/department';
  return '/office';
}

function RequireRole({ roles, children }: { roles: User['role'][]; children: ReactElement }) {
  const s = session();
  const location = useLocation();
  if (!s) return <Navigate to="/login" state={{ from: location.pathname }} replace />;
  if (!roles.includes(s.user.role) && s.user.role !== 'admin') return <Navigate to={homeFor(s.user)} replace />;
  return children;
}

export default function App() {
  const location = useLocation();
  const navigate = useNavigate();
  const [user, setUser] = useState(session()?.user ?? null);
  useEffect(() => setUser(session()?.user ?? null), [location]);

  return (
    <div className="app">
      <header className="topbar">
        <Link to="/" className="brand">
          <span className="brand-mark">PH</span>
          <span>
            <strong>ParikshaHub</strong>
            <small>Saptagiri State Recruitment Board</small>
          </span>
        </Link>
        <nav>
          <Link to="/results">Results</Link>
          {user ? (
            <>
              <Link to={homeFor(user)}>{user.role === 'candidate' ? 'My application' : 'Console'}</Link>
              <span className="who">
                {user.name} · {user.role}
              </span>
              <button
                className="link"
                onClick={() => {
                  clearSession();
                  setUser(null);
                  navigate('/');
                }}
              >
                Sign out
              </button>
            </>
          ) : (
            <>
              <Link to="/apply">Apply</Link>
              <Link to="/login">Sign in</Link>
            </>
          )}
        </nav>
      </header>
      <main>
        <Routes>
          <Route path="/" element={<Home />} />
          <Route path="/apply" element={<Apply />} />
          <Route path="/login" element={<Login />} />
          <Route path="/results" element={<Results />} />
          <Route path="/verify/:cardId" element={<Verify />} />
          <Route path="/candidate" element={<RequireRole roles={['candidate']}><Candidate /></RequireRole>} />
          <Route path="/department" element={<RequireRole roles={['department']}><Department /></RequireRole>} />
          <Route path="/office/*" element={<RequireRole roles={['controller', 'finance', 'expert', 'reviewer', 'helpdesk', 'hub']}><Office /></RequireRole>} />
          <Route path="*" element={<p>Page not found. <Link to="/">Go home</Link></p>} />
        </Routes>
      </main>
      <footer className="footer">A demonstration system. All people, places and data are fictional.</footer>
    </div>
  );
}
