/**
 * Login view for the web dashboard.
 *
 * The web client sends a fixed device ID (VITE_WEB_DEVICE_ID, default
 * "WEB-DASHBOARD") silently. The server auto-registers unknown devices
 * (single-user mode), so the user never needs to know or type a device ID.
 *
 * Desktop device verification is unchanged — this change only affects the
 * web login form.
 */

import React, { useState } from 'react';
import { Button, TextInput } from '@invenTory/ui';
import { LogIn, AlertCircle } from 'lucide-react';
import { login } from '../services/dashboardService';
import { setToken } from '../services/apiClient';

/** The device ID sent silently on every web login. */
const WEB_DEVICE_ID = import.meta.env.VITE_WEB_DEVICE_ID ?? 'WEB-DASHBOARD';

interface LoginViewProps {
  onLoginSuccess: (role: string) => void;
}

export function LoginView({ onLoginSuccess }: LoginViewProps): React.ReactElement {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    if (!username.trim() || !password.trim()) return;

    setLoading(true);
    setError(null);
    try {
      const data = await login(username.trim(), password.trim(), WEB_DEVICE_ID);
      setToken(data.access_token);
      onLoginSuccess(data.role);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (
        msg.includes('401') ||
        msg.includes('Unauthorized') ||
        msg.includes('Incorrect username')
      ) {
        setError('Incorrect username or password.');
      } else if (msg === 'Failed to fetch' || msg.includes('NetworkError')) {
        setError('Cannot reach the server. Check your network connection.');
      } else if (msg.includes('503')) {
        setError('Server unavailable. Please try again shortly.');
      } else {
        setError(msg);
      }
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="web-login-wrap" data-testid="login-view">
      <div className="web-login-card">
        <div className="web-login-brand">
          <img
            src="/favicon.svg"
            alt="invenTory"
            className="brand-icon"
            style={{ objectFit: 'contain', padding: '4px' }}
          />
          <div>
            <h1 className="web-login-title">invenTory</h1>
            <p className="web-login-subtitle">Remote Management Dashboard</p>
          </div>
        </div>

        <form onSubmit={handleSubmit} className="web-login-form" noValidate>
          <TextInput
            label="Username"
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            autoComplete="username"
            required
            disabled={loading}
            data-testid="login-username"
          />
          <TextInput
            label="Password"
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete="current-password"
            required
            disabled={loading}
            data-testid="login-password"
          />

          {error && (
            <div className="it-toast it-toast--error" role="alert" data-testid="login-error">
              <AlertCircle size={15} aria-hidden="true" />
              <span>{error}</span>
            </div>
          )}

          <Button
            variant="primary"
            size="lg"
            type="submit"
            loading={loading}
            style={{ width: '100%' }}
            data-testid="login-submit"
          >
            <LogIn size={18} aria-hidden="true" />
            Sign in
          </Button>
        </form>

        <div className="web-login-footer">
          <a
            href="#platform"
            className="web-login-link"
            onClick={(e) => {
              e.preventDefault();
              window.location.hash = 'platform';
              window.location.reload();
            }}
          >
            Platform Admin →
          </a>
        </div>
      </div>
    </div>
  );
}
