/**
 * Platform Admin Login View.
 *
 * Separate from tenant login — uses /platform/login endpoint.
 */

import React, { useState } from 'react';
import { Shield, Lock, AlertCircle } from 'lucide-react';
import { platformLogin } from '../services/platformService';
import { setToken } from '../services/apiClient';

export function PlatformLoginView({
  onLoginSuccess,
}: {
  onLoginSuccess: () => void;
}): React.ReactElement {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const handleSubmit = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    setError(null);
    setLoading(true);

    try {
      const resp = await platformLogin(username, password);
      setToken(resp.access_token);
      onLoginSuccess();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Login failed');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="login-container login-container--platform">
      <div className="login-card login-card--platform">
        <div className="login-header">
          <div className="login-logo login-logo--platform">
            <Shield size={32} />
          </div>
          <h1 className="login-title">Platform Admin</h1>
          <p className="login-subtitle">Manage tenants and setup codes</p>
        </div>

        <form className="login-form" onSubmit={handleSubmit}>
          {error && (
            <div className="login-error">
              <AlertCircle size={16} />
              <span>{error}</span>
            </div>
          )}

          <div className="login-field">
            <label htmlFor="platform-username">Username</label>
            <div className="login-input-wrap">
              <Lock size={16} className="login-input-icon" />
              <input
                id="platform-username"
                type="text"
                className="login-input"
                placeholder="Platform admin username"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                autoComplete="username"
                required
              />
            </div>
          </div>

          <div className="login-field">
            <label htmlFor="platform-password">Password</label>
            <div className="login-input-wrap">
              <Lock size={16} className="login-input-icon" />
              <input
                id="platform-password"
                type="password"
                className="login-input"
                placeholder="Password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoComplete="current-password"
                required
              />
            </div>
          </div>

          <button type="submit" className="login-btn login-btn--platform" disabled={loading}>
            {loading ? 'Signing in…' : 'Sign in to Platform Admin'}
          </button>
        </form>

        <div className="login-footer">
          <a href="/#tenant-login" className="login-link">
            ← Back to tenant login
          </a>
        </div>
      </div>
    </div>
  );
}
