/**
 * Platform Admin Login View.
 *
 * Separate from tenant login — uses /platform/login endpoint.
 */

import React, { useState } from 'react';
import { Shield, AlertCircle } from 'lucide-react';
import { Button, TextInput } from '@invenTory/ui';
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
    <div className="web-login-wrap web-login-wrap--platform">
      <div className="web-login-card">
        <div className="web-login-brand">
          <div className="brand-icon brand-icon--platform">
            <Shield size={32} />
          </div>
          <div>
            <h1 className="web-login-title">Platform Admin</h1>
            <p className="web-login-subtitle">Manage tenants and setup codes</p>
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
          />
          <TextInput
            label="Password"
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete="current-password"
            required
            disabled={loading}
          />

          {error && (
            <div className="it-toast it-toast--error" role="alert">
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
          >
            Sign in to Platform Admin
          </Button>
        </form>

        <div className="web-login-footer">
          <a href="/#tenant-login" className="web-login-link">
            ← Back to tenant login
          </a>
        </div>
      </div>
    </div>
  );
}
