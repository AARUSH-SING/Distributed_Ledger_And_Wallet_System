# FinLego — High-Throughput Distributed Ledger & Wallet OS

A production-grade subledger and wallet platform for fintechs. Built on append-only double-entry accounting with real-time correctness, auditability, reconciliation, and durability under failure.

**Not a blockchain demo.** This is the financial infrastructure layer that powers wallets, cards, lending, remittance, and payout products.

## Why Fintechs Care

- **Correct by design** — double-entry, immutable, reversible, idempotent
- **Fast at scale** — Go posting engine with account-level locking and balance snapshots
- **Operationally ready** — reconciliation engine, exception cases, integrity dashboard
- **Integration-ready** — REST APIs, Kafka event streams, Temporal workflow scaffolding
- **Compliance-ready** — audit trails, external references, closed period support

## Architecture

```
API Gateway (TypeScript)  →  Posting Engine (Go)  →  PostgreSQL
         ↓                        ↓                      ↓
   Reconciliation            Kafka Events          Balance Snapshots
   Temporal Workflows        Idempotency (Redis)   Audit Trail
         ↓
   Admin Dashboard (React)
```

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the full design document.

## Quick Start

### Prerequisites

- Docker & Docker Compose
- (Optional) Go 1.22+ and Node.js 22+ for local development

### Run Everything

```bash
docker compose up --build
```

Services:
| Service | URL | Purpose |
|---------|-----|---------|
| Dashboard | http://localhost:3000 | Admin UI |
| API Gateway | http://localhost:3001 | REST APIs |
| Posting Engine | http://localhost:8080 | Core ledger |
| Temporal UI | http://localhost:8088 | Workflow monitor |
| PostgreSQL | localhost:5432 | Primary datastore |
| Redis | localhost:6379 | Idempotency cache |
| Redpanda (Kafka) | localhost:9092 | Event bus |

### Seed Demo Data

After services are healthy:

```bash
node scripts/seed.mjs
```

This creates three wallets (alice, bob, merchant-001), funds them, and runs a sample transfer.

## API Examples

### Create a Wallet

```bash
curl -X POST http://localhost:3001/api/v1/wallets \
  -H "Content-Type: application/json" \
  -d '{"owner_id": "user-42", "currency": "USD"}'
```

### Fund from Treasury

```bash
curl -X POST http://localhost:3001/api/v1/deposits \
  -H "Content-Type: application/json" \
  -d '{
    "to_account_id": "<wallet-id>",
    "amount_minor": 10000,
    "idempotency_key": "deposit-001"
  }'
```

### Transfer Between Wallets

```bash
curl -X POST http://localhost:3001/api/v1/transfers \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: xfer-001" \
  -d '{
    "from_account_id": "<from-id>",
    "to_account_id": "<to-id>",
    "amount_minor": 2500,
    "currency": "USD"
  }'
```

### Place a Hold (Card Authorization)

```bash
curl -X POST http://localhost:3001/api/v1/holds \
  -H "Content-Type: application/json" \
  -d '{
    "account_id": "<wallet-id>",
    "amount_minor": 5000,
    "currency": "USD",
    "reason": "card_auth",
    "idempotency_key": "hold-001"
  }'
```

### Reverse a Transaction

```bash
curl -X POST http://localhost:3001/api/v1/reversals \
  -H "Content-Type: application/json" \
  -d '{
    "original_transaction_id": "<txn-id>",
    "idempotency_key": "rev-001",
    "reason": "customer dispute"
  }'
```

### Check Financial Integrity

```bash
curl http://localhost:3001/api/v1/integrity
```

## Project Structure

```
├── docker-compose.yml          # Full stack orchestration
├── migrations/                 # PostgreSQL schema
├── scripts/seed.mjs            # Demo data seeder
├── docs/ARCHITECTURE.md        # Design document
├── services/
│   ├── posting-engine/         # Go — core double-entry engine
│   └── api-gateway/            # TypeScript — APIs, reconciliation, workflows
└── dashboard/                  # React — admin UI
```

## Core Design Rules

1. Amounts stored as integers in minor units — never floats
2. Ledger entries are append-only — never UPDATE or DELETE after posting
3. Reversals create compensating entries linked to the original
4. Every externally triggered write requires an idempotency key
5. Balance snapshots are fast-read caches; entries are the source of truth
6. Per-account locking ensures consistency under concurrent load

## Development

### Local Go Engine

```bash
cd services/posting-engine
go mod tidy
go run ./cmd/server
```

### Local API Gateway

```bash
cd services/api-gateway
npm install
npm run dev
```

### Local Dashboard

```bash
cd dashboard
npm install
npm run dev
```

## License

MIT
