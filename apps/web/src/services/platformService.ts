/**
 * Platform Admin API service — wraps the platform admin endpoints.
 *
 * These endpoints require a platform admin token (separate from tenant tokens).
 */

import { api } from './apiClient';

export interface PlatformLoginResponse {
  access_token: string;
  token_type: string;
}

export interface Tenant {
  id: string;
  name: string;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

export interface SetupCode {
  id: string;
  code_hash: string;
  expires_at: string | null;
  revoked_at: string | null;
  created_at: string;
}

export interface SetupCodeCreated extends SetupCode {
  code: string;
}

export interface AuditLogEntry {
  id: number;
  admin_id: number;
  action: string;
  details: string | null;
  created_at: string;
}

export async function platformLogin(
  username: string,
  password: string,
): Promise<PlatformLoginResponse> {
  return api.post<PlatformLoginResponse>('/platform/auth/login', { username, password });
}

export async function listTenants(): Promise<Tenant[]> {
  return api.get<Tenant[]>('/platform/tenants');
}

export async function getTenant(tenantId: string): Promise<Tenant> {
  return api.get<Tenant>(`/platform/tenants/${tenantId}`);
}

export async function createTenant(name: string): Promise<Tenant> {
  return api.post<Tenant>('/platform/tenants', { name });
}

export async function updateTenant(
  tenantId: string,
  updates: { name?: string; is_active?: boolean },
): Promise<Tenant> {
  return api.put<Tenant>(`/platform/tenants/${tenantId}`, updates);
}

export async function issueSetupCode(
  tenantId: string,
  expiresInSeconds: number | null = null,
): Promise<SetupCodeCreated> {
  return api.post<SetupCodeCreated>(`/platform/tenants/${tenantId}/setup-codes`, {
    expires_in_seconds: expiresInSeconds,
  });
}

export async function listSetupCodes(tenantId: string): Promise<SetupCode[]> {
  return api.get<SetupCode[]>(`/platform/tenants/${tenantId}/setup-codes`);
}

export async function revokeSetupCode(codeId: string): Promise<void> {
  return api.post<void>(`/platform/setup-codes/${codeId}/revoke`, {});
}

export async function getAuditLog(limit = 100, offset = 0): Promise<AuditLogEntry[]> {
  const params = new URLSearchParams({ limit: String(limit), offset: String(offset) });
  return api.get<AuditLogEntry[]>(`/platform/audit?${params.toString()}`);
}
