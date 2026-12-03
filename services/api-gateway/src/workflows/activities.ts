import { config } from '../config.js';
import { PostingClient } from '../posting-client.js';
import { createPool } from '../db.js';
import { ReconciliationEngine } from '../reconciliation/engine.js';

const posting = new PostingClient(config.postingEngineUrl);
const pool = createPool(config.databaseUrl);
const reconciliation = new ReconciliationEngine(pool, posting);

export interface PlaceHoldInput {
  tenantId: string;
  accountId: string;
  amountMinor: number;
  currency: string;
  idempotencyKey: string;
  actor: string;
}

export interface ReleaseHoldInput {
  tenantId: string;
  holdId: string;
  idempotencyKey: string;
  actor: string;
}

export interface CaptureHoldInput {
  tenantId: string;
  holdId: string;
  toAccountId: string;
  idempotencyKey: string;
  actor: string;
}

export interface PostSettlementInput {
  tenantId: string;
  entries: Array<{ account_id: string; direction: string; amount_minor: number; currency: string }>;
  idempotencyKey: string;
  description: string;
  actor: string;
}

export interface RecordExternalReferenceInput {
  transactionId: string;
  provider: string;
  providerRef: string;
  bankRef?: string;
  networkRef?: string;
}

export interface ExternalPayoutResult {
  success: boolean;
  providerRef: string;
  bankRef?: string;
  networkRef?: string;
}

export async function placeHold(input: PlaceHoldInput) {
  return posting.placeHold({
    tenant_id: input.tenantId,
    account_id: input.accountId,
    amount_minor: input.amountMinor,
    currency: input.currency,
    idempotency_key: input.idempotencyKey,
    actor: input.actor,
  });
}

export async function releaseHold(input: ReleaseHoldInput) {
  return posting.releaseHold(input.holdId, {
    tenant_id: input.tenantId,
    idempotency_key: input.idempotencyKey,
    actor: input.actor,
  });
}

export async function captureHold(input: CaptureHoldInput) {
  return posting.captureHold(input.holdId, {
    tenant_id: input.tenantId,
    to_account_id: input.toAccountId,
    idempotency_key: input.idempotencyKey,
    actor: input.actor,
  });
}

export async function postSettlement(input: PostSettlementInput) {
  return posting.post({
    tenant_id: input.tenantId,
    type: 'settlement',
    idempotency_key: input.idempotencyKey,
    description: input.description,
    actor: input.actor,
    entries: input.entries,
  });
}

export async function recordExternalReference(input: RecordExternalReferenceInput) {
  await reconciliation.addExternalReference(
    input.transactionId,
    input.provider,
    input.providerRef,
    input.bankRef,
    input.networkRef
  );
}

export async function runReconciliation(input: { tenantId: string; source: string }) {
  return reconciliation.runReconciliation(input.tenantId, input.source);
}

export async function executeExternalPayout(input: {
  tenantId: string;
  toExternalRef: string;
  amountMinor: number;
  currency: string;
  idempotencyKey: string;
}): Promise<ExternalPayoutResult> {
  // Deterministic failure trigger for testing saga compensation (releaseHold).
  if (input.toExternalRef.startsWith('fail-')) {
    return {
      success: false,
      providerRef: `bank-${input.toExternalRef}-${input.idempotencyKey}`,
    };
  }
  return {
    success: true,
    providerRef: `bank-${input.toExternalRef}-${input.idempotencyKey}`,
    bankRef: `bank_txn_${Date.now()}`,
    networkRef: `network_${Math.random().toString(36).slice(2, 10)}`,
  };
}
