package ledger

import (
	"context"
	"os"
	"sync"
	"testing"
	"time"

	"github.com/finlego/posting-engine/internal/models"
	"github.com/finlego/posting-engine/internal/store"
	"github.com/google/uuid"
	"github.com/redis/go-redis/v9"
)

func envOr(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}

func setupTestEngine(t *testing.T) (*Engine, uuid.UUID, func()) {
	t.Helper()
	ctx := context.Background()

	dbURL := envOr("TEST_DATABASE_URL", "postgres://finlego:finlego_dev@localhost:15432/ledger?sslmode=disable")
	db, err := store.NewPostgres(ctx, dbURL)
	if err != nil {
		t.Fatalf("failed to connect to test db: %v", err)
	}

	redisAddr := envOr("TEST_REDIS_URL", "localhost:16379")
	rClient := redis.NewClient(&redis.Options{
		Addr: redisAddr,
	})
	if err := rClient.Ping(ctx).Err(); err != nil {
		t.Fatalf("failed to connect to test redis: %v", err)
	}

	tenantID := uuid.New()
	_, err = db.Pool.Exec(ctx,
		`INSERT INTO tenants (id, name, slug) VALUES ($1, $2, $3)`,
		tenantID, "Test Tenant", "test-"+tenantID.String()[:8],
	)
	if err != nil {
		t.Fatalf("failed to create test tenant: %v", err)
	}

	eng := NewEngine(db, rClient, nil)

	cleanup := func() {
		cleanupCtx := context.Background()
		_, _ = db.Pool.Exec(cleanupCtx, `DELETE FROM entries WHERE transaction_id IN (SELECT id FROM transactions WHERE tenant_id = $1)`, tenantID)
		_, _ = db.Pool.Exec(cleanupCtx, `DELETE FROM holds WHERE tenant_id = $1`, tenantID)
		_, _ = db.Pool.Exec(cleanupCtx, `DELETE FROM idempotency_records WHERE tenant_id = $1`, tenantID)
		_, _ = db.Pool.Exec(cleanupCtx, `DELETE FROM spend_controls WHERE tenant_id = $1`, tenantID)
		_, _ = db.Pool.Exec(cleanupCtx, `DELETE FROM accounting_periods WHERE tenant_id = $1`, tenantID)
		_, _ = db.Pool.Exec(cleanupCtx, `DELETE FROM transactions WHERE tenant_id = $1`, tenantID)
		_, _ = db.Pool.Exec(cleanupCtx, `DELETE FROM balance_snapshots WHERE account_id IN (SELECT id FROM accounts WHERE tenant_id = $1)`, tenantID)
		_, _ = db.Pool.Exec(cleanupCtx, `DELETE FROM accounts WHERE tenant_id = $1`, tenantID)
		_, _ = db.Pool.Exec(cleanupCtx, `DELETE FROM tenants WHERE id = $1`, tenantID)
		rClient.Close()
		db.Close()
	}

	return eng, tenantID, cleanup
}

func TestCoreLedger_CreateAccount(t *testing.T) {
	eng, tenantID, cleanup := setupTestEngine(t)
	defer cleanup()

	ctx := context.Background()

	acct, err := eng.CreateAccount(ctx, models.CreateAccountRequest{
		TenantID:    tenantID,
		OwnerType:   "user",
		OwnerID:     "user-1",
		AccountType: models.UserWallet,
		Currency:    "USD",
	})
	if err != nil {
		t.Fatalf("create account failed: %v", err)
	}

	if acct.OwnerID != "user-1" {
		t.Errorf("expected owner_id user-1, got %s", acct.OwnerID)
	}

	snap, err := eng.GetBalance(ctx, acct.ID)
	if err != nil {
		t.Fatalf("get balance failed: %v", err)
	}
	if snap.PostedBalanceMinor != 0 {
		t.Errorf("expected initial balance 0, got %d", snap.PostedBalanceMinor)
	}
}

func TestCoreLedger_Post_BalancedAndUnbalanced(t *testing.T) {
	eng, tenantID, cleanup := setupTestEngine(t)
	defer cleanup()

	ctx := context.Background()

	// Create settlement and user accounts
	settlement, _ := eng.CreateAccount(ctx, models.CreateAccountRequest{
		TenantID:    tenantID,
		OwnerType:   "system",
		OwnerID:     "platform",
		AccountType: models.Settlement,
		Currency:    "USD",
	})

	user, _ := eng.CreateAccount(ctx, models.CreateAccountRequest{
		TenantID:    tenantID,
		OwnerType:   "user",
		OwnerID:     "user-1",
		AccountType: models.UserWallet,
		Currency:    "USD",
	})

	// 1. Unbalanced transaction should fail
	_, err := eng.Post(ctx, models.PostRequest{
		TenantID:       tenantID,
		Type:           models.Deposit,
		IdempotencyKey: "idem-unbalanced",
		Entries: []models.EntryLine{
			{AccountID: settlement.ID, Direction: models.Debit, AmountMinor: 1000, Currency: "USD"},
			{AccountID: user.ID, Direction: models.Credit, AmountMinor: 900, Currency: "USD"}, // 1000 != 900
		},
	})
	if err != ErrUnbalanced {
		t.Errorf("expected ErrUnbalanced, got %v", err)
	}

	// 2. Balanced transaction should succeed
	res, err := eng.Post(ctx, models.PostRequest{
		TenantID:       tenantID,
		Type:           models.Deposit,
		IdempotencyKey: "idem-balanced",
		Entries: []models.EntryLine{
			{AccountID: settlement.ID, Direction: models.Debit, AmountMinor: 1000, Currency: "USD"},
			{AccountID: user.ID, Direction: models.Credit, AmountMinor: 1000, Currency: "USD"},
		},
	})
	if err != nil {
		t.Fatalf("balanced post failed: %v", err)
	}
	if res.Status != "posted" {
		t.Errorf("expected posted status, got %s", res.Status)
	}

	// Check balances
	userBal, err := eng.GetBalance(ctx, user.ID)
	if err != nil {
		t.Fatalf("GetBalance failed: %v", err)
	}
	if userBal.AvailableBalanceMinor != 1000 {
		t.Errorf("expected user available balance 1000, got %d", userBal.AvailableBalanceMinor)
	}
}

func TestCoreLedger_NegativeBalanceProtection(t *testing.T) {
	eng, tenantID, cleanup := setupTestEngine(t)
	defer cleanup()

	ctx := context.Background()

	// Create user wallets
	u1, _ := eng.CreateAccount(ctx, models.CreateAccountRequest{TenantID: tenantID, OwnerType: "user", OwnerID: "user-1", AccountType: models.UserWallet, Currency: "USD"})
	u2, _ := eng.CreateAccount(ctx, models.CreateAccountRequest{TenantID: tenantID, OwnerType: "user", OwnerID: "user-2", AccountType: models.UserWallet, Currency: "USD"})

	// Give user-1 $5.00 (500 minor units) from Treasury
	treasury, _ := eng.CreateAccount(ctx, models.CreateAccountRequest{TenantID: tenantID, OwnerType: "system", OwnerID: "platform", AccountType: models.Treasury, Currency: "USD"})
	_, _ = eng.Post(ctx, models.PostRequest{
		TenantID:       tenantID,
		Type:           models.Deposit,
		IdempotencyKey: "fund-u1",
		Entries: []models.EntryLine{
			{AccountID: treasury.ID, Direction: models.Debit, AmountMinor: 500, Currency: "USD"},
			{AccountID: u1.ID, Direction: models.Credit, AmountMinor: 500, Currency: "USD"},
		},
	})

	// Try to transfer $6.00 (600 minor units) from user-1 to user-2. Should fail with insufficient funds.
	_, err := eng.Transfer(ctx, models.TransferRequest{
		TenantID:       tenantID,
		FromAccountID:  u1.ID,
		ToAccountID:    u2.ID,
		AmountMinor:    600,
		Currency:       "USD",
		IdempotencyKey: "xfer-failed",
	})
	if err != ErrInsufficientFunds {
		t.Errorf("expected ErrInsufficientFunds, got %v", err)
	}

	// Verify user-1 balance is still 500
	bal, _ := eng.GetBalance(ctx, u1.ID)
	if bal.AvailableBalanceMinor != 500 {
		t.Errorf("expected balance to remain 500, got %d", bal.AvailableBalanceMinor)
	}
}

func TestCoreLedger_ConcurrencyLocking(t *testing.T) {
	eng, tenantID, cleanup := setupTestEngine(t)
	defer cleanup()

	ctx := context.Background()

	// Create account and fund it with $10.00
	u1, _ := eng.CreateAccount(ctx, models.CreateAccountRequest{TenantID: tenantID, OwnerType: "user", OwnerID: "user-1", AccountType: models.UserWallet, Currency: "USD"})
	u2, _ := eng.CreateAccount(ctx, models.CreateAccountRequest{TenantID: tenantID, OwnerType: "user", OwnerID: "user-2", AccountType: models.UserWallet, Currency: "USD"})
	treasury, _ := eng.CreateAccount(ctx, models.CreateAccountRequest{TenantID: tenantID, OwnerType: "system", OwnerID: "platform", AccountType: models.Treasury, Currency: "USD"})

	_, _ = eng.Post(ctx, models.PostRequest{
		TenantID:       tenantID,
		Type:           models.Deposit,
		IdempotencyKey: "fund-concurrency",
		Entries: []models.EntryLine{
			{AccountID: treasury.ID, Direction: models.Debit, AmountMinor: 1000, Currency: "USD"},
			{AccountID: u1.ID, Direction: models.Credit, AmountMinor: 1000, Currency: "USD"},
		},
	})

	// Trigger 10 concurrent transfers of $1.50 (150 minor units) each.
	// Only 6 transfers should succeed (Total $9.00). The other 4 should fail.
	var wg sync.WaitGroup
	errs := make(chan error, 10)

	for i := 0; i < 10; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			_, err := eng.Transfer(ctx, models.TransferRequest{
				TenantID:       tenantID,
				FromAccountID:  u1.ID,
				ToAccountID:    u2.ID,
				AmountMinor:    150,
				Currency:       "USD",
				IdempotencyKey: uuid.New().String(),
			})
			if err != nil {
				errs <- err
			}
		}(i)
	}

	wg.Wait()
	close(errs)

	failCount := 0
	successCount := 0
	for err := range errs {
		if err == ErrInsufficientFunds {
			failCount++
		} else {
			t.Errorf("unexpected error in concurrent transfer: %v", err)
		}
	}
	successCount = 10 - failCount

	if successCount != 6 {
		t.Errorf("expected 6 successful transfers, got %d", successCount)
	}

	u1Bal, _ := eng.GetBalance(ctx, u1.ID)
	if u1Bal.AvailableBalanceMinor != 100 { // 1000 - (6 * 150) = 100 minor units
		t.Errorf("expected user-1 remaining balance 100, got %d", u1Bal.AvailableBalanceMinor)
	}
}

func TestCoreLedger_ClosedPeriod(t *testing.T) {
	eng, tenantID, cleanup := setupTestEngine(t)
	defer cleanup()

	ctx := context.Background()

	// Close a period (Jan 1, 2026 to Jan 31, 2026)
	_, err := eng.db.Pool.Exec(ctx, `
		INSERT INTO accounting_periods (tenant_id, period_start, period_end, status, closed_at, closed_by)
		VALUES ($1, '2026-01-01', '2026-01-31', 'closed', now(), 'auditor')
	`, tenantID)
	if err != nil {
		t.Fatalf("failed to close period: %v", err)
	}

	u1, _ := eng.CreateAccount(ctx, models.CreateAccountRequest{TenantID: tenantID, OwnerType: "user", OwnerID: "user-1", AccountType: models.UserWallet, Currency: "USD"})
	u2, _ := eng.CreateAccount(ctx, models.CreateAccountRequest{TenantID: tenantID, OwnerType: "user", OwnerID: "user-2", AccountType: models.UserWallet, Currency: "USD"})

	// Try to post a backdated transfer into January 2026 (effective_at = Jan 15, 2026)
	backdated := time.Date(2026, time.January, 15, 12, 0, 0, 0, time.UTC)
	_, err = eng.Post(ctx, models.PostRequest{
		TenantID:       tenantID,
		Type:           models.Transfer,
		IdempotencyKey: "backdated-tx",
		EffectiveAt:    &backdated,
		Entries: []models.EntryLine{
			{AccountID: u1.ID, Direction: models.Debit, AmountMinor: 100, Currency: "USD"},
			{AccountID: u2.ID, Direction: models.Credit, AmountMinor: 100, Currency: "USD"},
		},
	})

	if err != ErrClosedPeriod {
		t.Errorf("expected ErrClosedPeriod, got %v", err)
	}
}

func TestCoreLedger_Holds(t *testing.T) {
	eng, tenantID, cleanup := setupTestEngine(t)
	defer cleanup()

	ctx := context.Background()

	u1, _ := eng.CreateAccount(ctx, models.CreateAccountRequest{TenantID: tenantID, OwnerType: "user", OwnerID: "user-1", AccountType: models.UserWallet, Currency: "USD"})
	u2, _ := eng.CreateAccount(ctx, models.CreateAccountRequest{TenantID: tenantID, OwnerType: "user", OwnerID: "user-2", AccountType: models.UserWallet, Currency: "USD"})
	treasury, _ := eng.CreateAccount(ctx, models.CreateAccountRequest{TenantID: tenantID, OwnerType: "system", OwnerID: "platform", AccountType: models.Treasury, Currency: "USD"})

	// Fund u1 with $10.00
	_, _ = eng.Post(ctx, models.PostRequest{
		TenantID:       tenantID,
		Type:           models.Deposit,
		IdempotencyKey: "fund-u1-holds",
		Entries: []models.EntryLine{
			{AccountID: treasury.ID, Direction: models.Debit, AmountMinor: 1000, Currency: "USD"},
			{AccountID: u1.ID, Direction: models.Credit, AmountMinor: 1000, Currency: "USD"},
		},
	})

	// 1. Place a hold of $4.00 (400 minor units)
	exp := time.Now().Add(1 * time.Hour)
	holdRes, err := eng.PlaceHold(ctx, models.HoldRequest{
		TenantID:       tenantID,
		AccountID:      u1.ID,
		AmountMinor:    400,
		Currency:       "USD",
		ExpiresAt:      &exp,
		IdempotencyKey: "hold-1",
	})
	if err != nil {
		t.Fatalf("place hold failed: %v", err)
	}

	// Verify balances: available balance drops to 600, held balance rises to 400
	bal, _ := eng.GetBalance(ctx, u1.ID)
	if bal.AvailableBalanceMinor != 600 || bal.HeldBalanceMinor != 400 || bal.PostedBalanceMinor != 1000 {
		t.Errorf("incorrect balances after hold: %+v", bal)
	}

	// 2. Capture the hold to user-2
	_, err = eng.CaptureHold(ctx, tenantID, holdRes.HoldID, u2.ID, "capture-1", "ops")
	if err != nil {
		t.Fatalf("capture hold failed: %v", err)
	}

	// Verify balances: posted balance of user-1 drops to 600, held drops to 0, available remains 600.
	bal1, _ := eng.GetBalance(ctx, u1.ID)
	if bal1.AvailableBalanceMinor != 600 || bal1.HeldBalanceMinor != 0 || bal1.PostedBalanceMinor != 600 {
		t.Errorf("incorrect user-1 balances after capture: %+v", bal1)
	}

	// user-2 balance should rise to 400 posted & available
	bal2, _ := eng.GetBalance(ctx, u2.ID)
	if bal2.AvailableBalanceMinor != 400 || bal2.PostedBalanceMinor != 400 {
		t.Errorf("incorrect user-2 balances after capture: %+v", bal2)
	}
}

func TestCoreLedger_Reversal(t *testing.T) {
	eng, tenantID, cleanup := setupTestEngine(t)
	defer cleanup()

	ctx := context.Background()
	treasury, _ := eng.CreateAccount(ctx, models.CreateAccountRequest{TenantID: tenantID, OwnerType: "system", OwnerID: "platform", AccountType: models.Treasury, Currency: "USD"})
	u1, _ := eng.CreateAccount(ctx, models.CreateAccountRequest{TenantID: tenantID, OwnerType: "user", OwnerID: "user-1", AccountType: models.UserWallet, Currency: "USD"})
	u2, _ := eng.CreateAccount(ctx, models.CreateAccountRequest{TenantID: tenantID, OwnerType: "user", OwnerID: "user-2", AccountType: models.UserWallet, Currency: "USD"})

	_, _ = eng.Post(ctx, models.PostRequest{
		TenantID:       tenantID,
		Type:           models.Deposit,
		IdempotencyKey: "rev-fund",
		Entries: []models.EntryLine{
			{AccountID: treasury.ID, Direction: models.Debit, AmountMinor: 1000, Currency: "USD"},
			{AccountID: u1.ID, Direction: models.Credit, AmountMinor: 1000, Currency: "USD"},
		},
	})

	xfer, err := eng.Transfer(ctx, models.TransferRequest{
		TenantID:       tenantID,
		FromAccountID:  u1.ID,
		ToAccountID:    u2.ID,
		AmountMinor:    350,
		Currency:       "USD",
		IdempotencyKey: "rev-xfer",
	})
	if err != nil {
		t.Fatalf("transfer failed: %v", err)
	}

	_, err = eng.Reverse(ctx, models.ReversalRequest{
		TenantID:              tenantID,
		IdempotencyKey:        "rev-1",
		OriginalTransactionID: xfer.TransactionID,
		Reason:                "customer dispute",
		Actor:                 "ops",
	})
	if err != nil {
		t.Fatalf("reverse failed: %v", err)
	}

	b1, _ := eng.GetBalance(ctx, u1.ID)
	b2, _ := eng.GetBalance(ctx, u2.ID)
	if b1.PostedBalanceMinor != 1000 || b2.PostedBalanceMinor != 0 {
		t.Errorf("expected balances restored (1000, 0), got (%d, %d)", b1.PostedBalanceMinor, b2.PostedBalanceMinor)
	}

	if _, err := eng.Reverse(ctx, models.ReversalRequest{
		TenantID:              tenantID,
		IdempotencyKey:        "rev-2",
		OriginalTransactionID: xfer.TransactionID,
	}); err != ErrAlreadyReversed {
		t.Errorf("expected ErrAlreadyReversed, got %v", err)
	}
}

func TestCoreLedger_IdempotencyDBFallback(t *testing.T) {
	eng, tenantID, cleanup := setupTestEngine(t)
	defer cleanup()

	// Disable Redis to exercise the PostgreSQL idempotency_records fallback.
	noRedisEng := NewEngine(eng.db, nil, nil)
	ctx := context.Background()

	treasury, _ := noRedisEng.CreateAccount(ctx, models.CreateAccountRequest{TenantID: tenantID, OwnerType: "system", OwnerID: "platform", AccountType: models.Treasury, Currency: "USD"})
	u1, _ := noRedisEng.CreateAccount(ctx, models.CreateAccountRequest{TenantID: tenantID, OwnerType: "user", OwnerID: "user-db-idem", AccountType: models.UserWallet, Currency: "USD"})

	req := models.PostRequest{
		TenantID:       tenantID,
		Type:           models.Deposit,
		IdempotencyKey: "db-idem-key-1",
		Entries: []models.EntryLine{
			{AccountID: treasury.ID, Direction: models.Debit, AmountMinor: 500, Currency: "USD"},
			{AccountID: u1.ID, Direction: models.Credit, AmountMinor: 500, Currency: "USD"},
		},
	}

	r1, err := noRedisEng.Post(ctx, req)
	if err != nil {
		t.Fatalf("first post failed: %v", err)
	}
	r2, err := noRedisEng.Post(ctx, req)
	if err != nil {
		t.Fatalf("idempotent replay failed: %v", err)
	}
	if r1.TransactionID != r2.TransactionID {
		t.Errorf("expected same transaction ID on replay, got %s vs %s", r1.TransactionID, r2.TransactionID)
	}

	bal, _ := noRedisEng.GetBalance(ctx, u1.ID)
	if bal.PostedBalanceMinor != 500 {
		t.Errorf("expected balance 500 after idempotent replay, got %d", bal.PostedBalanceMinor)
	}
}

func TestCoreLedger_SpendControls(t *testing.T) {
	eng, tenantID, cleanup := setupTestEngine(t)
	defer cleanup()

	ctx := context.Background()
	treasury, _ := eng.CreateAccount(ctx, models.CreateAccountRequest{TenantID: tenantID, OwnerType: "system", OwnerID: "platform", AccountType: models.Treasury, Currency: "USD"})
	u1, _ := eng.CreateAccount(ctx, models.CreateAccountRequest{TenantID: tenantID, OwnerType: "user", OwnerID: "user-sc-1", AccountType: models.UserWallet, Currency: "USD"})
	u2, _ := eng.CreateAccount(ctx, models.CreateAccountRequest{TenantID: tenantID, OwnerType: "user", OwnerID: "user-sc-2", AccountType: models.UserWallet, Currency: "USD"})

	_, _ = eng.Post(ctx, models.PostRequest{
		TenantID:       tenantID,
		Type:           models.Deposit,
		IdempotencyKey: "sc-fund",
		Entries: []models.EntryLine{
			{AccountID: treasury.ID, Direction: models.Debit, AmountMinor: 5000, Currency: "USD"},
			{AccountID: u1.ID, Direction: models.Credit, AmountMinor: 5000, Currency: "USD"},
		},
	})

	_, err := eng.db.Pool.Exec(ctx, `
		INSERT INTO spend_controls (tenant_id, account_id, control_type, limit_minor, currency)
		VALUES ($1, $2, 'per_txn_max', 500, 'USD'),
		       ($1, $2, 'velocity_daily', 800, 'USD')
	`, tenantID, u1.ID)
	if err != nil {
		t.Fatalf("insert spend controls: %v", err)
	}

	// Exceeds per_txn_max (600 > 500)
	if _, err := eng.Transfer(ctx, models.TransferRequest{
		TenantID:       tenantID,
		FromAccountID:  u1.ID,
		ToAccountID:    u2.ID,
		AmountMinor:    600,
		Currency:       "USD",
		IdempotencyKey: "sc-over-max",
	}); err != ErrSpendControlExceeded {
		t.Errorf("expected ErrSpendControlExceeded for per_txn_max, got %v", err)
	}

	// First 450 succeeds
	if _, err := eng.Transfer(ctx, models.TransferRequest{
		TenantID:       tenantID,
		FromAccountID:  u1.ID,
		ToAccountID:    u2.ID,
		AmountMinor:    450,
		Currency:       "USD",
		IdempotencyKey: "sc-ok-1",
	}); err != nil {
		t.Fatalf("expected transfer under limit to succeed, got %v", err)
	}

	// Second 450 exceeds velocity_daily (450 + 450 = 900 > 800)
	if _, err := eng.Transfer(ctx, models.TransferRequest{
		TenantID:       tenantID,
		FromAccountID:  u1.ID,
		ToAccountID:    u2.ID,
		AmountMinor:    450,
		Currency:       "USD",
		IdempotencyKey: "sc-over-daily",
	}); err != ErrSpendControlExceeded {
		t.Errorf("expected ErrSpendControlExceeded for velocity_daily, got %v", err)
	}
}

func TestCoreLedger_FrozenAccountHold(t *testing.T) {
	eng, tenantID, cleanup := setupTestEngine(t)
	defer cleanup()

	ctx := context.Background()
	treasury, _ := eng.CreateAccount(ctx, models.CreateAccountRequest{TenantID: tenantID, OwnerType: "system", OwnerID: "platform", AccountType: models.Treasury, Currency: "USD"})
	u1, _ := eng.CreateAccount(ctx, models.CreateAccountRequest{TenantID: tenantID, OwnerType: "user", OwnerID: "user-frozen", AccountType: models.UserWallet, Currency: "USD"})

	_, _ = eng.Post(ctx, models.PostRequest{
		TenantID:       tenantID,
		Type:           models.Deposit,
		IdempotencyKey: "frozen-fund",
		Entries: []models.EntryLine{
			{AccountID: treasury.ID, Direction: models.Debit, AmountMinor: 1000, Currency: "USD"},
			{AccountID: u1.ID, Direction: models.Credit, AmountMinor: 1000, Currency: "USD"},
		},
	})

	_, _ = eng.db.Pool.Exec(ctx, `UPDATE accounts SET status = 'frozen' WHERE id = $1`, u1.ID)

	if _, err := eng.PlaceHold(ctx, models.HoldRequest{
		TenantID:       tenantID,
		AccountID:      u1.ID,
		AmountMinor:    200,
		Currency:       "USD",
		IdempotencyKey: "frozen-hold",
	}); err != ErrAccountFrozen {
		t.Errorf("expected ErrAccountFrozen, got %v", err)
	}
}
