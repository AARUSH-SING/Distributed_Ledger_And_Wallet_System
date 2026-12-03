import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import { AiService, validateReadOnlySql } from '../ai.js';
import { ReconciliationEngine } from '../reconciliation/engine.js';
import { executeExternalPayout } from '../workflows/activities.js';
import { registerRoutes } from '../routes.js';

test('validateReadOnlySql allows valid SELECT and CTE queries', () => {
  assert.equal(
    validateReadOnlySql('  SELECT id, owner_id FROM accounts;  '),
    'SELECT id, owner_id FROM accounts'
  );
  assert.equal(
    validateReadOnlySql('WITH totals AS (SELECT 1) SELECT * FROM totals'),
    'WITH totals AS (SELECT 1) SELECT * FROM totals'
  );
});

test('validateReadOnlySql rejects mutating and multi-statement SQL', () => {
  assert.throws(() => validateReadOnlySql('DELETE FROM accounts'), /Only SELECT/);
  assert.throws(() => validateReadOnlySql('SELECT * FROM accounts; DROP TABLE accounts'), /Multi-statement/);
  assert.throws(() => validateReadOnlySql('SELECT * FROM accounts WHERE id IN (DELETE FROM entries)'), /Forbidden SQL keyword/);
  assert.throws(() => validateReadOnlySql('SELECT 1; SELECT 2'), /Multi-statement/);
});

test('AiService fallback handles general owner balance queries', async () => {
  const captured: Array<{ sql: string; params?: unknown[] }> = [];
  const mockPool = {
    query: async (sql: string, params?: unknown[]) => {
      captured.push({ sql, params });
      return {
        rows: [
          {
            owner_id: 'alice',
            account_type: 'user_wallet',
            posted_balance_minor: 97500,
            available_balance_minor: 97500,
            currency: 'USD',
          },
        ],
      };
    },
  };

  const ai = new AiService(mockPool as never);
  const res = await ai.query('tenant-1', 'what is the balance of alice');
  assert.equal(captured.length, 1);
  assert.deepEqual(captured[0].params, ['alice']);
  assert.match(res.answer, /\$975\.00 USD/);
});

test('ReconciliationEngine matches exact refs and posts suspense outside SQL transaction', async () => {
  const queries: string[] = [];
  let inTx = false;
  let postingCalledDuringTx = false;

  const mockClient = {
    query: async (sql: string) => {
      queries.push(sql);
      if (sql === 'BEGIN') inTx = true;
      if (sql === 'COMMIT' || sql === 'ROLLBACK') inTx = false;
      return { rows: [], rowCount: 1 };
    },
    release: () => {},
  };

  const mockPool = {
    connect: async () => mockClient,
    query: async (sql: string) => {
      queries.push(sql);
      if (sql.includes('FROM external_statement_lines')) {
        return {
          rows: [
            { id: 'line-1', provider_ref: 'ref-match', amount_minor: 1000, currency: 'USD', direction: 'credit' },
            { id: 'line-2', provider_ref: 'ref-missing', amount_minor: 500, currency: 'USD', direction: 'credit' },
          ],
        };
      }
      if (sql.includes('JOIN external_references')) {
        return sql.includes('ref-match') || queries.length === 2
          ? { rows: [{ id: 'txn-1', provider_ref: 'ref-match' }] }
          : { rows: [] };
      }
      if (sql.includes("account_type IN ('settlement', 'suspense')")) {
        return {
          rows: [
            { id: 'acct-settlement', account_type: 'settlement' },
            { id: 'acct-suspense', account_type: 'suspense' },
          ],
        };
      }
      return { rows: [], rowCount: 1 };
    },
  };

  // Disambiguate internal match lookup by inspecting bound parameters
  mockPool.query = (async (sql: string, params?: unknown[]) => {
    queries.push(sql);
    if (sql.includes('FROM external_statement_lines')) {
      return {
        rows: [
          { id: 'line-1', provider_ref: 'ref-match', amount_minor: 1000, currency: 'USD', direction: 'credit' },
          { id: 'line-2', provider_ref: 'ref-missing', amount_minor: 500, currency: 'USD', direction: 'credit' },
        ],
      };
    }
    if (sql.includes('JOIN external_references')) {
      return params?.[2] === 'ref-match'
        ? { rows: [{ id: 'txn-1', provider_ref: 'ref-match' }] }
        : { rows: [] };
    }
    if (sql.includes("account_type IN ('settlement', 'suspense')")) {
      return {
        rows: [
          { id: 'acct-settlement', account_type: 'settlement' },
          { id: 'acct-suspense', account_type: 'suspense' },
        ],
      };
    }
    return { rows: [], rowCount: 1 };
  }) as typeof mockPool.query;

  const mockPosting = {
    post: async () => {
      if (inTx) postingCalledDuringTx = true;
      return { transaction_id: 'suspense-txn-1', status: 'posted', entries_count: 2 };
    },
  };

  const recon = new ReconciliationEngine(mockPool as never, mockPosting as never);
  const result = await recon.runReconciliation('tenant-1', 'stripe');

  assert.equal(result.matched, 1);
  assert.equal(result.exceptions, 1);
  assert.equal(result.cases_created, 1);
  assert.equal(postingCalledDuringTx, false);
});

test('executeExternalPayout supports deterministic failure simulation for saga compensation', async () => {
  const ok = await executeExternalPayout({
    tenantId: 't1',
    toExternalRef: 'bank-acct-1',
    amountMinor: 1000,
    currency: 'USD',
    idempotencyKey: 'k1',
  });
  assert.equal(ok.success, true);

  const fail = await executeExternalPayout({
    tenantId: 't1',
    toExternalRef: 'fail-bank-acct',
    amountMinor: 1000,
    currency: 'USD',
    idempotencyKey: 'k2',
  });
  assert.equal(fail.success, false);
});

test('API routes preserve account_type and validate money movement payloads', async () => {
  let createdBody: Record<string, unknown> | undefined;
  const app = express();
  app.use(express.json());

  const mockPosting = {
    createAccount: async (body: Record<string, unknown>) => {
      createdBody = body;
      return { id: 'acct-1', ...body };
    },
  };
  const mockRecon = {
    logAudit: async () => {},
  };

  registerRoutes(app, {
    pool: {} as never,
    posting: mockPosting as never,
    reconciliation: mockRecon as never,
    workflowClient: {} as never,
    ai: {} as never,
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    const createRes = await fetch(`${baseUrl}/api/v1/wallets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ owner_id: 'merchant-99', owner_type: 'merchant', account_type: 'merchant_wallet', currency: 'USD' }),
    });
    assert.equal(createRes.status, 201);
    assert.equal(createdBody?.account_type, 'merchant_wallet');

    const badCurrencyRes = await fetch(`${baseUrl}/api/v1/wallets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ owner_id: 'u1', currency: 'usd' }),
    });
    assert.equal(badCurrencyRes.status, 400);

    const badTransferRes = await fetch(`${baseUrl}/api/v1/transfers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ from_account_id: 'a', to_account_id: 'b', amount_minor: -50 }),
    });
    assert.equal(badTransferRes.status, 400);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
});
