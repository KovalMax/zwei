package main

import (
	"context"
	"encoding/hex"
	"errors"
	"log/slog"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/KovalMax/zwei/services/internal/runtime"
	"github.com/KovalMax/zwei/services/realtime/internal/application"
	"github.com/KovalMax/zwei/services/realtime/internal/application/callpush"
	"github.com/KovalMax/zwei/services/realtime/internal/application/messagepush"
	postgresinfra "github.com/KovalMax/zwei/services/realtime/internal/infrastructure/postgres"
	redisinfra "github.com/KovalMax/zwei/services/realtime/internal/infrastructure/redis"
	turninfra "github.com/KovalMax/zwei/services/realtime/internal/infrastructure/turn"
	webpushinfra "github.com/KovalMax/zwei/services/realtime/internal/infrastructure/webpush"
	websockettransport "github.com/KovalMax/zwei/services/realtime/internal/transport/websocket"
	sharedauth "github.com/KovalMax/zwei/services/shared/auth"
	"github.com/KovalMax/zwei/services/shared/messaging"
	"github.com/KovalMax/zwei/services/shared/pushcrypto"
)

func main() {
	if len(os.Args) > 1 && os.Args[1] == "healthcheck" {
		if err := runtime.RunHealthcheck(getenv("REALTIME_PORT", "8083")); err != nil {
			os.Stderr.WriteString(err.Error() + "\n")
			os.Exit(1)
		}
		return
	}
	logger := runtime.ConfigureLogger("realtime")
	ctx, cancel := runtime.SignalContext()
	defer cancel()

	secret := os.Getenv("JWT_SECRET")
	if len(secret) < 32 {
		panic("JWT_SECRET must contain at least 32 bytes")
	}
	origins, err := runtime.ParseOrigins(getenv("ALLOWED_ORIGINS", "https://chat.localhost"))
	if err != nil {
		panic(err)
	}
	databaseURL := getenv("DATABASE_URL", "postgres://messenger_user:user-password@database:5432/messenger?sslmode=disable")
	db, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		panic(err)
	}
	defer db.Close()
	if err := db.Ping(ctx); err != nil {
		panic(err)
	}
	codec, err := pushCodecFromEnvironment()
	if err != nil {
		panic(err)
	}
	if err := postgresinfra.EnsurePushFingerprintKeyIdentity(ctx, db, codec); err != nil {
		panic(err)
	}
	encryptionSecret := getenv("MESSAGE_ENCRYPTION_KEY", "local-development-key-change-me")
	turnURLs := strings.Split(getenv("TURN_URLS", "turn:turn.chat.localhost:3478?transport=udp,turn:turn.chat.localhost:3478?transport=tcp"), ",")
	turnIssuer, err := turninfra.NewCredentialIssuer(getenv("TURN_SHARED_SECRET", "local-development-turn-shared-secret-change-me"), turnURLs, turnCredentialLifetime)
	if err != nil {
		panic(err)
	}
	coordination, err := redisinfra.NewPresenceCoordinator(getenv("REDIS_URL", "redis://redis:6379/0"))
	if err != nil {
		panic(err)
	}
	defer coordination.Close()
	if err := coordination.Ping(ctx); err != nil {
		panic(err)
	}
	presence := postgresinfra.NewPresenceRepository(db)
	groupCall := postgresinfra.NewGroupCallRepository(db)
	delivery := messaging.NewDeliveryRepository(db, encryptionSecret)
	hub := application.NewDistributedHub(
		messaging.NewSender(db, encryptionSecret), presence, groupCall,
		coordination, coordination, coordination, delivery,
		postgresinfra.NewReadCursorRepository(db), postgresinfra.NewReconciliationRepository(db, encryptionSecret),
		coordination, turnIssuer, logger,
	)
	var pushDispatcher *messagepush.Dispatcher
	var callPushQueue *callpush.Queue
	if dispatcher, enabled, err := newMessagePushDispatcher(db, coordination); err != nil {
		panic(err)
	} else if enabled {
		pushDispatcher = dispatcher
		queue, err := newCallPushQueue(db, coordination, coordination, groupCall)
		if err != nil {
			panic(err)
		}
		callPushQueue = queue
		hub.SetCallPushQueue(queue)
	}
	var wg sync.WaitGroup
	startBackground := func(fn func()) {
		wg.Add(1)
		go func() {
			defer wg.Done()
			fn()
		}()
	}
	startBackground(func() { coordination.StartHeartbeat(ctx) })
	startBackground(func() { hub.RunDeliveryMarks(ctx, delivery) })
	startBackground(func() {
		superviseSubscription(ctx, func(ctx context.Context) error {
			return postgresinfra.ConsumeMessageHints(ctx, db, hub.DeliverMessageChanged)
		})
	})
	startBackground(func() {
		superviseRedisSubscription(ctx, func(subscriptionContext context.Context) error {
			return coordination.Consume(subscriptionContext, func(change redisinfra.Change) {
				hub.NotifyPresenceChanged(subscriptionContext, change.UserID, change.Online)
			})
		})
	})
	startBackground(func() {
		superviseRedisSubscription(ctx, func(subscriptionContext context.Context) error {
			return coordination.ConsumeConversations(subscriptionContext, func(change redisinfra.ConversationChange) {
				if change.MembershipRevision > 0 {
					hub.DeliverGroupProjection(subscriptionContext, change.ConversationID, change.MembershipRevision, change.Deleted, change.UserIDs)
					return
				}
				if err := hub.DeliverConversationCreated(subscriptionContext, change.ConversationID, change.UserIDs); err != nil && subscriptionContext.Err() == nil {
					logger.Error("conversation delivery failed")
				}
			})
		})
	})
	startBackground(func() {
		superviseRedisSubscription(ctx, func(subscriptionContext context.Context) error {
			return coordination.ConsumeTyping(subscriptionContext, func(change redisinfra.TypingChange) {
				eventType := "typing.stopped"
				if change.Started {
					eventType = "typing.started"
				}
				if err := hub.DeliverTypingToConversation(subscriptionContext, eventType, change.ConversationID, change.UserID); err != nil && subscriptionContext.Err() == nil {
					logger.Warn("typing delivery failed")
				}
			})
		})
	})
	startBackground(func() {
		superviseRedisSubscription(ctx, func(subscriptionContext context.Context) error {
			return coordination.ConsumeMessages(subscriptionContext, func(change redisinfra.MessageChange) {
				hub.DeliverMessageFanout(subscriptionContext, change.Message)
			})
		})
	})
	startBackground(func() {
		superviseRedisSubscription(ctx, func(subscriptionContext context.Context) error {
			return coordination.ConsumeReads(subscriptionContext, func(change redisinfra.ReadChange) {
				hub.DeliverReadCursor(change.ReaderID, change.RecipientIDs, change.ConversationID, change.Sequence, change.VisibleFromSequence)
			})
		})
	})
	startBackground(func() {
		superviseRedisSubscription(ctx, func(subscriptionContext context.Context) error {
			return coordination.ConsumeCalls(subscriptionContext, hub.DeliverCall)
		})
	})
	startBackground(func() {
		superviseRedisSubscription(ctx, func(subscriptionContext context.Context) error {
			return coordination.ConsumeGroupRooms(subscriptionContext, hub.DeliverGroupRoom)
		})
	})
	startBackground(func() {
		ticker := time.NewTicker(time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				processCallExpiries(ctx, coordination, hub, logger)
			}
		}
	})
	outbox := postgresinfra.NewOutboxRepository(db)
	startBackground(func() { consumeConversationEvents(ctx, outbox, hub) })
	pushMaintenance := postgresinfra.NewMessagePushOutbox(db, nil)
	startBackground(func() {
		messagepush.RunMaintenance(ctx, pushMaintenance, func(task string) {
			logger.Warn("message push outbox maintenance failed", "task", task)
		})
	})
	if pushDispatcher != nil {
		startBackground(func() { consumeMessagePushIntents(ctx, pushDispatcher, logger) })
	}
	if callPushQueue != nil {
		startBackground(func() { callPushQueue.Run(ctx) })
	}
	mux := runtime.NewHealthHandler("realtime")
	wsHandler := websockettransport.NewHandler(ctx, hub, sharedauth.NewSessionValidator(db, []byte(secret)), coordination, origins)
	registerWebSocketRoutes(mux, wsHandler)
	server := &http.Server{
		Addr:    ":" + getenv("REALTIME_PORT", "8083"),
		Handler: mux,
	}
	runtime.ConfigureWebSocketServer(server)
	serverErr := runtime.RunHTTP(ctx, logger, server)
	cancel()
	shutdownDone := make(chan struct{})
	go func() {
		wsHandler.Wait()
		wg.Wait()
		close(shutdownDone)
	}()
	select {
	case <-shutdownDone:
	case <-time.After(5 * time.Second):
		logger.Warn("realtime shutdown grace period elapsed before all workers exited")
	}
	if serverErr != nil {
		panic(serverErr)
	}
}

func registerWebSocketRoutes(mux *http.ServeMux, handler http.Handler) {
	mux.Handle("GET /ws/v4", handler)
}

func newCallPushQueue(db *pgxpool.Pool, presence *redisinfra.PresenceCoordinator, calls application.CallCoordinator, authorizer application.GroupCallAuthorizer) (*callpush.Queue, error) {
	publicKey, privateKey, subject := os.Getenv("VAPID_PUBLIC_KEY"), os.Getenv("VAPID_PRIVATE_KEY"), os.Getenv("VAPID_SUBJECT")
	codec, err := pushCodecFromEnvironment()
	if err != nil {
		return nil, err
	}
	sender, err := webpushinfra.New(publicKey, privateKey, subject, nil)
	if err != nil {
		return nil, err
	}
	vapidKeyID, err := pushcrypto.VAPIDFingerprint(publicKey)
	if err != nil {
		return nil, err
	}
	repository := postgresinfra.NewCallPushRepository(db, codec, vapidKeyID, calls, presence, authorizer)
	return callpush.New(repository, presence, sender, 64), nil
}

func newMessagePushDispatcher(db *pgxpool.Pool, presence *redisinfra.PresenceCoordinator) (*messagepush.Dispatcher, bool, error) {
	publicKey, privateKey, subject := os.Getenv("VAPID_PUBLIC_KEY"), os.Getenv("VAPID_PRIVATE_KEY"), os.Getenv("VAPID_SUBJECT")
	if publicKey == "" && privateKey == "" && subject == "" {
		return nil, false, nil
	}
	if publicKey == "" || privateKey == "" || subject == "" {
		return nil, false, errors.New("incomplete VAPID configuration")
	}
	codec, err := pushCodecFromEnvironment()
	if err != nil {
		return nil, false, err
	}
	sender, err := webpushinfra.New(publicKey, privateKey, subject, nil)
	if err != nil {
		return nil, false, errors.New("invalid VAPID configuration")
	}
	vapidKeyID, err := pushcrypto.VAPIDFingerprint(publicKey)
	if err != nil {
		return nil, false, errors.New("invalid VAPID configuration")
	}
	return messagepush.New(postgresinfra.NewMessagePushOutbox(db, codec, vapidKeyID), presence, sender), true, nil
}

func pushCodecFromEnvironment() (*pushcrypto.Codec, error) {
	keys := make(map[string][]byte)
	for version, name := range map[string]string{"v1": "PUSH_SUBSCRIPTION_ENCRYPTION_KEY_V1", "v2": "PUSH_SUBSCRIPTION_ENCRYPTION_KEY_V2"} {
		value := os.Getenv(name)
		if value == "" {
			continue
		}
		key, err := hex.DecodeString(value)
		if err != nil || len(key) != 32 {
			return nil, errors.New("invalid push subscription encryption configuration")
		}
		keys[version] = key
	}
	current := os.Getenv("PUSH_SUBSCRIPTION_ENCRYPTION_CURRENT_VERSION")
	if current == "" {
		current = "v1"
	}
	if current != "v1" && current != "v2" {
		return nil, errors.New("invalid current push subscription encryption version")
	}
	if current == "v2" && len(keys["v1"]) != 32 {
		return nil, errors.New("v2 rotation requires retaining PUSH_SUBSCRIPTION_ENCRYPTION_KEY_V1 for old rows")
	}
	fingerprint, err := hex.DecodeString(os.Getenv("PUSH_SUBSCRIPTION_FINGERPRINT_KEY"))
	if err != nil || len(fingerprint) < 32 {
		return nil, errors.New("invalid push subscription fingerprint configuration")
	}
	codec, err := pushcrypto.NewKeyring(keys, current, fingerprint)
	if err != nil {
		return nil, errors.New("invalid push subscription encryption configuration")
	}
	return codec, nil
}

func consumeMessagePushIntents(ctx context.Context, dispatcher *messagepush.Dispatcher, logger *slog.Logger) {
	// Each failure reason gets a bounded warning rate during a backlog.
	lastWarning := make(map[string]time.Time)
	dispatcher.Run(ctx, 500*time.Millisecond, func(err error) {
		reason := "internal"
		var diagnostic *messagepush.DiagnosticError
		if errors.As(err, &diagnostic) {
			switch diagnostic.Reason {
			case "resolve_failed", "presence_failed", "provider_failed", "claim_lost":
				reason = diagnostic.Reason
			}
		}
		now := time.Now()
		if now.Sub(lastWarning[reason]) < time.Minute {
			return
		}
		lastWarning[reason] = now
		attrs := []any{"reason", reason}
		if reason == "provider_failed" && diagnostic.HTTPStatus >= 100 && diagnostic.HTTPStatus <= 599 {
			attrs = append(attrs, "http_status", diagnostic.HTTPStatus)
			if messagepush.IsAppleProviderCode(diagnostic.ProviderCode) {
				attrs = append(attrs, "provider_code", diagnostic.ProviderCode)
			}
		}
		logger.Warn("message push batch failed", attrs...)
	})
}

type conversationEventOutbox interface {
	ClaimConversationCreated(context.Context, int) ([]postgresinfra.ConversationCreatedEvent, error)
	RenewClaim(context.Context, postgresinfra.ConversationCreatedEvent) (bool, error)
	MarkProcessed(context.Context, postgresinfra.ConversationCreatedEvent) error
	Release(context.Context, ...postgresinfra.ConversationCreatedEvent) error
}

type expiryStore interface {
	ExpireCalls(context.Context) ([]application.Call, error)
	ExpireGroupRooms(context.Context, int) ([]application.GroupRoom, error)
	AckExpiredGroupRoom(context.Context, application.GroupRoom) error
}

type expiryNotifier interface {
	NotifyExpiredCalls(context.Context, []application.Call)
	NotifyExpiredGroupRoom(context.Context, application.GroupRoom) error
}

// Redis TTL cannot notify participants. Acknowledge only published expiries.
func processCallExpiries(ctx context.Context, store expiryStore, hub expiryNotifier, logger *slog.Logger) {
	warn := func(stage string) {
		if ctx.Err() == nil {
			logger.WarnContext(ctx, "call expiry failed", "stage", stage)
		}
	}
	if calls, err := store.ExpireCalls(ctx); err != nil {
		warn("direct")
	} else {
		hub.NotifyExpiredCalls(ctx, calls)
	}
	rooms, err := store.ExpireGroupRooms(ctx, 100)
	if err != nil {
		warn("group")
		return
	}
	for _, room := range rooms {
		if err := hub.NotifyExpiredGroupRoom(ctx, room); err != nil {
			warn("notify")
			continue
		}
		if err := store.AckExpiredGroupRoom(ctx, room); err != nil {
			warn("ack")
		}
	}
}

type conversationEventNotifier interface {
	NotifyConversationCreated(context.Context, uuid.UUID, []uuid.UUID) error
	NotifyGroupProjection(context.Context, uuid.UUID, int64, bool, []uuid.UUID) error
}

const (
	conversationOutboxBatchSize      = 100
	conversationOutboxClaimTimeout   = 5 * time.Second
	conversationOutboxEventTimeout   = 10 * time.Second
	conversationOutboxReleaseTimeout = 2 * time.Second
)

func consumeConversationEvents(ctx context.Context, outbox conversationEventOutbox, hub conversationEventNotifier) {
	ticker := time.NewTicker(500 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			processConversationEvents(ctx, outbox, hub)
		}
	}
}

func processConversationEvents(ctx context.Context, outbox conversationEventOutbox, hub conversationEventNotifier) {
	claimCtx, cancelClaim := context.WithTimeout(ctx, conversationOutboxClaimTimeout)
	events, err := outbox.ClaimConversationCreated(claimCtx, conversationOutboxBatchSize)
	cancelClaim()
	if err != nil {
		if ctx.Err() == nil {
			slog.ErrorContext(ctx, "conversation outbox claim failed")
		}
		return
	}
	for len(events) > 0 && ctx.Err() == nil {
		event := events[0]
		err := processConversationEvent(ctx, outbox, hub, event)
		if errors.Is(err, postgresinfra.ErrConversationOutboxClaimLost) {
			slog.WarnContext(ctx, "conversation outbox claim lost after projection", "event_type", event.EventType)
		} else if err != nil {
			if ctx.Err() != nil {
				break
			}
			slog.ErrorContext(ctx, "conversation outbox processing failed")
			if err := releaseConversationEvents(ctx, outbox, event); err != nil && ctx.Err() != nil {
				break
			}
		}
		events = events[1:]
	}
	if len(events) > 0 {
		// Only shutdown cleanup gets a grace period beyond worker cancellation.
		releaseConversationEvents(context.WithoutCancel(ctx), outbox, events...)
	}
}

func processConversationEvent(ctx context.Context, outbox conversationEventOutbox, hub conversationEventNotifier, event postgresinfra.ConversationCreatedEvent) error {
	eventCtx, cancel := context.WithTimeout(ctx, conversationOutboxEventTimeout)
	defer cancel()
	// Events waiting in the batch can outlast the initial claim. Renew each
	// claim immediately before projection, within the same event deadline.
	owned, err := outbox.RenewClaim(eventCtx, event)
	if err != nil || !owned {
		return err
	}
	if err := eventCtx.Err(); err != nil {
		return err
	}
	if event.EventType == "group.membership.changed" {
		err = hub.NotifyGroupProjection(eventCtx, event.ConversationID, event.MembershipRevision, event.Deleted, event.UserIDs)
	} else {
		err = hub.NotifyConversationCreated(eventCtx, event.ConversationID, event.UserIDs)
	}
	if err != nil {
		return err
	}
	// Acknowledge the projection. Ephemeral group-call delivery has its own lifecycle.
	return outbox.MarkProcessed(eventCtx, event)
}

func releaseConversationEvents(ctx context.Context, outbox conversationEventOutbox, events ...postgresinfra.ConversationCreatedEvent) error {
	releaseCtx, cancel := context.WithTimeout(ctx, conversationOutboxReleaseTimeout)
	defer cancel()
	err := outbox.Release(releaseCtx, events...)
	if err != nil && ctx.Err() == nil {
		slog.WarnContext(releaseCtx, "conversation outbox claim release failed", "event_count", len(events))
	}
	return err
}

func superviseRedisSubscription(ctx context.Context, consume func(context.Context) error) {
	superviseSubscription(ctx, consume)
}

func superviseSubscription(ctx context.Context, consume func(context.Context) error) {
	backoff := time.Second
	for {
		if err := consume(ctx); ctx.Err() != nil {
			return
		} else if err == nil {
			backoff = time.Second
		} else {
			slog.WarnContext(ctx, "subscription failed", "retry_after", backoff)
			timer := time.NewTimer(backoff)
			select {
			case <-ctx.Done():
				if !timer.Stop() {
					<-timer.C
				}
				return
			case <-timer.C:
			}
			backoff *= 2
			if backoff > 30*time.Second {
				backoff = 30 * time.Second
			}
		}
	}
}

func getenv(key, fallback string) string {
	if value := os.Getenv(key); value != "" {
		return value
	}
	return fallback
}
