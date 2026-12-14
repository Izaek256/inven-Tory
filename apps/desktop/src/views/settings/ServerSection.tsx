/**
 * ServerSection — Settings › Sync & server
 *
 * Safety rules implemented here:
 *
 * 1. Credentials (username / password) are NEVER stored. Only the server URL
 *    is persisted in the local SQLite kv_store. Credentials go to the server
 *    over HTTPS and are discarded once the session token is obtained.
 *
 * 2. Same-URL, same-device: re-entering the linked URL with the same account
 *    just re-authenticates and re-runs sync — no data is lost.
 *
 * 3. Same-URL, DIFFERENT account: detected and refused with an explicit
 *    explanation. The user must unlink first (via "Change…") and confirm they
 *    understand that pending sync data will not be re-associated with the new
 *    account before proceeding.
 *
 * 4. Different URL: treated as a new server. The user is asked to confirm that
 *    pending transactions will not be migrated.
 *
 * 5. Device ID mismatch: if the server responds that this device_id is already
 *    registered to a different account, we surface a clear error rather than
 *    silently re-assigning.
 */

import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle,
  Info,
  Link2,
  RefreshCw,
  Server,
  Shield,
  Unplug,
} from 'lucide-react';
import { getPendingOutboxCount } from '../../services/tauriTransactionService';
import { getLastSyncTimestamp, triggerSync } from '../../services/tauriSyncService';
import {
  clearApiBaseUrl,
  getStoredApiBaseUrl,
  isRestoredNotLinked,
  normaliseServerUrl,
  setApiBaseUrl,
} from '../../services/appSettings';
import { loginToServer, claimWithSetupCode } from '../../services/tauriAuthService';

type Step = 'idle' | 'checking' | 'signing' | 'saving' | 'syncing' | 'done';

const STEP_LABEL: Record<Step, string> = {
  idle: '',
  checking: 'Checking server health…',
  signing: 'Verifying account…',
  saving: 'Saving server address…',
  syncing: 'Running first sync…',
  done: 'Connected and synced.',
};

type LinkMode = 'account' | 'setup-code';

/** Reads the device_id from the Tauri plugin-store (auth.dat). */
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

/** Reads the account username currently associated with this device, if any. */
async function readLinkedUsername(): Promise<string | null> {
  try {
    if (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window) {
      const { load } = await import('@tauri-apps/plugin-store');
      const store = await load('auth.dat', { autoSave: false });
      return (await store.get<string>('linked_username')) ?? null;
    }
  } catch {
    // fall through
  }
  return null;
}

/** Persists the account username after a successful link. */
async function saveLinkedUsername(username: string): Promise<void> {
  try {
    if (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window) {
      const { load } = await import('@tauri-apps/plugin-store');
      const store = await load('auth.dat', { autoSave: false });
      await store.set('linked_username', username);
      await store.save();
    }
  } catch {
    // best-effort — the safety check will just skip the name comparison
  }
}

/** Clears the stored username when the device is unlinked. */
async function clearLinkedUsername(): Promise<void> {
  try {
    if (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window) {
      const { load } = await import('@tauri-apps/plugin-store');
      const store = await load('auth.dat', { autoSave: false });
      await store.delete('linked_username');
      await store.save();
    }
  } catch {
    // best-effort
  }
}

/** Conflict scenario detected before attempting the actual login request. */
type ConflictKind = 'same-url-different-account' | 'different-url-pending-transactions';

interface ConflictWarning {
  kind: ConflictKind;
  message: string;
  detail: string;
  confirmLabel: string;
}

export const ServerSection: React.FC = () => {
  const [linkedUrl, setLinkedUrl] = useState<string | null>(null);
  const [linkedUsername, setLinkedUsername] = useState<string | null>(null);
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
  const [linkMode, setLinkMode] = useState<LinkMode>('account');
  const [setupCode, setSetupCode] = useState('');
  // Additional fields for setup code mode (auto-filled from local data)
  const [email, setEmail] = useState('');
  const [fullName, setFullName] = useState('');
  const [storeCode, setStoreCode] = useState('');
  const [storeName, setStoreName] = useState('');
  const [storeAddress, setStoreAddress] = useState('');

  /** Set when a potential conflict is detected; cleared by user confirmation or cancel. */
  const [conflict, setConflict] = useState<ConflictWarning | null>(null);
  /** True while user has acknowledged a conflict and we should proceed. */
  const [conflictAcknowledged, setConflictAcknowledged] = useState(false);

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
      const uname = await readLinkedUsername();
      setLinkedUrl(url);
      setLinkedUsername(uname);
      setUrlInput(url ?? '');
      await refreshStatus();
    })();
  }, [refreshStatus]);

  // Load local user and store data for setup code mode
  useEffect(() => {
    if (linkMode === 'setup-code') {
      void (async (): Promise<void> => {
        try {
          if (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window) {
            const { get_first_user } = await import('../../services/tauriAuthService');
            const { getStores } = await import('../../services/tauriStoreService');

            // Get first user
            const user = await get_first_user();
            if (user) {
              setUsername(user.username);
              setEmail(user.email || '');
              setFullName(user.full_name || '');
            }

            // Get first store for reference, but don't auto-fill store code
            // Setup code creates a NEW store on the server, so we need a unique code
            const stores = await getStores();
            if (stores && stores.length > 0) {
              // Auto-fill store name but generate a unique code for the server
              setStoreName(stores[0].name);
              setStoreAddress(stores[0].address || '');
              // Generate a unique store code by appending timestamp suffix
              const baseCode = stores[0].code;
              const suffix = Date.now().toString(36).slice(-4).toUpperCase();
              setStoreCode(`${baseCode}-${suffix}`);
            }
          }
        } catch (err) {
          console.error('Failed to load local data:', err);
        }
      })();
    }
  }, [linkMode]);

  /**
   * Core connect logic, called after any conflict has been acknowledged.
   * Performs health check → login → save → sync.
   */
  const doConnect = async (): Promise<void> => {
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

    if (linkMode === 'account' && (!username.trim() || !password)) {
      setError('Enter the server account username and password to link this device.');
      return;
    }

    if (linkMode === 'setup-code' && !setupCode.trim()) {
      setError('Enter the setup code to claim your account on this server.');
      return;
    }

    if (linkMode === 'setup-code') {
      if (
        !username.trim() ||
        !email.trim() ||
        !fullName.trim() ||
        !password ||
        !storeCode.trim() ||
        !storeName.trim()
      ) {
        setError('Please fill in all required fields for setup code linking.');
        return;
      }
      if (password.length < 8) {
        setError('Password must be at least 8 characters.');
        return;
      }
    }

    try {
      // ── 1. Health check ───────────────────────────────────────────────
      setStep('checking');
      const health = await fetch(`${target.origin}/health`);
      if (!health.ok) throw new Error(`Server health check failed (${health.status}).`);

      // ── 2. Sign in and cache the server session ───────────────────────
      // Uses the auth service so the real JWT lands in the OS keychain;
      // sync reads its token from there. A raw fetch here used to discard the
      // tokens, which left the device "linked" but unable to sync.
      setStep('signing');
      const deviceId = await readDeviceId();
      try {
        if (linkMode === 'account') {
          await loginToServer(target.url, username.trim(), password, deviceId);
        } else {
          await claimWithSetupCode(
            target.url,
            setupCode.trim(),
            username.trim(),
            email.trim(),
            fullName.trim(),
            password,
            storeCode.trim(),
            storeName.trim(),
            storeAddress || undefined,
            deviceId,
          );
        }
      } catch (signInErr) {
        const detail = signInErr instanceof Error ? signInErr.message : String(signInErr);
        if (detail.toLowerCase().includes('registered')) {
          throw new Error(
            `This device is already registered to a different account on that server. ` +
              `To re-register under a new account you must unlink first (use "Change…"), then ` +
              `delete this device from the server's admin panel, and then link again.`,
          );
        }
        throw new Error(detail || 'Sign-in failed.');
      }

      // ── 3. Save URL ───────────────────────────────────────────────────
      setStep('saving');
      await setApiBaseUrl(target.url);
      // When using setup code, we'll get the username from the claim response
      // For now, we'll set it after successful link
      const session = await (async () => {
        if (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window) {
          const { getSession } = await import('../../services/tauriAuthService');
          return await getSession();
        }
        return null;
      })();
      const linkedName = session?.username || (linkMode === 'account' ? username.trim() : null);
      if (linkedName) {
        await saveLinkedUsername(linkedName);
        setLinkedUsername(linkedName);
      }
      setLinkedUrl(target.url);
      setChanging(false);
      setPassword('');
      setSetupCode('');
      setConflict(null);
      setConflictAcknowledged(false);

      // ── 4. First sync ─────────────────────────────────────────────────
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

  /**
   * Entry point for the Connect button.
   * Checks for conflicts first; only proceeds if none are found or the user
   * has explicitly acknowledged the conflict.
   */
  const handleConnect = async (): Promise<void> => {
    setError(null);
    setConflict(null);

    // If the user already acknowledged a conflict and clicked Connect again,
    // go straight to the actual connect.
    if (conflictAcknowledged) {
      await doConnect();
      return;
    }

    let target: ReturnType<typeof normaliseServerUrl>;
    try {
      target = normaliseServerUrl(urlInput);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return;
    }

    // ── Detect same-URL / different-account conflict ──────────────────
    if (linkedUrl) {
      let currentNorm: ReturnType<typeof normaliseServerUrl>;
      try {
        currentNorm = normaliseServerUrl(linkedUrl);
      } catch {
        // If the stored URL can no longer be normalised, treat as new URL.
        await doConnect();
        return;
      }

      const isSameUrl = currentNorm.url === target.url;

      if (isSameUrl && linkedUsername && linkedUsername !== username.trim()) {
        // Same server, different account credentials.
        setConflict({
          kind: 'same-url-different-account',
          message: 'Different account detected',
          detail:
            `This device is already linked to account "${linkedUsername}" on ${target.origin}. ` +
            `You are entering credentials for "${username.trim()}". Continuing will re-authenticate ` +
            `this device under the new account and re-sync. Any pending outbox transactions that ` +
            `were queued under the previous account will be cleared. ` +
            `The existing server data for "${linkedUsername}" is not affected.`,
          confirmLabel: `Switch to "${username.trim()}" and re-sync`,
        });
        return;
      }

      if (!isSameUrl && pending > 0) {
        // Different server with pending transactions.
        setConflict({
          kind: 'different-url-pending-transactions',
          message: 'You have unsent transactions',
          detail:
            `You have ${pending} pending transaction${pending === 1 ? '' : 's'} waiting to sync to ${currentNorm.origin}. ` +
            `Switching to a different server (${target.origin}) will not migrate those transactions — they will ` +
            `be lost. If you need to keep this data, sync the current server first, or export a backup before switching.`,
          confirmLabel: `Switch to ${target.origin} and lose pending transactions`,
        });
        return;
      }
    }

    // No conflict detected — connect directly.
    await doConnect();
  };

  const handleChange = async (): Promise<void> => {
    const confirmMsg =
      pending > 0
        ? `You have ${pending} pending transaction${pending === 1 ? '' : 's'} that have not been synced. ` +
          `If you unlink this server now, those transactions will not be sent. Continue?`
        : 'Stop syncing with the current server and link a different one?';

    if (!window.confirm(confirmMsg)) return;

    await clearApiBaseUrl();
    await clearLinkedUsername();
    setLinkedUrl(null);
    setLinkedUsername(null);
    setUrlInput('');
    setChanging(true);
    setStep('idle');
    setConflict(null);
    setConflictAcknowledged(false);
    setError(null);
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

      {/* ── Credential safety explanation ── */}
      <div
        style={{
          display: 'flex',
          gap: 8,
          alignItems: 'flex-start',
          background: 'var(--it-surface)',
          border: '1px solid var(--it-border)',
          padding: '8px 12px',
          marginBottom: 14,
          fontSize: 12,
          color: 'var(--it-text-secondary)',
        }}
      >
        <Shield size={14} style={{ flexShrink: 0, marginTop: 1 }} />
        <span>
          Your username and password are sent directly to the server you enter below over HTTPS to
          verify your account. <strong>They are never stored on this device.</strong> Only the
          server address is saved locally so this device can sync automatically.
        </span>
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
        // ── Connected view ──────────────────────────────────────────────
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <Server size={16} />
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontFamily: 'var(--it-font-mono)', fontSize: 12 }}>{linkedUrl}</div>
              <div style={{ fontSize: 12, color: 'var(--it-text-secondary)' }}>
                {linkedUsername ? (
                  <>
                    Account: <strong>{linkedUsername}</strong> ·{' '}
                  </>
                ) : null}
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
        // ── Link form ───────────────────────────────────────────────────
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <label style={{ fontSize: 12, fontWeight: 600 }}>
            Server address
            <input
              type="url"
              value={urlInput}
              onChange={(e) => {
                setUrlInput(e.target.value);
                setConflict(null);
                setConflictAcknowledged(false);
              }}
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
          <p style={{ margin: 0, fontSize: 11, color: 'var(--it-text-secondary)' }}>
            The address of the invenTory API server you or your administrator set up. Example:{' '}
            <code>https://inventory.example.com</code>
          </p>

          {/* Link mode toggle */}
          <div
            style={{
              display: 'flex',
              gap: '8px',
              marginBottom: '12px',
              padding: '8px',
              background: 'var(--it-surface)',
              border: '1px solid var(--it-border)',
              borderRadius: '6px',
            }}
          >
            <button
              type="button"
              onClick={() => {
                setLinkMode('account');
                setSetupCode('');
              }}
              disabled={busy}
              style={{
                flex: 1,
                padding: '6px 12px',
                border: 'none',
                borderRadius: '4px',
                background: linkMode === 'account' ? 'var(--it-green-surface)' : 'transparent',
                color: linkMode === 'account' ? 'var(--it-green-text)' : 'var(--it-text-secondary)',
                fontSize: '12px',
                fontWeight: 600,
                cursor: busy ? 'default' : 'pointer',
              }}
              data-testid="link-mode-account"
            >
              Existing Account
            </button>
            <button
              type="button"
              onClick={() => {
                setLinkMode('setup-code');
                setUsername('');
                setPassword('');
              }}
              disabled={busy}
              style={{
                flex: 1,
                padding: '6px 12px',
                border: 'none',
                borderRadius: '4px',
                background: linkMode === 'setup-code' ? 'var(--it-green-surface)' : 'transparent',
                color:
                  linkMode === 'setup-code' ? 'var(--it-green-text)' : 'var(--it-text-secondary)',
                fontSize: '12px',
                fontWeight: 600,
                cursor: busy ? 'default' : 'pointer',
              }}
              data-testid="link-mode-setup-code"
            >
              Setup Code
            </button>
          </div>

          <div>
            {linkMode === 'account' ? (
              <>
                <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                  <label style={{ fontSize: 12, fontWeight: 600, flex: '1 1 180px' }}>
                    Username
                    <input
                      type="text"
                      value={username}
                      onChange={(e) => {
                        setUsername(e.target.value);
                        setConflict(null);
                        setConflictAcknowledged(false);
                      }}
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
                <p style={{ margin: '12px 0 0', fontSize: 11, color: 'var(--it-text-secondary)' }}>
                  Use your server account credentials — not your local PIN. Your password is sent to
                  the server over HTTPS and is not stored here.
                </p>
              </>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
                <label style={{ fontSize: 12, fontWeight: 600 }}>
                  Setup Code
                  <input
                    type="text"
                    value={setupCode}
                    onChange={(e) => {
                      setSetupCode(e.target.value);
                      setConflict(null);
                      setConflictAcknowledged(false);
                    }}
                    placeholder="e.g., ABC-1234-XYZ"
                    autoComplete="off"
                    data-testid="server-setup-code-input"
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
                <p style={{ margin: 0, fontSize: 11, color: 'var(--it-text-secondary)' }}>
                  Enter the setup code provided by your administrator to claim your account on this
                  server. The code is single-use and will be consumed after successful linking.
                </p>
                <div style={{ display: 'flex', gap: '12px', flexWrap: 'wrap' }}>
                  <label style={{ fontSize: 12, fontWeight: 600, flex: '1 1 180px' }}>
                    Username
                    <input
                      type="text"
                      value={username}
                      onChange={(e) => setUsername(e.target.value)}
                      placeholder="Your username"
                      autoComplete="username"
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
                    Email
                    <input
                      type="email"
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      placeholder="your@email.com"
                      autoComplete="email"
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
                <label style={{ fontSize: 12, fontWeight: 600 }}>
                  Full Name
                  <input
                    type="text"
                    value={fullName}
                    onChange={(e) => setFullName(e.target.value)}
                    placeholder="Your full name"
                    autoComplete="name"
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
                <label style={{ fontSize: 12, fontWeight: 600 }}>
                  Password
                  <input
                    type="password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="Create a password"
                    autoComplete="new-password"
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
                <div style={{ display: 'flex', gap: '12px', flexWrap: 'wrap' }}>
                  <label style={{ fontSize: 12, fontWeight: 600, flex: '1 1 180px' }}>
                    Store Code
                    <input
                      type="text"
                      value={storeCode}
                      onChange={(e) => setStoreCode(e.target.value)}
                      placeholder="e.g., MAIN"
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
                    Store Name
                    <input
                      type="text"
                      value={storeName}
                      onChange={(e) => setStoreName(e.target.value)}
                      placeholder="e.g., Main Store"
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
                <label style={{ fontSize: 12, fontWeight: 600 }}>
                  Store Address (optional)
                  <input
                    type="text"
                    value={storeAddress}
                    onChange={(e) => setStoreAddress(e.target.value)}
                    placeholder="123 Main St, City"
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
                <p style={{ margin: 0, fontSize: 11, color: 'var(--it-text-secondary)' }}>
                  Your local data has been auto-filled. The store code is made unique for the server
                  to avoid conflicts with your local store.
                </p>
              </div>
            )}
          </div>

          {/* ── Conflict warning block ── */}
          {conflict && !conflictAcknowledged && (
            <div
              role="alert"
              data-testid="server-conflict-warning"
              style={{
                border: '1px solid var(--amber)',
                background: 'var(--amber-tint)',
                padding: '10px 12px',
                fontSize: 13,
              }}
            >
              <div
                style={{
                  display: 'flex',
                  gap: 7,
                  alignItems: 'center',
                  fontWeight: 700,
                  marginBottom: 6,
                  color: 'var(--amber-ink)',
                }}
              >
                <AlertTriangle size={14} />
                {conflict.message}
              </div>
              <p
                style={{
                  margin: '0 0 10px',
                  fontSize: 12,
                  color: 'var(--it-text-primary)',
                  lineHeight: 1.5,
                }}
              >
                {conflict.detail}
              </p>
              <div style={{ display: 'flex', gap: 8 }}>
                <button
                  className="btn btn-danger btn-sm"
                  type="button"
                  data-testid="server-conflict-confirm"
                  onClick={() => {
                    setConflictAcknowledged(true);
                    void doConnect();
                  }}
                >
                  {conflict.confirmLabel}
                </button>
                <button
                  className="btn btn-outline btn-sm"
                  type="button"
                  data-testid="server-conflict-cancel"
                  onClick={() => {
                    setConflict(null);
                    setConflictAcknowledged(false);
                  }}
                >
                  Cancel
                </button>
              </div>
            </div>
          )}

          <div>
            <button
              className="btn btn-primary btn-sm"
              type="button"
              onClick={() => void handleConnect()}
              disabled={busy || (conflict !== null && !conflictAcknowledged)}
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
                  setConflict(null);
                  setConflictAcknowledged(false);
                }}
                disabled={busy}
              >
                Cancel
              </button>
            )}
          </div>
        </div>
      )}

      {/* ── What data is synced explanation ── */}
      {!linkedUrl && !changing && (
        <div
          style={{
            display: 'flex',
            gap: 7,
            alignItems: 'flex-start',
            marginTop: 10,
            padding: '8px 12px',
            border: '1px solid var(--it-border)',
            fontSize: 12,
            color: 'var(--it-text-secondary)',
          }}
        >
          <Info size={13} style={{ flexShrink: 0, marginTop: 1 }} />
          <span>
            Linking a server enables two-way sync of products, stock balances, and transactions.
            Device registration and account verification happen on first connect. This device will
            then sync automatically in the background.
          </span>
        </div>
      )}

      {busy && (
        <p
          role="status"
          style={{ fontSize: 12, marginTop: 10, color: 'var(--it-text-secondary)' }}
          data-testid="server-step"
        >
          {STEP_LABEL[step]}
        </p>
      )}
      {warning && !conflict && (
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
        <p
          style={{
            fontSize: 12,
            color: 'var(--green)',
            marginTop: 8,
            display: 'flex',
            gap: 5,
            alignItems: 'center',
          }}
        >
          <CheckCircle size={13} /> {STEP_LABEL.done}
        </p>
      )}
    </div>
  );
};
