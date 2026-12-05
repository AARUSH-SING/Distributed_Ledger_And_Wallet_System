import type { Express, Request, Response } from 'express';
import type pg from 'pg';
import { v4 as uuidv4 } from 'uuid';
import { config } from './config.js';
import type { PostingClient } from './posting-client.js';
import { PostingError } from './posting-client.js';
import type { ReconciliationEngine } from './reconciliation/engine.js';
import type { WorkflowClient } from '@temporalio/client';
import { payoutWorkflow, reconciliationBatchWorkflow } from './workflows/definitions.js';
import { AiService } from './ai.js';

interface Deps {
  pool: pg.Pool;
  posting: PostingClient;
  reconciliation: ReconciliationEngine;
  workflowClient: WorkflowClient | null;
  ai: AiService;
}

export function registerRoutes(app: Express, deps: Deps) {
  const { pool, posting, reconciliation, workflowClient, ai } = deps;

  app.get('/health', (_req, res) => {
    res.json({ status: 'healthy', service: 'api-gateway' });
  });

  // Wallet endpoints
  app.post('/api/v1/wallets', async (req: Request, res: Response) => {
    try {
      const { owner_id, owner_type = 'user', currency = 'USD' } = req.body;
      const accountType = req.body.account_type ?? req.body.wallet_type ?? 'user_wallet';
      const tenantId = req.body.tenant_id ?? config.demoTenantId;

      if (typeof owner_id !== 'string' || !owner_id.trim()) {
        res.status(400).json({ error: 'owner_id is required' });
        return;
      }
      if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)) {
        res.status(400).json({ error: 'currency must be a 3-letter uppercase ISO code' });
        return;
      }

      const account = await posting.createAccount({
        tenant_id: tenantId,
        owner_type,
        owner_id: owner_id.trim(),
        account_type: accountType,
        currency,
      });

      await reconciliation.logAudit(tenantId, 'account', (account as { id: string }).id, 'wallet.created', req.body.actor ?? 'api');

      res.status(201).json(account);
    } catch (err) {
      handleError(res, err);
    }
  });

  app.get('/api/v1/wallets', async (req: Request, res: Response) => {
    try {
      const tenantId = (req.query.tenant_id as string) ?? config.demoTenantId;
      const ownerId = req.query.owner_id as string | undefined;
      const accounts = await posting.listAccounts(tenantId, ownerId);
      res.json(accounts);
    } catch (err) {
      handleError(res, err);
    }
  });

  app.get('/api/v1/wallets/:id/balance', async (req: Request, res: Response) => {
    try {
      const balance = await posting.getBalance(String(req.params.id));
      res.json(balance);
    } catch (err) {
      handleError(res, err);
    }
  });

  app.get('/api/v1/wallets/:id/statement', async (req: Request, res: Response) => {
    try {
      const statement = await posting.getStatement(String(req.params.id));
      res.json(statement);
    } catch (err) {
      handleError(res, err);
    }
  });

  // Money movement
  app.post('/api/v1/transfers', async (req: Request, res: Response) => {
    try {
      const tenantId = req.body.tenant_id ?? config.demoTenantId;
      const { from_account_id, to_account_id, amount_minor } = req.body;
      if (!from_account_id || !to_account_id) {
        res.status(400).json({ error: 'from_account_id and to_account_id are required' });
        return;
      }
      if (!Number.isInteger(amount_minor) || amount_minor <= 0) {
        res.status(400).json({ error: 'amount_minor must be a positive integer' });
        return;
      }
      const idempotencyKey = req.headers['idempotency-key'] as string ?? req.body.idempotency_key ?? uuidv4();

      const result = await posting.transfer({
        ...req.body,
        tenant_id: tenantId,
        idempotency_key: idempotencyKey,
      });

      await reconciliation.logAudit(tenantId, 'transaction', (result as { transaction_id: string }).transaction_id, 'transfer.posted', req.body.actor ?? 'api', req.body);

      if (req.body.external_ref) {
        await reconciliation.addExternalReference(
          (result as { transaction_id: string }).transaction_id,
          req.body.provider ?? 'internal',
          req.body.external_ref,
          req.body.bank_ref,
          req.body.network_ref
        );
      }

      res.status(201).json(result);
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post('/api/v1/post', async (req: Request, res: Response) => {
    try {
      const tenantId = req.body.tenant_id ?? config.demoTenantId;
      const idempotencyKey = req.headers['idempotency-key'] as string ?? req.body.idempotency_key ?? uuidv4();
      const result = await posting.post({
        ...req.body,
        tenant_id: tenantId,
        idempotency_key: idempotencyKey,
      });
      res.status(201).json(result);
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post('/api/v1/holds', async (req: Request, res: Response) => {
    try {
      const tenantId = req.body.tenant_id ?? config.demoTenantId;
      const { account_id, amount_minor } = req.body;
      if (!account_id) {
        res.status(400).json({ error: 'account_id is required' });
        return;
      }
      if (!Number.isInteger(amount_minor) || amount_minor <= 0) {
        res.status(400).json({ error: 'amount_minor must be a positive integer' });
        return;
      }
      const idempotencyKey = req.headers['idempotency-key'] as string ?? req.body.idempotency_key ?? uuidv4();

      const result = await posting.placeHold({
        ...req.body,
        tenant_id: tenantId,
        idempotency_key: idempotencyKey,
      });
      res.status(201).json(result);
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post('/api/v1/holds/:id/release', async (req: Request, res: Response) => {
    try {
      const tenantId = req.body.tenant_id ?? config.demoTenantId;
      const result = await posting.releaseHold(String(req.params.id), {
        ...req.body,
        tenant_id: tenantId,
        idempotency_key: req.body.idempotency_key ?? uuidv4(),
      });
      res.json(result);
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post('/api/v1/holds/:id/capture', async (req: Request, res: Response) => {
    try {
      const tenantId = req.body.tenant_id ?? config.demoTenantId;
      const result = await posting.captureHold(String(req.params.id), {
        ...req.body,
        tenant_id: tenantId,
        idempotency_key: req.body.idempotency_key ?? uuidv4(),
      });
      res.status(201).json(result);
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post('/api/v1/reversals', async (req: Request, res: Response) => {
    try {
      const tenantId = req.body.tenant_id ?? config.demoTenantId;
      const result = await posting.reverse({
        ...req.body,
        tenant_id: tenantId,
        idempotency_key: req.body.idempotency_key ?? uuidv4(),
      });

      await reconciliation.logAudit(tenantId, 'transaction', (result as { transaction_id: string }).transaction_id, 'transaction.reversed', req.body.actor ?? 'api');

      res.status(201).json(result);
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post('/api/v1/workflows/payouts', async (req: Request, res: Response) => {
    try {
      if (!workflowClient) {
        res.status(503).json({ error: 'Temporal workflow engine is not configured in this environment' });
        return;
      }
      const tenantId = req.body.tenant_id ?? config.demoTenantId;
      const idempotencyKey = req.headers['idempotency-key'] as string ?? req.body.idempotency_key ?? uuidv4();
      const workflowId = `payout-${tenantId}-${idempotencyKey}`;

      const handle = await workflowClient.start(payoutWorkflow, {
        args: [
          {
            tenantId,
            fromAccountId: req.body.wallet_account_id,
            settlementAccountId: req.body.settlement_account_id,
            amountMinor: req.body.amount_minor,
            currency: req.body.currency ?? 'USD',
            idempotencyKey,
          },
        ],
        taskQueue: config.workflowTaskQueue,
        workflowId,
      });

      res.status(202).json({ workflow_id: handle.workflowId, run_id: handle.firstExecutionRunId });
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post('/api/v1/workflows/reconciliation', async (req: Request, res: Response) => {
    try {
      if (!workflowClient) {
        res.status(503).json({ error: 'Temporal workflow engine is not configured in this environment' });
        return;
      }
      const tenantId = req.body.tenant_id ?? config.demoTenantId;
      const workflowId = `recon-${tenantId}-${req.body.source}-${Date.now()}`;

      const handle = await workflowClient.start(reconciliationBatchWorkflow, {
        args: [{ tenantId, source: req.body.source }],
        taskQueue: config.workflowTaskQueue,
        workflowId,
      });

      res.status(202).json({ workflow_id: handle.workflowId, run_id: handle.firstExecutionRunId });
    } catch (err) {
      handleError(res, err);
    }
  });

  // Deposit from treasury (onboarding funds)
  app.post('/api/v1/deposits', async (req: Request, res: Response) => {
    try {
      const tenantId = req.body.tenant_id ?? config.demoTenantId;
      const { to_account_id, amount_minor, currency = 'USD', reference_id, actor } = req.body;
      if (!to_account_id) {
        res.status(400).json({ error: 'to_account_id is required' });
        return;
      }
      if (!Number.isInteger(amount_minor) || amount_minor <= 0) {
        res.status(400).json({ error: 'amount_minor must be a positive integer' });
        return;
      }

      const treasury = await pool.query(
        `SELECT id FROM accounts WHERE tenant_id = $1 AND account_type = 'treasury' AND currency = $2 LIMIT 1`,
        [tenantId, currency]
      );
      if (treasury.rows.length === 0) {
        res.status(404).json({ error: 'treasury account not found' });
        return;
      }

      const result = await posting.post({
        tenant_id: tenantId,
        type: 'deposit',
        idempotency_key: req.body.idempotency_key ?? uuidv4(),
        reference_id,
        actor,
        entries: [
          { account_id: treasury.rows[0].id, direction: 'debit', amount_minor, currency },
          { account_id: to_account_id, direction: 'credit', amount_minor, currency },
        ],
      });

      await reconciliation.logAudit(
        tenantId,
        'transaction',
        (result as { transaction_id: string }).transaction_id,
        'deposit.posted',
        actor ?? 'api',
        { to_account_id, amount_minor, currency }
      );

      res.status(201).json(result);
    } catch (err) {
      handleError(res, err);
    }
  });

  // Reconciliation
  app.post('/api/v1/reconciliation/import', async (req: Request, res: Response) => {
    try {
      const tenantId = req.body.tenant_id ?? config.demoTenantId;
      const { source, statement_date, lines } = req.body;
      const result = await reconciliation.importStatement(tenantId, source, statement_date, lines);
      res.json(result);
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post('/api/v1/reconciliation/run', async (req: Request, res: Response) => {
    try {
      const tenantId = req.body.tenant_id ?? config.demoTenantId;
      const { source } = req.body;
      const result = await reconciliation.runReconciliation(tenantId, source);
      res.json(result);
    } catch (err) {
      handleError(res, err);
    }
  });

  app.get('/api/v1/reconciliation/cases', async (req: Request, res: Response) => {
    try {
      const tenantId = (req.query.tenant_id as string) ?? config.demoTenantId;
      const status = req.query.status as string | undefined;
      const cases = await reconciliation.listCases(tenantId, status);
      res.json(cases);
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post('/api/v1/reconciliation/cases/:id/resolve', async (req: Request, res: Response) => {
    try {
      await reconciliation.resolveCase(String(req.params.id), req.body.notes, req.body.resolved_by ?? 'ops');
      res.json({ status: 'resolved' });
    } catch (err) {
      handleError(res, err);
    }
  });

  // Integrity dashboard
  app.get('/api/v1/integrity', async (req: Request, res: Response) => {
    try {
      const tenantId = (req.query.tenant_id as string) ?? config.demoTenantId;
      const [report, anomalies] = await Promise.all([
        posting.integrity(tenantId),
        reconciliation.detectAnomalies(tenantId),
      ]);
      res.json({ ...report as object, anomalies });
    } catch (err) {
      handleError(res, err);
    }
  });

  // Audit trail
  app.get('/api/v1/audit', async (req: Request, res: Response) => {
    try {
      const tenantId = (req.query.tenant_id as string) ?? config.demoTenantId;
      const trail = await reconciliation.getAuditTrail(tenantId);
      res.json(trail);
    } catch (err) {
      handleError(res, err);
    }
  });

  // Spend controls
  app.get('/api/v1/spend-controls', async (req: Request, res: Response) => {
    try {
      const tenantId = (req.query.tenant_id as string) ?? config.demoTenantId;
      const accountId = req.query.account_id as string | undefined;
      const query = accountId
        ? `SELECT * FROM spend_controls WHERE tenant_id = $1 AND account_id = $2 ORDER BY created_at DESC`
        : `SELECT * FROM spend_controls WHERE tenant_id = $1 ORDER BY created_at DESC`;
      const params = accountId ? [tenantId, accountId] : [tenantId];
      const result = await pool.query(query, params);
      res.json(result.rows);
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post('/api/v1/spend-controls', async (req: Request, res: Response) => {
    try {
      const tenantId = req.body.tenant_id ?? config.demoTenantId;
      const { account_id, control_type, limit_minor, currency = 'USD', actor = 'api' } = req.body;
      if (!account_id || !control_type) {
        res.status(400).json({ error: 'account_id and control_type are required' });
        return;
      }
      const inserted = await pool.query(
        `INSERT INTO spend_controls (tenant_id, account_id, control_type, limit_minor, currency)
         VALUES ($1, $2, $3, $4, $5) RETURNING *`,
        [tenantId, account_id, control_type, limit_minor ?? null, currency]
      );
      await reconciliation.logAudit(tenantId, 'spend_control', inserted.rows[0].id, 'spend_control.created', actor, req.body);
      res.status(201).json(inserted.rows[0]);
    } catch (err) {
      handleError(res, err);
    }
  });

  // Closed accounting periods
  app.post('/api/v1/accounting-periods/close', async (req: Request, res: Response) => {
    try {
      const tenantId = req.body.tenant_id ?? config.demoTenantId;
      const { period_start, period_end, closed_by = 'ops' } = req.body;
      if (!period_start || !period_end) {
        res.status(400).json({ error: 'period_start and period_end are required' });
        return;
      }
      const result = await pool.query(
        `INSERT INTO accounting_periods (tenant_id, period_start, period_end, status, closed_at, closed_by)
         VALUES ($1, $2, $3, 'closed', now(), $4)
         ON CONFLICT (tenant_id, period_start, period_end)
         DO UPDATE SET status = 'closed', closed_at = now(), closed_by = EXCLUDED.closed_by
         RETURNING *`,
        [tenantId, period_start, period_end, closed_by]
      );
      await reconciliation.logAudit(tenantId, 'accounting_period', result.rows[0].id, 'period.closed', closed_by, { period_start, period_end });
      res.status(201).json(result.rows[0]);
    } catch (err) {
      handleError(res, err);
    }
  });

  // Tenants
  app.get('/api/v1/tenants', async (_req, res) => {
    try {
      const result = await pool.query(`SELECT id, name, slug, status, created_at FROM tenants ORDER BY created_at`);
      res.json(result.rows);
    } catch (err) {
      handleError(res, err);
    }
  });

  // AI Endpoints
  app.post('/api/v1/ai/query', async (req: Request, res: Response) => {
    try {
      const tenantId = req.body.tenant_id ?? config.demoTenantId;
      const { query } = req.body;
      if (!query) {
        res.status(400).json({ error: 'query parameter is required' });
        return;
      }
      const result = await ai.query(tenantId, query);
      res.json(result);
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post('/api/v1/ai/cases/:id/summary', async (req: Request, res: Response) => {
    try {
      const tenantId = req.body.tenant_id ?? config.demoTenantId;
      const summary = await ai.draftExceptionSummary(tenantId, String(req.params.id));
      res.json({ summary });
    } catch (err) {
      handleError(res, err);
    }
  });
}

function handleError(res: Response, err: unknown) {
  if (err instanceof PostingError) {
    res.status(err.status).json({ error: err.message });
    return;
  }
  console.error(err);
  res.status(500).json({ error: err instanceof Error ? err.message : 'internal error' });
}
