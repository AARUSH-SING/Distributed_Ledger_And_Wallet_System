import { useState, useEffect, useCallback } from 'react';
import { apiClient, formatMoney, type Wallet, type Balance, type IntegrityReport, type ReconCase } from './api';

type Tab = 'overview' | 'wallets' | 'transfer' | 'reconciliation' | 'audit' | 'copilot';

export default function App() {
  const [tab, setTab] = useState<Tab>('overview');
  const [wallets, setWallets] = useState<Wallet[]>([]);
  const [integrity, setIntegrity] = useState<IntegrityReport | null>(null);
  const [cases, setCases] = useState<ReconCase[]>([]);
  const [audit, setAudit] = useState<unknown[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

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
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load data');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { refresh(); }, [refresh]);

  return (
    <div className="app">
      <header className="header">
        <div className="header-brand">
          <div className="logo">FL</div>
          <div>
            <h1>FinLego OS</h1>
            <p className="subtitle">High-Throughput Distributed Ledger & Wallet Platform</p>
          </div>
        </div>
        <nav className="nav">
          {(['overview', 'wallets', 'transfer', 'reconciliation', 'audit', 'copilot'] as Tab[]).map((t) => (
            <button key={t} className={`nav-btn ${tab === t ? 'active' : ''}`} onClick={() => setTab(t)}>
              {t === 'copilot' ? '🤖 AI Copilot' : t.charAt(0).toUpperCase() + t.slice(1)}
            </button>
          ))}
        </nav>
      </header>

      <main className="main">
        {error && <div className="error-banner">{error}</div>}
        {loading && <div className="loading">Syncing ledger state...</div>}

        {tab === 'overview' && integrity && <OverviewTab integrity={integrity} walletCount={wallets.length} />}
        {tab === 'wallets' && <WalletsTab wallets={wallets} onRefresh={refresh} />}
        {tab === 'transfer' && <TransferTab wallets={wallets} onRefresh={refresh} />}
        {tab === 'reconciliation' && <ReconciliationTab cases={cases} onRefresh={refresh} />}
        {tab === 'audit' && <AuditTab entries={audit} />}
        {tab === 'copilot' && <CopilotTab />}
      </main>
    </div>
  );
}

function OverviewTab({ integrity, walletCount }: { integrity: IntegrityReport; walletCount: number }) {
  const healthy = integrity.unbalanced_transactions === 0 && integrity.balance_drift_accounts === 0;
  return (
    <div>
      <div className={`status-banner ${healthy ? 'healthy' : 'warning'}`}>
        {healthy ? '🔒 All systems balanced — subledger integrity mathematically verified' : '⚠️ Attention required — integrity mismatch or balance drift detected'}
      </div>

      <div className="metrics-grid">
        <MetricCard label="Total Wallets" value={walletCount.toString()} />
        <MetricCard label="Unbalanced Txns" value={integrity.unbalanced_transactions.toString()} alert={integrity.unbalanced_transactions > 0} />
        <MetricCard label="Balance Drift Accounts" value={integrity.balance_drift_accounts.toString()} alert={integrity.balance_drift_accounts > 0} />
        <MetricCard label="Unreconciled Ext Items" value={integrity.unreconciled_items.toString()} alert={integrity.unreconciled_items > 0} />
        <MetricCard label="Open Recon Cases" value={integrity.open_recon_cases.toString()} />
        <MetricCard label="Active Holds" value={integrity.active_holds.toString()} />
        <MetricCard label="Expired Holds" value={integrity.expired_holds.toString()} alert={integrity.expired_holds > 0} />
        <MetricCard label="Suspense Account Balance" value={formatMoney(integrity.suspense_total_minor)} alert={integrity.suspense_total_minor > 0} />
      </div>

      {integrity.anomalies?.length > 0 && (
        <section className="panel">
          <h2>AI Anomaly & Risk Detection</h2>
          <div className="anomaly-list">
            {integrity.anomalies.map((a, i) => (
              <div key={i} className={`anomaly severity-${a.severity}`}>
                <span className="anomaly-type">[{a.type.toUpperCase()}]</span>
                <span className="anomaly-desc">{a.description}</span>
                <span className={`badge badge-${a.severity}`}>{a.severity}</span>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}

function WalletsTab({ wallets, onRefresh }: { wallets: Wallet[]; onRefresh: () => void }) {
  const [newOwner, setNewOwner] = useState('');
  const [balances, setBalances] = useState<Record<string, Balance>>({});
  const [depositAmount, setDepositAmount] = useState('');
  const [depositWallet, setDepositWallet] = useState('');

  useEffect(() => {
    wallets.forEach(async (w) => {
      try {
        const b = await apiClient.getBalance(w.id);
        setBalances((prev) => ({ ...prev, [w.id]: b }));
      } catch { /* ignore */ }
    });
  }, [wallets]);

  const createWallet = async () => {
    if (!newOwner) return;
    await apiClient.createWallet(newOwner);
    setNewOwner('');
    onRefresh();
  };

  const deposit = async () => {
    if (!depositWallet || !depositAmount) return;
    await apiClient.deposit({
      to_account_id: depositWallet,
      amount_minor: Math.round(parseFloat(depositAmount) * 100),
      idempotency_key: `deposit-${Date.now()}`,
    });
    setDepositAmount('');
    onRefresh();
  };

  return (
    <div>
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '24px' }}>
        <section className="panel">
          <h2>Create Customer Wallet</h2>
          <div className="form-col">
            <label>Owner ID (e.g. user-123)
              <input placeholder="user-123" value={newOwner} onChange={(e) => setNewOwner(e.target.value)} />
            </label>
            <button className="btn btn-primary" onClick={createWallet} disabled={!newOwner}>Create Wallet</button>
          </div>
        </section>

        <section className="panel">
          <h2>Deposit Funds (Platform Treasury)</h2>
          <div className="form-col">
            <label>Target Wallet
              <select value={depositWallet} onChange={(e) => setDepositWallet(e.target.value)}>
                <option value="">Select wallet</option>
                {wallets.map((w) => <option key={w.id} value={w.id}>{w.owner_id} ({w.currency})</option>)}
              </select>
            </label>
            <label>Amount (USD)
              <input placeholder="Amount (e.g. 100.00)" type="number" value={depositAmount} onChange={(e) => setDepositAmount(e.target.value)} />
            </label>
            <button className="btn btn-primary" onClick={deposit} disabled={!depositWallet || !depositAmount}>Post Deposit</button>
          </div>
        </section>
      </div>

      <section className="panel" style={{ marginTop: '24px' }}>
        <h2>Customer Wallets & Ledger Balances</h2>
        <table className="table">
          <thead>
            <tr><th>Owner ID</th><th>Type</th><th>Currency</th><th>Posted Balance</th><th>Available Balance</th><th>Held Balance</th><th>Status</th></tr>
          </thead>
          <tbody>
            {wallets.map((w) => {
              const b = balances[w.id];
              return (
                <tr key={w.id}>
                  <td><code>{w.owner_id}</code></td>
                  <td>{w.account_type}</td>
                  <td>{w.currency}</td>
                  <td className="mono">{b ? formatMoney(b.posted_balance_minor, w.currency) : '...'}</td>
                  <td className="mono">{b ? formatMoney(b.available_balance_minor, w.currency) : '...'}</td>
                  <td className="mono">{b ? formatMoney(b.held_balance_minor, w.currency) : '...'}</td>
                  <td><span className={`badge badge-${w.status === 'active' ? 'low' : 'high'}`}>{w.status}</span></td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </section>
    </div>
  );
}

interface EntryLineBuilder {
  account_id: string;
  direction: 'debit' | 'credit';
  amount: string;
  currency: string;
}

function TransferTab({ wallets, onRefresh }: { wallets: Wallet[]; onRefresh: () => void }) {
  // Simple Transfer
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [amount, setAmount] = useState('');
  const [msg, setMsg] = useState('');

  // Complex double entry builder
  const [txType, setTxType] = useState('transfer');
  const [txDesc, setTxDesc] = useState('');
  const [txActor, setTxActor] = useState('ops_dashboard');
  const [builderLines, setBuilderLines] = useState<EntryLineBuilder[]>([
    { account_id: '', direction: 'debit', amount: '', currency: 'USD' },
    { account_id: '', direction: 'credit', amount: '', currency: 'USD' },
  ]);
  const [builderMsg, setBuilderMsg] = useState('');

  const submitSimple = async () => {
    try {
      await apiClient.transfer({
        from_account_id: from,
        to_account_id: to,
        amount_minor: Math.round(parseFloat(amount) * 100),
        currency: 'USD',
        idempotency_key: `xfer-${Date.now()}`,
        description: 'Dashboard transfer',
      });
      setMsg('Transfer posted successfully');
      setAmount('');
      onRefresh();
    } catch (e) {
      setMsg(e instanceof Error ? e.message : 'Transfer failed');
    }
  };

  const handleAddLine = () => {
    setBuilderLines([...builderLines, { account_id: '', direction: 'debit', amount: '', currency: 'USD' }]);
  };

  const handleRemoveLine = (idx: number) => {
    const next = [...builderLines];
    next.splice(idx, 1);
    setBuilderLines(next);
  };

  const handleLineChange = (idx: number, key: keyof EntryLineBuilder, val: string) => {
    const next = [...builderLines];
    next[idx] = { ...next[idx], [key]: val };
    setBuilderLines(next);
  };

  const debitsSum = builderLines
    .filter((l) => l.direction === 'debit')
    .reduce((sum, l) => sum + Math.round((parseFloat(l.amount) || 0) * 100), 0);
  const creditsSum = builderLines
    .filter((l) => l.direction === 'credit')
    .reduce((sum, l) => sum + Math.round((parseFloat(l.amount) || 0) * 100), 0);

  const balanced = debitsSum === creditsSum && debitsSum > 0;

  const submitBuilder = async () => {
    if (!balanced) return;
    try {
      await apiClient.postTransaction({
        type: txType,
        description: txDesc,
        actor: txActor,
        idempotency_key: `post-${Date.now()}`,
        entries: builderLines.map((l) => ({
          account_id: l.account_id,
          direction: l.direction,
          amount_minor: Math.round(parseFloat(l.amount) * 100),
          currency: l.currency,
        })),
      });
      setBuilderMsg('🚀 Double-entry transaction posted and snapshots updated successfully!');
      setBuilderLines([
        { account_id: '', direction: 'debit', amount: '', currency: 'USD' },
        { account_id: '', direction: 'credit', amount: '', currency: 'USD' },
      ]);
      setTxDesc('');
      onRefresh();
    } catch (e) {
      setBuilderMsg(`❌ Posting failed: ${e instanceof Error ? e.message : 'Unknown error'}`);
    }
  };

  return (
    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '24px' }}>
      <section className="panel">
        <h2>Simple Wallet-to-Wallet Transfer</h2>
        {msg && <div className="info-banner">{msg}</div>}
        <div className="form-col">
          <label>From Account
            <select value={from} onChange={(e) => setFrom(e.target.value)}>
              <option value="">Select source</option>
              {wallets.map((w) => <option key={w.id} value={w.id}>{w.owner_id} ({w.account_type})</option>)}
            </select>
          </label>
          <label>To Account
            <select value={to} onChange={(e) => setTo(e.target.value)}>
              <option value="">Select destination</option>
              {wallets.map((w) => <option key={w.id} value={w.id}>{w.owner_id} ({w.account_type})</option>)}
            </select>
          </label>
          <label>Amount (USD)
            <input type="number" placeholder="0.00" value={amount} onChange={(e) => setAmount(e.target.value)} />
          </label>
          <button className="btn btn-primary" onClick={submitSimple} disabled={!from || !to || !amount}>Post Transfer</button>
        </div>
      </section>

      <section className="panel">
        <h2>Double-Entry Transaction Builder</h2>
        {builderMsg && <div className="info-banner">{builderMsg}</div>}
        <div className="form-col" style={{ maxWidth: 'none' }}>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: '12px' }}>
            <label>Tx Type
              <select value={txType} onChange={(e) => setTxType(e.target.value)}>
                <option value="transfer">transfer</option>
                <option value="fee">fee</option>
                <option value="refund">refund</option>
                <option value="settlement">settlement</option>
                <option value="fx_conversion">fx_conversion</option>
              </select>
            </label>
            <label>Actor
              <input value={txActor} onChange={(e) => setTxActor(e.target.value)} />
            </label>
            <label>Description
              <input placeholder="e.g. Card clearing spread" value={txDesc} onChange={(e) => setTxDesc(e.target.value)} />
            </label>
          </div>

          <div style={{ marginTop: '16px' }}>
            <span style={{ fontSize: '13px', fontWeight: 'bold', color: 'var(--text-muted)' }}>Entry Lines</span>
            {builderLines.map((line, idx) => (
              <div key={idx} style={{ display: 'grid', gridTemplateColumns: '2fr 1fr 1fr 1fr auto', gap: '8px', marginTop: '8px', alignItems: 'center' }}>
                <select value={line.account_id} onChange={(e) => handleLineChange(idx, 'account_id', e.target.value)}>
                  <option value="">Select Account</option>
                  {wallets.map((w) => <option key={w.id} value={w.id}>{w.owner_id} ({w.account_type})</option>)}
                </select>
                <select value={line.direction} onChange={(e) => handleLineChange(idx, 'direction', e.target.value as any)}>
                  <option value="debit">debit</option>
                  <option value="credit">credit</option>
                </select>
                <input placeholder="0.00" type="number" value={line.amount} onChange={(e) => handleLineChange(idx, 'amount', e.target.value)} />
                <input style={{ width: '60px', padding: '10px 4px', textAlign: 'center' }} disabled value={line.currency} />
                <button className="btn" style={{ padding: '8px 12px', background: 'var(--danger)', color: 'white' }} onClick={() => handleRemoveLine(idx)}>×</button>
              </div>
            ))}
            <button className="btn" style={{ marginTop: '12px', background: 'var(--surface-2)', border: '1px solid var(--border)' }} onClick={handleAddLine}>+ Add Line</button>
          </div>

          <div style={{ marginTop: '16px', padding: '12px', borderRadius: '8px', background: balanced ? 'rgba(16, 185, 129, 0.1)' : 'rgba(239, 68, 68, 0.1)', border: balanced ? '1px solid rgba(16, 185, 129, 0.2)' : '1px solid rgba(239, 68, 68, 0.2)' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '14px' }}>
              <span>Total Debits: <strong>${(debitsSum / 100).toFixed(2)}</strong></span>
              <span>Total Credits: <strong>${(creditsSum / 100).toFixed(2)}</strong></span>
              <span>Imbalance: <strong style={{ color: balanced ? 'var(--success)' : 'var(--danger)' }}>${(Math.abs(debitsSum - creditsSum) / 100).toFixed(2)}</strong></span>
            </div>
          </div>

          <button className="btn btn-primary" style={{ marginTop: '12px' }} onClick={submitBuilder} disabled={!balanced}>Post Double-Entry Transaction</button>
        </div>
      </section>
    </div>
  );
}

function ReconciliationTab({ cases, onRefresh }: { cases: ReconCase[]; onRefresh: () => void }) {
  const [selectedCase, setSelectedCase] = useState<ReconCase | null>(null);
  const [aiSummary, setAiSummary] = useState('');
  const [loadingSummary, setLoadingSummary] = useState(false);
  const [notes, setNotes] = useState('');
  const [resolveMsg, setResolveMsg] = useState('');

  const fetchSummary = async (caseId: string) => {
    try {
      setLoadingSummary(true);
      setAiSummary('');
      const res = await apiClient.generateAiSummary(caseId);
      setAiSummary(res.summary);
    } catch (e) {
      setAiSummary(`Failed to generate summary: ${e instanceof Error ? e.message : 'Unknown error'}`);
    } finally {
      setLoadingSummary(false);
    }
  };

  const handleResolve = async (caseId: string) => {
    if (!notes) return;
    try {
      await apiClient.resolveCase(caseId, notes);
      setResolveMsg('Case resolved successfully');
      setNotes('');
      setSelectedCase(null);
      setAiSummary('');
      onRefresh();
    } catch (e) {
      setResolveMsg(`Resolve failed: ${e instanceof Error ? e.message : 'Unknown error'}`);
    }
  };

  return (
    <div style={{ display: 'grid', gridTemplateColumns: selectedCase ? '1.5fr 1fr' : '1fr', gap: '24px' }}>
      <section className="panel">
        <h2>Reconciliation Exceptions Queue ({cases.length})</h2>
        {cases.length === 0 ? (
          <p className="empty">No open reconciliation cases</p>
        ) : (
          <table className="table">
            <thead>
              <tr><th>Type</th><th>Severity</th><th>Status</th><th>Discrepancy</th><th>Description</th><th>Action</th></tr>
            </thead>
            <tbody>
              {cases.map((c) => (
                <tr key={c.id} style={{ cursor: 'pointer', background: selectedCase?.id === c.id ? 'var(--surface-2)' : 'transparent' }} onClick={() => { setSelectedCase(c); setAiSummary(''); setResolveMsg(''); }}>
                  <td><code>{c.case_type}</code></td>
                  <td><span className={`badge badge-${c.severity}`}>{c.severity}</span></td>
                  <td><span className={`badge ${c.status === 'open' ? 'badge-medium' : 'badge-low'}`}>{c.status}</span></td>
                  <td className="mono">{c.expected_amount_minor ? formatMoney(c.expected_amount_minor, c.currency) : '—'}</td>
                  <td>{c.description}</td>
                  <td>
                    <button className="btn" style={{ padding: '4px 8px', fontSize: '11px', background: 'var(--surface-2)', border: '1px solid var(--border)' }}>Inspect</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      {selectedCase && (
        <section className="panel">
          <h2>Case Investigation: {selectedCase.case_type}</h2>
          {resolveMsg && <div className="info-banner">{resolveMsg}</div>}
          
          <div style={{ display: 'flex', flexDirection: 'column', gap: '12px', fontSize: '14px', marginBottom: '20px' }}>
            <div><strong>Source:</strong> <code>{selectedCase.source}</code></div>
            <div><strong>Severity:</strong> <span className={`badge badge-${selectedCase.severity}`}>{selectedCase.severity}</span></div>
            <div><strong>Detected At:</strong> {new Date(selectedCase.detected_at).toLocaleString()}</div>
            <div><strong>Details:</strong> {selectedCase.description}</div>
          </div>

          <div style={{ display: 'flex', gap: '8px', marginBottom: '16px' }}>
            <button className="btn" style={{ background: '#7c3aed', color: 'white' }} onClick={() => fetchSummary(selectedCase.id)} disabled={loadingSummary}>
              {loadingSummary ? 'Drafting...' : '🪄 Generate AI Summary'}
            </button>
          </div>

          {aiSummary && (
            <div className="panel" style={{ background: 'var(--surface-2)', borderStyle: 'dashed', fontSize: '13px', lineHeight: '1.6', marginBottom: '16px' }}>
              <h3 style={{ fontSize: '14px', marginBottom: '8px', color: '#a78bfa' }}>AI-Drafted Operational Summary</h3>
              <div style={{ whiteSpace: 'pre-wrap' }}>{aiSummary}</div>
            </div>
          )}

          <div className="form-col" style={{ maxWidth: 'none' }}>
            <label>Resolution Notes
              <textarea placeholder="Specify resolution reason or ledger offset transaction ID..." value={notes} onChange={(e) => setNotes(e.target.value)} style={{ width: '100%', minHeight: '80px', background: 'var(--surface-2)', border: '1px solid var(--border)', color: 'var(--text)', padding: '8px', borderRadius: '8px', fontFamily: 'var(--font)' }} />
            </label>
            <button className="btn btn-primary" onClick={() => handleResolve(selectedCase.id)} disabled={!notes}>Mark Resolved</button>
          </div>
        </section>
      )}
    </div>
  );
}

function AuditTab({ entries }: { entries: unknown[] }) {
  return (
    <section className="panel">
      <h2>Ledger Audit Log (Immutable Journals)</h2>
      {entries.length === 0 ? (
        <p className="empty">No audit entries yet</p>
      ) : (
        <table className="table">
          <thead>
            <tr><th>Action</th><th>Entity</th><th>Actor</th><th>Metadata Context</th><th>Time</th></tr>
          </thead>
          <tbody>
            {entries.map((e, i) => {
              const entry = e as Record<string, any>;
              return (
                <tr key={i}>
                  <td><strong>{entry.action}</strong></td>
                  <td><code>{entry.entity_type}/{entry.entity_id?.slice(0, 8)}</code></td>
                  <td><code>{entry.actor}</code></td>
                  <td style={{ fontSize: '12px', color: 'var(--text-muted)' }}>{JSON.stringify(entry.changes)}</td>
                  <td className="mono">{new Date(entry.created_at).toLocaleString()}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </section>
  );
}

function CopilotTab() {
  const [prompt, setPrompt] = useState('');
  const [chat, setChat] = useState<Array<{ sender: 'user' | 'assistant'; text: string; sql?: string; rows?: any[] }>>([]);
  const [loading, setLoading] = useState(false);

  const send = async (textToSend?: string) => {
    const queryText = textToSend || prompt;
    if (!queryText) return;
    
    setPrompt('');
    setChat((prev) => [...prev, { sender: 'user', text: queryText }]);
    setLoading(true);

    try {
      const res = await apiClient.askAI(queryText);
      setChat((prev) => [...prev, { sender: 'assistant', text: res.answer, sql: res.sql, rows: res.data }]);
    } catch (e) {
      setChat((prev) => [...prev, { sender: 'assistant', text: `Failed to execute AI request: ${e instanceof Error ? e.message : 'Unknown error'}` }]);
    } finally {
      setLoading(false);
    }
  };

  const handlePreset = (preset: string) => {
    send(preset);
  };

  return (
    <div style={{ display: 'grid', gridTemplateColumns: '1fr 3fr', gap: '24px' }}>
      <section className="panel">
        <h2>Suggestions</h2>
        <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
          <button className="btn" style={{ background: 'var(--surface-2)', border: '1px solid var(--border)', textAlign: 'left', fontSize: '13px' }} onClick={() => handlePreset('balance of user-1')}>
            🔍 Balance of user-1
          </button>
          <button className="btn" style={{ background: 'var(--surface-2)', border: '1px solid var(--border)', textAlign: 'left', fontSize: '13px' }} onClick={() => handlePreset('total fees collected')}>
            💵 Total fees collected
          </button>
          <button className="btn" style={{ background: 'var(--surface-2)', border: '1px solid var(--border)', textAlign: 'left', fontSize: '13px' }} onClick={() => handlePreset('list open reconciliation cases')}>
            ⚠️ List open reconciliation cases
          </button>
        </div>
      </section>

      <section className="panel" style={{ display: 'flex', flexDirection: 'column', height: '600px' }}>
        <h2>AI Ledger Assistant</h2>
        <div style={{ flex: 1, overflowY: 'auto', marginBottom: '20px', padding: '12px', background: 'var(--bg)', borderRadius: '12px', border: '1px solid var(--border)', display: 'flex', flexDirection: 'column', gap: '16px' }}>
          {chat.length === 0 && (
            <div style={{ color: 'var(--text-muted)', textAlign: 'center', marginTop: '100px', fontSize: '14px' }}>
              🤖 <strong>Ask me anything about the ledger database.</strong><br/>
              I will compile your request into SQL, execute it against the Postgres subledger, and summarize the results.
            </div>
          )}
          {chat.map((msg, i) => (
            <div key={i} style={{ alignSelf: msg.sender === 'user' ? 'flex-end' : 'flex-start', maxWidth: '85%' }}>
              <div style={{ background: msg.sender === 'user' ? 'var(--accent)' : 'var(--surface-2)', color: 'white', padding: '12px 16px', borderRadius: '12px', fontSize: '14px', lineHeight: '1.5' }}>
                <span style={{ fontSize: '11px', display: 'block', marginBottom: '4px', opacity: 0.7 }}>{msg.sender === 'user' ? 'Operator' : 'FinLedger Copilot'}</span>
                <div style={{ whiteSpace: 'pre-wrap' }}>{msg.text}</div>
              </div>

              {msg.sql && (
                <div className="panel" style={{ marginTop: '8px', padding: '12px', background: '#0e131f', border: '1px solid var(--border)', borderRadius: '8px' }}>
                  <span style={{ fontSize: '11px', fontWeight: 'bold', color: '#f59e0b', display: 'block', marginBottom: '6px' }}>Generated SQL Query:</span>
                  <code style={{ fontSize: '11px', whiteSpace: 'pre-wrap', color: '#38bdf8' }}>{msg.sql}</code>
                </div>
              )}

              {msg.rows && msg.rows.length > 0 && (
                <details style={{ marginTop: '8px', fontSize: '12px', cursor: 'pointer' }}>
                  <summary style={{ color: 'var(--text-muted)' }}>Show Raw JSON Rows ({msg.rows.length})</summary>
                  <pre style={{ padding: '8px', background: '#0e131f', borderRadius: '6px', overflowX: 'auto', marginTop: '4px', maxHeight: '150px', cursor: 'default' }}>
                    <code>{JSON.stringify(msg.rows, null, 2)}</code>
                  </pre>
                </details>
              )}
            </div>
          ))}
          {loading && (
            <div style={{ color: 'var(--text-muted)', fontSize: '13px', fontStyle: 'italic' }}>
              FinLedger Copilot is querying the database...
            </div>
          )}
        </div>

        <div style={{ display: 'flex', gap: '8px' }}>
          <input style={{ flex: 1 }} placeholder="Ask a question (e.g., 'What is the sum of all holds?')" value={prompt} onChange={(e) => setPrompt(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') send(); }} />
          <button className="btn btn-primary" onClick={() => send()} disabled={loading || !prompt}>Send</button>
        </div>
      </section>
    </div>
  );
}

function MetricCard({ label, value, alert }: { label: string; value: string; alert?: boolean }) {
  return (
    <div className={`metric-card ${alert ? 'alert' : ''}`}>
      <span className="metric-label">{label}</span>
      <span className="metric-value">{value}</span>
    </div>
  );
}
