-- FinLego: High-Throughput Distributed Ledger and Wallet OS
-- Append-only double-entry schema. Never UPDATE/DELETE entries after posting.

CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- Tenants (multi-tenant fintech-grade)
CREATE TABLE tenants (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name        TEXT NOT NULL,
    slug        TEXT NOT NULL UNIQUE,
    status      TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'closed')),
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Chart of accounts
CREATE TABLE accounts (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id),
    owner_type      TEXT NOT NULL CHECK (owner_type IN ('user', 'merchant', 'system', 'external')),
    owner_id        TEXT NOT NULL,
    account_type    TEXT NOT NULL CHECK (account_type IN (
        'user_wallet', 'merchant_wallet', 'treasury', 'fees', 'reserves',
        'settlement', 'external_clearing', 'suspense', 'rewards', 'escrow'
    )),
    currency        CHAR(3) NOT NULL,
    status          TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'frozen', 'closed')),
    metadata        JSONB NOT NULL DEFAULT '{}',
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, owner_type, owner_id, account_type, currency)
);

CREATE INDEX idx_accounts_tenant ON accounts(tenant_id);
CREATE INDEX idx_accounts_owner ON accounts(tenant_id, owner_type, owner_id);

-- Immutable ledger transactions (business events)
CREATE TABLE transactions (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id           UUID NOT NULL REFERENCES tenants(id),
    type                TEXT NOT NULL CHECK (type IN (
        'transfer', 'card_auth', 'card_capture', 'refund', 'payout',
        'fx_conversion', 'fee', 'hold_place', 'hold_release', 'hold_capture',
        'reversal', 'deposit', 'withdrawal', 'settlement'
    )),
    status              TEXT NOT NULL DEFAULT 'posted' CHECK (status IN ('pending', 'posted', 'reversed', 'failed')),
    reference_id        TEXT,
    idempotency_key     TEXT NOT NULL,
    description         TEXT,
    metadata            JSONB NOT NULL DEFAULT '{}',
    actor               TEXT,
    source_system       TEXT,
    effective_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    reversed_by_id      UUID REFERENCES transactions(id),
    reverses_id         UUID REFERENCES transactions(id),
    UNIQUE (tenant_id, idempotency_key)
);

CREATE INDEX idx_transactions_tenant ON transactions(tenant_id, created_at DESC);
CREATE INDEX idx_transactions_reference ON transactions(tenant_id, reference_id);
CREATE INDEX idx_transactions_type ON transactions(tenant_id, type);

-- Immutable double-entry lines (append-only)
CREATE TABLE entries (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    transaction_id  UUID NOT NULL REFERENCES transactions(id),
    account_id      UUID NOT NULL REFERENCES accounts(id),
    direction       TEXT NOT NULL CHECK (direction IN ('debit', 'credit')),
    amount_minor    BIGINT NOT NULL CHECK (amount_minor > 0),
    currency        CHAR(3) NOT NULL,
    sequence_no     INT NOT NULL,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (transaction_id, sequence_no)
);

CREATE INDEX idx_entries_account ON entries(account_id, created_at);
CREATE INDEX idx_entries_transaction ON entries(transaction_id);

-- Holds: reserved funds reducing available balance
CREATE TABLE holds (
    id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id               UUID NOT NULL REFERENCES tenants(id),
    account_id              UUID NOT NULL REFERENCES accounts(id),
    amount_minor            BIGINT NOT NULL CHECK (amount_minor > 0),
    currency                CHAR(3) NOT NULL,
    status                  TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'released', 'captured', 'expired')),
    reason                  TEXT,
    linked_transaction_id   UUID REFERENCES transactions(id),
    expires_at              TIMESTAMPTZ,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_holds_account ON holds(account_id, status);
CREATE INDEX idx_holds_expires ON holds(expires_at) WHERE status = 'active';

-- Balance snapshots for fast reads (ledger entries remain source of truth)
CREATE TABLE balance_snapshots (
    account_id                  UUID PRIMARY KEY REFERENCES accounts(id),
    posted_balance_minor        BIGINT NOT NULL DEFAULT 0,
    available_balance_minor     BIGINT NOT NULL DEFAULT 0,
    held_balance_minor          BIGINT NOT NULL DEFAULT 0,
    pending_balance_minor       BIGINT NOT NULL DEFAULT 0,
    version                     BIGINT NOT NULL DEFAULT 0,
    last_entry_id               UUID,
    updated_at                  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- External references for reconciliation
CREATE TABLE external_references (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    transaction_id  UUID NOT NULL REFERENCES transactions(id),
    provider        TEXT NOT NULL,
    provider_ref    TEXT,
    bank_ref        TEXT,
    network_ref     TEXT,
    metadata        JSONB NOT NULL DEFAULT '{}',
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_ext_refs_provider ON external_references(provider, provider_ref);
CREATE INDEX idx_ext_refs_transaction ON external_references(transaction_id);

-- Reconciliation cases
CREATE TABLE reconciliation_cases (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id           UUID NOT NULL REFERENCES tenants(id),
    source              TEXT NOT NULL,
    severity            TEXT NOT NULL CHECK (severity IN ('low', 'medium', 'high', 'critical')),
    status              TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'investigating', 'resolved', 'dismissed')),
    case_type           TEXT NOT NULL CHECK (case_type IN (
        'missing', 'duplicate', 'delayed', 'amount_mismatch', 'unmatched', 'drift'
    )),
    expected_amount_minor BIGINT,
    actual_amount_minor   BIGINT,
    currency            CHAR(3),
    internal_ref        TEXT,
    external_ref        TEXT,
    description         TEXT,
    resolution_notes    TEXT,
    assigned_to         TEXT,
    detected_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    resolved_at         TIMESTAMPTZ,
    metadata            JSONB NOT NULL DEFAULT '{}'
);

CREATE INDEX idx_recon_tenant_status ON reconciliation_cases(tenant_id, status);

-- External statement lines for daily reconciliation
CREATE TABLE external_statement_lines (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id           UUID NOT NULL REFERENCES tenants(id),
    source              TEXT NOT NULL,
    statement_date      DATE NOT NULL,
    provider_ref        TEXT NOT NULL,
    amount_minor        BIGINT NOT NULL,
    currency            CHAR(3) NOT NULL,
    direction           TEXT NOT NULL CHECK (direction IN ('debit', 'credit')),
    description         TEXT,
    raw_data            JSONB NOT NULL DEFAULT '{}',
    matched_transaction_id UUID REFERENCES transactions(id),
    match_status        TEXT NOT NULL DEFAULT 'unmatched' CHECK (match_status IN ('unmatched', 'matched', 'exception')),
    imported_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, source, provider_ref)
);

CREATE INDEX idx_stmt_lines_unmatched ON external_statement_lines(tenant_id, match_status) WHERE match_status = 'unmatched';

-- Closed accounting periods
CREATE TABLE accounting_periods (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id   UUID NOT NULL REFERENCES tenants(id),
    period_start DATE NOT NULL,
    period_end   DATE NOT NULL,
    status      TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
    closed_at   TIMESTAMPTZ,
    closed_by   TEXT,
    UNIQUE (tenant_id, period_start, period_end)
);

-- Audit log (immutable)
CREATE TABLE audit_log (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id   UUID REFERENCES tenants(id),
    entity_type TEXT NOT NULL,
    entity_id   UUID NOT NULL,
    action      TEXT NOT NULL,
    actor       TEXT,
    source      TEXT,
    changes     JSONB NOT NULL DEFAULT '{}',
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_audit_tenant ON audit_log(tenant_id, created_at DESC);

-- Spend controls and velocity limits
CREATE TABLE spend_controls (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id),
    account_id      UUID NOT NULL REFERENCES accounts(id),
    control_type    TEXT NOT NULL CHECK (control_type IN ('velocity_daily', 'velocity_monthly', 'per_txn_max', 'risk_flag')),
    limit_minor     BIGINT,
    currency        CHAR(3),
    is_active       BOOLEAN NOT NULL DEFAULT true,
    metadata        JSONB NOT NULL DEFAULT '{}',
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Idempotency records (DB fallback when Redis unavailable)
CREATE TABLE idempotency_records (
    tenant_id       UUID NOT NULL REFERENCES tenants(id),
    idempotency_key TEXT NOT NULL,
    request_hash    TEXT NOT NULL,
    response_body   JSONB NOT NULL,
    status_code     INT NOT NULL,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at      TIMESTAMPTZ NOT NULL DEFAULT (now() + interval '24 hours'),
    PRIMARY KEY (tenant_id, idempotency_key)
);

-- Integrity view: unbalanced transactions
CREATE VIEW v_unbalanced_transactions AS
SELECT
    t.id AS transaction_id,
    t.tenant_id,
    t.type,
    e.currency,
    SUM(CASE WHEN e.direction = 'debit' THEN e.amount_minor ELSE 0 END) AS total_debits,
    SUM(CASE WHEN e.direction = 'credit' THEN e.amount_minor ELSE 0 END) AS total_credits,
    SUM(CASE WHEN e.direction = 'debit' THEN e.amount_minor ELSE -e.amount_minor END) AS imbalance
FROM transactions t
JOIN entries e ON e.transaction_id = t.id
WHERE t.status = 'posted'
GROUP BY t.id, t.tenant_id, t.type, e.currency
HAVING SUM(CASE WHEN e.direction = 'debit' THEN e.amount_minor ELSE -e.amount_minor END) != 0;

-- Integrity view: snapshot drift
CREATE VIEW v_balance_drift AS
SELECT
    a.id AS account_id,
    a.tenant_id,
    a.currency,
    bs.posted_balance_minor AS snapshot_posted,
    COALESCE(computed.computed_posted, 0) AS computed_posted,
    bs.posted_balance_minor - COALESCE(computed.computed_posted, 0) AS drift
FROM accounts a
LEFT JOIN balance_snapshots bs ON bs.account_id = a.id
LEFT JOIN LATERAL (
    SELECT SUM(CASE WHEN e.direction = 'credit' THEN e.amount_minor ELSE -e.amount_minor END) AS computed_posted
    FROM entries e
    JOIN transactions t ON t.id = e.transaction_id
    WHERE e.account_id = a.id AND t.status = 'posted'
) computed ON true
WHERE bs.posted_balance_minor IS DISTINCT FROM COALESCE(computed.computed_posted, 0);

-- Seed default tenant and system accounts
INSERT INTO tenants (id, name, slug) VALUES
    ('00000000-0000-0000-0000-000000000001', 'Demo Fintech', 'demo');

INSERT INTO accounts (tenant_id, owner_type, owner_id, account_type, currency) VALUES
    ('00000000-0000-0000-0000-000000000001', 'system', 'platform', 'treasury', 'USD'),
    ('00000000-0000-0000-0000-000000000001', 'system', 'platform', 'fees', 'USD'),
    ('00000000-0000-0000-0000-000000000001', 'system', 'platform', 'reserves', 'USD'),
    ('00000000-0000-0000-0000-000000000001', 'system', 'platform', 'settlement', 'USD'),
    ('00000000-0000-0000-0000-000000000001', 'system', 'platform', 'external_clearing', 'USD'),
    ('00000000-0000-0000-0000-000000000001', 'system', 'platform', 'suspense', 'USD');

-- Initialize balance snapshots for system accounts
INSERT INTO balance_snapshots (account_id, posted_balance_minor, available_balance_minor)
SELECT id, 0, 0 FROM accounts;
