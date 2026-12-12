import React, { useCallback, useEffect, useState } from 'react';
import { Link2, RefreshCw, Server, Unplug } from 'lucide-react';
import { getPendingOutboxCount } from '../../services/tauriTransactionService';
import { getLastSyncTimestamp, triggerSync } from '../../services/tauriSyncService';
import {
  clearApiBaseUrl,
  getStoredApiBaseUrl,
  isRestoredNotLinked,
  normaliseServerUrl,
  setApiBaseUrl,
} from '../../services/appSettings';

type Step = 'idle' | 'checking' | 'signing' | 'saving' | 'syncing' | 'done';

const STEP_LABEL: Record<Step, string> = {
  idle: '',
  checking: 'Checking server health…',
  signing: 'Verifying account…',
  saving: 'Saving server address…',
  syncing: 'Running first sync…',
  done: 'Connected and synced.',
};

async function readDeviceId(): Promise<string> {
  try {
    if (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window) {
      const { load } = await import('@tauri-apps/plugin-store');
      const store = await load('auth.dat', { autoSave: false });
      const id = await store.get<string>('device_id');
      if (id) return id;
    }
  } catch {
    // fall through
  }
  return 'SINGLE-USER-DEVICE';
}

export const ServerSection: React.FC = () => {
  const [linkedUrl, setLinkedUrl] = useState<string | null>(null);
  const [changing, setChanging] = useState(false);
  const [urlInput, setUrlInput] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [warning, setWarning] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [step, setStep] = useState<Step>('idle');
  const [restoredUnlinked, setRestoredUnlinked] = useState(false);
  const [pending, setPending] = useState(0);
  const [lastSync, setLastSync] = useState<string | null>(null);

  const refreshStatus = useCallback(async (): Promise<void> => {
    try {
      setPending(await getPendingOutboxCount());
    } catch {
      setPending(0);
    }
    setLastSync(await getLastSyncTimestamp());
    setRestoredUnlinked(await isRestoredNotLinked());
  }, []);

  useEffect(() => {
    void (async (): Promise<void> => {
      const url = await getStoredApiBaseUrl();
      setLinkedUrl(url);
      setUrlInput(url ?? '');
      await refreshStatus();
    })();
  }, [refreshStatus]);

  const handleConnect = async (): Promise<void> => {
    setError(null);
    setWarning(null);
    let target: ReturnType<typeof normaliseServerUrl>;
    try {
      target = normaliseServerUrl(urlInput);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return;
    }
    setWarning(target.warning);
    if (!username.trim() || !password) {
      setError('Enter the server account username and password to link this device.');
      return;
    }

    try {
      setStep('checking');
      const health = await fetch(`${target.origin}/health`);
      if (!health.ok) throw new Error(`Server health check failed (${health.status}).`);

      setStep('signing');
      const resp = await fetch(`${target.url}/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: username.trim(),
          password,
          device_id: await readDeviceId(),
        }),
      });
      if (!resp.ok) {
        const body = (await resp.json().catch(() => ({}))) as { detail?: string };
        throw new Error(body.detail ?? `Sign-in failed (${resp.status}).`);
      }

      setStep('saving');
      await setApiBaseUrl(target.url);
      setLinkedUrl(target.url);
      setChanging(false);
      setPassword('');

      setStep('syncing');
      await triggerSync({ apiBaseUrl: target.url, force: true });

      setStep('done');
      await refreshStatus();
      window.dispatchEvent(new CustomEvent('inventory-sync-complete'));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setStep('idle');
    }
  };

  const handleChange = async (): Promise<void> => {
    if (!window.confirm('Stop syncing with the current server and link a different one?')) return;
    await clearApiBaseUrl();
    setLinkedUrl(null);
    setUrlInput('');
    setChanging(true);
    setStep('idle');
  };

  const busy = step !== 'idle' && step !== 'done';

  return (
    <div className="sheet" data-testid="settings-sync-section">
      <div className="sheet-head">
        <div>
          <h2>Sync &amp; server</h2>
          <p>Link this device to the central API for sync. The server address is stored locally.</p>
        </div>
      </div>

      {restoredUnlinked && (
        <div
          data-testid="restored-not-linked-notice"
          style={{
            border: '1px solid var(--amber)',
            background: 'var(--amber-tint)',
            color: 'var(--amber-ink)',
            padding: '8px 12px',
            fontSize: 13,
            marginBottom: 12,
          }}
        >
          Restored from a local backup. Not linked to a server yet.
        </div>
      )}

      {linkedUrl && !changing ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <Server size={16} />
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontFamily: 'var(--it-font-mono)', fontSize: 12 }}>{linkedUrl}</div>
              <div style={{ fontSize: 12, color: 'var(--it-text-secondary)' }}>
                {pending > 0
                  ? `${pending} change${pending === 1 ? '' : 's'} pending`
                  : 'Up to date'}
                {' · '}
                Last sync: {lastSync ? new Date(lastSync).toLocaleString() : 'never'}
              </div>
            </div>
            <button
              className="btn btn-outline btn-sm"
              type="button"
              onClick={() => void refreshStatus()}
              disabled={busy}
            >
              <RefreshCw size={14} /> Refresh
            </button>
            <button
              className="btn btn-outline btn-sm"
              type="button"
              data-testid="server-change-btn"
              onClick={() => void handleChange()}
              disabled={busy}
            >
              <Unplug size={14} /> Change…
            </button>
          </div>
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <label style={{ fontSize: 12, fontWeight: 600 }}>
            Server address
            <input
              type="url"
              value={urlInput}
              onChange={(e) => setUrlInput(e.target.value)}
              placeholder="https://api.example.com"
              data-testid="server-url-input"
              autoComplete="off"
              spellCheck={false}
              style={{
                display: 'block',
                width: '100%',
                marginTop: 4,
                padding: '7px 9px',
                border: '1px solid var(--it-border)',
                background: 'var(--it-card)',
                color: 'var(--it-text-primary)',
                fontSize: 13,
              }}
            />
          </label>
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
            <label style={{ fontSize: 12, fontWeight: 600, flex: '1 1 180px' }}>
              Username
              <input
                type="text"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                autoComplete="username"
                data-testid="server-username-input"
                style={{
                  display: 'block',
                  width: '100%',
                  marginTop: 4,
                  padding: '7px 9px',
                  border: '1px solid var(--it-border)',
                  background: 'var(--it-card)',
                  color: 'var(--it-text-primary)',
                  fontSize: 13,
                }}
              />
            </label>
            <label style={{ fontSize: 12, fontWeight: 600, flex: '1 1 180px' }}>
              Password
              <input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoComplete="current-password"
                data-testid="server-password-input"
                style={{
                  display: 'block',
                  width: '100%',
                  marginTop: 4,
                  padding: '7px 9px',
                  border: '1px solid var(--it-border)',
                  background: 'var(--it-card)',
                  color: 'var(--it-text-primary)',
                  fontSize: 13,
                }}
              />
            </label>
          </div>
          <div>
            <button
              className="btn btn-primary btn-sm"
              type="button"
              onClick={() => void handleConnect()}
              disabled={busy}
              data-testid="server-connect-btn"
            >
              <Link2 size={14} /> {busy ? 'Connecting…' : 'Connect & sync'}
            </button>
            {changing && (
              <button
                className="btn btn-outline btn-sm"
                type="button"
                style={{ marginLeft: 8 }}
                onClick={() => {
                  setChanging(false);
                  setUrlInput(linkedUrl ?? '');
                  setError(null);
                }}
                disabled={busy}
              >
                Cancel
              </button>
            )}
          </div>
        </div>
      )}

      {busy && (
        <p role="status" style={{ fontSize: 12, marginTop: 10 }} data-testid="server-step">
          {STEP_LABEL[step]}
        </p>
      )}
      {warning && (
        <p style={{ fontSize: 12, color: 'var(--amber-ink)', marginTop: 8 }}>{warning}</p>
      )}
      {error && (
        <p
          role="alert"
          data-testid="server-error"
          style={{ fontSize: 12, color: 'var(--red)', marginTop: 8 }}
        >
          {error}
        </p>
      )}
      {step === 'done' && (
        <p style={{ fontSize: 12, color: 'var(--green)', marginTop: 8 }}>{STEP_LABEL.done}</p>
      )}
    </div>
  );
};
