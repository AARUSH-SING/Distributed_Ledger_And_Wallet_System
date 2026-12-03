import { useState, useEffect, useCallback } from 'react';
import {
  apiClient,
  formatMoney,
  type Wallet,
  type Balance,
  type IntegrityReport,
  type ReconCase,
} from './api';

type View = 'overview' | 'wallets' | 'posting' | 'reconciliation' | 'audit' | 'workbench';
type DrawerMode = null | 'create-wallet' | 'deposit';

interface EntryLineBuilder {
  account_id: string;
  direction: 'debit' | 'credit';
  amount: string;
  currency: string;
}

interface QueryRun {
  id: number;
  prompt: string;
  answer: string;
  sql?: string;
  rows?: Record<string, unknown>[];
  executedAt: string;
  error?: boolean;
}

const VIEW_META: Record<View, { title: string; subtitle: string }> = {
  overview: { title: 'Overview', subtitle: 'Ledger invariants, balances, and operational alerts' },
  wallets: { title: 'Accounts & Wallets', subtitle: 'Chart of accounts and real-time balance snapshots' },
  posting: { title: 'Journal Posting', subtitle: 'Transfers and multi-leg double-entry transactions' },
  reconciliation: { title: 'Reconciliation', subtitle: 'External statement discrepancies and suspense queue' },
  audit: { title: 'Audit Log', subtitle: 'Append-only record of state mutations' },
  workbench: { title: 'SQL Workbench', subtitle: 'Read-only natural language queries against Postgres' },
};

function severityBadgeClass(severity: string): string {
  if (severity === 'high' || severity === 'critical') return 'badge badge-danger';
  if (severity === 'medium') return 'badge badge-warn';
  return 'badge badge-ok';
}

export default function App() {
  const [view, setView] = useState<View>('overview');
  const [drawer, setDrawer] = useState<DrawerMode>(null);

  const [wallets, setWallets] = useState<Wallet[]>([]);
  const [balances, setBalances] = useState<Record<string, Balance>>({});
  const [integrity, setIntegrity] = useState<IntegrityReport | null>(null);
  const [cases, setCases] = useState<ReconCase[]>([]);
  const [audit, setAudit] = useState<unknown[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [lastSynced, setLastSynced] = useState<string>('');

  const refresh = useCallback(async () => {
    try {
      setLoading(true);
      const [w, i, c, a] = await Promise.all([
        apiClient.getWallets(),
        apiClient.getIntegrity(),
        apiClient.getReconCases(),
        apiClient.getAudit(),
      ]);
      setWallets(w);
      setIntegrity(i);
      setCases(c);
      setAudit(a);
      setError('');
      setLastSynced(new Date().toLocaleTimeString([], { hour12: false }));

      const balanceResults = await Promise.allSettled(
        w.map(async (wallet) => ({ id: wallet.id, balance: await apiClient.getBalance(wallet.id) }))
      );
      const nextBalances: Record<string, Balance> = {};
      balanceResults.forEach((res) => {
        if (res.status === 'fulfilled') {
          nextBalances[res.value.id] = res.value.balance;
        }
      });
      setBalances(nextBalances);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to synchronize ledger state');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const openCasesCount = cases.filter((c) => c.status === 'open').length;
  const healthy = integrity
    ? integrity.unbalanced_transactions === 0 && integrity.balance_drift_accounts === 0
    : true;

  return (
    <div className="shell">
      <aside className="sidebar">
        <div className="sidebar-brand">
          <div className="brand-mark">FL</div>
          <span className="brand-name">FinLego</span>
          <span className="brand-tag">LEDGER</span>
        </div>

        <nav className="sidebar-nav">
          <div>
            <div className="nav-group-label">Ledger</div>
            <div className="nav-list">
              <button
                className={`nav-item ${view === 'overview' ? 'active' : ''}`}
                onClick={() => setView('overview')}
              >
                <span>Overview</span>
              </button>
              <button
                className={`nav-item ${view === 'wallets' ? 'active' : ''}`}
                onClick={() => setView('wallets')}
              >
                <span>Accounts</span>
                <span className="nav-count">{wallets.length}</span>
              </button>
              <button
                className={`nav-item ${view === 'posting' ? 'active' : ''}`}
                onClick={() => setView('posting')}
              >
                <span>Journal Posting</span>
              </button>
            </div>
          </div>

          <div>
            <div className="nav-group-label">Operations</div>
            <div className="nav-list">
              <button
                className={`nav-item ${view === 'reconciliation' ? 'active' : ''}`}
                onClick={() => setView('reconciliation')}
              >
                <span>Reconciliation</span>
                {openCasesCount > 0 && <span className="nav-count alert">{openCasesCount}</span>}
              </button>
              <button
                className={`nav-item ${view === 'audit' ? 'active' : ''}`}
                onClick={() => setView('audit')}
              >
                <span>Audit Log</span>
              </button>
            </div>
          </div>

          <div>
            <div className="nav-group-label">Diagnostics</div>
            <div className="nav-list">
              <button
                className={`nav-item ${view === 'workbench' ? 'active' : ''}`}
                onClick={() => setView('workbench')}
              >
                <span>SQL Workbench</span>
              </button>
            </div>
          </div>
        </nav>

        <div className="sidebar-footer">
          <div className="health-pill">
            <span className={`status-dot ${healthy ? 'ok' : 'danger'}`} />
            <span>{healthy ? 'Invariants verified' : 'Integrity mismatch'}</span>
          </div>
          <div className="sync-meta">
            {loading ? 'Syncing...' : lastSynced ? `Synced ${lastSynced}` : 'Not synced'}
          </div>
        </div>
      </aside>

      <div className="workspace">
        <header className="topbar">
          <div className="topbar-title">
            <h1>{VIEW_META[view].title}</h1>
            <span className="topbar-subtitle">{VIEW_META[view].subtitle}</span>
          </div>
          <div className="topbar-actions">
            <button className="btn" onClick={() => setDrawer('create-wallet')}>
              New Wallet
            </button>
            <button className="btn" onClick={() => setDrawer('deposit')}>
              Treasury Deposit
            </button>
            <button className="btn btn-primary" onClick={() => setView('posting')}>
              Post Entry
            </button>
            <button className="btn btn-ghost" onClick={refresh} disabled={loading}>
              Refresh
            </button>
          </div>
        </header>

        <main className="content">
          {error && <div className="banner banner-error">{error}</div>}

          {view === 'overview' && integrity && (
            <OverviewView
              integrity={integrity}
              wallets={wallets}
              balances={balances}
              cases={cases}
              onNavigate={setView}
            />
          )}

          {view === 'wallets' && (
            <WalletsView
              wallets={wallets}
              balances={balances}
              onOpenDrawer={setDrawer}
            />
          )}

          {view === 'posting' && <PostingView wallets={wallets} onRefresh={refresh} />}

          {view === 'reconciliation' && (
            <ReconciliationView cases={cases} onRefresh={refresh} />
          )}

          {view === 'audit' && <AuditView entries={audit} />}

          {view === 'workbench' && <SqlWorkbenchView />}
        </main>
      </div>

      {drawer && (
        <ActionDrawer
          mode={drawer}
          wallets={wallets}
          onClose={() => setDrawer(null)}
          onSuccess={() => {
            setDrawer(null);
            refresh();
          }}
        />
      )}
    </div>
  );
}

function OverviewView({
  integrity,
  wallets,
  balances,
  cases,
  onNavigate,
}: {
  integrity: IntegrityReport;
  wallets: Wallet[];
  balances: Record<string, Balance>;
  cases: ReconCase[];
  onNavigate: (v: View) => void;
}) {
  const healthy =
    integrity.unbalanced_transactions === 0 && integrity.balance_drift_accounts === 0;

  const totalPostedMinor = wallets.reduce(
    (sum, w) => sum + (balances[w.id]?.posted_balance_minor ?? 0),
    0
  );

  return (
    <div>
      <div className={`invariant-strip ${healthy ? 'ok' : 'danger'}`}>
        <div className="invariant-left">
          <span className={`status-dot ${healthy ? 'ok' : 'danger'}`} />
          <span>
            {healthy
              ? 'Subledger balanced â€” debits equal credits across all posted transactions'
              : 'Integrity exception detected â€” inspect unbalanced transactions or snapshot drift'}
          </span>
        </div>
        <div className="invariant-right">
          unbalanced={integrity.unbalanced_transactions} &middot; drift=
          {integrity.balance_drift_accounts} &middot; expired_holds={integrity.expired_holds}
        </div>
      </div>

      <div className="kpi-grid">
        <div className="kpi-cell">
          <span className="kpi-label">Total Posted Balances</span>
          <span className="kpi-value">{formatMoney(totalPostedMinor)}</span>
          <span className="kpi-sub">{wallets.length} active ledger accounts</span>
        </div>
        <div className="kpi-cell">
          <span className="kpi-label">Suspense Balance</span>
          <span className={`kpi-value ${integrity.suspense_total_minor > 0 ? 'alert' : ''}`}>
            {formatMoney(integrity.suspense_total_minor)}
          </span>
          <span className="kpi-sub">{integrity.unreconciled_items} unreconciled items</span>
        </div>
        <div className="kpi-cell">
          <span className="kpi-label">Open Recon Cases</span>
          <span className={`kpi-value ${integrity.open_recon_cases > 0 ? 'alert' : ''}`}>
            {integrity.open_recon_cases}
          </span>
          <span className="kpi-sub">{cases.length} total tracked cases</span>
        </div>
        <div className="kpi-cell">
          <span className="kpi-label">Authorization Holds</span>
          <span className={`kpi-value ${integrity.expired_holds > 0 ? 'alert' : ''}`}>
            {integrity.active_holds}
          </span>
          <span className="kpi-sub">{integrity.expired_holds} expired pending release</span>
        </div>
      </div>

      <div className="split-overview">
        <section className="panel">
          <div className="panel-header">
            <h2>Account Snapshots</h2>
            <button className="btn btn-sm btn-ghost" onClick={() => onNavigate('wallets')}>
              View all
            </button>
          </div>
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Owner</th>
                  <th>Type</th>
                  <th className="num">Posted</th>
                  <th className="num">Available</th>
                  <th className="num">Held</th>
                </tr>
              </thead>
              <tbody>
                {wallets.slice(0, 8).map((w) => {
                  const b = balances[w.id];
                  return (
                    <tr key={w.id}>
                      <td><span className="code-chip">{w.owner_id}</span></td>
                      <td className="muted">{w.account_type}</td>
                      <td className="num">{b ? formatMoney(b.posted_balance_minor, w.currency) : 'â€”'}</td>
                      <td className="num">{b ? formatMoney(b.available_balance_minor, w.currency) : 'â€”'}</td>
                      <td className="num muted">{b ? formatMoney(b.held_balance_minor, w.currency) : 'â€”'}</td>
                    </tr>
                  );
                })}
                {wallets.length === 0 && (
                  <tr>
                    <td colSpan={5} className="empty-state">No wallets provisioned yet.</td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </section>

        <section className="panel">
          <div className="panel-header">
            <h2>Risk & Anomaly Signals</h2>
            <span className="panel-meta">{integrity.anomalies?.length ?? 0} active</span>
          </div>
          {integrity.anomalies && integrity.anomalies.length > 0 ? (
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Signal</th>
                    <th>Severity</th>
                  </tr>
                </thead>
                <tbody>
                  {integrity.anomalies.map((a, idx) => (
                    <tr key={idx}>
                      <td>
                        <div className="mono" style={{ marginBottom: 2 }}>{a.type}</div>
                        <div className="muted">{a.description}</div>
                      </td>
                      <td>
                        <span className={severityBadgeClass(a.severity)}>{a.severity}</span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="empty-state">No anomalies reported by integrity views.</div>
          )}
        </section>
      </div>
    </div>
  );
}

function WalletsView({
  wallets,
  balances,
  onOpenDrawer,
}: {
  wallets: Wallet[];
  balances: Record<string, Balance>;
  onOpenDrawer: (mode: DrawerMode) => void;
}) {
  const [filter, setFilter] = useState('');

  const filtered = wallets.filter(
    (w) =>
      w.owner_id.toLowerCase().includes(filter.toLowerCase()) ||
      w.account_type.toLowerCase().includes(filter.toLowerCase())
  );

  return (
    <section className="panel">
      <div className="panel-header">
        <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          <h2>Ledger Accounts ({filtered.length})</h2>
          <input
            placeholder="Filter by owner or type..."
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            style={{ width: 220, padding: '4px 9px', fontSize: 12 }}
          />
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <button className="btn btn-sm" onClick={() => onOpenDrawer('create-wallet')}>
            Create Wallet
          </button>
          <button className="btn btn-sm btn-primary" onClick={() => onOpenDrawer('deposit')}>
            Deposit Funds
          </button>
        </div>
      </div>

      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>Owner ID</th>
              <th>Account ID</th>
              <th>Type</th>
              <th>CCY</th>
              <th className="num">Posted</th>
              <th className="num">Available</th>
              <th className="num">Held</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            {filtered.map((w) => {
              const b = balances[w.id];
              return (
                <tr key={w.id}>
                  <td><span className="code-chip">{w.owner_id}</span></td>
                  <td className="mono muted">{w.id.slice(0, 8)}...{w.id.slice(-4)}</td>
                  <td>{w.account_type}</td>
                  <td className="mono">{w.currency}</td>
                  <td className="num">{b ? formatMoney(b.posted_balance_minor, w.currency) : 'â€”'}</td>
                  <td className="num">{b ? formatMoney(b.available_balance_minor, w.currency) : 'â€”'}</td>
                  <td className="num muted">{b ? formatMoney(b.held_balance_minor, w.currency) : 'â€”'}</td>
                  <td>
                    <span className={`badge ${w.status === 'active' ? 'badge-ok' : 'badge-danger'}`}>
                      {w.status}
                    </span>
                  </td>
                </tr>
              );
            })}
            {filtered.length === 0 && (
              <tr>
                <td colSpan={8} className="empty-state">No matching accounts.</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function PostingView({ wallets, onRefresh }: { wallets: Wallet[]; onRefresh: () => void }) {
  const [mode, setMode] = useState<'transfer' | 'journal'>('transfer');

  // Simple transfer state
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [amount, setAmount] = useState('');
  const [description, setDescription] = useState('');
  const [transferFeedback, setTransferFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  // Multi-leg double-entry composer state
  const [txType, setTxType] = useState('transfer');
  const [txDesc, setTxDesc] = useState('');
  const [txActor, setTxActor] = useState('ops_dashboard');
  const [lines, setLines] = useState<EntryLineBuilder[]>([
    { account_id: '', direction: 'debit', amount: '', currency: 'USD' },
    { account_id: '', direction: 'credit', amount: '', currency: 'USD' },
  ]);
  const [journalFeedback, setJournalFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  const submitTransfer = async () => {
    try {
      await apiClient.transfer({
        from_account_id: from,
        to_account_id: to,
        amount_minor: Math.round(parseFloat(amount) * 100),
        currency: 'USD',
        idempotency_key: `xfer-${Date.now()}`,
        description: description || 'Dashboard transfer',
      });
      setTransferFeedback({ ok: true, text: 'Transfer posted and snapshots updated.' });
      setAmount('');
      setDescription('');
      onRefresh();
    } catch (e) {
      setTransferFeedback({ ok: false, text: e instanceof Error ? e.message : 'Transfer failed' });
    }
  };

  const updateLine = (idx: number, key: keyof EntryLineBuilder, val: string) => {
    setLines((prev) => prev.map((line, i) => (i === idx ? { ...line, [key]: val } : line)));
  };

  const debitsSum = lines
    .filter((l) => l.direction === 'debit')
    .reduce((sum, l) => sum + Math.round((parseFloat(l.amount) || 0) * 100), 0);
  const creditsSum = lines
    .filter((l) => l.direction === 'credit')
    .reduce((sum, l) => sum + Math.round((parseFloat(l.amount) || 0) * 100), 0);
  const imbalance = Math.abs(debitsSum - creditsSum);
  const balanced = debitsSum === creditsSum && debitsSum > 0;
  const allAccountsSelected = lines.every((l) => l.account_id !== '');

  const submitJournal = async () => {
    if (!balanced || !allAccountsSelected) return;
    try {
      await apiClient.postTransaction({
        type: txType,
        description: txDesc,
        actor: txActor,
        idempotency_key: `post-${Date.now()}`,
        entries: lines.map((l) => ({
          account_id: l.account_id,
          direction: l.direction,
          amount_minor: Math.round(parseFloat(l.amount) * 100),
          currency: l.currency,
        })),
      });
      setJournalFeedback({ ok: true, text: 'Journal entry committed to immutable ledger.' });
      setLines([
        { account_id: '', direction: 'debit', amount: '', currency: 'USD' },
        { account_id: '', direction: 'credit', amount: '', currency: 'USD' },
      ]);
      setTxDesc('');
      onRefresh();
    } catch (e) {
      setJournalFeedback({
        ok: false,
        text: e instanceof Error ? e.message : 'Transaction posting failed',
      });
    }
  };

  return (
    <div>
      <div className="segmented">
        <button className={mode === 'transfer' ? 'active' : ''} onClick={() => setMode('transfer')}>
          Wallet Transfer
        </button>
        <button className={mode === 'journal' ? 'active' : ''} onClick={() => setMode('journal')}>
          Double-Entry Composer
        </button>
      </div>

      {mode === 'transfer' ? (
        <section className="panel" style={{ maxWidth: 560 }}>
          <div className="panel-header">
            <h2>Internal Wallet Transfer</h2>
            <span className="panel-meta">POST /api/v1/transfers</span>
          </div>
          <div className="panel-body">
            {transferFeedback && (
              <div className={`banner ${transferFeedback.ok ? 'banner-ok' : 'banner-error'}`}>
                {transferFeedback.text}
              </div>
            )}
            <div className="form-stack">
              <div className="form-grid-2">
                <div className="field">
                  <label>Source Account (Debit)</label>
                  <select value={from} onChange={(e) => setFrom(e.target.value)}>
                    <option value="">Select source...</option>
                    {wallets.map((w) => (
                      <option key={w.id} value={w.id}>
                        {w.owner_id} ({w.account_type})
                      </option>
                    ))}
                  </select>
                </div>
                <div className="field">
                  <label>Destination Account (Credit)</label>
                  <select value={to} onChange={(e) => setTo(e.target.value)}>
                    <option value="">Select destination...</option>
                    {wallets.map((w) => (
                      <option key={w.id} value={w.id}>
                        {w.owner_id} ({w.account_type})
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="form-grid-2">
                <div className="field">
                  <label>Amount (USD)</label>
                  <input
                    className="mono-input"
                    type="number"
                    step="0.01"
                    placeholder="0.00"
                    value={amount}
                    onChange={(e) => setAmount(e.target.value)}
                  />
                </div>
                <div className="field">
                  <label>Memo / Reference</label>
                  <input
                    placeholder="Optional transfer memo"
                    value={description}
                    onChange={(e) => setDescription(e.target.value)}
                  />
                </div>
              </div>

              <div>
                <button
                  className="btn btn-primary"
                  onClick={submitTransfer}
                  disabled={!from || !to || !amount || from === to}
                >
                  Post Transfer
                </button>
              </div>
            </div>
          </div>
        </section>
      ) : (
        <section className="panel" style={{ maxWidth: 860 }}>
          <div className="panel-header">
            <h2>Multi-Leg Double-Entry Composer</h2>
            <span className="panel-meta">POST /api/v1/post</span>
          </div>
          <div className="panel-body">
            {journalFeedback && (
              <div className={`banner ${journalFeedback.ok ? 'banner-ok' : 'banner-error'}`}>
                {journalFeedback.text}
              </div>
            )}

            <div className="form-stack">
              <div className="form-grid-3">
                <div className="field">
                  <label>Transaction Type</label>
                  <select value={txType} onChange={(e) => setTxType(e.target.value)}>
                    <option value="transfer">transfer</option>
                    <option value="fee">fee</option>
                    <option value="refund">refund</option>
                    <option value="settlement">settlement</option>
                    <option value="fx_conversion">fx_conversion</option>
                  </select>
                </div>
                <div className="field">
                  <label>Actor</label>
                  <input className="mono-input" value={txActor} onChange={(e) => setTxActor(e.target.value)} />
                </div>
                <div className="field">
                  <label>Description</label>
                  <input
                    placeholder="e.g. Merchant settlement net of platform fee"
                    value={txDesc}
                    onChange={(e) => setTxDesc(e.target.value)}
                  />
                </div>
              </div>

              <div>
                <div className="entry-grid-header">
                  <span>Account</span>
                  <span>Side</span>
                  <span style={{ textAlign: 'right' }}>Amount</span>
                  <span>CCY</span>
                  <span />
                </div>

                {lines.map((line, idx) => (
                  <div key={idx} className="entry-grid-row">
                    <select
                      value={line.account_id}
                      onChange={(e) => updateLine(idx, 'account_id', e.target.value)}
                    >
                      <option value="">Select account...</option>
                      {wallets.map((w) => (
                        <option key={w.id} value={w.id}>
                          {w.owner_id} ({w.account_type})
                        </option>
                      ))}
                    </select>
                    <select
                      value={line.direction}
                      onChange={(e) =>
                        updateLine(idx, 'direction', e.target.value as 'debit' | 'credit')
                      }
                    >
                      <option value="debit">DR (Debit)</option>
                      <option value="credit">CR (Credit)</option>
                    </select>
                    <input
                      className="mono-input"
                      style={{ textAlign: 'right' }}
                      type="number"
                      step="0.01"
                      placeholder="0.00"
                      value={line.amount}
                      onChange={(e) => updateLine(idx, 'amount', e.target.value)}
                    />
                    <input className="mono-input" disabled value={line.currency} />
                    <button
                      className="btn btn-sm btn-danger-ghost"
                      disabled={lines.length <= 2}
                      onClick={() => setLines((prev) => prev.filter((_, i) => i !== idx))}
                      title="Remove leg"
                    >
                      &times;
                    </button>
                  </div>
                ))}

                <button
                  className="btn btn-sm"
                  onClick={() =>
                    setLines((prev) => [
                      ...prev,
                      { account_id: '', direction: 'debit', amount: '', currency: 'USD' },
                    ])
                  }
                >
                  + Add Leg
                </button>
              </div>

              <div className={`balance-bar ${debitsSum === 0 && creditsSum === 0 ? '' : balanced ? 'balanced' : 'imbalanced'}`}>
                <span>DR: ${(debitsSum / 100).toFixed(2)}</span>
                <span>CR: ${(creditsSum / 100).toFixed(2)}</span>
                <span>
                  {balanced ? 'BALANCED (0.00)' : `IMBALANCE: $${(imbalance / 100).toFixed(2)}`}
                </span>
              </div>

              <div>
                <button
                  className="btn btn-primary"
                  onClick={submitJournal}
                  disabled={!balanced || !allAccountsSelected}
                >
                  Commit Journal Entry
                </button>
              </div>
            </div>
          </div>
        </section>
      )}
    </div>
  );
}

function ReconciliationView({
  cases,
  onRefresh,
}: {
  cases: ReconCase[];
  onRefresh: () => void;
}) {
  const [selectedCase, setSelectedCase] = useState<ReconCase | null>(null);
  const [aiSummary, setAiSummary] = useState('');
  const [loadingSummary, setLoadingSummary] = useState(false);
  const [notes, setNotes] = useState('');
  const [resolveFeedback, setResolveFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  const fetchSummary = async (caseId: string) => {
    try {
      setLoadingSummary(true);
      setAiSummary('');
      const res = await apiClient.generateAiSummary(caseId);
      setAiSummary(res.summary);
    } catch (e) {
      setAiSummary(`Error: ${e instanceof Error ? e.message : 'Unable to generate summary'}`);
    } finally {
      setLoadingSummary(false);
    }
  };

  const handleResolve = async (caseId: string) => {
    if (!notes.trim()) return;
    try {
      await apiClient.resolveCase(caseId, notes);
      setResolveFeedback({ ok: true, text: 'Exception marked as resolved.' });
      setNotes('');
      setSelectedCase(null);
      setAiSummary('');
      onRefresh();
    } catch (e) {
      setResolveFeedback({
        ok: false,
        text: e instanceof Error ? e.message : 'Failed to resolve case',
      });
    }
  };

  return (
    <div className={selectedCase ? 'split-2' : ''}>
      <section className="panel">
        <div className="panel-header">
          <h2>Exception Queue</h2>
          <span className="panel-meta">{cases.length} records</span>
        </div>
        {cases.length === 0 ? (
          <div className="empty-state">No reconciliation exceptions in queue.</div>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Type</th>
                  <th>Severity</th>
                  <th>Status</th>
                  <th className="num">Discrepancy</th>
                  <th>Description</th>
                </tr>
              </thead>
              <tbody>
                {cases.map((c) => (
                  <tr
                    key={c.id}
                    className={selectedCase?.id === c.id ? 'row-selected' : ''}
                    style={{ cursor: 'pointer' }}
                    onClick={() => {
                      setSelectedCase(c);
                      setAiSummary('');
                      setResolveFeedback(null);
                    }}
                  >
                    <td><span className="code-chip">{c.case_type}</span></td>
                    <td><span className={severityBadgeClass(c.severity)}>{c.severity}</span></td>
                    <td>
                      <span className={`badge ${c.status === 'open' ? 'badge-warn' : 'badge-ok'}`}>
                        {c.status}
                      </span>
                    </td>
                    <td className="num">
                      {c.expected_amount_minor
                        ? formatMoney(c.expected_amount_minor, c.currency)
                        : 'â€”'}
                    </td>
                    <td>{c.description}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {selectedCase && (
        <section className="panel">
          <div className="panel-header">
            <h2>Case Inspector</h2>
            <button className="btn btn-sm btn-ghost" onClick={() => setSelectedCase(null)}>
              Close
            </button>
          </div>
          <div className="panel-body">
            {resolveFeedback && (
              <div className={`banner ${resolveFeedback.ok ? 'banner-ok' : 'banner-error'}`}>
                {resolveFeedback.text}
              </div>
            )}

            <div className="kv-grid">
              <span className="kv-label">Case Type</span>
              <span className="mono">{selectedCase.case_type}</span>
              <span className="kv-label">Source</span>
              <span className="mono">{selectedCase.source}</span>
              <span className="kv-label">Severity</span>
              <span>
                <span className={severityBadgeClass(selectedCase.severity)}>
                  {selectedCase.severity}
                </span>
              </span>
              <span className="kv-label">Detected</span>
              <span className="mono">{new Date(selectedCase.detected_at).toLocaleString()}</span>
              <span className="kv-label">Description</span>
              <span>{selectedCase.description}</span>
            </div>

            <div style={{ marginBottom: 14 }}>
              <button
                className="btn btn-sm"
                onClick={() => fetchSummary(selectedCase.id)}
                disabled={loadingSummary}
              >
                {loadingSummary ? 'Analyzing case...' : 'Generate Incident Brief'}
              </button>
            </div>

            {aiSummary && (
              <div className="summary-box">
                <div className="summary-box-title">Automated Incident Analysis</div>
                {aiSummary}
              </div>
            )}

            <div className="form-stack">
              <div className="field">
                <label>Resolution Notes / Offset Transaction ID</label>
                <textarea
                  placeholder="Document root cause and compensating entry ID..."
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                />
              </div>
              <div>
                <button
                  className="btn btn-primary"
                  onClick={() => handleResolve(selectedCase.id)}
                  disabled={!notes.trim()}
                >
                  Resolve Exception
                </button>
              </div>
            </div>
          </div>
        </section>
      )}
    </div>
  );
}

function AuditView({ entries }: { entries: unknown[] }) {
  return (
    <section className="panel">
      <div className="panel-header">
        <h2>Immutable Audit Trail</h2>
        <span className="panel-meta">{entries.length} events</span>
      </div>
      {entries.length === 0 ? (
        <div className="empty-state">No audit records available.</div>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Timestamp</th>
                <th>Action</th>
                <th>Entity</th>
                <th>Actor</th>
                <th>Payload</th>
              </tr>
            </thead>
            <tbody>
              {entries.map((raw, i) => {
                const entry = raw as Record<string, unknown>;
                const entityType = String(entry.entity_type ?? '');
                const entityId = String(entry.entity_id ?? '').slice(0, 8);
                const createdAt = entry.created_at
                  ? new Date(String(entry.created_at)).toLocaleString()
                  : 'â€”';
                const payload = JSON.stringify(entry.changes ?? {});

                return (
                  <tr key={i}>
                    <td className="mono muted">{createdAt}</td>
                    <td><strong>{String(entry.action ?? '')}</strong></td>
                    <td><span className="code-chip">{entityType}/{entityId}</span></td>
                    <td className="mono">{String(entry.actor ?? '')}</td>
                    <td>
                      <div className="audit-payload" title={payload}>
                        {payload}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

const PRESET_QUERIES = [
  'balance of alice',
  'total fees collected',
  'list open reconciliation cases',
];

function SqlWorkbenchView() {
  const [prompt, setPrompt] = useState('');
  const [runs, setRuns] = useState<QueryRun[]>([]);
  const [loading, setLoading] = useState(false);

  const execute = async (input?: string) => {
    const queryText = (input ?? prompt).trim();
    if (!queryText) return;

    setPrompt('');
    setLoading(true);
    const executedAt = new Date().toLocaleTimeString([], { hour12: false });

    try {
      const res = await apiClient.askAI(queryText);
      setRuns((prev) => [
        {
          id: Date.now(),
          prompt: queryText,
          answer: res.answer,
          sql: res.sql,
          rows: Array.isArray(res.data) ? (res.data as Record<string, unknown>[]) : undefined,
          executedAt,
        },
        ...prev,
      ]);
    } catch (e) {
      setRuns((prev) => [
        {
          id: Date.now(),
          prompt: queryText,
          answer: e instanceof Error ? e.message : 'Query execution failed',
          executedAt,
          error: true,
        },
        ...prev,
      ]);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div>
      <section className="panel">
        <div className="panel-header">
          <h2>Natural Language to SQL</h2>
          <span className="badge badge-neutral">read-only SELECT guard</span>
        </div>
        <div className="panel-body">
          <div className="workbench-input-row">
            <input
              placeholder="Query ledger state (e.g. sum of held balances grouped by currency)"
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') execute();
              }}
            />
            <button
              className="btn btn-primary"
              onClick={() => execute()}
              disabled={loading || !prompt.trim()}
            >
              {loading ? 'Running...' : 'Run Query'}
            </button>
          </div>
          <div className="preset-row">
            {PRESET_QUERIES.map((q) => (
              <button key={q} className="preset-chip" onClick={() => execute(q)} disabled={loading}>
                {q}
              </button>
            ))}
          </div>
        </div>
      </section>

      {runs.length === 0 && (
        <section className="panel">
          <div className="empty-state">
            Run a query above to compile read-only SQL against the PostgreSQL subledger.
          </div>
        </section>
      )}

      {runs.map((run) => {
        const columns = run.rows && run.rows.length > 0 ? Object.keys(run.rows[0]) : [];
        return (
          <section key={run.id} className="panel">
            <div className="panel-header">
              <span className="mono">{run.prompt}</span>
              <span className="panel-meta">{run.executedAt}</span>
            </div>
            <div className="panel-body">
              <div className={run.error ? 'banner banner-error' : 'query-answer'}>
                {run.answer}
              </div>

              {run.sql && (
                <div className="sql-block">
                  <div className="sql-block-bar">
                    <span>GENERATED SQL</span>
                    <span>VALIDATED: READ-ONLY</span>
                  </div>
                  <pre>{run.sql}</pre>
                </div>
              )}

              {run.rows && run.rows.length > 0 && (
                <div className="panel" style={{ marginBottom: 0 }}>
                  <div className="panel-header">
                    <h2>Result Set</h2>
                    <span className="panel-meta">{run.rows.length} rows</span>
                  </div>
                  <div className="table-wrap">
                    <table className="table">
                      <thead>
                        <tr>
                          {columns.map((col) => (
                            <th key={col}>{col}</th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {run.rows.map((row, idx) => (
                          <tr key={idx}>
                            {columns.map((col) => (
                              <td key={col} className="mono">
                                {row[col] === null || row[col] === undefined
                                  ? 'NULL'
                                  : typeof row[col] === 'object'
                                    ? JSON.stringify(row[col])
                                    : String(row[col])}
                              </td>
                            ))}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </div>
          </section>
        );
      })}
    </div>
  );
}

function ActionDrawer({
  mode,
  wallets,
  onClose,
  onSuccess,
}: {
  mode: Exclude<DrawerMode, null>;
  wallets: Wallet[];
  onClose: () => void;
  onSuccess: () => void;
}) {
  const [ownerId, setOwnerId] = useState('');
  const [accountType, setAccountType] = useState<'user_wallet' | 'merchant_wallet'>('user_wallet');
  const [targetWallet, setTargetWallet] = useState('');
  const [amount, setAmount] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [err, setErr] = useState('');

  const handleSubmit = async () => {
    try {
      setSubmitting(true);
      setErr('');
      if (mode === 'create-wallet') {
        await apiClient.createWallet(ownerId.trim(), 'USD', accountType);
      } else {
        await apiClient.deposit({
          to_account_id: targetWallet,
          amount_minor: Math.round(parseFloat(amount) * 100),
          idempotency_key: `deposit-${Date.now()}`,
        });
      }
      onSuccess();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Operation failed');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="drawer-backdrop" onClick={onClose}>
      <div className="drawer" onClick={(e) => e.stopPropagation()}>
        <div className="drawer-header">
          <h2>{mode === 'create-wallet' ? 'Provision Wallet Account' : 'Post Treasury Deposit'}</h2>
          <button className="btn btn-sm btn-ghost" onClick={onClose}>
            Close
          </button>
        </div>
        <div className="drawer-body">
          {err && <div className="banner banner-error">{err}</div>}
          {mode === 'create-wallet' ? (
            <div className="form-stack">
              <div className="field">
                <label>Owner Identifier</label>
                <input
                  className="mono-input"
                  placeholder="e.g. user-123 or merchant-002"
                  value={ownerId}
                  onChange={(e) => setOwnerId(e.target.value)}
                />
              </div>
              <div className="field">
                <label>Account Type</label>
                <select
                  value={accountType}
                  onChange={(e) => setAccountType(e.target.value as 'user_wallet' | 'merchant_wallet')}
                >
                  <option value="user_wallet">user_wallet (Consumer)</option>
                  <option value="merchant_wallet">merchant_wallet (Merchant)</option>
                </select>
              </div>
              <button
                className="btn btn-primary"
                onClick={handleSubmit}
                disabled={submitting || !ownerId.trim()}
              >
                {submitting ? 'Creating...' : 'Create Account'}
              </button>
            </div>
          ) : (
            <div className="form-stack">
              <div className="field">
                <label>Destination Wallet</label>
                <select value={targetWallet} onChange={(e) => setTargetWallet(e.target.value)}>
                  <option value="">Select wallet...</option>
                  {wallets.map((w) => (
                    <option key={w.id} value={w.id}>
                      {w.owner_id} ({w.currency})
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label>Amount (USD)</label>
                <input
                  className="mono-input"
                  type="number"
                  step="0.01"
                  placeholder="100.00"
                  value={amount}
                  onChange={(e) => setAmount(e.target.value)}
                />
              </div>
              <button
                className="btn btn-primary"
                onClick={handleSubmit}
                disabled={submitting || !targetWallet || !amount}
              >
                {submitting ? 'Posting...' : 'Post Deposit'}
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
