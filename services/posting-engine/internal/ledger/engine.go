package ledger

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"time"

	"github.com/finlego/posting-engine/internal/events"
	"github.com/finlego/posting-engine/internal/models"
	"github.com/finlego/posting-engine/internal/store"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/redis/go-redis/v9"
)

var (
	ErrUnbalanced           = errors.New("entries do not balance: debits must equal credits per currency")
	ErrInsufficientFunds    = errors.New("insufficient available balance")
	ErrDuplicateIdempotency = errors.New("duplicate idempotency key")
	ErrAccountNotFound      = errors.New("account not found")
	ErrAccountFrozen        = errors.New("account is frozen or closed")
	ErrTransactionNotFound  = errors.New("transaction not found")
	ErrAlreadyReversed      = errors.New("transaction already reversed")
	ErrHoldNotFound         = errors.New("hold not found")
	ErrHoldNotActive        = errors.New("hold is not active")
	ErrInvalidAmount        = errors.New("amount must be positive")
	ErrClosedPeriod         = errors.New("accounting period is closed")
	ErrSpendControlExceeded = errors.New("spend control limit exceeded")
	ErrRiskBlocked          = errors.New("account blocked by active risk control")
)

type Engine struct {
	db        *store.Postgres
	redis     *redis.Client
	publisher *events.Publisher
}

func NewEngine(db *store.Postgres, redis *redis.Client, publisher *events.Publisher) *Engine {
	return &Engine{db: db, redis: redis, publisher: publisher}
}

func (e *Engine) CreateAccount(ctx context.Context, req models.CreateAccountRequest) (*models.Account, error) {
	var acct models.Account
	err := e.db.Pool.QueryRow(ctx, `
		INSERT INTO accounts (tenant_id, owner_type, owner_id, account_type, currency)
		VALUES ($1, $2, $3, $4, $5)
		ON CONFLICT (tenant_id, owner_type, owner_id, account_type, currency) DO UPDATE
		SET updated_at = now()
		RETURNING id, tenant_id, owner_type, owner_id, account_type, currency, status
	`, req.TenantID, req.OwnerType, req.OwnerID, req.AccountType, req.Currency).Scan(
		&acct.ID, &acct.TenantID, &acct.OwnerType, &acct.OwnerID, &acct.AccountType, &acct.Currency, &acct.Status,
	)
	if err != nil {
		return nil, fmt.Errorf("create account: %w", err)
	}

	_, err = e.db.Pool.Exec(ctx, `
		INSERT INTO balance_snapshots (account_id) VALUES ($1) ON CONFLICT DO NOTHING
	`, acct.ID)
	if err != nil {
		return nil, fmt.Errorf("create snapshot: %w", err)
	}

	return &acct, nil
}

func (e *Engine) GetBalance(ctx context.Context, accountID uuid.UUID) (*models.BalanceSnapshot, error) {
	var snap models.BalanceSnapshot
	err := e.db.Pool.QueryRow(ctx, `
		SELECT account_id, posted_balance_minor, available_balance_minor,
		       held_balance_minor, pending_balance_minor, version, updated_at
		FROM balance_snapshots WHERE account_id = $1
	`, accountID).Scan(
		&snap.AccountID, &snap.PostedBalanceMinor, &snap.AvailableBalanceMinor,
		&snap.HeldBalanceMinor, &snap.PendingBalanceMinor, &snap.Version, &snap.UpdatedAt,
	)
	if err != nil {
		return nil, fmt.Errorf("get balance: %w", err)
	}
	return &snap, nil
}

func (e *Engine) Post(ctx context.Context, req models.PostRequest) (*models.PostResult, error) {
	if err := validateEntries(req.Entries); err != nil {
		return nil, err
	}

	if cached, err := e.checkIdempotency(ctx, req.TenantID, req.IdempotencyKey); err != nil {
		return nil, err
	} else if cached != nil {
		return cached, nil
	}

	tx, err := e.db.Pool.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)

	accountIDs := uniqueAccountIDs(req.Entries)
	accountTypes, err := e.lockAccounts(ctx, tx, accountIDs)
	if err != nil {
		return nil, err
	}

	for _, aid := range accountIDs {
		if err := e.checkAccountStatus(ctx, tx, aid); err != nil {
			return nil, err
		}
	}

	effectiveAt := time.Now().UTC()
	if req.EffectiveAt != nil {
		effectiveAt = *req.EffectiveAt
	}

	if err := e.checkClosedPeriod(ctx, tx, req.TenantID, effectiveAt); err != nil {
		return nil, err
	}

	if err := e.checkSpendControls(ctx, tx, req.TenantID, req.Entries, accountTypes); err != nil {
		return nil, err
	}

	metaJSON, _ := json.Marshal(req.Metadata)

	var txnID uuid.UUID
	err = tx.QueryRow(ctx, `
		INSERT INTO transactions (tenant_id, type, status, reference_id, idempotency_key,
			description, metadata, actor, source_system, effective_at)
		VALUES ($1, $2, 'posted', $3, $4, $5, $6, $7, $8, $9)
		RETURNING id
	`, req.TenantID, req.Type, req.ReferenceID, req.IdempotencyKey,
		req.Description, metaJSON, req.Actor, req.SourceSystem, effectiveAt).Scan(&txnID)
	if err != nil {
		if isUniqueViolation(err) {
			return nil, ErrDuplicateIdempotency
		}
		return nil, fmt.Errorf("insert transaction: %w", err)
	}

	for i, entry := range req.Entries {
		_, err = tx.Exec(ctx, `
			INSERT INTO entries (transaction_id, account_id, direction, amount_minor, currency, sequence_no)
			VALUES ($1, $2, $3, $4, $5, $6)
		`, txnID, entry.AccountID, entry.Direction, entry.AmountMinor, entry.Currency, i+1)
		if err != nil {
			return nil, fmt.Errorf("insert entry: %w", err)
		}

		delta := entry.AmountMinor
		if entry.Direction == models.Debit {
			delta = -delta
		}

		cmdTag, err := tx.Exec(ctx, `
			UPDATE balance_snapshots
			SET posted_balance_minor = posted_balance_minor + $2,
			    available_balance_minor = available_balance_minor + $2,
			    version = version + 1,
			    updated_at = now()
			WHERE account_id = $1
		`, entry.AccountID, delta)
		if err != nil {
			return nil, fmt.Errorf("update snapshot: %w", err)
		}
		if cmdTag.RowsAffected() == 0 {
			return nil, fmt.Errorf("update snapshot affected 0 rows for account %s", entry.AccountID)
		}

		if accType, ok := accountTypes[entry.AccountID]; ok && isCustomerAccount(accType) {
			var available int64
			err = tx.QueryRow(ctx, `
				SELECT available_balance_minor FROM balance_snapshots WHERE account_id = $1
			`, entry.AccountID).Scan(&available)
			if err != nil {
				return nil, fmt.Errorf("check available balance: %w", err)
			}
			if available < 0 {
				return nil, ErrInsufficientFunds
			}
		}
	}

	result := &models.PostResult{
		TransactionID: txnID,
		Status:        "posted",
		Entries:       len(req.Entries),
	}

	if err := e.saveIdempotencyRecord(ctx, tx, req.TenantID, req.IdempotencyKey, req, result, 201); err != nil {
		return nil, fmt.Errorf("save idempotency record: %w", err)
	}

	if err := tx.Commit(ctx); err != nil {
		return nil, err
	}

	e.cacheIdempotency(ctx, req.TenantID, req.IdempotencyKey, result)
	e.publishEvent(ctx, events.LedgerEvent{
		EventType:     "transaction.posted",
		TenantID:      req.TenantID,
		TransactionID: txnID,
		Payload: map[string]any{
			"type":    req.Type,
			"entries": len(req.Entries),
		},
	})

	return result, nil
}

func (e *Engine) Transfer(ctx context.Context, req models.TransferRequest) (*models.PostResult, error) {
	if req.AmountMinor <= 0 {
		return nil, ErrInvalidAmount
	}

	entries := []models.EntryLine{
		{AccountID: req.FromAccountID, Direction: models.Debit, AmountMinor: req.AmountMinor, Currency: req.Currency},
		{AccountID: req.ToAccountID, Direction: models.Credit, AmountMinor: req.AmountMinor, Currency: req.Currency},
	}

	if req.FeeMinor > 0 && req.FeeAccountID != nil {
		entries = append(entries,
			models.EntryLine{AccountID: req.FromAccountID, Direction: models.Debit, AmountMinor: req.FeeMinor, Currency: req.Currency},
			models.EntryLine{AccountID: *req.FeeAccountID, Direction: models.Credit, AmountMinor: req.FeeMinor, Currency: req.Currency},
		)
	}

	return e.Post(ctx, models.PostRequest{
		TenantID:       req.TenantID,
		Type:           models.Transfer,
		IdempotencyKey: req.IdempotencyKey,
		ReferenceID:    req.ReferenceID,
		Description:    req.Description,
		Actor:          req.Actor,
		Entries:        entries,
	})
}

func (e *Engine) PlaceHold(ctx context.Context, req models.HoldRequest) (*models.HoldResult, error) {
	if req.AmountMinor <= 0 {
		return nil, ErrInvalidAmount
	}

	if cached, err := e.checkIdempotencyHold(ctx, req.TenantID, req.IdempotencyKey); err != nil {
		return nil, err
	} else if cached != nil {
		return cached, nil
	}

	tx, err := e.db.Pool.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)

	if _, err := e.lockAccounts(ctx, tx, []uuid.UUID{req.AccountID}); err != nil {
		return nil, err
	}

	if err := e.checkAccountStatus(ctx, tx, req.AccountID); err != nil {
		return nil, err
	}

	if err := e.checkClosedPeriod(ctx, tx, req.TenantID, time.Now().UTC()); err != nil {
		return nil, err
	}

	var available int64
	err = tx.QueryRow(ctx, `
		SELECT available_balance_minor FROM balance_snapshots WHERE account_id = $1 FOR UPDATE
	`, req.AccountID).Scan(&available)
	if err != nil {
		return nil, ErrAccountNotFound
	}
	if available < req.AmountMinor {
		return nil, ErrInsufficientFunds
	}

	var txnID uuid.UUID
	err = tx.QueryRow(ctx, `
		INSERT INTO transactions (tenant_id, type, status, reference_id, idempotency_key, actor)
		VALUES ($1, 'hold_place', 'posted', $2, $3, $4) RETURNING id
	`, req.TenantID, req.ReferenceID, req.IdempotencyKey, req.Actor).Scan(&txnID)
	if err != nil {
		if isUniqueViolation(err) {
			return nil, ErrDuplicateIdempotency
		}
		return nil, err
	}

	var holdID uuid.UUID
	err = tx.QueryRow(ctx, `
		INSERT INTO holds (tenant_id, account_id, amount_minor, currency, reason, linked_transaction_id, expires_at)
		VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id
	`, req.TenantID, req.AccountID, req.AmountMinor, req.Currency, req.Reason, txnID, req.ExpiresAt).Scan(&holdID)
	if err != nil {
		return nil, err
	}

	_, err = tx.Exec(ctx, `
		UPDATE balance_snapshots
		SET available_balance_minor = available_balance_minor - $2,
		    held_balance_minor = held_balance_minor + $2,
		    version = version + 1,
		    updated_at = now()
		WHERE account_id = $1
	`, req.AccountID, req.AmountMinor)
	if err != nil {
		return nil, err
	}

	result := &models.HoldResult{HoldID: holdID, TransactionID: txnID}
	if err := e.saveIdempotencyRecord(ctx, tx, req.TenantID, req.IdempotencyKey, req, result, 201); err != nil {
		return nil, fmt.Errorf("save idempotency record: %w", err)
	}

	if err := tx.Commit(ctx); err != nil {
		return nil, err
	}

	e.cacheIdempotencyHold(ctx, req.TenantID, req.IdempotencyKey, result)
	e.publishEvent(ctx, events.LedgerEvent{
		EventType: "hold.placed",
		TenantID:  req.TenantID,
		AccountID: req.AccountID,
		Payload:   map[string]any{"hold_id": holdID, "amount_minor": req.AmountMinor},
	})

	return result, nil
}

func (e *Engine) ReleaseHold(ctx context.Context, tenantID uuid.UUID, holdID uuid.UUID, idempotencyKey, actor string) (*models.HoldResult, error) {
	if cached, err := e.checkIdempotencyHold(ctx, tenantID, idempotencyKey); err != nil {
		return nil, err
	} else if cached != nil {
		return cached, nil
	}

	tx, err := e.db.Pool.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)

	var hold models.Hold
	err = tx.QueryRow(ctx, `
		SELECT id, tenant_id, account_id, amount_minor, currency, status
		FROM holds WHERE id = $1 AND tenant_id = $2 FOR UPDATE
	`, holdID, tenantID).Scan(&hold.ID, &hold.TenantID, &hold.AccountID, &hold.AmountMinor, &hold.Currency, &hold.Status)
	if err != nil {
		return nil, ErrHoldNotFound
	}
	if hold.Status != "active" {
		return nil, ErrHoldNotActive
	}

	var txnID uuid.UUID
	err = tx.QueryRow(ctx, `
		INSERT INTO transactions (tenant_id, type, status, idempotency_key, actor)
		VALUES ($1, 'hold_release', 'posted', $2, $3) RETURNING id
	`, tenantID, idempotencyKey, actor).Scan(&txnID)
	if err != nil {
		if isUniqueViolation(err) {
			return nil, ErrDuplicateIdempotency
		}
		return nil, err
	}

	_, err = tx.Exec(ctx, `UPDATE holds SET status = 'released', updated_at = now() WHERE id = $1`, holdID)
	if err != nil {
		return nil, err
	}

	_, err = tx.Exec(ctx, `
		UPDATE balance_snapshots
		SET available_balance_minor = available_balance_minor + $2,
		    held_balance_minor = held_balance_minor - $2,
		    version = version + 1,
		    updated_at = now()
		WHERE account_id = $1
	`, hold.AccountID, hold.AmountMinor)
	if err != nil {
		return nil, err
	}

	result := &models.HoldResult{HoldID: holdID, TransactionID: txnID}
	if err := e.saveIdempotencyRecord(ctx, tx, tenantID, idempotencyKey, map[string]any{"hold_id": holdID, "action": "release"}, result, 200); err != nil {
		return nil, fmt.Errorf("save idempotency record: %w", err)
	}

	if err := tx.Commit(ctx); err != nil {
		return nil, err
	}

	e.cacheIdempotencyHold(ctx, tenantID, idempotencyKey, result)
	e.publishEvent(ctx, events.LedgerEvent{
		EventType:     "hold.released",
		TenantID:      tenantID,
		TransactionID: txnID,
		AccountID:     hold.AccountID,
		Payload:       map[string]any{"hold_id": holdID, "amount_minor": hold.AmountMinor},
	})

	return result, nil
}

func (e *Engine) CaptureHold(ctx context.Context, tenantID uuid.UUID, holdID uuid.UUID, toAccountID uuid.UUID, idempotencyKey, actor string) (*models.PostResult, error) {
	if cached, err := e.checkIdempotency(ctx, tenantID, idempotencyKey); err != nil {
		return nil, err
	} else if cached != nil {
		return cached, nil
	}

	tx, err := e.db.Pool.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)

	if err := e.checkClosedPeriod(ctx, tx, tenantID, time.Now().UTC()); err != nil {
		return nil, err
	}

	var hold models.Hold
	err = tx.QueryRow(ctx, `
		SELECT id, tenant_id, account_id, amount_minor, currency, status
		FROM holds WHERE id = $1 AND tenant_id = $2 FOR UPDATE
	`, holdID, tenantID).Scan(&hold.ID, &hold.TenantID, &hold.AccountID, &hold.AmountMinor, &hold.Currency, &hold.Status)
	if err != nil {
		return nil, ErrHoldNotFound
	}
	if hold.Status != "active" {
		return nil, ErrHoldNotActive
	}

	accountIDs := []uuid.UUID{hold.AccountID, toAccountID}
	sort.Slice(accountIDs, func(i, j int) bool {
		return accountIDs[i].String() < accountIDs[j].String()
	})
	if _, err := e.lockAccounts(ctx, tx, accountIDs); err != nil {
		return nil, err
	}
	for _, aid := range accountIDs {
		if err := e.checkAccountStatus(ctx, tx, aid); err != nil {
			return nil, err
		}
	}

	var txnID uuid.UUID
	err = tx.QueryRow(ctx, `
		INSERT INTO transactions (tenant_id, type, status, idempotency_key, actor)
		VALUES ($1, 'hold_capture', 'posted', $2, $3) RETURNING id
	`, tenantID, idempotencyKey, actor).Scan(&txnID)
	if err != nil {
		if isUniqueViolation(err) {
			return nil, ErrDuplicateIdempotency
		}
		return nil, err
	}

	entries := []struct {
		accountID uuid.UUID
		direction models.Direction
	}{
		{hold.AccountID, models.Debit},
		{toAccountID, models.Credit},
	}
	for i, entry := range entries {
		_, err = tx.Exec(ctx, `
			INSERT INTO entries (transaction_id, account_id, direction, amount_minor, currency, sequence_no)
			VALUES ($1, $2, $3, $4, $5, $6)
		`, txnID, entry.accountID, entry.direction, hold.AmountMinor, hold.Currency, i+1)
		if err != nil {
			return nil, err
		}

		delta := hold.AmountMinor
		if entry.direction == models.Debit {
			delta = -delta
		}
		if entry.accountID == toAccountID {
			_, err = tx.Exec(ctx, `
				UPDATE balance_snapshots
				SET posted_balance_minor = posted_balance_minor + $2,
				    available_balance_minor = available_balance_minor + $2,
				    version = version + 1,
				    updated_at = now()
				WHERE account_id = $1
			`, entry.accountID, delta)
		} else {
			_, err = tx.Exec(ctx, `
				UPDATE balance_snapshots
				SET posted_balance_minor = posted_balance_minor + $2,
				    version = version + 1,
				    updated_at = now()
				WHERE account_id = $1
			`, entry.accountID, delta)
		}
		if err != nil {
			return nil, err
		}
	}

	_, err = tx.Exec(ctx, `
		UPDATE balance_snapshots
		SET held_balance_minor = held_balance_minor - $2,
		    version = version + 1,
		    updated_at = now()
		WHERE account_id = $1
	`, hold.AccountID, hold.AmountMinor)
	if err != nil {
		return nil, err
	}

	_, err = tx.Exec(ctx, `UPDATE holds SET status = 'captured', updated_at = now() WHERE id = $1`, holdID)
	if err != nil {
		return nil, err
	}

	result := &models.PostResult{TransactionID: txnID, Status: "posted", Entries: 2}
	if err := e.saveIdempotencyRecord(ctx, tx, tenantID, idempotencyKey, map[string]any{"hold_id": holdID, "to_account_id": toAccountID, "action": "capture"}, result, 201); err != nil {
		return nil, fmt.Errorf("save idempotency record: %w", err)
	}

	if err := tx.Commit(ctx); err != nil {
		return nil, err
	}

	e.cacheIdempotency(ctx, tenantID, idempotencyKey, result)
	e.publishEvent(ctx, events.LedgerEvent{
		EventType:     "hold.captured",
		TenantID:      tenantID,
		TransactionID: txnID,
		AccountID:     hold.AccountID,
		Payload:       map[string]any{"hold_id": holdID, "to_account_id": toAccountID, "amount_minor": hold.AmountMinor},
	})

	return result, nil
}

func (e *Engine) Reverse(ctx context.Context, req models.ReversalRequest) (*models.PostResult, error) {
	if cached, err := e.checkIdempotency(ctx, req.TenantID, req.IdempotencyKey); err != nil {
		return nil, err
	} else if cached != nil {
		return cached, nil
	}

	tx, err := e.db.Pool.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)

	var origTxn models.Transaction
	err = tx.QueryRow(ctx, `
		SELECT id, tenant_id, type, status, reverses_id FROM transactions
		WHERE id = $1 AND tenant_id = $2 FOR UPDATE
	`, req.OriginalTransactionID, req.TenantID).Scan(
		&origTxn.ID, &origTxn.TenantID, &origTxn.Type, &origTxn.Status, &origTxn.ReversesID,
	)
	if err != nil {
		return nil, ErrTransactionNotFound
	}
	if origTxn.Status == "reversed" {
		return nil, ErrAlreadyReversed
	}

	rows, err := tx.Query(ctx, `
		SELECT account_id, direction, amount_minor, currency
		FROM entries WHERE transaction_id = $1 ORDER BY sequence_no
	`, req.OriginalTransactionID)
	if err != nil {
		return nil, err
	}

	var entries []models.EntryLine
	for rows.Next() {
		var entry models.EntryLine
		var dir string
		if err := rows.Scan(&entry.AccountID, &dir, &entry.AmountMinor, &entry.Currency); err != nil {
			rows.Close()
			return nil, err
		}
		if dir == "debit" {
			entry.Direction = models.Credit
		} else {
			entry.Direction = models.Debit
		}
		entries = append(entries, entry)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return nil, err
	}
	rows.Close()

	accountIDs := uniqueAccountIDs(entries)

	if err := e.checkClosedPeriod(ctx, tx, req.TenantID, time.Now().UTC()); err != nil {
		return nil, err
	}

	accountTypes, err := e.lockAccounts(ctx, tx, accountIDs)
	if err != nil {
		return nil, err
	}
	for _, aid := range accountIDs {
		if err := e.checkAccountStatus(ctx, tx, aid); err != nil {
			return nil, err
		}
	}

	var revTxnID uuid.UUID
	err = tx.QueryRow(ctx, `
		INSERT INTO transactions (tenant_id, type, status, idempotency_key, description, actor, reverses_id)
		VALUES ($1, 'reversal', 'posted', $2, $3, $4, $5) RETURNING id
	`, req.TenantID, req.IdempotencyKey, req.Reason, req.Actor, req.OriginalTransactionID).Scan(&revTxnID)
	if err != nil {
		if isUniqueViolation(err) {
			return nil, ErrDuplicateIdempotency
		}
		return nil, err
	}

	_, err = tx.Exec(ctx, `
		UPDATE transactions SET status = 'reversed', reversed_by_id = $2 WHERE id = $1
	`, req.OriginalTransactionID, revTxnID)
	if err != nil {
		return nil, err
	}

	for i, entry := range entries {
		_, err = tx.Exec(ctx, `
			INSERT INTO entries (transaction_id, account_id, direction, amount_minor, currency, sequence_no)
			VALUES ($1, $2, $3, $4, $5, $6)
		`, revTxnID, entry.AccountID, entry.Direction, entry.AmountMinor, entry.Currency, i+1)
		if err != nil {
			return nil, err
		}

		delta := entry.AmountMinor
		if entry.Direction == models.Debit {
			delta = -delta
		}
		_, err = tx.Exec(ctx, `
			UPDATE balance_snapshots
			SET posted_balance_minor = posted_balance_minor + $2,
			    available_balance_minor = available_balance_minor + $2,
			    version = version + 1,
			    updated_at = now()
			WHERE account_id = $1
		`, entry.AccountID, delta)
		if err != nil {
			return nil, err
		}

		if accType, ok := accountTypes[entry.AccountID]; ok && isCustomerAccount(accType) {
			var available int64
			err = tx.QueryRow(ctx, `
				SELECT available_balance_minor FROM balance_snapshots WHERE account_id = $1
			`, entry.AccountID).Scan(&available)
			if err != nil {
				return nil, fmt.Errorf("check available balance: %w", err)
			}
			if available < 0 {
				return nil, ErrInsufficientFunds
			}
		}
	}

	result := &models.PostResult{TransactionID: revTxnID, Status: "posted", Entries: len(entries)}
	if err := e.saveIdempotencyRecord(ctx, tx, req.TenantID, req.IdempotencyKey, req, result, 201); err != nil {
		return nil, fmt.Errorf("save idempotency record: %w", err)
	}

	if err := tx.Commit(ctx); err != nil {
		return nil, err
	}

	e.cacheIdempotency(ctx, req.TenantID, req.IdempotencyKey, result)
	e.publishEvent(ctx, events.LedgerEvent{
		EventType:     "transaction.reversed",
		TenantID:      req.TenantID,
		TransactionID: revTxnID,
		Payload:       map[string]any{"reverses_id": req.OriginalTransactionID},
	})

	return result, nil
}

func (e *Engine) GetIntegrityReport(ctx context.Context, tenantID uuid.UUID) (*models.IntegrityReport, error) {
	var report models.IntegrityReport

	_ = e.db.Pool.QueryRow(ctx, `
		SELECT COUNT(*) FROM v_unbalanced_transactions WHERE tenant_id = $1
	`, tenantID).Scan(&report.UnbalancedTransactions)

	_ = e.db.Pool.QueryRow(ctx, `
		SELECT COUNT(*) FROM v_balance_drift WHERE tenant_id = $1
	`, tenantID).Scan(&report.BalanceDriftAccounts)

	_ = e.db.Pool.QueryRow(ctx, `
		SELECT COUNT(*) FROM external_statement_lines
		WHERE tenant_id = $1 AND match_status = 'unmatched'
	`, tenantID).Scan(&report.UnreconciledItems)

	_ = e.db.Pool.QueryRow(ctx, `
		SELECT COUNT(*) FROM reconciliation_cases
		WHERE tenant_id = $1 AND status IN ('open', 'investigating')
	`, tenantID).Scan(&report.OpenReconCases)

	_ = e.db.Pool.QueryRow(ctx, `
		SELECT COUNT(*) FROM holds WHERE tenant_id = $1 AND status = 'active'
	`, tenantID).Scan(&report.ActiveHolds)

	_ = e.db.Pool.QueryRow(ctx, `
		SELECT COUNT(*) FROM holds
		WHERE tenant_id = $1 AND status = 'active' AND expires_at < now()
	`, tenantID).Scan(&report.ExpiredHolds)

	_ = e.db.Pool.QueryRow(ctx, `
		SELECT COALESCE(SUM(bs.posted_balance_minor), 0)
		FROM accounts a
		JOIN balance_snapshots bs ON bs.account_id = a.id
		WHERE a.tenant_id = $1 AND a.account_type = 'suspense'
	`, tenantID).Scan(&report.SuspenseTotalMinor)

	return &report, nil
}

func (e *Engine) ListAccounts(ctx context.Context, tenantID uuid.UUID, ownerID string) ([]models.Account, error) {
	query := `SELECT id, tenant_id, owner_type, owner_id, account_type, currency, status
		FROM accounts WHERE tenant_id = $1`
	args := []any{tenantID}
	if ownerID != "" {
		query += ` AND owner_id = $2`
		args = append(args, ownerID)
	}
	query += ` ORDER BY created_at`

	rows, err := e.db.Pool.Query(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var accounts []models.Account
	for rows.Next() {
		var a models.Account
		if err := rows.Scan(&a.ID, &a.TenantID, &a.OwnerType, &a.OwnerID, &a.AccountType, &a.Currency, &a.Status); err != nil {
			return nil, err
		}
		accounts = append(accounts, a)
	}
	return accounts, nil
}

func (e *Engine) GetStatement(ctx context.Context, accountID uuid.UUID, limit int) ([]models.LedgerEntry, error) {
	if limit <= 0 || limit > 500 {
		limit = 100
	}
	rows, err := e.db.Pool.Query(ctx, `
		SELECT e.id, e.transaction_id, e.account_id, e.direction, e.amount_minor, e.currency, e.sequence_no, e.created_at
		FROM entries e
		JOIN transactions t ON t.id = e.transaction_id
		WHERE e.account_id = $1 AND t.status IN ('posted', 'reversed')
		ORDER BY e.created_at DESC
		LIMIT $2
	`, accountID, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var entries []models.LedgerEntry
	for rows.Next() {
		var entry models.LedgerEntry
		var dir string
		if err := rows.Scan(&entry.ID, &entry.TransactionID, &entry.AccountID, &dir,
			&entry.AmountMinor, &entry.Currency, &entry.SequenceNo, &entry.CreatedAt); err != nil {
			return nil, err
		}
		entry.Direction = models.Direction(dir)
		entries = append(entries, entry)
	}
	return entries, nil
}

// --- helpers ---

func validateEntries(entries []models.EntryLine) error {
	if len(entries) < 2 {
		return ErrUnbalanced
	}
	balances := make(map[string]int64)
	for _, e := range entries {
		if e.AmountMinor <= 0 {
			return ErrInvalidAmount
		}
		if e.Direction == models.Debit {
			balances[e.Currency] -= e.AmountMinor
		} else {
			balances[e.Currency] += e.AmountMinor
		}
	}
	for _, bal := range balances {
		if bal != 0 {
			return ErrUnbalanced
		}
	}
	return nil
}

func uniqueAccountIDs(entries []models.EntryLine) []uuid.UUID {
	seen := make(map[uuid.UUID]bool)
	var ids []uuid.UUID
	for _, e := range entries {
		if !seen[e.AccountID] {
			seen[e.AccountID] = true
			ids = append(ids, e.AccountID)
		}
	}
	sort.Slice(ids, func(i, j int) bool {
		return ids[i].String() < ids[j].String()
	})
	return ids
}

func (e *Engine) lockAccounts(ctx context.Context, tx pgx.Tx, accountIDs []uuid.UUID) (map[uuid.UUID]models.AccountType, error) {
	types := make(map[uuid.UUID]models.AccountType)
	for _, id := range accountIDs {
		var status string
		var accType string
		err := tx.QueryRow(ctx, `
			SELECT a.status, a.account_type FROM accounts a
			JOIN balance_snapshots bs ON bs.account_id = a.id
			WHERE a.id = $1
			FOR UPDATE OF bs
		`, id).Scan(&status, &accType)
		if err != nil {
			return nil, ErrAccountNotFound
		}
		types[id] = models.AccountType(accType)
	}
	return types, nil
}

func (e *Engine) checkClosedPeriod(ctx context.Context, tx pgx.Tx, tenantID uuid.UUID, effectiveAt time.Time) error {
	var closed bool
	err := tx.QueryRow(ctx, `
		SELECT EXISTS (
			SELECT 1 FROM accounting_periods
			WHERE tenant_id = $1 AND status = 'closed' AND $2::date BETWEEN period_start AND period_end
		)
	`, tenantID, effectiveAt).Scan(&closed)
	if err != nil {
		return err
	}
	if closed {
		return ErrClosedPeriod
	}
	return nil
}

func (e *Engine) checkSpendControls(
	ctx context.Context,
	tx pgx.Tx,
	tenantID uuid.UUID,
	entries []models.EntryLine,
	accountTypes map[uuid.UUID]models.AccountType,
) error {
	// Aggregate total debits per (accountID, currency) for customer accounts in this transaction.
	type acctCcy struct {
		accountID uuid.UUID
		currency  string
	}
	debitTotals := make(map[acctCcy]int64)
	for _, entry := range entries {
		if entry.Direction != models.Debit {
			continue
		}
		if accType, ok := accountTypes[entry.AccountID]; !ok || !isCustomerAccount(accType) {
			continue
		}
		debitTotals[acctCcy{accountID: entry.AccountID, currency: entry.Currency}] += entry.AmountMinor
	}

	for key, txnDebit := range debitTotals {
		type controlRule struct {
			controlType string
			limitMinor  *int64
		}
		rows, err := tx.Query(ctx, `
			SELECT control_type, limit_minor
			FROM spend_controls
			WHERE tenant_id = $1
			  AND account_id = $2
			  AND is_active = true
			  AND (currency IS NULL OR currency = $3)
		`, tenantID, key.accountID, key.currency)
		if err != nil {
			return fmt.Errorf("query spend controls: %w", err)
		}

		var rules []controlRule
		for rows.Next() {
			var r controlRule
			if err := rows.Scan(&r.controlType, &r.limitMinor); err != nil {
				rows.Close()
				return fmt.Errorf("scan spend control: %w", err)
			}
			rules = append(rules, r)
		}
		if err := rows.Err(); err != nil {
			rows.Close()
			return err
		}
		rows.Close()

		for _, r := range rules {
			switch r.controlType {
			case "risk_flag":
				return ErrRiskBlocked
			case "per_txn_max":
				if r.limitMinor != nil && txnDebit > *r.limitMinor {
					return ErrSpendControlExceeded
				}
			case "velocity_daily", "velocity_monthly":
				if r.limitMinor == nil {
					continue
				}
				window := "24 hours"
				if r.controlType == "velocity_monthly" {
					window = "30 days"
				}
				var recentDebits int64
				err := tx.QueryRow(ctx, `
					SELECT COALESCE(SUM(e.amount_minor), 0)
					FROM entries e
					JOIN transactions t ON t.id = e.transaction_id
					WHERE e.account_id = $1
					  AND e.direction = 'debit'
					  AND e.currency = $2
					  AND t.status = 'posted'
					  AND t.created_at >= now() - $3::interval
				`, key.accountID, key.currency, window).Scan(&recentDebits)
				if err != nil {
					return fmt.Errorf("check velocity limit: %w", err)
				}
				if recentDebits+txnDebit > *r.limitMinor {
					return ErrSpendControlExceeded
				}
			}
		}
	}
	return nil
}

func isCustomerAccount(t models.AccountType) bool {
	return t == models.UserWallet || t == models.MerchantWallet || t == models.Rewards || t == models.Escrow
}

func (e *Engine) checkAccountStatus(ctx context.Context, tx pgx.Tx, accountID uuid.UUID) error {
	var status string
	err := tx.QueryRow(ctx, `SELECT status FROM accounts WHERE id = $1`, accountID).Scan(&status)
	if err != nil {
		return ErrAccountNotFound
	}
	if status != "active" {
		return ErrAccountFrozen
	}
	return nil
}

func isUniqueViolation(err error) bool {
	var pgErr *pgconn.PgError
	return errors.As(err, &pgErr) && pgErr.Code == "23505"
}

func (e *Engine) publishEvent(ctx context.Context, event events.LedgerEvent) {
	if e.publisher != nil {
		e.publisher.Publish(ctx, event)
	}
}

func (e *Engine) saveIdempotencyRecord(
	ctx context.Context,
	tx pgx.Tx,
	tenantID uuid.UUID,
	key string,
	reqPayload any,
	respPayload any,
	statusCode int,
) error {
	if key == "" {
		return nil
	}
	reqBytes, _ := json.Marshal(reqPayload)
	sum := sha256.Sum256(reqBytes)
	reqHash := hex.EncodeToString(sum[:])

	respBytes, err := json.Marshal(respPayload)
	if err != nil {
		return err
	}

	_, err = tx.Exec(ctx, `
		INSERT INTO idempotency_records (tenant_id, idempotency_key, request_hash, response_body, status_code)
		VALUES ($1, $2, $3, $4, $5)
		ON CONFLICT (tenant_id, idempotency_key) DO NOTHING
	`, tenantID, key, reqHash, respBytes, statusCode)
	return err
}

func (e *Engine) lookupIdempotencyDB(ctx context.Context, tenantID uuid.UUID, key string, out any) (bool, error) {
	if key == "" {
		return false, nil
	}
	var raw []byte
	err := e.db.Pool.QueryRow(ctx, `
		SELECT response_body
		FROM idempotency_records
		WHERE tenant_id = $1 AND idempotency_key = $2 AND expires_at > now()
	`, tenantID, key).Scan(&raw)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if err := json.Unmarshal(raw, out); err != nil {
		return false, nil
	}
	return true, nil
}

func (e *Engine) checkIdempotency(ctx context.Context, tenantID uuid.UUID, key string) (*models.PostResult, error) {
	if key == "" {
		return nil, nil
	}
	if e.redis != nil {
		rkey := fmt.Sprintf("idem:%s:%s", tenantID, key)
		if val, err := e.redis.Get(ctx, rkey).Result(); err == nil {
			var result models.PostResult
			if json.Unmarshal([]byte(val), &result) == nil {
				return &result, nil
			}
		}
	}
	var result models.PostResult
	if ok, err := e.lookupIdempotencyDB(ctx, tenantID, key, &result); err == nil && ok {
		return &result, nil
	}
	return nil, nil
}

func (e *Engine) cacheIdempotency(ctx context.Context, tenantID uuid.UUID, key string, result *models.PostResult) {
	if e.redis == nil || key == "" {
		return
	}
	data, _ := json.Marshal(result)
	rkey := fmt.Sprintf("idem:%s:%s", tenantID, key)
	e.redis.Set(ctx, rkey, data, 24*time.Hour)
}

func (e *Engine) checkIdempotencyHold(ctx context.Context, tenantID uuid.UUID, key string) (*models.HoldResult, error) {
	if key == "" {
		return nil, nil
	}
	if e.redis != nil {
		rkey := fmt.Sprintf("idem-hold:%s:%s", tenantID, key)
		if val, err := e.redis.Get(ctx, rkey).Result(); err == nil {
			var result models.HoldResult
			if json.Unmarshal([]byte(val), &result) == nil {
				return &result, nil
			}
		}
	}
	var result models.HoldResult
	if ok, err := e.lookupIdempotencyDB(ctx, tenantID, key, &result); err == nil && ok {
		return &result, nil
	}
	return nil, nil
}

func (e *Engine) cacheIdempotencyHold(ctx context.Context, tenantID uuid.UUID, key string, result *models.HoldResult) {
	if e.redis == nil || key == "" {
		return
	}
	data, _ := json.Marshal(result)
	rkey := fmt.Sprintf("idem-hold:%s:%s", tenantID, key)
	e.redis.Set(ctx, rkey, data, 24*time.Hour)
}
