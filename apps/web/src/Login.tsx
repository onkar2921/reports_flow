import { useState, type FormEvent } from 'react';
import { api, session } from './api';
import { IconCalendar, IconColumns, IconLogo, IconSparkle } from './icons';

export function Login({ onSignedIn }: { onSignedIn: () => void }) {
  const [mode, setMode] = useState<'login' | 'signup'>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const { token } = mode === 'login' ? await api.login(email, password) : await api.signup(email, password);
      session.set(token);
      onSignedIn();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="login">
      <div className="login-hero">
        <div className="brand light">
          <span className="brand-mark">
            <IconLogo size={18} />
          </span>
          ReportFlow
        </div>
        <div className="hero-copy">
          <h1>HR reports for 100,000 employees, built in seconds.</h1>
          <p>Request it, keep working, download it when it is ready. Nothing ever waits on the page.</p>
          <ul>
            <li>
              <IconColumns /> Pick exactly the columns and filters you need
            </li>
            <li>
              <IconCalendar /> Schedule weekly or monthly runs in your timezone
            </li>
            <li>
              <IconSparkle /> Ask in plain English and get AI-written summaries
            </li>
          </ul>
        </div>
        <span className="hero-foot">Synthetic data only · no real people involved</span>
      </div>

      <div className="login-side">
        <form className="login-form" onSubmit={submit}>
          <h2>{mode === 'login' ? 'Welcome back' : 'Create your account'}</h2>
          <p className="sub">{mode === 'login' ? 'Sign in to build and download reports.' : 'It takes ten seconds. Use any email.'}</p>
          <label className="field">
            <span>Email</span>
            <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} required autoComplete="email" placeholder="you@company.com" />
          </label>
          <label className="field">
            <span>Password</span>
            <input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
              minLength={8}
              autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
              placeholder="At least 8 characters"
            />
          </label>
          {error && <div className="toast bad">{error}</div>}
          <button type="submit" className="primary big full" disabled={busy}>
            {busy ? 'One moment…' : mode === 'login' ? 'Sign in' : 'Create account'}
          </button>
          <p className="switch">
            {mode === 'login' ? 'New here?' : 'Have an account?'}{' '}
            <button type="button" className="link" onClick={() => (setMode(mode === 'login' ? 'signup' : 'login'), setError(''))}>
              {mode === 'login' ? 'Create an account' : 'Sign in'}
            </button>
          </p>
        </form>
      </div>
    </div>
  );
}
