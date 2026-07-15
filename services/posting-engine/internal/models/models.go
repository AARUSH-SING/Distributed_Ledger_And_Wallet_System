package models

import (
	"time"

	"github.com/google/uuid"
)

type Direction string

const (
	Debit  Direction = "debit"
	Credit Direction = "credit"
)

type AccountType string

const (
	UserWallet        AccountType = "user_wallet"
	MerchantWallet    AccountType = "merchant_wallet"
	Treasury          AccountType = "treasury"
	Fees              AccountType = "fees"
	Reserves          AccountType = "reserves"
	Settlement        AccountType = "settlement"
	ExternalClearing  AccountType = "external_clearing"
	Suspense          AccountType = "suspense"
	Rewards           AccountType = "rewards"
	Escrow            AccountType = "escrow"
)

type TransactionType string

const (
	Transfer      TransactionType = "transfer"
	CardAuth      TransactionType = "card_auth"
	CardCapture   TransactionType = "card_capture"
	Refund        TransactionType = "refund"
	Payout        TransactionType = "payout"
	FXConversion  TransactionType = "fx_conversion"
	Fee           TransactionType = "fee"
	HoldPlace     TransactionType = "hold_place"
	HoldRelease   TransactionType = "hold_release"
	HoldCapture   TransactionType = "hold_capture"
	Reversal      TransactionType = "reversal"
	Deposit       TransactionType = "deposit"
	Withdrawal    TransactionType = "withdrawal"
	SettlementTxn TransactionType = "settlement"
)

type Account struct {
	ID          uuid.UUID   `json:"id"`
	TenantID    uuid.UUID   `json:"tenant_id"`
	OwnerType   string      `json:"owner_type"`
	OwnerID     string      `json:"owner_id"`
	AccountType AccountType `json:"account_type"`
	Currency    string      `json:"currency"`
	Status      string      `json:"status"`
}

type BalanceSnapshot struct {
	AccountID            uuid.UUID `json:"account_id"`
	PostedBalanceMinor   int64     `json:"posted_balance_minor"`
	AvailableBalanceMinor int64    `json:"available_balance_minor"`
	HeldBalanceMinor     int64     `json:"held_balance_minor"`
	PendingBalanceMinor  int64     `json:"pending_balance_minor"`
	Version              int64     `json:"version"`
	UpdatedAt            time.Time `json:"updated_at"`
}

type EntryLine struct {
	AccountID    uuid.UUID `json:"account_id"`
	Direction    Direction `json:"direction"`
	AmountMinor  int64     `json:"amount_minor"`
	Currency     string    `json:"currency"`
}

type PostRequest struct {
	TenantID        uuid.UUID       `json:"tenant_id"`
	Type            TransactionType `json:"type"`
	IdempotencyKey  string          `json:"idempotency_key"`
	ReferenceID     string          `json:"reference_id,omitempty"`
	Description     string          `json:"description,omitempty"`
	Actor           string          `json:"actor,omitempty"`
	SourceSystem    string          `json:"source_system,omitempty"`
	EffectiveAt     *time.Time      `json:"effective_at,omitempty"`
	Metadata        map[string]any  `json:"metadata,omitempty"`
	Entries         []EntryLine     `json:"entries"`
}

type PostResult struct {
	TransactionID uuid.UUID `json:"transaction_id"`
	Status        string    `json:"status"`
	Entries       int       `json:"entries_count"`
}

type TransferRequest struct {
	TenantID       uuid.UUID `json:"tenant_id"`
	IdempotencyKey string    `json:"idempotency_key"`
	FromAccountID  uuid.UUID `json:"from_account_id"`
	ToAccountID    uuid.UUID `json:"to_account_id"`
	AmountMinor    int64     `json:"amount_minor"`
	Currency       string    `json:"currency"`
	ReferenceID    string    `json:"reference_id,omitempty"`
	Description    string    `json:"description,omitempty"`
	Actor          string    `json:"actor,omitempty"`
	FeeMinor       int64     `json:"fee_minor,omitempty"`
	FeeAccountID   *uuid.UUID `json:"fee_account_id,omitempty"`
}

type HoldRequest struct {
	TenantID       uuid.UUID  `json:"tenant_id"`
	IdempotencyKey string     `json:"idempotency_key"`
	AccountID      uuid.UUID  `json:"account_id"`
	AmountMinor    int64      `json:"amount_minor"`
	Currency       string     `json:"currency"`
	Reason         string     `json:"reason,omitempty"`
	ExpiresAt      *time.Time `json:"expires_at,omitempty"`
	ReferenceID    string     `json:"reference_id,omitempty"`
	Actor          string     `json:"actor,omitempty"`
}

type HoldResult struct {
	HoldID        uuid.UUID `json:"hold_id"`
	TransactionID uuid.UUID `json:"transaction_id"`
}

type ReversalRequest struct {
	TenantID              uuid.UUID `json:"tenant_id"`
	IdempotencyKey        string    `json:"idempotency_key"`
	OriginalTransactionID uuid.UUID `json:"original_transaction_id"`
	Reason                string    `json:"reason,omitempty"`
	Actor                 string    `json:"actor,omitempty"`
}

type CreateAccountRequest struct {
	TenantID    uuid.UUID   `json:"tenant_id"`
	OwnerType   string      `json:"owner_type"`
	OwnerID     string      `json:"owner_id"`
	AccountType AccountType `json:"account_type"`
	Currency    string      `json:"currency"`
}

type Transaction struct {
	ID             uuid.UUID       `json:"id"`
	TenantID       uuid.UUID       `json:"tenant_id"`
	Type           TransactionType `json:"type"`
	Status         string          `json:"status"`
	ReferenceID    string          `json:"reference_id,omitempty"`
	IdempotencyKey string          `json:"idempotency_key"`
	Description    string          `json:"description,omitempty"`
	EffectiveAt    time.Time       `json:"effective_at"`
	CreatedAt      time.Time       `json:"created_at"`
	ReversesID     *uuid.UUID      `json:"reverses_id,omitempty"`
}

type LedgerEntry struct {
	ID            uuid.UUID `json:"id"`
	TransactionID uuid.UUID `json:"transaction_id"`
	AccountID     uuid.UUID `json:"account_id"`
	Direction     Direction `json:"direction"`
	AmountMinor   int64     `json:"amount_minor"`
	Currency      string    `json:"currency"`
	SequenceNo    int       `json:"sequence_no"`
	CreatedAt     time.Time `json:"created_at"`
}

type Hold struct {
	ID                  uuid.UUID  `json:"id"`
	TenantID            uuid.UUID  `json:"tenant_id"`
	AccountID           uuid.UUID  `json:"account_id"`
	AmountMinor         int64      `json:"amount_minor"`
	Currency            string     `json:"currency"`
	Status              string     `json:"status"`
	Reason              string     `json:"reason,omitempty"`
	LinkedTransactionID *uuid.UUID `json:"linked_transaction_id,omitempty"`
	ExpiresAt           *time.Time `json:"expires_at,omitempty"`
	CreatedAt           time.Time  `json:"created_at"`
}

type IntegrityReport struct {
	UnbalancedTransactions int            `json:"unbalanced_transactions"`
	BalanceDriftAccounts   int            `json:"balance_drift_accounts"`
	UnreconciledItems      int            `json:"unreconciled_items"`
	OpenReconCases         int            `json:"open_recon_cases"`
	ActiveHolds            int            `json:"active_holds"`
	ExpiredHolds           int            `json:"expired_holds"`
	SuspenseTotalMinor     int64          `json:"suspense_total_minor"`
	SettlementLagHours     float64        `json:"settlement_lag_hours"`
}
