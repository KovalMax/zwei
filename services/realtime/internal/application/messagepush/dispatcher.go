package messagepush

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/google/uuid"
)

type Intent struct {
	ID, MessageID, ConversationID, SenderID, RecipientID uuid.UUID
	AttemptCount                                         int
	ExpiresAt                                            time.Time
	ClaimToken                                           uuid.UUID
	// AcceptedEndpoints holds the fingerprints already accepted for this intent.
	AcceptedEndpoints [][]byte
}

type Subscription struct {
	ID                     uuid.UUID
	Endpoint, P256DH, Auth string
	Fingerprint            []byte
	TTL                    int
}

// Target identifies one subscription for planning without decrypting it.
type Target struct {
	SubscriptionID uuid.UUID
	Fingerprint    []byte
}

// Attempt contains current delivery policy and the named subscription, which
// is decrypted only when it is eligible and still available.
type Attempt struct {
	SenderName   string
	Eligible     bool
	Found        bool
	Subscription Subscription
}

var (
	ErrClaimLost  = errors.New("message push claim lost")
	ErrIntentGone = errors.New("message push intent no longer exists")
)

type Repository interface {
	Claim(context.Context, int) ([]Intent, error)
	// Targets and ResolveTarget return ErrIntentGone when the message was deleted.
	Targets(context.Context, Intent) ([]Target, bool, error)
	ResolveTarget(context.Context, Intent, uuid.UUID) (Attempt, error)
	// RecordAccepted persists an acceptance under the current claim. It returns
	// ErrClaimLost when ownership changes and ErrIntentGone after a cascade delete.
	RecordAccepted(context.Context, Intent, []byte) error
	DeleteSubscription(context.Context, uuid.UUID, []byte) error
	Complete(context.Context, Intent) error
	// Retry releases the claim with backoff and merges the accepted endpoints.
	Retry(context.Context, Intent) error
}

type Presence interface {
	Online(context.Context, []uuid.UUID) (map[uuid.UUID]bool, error)
}
type Sender interface {
	Send(context.Context, []byte, Subscription) (int, error)
}

// ProviderError is the bounded provider diagnostic contract shared by adapters.
// Code is meaningful only when it is one of the documented Apple values below.
type ProviderError struct{ Code string }

func (e *ProviderError) Error() string { return "push provider rejected request" }

func IsAppleProviderCode(code string) bool {
	switch code {
	case "BadAuthorizationHeader", "BadVapidPublicKey", "VapidPkHashMismatch", "BadJwtToken", "BadWebPushRequest", "BadWebPushTopic", "BadPath", "MethodNotAllowed", "PayloadTooLarge", "IdleTimeout":
		return true
	default:
		return false
	}
}

// DiagnosticError carries only bounded failure metadata suitable for logs.
// It deliberately does not retain the adapter or repository error.
type DiagnosticError struct {
	Reason       string
	HTTPStatus   int
	ProviderCode string
}

func (e *DiagnosticError) Error() string {
	if e.HTTPStatus >= 100 && e.HTTPStatus <= 599 {
		return e.Reason + ": " + strconv.Itoa(e.HTTPStatus)
	}
	return e.Reason
}

type Dispatcher struct {
	repository Repository
	presence   Presence
	sender     Sender
}

const (
	messagePushWorkers       = 4
	messagePushClaimTimeout  = 5 * time.Second
	messagePushIntentTimeout = 30 * time.Second
	messagePushSettleTimeout = 2 * time.Second
)

// ClaimHoldLimit bounds the claim, provider work, and final write. The
// repository lease must exceed this duration.
const ClaimHoldLimit = messagePushClaimTimeout + messagePushIntentTimeout + messagePushSettleTimeout

type notificationPayload struct {
	Notification struct {
		Title string `json:"title"`
		Body  string `json:"body"`
		Tag   string `json:"tag"`
		Data  struct {
			Kind           string    `json:"kind"`
			ConversationID uuid.UUID `json:"conversation_id"`
			MessageID      uuid.UUID `json:"message_id"`
			OnActionClick  struct {
				Default struct {
					Operation string `json:"operation"`
					URL       string `json:"url"`
				} `json:"default"`
			} `json:"onActionClick"`
		} `json:"data"`
	} `json:"notification"`
}

func New(repository Repository, presence Presence, sender Sender) *Dispatcher {
	return &Dispatcher{repository: repository, presence: presence, sender: sender}
}

// Run refills available worker slots as intents finish. A short or failed
// claim pauses polling. The caller's report callback runs on this goroutine.
func (d *Dispatcher) Run(ctx context.Context, interval time.Duration, report func(error)) {
	if interval <= 0 {
		interval = time.Second
	}
	results := make(chan error, messagePushWorkers)
	inFlight := 0
	defer func() {
		// Workers finish or release their claims before returning from Run.
		for range inFlight {
			<-results
		}
	}()
	var nextPoll <-chan time.Time
	poll := time.NewTimer(interval)
	poll.Stop()
	defer poll.Stop()
	for ctx.Err() == nil {
		if idle := messagePushWorkers - inFlight; idle > 0 && nextPoll == nil {
			intents, err := d.claim(ctx, idle)
			for _, intent := range intents {
				inFlight++
				go func() { results <- d.handle(ctx, intent) }()
			}
			if err != nil && report != nil && ctx.Err() == nil {
				report(err)
			}
			if err != nil || len(intents) < idle {
				poll.Reset(interval)
				nextPoll = poll.C
			}
			continue
		}
		select {
		case <-ctx.Done():
			return
		case <-nextPoll:
			nextPoll = nil
		case err := <-results:
			inFlight--
			if err != nil && report != nil && ctx.Err() == nil {
				report(err)
			}
		}
	}
}

// Process handles up to limit due intents in worker-sized batches and returns
// the first failure. Each claimed intent starts with a free worker slot.
func (d *Dispatcher) Process(ctx context.Context, limit int) error {
	var firstErr error
	for remaining := limit; remaining > 0 && ctx.Err() == nil; {
		batchSize := min(remaining, messagePushWorkers)
		intents, err := d.claim(ctx, batchSize)
		if err != nil {
			if firstErr == nil {
				firstErr = err
			}
			break
		}
		results := make(chan error, len(intents))
		for _, intent := range intents {
			go func() { results <- d.handle(ctx, intent) }()
		}
		for range intents {
			if err := <-results; firstErr == nil {
				firstErr = err
			}
		}
		remaining -= len(intents)
		if len(intents) < batchSize {
			break
		}
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	return firstErr
}

func (d *Dispatcher) claim(ctx context.Context, limit int) ([]Intent, error) {
	claimCtx, cancel := context.WithTimeout(ctx, messagePushClaimTimeout)
	defer cancel()
	return d.repository.Claim(claimCtx, limit)
}

func (d *Dispatcher) handle(ctx context.Context, event Intent) error {
	intentCtx, cancel := context.WithTimeout(ctx, messagePushIntentTimeout)
	defer cancel()
	return d.processOne(intentCtx, event)
}

func (d *Dispatcher) processOne(ctx context.Context, event Intent) error {
	if err := ctx.Err(); err != nil {
		return d.retry(ctx, event, err)
	}
	targets, eligible, err := d.repository.Targets(ctx, event)
	if errors.Is(err, ErrIntentGone) {
		return d.complete(ctx, event)
	}
	if err != nil {
		return d.retry(ctx, event, &DiagnosticError{Reason: "resolve_failed"})
	}
	if !eligible {
		return d.complete(ctx, event)
	}
	accepted := make(map[string]bool, len(event.AcceptedEndpoints))
	for _, fingerprint := range event.AcceptedEndpoints {
		if len(fingerprint) > 0 {
			accepted[string(fingerprint)] = true
		}
	}
	pending := make([]Target, 0, len(targets))
	for _, target := range targets {
		if !accepted[string(target.Fingerprint)] {
			pending = append(pending, target)
		}
	}
	if len(pending) == 0 {
		return d.complete(ctx, event)
	}
	// Presence is account-scoped. Check it once before fan-out so a later
	// lookup failure cannot leave a partially sent multi-device notification.
	online, err := d.presence.Online(ctx, []uuid.UUID{event.RecipientID})
	if err != nil {
		return d.retry(ctx, event, &DiagnosticError{Reason: "presence_failed"})
	}
	if online[event.RecipientID] {
		return d.complete(ctx, event)
	}
	failed := false
	var diagnostic *DiagnosticError
	for _, target := range pending {
		if err := ctx.Err(); err != nil {
			return d.retry(ctx, event, err)
		}
		// Re-read policy and decrypt the currently-owned endpoint immediately
		// before each provider attempt.
		attempt, err := d.repository.ResolveTarget(ctx, event, target.SubscriptionID)
		if errors.Is(err, ErrIntentGone) {
			return d.complete(ctx, event)
		}
		if err != nil {
			failed = true
			if diagnostic == nil {
				diagnostic = &DiagnosticError{Reason: "resolve_failed"}
			}
			continue
		}
		if !attempt.Eligible {
			return d.complete(ctx, event)
		}
		ttl := 24 * time.Hour
		if !event.ExpiresAt.IsZero() {
			ttl = min(ttl, time.Until(event.ExpiresAt))
		}
		ttlSeconds := int(ttl / time.Second)
		if ttlSeconds < 1 {
			return d.complete(ctx, event)
		}
		subscription := attempt.Subscription
		if !attempt.Found || accepted[string(subscription.Fingerprint)] {
			continue
		}
		subscription.TTL = ttlSeconds
		var envelope notificationPayload
		envelope.Notification.Title = normalizeDisplayName(attempt.SenderName)
		envelope.Notification.Body = "New message"
		envelope.Notification.Tag = "message-" + event.MessageID.String()
		envelope.Notification.Data.Kind = "message"
		envelope.Notification.Data.ConversationID = event.ConversationID
		envelope.Notification.Data.MessageID = event.MessageID
		envelope.Notification.Data.OnActionClick.Default.Operation = "focusLastFocusedOrOpen"
		envelope.Notification.Data.OnActionClick.Default.URL = "/home"
		payload, err := json.Marshal(envelope)
		if err != nil {
			failed = true
			continue
		}
		if err := ctx.Err(); err != nil {
			return d.retry(ctx, event, err)
		}
		status, sendErr := d.sender.Send(ctx, payload, subscription)
		if sendErr == nil && status >= 200 && status < 300 {
			if len(subscription.Fingerprint) == 0 {
				continue
			}
			fingerprint := bytes.Clone(subscription.Fingerprint)
			accepted[string(fingerprint)] = true
			event.AcceptedEndpoints = append(event.AcceptedEndpoints, fingerprint)
			// Save the provider acceptance before starting another request.
			switch err := d.repository.RecordAccepted(ctx, event, fingerprint); {
			case errors.Is(err, ErrIntentGone):
				return nil
			case errors.Is(err, ErrClaimLost):
				return &DiagnosticError{Reason: "claim_lost"}
			case err != nil:
				if diagnostic == nil {
					diagnostic = &DiagnosticError{Reason: "internal"}
				}
				return d.retry(ctx, event, diagnostic)
			}
			continue
		}
		if sendErr == nil && (status == 404 || status == 410) {
			if err := d.repository.DeleteSubscription(ctx, subscription.ID, subscription.Fingerprint); err != nil {
				failed = true
			}
			continue
		}
		failed = true
		if diagnostic == nil {
			diagnostic = &DiagnosticError{Reason: "provider_failed"}
			if status >= 100 && status <= 599 {
				diagnostic.HTTPStatus = status
			}
			var providerError *ProviderError
			if errors.As(sendErr, &providerError) && IsAppleProviderCode(providerError.Code) {
				diagnostic.ProviderCode = providerError.Code
			}
		}
	}
	if failed {
		if diagnostic == nil {
			diagnostic = &DiagnosticError{Reason: "internal"}
		}
		return d.retry(ctx, event, diagnostic)
	}
	return d.complete(ctx, event)
}

// Final writes have their own bounded context so cancellation still permits
// handling a claim, including a provider acceptance received at shutdown.
func (d *Dispatcher) complete(ctx context.Context, event Intent) error {
	settleCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), messagePushSettleTimeout)
	defer cancel()
	return d.repository.Complete(settleCtx, event)
}

func (d *Dispatcher) retry(ctx context.Context, event Intent, failure error) error {
	settleCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), messagePushSettleTimeout)
	defer cancel()
	if err := d.repository.Retry(settleCtx, event); err != nil {
		return err
	}
	return failure
}

func normalizeDisplayName(value string) string {
	value = strings.ToValidUTF8(value, "")
	var b strings.Builder
	for _, r := range value {
		if unicode.IsControl(r) || unicode.Is(unicode.Cf, r) {
			continue
		}
		if !unicode.IsPrint(r) {
			continue
		}
		if b.Len()+utf8.RuneLen(r) > 160 {
			break
		}
		b.WriteRune(r)
	}
	result := strings.TrimSpace(b.String())
	if !utf8.ValidString(result) {
		return "Someone"
	}
	if result == "" {
		return "Someone"
	}
	return result
}
