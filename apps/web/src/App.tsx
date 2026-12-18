import { useCallback, useState } from 'react';
import { session } from './api';
import { Jobs } from './Jobs';
import { Login } from './Login';
import { NewReport } from './NewReport';
import { Schedules } from './Schedules';

export function App() {
  const [signedIn, setSignedIn] = useState(Boolean(session.get()));
  const [tab, setTab] = useState<'reports' | 'schedules'>('reports');
  // Bumped after a new report or schedule, so the lists reload.
  const [version, setVersion] = useState(0);
  const refresh = useCallback(() => setVersion((v) => v + 1), []);
  const signOut = useCallback(() => {
    session.clear();
    setSignedIn(false);
  }, []);

  if (!signedIn) return <Login onSignedIn={() => setSignedIn(true)} />;

  return (
    <div className="shell">
      <header>
        <h1>ReportFlow</h1>
        <nav>
          <button className={tab === 'reports' ? 'tab active' : 'tab'} onClick={() => setTab('reports')}>
            Reports
          </button>
          <button className={tab === 'schedules' ? 'tab active' : 'tab'} onClick={() => setTab('schedules')}>
            Schedules
          </button>
        </nav>
        <button className="link" onClick={signOut}>
          Sign out
        </button>
      </header>
      <main>
        {tab === 'reports' ? (
          <>
            <NewReport onCreated={refresh} onScheduled={() => (refresh(), setTab('schedules'))} onAuthLost={signOut} />
            <Jobs version={version} onAuthLost={signOut} />
          </>
        ) : (
          <Schedules version={version} onChanged={refresh} onAuthLost={signOut} />
        )}
      </main>
    </div>
  );
}
