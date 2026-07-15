package ledger

import (
    "testing"

    "github.com/google/uuid"
    "github.com/finlego/posting-engine/internal/models"
)

func TestValidateEntries_Balanced(t *testing.T) {
    e1 := models.EntryLine{AccountID: uuid.New(), Direction: models.Debit, AmountMinor: 100, Currency: "USD"}
    e2 := models.EntryLine{AccountID: uuid.New(), Direction: models.Credit, AmountMinor: 100, Currency: "USD"}
    if err := validateEntries([]models.EntryLine{e1, e2}); err != nil {
        t.Fatalf("expected balanced entries to validate, got error: %v", err)
    }
}

func TestValidateEntries_Unbalanced(t *testing.T) {
    e1 := models.EntryLine{AccountID: uuid.New(), Direction: models.Debit, AmountMinor: 100, Currency: "USD"}
    e2 := models.EntryLine{AccountID: uuid.New(), Direction: models.Credit, AmountMinor: 90, Currency: "USD"}
    if err := validateEntries([]models.EntryLine{e1, e2}); err == nil {
        t.Fatalf("expected unbalanced entries to return error")
    }
}

func TestValidateEntries_InvalidAmount(t *testing.T) {
    e1 := models.EntryLine{AccountID: uuid.New(), Direction: models.Debit, AmountMinor: 0, Currency: "USD"}
    e2 := models.EntryLine{AccountID: uuid.New(), Direction: models.Credit, AmountMinor: 0, Currency: "USD"}
    if err := validateEntries([]models.EntryLine{e1, e2}); err == nil {
        t.Fatalf("expected invalid amount to return error")
    }
}

func TestValidateEntries_TooFewEntries(t *testing.T) {
    e1 := models.EntryLine{AccountID: uuid.New(), Direction: models.Debit, AmountMinor: 100, Currency: "USD"}
    if err := validateEntries([]models.EntryLine{e1}); err == nil {
        t.Fatalf("expected single-entry post to be invalid")
    }
}

func TestUniqueAccountIDs_RemovesDuplicates(t *testing.T) {
    id := uuid.New()
    entries := []models.EntryLine{
        {AccountID: id, Direction: models.Debit, AmountMinor: 50, Currency: "USD"},
        {AccountID: id, Direction: models.Credit, AmountMinor: 50, Currency: "USD"},
    }
    ids := uniqueAccountIDs(entries)
    if len(ids) != 1 {
        t.Fatalf("expected uniqueAccountIDs to remove duplicates, got %d ids", len(ids))
    }
    if ids[0] != id {
        t.Fatalf("unexpected id returned")
    }
}
