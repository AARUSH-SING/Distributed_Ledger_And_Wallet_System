# FinLego Architecture

## Product Positioning

**High-Throughput Distributed Ledger and Wallet Operating System for Fintechs**

Not a blockchain demo. A production-grade subledger that fintech companies use to launch wallets, cards, lending, remittance, and payout products with real-time correctness, auditability, reconciliation, and scale under failure.

## Design Principle

> Append-only double-entry ledger first, distributed scaling second.

Every business event becomes one ledger transaction. Every transaction creates N entries. For each currency, total debits must equal total credits. Records are never edited — only reversed with compensating entries.

## Layered Architecture

```
┌─────────────────────────────────────────────────────────┐
│  API Gateway (TypeScript)                               │
│  Wallets · Transfers · Reconciliation · Audit APIs      │
├─────────────────────────────────────────────────────────┤
│  Posting Engine (Go)                                    │
│  Double-entry · Holds · Reversals · Idempotency         │
│  Account-level locking · Balance snapshots              │
├──────────────┬──────────────────┬───────────────────────┤
│  Workflow    │  Event Bus       │  Metadata/Accounting  │
│  (Temporal)  │  (Kafka/Redpanda)│  (PostgreSQL)         │
├──────────────┴──────────────────┴───────────────────────┤
│  Read Models: balances · statements · recon · risk views  │
├─────────────────────────────────────────────────────────┤
│  Admin Dashboard · Integrity Monitor · AI Anomalies     │
└─────────────────────────────────────────────────────────┘
```

### Transaction Layer (Go Posting Engine)

- Strict double-entry validation before any write
- Account-level `FOR UPDATE` locking with sorted lock ordering (deadlock prevention)
- FIFO sequencing per account via `sequence_no`
- Idempotency via Redis cache + DB unique constraint
- Balance snapshots updated atomically with entries
- Kafka event publishing on every posted transaction

### Workflow Layer (Temporal)

Durable orchestration for multi-step payment flows:
- Payout: hold → external API → capture/release → reconcile
- Card payment: auth hold → capture signal → fee posting
- FX conversion: rate lock → dual-currency entries
- Compensation (saga reversals) on external failure

### Metadata/Accounting Layer (PostgreSQL)

Rich financial context separated from core posting:
- External references for bank/processor reconciliation
- Audit log with actor, source system, timestamps
- Reconciliation cases with exception management
- Closed accounting periods
- Spend controls and velocity limits

### Event Bus (Kafka/Redpanda)

Topic: `ledger.events` — published on:
- `transaction.posted`
- `transaction.reversed`
- `hold.placed`
- `hold.released`
- `hold.captured`

Downstream consumers: analytics (ClickHouse), risk engine, notification service, data warehouse export.

## Data Model

| Table | Purpose |
|-------|---------|
| `accounts` | Chart of accounts (wallet, treasury, fees, suspense, etc.) |
| `transactions` | Immutable business events grouped by type |
| `entries` | Debit/credit lines — append-only, never updated |
| `holds` | Reserved funds reducing available balance |
| `balance_snapshots` | Fast-read balances with optimistic versioning |
| `external_references` | Provider/bank/network refs for reconciliation |
| `reconciliation_cases` | Exception queue for ops analysts |
| `external_statement_lines` | Imported bank/processor statements |
| `audit_log` | Immutable audit trail |
| `accounting_periods` | Closed books enforcement |

### Amount Storage

All amounts stored as `BIGINT` in minor units (cents). Never floats.

### Integrity Views

- `v_unbalanced_transactions` — transactions where debits ≠ credits
- `v_balance_drift` — snapshots that don't match recomputed entry sums

## Consistency Patterns

1. **Account-level locking** — `SELECT ... FOR UPDATE` on balance_snapshots, sorted by account ID
2. **Idempotency keys** — required on every externally triggered write
3. **Snapshot balances** — fast reads; entries remain source of truth
4. **Reversals not edits** — compensating entries linked via `reverses_id`
5. **Tenant partitioning** — multi-tenant isolation at query level

## API Surface

### Wallet Operations
- `POST /api/v1/wallets` — create wallet account
- `GET /api/v1/wallets/:id/balance` — available/posted/held balances
- `GET /api/v1/wallets/:id/statement` — ledger entries

### Money Movement
- `POST /api/v1/transfers` — wallet-to-wallet with optional fees
- `POST /api/v1/deposits` — treasury-funded onboarding
- `POST /api/v1/holds` — place authorization hold
- `POST /api/v1/holds/:id/capture` — settle held funds
- `POST /api/v1/holds/:id/release` — cancel hold
- `POST /api/v1/reversals` — compensating reversal

### Operations
- `POST /api/v1/reconciliation/import` — import external statements
- `POST /api/v1/reconciliation/run` — match internal vs external
- `GET /api/v1/reconciliation/cases` — exception queue
- `GET /api/v1/integrity` — financial integrity dashboard
- `GET /api/v1/audit` — audit trail

## Phase Roadmap

### MVP (implemented)
- [x] Double-entry ledger with Go posting engine
- [x] Wallet accounts and balance snapshots
- [x] Holds, transfers, reversals, fees, deposits
- [x] Idempotent API with Redis + DB fallback
- [x] Admin dashboard with integrity monitoring
- [x] Basic reconciliation engine

### Fintech-Grade (implemented)
- [x] Multi-tenant support
- [x] Reconciliation engine with case management
- [x] External references
- [x] Temporal workflow definitions & worker deployment
- [x] Kafka event publishing
- [x] Audit and statement APIs
- [ ] Webhook adapters for banks/processors

### Standout
- [x] AI anomaly detection (drift, suspense, expired holds)
- [x] Multi-currency FX workflow & dual-currency balanced entries
- [x] Risk controls and spend limits enforcement (`per_txn_max`, `velocity_daily`, `velocity_monthly`, `risk_flag`)
- [x] Closed accounting periods enforcement
- [ ] Performance testing under burst traffic

## What Makes This Attractive to Fintechs

| Outcome | How |
|---------|-----|
| Faster product launch | Wallet/transfer/hold APIs ready to integrate |
| Lower reconciliation effort | Automated matching + exception cases |
| Better auditability | Immutable entries, audit log, external refs |
| High throughput | Go engine, account locking, snapshots |
| Integration-ready | Event bus, webhook scaffolding, REST APIs |
| Compliance-ready | Closed periods, tokenized PII boundaries, RBAC hooks |
