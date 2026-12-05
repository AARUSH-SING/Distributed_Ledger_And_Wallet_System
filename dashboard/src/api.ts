const API = import.meta.env.VITE_API_URL ?? (
  typeof window !== 'undefined' && window.location.hostname !== 'localhost' && window.location.hostname !== '127.0.0.1'
    ? ''
    : 'http://localhost:3001'
);
const TENANT = '00000000-0000-0000-0000-000000000001';

async function api<T>(path: string, options?: RequestInit): Promise<T> {
  const res = await fetch(`${API}${path}`, {
    headers: { 'Content-Type': 'application/json', ...options?.headers },
    ...options,
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? 'API error');
  return data as T;
}

export function formatMoney(minor: number, currency = 'USD') {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(minor / 100);
}

export interface Wallet {
  id: string;
  owner_id: string;
  owner_type: string;
  account_type: string;
  currency: string;
  status: string;
}

export interface Balance {
  posted_balance_minor: number;
  available_balance_minor: number;
  held_balance_minor: number;
  pending_balance_minor: number;
}

export interface IntegrityReport {
  unbalanced_transactions: number;
  balance_drift_accounts: number;
  unreconciled_items: number;
  open_recon_cases: number;
  active_holds: number;
  expired_holds: number;
  suspense_total_minor: number;
  anomalies: Array<{ type: string; severity: string; description: string }>;
}

export interface ReconCase {
  id: string;
  source: string;
  case_type: string;
  severity: string;
  status: string;
  description: string;
  expected_amount_minor: number;
  currency: string;
  detected_at: string;
}

export const apiClient = {
  getWallets: () => api<Wallet[]>(`/api/v1/wallets?tenant_id=${TENANT}`),
  createWallet: (
    ownerId: string,
    currency = 'USD',
    accountType: 'user_wallet' | 'merchant_wallet' = 'user_wallet'
  ) =>
    api<Wallet>('/api/v1/wallets', {
      method: 'POST',
      body: JSON.stringify({
        owner_id: ownerId,
        owner_type: accountType === 'merchant_wallet' ? 'merchant' : 'user',
        account_type: accountType,
        currency,
        tenant_id: TENANT,
      }),
    }),
  getBalance: (id: string) => api<Balance>(`/api/v1/wallets/${id}/balance`),
  getStatement: (id: string) => api<unknown[]>(`/api/v1/wallets/${id}/statement`),
  transfer: (body: Record<string, unknown>) =>
    api('/api/v1/transfers', { method: 'POST', body: JSON.stringify({ ...body, tenant_id: TENANT }) }),
  deposit: (body: Record<string, unknown>) =>
    api('/api/v1/deposits', { method: 'POST', body: JSON.stringify({ ...body, tenant_id: TENANT }) }),
  getIntegrity: () => api<IntegrityReport>(`/api/v1/integrity?tenant_id=${TENANT}`),
  getReconCases: () => api<ReconCase[]>(`/api/v1/reconciliation/cases?tenant_id=${TENANT}`),
  getAudit: () => api<unknown[]>(`/api/v1/audit?tenant_id=${TENANT}`),
  postTransaction: (body: Record<string, unknown>) =>
    api('/api/v1/post', { method: 'POST', body: JSON.stringify({ ...body, tenant_id: TENANT }) }),
  askAI: (query: string) =>
    api<{ sql?: string; answer: string; data?: any[] }>('/api/v1/ai/query', {
      method: 'POST',
      body: JSON.stringify({ query, tenant_id: TENANT }),
    }),
  generateAiSummary: (caseId: string) =>
    api<{ summary: string }>(`/api/v1/ai/cases/${caseId}/summary`, {
      method: 'POST',
      body: JSON.stringify({ tenant_id: TENANT }),
    }),
  resolveCase: (caseId: string, notes: string) =>
    api(`/api/v1/reconciliation/cases/${caseId}/resolve`, {
      method: 'POST',
      body: JSON.stringify({ notes, resolved_by: 'ops_dashboard' }),
    }),
};
