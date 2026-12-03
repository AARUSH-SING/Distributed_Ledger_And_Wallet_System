package handler

import (
	"encoding/json"
	"errors"
	"net/http"

	"github.com/finlego/posting-engine/internal/ledger"
	"github.com/finlego/posting-engine/internal/models"
	"github.com/google/uuid"
	"github.com/gorilla/mux"
)

type Handler struct {
	engine *ledger.Engine
}

func New(engine *ledger.Engine) *Handler {
	return &Handler{engine: engine}
}

func (h *Handler) Router() http.Handler {
	r := mux.NewRouter()
	r.Use(corsMiddleware)

	r.HandleFunc("/health", h.health).Methods("GET")
	r.HandleFunc("/v1/accounts", h.createAccount).Methods("POST")
	r.HandleFunc("/v1/accounts", h.listAccounts).Methods("GET")
	r.HandleFunc("/v1/accounts/{id}/balance", h.getBalance).Methods("GET")
	r.HandleFunc("/v1/accounts/{id}/statement", h.getStatement).Methods("GET")
	r.HandleFunc("/v1/post", h.post).Methods("POST")
	r.HandleFunc("/v1/transfers", h.transfer).Methods("POST")
	r.HandleFunc("/v1/holds", h.placeHold).Methods("POST")
	r.HandleFunc("/v1/holds/{id}/release", h.releaseHold).Methods("POST")
	r.HandleFunc("/v1/holds/{id}/capture", h.captureHold).Methods("POST")
	r.HandleFunc("/v1/reversals", h.reverse).Methods("POST")
	r.HandleFunc("/v1/integrity", h.integrity).Methods("GET")

	return r
}

func (h *Handler) health(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]string{"status": "healthy", "service": "posting-engine"})
}

func (h *Handler) createAccount(w http.ResponseWriter, r *http.Request) {
	var req models.CreateAccountRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	acct, err := h.engine.CreateAccount(r.Context(), req)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusCreated, acct)
}

func (h *Handler) listAccounts(w http.ResponseWriter, r *http.Request) {
	tenantID, err := uuid.Parse(r.URL.Query().Get("tenant_id"))
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid tenant_id")
		return
	}
	ownerID := r.URL.Query().Get("owner_id")
	accounts, err := h.engine.ListAccounts(r.Context(), tenantID, ownerID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, accounts)
}

func (h *Handler) getBalance(w http.ResponseWriter, r *http.Request) {
	accountID, err := uuid.Parse(mux.Vars(r)["id"])
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid account id")
		return
	}
	balance, err := h.engine.GetBalance(r.Context(), accountID)
	if err != nil {
		writeError(w, http.StatusNotFound, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, balance)
}

func (h *Handler) getStatement(w http.ResponseWriter, r *http.Request) {
	accountID, err := uuid.Parse(mux.Vars(r)["id"])
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid account id")
		return
	}
	entries, err := h.engine.GetStatement(r.Context(), accountID, 100)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, entries)
}

func (h *Handler) post(w http.ResponseWriter, r *http.Request) {
	var req models.PostRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	result, err := h.engine.Post(r.Context(), req)
	if err != nil {
		h.handleLedgerError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, result)
}

func (h *Handler) transfer(w http.ResponseWriter, r *http.Request) {
	var req models.TransferRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	result, err := h.engine.Transfer(r.Context(), req)
	if err != nil {
		h.handleLedgerError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, result)
}

func (h *Handler) placeHold(w http.ResponseWriter, r *http.Request) {
	var req models.HoldRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	result, err := h.engine.PlaceHold(r.Context(), req)
	if err != nil {
		h.handleLedgerError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, result)
}

func (h *Handler) releaseHold(w http.ResponseWriter, r *http.Request) {
	holdID, err := uuid.Parse(mux.Vars(r)["id"])
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid hold id")
		return
	}
	var body struct {
		TenantID       uuid.UUID `json:"tenant_id"`
		IdempotencyKey string    `json:"idempotency_key"`
		Actor          string    `json:"actor"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	result, err := h.engine.ReleaseHold(r.Context(), body.TenantID, holdID, body.IdempotencyKey, body.Actor)
	if err != nil {
		h.handleLedgerError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, result)
}

func (h *Handler) captureHold(w http.ResponseWriter, r *http.Request) {
	holdID, err := uuid.Parse(mux.Vars(r)["id"])
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid hold id")
		return
	}
	var body struct {
		TenantID       uuid.UUID `json:"tenant_id"`
		ToAccountID    uuid.UUID `json:"to_account_id"`
		IdempotencyKey string    `json:"idempotency_key"`
		Actor          string    `json:"actor"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	result, err := h.engine.CaptureHold(r.Context(), body.TenantID, holdID, body.ToAccountID, body.IdempotencyKey, body.Actor)
	if err != nil {
		h.handleLedgerError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, result)
}

func (h *Handler) reverse(w http.ResponseWriter, r *http.Request) {
	var req models.ReversalRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	result, err := h.engine.Reverse(r.Context(), req)
	if err != nil {
		h.handleLedgerError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, result)
}

func (h *Handler) integrity(w http.ResponseWriter, r *http.Request) {
	tenantID, err := uuid.Parse(r.URL.Query().Get("tenant_id"))
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid tenant_id")
		return
	}
	report, err := h.engine.GetIntegrityReport(r.Context(), tenantID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, report)
}

func (h *Handler) handleLedgerError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, ledger.ErrUnbalanced):
		writeError(w, http.StatusBadRequest, err.Error())
	case errors.Is(err, ledger.ErrInsufficientFunds):
		writeError(w, http.StatusUnprocessableEntity, err.Error())
	case errors.Is(err, ledger.ErrDuplicateIdempotency):
		writeError(w, http.StatusConflict, err.Error())
	case errors.Is(err, ledger.ErrAccountNotFound):
		writeError(w, http.StatusNotFound, err.Error())
	case errors.Is(err, ledger.ErrAccountFrozen):
		writeError(w, http.StatusForbidden, err.Error())
	case errors.Is(err, ledger.ErrTransactionNotFound):
		writeError(w, http.StatusNotFound, err.Error())
	case errors.Is(err, ledger.ErrAlreadyReversed):
		writeError(w, http.StatusConflict, err.Error())
	case errors.Is(err, ledger.ErrHoldNotFound):
		writeError(w, http.StatusNotFound, err.Error())
	case errors.Is(err, ledger.ErrHoldNotActive):
		writeError(w, http.StatusConflict, err.Error())
	case errors.Is(err, ledger.ErrInvalidAmount):
		writeError(w, http.StatusBadRequest, err.Error())
	case errors.Is(err, ledger.ErrClosedPeriod):
		writeError(w, http.StatusUnprocessableEntity, err.Error())
	case errors.Is(err, ledger.ErrSpendControlExceeded):
		writeError(w, http.StatusUnprocessableEntity, err.Error())
	case errors.Is(err, ledger.ErrRiskBlocked):
		writeError(w, http.StatusForbidden, err.Error())
	default:
		writeError(w, http.StatusInternalServerError, err.Error())
	}
}

func writeJSON(w http.ResponseWriter, status int, data any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(data)
}

func writeError(w http.ResponseWriter, status int, message string) {
	writeJSON(w, status, map[string]string{"error": message})
}

func corsMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Access-Control-Allow-Origin", "*")
		w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS")
		w.Header().Set("Access-Control-Allow-Headers", "Content-Type, Authorization, Idempotency-Key")
		if r.Method == "OPTIONS" {
			w.WriteHeader(http.StatusOK)
			return
		}
		next.ServeHTTP(w, r)
	})
}
