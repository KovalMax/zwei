package application

import (
	"context"
	"crypto/sha256"
	"errors"
	"strings"
	"time"

	"github.com/google/uuid"
)

var (
	ErrBrowserCookieScope          = errors.New("invalid browser cookie scope")
	ErrBrowserCookieCapacity       = errors.New("browser cookie scope capacity exhausted")
	ErrBrowserCookieLedgerCapacity = errors.New("browser cookie ledger lifetime capacity exhausted")
	ErrBrowserCookieReservation    = errors.New("invalid browser cookie reservation")
	ErrBrowserCookieRequestUsed    = errors.New("browser cookie request already used")
)

const BrowserCookieScopeEpoch int16 = 3

// BrowserCookieBootstrapSelector is nonsecret. The durable bootstrap ID is
// unique across authorities; the capability is separately keyed and bound
// to the actual authority.
func BrowserCookieBootstrapSelector(bootstrap uuid.UUID) uuid.UUID {
	hash := sha256.Sum256(append([]byte("zwei/browser-cookie-bootstrap\x00"), bootstrap[:]...))
	return uuid.UUID(hash[:16])
}

type BrowserCookiePurpose string

const (
	BrowserCookiePassword   BrowserCookiePurpose = "password"
	BrowserCookieInvitation BrowserCookiePurpose = "invitation"
	BrowserCookieSetup      BrowserCookiePurpose = "setup"
	BrowserCookieOTP        BrowserCookiePurpose = "otp"
	BrowserCookieRotation   BrowserCookiePurpose = "rotation"
)

// BrowserCookieScope is an opaque bearer credential. ID is only a selector;
// Secret must come from the protected cookie on the bound authority.
type BrowserCookieScope struct {
	ID        uuid.UUID
	Secret    [32]byte
	Authority string
	Epoch     int16
}

type BrowserCookieBootstrapDisposition uint8

const (
	BrowserCookieBootstrapProvisional BrowserCookieBootstrapDisposition = iota + 1
	BrowserCookieBootstrapProofRequired
	BrowserCookieBootstrapExpired
)

type BrowserCookieBootstrap struct {
	Disposition BrowserCookieBootstrapDisposition
	Scope       BrowserCookieScope // populated only for Provisional
	Deadline    time.Time          // database confirmation deadline for Provisional
}

type BrowserCookieRequest struct {
	ID         uuid.UUID
	Purpose    BrowserCookiePurpose
	Browser    uuid.UUID
	Generation uuid.UUID
	// Nonzero only for rotation, derived from the exact selected cookie.
	// A reservation does not authorize the underlying live session mutation.
	PriorProofHash [32]byte
	// Evidence is diagnostic only. Never use it to authorize a write or refund.
	Evidence *BrowserCookieEvidence
}

type BrowserCookieEvidence struct {
	proofs map[BrowserCookieProof]struct{}
}

func NewBrowserCookieEvidence(proofs []BrowserCookieProof) *BrowserCookieEvidence {
	e := &BrowserCookieEvidence{proofs: make(map[BrowserCookieProof]struct{}, len(proofs))}
	for _, proof := range proofs {
		e.proofs[proof] = struct{}{}
	}
	return e
}

func (e *BrowserCookieEvidence) Contains(proof BrowserCookieProof) bool {
	_, ok := e.proofs[proof]
	return ok
}

// BrowserCookieCapacityReport contains only aggregate counters for internal logs.
type BrowserCookieCapacityReport struct {
	Pending, ExpiredUnissued, Protected, Rotating, Unseen, Present, Missing, Deleting int
}

func (*BrowserCookieCapacityReport) Error() string { return ErrBrowserCookieCapacity.Error() }
func (*BrowserCookieCapacityReport) Unwrap() error { return ErrBrowserCookieCapacity }

func (request BrowserCookieRequest) Validate() error {
	if request.ID == uuid.Nil || request.Browser == uuid.Nil || request.Generation == uuid.Nil {
		return ErrInvalidInput
	}
	hasPrior := request.PriorProofHash != [32]byte{}
	switch request.Purpose {
	case BrowserCookiePassword, BrowserCookieInvitation, BrowserCookieSetup, BrowserCookieOTP:
		if !hasPrior {
			return nil
		}
	case BrowserCookieRotation:
		if hasPrior {
			return nil
		}
	}
	return ErrInvalidInput
}

// BrowserCookieProof identifies a server-issued, uniquely named cookie.
// Observation and retirement require the exact pair in the Cookie header.
type BrowserCookieProof struct {
	Name string
	Hash [32]byte
}

func (proof BrowserCookieProof) Valid() bool {
	return ValidBrowserProofName(proof.Name) && proof.Hash != [32]byte{}
}

func ValidBrowserProofName(name string) bool {
	return name != "" && len(name) <= 128 && strings.IndexFunc(name, func(c rune) bool {
		return !(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || strings.ContainsRune(".-_", c))
	}) == -1
}

type BrowserCookieStatus struct {
	Pending  int
	Unseen   int
	Observed int
	Deleting int
}

type BrowserCookieDeletion struct {
	Name     string
	Key      [32]byte
	Deadline time.Time
}

// BrowserCookieSnapshot must contain every name from a complete, successfully
// parsed Cookie header on the same authority and path, never client JSON.
type BrowserCookieSnapshot struct {
	names map[string]struct{}
}

const MaxBrowserSnapshotCookies = 256

func NewBrowserCookieSnapshot(names []string) (BrowserCookieSnapshot, error) {
	if len(names) > MaxBrowserSnapshotCookies {
		return BrowserCookieSnapshot{}, ErrInvalidInput
	}
	snapshot := BrowserCookieSnapshot{names: make(map[string]struct{}, len(names))}
	for _, name := range names {
		if name == "" || len(name) > 256 {
			return BrowserCookieSnapshot{}, ErrInvalidInput
		}
		snapshot.names[name] = struct{}{}
	}
	return snapshot, nil
}

func (s BrowserCookieSnapshot) Valid() bool { return s.names != nil }

func (s BrowserCookieSnapshot) Contains(name string) bool {
	_, present := s.names[name]
	return present
}

// BrowserCookieLedger is the scope lifecycle only. Session writers must
// separately commit their mutation and the ledger debit in one transaction.
type BrowserCookieLedger interface {
	BootstrapBrowserCookieScopeWithDisposition(context.Context, [32]byte, uuid.UUID, string, int16) (BrowserCookieBootstrap, error)
	ConfirmBrowserCookieScope(context.Context, BrowserCookieScope) error
	ReserveBrowserCookie(context.Context, BrowserCookieScope, BrowserCookieRequest) (time.Time, error)
	ObserveBrowserCookie(context.Context, BrowserCookieScope, BrowserCookieProof) (bool, error)
	BrowserCookieScopeStatus(context.Context, BrowserCookieScope) (BrowserCookieStatus, error)
	PrepareBrowserCookieDeletion(context.Context, BrowserCookieScope, BrowserCookieProof) (BrowserCookieDeletion, error)
	// The final argument lists proof names already carrying a deletion receipt.
	PrepareMissingBrowserCookieDeletion(context.Context, BrowserCookieScope, BrowserCookieSnapshot, []string) (BrowserCookieDeletion, error)
	ConfirmBrowserCookieDeletion(context.Context, BrowserCookieScope, string, [32]byte, BrowserCookieSnapshot) error
}
