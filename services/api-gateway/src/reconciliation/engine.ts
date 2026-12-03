import type pg from 'pg';
import { v4 as uuidv4 } from 'uuid';
import type { PostingClient } from '../posting-client.js';

export interface StatementLine {
  provider_ref: string;
  amount_minor: number;
  currency: string;
  direction: 'debit' | 'credit';
  description?: string;
  raw_data?: Record<string, unknown>;
}

export interface ReconResult {
  matched: number;
  exceptions: number;
  cases_created: number;
}

export class ReconciliationEngine {
  constructor(private pool: pg.Pool, private posting: PostingClient) {}

  async importStatement(
    tenantId: string,
    source: string,
    statementDate: string,
    lines: StatementLine[]
  ): Promise<{ imported: number }> {
    let imported = 0;
    for (const line of lines) {
      const result = await this.pool.query(
        `INSERT INTO external_statement_lines
         (tenant_id, source, statement_date, provider_ref, amount_minor, currency, direction, description, raw_data)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (tenant_id, source, provider_ref) DO NOTHING`,
        [
          tenantId, source, statementDate, line.provider_ref,
          line.amount_minor, line.currency, line.direction,
          line.description ?? null, JSON.stringify(line.raw_data ?? {}),
        ]
      );
      imported += result.rowCount ?? 0;
    }
    return { imported };
  }

  async runReconciliation(tenantId: string, source: string): Promise<ReconResult> {
    let matched = 0;
    let exceptions = 0;
    let casesCreated = 0;

    const unmatched = await this.pool.query(
      `SELECT id, provider_ref, amount_minor, currency, direction
       FROM external_statement_lines
       WHERE tenant_id = $1 AND source = $2 AND match_status = 'unmatched'`,
      [tenantId, source]
    );

    for (const line of unmatched.rows) {
      const internal = await this.pool.query(
        `SELECT t.id, er.provider_ref
         FROM transactions t
         JOIN external_references er ON er.transaction_id = t.id
         WHERE t.tenant_id = $1 AND er.provider = $2 AND er.provider_ref = $3
         AND t.status = 'posted'`,
        [tenantId, source, line.provider_ref]
      );

      if (internal.rows.length === 1) {
        await this.pool.query(
          `UPDATE external_statement_lines
           SET match_status = 'matched', matched_transaction_id = $2
           WHERE id = $1 AND match_status = 'unmatched'`,
          [line.id, internal.rows[0].id]
        );
        matched++;
      } else if (internal.rows.length === 0) {
        // Post suspense entry outside the DB transaction so HTTP I/O never holds SQL row locks.
        const matchedTxId = await this.postSuspenseEntry(tenantId, source, line);

        const client = await this.pool.connect();
        try {
          await client.query('BEGIN');
          await client.query(
            `UPDATE external_statement_lines
             SET match_status = 'exception', matched_transaction_id = $2
             WHERE id = $1 AND match_status = 'unmatched'`,
            [line.id, matchedTxId]
          );
          await this.createCase(
            client,
            tenantId,
            'unmatched',
            'medium',
            source,
            line.provider_ref,
            line.amount_minor,
            line.currency,
            `No matching internal transaction found. Suspense entry posted: ${matchedTxId ?? 'failed'}`
          );
          await client.query('COMMIT');
          exceptions++;
          casesCreated++;
        } catch (err) {
          await client.query('ROLLBACK');
          throw err;
        } finally {
          client.release();
        }
      } else {
        const client = await this.pool.connect();
        try {
          await client.query('BEGIN');
          await client.query(
            `UPDATE external_statement_lines SET match_status = 'exception' WHERE id = $1 AND match_status = 'unmatched'`,
            [line.id]
          );
          await this.createCase(
            client,
            tenantId,
            'duplicate',
            'high',
            source,
            line.provider_ref,
            line.amount_minor,
            line.currency,
            `Multiple internal matches (${internal.rows.length}) for external ref`
          );
          await client.query('COMMIT');
          exceptions++;
          casesCreated++;
        } catch (err) {
          await client.query('ROLLBACK');
          throw err;
        } finally {
          client.release();
        }
      }
    }

    const driftClient = await this.pool.connect();
    try {
      await driftClient.query('BEGIN');
      await this.detectDrift(driftClient, tenantId);
      await driftClient.query('COMMIT');
    } catch (err) {
      await driftClient.query('ROLLBACK');
      throw err;
    } finally {
      driftClient.release();
    }

    return { matched, exceptions, cases_created: casesCreated };
  }

  private async postSuspenseEntry(
    tenantId: string,
    source: string,
    line: { id: string; provider_ref: string; amount_minor: number | string; currency: string; direction: string }
  ): Promise<string | null> {
    try {
      const accountsRes = await this.pool.query(
        `SELECT id, account_type FROM accounts
         WHERE tenant_id = $1 AND account_type IN ('settlement', 'suspense') AND currency = $2`,
        [tenantId, line.currency]
      );
      const settlementAcc = accountsRes.rows.find((r) => r.account_type === 'settlement')?.id;
      const suspenseAcc = accountsRes.rows.find((r) => r.account_type === 'suspense')?.id;

      if (!settlementAcc || !suspenseAcc) {
        return null;
      }

      const amount = Number(line.amount_minor);
      const entries = line.direction === 'credit'
        ? [
            { account_id: settlementAcc, direction: 'debit', amount_minor: amount, currency: line.currency },
            { account_id: suspenseAcc, direction: 'credit', amount_minor: amount, currency: line.currency },
          ]
        : [
            { account_id: suspenseAcc, direction: 'debit', amount_minor: amount, currency: line.currency },
            { account_id: settlementAcc, direction: 'credit', amount_minor: amount, currency: line.currency },
          ];

      const postRes = await this.posting.post({
        tenant_id: tenantId,
        type: 'settlement',
        idempotency_key: `recon-suspense-${line.id}`,
        description: `Suspense post: unmatched ${line.direction} from ${source} (ref: ${line.provider_ref})`,
        actor: 'reconciliation_engine',
        entries,
      }) as { transaction_id: string };

      return postRes.transaction_id;
    } catch (postErr) {
      console.error('Failed to post suspense transaction:', postErr);
      return null;
    }
  }

  async detectAnomalies(tenantId: string) {
    const anomalies: Array<{
      type: string;
      severity: string;
      description: string;
      account_id?: string;
      amount_minor?: number;
    }> = [];

    const drift = await this.pool.query(
      `SELECT account_id, snapshot_posted, computed_posted, drift
       FROM v_balance_drift WHERE tenant_id = $1`,
      [tenantId]
    );
    for (const row of drift.rows) {
      anomalies.push({
        type: 'balance_drift',
        severity: 'critical',
        description: `Snapshot drift of ${row.drift} minor units`,
        account_id: row.account_id,
        amount_minor: Math.abs(Number(row.drift)),
      });
    }

    const unbalanced = await this.pool.query(
      `SELECT transaction_id, currency, imbalance
       FROM v_unbalanced_transactions WHERE tenant_id = $1`,
      [tenantId]
    );
    for (const row of unbalanced.rows) {
      anomalies.push({
        type: 'unbalanced_transaction',
        severity: 'critical',
        description: `Transaction ${row.transaction_id} imbalanced by ${row.imbalance} ${row.currency}`,
        amount_minor: Math.abs(Number(row.imbalance)),
      });
    }

    const agingHolds = await this.pool.query(
      `SELECT account_id, SUM(amount_minor) as total
       FROM holds
       WHERE tenant_id = $1 AND status = 'active' AND expires_at < now()
       GROUP BY account_id`,
      [tenantId]
    );
    for (const row of agingHolds.rows) {
      anomalies.push({
        type: 'expired_hold',
        severity: 'medium',
        description: `Expired holds totaling ${row.total} on account ${row.account_id}`,
        account_id: row.account_id,
        amount_minor: Number(row.total),
      });
    }

    const largeSuspense = await this.pool.query(
      `SELECT COALESCE(SUM(bs.posted_balance_minor), 0) as total
       FROM accounts a JOIN balance_snapshots bs ON bs.account_id = a.id
       WHERE a.tenant_id = $1 AND a.account_type = 'suspense'`,
      [tenantId]
    );
    const suspenseTotal = Number(largeSuspense.rows[0]?.total ?? 0);
    if (suspenseTotal > 0) {
      anomalies.push({
        type: 'suspense_balance',
        severity: suspenseTotal > 100000 ? 'high' : 'low',
        description: `Suspense account holds ${suspenseTotal} minor units awaiting resolution`,
        amount_minor: suspenseTotal,
      });
    }

    return anomalies;
  }

  async listCases(tenantId: string, status?: string) {
    const query = status
      ? `SELECT * FROM reconciliation_cases WHERE tenant_id = $1 AND status = $2 ORDER BY detected_at DESC`
      : `SELECT * FROM reconciliation_cases WHERE tenant_id = $1 ORDER BY detected_at DESC LIMIT 100`;
    const params = status ? [tenantId, status] : [tenantId];
    const result = await this.pool.query(query, params);
    return result.rows;
  }

  async resolveCase(caseId: string, notes: string, resolvedBy: string) {
    await this.pool.query(
      `UPDATE reconciliation_cases
       SET status = 'resolved', resolution_notes = $2, resolved_at = now(), assigned_to = $3
       WHERE id = $1`,
      [caseId, notes, resolvedBy]
    );
  }

  private async createCase(
    client: pg.PoolClient,
    tenantId: string,
    caseType: string,
    severity: string,
    source: string,
    externalRef: string,
    amountMinor: number,
    currency: string,
    description: string
  ) {
    await client.query(
      `INSERT INTO reconciliation_cases
       (tenant_id, source, severity, case_type, expected_amount_minor, currency, external_ref, description)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [tenantId, source, severity, caseType, amountMinor, currency, externalRef, description]
    );
  }

  private async detectDrift(client: pg.PoolClient, tenantId: string) {
    const drift = await client.query(
      `SELECT account_id, drift FROM v_balance_drift WHERE tenant_id = $1`,
      [tenantId]
    );
    for (const row of drift.rows) {
      await client.query(
        `INSERT INTO reconciliation_cases
         (tenant_id, source, severity, case_type, actual_amount_minor, description, internal_ref)
         VALUES ($1, 'internal', 'critical', 'drift', $2, $3, $4)`,
        [tenantId, row.drift, `Balance snapshot drift detected: ${row.drift} minor units`, row.account_id]
      );
    }
  }

  async addExternalReference(
    transactionId: string,
    provider: string,
    providerRef: string,
    bankRef?: string,
    networkRef?: string
  ) {
    await this.pool.query(
      `INSERT INTO external_references (transaction_id, provider, provider_ref, bank_ref, network_ref)
       VALUES ($1, $2, $3, $4, $5)`,
      [transactionId, provider, providerRef, bankRef ?? null, networkRef ?? null]
    );
  }

  async getAuditTrail(tenantId: string, limit = 50) {
    const result = await this.pool.query(
      `SELECT * FROM audit_log WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT $2`,
      [tenantId, limit]
    );
    return result.rows;
  }

  async logAudit(
    tenantId: string,
    entityType: string,
    entityId: string,
    action: string,
    actor: string,
    changes: Record<string, unknown> = {}
  ) {
    await this.pool.query(
      `INSERT INTO audit_log (tenant_id, entity_type, entity_id, action, actor, changes)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [tenantId, entityType, entityId, action, actor, JSON.stringify(changes)]
    );
  }
}
