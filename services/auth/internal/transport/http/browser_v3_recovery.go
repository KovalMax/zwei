package httptransport

import (
	"errors"
	"net/http"
	"sort"
	"strings"

	"github.com/KovalMax/zwei/services/auth/internal/application"
)

func writeDeletionHandoff(w http.ResponseWriter, name, receipt string, deletion application.BrowserCookieDeletion) error {
	if deletion.Name != name || deletion.Key == [32]byte{} {
		return errors.New("invalid deletion handoff")
	}
	writeBrowserV3Cookie(w, name, "", -1)
	// Acknowledgments may outlive the deletion-send deadline. A missing
	// receipt never refunds a slot.
	writeBrowserV3Cookie(w, receipt, browserV3Encoding.EncodeToString(deletion.Key[:]), browserV3ReceiptMaxAge)
	return nil
}

// A copied browser jar can lack the local list of revoked proofs. Perform
// at most one retirement step, without exposing cookie names to the client.
func (h *browserV3Cookies) recoverRetirement(w http.ResponseWriter, r *http.Request, fields map[string]string, jar browserV3CookieJar) {
	withBrowserV3Scope(w, r, fields, jar, func(scope application.BrowserCookieScope) error {
		id := scope.ID.String()
		if jar.hasProvisionalScopeOtherThan(id) {
			logCookieReason(w, "recovery_provisional_conflict")
			return application.ErrBrowserCookieReservation
		}
		var receipts, proofs []string
		for name := range jar.values {
			if suffix, ok := strings.CutPrefix(name, browserV3ReceiptPrefix+id+"_"); ok {
				receipts = append(receipts, browserV3ProofPrefix+suffix)
			} else if strings.HasPrefix(name, browserV3ProofPrefix) {
				proofs = append(proofs, name)
			}
		}
		if len(receipts) > browserV3ReceiptLimit {
			return application.ErrBrowserCookieCapacity
		}
		sort.Strings(receipts)
		sort.Strings(proofs)
		for _, name := range receipts {
			receipt := browserV3ReceiptName(id, name)
			key, ok := parseBrowserV3Key(jar.values[receipt])
			if !ok || !application.ValidBrowserV3ProofName(name) || jar.contains(name) {
				continue
			}
			err := h.ledger.ConfirmBrowserCookieDeletion(r.Context(), scope, name, key, jar.snapshot)
			if errors.Is(err, application.ErrBrowserCookieReservation) {
				continue
			}
			if err != nil {
				return err
			}
			writeBrowserV3Cookie(w, receipt, "", -1)
			logCookieReason(w, "recovery_receipt_confirmed")
			w.WriteHeader(http.StatusNoContent)
			return nil
		}
		// Copied jars may retain cookies already retired by their sibling.
		// Bound database work even when the jar exceeds the ledger limit.
		for _, name := range proofs[:min(len(proofs), browserV3ReceiptLimit)] {
			receipt := browserV3ReceiptName(id, name)
			proof, err := jar.proof(name)
			if err != nil || jar.contains(receipt) || !jar.canWriteReceipt(id, receipt) {
				continue
			}
			// The ledger locks this scope and excludes live sessions, current
			// heads, unobserved proofs and outstanding rotations.
			deletion, err := h.ledger.PrepareBrowserCookieDeletion(r.Context(), scope, proof)
			if errors.Is(err, application.ErrBrowserCookieReservation) {
				continue
			}
			if err != nil {
				return err
			}
			if err := writeDeletionHandoff(w, name, receipt, deletion); err != nil {
				return err
			}
			logCookieReason(w, "recovery_deletion_prepared")
			w.WriteHeader(http.StatusNoContent)
			return nil
		}
		if len(receipts) < browserV3ReceiptLimit {
			deletion, err := h.ledger.PrepareMissingBrowserCookieDeletion(r.Context(), scope, jar.snapshot, receipts)
			if err == nil {
				name := deletion.Name
				receipt := browserV3ReceiptName(id, name)
				if !application.ValidBrowserV3ProofName(name) || jar.contains(name) || jar.contains(receipt) {
					return application.ErrBrowserCookieReservation
				}
				if err := writeDeletionHandoff(w, name, receipt, deletion); err != nil {
					return err
				}
				logCookieReason(w, "recovery_missing_deletion_prepared")
				w.WriteHeader(http.StatusNoContent)
				return nil
			}
			if !errors.Is(err, application.ErrBrowserCookieReservation) {
				return err
			}
		}
		logCookieReason(w, "recovery_no_usable_candidate")
		return application.ErrBrowserCookieReservation
	})
}
