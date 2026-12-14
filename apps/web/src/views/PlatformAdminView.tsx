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
  ChevronRight,
  Trash2,
  Check,
  X,
  RefreshCw,
  Shield,
  Building2,
  Key,
  History,
  Copy,
} from 'lucide-react';
import { Button, TextInput, Card, Modal, EmptyState, Badge } from '@invenTory/ui';
import {
  listTenants,
  createTenant,
  updateTenant,
  issueSetupCode,
  listSetupCodes,
  revokeSetupCode,
  getAuditLog,
  type Tenant,
  type SetupCodeCreated,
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
          <Button
            variant={currentView === 'tenants' ? 'primary' : 'ghost'}
            size="sm"
            onClick={() => setCurrentView('tenants')}
          >
            <Building2 size={16} />
            Tenants
          </Button>
          <Button
            variant={currentView === 'audit' ? 'primary' : 'ghost'}
            size="sm"
            onClick={() => setCurrentView('audit')}
          >
            <History size={16} />
            Audit Log
          </Button>
        </div>
        <Button variant="ghost" size="sm" onClick={onLogout}>
          Sign out
        </Button>
      </header>

      <main className="platform-admin-main">
        {currentView === 'tenants' ? (
          <Card>
            <div className="platform-section-header">
              <h2>Tenants</h2>
              <div className="platform-section-actions">
                <TextInput
                  placeholder="Search tenants…"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  style={{ width: '240px' }}
                />
                <Button variant="primary" size="sm" onClick={() => setShowCreateModal(true)}>
                  <Plus size={16} />
                  New Tenant
                </Button>
              </div>
            </div>

            {tenantsQuery.isLoading ? (
              <EmptyState heading="Loading tenants…" variant="loading" />
            ) : tenantsQuery.error ? (
              <EmptyState
                heading="Failed to load tenants"
                body={
                  tenantsQuery.error instanceof Error ? tenantsQuery.error.message : 'Unknown error'
                }
                variant="error"
                action={
                  <Button variant="secondary" onClick={() => tenantsQuery.refetch()}>
                    <RefreshCw size={14} />
                    Retry
                  </Button>
                }
              />
            ) : filteredTenants.length === 0 ? (
              <EmptyState
                heading={searchQuery ? 'No tenants match your search' : 'No tenants yet'}
                body={searchQuery ? '' : 'Create a tenant to get started'}
                action={
                  !searchQuery && (
                    <Button variant="primary" onClick={() => setShowCreateModal(true)}>
                      <Plus size={16} />
                      Create Tenant
                    </Button>
                  )
                }
                variant={searchQuery ? 'search' : 'default'}
              />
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
                          <Badge status={tenant.is_active ? 'ACTIVE' : 'INACTIVE'} />
                          <span className="platform-item-id">{tenant.id.slice(0, 8)}…</span>
                        </div>
                      </div>
                    </div>
                    <Button
                      variant="ghost"
                      size="sm"
                      iconOnly
                      onClick={(e) => {
                        e.stopPropagation();
                        handleToggleTenantActive(tenant);
                      }}
                      title={tenant.is_active ? 'Disable tenant' : 'Enable tenant'}
                    >
                      {tenant.is_active ? <X size={16} /> : <Check size={16} />}
                    </Button>
                  </div>
                ))}
              </div>
            )}
          </Card>
        ) : (
          <Card>
            <div className="platform-section-header">
              <h2>Audit Log</h2>
              <Button variant="secondary" size="sm" onClick={() => auditLogQuery.refetch()}>
                <RefreshCw size={16} />
                Refresh
              </Button>
            </div>

            {auditLogQuery.isLoading ? (
              <EmptyState heading="Loading audit log…" variant="loading" />
            ) : auditLogQuery.error ? (
              <EmptyState
                heading="Failed to load audit log"
                body={
                  auditLogQuery.error instanceof Error
                    ? auditLogQuery.error.message
                    : 'Unknown error'
                }
                variant="error"
              />
            ) : auditLogQuery.data?.length === 0 ? (
              <EmptyState heading="No audit entries yet" variant="default" />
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
          </Card>
        )}
      </main>

      <Modal
        isOpen={showCreateModal}
        onClose={() => setShowCreateModal(false)}
        title="Create New Tenant"
        size="sm"
        footer={
          <>
            <Button variant="secondary" onClick={() => setShowCreateModal(false)}>
              Cancel
            </Button>
            <Button
              variant="primary"
              onClick={handleCreateTenant}
              disabled={createTenantMutation.isPending}
              loading={createTenantMutation.isPending}
            >
              Create Tenant
            </Button>
          </>
        }
      >
        <TextInput
          label="Tenant Name"
          placeholder="e.g., Acme Corporation"
          value={newTenantName}
          onChange={(e) => setNewTenantName(e.target.value)}
          required
        />
      </Modal>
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
  const [newlyCreatedCode, setNewlyCreatedCode] = useState<SetupCodeCreated | null>(null);

  const setupCodesQuery = useQuery({
    queryKey: ['platform-setup-codes', tenant.id],
    queryFn: () => listSetupCodes(tenant.id),
    staleTime: 30_000,
  });

  const issueCodeMutation = useMutation({
    mutationFn: () => issueSetupCode(tenant.id, expiresIn),
    onSuccess: (data) => {
      qc.invalidateQueries({ queryKey: ['platform-setup-codes', tenant.id] });
      setNewlyCreatedCode(data);
      setShowIssueModal(false);
      setExpiresIn(null);
    },
  });

  const revokeCodeMutation = useMutation({
    mutationFn: (codeId: string) => revokeSetupCode(codeId),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['platform-setup-codes', tenant.id] });
    },
  });

  const handleIssueCode = (e: React.FormEvent): void => {
    e.preventDefault();
    issueCodeMutation.mutate();
  };

  const handleCopyCode = async (): Promise<void> => {
    if (newlyCreatedCode?.code) {
      try {
        await navigator.clipboard.writeText(newlyCreatedCode.code);
      } catch {
        // Fallback for older browsers
        const textArea = document.createElement('textarea');
        textArea.value = newlyCreatedCode.code;
        document.body.appendChild(textArea);
        textArea.select();
        document.execCommand('copy');
        document.body.removeChild(textArea);
      }
    }
  };

  return (
    <div className="platform-admin">
      <header className="platform-admin-header">
        <Button variant="ghost" size="sm" onClick={onBack}>
          <ChevronRight size={20} />
          Back to Tenants
        </Button>
        <div className="platform-admin-brand">
          <Building2 size={20} />
          <span>{tenant.name}</span>
        </div>
      </header>

      <main className="platform-admin-main">
        <Card>
          <div className="platform-section-header">
            <h2>Tenant Details</h2>
            <div className="platform-section-actions">
              <Badge status={tenant.is_active ? 'ACTIVE' : 'INACTIVE'} />
              <Button
                variant="secondary"
                size="sm"
                onClick={() => onTenantUpdate({ is_active: !tenant.is_active })}
              >
                {tenant.is_active ? 'Disable' : 'Enable'}
              </Button>
            </div>
          </div>

          <div className="platform-detail-grid">
            <div className="platform-detail-item">
              <label>Tenant ID</label>
              <code>{tenant.id}</code>
            </div>
            <div className="platform-detail-item">
              <label>Name</label>
              <TextInput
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
        </Card>

        <Card>
          <div className="platform-section-header">
            <h2>Setup Codes</h2>
            <Button variant="primary" size="sm" onClick={() => setShowIssueModal(true)}>
              <Key size={16} />
              Issue Setup Code
            </Button>
          </div>

          {newlyCreatedCode && (
            <div
              style={{
                marginBottom: '20px',
                padding: '16px',
                background: 'var(--it-bg)',
                border: '1px solid var(--it-border)',
                borderRadius: '8px',
              }}
            >
              <div
                style={{
                  fontSize: '12px',
                  fontWeight: 600,
                  marginBottom: '8px',
                  color: 'var(--it-text-secondary)',
                }}
              >
                New Setup Code (copy this before closing)
              </div>
              <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
                <code
                  style={{
                    flex: 1,
                    padding: '8px 12px',
                    background: 'var(--it-card)',
                    border: '1px solid var(--it-border)',
                    borderRadius: '4px',
                    fontSize: '16px',
                    fontFamily: 'var(--it-font-mono)',
                    wordBreak: 'break-all',
                  }}
                >
                  {newlyCreatedCode.code}
                </code>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={handleCopyCode}
                  title="Copy to clipboard"
                >
                  <Copy size={16} />
                </Button>
              </div>
              <div
                style={{ fontSize: '11px', color: 'var(--it-text-secondary)', marginTop: '8px' }}
              >
                Expires:{' '}
                {newlyCreatedCode.expires_at
                  ? new Date(newlyCreatedCode.expires_at).toLocaleString()
                  : 'Never'}
              </div>
            </div>
          )}

          {setupCodesQuery.isLoading ? (
            <EmptyState heading="Loading setup codes…" variant="loading" />
          ) : setupCodesQuery.data?.length === 0 ? (
            <EmptyState heading="No setup codes issued yet" variant="default" />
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
                          <Badge status="INACTIVE" label="Revoked" />
                        ) : code.expires_at && new Date(code.expires_at) < new Date() ? (
                          <Badge status="INACTIVE" label="Expired" />
                        ) : (
                          <Badge status="ACTIVE" />
                        )}
                        <span className="platform-item-time">
                          Created {new Date(code.created_at).toLocaleString()}
                        </span>
                      </div>
                    </div>
                  </div>
                  {!code.revoked_at && (
                    <Button
                      variant="destructive"
                      size="sm"
                      iconOnly
                      onClick={() => revokeCodeMutation.mutate(code.id)}
                      title="Revoke code"
                    >
                      <Trash2 size={16} />
                    </Button>
                  )}
                </div>
              ))}
            </div>
          )}
        </Card>
      </main>

      <Modal
        isOpen={showIssueModal}
        onClose={() => setShowIssueModal(false)}
        title="Issue Setup Code"
        size="sm"
        footer={
          <>
            <Button variant="secondary" onClick={() => setShowIssueModal(false)}>
              Cancel
            </Button>
            <Button
              variant="primary"
              onClick={handleIssueCode}
              disabled={issueCodeMutation.isPending}
              loading={issueCodeMutation.isPending}
            >
              Issue Code
            </Button>
          </>
        }
      >
        <TextInput
          label="Expires In (seconds, leave empty for no expiry)"
          type="number"
          placeholder="e.g., 86400 for 24 hours"
          value={expiresIn ?? ''}
          onChange={(e) => setExpiresIn(e.target.value ? Number(e.target.value) : null)}
          min="1"
        />
      </Modal>
    </div>
  );
}
