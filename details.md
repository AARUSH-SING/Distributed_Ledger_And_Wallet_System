# FinLego OS — Complete Technical & File-by-File Reference (`details.md`)

**FinLego OS** is a distributed double-entry subledger and wallet operating system designed for fintech products (consumer wallets, merchant settlement, card authorizations, payouts, FX conversions, and automated reconciliation).

This document captures the full system architecture, database schema, minute execution mechanics, REST API surface, every file and folder in the repository, and step-by-step instructions to run and test everything.

---

## Table of Contents

1. [System Architecture & Design Invariants](#1-system-architecture--design-invariants)
2. [How Everything Works (Minute Details)](#2-how-everything-works-minute-details)
3. [Database Schema Deep Dive](#3-database-schema-deep-dive)
4. [Complete File-by-File & Folder Reference](#4-complete-file-by-file--folder-reference)
5. [REST API Reference](#5-rest-api-reference)
6. [How to Run Everything](#6-how-to-run-everything)
7. [Testing & Continuous Integration](#7-testing--continuous-integration)

---

## 1. System Architecture & Design Invariants

### High-Level Topology

```
┌──────────────────────────────────────────────────────────────────────────────┐
│  Admin Dashboard (React 18 + Vite + TypeScript) — http://localhost:3000      │
│  Overview · Accounts · Journal Posting · Reconciliation · Audit · SQL Bench  │
└────────────────────────────────────┬─────────────────────────────────────────┘
                                     │ HTTP / JSON
                                     ▼
┌──────────────────────────────────────────────────────────────────────────────┐
│  API Gateway (Node.js 22 + Express + TypeScript) — http://localhost:3001     │
│  - REST API validation, audit logging, spend-controls & closed-period APIs   │
│  - Reconciliation Engine (2-way matching, suspense posting, drift detection) │
│  - AI SQL Workbench & Case Summaries (Gemini 1.5 Flash + read-only SQL guard)│
│  - Temporal Client (starts durable payment & batch reconciliation workflows) │
└──────────────┬─────────────────────────────────────────┬─────────────────────┘
               │ Internal HTTP                           │ gRPC (:7233)
               ▼                                         ▼
┌───────────────────────────────────────┐   ┌──────────────────────────────────┐
│  Posting Engine (Go 1.22) — :8080     │   │  Temporal Server + UI (:8088)    │
│  Host port: http://localhost:18080    │   │  Task Queue: finlego-workflows   │
│  - Double-entry validation            │   │  Worker: workflow-worker (Node)  │
│  - Sorted FOR UPDATE account locking  │   └──────────────────────────────────┘
│  - Spend & velocity control checks    │
│  - Holds (place / release / capture)  │
│  - Compensating reversals             │
│  - Dual-layer idempotency (Redis + DB)│
└──────┬───────────────────────┬────────┘
       │                       │
       ▼                       ▼
┌───────────────────┐   ┌───────────────────────────────┐
│  PostgreSQL 16    │   │  Redis 7 (:16379)             │
│  Host: :15432     │   │  24h Idempotency Response     │
│  - Immutable logs │   │  Cache (DB fallback on miss)  │
│  - Snapshots      │   └───────────────────────────────┘
│  - Integrity views│
└───────────────────┘   ┌───────────────────────────────┐
       ▲                │  Redpanda / Kafka (:9092)     │
       └────────────────│  Topic: ledger.events         │
         Async Events   └───────────────────────────────┘
```

### Six Core Financial Invariants

1. **Integer Minor Units Only**: Every monetary value is stored as `BIGINT` in minor units (e.g., USD cents: `$10.00 = 1000`). Floating-point types are never stored in the ledger.
2. **Double-Entry Per Currency**: Every posted transaction must contain at least 2 entry lines, every entry must have `amount_minor > 0`, and $\sum \text{debits} = \sum \text{credits}$ independently for every currency in the transaction (`validateEntries`).
3. **Append-Only Immutability**: `entries` rows are never updated or deleted after posting. Corrections create a new `reversal` transaction with inverted debit/credit entries linked via `reverses_id` and `reversed_by_id`.
4. **Deadlock-Free Concurrency**: Before mutating balances, the Go engine extracts unique account IDs (`uniqueAccountIDs`), sorts them lexicographically by UUID string, and acquires `FOR UPDATE OF bs` locks in that exact deterministic order.
5. **Fast-Read Snapshots + Recomputable Truth**: `balance_snapshots` tracks `posted_balance_minor`, `available_balance_minor`, `held_balance_minor`, and `pending_balance_minor` with a monotonic `version` counter, while `entries` remains the authoritative source of truth verified continuously by `v_balance_drift`.
6. **Multi-Tenant Isolation**: Every core table (`accounts`, `transactions`, `holds`, `reconciliation_cases`, `external_statement_lines`, `accounting_periods`, `audit_log`, `spend_controls`, `idempotency_records`) is scoped by `tenant_id`. Default demo tenant UUID: `00000000-0000-0000-0000-000000000001`.

---

## 2. How Everything Works (Minute Details)

### A. Transaction Posting Lifecycle (`Engine.Post`)

1. **Structural Validation (`validateEntries`)**: Rejects `< 2` entries (`ErrUnbalanced`), non-positive `amount_minor` (`ErrInvalidAmount`), or any currency whose debits do not equal credits (`ErrUnbalanced`).
2. **Idempotency Pre-Check (`checkIdempotency`)**:
   - Checks Redis key `idem:<tenantID>:<idempotencyKey>`.
   - On Redis miss or Redis outage, queries PostgreSQL `idempotency_records` where `expires_at > now()`.
   - If found, immediately returns the cached `PostResult` without opening a write transaction.
3. **Deterministic Locking (`lockAccounts`)**:
   - Sorts all unique `account_id`s in ascending string order.
   - Executes `SELECT a.status, a.account_type FROM accounts a JOIN balance_snapshots bs ON bs.account_id = a.id WHERE a.id = $1 FOR UPDATE OF bs` for each account.
4. **Account Status & Closed Period Guards**:
   - `checkAccountStatus` verifies every involved account has `status = 'active'` (otherwise returns `ErrAccountFrozen`).
   - `checkClosedPeriod` checks `accounting_periods` where `status = 'closed'` and `effective_at::date BETWEEN period_start AND period_end` (otherwise returns `ErrClosedPeriod`).
5. **Spend Controls & Velocity Limits (`checkSpendControls`)**:
   - Aggregates total debits per `(account_id, currency)` for customer accounts (`user_wallet`, `merchant_wallet`, `rewards`, `escrow`).
   - Evaluates active `spend_controls` rows:
     - `risk_flag` → immediately blocks with `ErrRiskBlocked` (`HTTP 403`).
     - `per_txn_max` → rejects if `txnDebit > limit_minor` (`ErrSpendControlExceeded`, `HTTP 422`).
     - `velocity_daily` / `velocity_monthly` → sums posted debits over the past `24 hours` / `30 days` and rejects if `recentDebits + txnDebit > limit_minor`.
6. **Atomic Ledger Write & Snapshot Update**:
   - Inserts into `transactions` (`UNIQUE (tenant_id, idempotency_key)` acts as a final DB race guard returning `ErrDuplicateIdempotency`).
   - Inserts each `EntryLine` into `entries` with 1-based `sequence_no`.
   - Updates `balance_snapshots` (`posted_balance_minor += delta`, `available_balance_minor += delta`, `version += 1`) where `credit = +amount`, `debit = -amount`.
   - For customer accounts (`isCustomerAccount`), verifies `available_balance_minor >= 0` (`ErrInsufficientFunds` triggers transaction rollback).
7. **Durable Idempotency & Event Emission**:
   - Writes SHA-256 request hash and JSON response into `idempotency_records` inside the same Postgres transaction.
   - Commits the DB transaction.
   - Populates Redis (`24h` TTL) and asynchronously publishes a `transaction.posted` event to Kafka topic `ledger.events` partitioned by `tenant_id`.

### B. Authorization Holds (`PlaceHold`, `ReleaseHold`, `CaptureHold`)

Holds separate **available** funds from **posted** funds without moving money until settlement:

- **`PlaceHold`**:
  - Locks account, validates `checkAccountStatus` and `checkClosedPeriod`, verifies `available_balance_minor >= amount_minor`.
  - Records a `hold_place` transaction, inserts an `active` row into `holds`, subtracts `amount_minor` from `available_balance_minor`, and adds `amount_minor` to `held_balance_minor` (`posted_balance_minor` stays unchanged).
  - Persists idempotency in DB + Redis and emits `hold.placed`.
- **`ReleaseHold`**:
  - Checks idempotency (`idem-hold:<tenantID>:<key>` + DB).
  - Locks hold row `FOR UPDATE`, ensures `status = 'active'`, inserts a `hold_release` transaction, marks hold `released`, restores `available_balance_minor += amount`, decrements `held_balance_minor -= amount`.
  - Emits `hold.released`.
- **`CaptureHold`**:
  - Checks idempotency (`idem:<tenantID>:<key>` + DB) and `checkClosedPeriod`.
  - Locks hold `FOR UPDATE`, sorts and locks `[hold.AccountID, toAccountID]`, checks `checkAccountStatus` on both accounts.
  - Creates a `hold_capture` transaction with 2 balanced entries (`Debit` held account, `Credit` destination account).
  - On the held source account: decrements `posted_balance_minor` and `held_balance_minor` (`available_balance_minor` was already reduced when the hold was placed).
  - On `toAccountID`: increments both `posted_balance_minor` and `available_balance_minor`.
  - Marks hold `captured` and emits `hold.captured`.

### C. Reversals (`Engine.Reverse`)

- Locks the original transaction `FOR UPDATE` (`ErrTransactionNotFound` / `ErrAlreadyReversed`).
- Reads original `entries` ordered by `sequence_no`, closes cursor cleanly, sorts unique account IDs, checks closed period and account statuses, and locks accounts.
- Inserts a new `reversal` transaction with `reverses_id = original_id`, updates original transaction (`status = 'reversed', reversed_by_id = rev_id`), writes inverted debit/credit entries, updates snapshots, checks customer non-negative available balance, saves `idempotency_records`, commits, caches in Redis, and emits `transaction.reversed`.

### D. Reconciliation & Suspense Accounting (`ReconciliationEngine`)

1. **`importStatement`**: Upserts external bank/processor lines into `external_statement_lines` using `UNIQUE (tenant_id, source, provider_ref)` (`ON CONFLICT DO NOTHING`).
2. **`runReconciliation`**:
   - Fetches `unmatched` statement lines for `(tenant_id, source)`.
   - Queries `transactions` joined with `external_references` for `(tenant_id, provider, provider_ref)` where `status = 'posted'`.
   - **1 match**: Marks line `matched` and links `matched_transaction_id`.
   - **0 matches**: Calls `postSuspenseEntry` **outside** any open SQL transaction to post a balanced `settlement` transaction between `settlement` and `suspense` accounts (`idempotency_key = recon-suspense-<line.id>`), then opens a short Postgres transaction to mark the line `exception` and insert an `unmatched` case in `reconciliation_cases`.
   - **>1 matches**: Opens a short transaction to mark the line `exception` and create a `high`-severity `duplicate` case.
   - **Drift sweep**: Queries `v_balance_drift` and logs `critical` `drift` cases if any snapshot diverges from recomputed entries.
3. **`detectAnomalies`**: Inspects `v_balance_drift`, `v_unbalanced_transactions`, expired active holds (`expires_at < now()`), and non-zero `suspense` balances (`high` severity if `> $1,000.00`).

### E. Temporal Durable Workflows (`workflows/`)

Executed by `workflow-worker` on task queue `finlego-workflows`:

- **`payoutWorkflow`**: `placeHold` → `executeExternalPayout` (supports deterministic failure simulation when `toExternalRef` starts with `fail-`) → on failure: `releaseHold` compensation and throw; on success: `captureHold` to settlement account → `recordExternalReference`.
- **`cardPaymentWorkflow`**: `placeHold` → `condition(() => state.decision !== 'pending', '7 days')` waiting for `captureCardPayment` or `cancelCardPayment` signals → `captureHold` + `recordExternalReference` on capture, or `releaseHold` on cancel/7-day timeout.
- **`fxConversionWorkflow`**: Calls `postSettlement` with 4 balanced entries (2 legs in `sourceCurrency` via `fxClearingSourceAccountId`, 2 legs in `targetCurrency` via `fxClearingTargetAccountId`).
- **`reconciliationBatchWorkflow`**: Executes `runReconciliation` as a durable Temporal activity.

### F. Natural Language SQL Workbench & Case Summaries (`AiService`)

- When `GEMINI_API_KEY` is configured, calls `gemini-1.5-flash` to translate questions into a single Postgres query, enforces `validateReadOnlySql` (must start with `SELECT` or `WITH`, forbids `;` multi-statements and all mutating DDL/DML keywords), executes against `pg.Pool`, and formats a concise financial answer.
- When `GEMINI_API_KEY` is absent (or on API error), falls back to deterministic pattern matching (`balance of <owner>`, `total fees`, `reconciliation cases`) and structured case summaries.

---

## 3. Database Schema Deep Dive

Defined in [migrations/001_init.sql](file:///c:/Users/singh/OneDrive/Documents/Ledger_And_Wallet_System/migrations/001_init.sql):

| Object | Kind | Purpose & Key Constraints |
|---|---|---|
| `tenants` | Table | Multi-tenant registry (`slug` unique, `status` in `active`/`suspended`/`closed`). |
| `accounts` | Table | Chart of accounts (`owner_type`, `owner_id`, `account_type`, 3-char `currency`, `status` in `active`/`frozen`/`closed`, unique per `(tenant_id, owner_type, owner_id, account_type, currency)`). |
| `transactions` | Table | Immutable business events (`type`, `status`, `idempotency_key` unique per tenant, `effective_at`, `reversed_by_id`, `reverses_id`). |
| `entries` | Table | Append-only debit/credit lines (`direction` in `debit`/`credit`, `amount_minor > 0`, `UNIQUE (transaction_id, sequence_no)`). |
| `holds` | Table | Reserved funds (`amount_minor > 0`, `status` in `active`/`released`/`captured`/`expired`, `expires_at`, `linked_transaction_id`). |
| `balance_snapshots` | Table | Fast-read per-account balances (`posted`, `available`, `held`, `pending`, `version`). |
| `external_references` | Table | Maps internal `transaction_id` to `provider`, `provider_ref`, `bank_ref`, `network_ref`. |
| `reconciliation_cases` | Table | Ops exception queue (`severity`, `status`, `case_type`: `missing`/`duplicate`/`delayed`/`amount_mismatch`/`unmatched`/`drift`). |
| `external_statement_lines` | Table | Imported processor/bank lines (`UNIQUE (tenant_id, source, provider_ref)`, `match_status` in `unmatched`/`matched`/`exception`). |
| `accounting_periods` | Table | Accounting date windows (`status` in `open`/`closed`, `UNIQUE (tenant_id, period_start, period_end)`). |
| `audit_log` | Table | Append-only audit events (`entity_type`, `entity_id`, `action`, `actor`, `changes` JSONB). |
| `spend_controls` | Table | Active per-account limits (`velocity_daily`, `velocity_monthly`, `per_txn_max`, `risk_flag`). |
| `idempotency_records` | Table | Durable DB idempotency store (`PRIMARY KEY (tenant_id, idempotency_key)`, `request_hash`, `response_body`, 24h `expires_at`). |
| `v_unbalanced_transactions` | View | Returns any posted transaction where per-currency debits $\ne$ credits. |
| `v_balance_drift` | View | Compares `balance_snapshots.posted_balance_minor` against live `SUM(entries)` per account. |

**Initial Seed Data in `001_init.sql`**:
- Tenant: `00000000-0000-0000-0000-000000000001` (`Demo Fintech`, slug `demo`).
- System `USD` accounts (`owner_type = 'system'`, `owner_id = 'platform'`): `treasury`, `fees`, `reserves`, `settlement`, `external_clearing`, `suspense`, each initialized with a zeroed `balance_snapshots` row.

---

## 4. Complete File-by-File & Folder Reference

### Root Directory

| File | Description |
|---|---|
| [README.md](file:///c:/Users/singh/OneDrive/Documents/Ledger_And_Wallet_System/README.md) | Quick-start guide, service URL table, curl API examples, core design rules, and local development commands. |
| [details.md](file:///c:/Users/singh/OneDrive/Documents/Ledger_And_Wallet_System/details.md) | This comprehensive technical reference covering architecture, schema, every file, and run/test procedures. |
| [docker-compose.yml](file:///c:/Users/singh/OneDrive/Documents/Ledger_And_Wallet_System/docker-compose.yml) | Orchestrates all 9 services (`postgres`, `redis`, `redpanda`, `temporal`, `temporal-ui`, `posting-engine`, `api-gateway`, `workflow-worker`, `dashboard`) and persistent volume `postgres_data`. |
| [.gitignore](file:///c:/Users/singh/OneDrive/Documents/Ledger_And_Wallet_System/.gitignore) | Ignores `node_modules/`, `dist/`, `.env*`, Go binaries, IDE folders, `postgres_data/`, `dashboard/dist/`, and `*.log`. |

### `.github/workflows/`

| File | Description |
|---|---|
| [.github/workflows/ci.yml](file:///c:/Users/singh/OneDrive/Documents/Ledger_And_Wallet_System/.github/workflows/ci.yml) | GitHub Actions pipeline triggered on `push` / `pull_request` to `main`. Runs 3 parallel jobs: (1) `posting-engine` (`psql` schema init + `go vet ./...` + `go test -v -race ./...` with Postgres 16 and Redis 7 service containers), (2) `api-gateway` (`npm ci`, `npm run build`, `npm test`), and (3) `dashboard` (`npm ci`, `npm run build`). |

### `docs/`

| File | Description |
|---|---|
| [docs/ARCHITECTURE.md](file:///c:/Users/singh/OneDrive/Documents/Ledger_And_Wallet_System/docs/ARCHITECTURE.md) | High-level architectural design doc covering product positioning, layered architecture, consistency patterns, API surface, and roadmap status. |

### `migrations/`

| File | Description |
|---|---|
| [migrations/001_init.sql](file:///c:/Users/singh/OneDrive/Documents/Ledger_And_Wallet_System/migrations/001_init.sql) | Mounted into `/docker-entrypoint-initdb.d` in Postgres. Creates `uuid-ossp` and `pgcrypto` extensions, all 13 tables, indexes, `v_unbalanced_transactions` & `v_balance_drift` views, default tenant, and 6 platform system accounts. |

### `scripts/`

| File | Description |
|---|---|
| [scripts/seed.mjs](file:///c:/Users/singh/OneDrive/Documents/Ledger_And_Wallet_System/scripts/seed.mjs) | Node.js ESM CLI script (`API_URL` defaults to `http://localhost:3001`). Creates `alice` (`user_wallet`), `bob` (`user_wallet`), and `merchant-001` (`merchant_wallet`), deposits `$1,000.00`, `$500.00`, and `$2,500.00` from treasury, and executes a `$25.00` transfer from `alice` to `bob`. |

### `services/posting-engine/` (Go 1.22 Core Ledger Service)

| File | Description |
|---|---|
| [services/posting-engine/Dockerfile](file:///c:/Users/singh/OneDrive/Documents/Ledger_And_Wallet_System/services/posting-engine/Dockerfile) | Multi-stage build (`golang:1.22-alpine` → `alpine:3.20`) compiling static `CGO_ENABLED=0` binary `/posting-engine` exposed on `:8080`. |
| [services/posting-engine/go.mod](file:///c:/Users/singh/OneDrive/Documents/Ledger_And_Wallet_System/services/posting-engine/go.mod) | Go module `github.com/finlego/posting-engine` (`go 1.22`) with `google/uuid`, `gorilla/mux`, `jackc/pgx/v5`, `redis/go-redis/v9`, and `segmentio/kafka-go`. |
| [services/posting-engine/go.sum](file:///c:/Users/singh/OneDrive/Documents/Ledger_And_Wallet_System/services/posting-engine/go.sum) | Cryptographic dependency checksums for Go modules. |
| [services/posting-engine/cmd/server/main.go](file:///c:/Users/singh/OneDrive/Documents/Ledger_And_Wallet_System/services/posting-engine/cmd/server/main.go) | Service entrypoint. Loads config, connects Postgres & Redis, initializes Kafka `Publisher`, constructs `ledger.Engine` and `handler.Handler`, starts `http.Server` (15s read / 30s write / 60s idle timeouts), and handles `SIGINT`/`SIGTERM` graceful shutdown. |
| [services/posting-engine/internal/config/config.go](file:///c:/Users/singh/OneDrive/Documents/Ledger_And_Wallet_System/services/posting-engine/internal/config/config.go) | Reads `DATABASE_URL`, `REDIS_URL`, `KAFKA_BROKERS`, and `HTTP_ADDR` with local development fallbacks. |
| [services/posting-engine/internal/store/postgres.go](file:///c:/Users/singh/OneDrive/Documents/Ledger_And_Wallet_System/services/posting-engine/internal/store/postgres.go) | Configures `pgxpool` (`MaxConns=50`, `MinConns=5`) with ping check (`NewPostgres`) and Redis client (`NewRedis`). |
| [services/posting-engine/internal/models/models.go](file:///c:/Users/singh/OneDrive/Documents/Ledger_And_Wallet_System/services/posting-engine/internal/models/models.go) | Defines enums (`Direction`, `AccountType`, `TransactionType`) and JSON structs (`Account`, `BalanceSnapshot`, `EntryLine`, `PostRequest`, `PostResult`, `TransferRequest`, `HoldRequest`, `HoldResult`, `ReversalRequest`, `CreateAccountRequest`, `Transaction`, `LedgerEntry`, `Hold`, `IntegrityReport`). |
| [services/posting-engine/internal/events/publisher.go](file:///c:/Users/singh/OneDrive/Documents/Ledger_And_Wallet_System/services/posting-engine/internal/events/publisher.go) | Asynchronous `kafka-go` writer (`LeastBytes`, `RequiredAcks=RequireOne`) emitting `LedgerEvent` JSON payloads to `ledger.events` keyed by `TenantID`. |
| [services/posting-engine/internal/handler/handler.go](file:///c:/Users/singh/OneDrive/Documents/Ledger_And_Wallet_System/services/posting-engine/internal/handler/handler.go) | `gorilla/mux` HTTP router, CORS middleware, JSON request/response helpers, and `handleLedgerError` mapping domain errors to semantic HTTP status codes (`400`, `403`, `404`, `409`, `422`, `500`). |
| [services/posting-engine/internal/ledger/engine.go](file:///c:/Users/singh/OneDrive/Documents/Ledger_And_Wallet_System/services/posting-engine/internal/ledger/engine.go) | Core double-entry accounting engine implementing `CreateAccount`, `GetBalance`, `ListAccounts`, `GetStatement`, `Post`, `Transfer`, `PlaceHold`, `ReleaseHold`, `CaptureHold`, `Reverse`, `GetIntegrityReport`, deterministic locking, spend controls, closed periods, and Redis + Postgres idempotency. |
| [services/posting-engine/internal/ledger/engine_helpers_test.go](file:///c:/Users/singh/OneDrive/Documents/Ledger_And_Wallet_System/services/posting-engine/internal/ledger/engine_helpers_test.go) | Pure unit tests for `validateEntries` (balanced, unbalanced, zero amount, `< 2` entries) and `uniqueAccountIDs` deduplication. |
| [services/posting-engine/internal/ledger/engine_test.go](file:///c:/Users/singh/OneDrive/Documents/Ledger_And_Wallet_System/services/posting-engine/internal/ledger/engine_test.go) | Isolated per-tenant integration tests against Postgres + Redis covering account creation, balanced/unbalanced posting, negative balance protection, 10-goroutine concurrency locking, closed accounting periods, hold place/capture, reversals, DB idempotency fallback without Redis, spend controls (`per_txn_max`, `velocity_daily`), and frozen account holds. |

### `services/api-gateway/` (TypeScript / Express / Temporal Orchestration)

| File | Description |
|---|---|
| [services/api-gateway/Dockerfile](file:///c:/Users/singh/OneDrive/Documents/Ledger_And_Wallet_System/services/api-gateway/Dockerfile) | Multi-stage `node:22-slim` build compiling TypeScript to `dist/` and running `node dist/index.js` on `:3001`. Also used as build context for `workflow-worker`. |
| [services/api-gateway/package.json](file:///c:/Users/singh/OneDrive/Documents/Ledger_And_Wallet_System/services/api-gateway/package.json) | ESM Node package with Express 4, `pg`, `redis`, `kafkajs`, `uuid`, and `@temporalio/{client,worker,workflow}` v1.11.3; scripts: `dev`, `build`, `start`, `test`, `worker`. |
| [services/api-gateway/package-lock.json](file:///c:/Users/singh/OneDrive/Documents/Ledger_And_Wallet_System/services/api-gateway/package-lock.json) | Locked dependency tree for reproducible `npm ci` installs. |
| [services/api-gateway/tsconfig.json](file:///c:/Users/singh/OneDrive/Documents/Ledger_And_Wallet_System/services/api-gateway/tsconfig.json) | Strict ES2022 + ESNext bundler TypeScript config outputting compiled JS + `.d.ts` files to `dist/`. |
| [services/api-gateway/src/config.ts](file:///c:/Users/singh/OneDrive/Documents/Ledger_And_Wallet_System/services/api-gateway/src/config.ts) | Environment config (`DATABASE_URL`, `REDIS_URL`, `KAFKA_BROKERS`, `POSTING_ENGINE_URL`, `TEMPORAL_ADDRESS`, `WORKFLOW_TASK_QUEUE`, `HTTP_PORT`, `demoTenantId`). |
| [services/api-gateway/src/db.ts](file:///c:/Users/singh/OneDrive/Documents/Ledger_And_Wallet_System/services/api-gateway/src/db.ts) | Exports `createPool(url)` creating a `pg.Pool` (`max: 20`). |
| [services/api-gateway/src/index.ts](file:///c:/Users/singh/OneDrive/Documents/Ledger_And_Wallet_System/services/api-gateway/src/index.ts) | Bootstraps Postgres pool, `PostingClient`, `ReconciliationEngine`, `AiService`, Temporal `Connection`/`WorkflowClient`, Express middleware (`cors`, `express.json()`), and routes on `config.httpPort`. |
| [services/api-gateway/src/posting-client.ts](file:///c:/Users/singh/OneDrive/Documents/Ledger_And_Wallet_System/services/api-gateway/src/posting-client.ts) | Typed HTTP wrapper (`PostingClient`, `PostingError`) forwarding requests to the Go Posting Engine. |
| [services/api-gateway/src/routes.ts](file:///c:/Users/singh/OneDrive/Documents/Ledger_And_Wallet_System/services/api-gateway/src/routes.ts) | Registers all `/api/v1/*` and `/health` Express endpoints with payload validation, audit trail logging, and `PostingError` propagation. |
| [services/api-gateway/src/reconciliation/engine.ts](file:///c:/Users/singh/OneDrive/Documents/Ledger_And_Wallet_System/services/api-gateway/src/reconciliation/engine.ts) | Implements `ReconciliationEngine` (`importStatement`, `runReconciliation`, `postSuspenseEntry`, `detectAnomalies`, `listCases`, `resolveCase`, `addExternalReference`, `getAuditTrail`, `logAudit`). |
| [services/api-gateway/src/ai.ts](file:///c:/Users/singh/OneDrive/Documents/Ledger_And_Wallet_System/services/api-gateway/src/ai.ts) | Implements `validateReadOnlySql` and `AiService` (`query`, `draftExceptionSummary`, `callGemini`, `fallbackQuery`) with schema context injection and local rule-based fallback. |
| [services/api-gateway/src/workflows/definitions.ts](file:///c:/Users/singh/OneDrive/Documents/Ledger_And_Wallet_System/services/api-gateway/src/workflows/definitions.ts) | Temporal deterministic workflow definitions (`payoutWorkflow`, `cardPaymentWorkflow` with `captureCardSignal`/`cancelCardSignal`, `fxConversionWorkflow`, `reconciliationBatchWorkflow`). |
| [services/api-gateway/src/workflows/activities.ts](file:///c:/Users/singh/OneDrive/Documents/Ledger_And_Wallet_System/services/api-gateway/src/workflows/activities.ts) | Temporal activity implementations (`placeHold`, `releaseHold`, `captureHold`, `postSettlement`, `recordExternalReference`, `runReconciliation`, `executeExternalPayout`). |
| [services/api-gateway/src/workflows/worker.ts](file:///c:/Users/singh/OneDrive/Documents/Ledger_And_Wallet_System/services/api-gateway/src/workflows/worker.ts) | Connects via `NativeConnection` to Temporal and runs a `Worker` bundling `definitions.js` and registering all activity handlers on `finlego-workflows`. |
| [services/api-gateway/src/__tests__/gateway.test.ts](file:///c:/Users/singh/OneDrive/Documents/Ledger_And_Wallet_System/services/api-gateway/src/__tests__/gateway.test.ts) | Unit tests (using `node:test` + `node:assert/strict`) verifying `validateReadOnlySql`, AI fallback, reconciliation transaction safety, payout failure simulation, and Express route validation. |

### `dashboard/` (React 18 + Vite Admin Console)

| File | Description |
|---|---|
| [dashboard/Dockerfile](file:///c:/Users/singh/OneDrive/Documents/Ledger_And_Wallet_System/dashboard/Dockerfile) | Multi-stage `node:22-alpine` build running `npm run build` and serving static `dist/` via `serve -s dist -l 3000`. |
| [dashboard/package.json](file:///c:/Users/singh/OneDrive/Documents/Ledger_And_Wallet_System/dashboard/package.json) | React `18.3.1`, Vite `5.4.11`, TypeScript `5.6.3`; scripts: `dev`, `build`, `preview`. |
| [dashboard/package-lock.json](file:///c:/Users/singh/OneDrive/Documents/Ledger_And_Wallet_System/dashboard/package-lock.json) | Locked frontend dependency tree. |
| [dashboard/tsconfig.json](file:///c:/Users/singh/OneDrive/Documents/Ledger_And_Wallet_System/dashboard/tsconfig.json) | Strict ES2020 React JSX TypeScript config (`noEmit: true`). |
| [dashboard/vite.config.ts](file:///c:/Users/singh/OneDrive/Documents/Ledger_And_Wallet_System/dashboard/vite.config.ts) | Vite configuration with `@vitejs/plugin-react`, binding dev server to `0.0.0.0:3000`. |
| [dashboard/index.html](file:///c:/Users/singh/OneDrive/Documents/Ledger_And_Wallet_System/dashboard/index.html) | HTML document shell loading Google Fonts (`Inter` and `JetBrains Mono`) and mounting `/src/main.tsx` into `#root`. |
| [dashboard/src/vite-env.d.ts](file:///c:/Users/singh/OneDrive/Documents/Ledger_And_Wallet_System/dashboard/src/vite-env.d.ts) | Type declarations for Vite `import.meta.env.VITE_API_URL`. |
| [dashboard/src/main.tsx](file:///c:/Users/singh/OneDrive/Documents/Ledger_And_Wallet_System/dashboard/src/main.tsx) | React 18 root entry (`ReactDOM.createRoot`) importing `App.tsx` and `styles.css`. |
| [dashboard/src/api.ts](file:///c:/Users/singh/OneDrive/Documents/Ledger_And_Wallet_System/dashboard/src/api.ts) | Frontend fetch client (`apiClient`), `formatMoney` USD/currency formatter, and TypeScript interfaces (`Wallet`, `Balance`, `IntegrityReport`, `ReconCase`). |
| [dashboard/src/App.tsx](file:///c:/Users/singh/OneDrive/Documents/Ledger_And_Wallet_System/dashboard/src/App.tsx) | 6-view ledger console: `OverviewView` (invariant strip, KPIs, snapshots, anomaly signals), `WalletsView` (filterable account balances), `PostingView` (wallet transfer + live imbalance-checked multi-leg double-entry composer), `ReconciliationView` (exception queue + case inspector + AI incident brief + resolution form), `AuditView`, `SqlWorkbenchView` (NL-to-SQL with read-only badge and result tables), and `ActionDrawer` (`user_wallet`/`merchant_wallet` provisioning & treasury deposit). |
| [dashboard/src/styles.css](file:///c:/Users/singh/OneDrive/Documents/Ledger_And_Wallet_System/dashboard/src/styles.css) | High-density light-mode design system with CSS custom properties, fixed 232px sidebar shell, monospace numeric tables, status badges, segmented controls, SQL code blocks, and slide-over drawer styling. |

---

## 5. REST API Reference

### API Gateway Endpoints (`http://localhost:3001`)

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/health` | Service health check (`{ status: "healthy", service: "api-gateway" }`). |
| `POST` | `/api/v1/wallets` | Create account (`owner_id`, `owner_type`, `account_type`/`wallet_type`, `currency`, optional `tenant_id`). |
| `GET` | `/api/v1/wallets` | List accounts for `tenant_id` (optional `owner_id` filter). |
| `GET` | `/api/v1/wallets/:id/balance` | Fetch `BalanceSnapshot` (`posted`, `available`, `held`, `pending`). |
| `GET` | `/api/v1/wallets/:id/statement` | Fetch up to 100 posted/reversed `entries` for an account. |
| `POST` | `/api/v1/transfers` | Execute wallet-to-wallet transfer (supports `fee_minor` + `fee_account_id`, `Idempotency-Key` header, optional `external_ref`). |
| `POST` | `/api/v1/deposits` | Fund a wallet by debiting the tenant's `treasury` account (`to_account_id`, positive integer `amount_minor`). |
| `POST` | `/api/v1/post` | Post arbitrary multi-leg balanced double-entry transaction (`type`, `entries[]`). |
| `POST` | `/api/v1/holds` | Place an authorization hold (`account_id`, `amount_minor`, `currency`, optional `expires_at`). |
| `POST` | `/api/v1/holds/:id/release` | Release an active hold back to available balance. |
| `POST` | `/api/v1/holds/:id/capture` | Capture an active hold into `to_account_id`. |
| `POST` | `/api/v1/reversals` | Post compensating inverse entries for `original_transaction_id`. |
| `POST` | `/api/v1/workflows/payouts` | Start a Temporal `payoutWorkflow` (`202 Accepted` with `workflow_id`, `run_id`). |
| `POST` | `/api/v1/workflows/reconciliation` | Start a Temporal `reconciliationBatchWorkflow` (`202 Accepted`). |
| `POST` | `/api/v1/reconciliation/import` | Import external statement lines (`source`, `statement_date`, `lines[]`). |
| `POST` | `/api/v1/reconciliation/run` | Match unmatched lines, post suspense for unmatched items, detect drift. |
| `GET` | `/api/v1/reconciliation/cases` | List reconciliation cases (optional `status` filter). |
| `POST` | `/api/v1/reconciliation/cases/:id/resolve` | Resolve an exception case (`notes`, `resolved_by`). |
| `GET` | `/api/v1/integrity` | Combined `IntegrityReport` + real-time `anomalies[]`. |
| `GET` | `/api/v1/audit` | Recent immutable entries from `audit_log`. |
| `GET` | `/api/v1/spend-controls` | List active/inactive `spend_controls` (optional `account_id` filter). |
| `POST` | `/api/v1/spend-controls` | Create a `per_txn_max`, `velocity_daily`, `velocity_monthly`, or `risk_flag` control. |
| `POST` | `/api/v1/accounting-periods/close` | Close `[period_start, period_end]` to block backdated/current postings. |
| `GET` | `/api/v1/tenants` | List configured tenants. |
| `POST` | `/api/v1/ai/query` | Natural-language SQL query (`query`, optional `tenant_id`). |
| `POST` | `/api/v1/ai/cases/:id/summary` | Draft incident summary for a reconciliation case. |

### Posting Engine Internal Endpoints (`http://localhost:18080` on host / `:8080` in Docker)

- `GET /health`
- `POST /v1/accounts`, `GET /v1/accounts`
- `GET /v1/accounts/{id}/balance`, `GET /v1/accounts/{id}/statement`
- `POST /v1/post`, `POST /v1/transfers`
- `POST /v1/holds`, `POST /v1/holds/{id}/release`, `POST /v1/holds/{id}/capture`
- `POST /v1/reversals`
- `GET /v1/integrity?tenant_id=<uuid>`

---

## 6. How to Run Everything

### Prerequisites
- **Docker & Docker Compose** (required for Postgres, Redis, Redpanda, Temporal, and full-stack container runs)
- **Node.js 22+** and **Go 1.22+** (required for running `scripts/seed.mjs`, local dev hot-reload, or running test suites directly)

### Option A: Run Full Stack via Docker Compose (Recommended)

1. **Build and start all 9 services**:
   ```bash
   docker compose up -d --build
   ```
2. **Verify container health**:
   ```bash
   docker compose ps
   ```
   Wait until `postgres`, `redis`, and `redpanda` report `healthy` and `posting-engine`, `api-gateway`, `workflow-worker`, `temporal`, `temporal-ui`, and `dashboard` are `Up`.
3. **Seed demo wallets and sample transactions**:
   ```bash
   node scripts/seed.mjs
   ```
4. **Access the interfaces**:
   - **Admin Dashboard**: [http://localhost:3000](http://localhost:3000)
   - **API Gateway Health**: [http://localhost:3001/health](http://localhost:3001/health)
   - **Posting Engine Health**: [http://localhost:18080/health](http://localhost:18080/health)
   - **Temporal Web UI**: [http://localhost:8088](http://localhost:8088)
5. **Enable full Gemini AI SQL generation (optional)**:
   Set `GEMINI_API_KEY=<your-key>` on the `api-gateway` service in `docker-compose.yml` (or export it before starting `api-gateway` locally). Without it, `AiService` uses the built-in deterministic fallback queries.
6. **Reset database cleanly (if desired)**:
   ```bash
   docker compose down -v
   docker compose up -d --build
   node scripts/seed.mjs
   ```
   *(Removing volumes with `-v` re-runs `migrations/001_init.sql` from scratch.)*

### Option B: Hybrid Local Development (Hot Reload)

Run only infrastructure containers in Docker, and run the 3 application services locally:

1. **Start infrastructure containers**:
   ```bash
   docker compose up -d postgres redis redpanda temporal temporal-ui
   ```
2. **Terminal 1 — Go Posting Engine** (note host ports `15432` and `16379`):
   ```bash
   cd services/posting-engine
   DATABASE_URL="postgres://finlego:finlego_dev@localhost:15432/ledger?sslmode=disable" \
   REDIS_URL="redis://localhost:16379" \
   KAFKA_BROKERS="localhost:9092" \
   HTTP_ADDR=":8080" \
   go run ./cmd/server
   ```
3. **Terminal 2 — API Gateway**:
   ```bash
   cd services/api-gateway
   npm install
   DATABASE_URL="postgres://finlego:finlego_dev@localhost:15432/ledger" \
   REDIS_URL="redis://localhost:16379" \
   POSTING_ENGINE_URL="http://localhost:8080" \
   TEMPORAL_ADDRESS="localhost:7233" \
   npm run dev
   ```
4. **Terminal 3 — Temporal Workflow Worker**:
   ```bash
   cd services/api-gateway
   DATABASE_URL="postgres://finlego:finlego_dev@localhost:15432/ledger" \
   POSTING_ENGINE_URL="http://localhost:8080" \
   TEMPORAL_ADDRESS="localhost:7233" \
   npm run worker
   ```
5. **Terminal 4 — Dashboard (Vite HMR)**:
   ```bash
   cd dashboard
   npm install
   npm run dev
   ```

---

## 7. Testing & Continuous Integration

### 1. Go Posting Engine (`go vet` + Unit & Integration Tests)
Requires `postgres` (`localhost:15432`) and `redis` (`localhost:16379`) running (override with `TEST_DATABASE_URL` and `TEST_REDIS_URL`):
```bash
cd services/posting-engine
go vet ./...
go test -count=1 -v ./...
```
Tests run cleanly in isolated random-UUID tenants and clean up their own rows on exit without wiping demo data.

### 2. API Gateway (`tsc` + Unit Tests)
```bash
cd services/api-gateway
npm run build
npm test
```

### 3. Dashboard (`tsc` + Production Vite Bundle)
```bash
cd dashboard
npm run build
```

### 4. GitHub Actions CI
Every push or pull request to `main` automatically executes all three pipelines in [.github/workflows/ci.yml](file:///c:/Users/singh/OneDrive/Documents/Ledger_And_Wallet_System/.github/workflows/ci.yml) using GitHub-hosted `postgres:16-alpine` and `redis:7-alpine` service containers.
