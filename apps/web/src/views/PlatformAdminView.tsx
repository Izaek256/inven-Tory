/**
 * Platform Admin Dashboard View.
 *
 * Provides:
 * - Tenants list with create/edit/disable
 * - Tenant detail with setup codes management
 * - Audit log viewer
 */

import React, { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  Plus,
  Search,
  ChevronRight,
  Trash2,
  Check,
  X,
  RefreshCw,
  Shield,
  Building2,
  Key,
  History,
} from 'lucide-react';
import {
  listTenants,
  createTenant,
  updateTenant,
  issueSetupCode,
  listSetupCodes,
  revokeSetupCode,
  getAuditLog,
  type Tenant,
} from '../services/platformService';

type AdminView = 'tenants' | 'audit';

export function PlatformAdminView({ onLogout }: { onLogout: () => void }): React.ReactElement {
  const [currentView, setCurrentView] = useState<AdminView>('tenants');
  const [selectedTenant, setSelectedTenant] = useState<Tenant | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [newTenantName, setNewTenantName] = useState('');

  const qc = useQueryClient();

  const tenantsQuery = useQuery({
    queryKey: ['platform-tenants'],
    queryFn: listTenants,
    staleTime: 30_000,
  });

  const auditLogQuery = useQuery({
    queryKey: ['platform-audit-log'],
    queryFn: () => getAuditLog(100, 0),
    staleTime: 60_000,
  });

  const createTenantMutation = useMutation({
    mutationFn: createTenant,
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['platform-tenants'] });
      setShowCreateModal(false);
      setNewTenantName('');
    },
  });

  const updateTenantMutation = useMutation({
    mutationFn: ({
      id,
      updates,
    }: {
      id: string;
      updates: { name?: string; is_active?: boolean };
    }) => updateTenant(id, updates),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['platform-tenants'] });
    },
  });

  const filteredTenants = (tenantsQuery.data ?? []).filter((t) =>
    t.name.toLowerCase().includes(searchQuery.toLowerCase()),
  );

  const handleCreateTenant = (e: React.FormEvent): void => {
    e.preventDefault();
    if (!newTenantName.trim()) return;
    createTenantMutation.mutate(newTenantName.trim());
  };

  const handleToggleTenantActive = (tenant: Tenant): void => {
    updateTenantMutation.mutate({ id: tenant.id, updates: { is_active: !tenant.is_active } });
  };

  if (selectedTenant) {
    return (
      <TenantDetailView
        tenant={selectedTenant}
        onBack={() => setSelectedTenant(null)}
        onTenantUpdate={(updates) => {
          updateTenantMutation.mutate({ id: selectedTenant.id, updates });
          setSelectedTenant({ ...selectedTenant, ...updates });
        }}
      />
    );
  }

  return (
    <div className="platform-admin">
      <header className="platform-admin-header">
        <div className="platform-admin-brand">
          <Shield size={24} />
          <span>Platform Admin</span>
        </div>
        <div className="platform-admin-nav">
          <button
            className={`platform-nav-btn ${currentView === 'tenants' ? 'active' : ''}`}
            onClick={() => setCurrentView('tenants')}
          >
            <Building2 size={16} />
            Tenants
          </button>
          <button
            className={`platform-nav-btn ${currentView === 'audit' ? 'active' : ''}`}
            onClick={() => setCurrentView('audit')}
          >
            <History size={16} />
            Audit Log
          </button>
        </div>
        <button className="platform-logout-btn" onClick={onLogout}>
          Sign out
        </button>
      </header>

      <main className="platform-admin-main">
        {currentView === 'tenants' ? (
          <div className="platform-section">
            <div className="platform-section-header">
              <h2>Tenants</h2>
              <div className="platform-section-actions">
                <div className="platform-search">
                  <Search size={16} />
                  <input
                    placeholder="Search tenants…"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                  />
                </div>
                <button
                  className="platform-btn platform-btn--primary"
                  onClick={() => setShowCreateModal(true)}
                >
                  <Plus size={16} />
                  New Tenant
                </button>
              </div>
            </div>

            {tenantsQuery.isLoading ? (
              <div className="platform-loading">Loading tenants…</div>
            ) : tenantsQuery.error ? (
              <div className="platform-error">
                {tenantsQuery.error instanceof Error
                  ? tenantsQuery.error.message
                  : 'Failed to load tenants'}
                <button onClick={() => tenantsQuery.refetch()}>
                  <RefreshCw size={14} />
                  Retry
                </button>
              </div>
            ) : filteredTenants.length === 0 ? (
              <div className="platform-empty">
                {searchQuery
                  ? 'No tenants match your search.'
                  : 'No tenants yet. Create one to get started.'}
              </div>
            ) : (
              <div className="platform-list">
                {filteredTenants.map((tenant) => (
                  <div
                    key={tenant.id}
                    className="platform-list-item"
                    onClick={() => setSelectedTenant(tenant)}
                  >
                    <div className="platform-item-main">
                      <div className="platform-item-icon">
                        <Building2 size={20} />
                      </div>
                      <div className="platform-item-content">
                        <div className="platform-item-title">{tenant.name}</div>
                        <div className="platform-item-meta">
                          <span
                            className={`platform-status ${tenant.is_active ? 'active' : 'inactive'}`}
                          >
                            {tenant.is_active ? 'Active' : 'Disabled'}
                          </span>
                          <span className="platform-item-id">{tenant.id.slice(0, 8)}…</span>
                        </div>
                      </div>
                    </div>
                    <button
                      className="platform-item-action"
                      onClick={(e) => {
                        e.stopPropagation();
                        handleToggleTenantActive(tenant);
                      }}
                      title={tenant.is_active ? 'Disable tenant' : 'Enable tenant'}
                    >
                      {tenant.is_active ? <X size={16} /> : <Check size={16} />}
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        ) : (
          <div className="platform-section">
            <div className="platform-section-header">
              <h2>Audit Log</h2>
              <button
                className="platform-btn platform-btn--secondary"
                onClick={() => auditLogQuery.refetch()}
              >
                <RefreshCw size={16} />
                Refresh
              </button>
            </div>

            {auditLogQuery.isLoading ? (
              <div className="platform-loading">Loading audit log…</div>
            ) : auditLogQuery.error ? (
              <div className="platform-error">
                {auditLogQuery.error instanceof Error
                  ? auditLogQuery.error.message
                  : 'Failed to load audit log'}
              </div>
            ) : auditLogQuery.data?.length === 0 ? (
              <div className="platform-empty">No audit entries yet.</div>
            ) : (
              <div className="platform-audit-list">
                {auditLogQuery.data?.map((entry) => (
                  <div key={entry.id} className="platform-audit-item">
                    <div className="platform-audit-action">{entry.action}</div>
                    <div className="platform-audit-details">{entry.details || 'No details'}</div>
                    <div className="platform-audit-time">
                      {new Date(entry.created_at).toLocaleString()}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </main>

      {showCreateModal && (
        <div className="platform-modal-overlay" onClick={() => setShowCreateModal(false)}>
          <div className="platform-modal" onClick={(e) => e.stopPropagation()}>
            <div className="platform-modal-header">
              <h3>Create New Tenant</h3>
              <button onClick={() => setShowCreateModal(false)}>
                <X size={18} />
              </button>
            </div>
            <form className="platform-modal-form" onSubmit={handleCreateTenant}>
              <div className="platform-form-field">
                <label>Tenant Name</label>
                <input
                  type="text"
                  placeholder="e.g., Acme Corporation"
                  value={newTenantName}
                  onChange={(e) => setNewTenantName(e.target.value)}
                  required
                />
              </div>
              <div className="platform-modal-actions">
                <button type="button" onClick={() => setShowCreateModal(false)}>
                  Cancel
                </button>
                <button
                  type="submit"
                  className="platform-btn platform-btn--primary"
                  disabled={createTenantMutation.isPending}
                >
                  {createTenantMutation.isPending ? 'Creating…' : 'Create Tenant'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}

function TenantDetailView({
  tenant,
  onBack,
  onTenantUpdate,
}: {
  tenant: Tenant;
  onBack: () => void;
  onTenantUpdate: (updates: { name?: string; is_active?: boolean }) => void;
}): React.ReactElement {
  const qc = useQueryClient();
  const [showIssueModal, setShowIssueModal] = useState(false);
  const [expiresIn, setExpiresIn] = useState<number | null>(null);

  const setupCodesQuery = useQuery({
    queryKey: ['platform-setup-codes', tenant.id],
    queryFn: () => listSetupCodes(tenant.id),
    staleTime: 30_000,
  });

  const issueCodeMutation = useMutation({
    mutationFn: () => issueSetupCode(tenant.id, expiresIn),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['platform-setup-codes', tenant.id] });
      setShowIssueModal(false);
      setExpiresIn(null);
    },
  });

  const revokeCodeMutation = useMutation({
    mutationFn: (codeId: string) => revokeSetupCode(tenant.id, codeId),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['platform-setup-codes', tenant.id] });
    },
  });

  const handleIssueCode = (e: React.FormEvent): void => {
    e.preventDefault();
    issueCodeMutation.mutate();
  };

  return (
    <div className="platform-admin">
      <header className="platform-admin-header">
        <button className="platform-back-btn" onClick={onBack}>
          <ChevronRight size={20} />
          Back to Tenants
        </button>
        <div className="platform-admin-brand">
          <Building2 size={20} />
          <span>{tenant.name}</span>
        </div>
      </header>

      <main className="platform-admin-main">
        <div className="platform-section">
          <div className="platform-section-header">
            <h2>Tenant Details</h2>
            <div className="platform-section-actions">
              <span className={`platform-status ${tenant.is_active ? 'active' : 'inactive'}`}>
                {tenant.is_active ? 'Active' : 'Disabled'}
              </span>
              <button
                className="platform-btn platform-btn--secondary"
                onClick={() => onTenantUpdate({ is_active: !tenant.is_active })}
              >
                {tenant.is_active ? 'Disable' : 'Enable'}
              </button>
            </div>
          </div>

          <div className="platform-detail-grid">
            <div className="platform-detail-item">
              <label>Tenant ID</label>
              <code>{tenant.id}</code>
            </div>
            <div className="platform-detail-item">
              <label>Name</label>
              <input
                type="text"
                value={tenant.name}
                onChange={(e) => onTenantUpdate({ name: e.target.value })}
                onBlur={(e) => onTenantUpdate({ name: e.target.value })}
              />
            </div>
            <div className="platform-detail-item">
              <label>Created</label>
              <span>{new Date(tenant.created_at).toLocaleString()}</span>
            </div>
            <div className="platform-detail-item">
              <label>Last Updated</label>
              <span>{new Date(tenant.updated_at).toLocaleString()}</span>
            </div>
          </div>
        </div>

        <div className="platform-section">
          <div className="platform-section-header">
            <h2>Setup Codes</h2>
            <button
              className="platform-btn platform-btn--primary"
              onClick={() => setShowIssueModal(true)}
            >
              <Key size={16} />
              Issue Setup Code
            </button>
          </div>

          {setupCodesQuery.isLoading ? (
            <div className="platform-loading">Loading setup codes…</div>
          ) : setupCodesQuery.data?.length === 0 ? (
            <div className="platform-empty">No setup codes issued yet.</div>
          ) : (
            <div className="platform-list">
              {setupCodesQuery.data?.map((code) => (
                <div key={code.id} className="platform-list-item">
                  <div className="platform-item-main">
                    <div className="platform-item-icon">
                      <Key size={18} />
                    </div>
                    <div className="platform-item-content">
                      <div className="platform-item-title">{code.id.slice(0, 8)}…</div>
                      <div className="platform-item-meta">
                        {code.revoked_at ? (
                          <span className="platform-status revoked">Revoked</span>
                        ) : code.expires_at && new Date(code.expires_at) < new Date() ? (
                          <span className="platform-status expired">Expired</span>
                        ) : (
                          <span className="platform-status active">Active</span>
                        )}
                        <span className="platform-item-time">
                          Created {new Date(code.created_at).toLocaleString()}
                        </span>
                      </div>
                    </div>
                  </div>
                  {!code.revoked_at && (
                    <button
                      className="platform-item-action platform-item-action--danger"
                      onClick={() => revokeCodeMutation.mutate(code.id)}
                      title="Revoke code"
                    >
                      <Trash2 size={16} />
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      </main>

      {showIssueModal && (
        <div className="platform-modal-overlay" onClick={() => setShowIssueModal(false)}>
          <div className="platform-modal" onClick={(e) => e.stopPropagation()}>
            <div className="platform-modal-header">
              <h3>Issue Setup Code</h3>
              <button onClick={() => setShowIssueModal(false)}>
                <X size={18} />
              </button>
            </div>
            <form className="platform-modal-form" onSubmit={handleIssueCode}>
              <div className="platform-form-field">
                <label>Expires In (seconds, leave empty for no expiry)</label>
                <input
                  type="number"
                  placeholder="e.g., 86400 for 24 hours"
                  value={expiresIn ?? ''}
                  onChange={(e) => setExpiresIn(e.target.value ? Number(e.target.value) : null)}
                  min="1"
                />
              </div>
              <div className="platform-modal-actions">
                <button type="button" onClick={() => setShowIssueModal(false)}>
                  Cancel
                </button>
                <button
                  type="submit"
                  className="platform-btn platform-btn--primary"
                  disabled={issueCodeMutation.isPending}
                >
                  {issueCodeMutation.isPending ? 'Issuing…' : 'Issue Code'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
