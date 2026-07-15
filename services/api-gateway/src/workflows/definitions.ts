/**
 * Temporal workflow definitions for durable payment flows.
 *
 * Workflows orchestrate multi-step money movement that spans external systems:
 * - Payout: validate → hold → call bank API → capture/release → reconcile
 * - Card payment: auth hold → capture on settlement → fee posting
 * - FX conversion: rate lock → dual-currency posting → settlement
 *
 * To run workers:
 *   npx tsx src/workflows/worker.ts
 *
 * Sagard's reference architecture: the workflow layer handles retries,
 * idempotency, compensations, and partner failure recovery while the
 * posting engine remains the single source of truth for balances.
 */

import { proxyActivities } from '@temporalio/workflow';

export interface PayoutInput {
  tenantId: string;
  fromAccountId: string;
  settlementAccountId: string;
  amountMinor: number;
  currency: string;
  idempotencyKey: string;
}

export interface CardPaymentInput {
  tenantId: string;
  walletAccountId: string;
  merchantAccountId: string;
  amountMinor: number;
  currency: string;
  cardNetworkRef: string;
  idempotencyKey: string;
}

export interface ReconciliationBatchInput {
  tenantId: string;
  source: string;
}

interface Activities {
  placeHold(input: {
    tenantId: string;
    accountId: string;
    amountMinor: number;
    currency: string;
    idempotencyKey: string;
    actor: string;
  }): Promise<{ hold_id: string; transaction_id: string }>;
  releaseHold(input: {
    tenantId: string;
    holdId: string;
    idempotencyKey: string;
    actor: string;
  }): Promise<{ hold_id: string; transaction_id: string }>;
  captureHold(input: {
    tenantId: string;
    holdId: string;
    toAccountId: string;
    idempotencyKey: string;
    actor: string;
  }): Promise<{ transaction_id: string }>;  
  executeExternalPayout(input: {
    tenantId: string;
    toExternalRef: string;
    amountMinor: number;
    currency: string;
    idempotencyKey: string;
  }): Promise<{ success: boolean; providerRef: string; bankRef?: string; networkRef?: string }>;
  recordExternalReference(input: {
    transactionId: string;
    provider: string;
    providerRef: string;
    bankRef?: string;
    networkRef?: string;
  }): Promise<void>;
  runReconciliation(input: { tenantId: string; source: string }): Promise<{ matched: number; exceptions: number }>; 
}

const {
  placeHold,
  releaseHold,
  captureHold,
  executeExternalPayout,
  recordExternalReference,
  runReconciliation,
} = proxyActivities<Activities>({
  startToCloseTimeout: '5 minutes',
});

// Workflow names registered with Temporal
export const WORKFLOWS = {
  PAYOUT: 'payoutWorkflow',
  CARD_PAYMENT: 'cardPaymentWorkflow',
  FX_CONVERSION: 'fxConversionWorkflow',
  RECONCILIATION_BATCH: 'reconciliationBatchWorkflow',
} as const;

/**
 * Payout workflow steps:
 * 1. Place hold on source wallet
 * 2. Call external payout provider (activity with retry)
 * 3. On success: capture hold to settlement account
 * 4. On failure: release hold (compensation)
 * 5. Record external reference for reconciliation
 */
export async function payoutWorkflow(input: PayoutInput): Promise<{ transactionId: string }> {
  const holdResult = await placeHold({
    tenantId: input.tenantId,
    accountId: input.fromAccountId,
    amountMinor: input.amountMinor,
    currency: input.currency,
    idempotencyKey: `${input.idempotencyKey}-hold`,
    actor: 'workflow-payout',
  });

  const payoutResult = await executeExternalPayout({
    tenantId: input.tenantId,
    toExternalRef: input.settlementAccountId,
    amountMinor: input.amountMinor,
    currency: input.currency,
    idempotencyKey: `${input.idempotencyKey}-external`,
  });

  if (!payoutResult.success) {
    await releaseHold({
      tenantId: input.tenantId,
      holdId: holdResult.hold_id,
      idempotencyKey: `${input.idempotencyKey}-release`,
      actor: 'workflow-payout',
    });
    throw new Error('external payout failed');
  }

  const captureResult = await captureHold({
    tenantId: input.tenantId,
    holdId: holdResult.hold_id,
    toAccountId: input.settlementAccountId,
    idempotencyKey: `${input.idempotencyKey}-capture`,
    actor: 'workflow-payout',
  });

  await recordExternalReference({
    transactionId: captureResult.transaction_id,
    provider: 'bank',
    providerRef: payoutResult.providerRef,
    bankRef: payoutResult.bankRef,
    networkRef: payoutResult.networkRef,
  });

  return { transactionId: captureResult.transaction_id };
}

/**
 * Card payment workflow steps:
 * 1. Place auth hold
 * 2. Wait for capture signal (from card network webhook)
 * 3. Capture hold → merchant account
 * 4. Post interchange fee entries
 * 5. On timeout: release hold
 */
export async function cardPaymentWorkflow(input: CardPaymentInput): Promise<{ holdId: string }> {
  const holdResult = await placeHold({
    tenantId: input.tenantId,
    accountId: input.walletAccountId,
    amountMinor: input.amountMinor,
    currency: input.currency,
    idempotencyKey: `${input.idempotencyKey}-auth`,
    actor: 'workflow-card-payment',
  });

  return { holdId: holdResult.hold_id };
}

export async function reconciliationBatchWorkflow(input: ReconciliationBatchInput): Promise<{ matched: number; exceptions: number }> {
  return runReconciliation({ tenantId: input.tenantId, source: input.source });
}
