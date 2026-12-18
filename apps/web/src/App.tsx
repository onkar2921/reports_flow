import { useCallback, useState } from 'react';
import { session } from './api';
import { Flows } from './Flows';
import { IconCalendar, IconFlow, IconLogo, IconLogout, IconReports } from './icons';
import { Jobs } from './Jobs';
import { Login } from './Login';
import { NewReport } from './NewReport';
import { Schedules } from './Schedules';

type Tab = 'reports' | 'flows' | 'schedules';

/** Email from the JWT payload, for display only (the server checks the signature). */
function tokenEmail(): string {
  try {
    const payload = session.get()?.split('.')[1];
    if (!payload) return '';
    return (JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/'))) as { email?: string }).email ?? '';
  } catch {
    return '';
  }
}

const PAGES: Record<Tab, { title: string; sub: string }> = {
  reports: { title: 'Reports', sub: 'Build HR reports over 100,000 employees, choose exactly the columns and filters you need.' },
  flows: { title: 'Flows', sub: 'Report pipelines as a graph: filter, join, aggregate and branch, then write one or more files.' },
  schedules: { title: 'Schedules', sub: 'Recurring reports, delivered on time in your timezone.' },
};

export function App() {
  const [signedIn, setSignedIn] = useState(Boolean(session.get()));
  const [tab, setTab] = useState<Tab>('reports');
  // Bumped after a new report or schedule, so the lists reload.
  const [version, setVersion] = useState(0);
  const refresh = useCallback(() => setVersion((v) => v + 1), []);
  const signOut = useCallback(() => {
    session.clear();
    setSignedIn(false);
  }, []);

  if (!signedIn) return <Login onSignedIn={() => setSignedIn(true)} />;

  const email = tokenEmail();
  const nav: { id: Tab; label: string; Icon: typeof IconReports }[] = [
    { id: 'reports', label: 'Reports', Icon: IconReports },
    { id: 'flows', label: 'Flows', Icon: IconFlow },
    { id: 'schedules', label: 'Schedules', Icon: IconCalendar },
  ];

  return (
    <div className="layout">
      <aside className="sidebar">
        <div className="brand">
          <span className="brand-mark">
            <IconLogo size={18} />
          </span>
          ReportFlow
        </div>
        <nav>
          {nav.map(({ id, label, Icon }) => (
            <button key={id} className={`nav-item${tab === id ? ' active' : ''}`} onClick={() => setTab(id)} aria-current={tab === id ? 'page' : undefined}>
              <Icon /> <span className="nav-label">{label}</span>
            </button>
          ))}
        </nav>
        <div className="me">
          <span className="avatar">{(email[0] ?? '?').toUpperCase()}</span>
          <span className="me-email" title={email}>
            {email || 'Signed in'}
          </span>
          <button className="icon-btn" onClick={signOut} aria-label="Sign out" title="Sign out">
            <IconLogout size={17} />
          </button>
        </div>
      </aside>

      <main className="content">
        <header className="page-head">
          <h1>{PAGES[tab].title}</h1>
          <p>{PAGES[tab].sub}</p>
        </header>
        {tab === 'reports' ? (
          <>
            <NewReport onCreated={refresh} onScheduled={() => (refresh(), setTab('schedules'))} onAuthLost={signOut} />
            <Jobs version={version} onAuthLost={signOut} />
          </>
        ) : tab === 'flows' ? (
          <Flows onAuthLost={signOut} onScheduled={refresh} />
        ) : (
          <Schedules version={version} onChanged={refresh} onAuthLost={signOut} />
        )}
      </main>
    </div>
  );
}
