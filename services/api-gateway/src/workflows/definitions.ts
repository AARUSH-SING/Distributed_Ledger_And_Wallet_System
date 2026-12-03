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
 * The workflow layer handles retries, idempotency, compensations,
 * and partner failure recovery while the Go posting engine remains
 * the single source of truth for balances.
 */

import { condition, defineSignal, proxyActivities, setHandler } from '@temporalio/workflow';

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

export interface FxConversionInput {
  tenantId: string;
  sourceAccountId: string;
  targetAccountId: string;
  fxClearingSourceAccountId: string;
  fxClearingTargetAccountId: string;
  sourceAmountMinor: number;
  sourceCurrency: string;
  targetAmountMinor: number;
  targetCurrency: string;
  idempotencyKey: string;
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
  postSettlement(input: {
    tenantId: string;
    entries: Array<{ account_id: string; direction: string; amount_minor: number; currency: string }>;
    idempotencyKey: string;
    description: string;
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
  postSettlement,
  executeExternalPayout,
  recordExternalReference,
  runReconciliation,
} = proxyActivities<Activities>({
  startToCloseTimeout: '5 minutes',
});

export const captureCardSignal = defineSignal('captureCardPayment');
export const cancelCardSignal = defineSignal('cancelCardPayment');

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
 * 2. Wait for capture or cancel signal (from card network webhook) up to 7 days
 * 3. Capture hold -> merchant account, or release hold on cancel/timeout
 * 4. Record card network external reference for reconciliation
 */
export async function cardPaymentWorkflow(
  input: CardPaymentInput
): Promise<{ holdId: string; status: 'captured' | 'released'; transactionId: string }> {
  const state: { decision: 'pending' | 'capture' | 'cancel' } = { decision: 'pending' };
  setHandler(captureCardSignal, () => {
    state.decision = 'capture';
  });
  setHandler(cancelCardSignal, () => {
    state.decision = 'cancel';
  });

  const holdResult = await placeHold({
    tenantId: input.tenantId,
    accountId: input.walletAccountId,
    amountMinor: input.amountMinor,
    currency: input.currency,
    idempotencyKey: `${input.idempotencyKey}-auth`,
    actor: 'workflow-card-payment',
  });

  const signaled = await condition(() => state.decision !== 'pending', '7 days');

  if (signaled && state.decision === 'capture') {
    const captureResult = await captureHold({
      tenantId: input.tenantId,
      holdId: holdResult.hold_id,
      toAccountId: input.merchantAccountId,
      idempotencyKey: `${input.idempotencyKey}-capture`,
      actor: 'workflow-card-payment',
    });

    await recordExternalReference({
      transactionId: captureResult.transaction_id,
      provider: 'card_network',
      providerRef: input.cardNetworkRef,
      networkRef: input.cardNetworkRef,
    });

    return {
      holdId: holdResult.hold_id,
      status: 'captured',
      transactionId: captureResult.transaction_id,
    };
  }

  const releaseResult = await releaseHold({
    tenantId: input.tenantId,
    holdId: holdResult.hold_id,
    idempotencyKey: `${input.idempotencyKey}-release`,
    actor: 'workflow-card-payment',
  });

  return {
    holdId: holdResult.hold_id,
    status: 'released',
    transactionId: releaseResult.transaction_id,
  };
}

/**
 * Dual-currency FX conversion workflow: posts balanced debit/credit legs per currency.
 */
export async function fxConversionWorkflow(
  input: FxConversionInput
): Promise<{ transactionId: string }> {
  const result = await postSettlement({
    tenantId: input.tenantId,
    idempotencyKey: `${input.idempotencyKey}-fx`,
    description: `FX conversion ${input.sourceCurrency} -> ${input.targetCurrency}`,
    actor: 'workflow-fx-conversion',
    entries: [
      {
        account_id: input.sourceAccountId,
        direction: 'debit',
        amount_minor: input.sourceAmountMinor,
        currency: input.sourceCurrency,
      },
      {
        account_id: input.fxClearingSourceAccountId,
        direction: 'credit',
        amount_minor: input.sourceAmountMinor,
        currency: input.sourceCurrency,
      },
      {
        account_id: input.fxClearingTargetAccountId,
        direction: 'debit',
        amount_minor: input.targetAmountMinor,
        currency: input.targetCurrency,
      },
      {
        account_id: input.targetAccountId,
        direction: 'credit',
        amount_minor: input.targetAmountMinor,
        currency: input.targetCurrency,
      },
    ],
  }) as { transaction_id: string };

  return { transactionId: result.transaction_id };
}

export async function reconciliationBatchWorkflow(input: ReconciliationBatchInput): Promise<{ matched: number; exceptions: number }> {
  return runReconciliation({ tenantId: input.tenantId, source: input.source });
}
