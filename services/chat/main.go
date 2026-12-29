package main

import (
	"net/http"
	"os"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/KovalMax/zwei/services/chat/internal/application"
	redisinfra "github.com/KovalMax/zwei/services/chat/internal/infrastructure/redis"
	"github.com/KovalMax/zwei/services/chat/internal/persistence/postgres"
	httptransport "github.com/KovalMax/zwei/services/chat/internal/transport/http"
	"github.com/KovalMax/zwei/services/internal/runtime"
	sharedauth "github.com/KovalMax/zwei/services/shared/auth"
	"github.com/KovalMax/zwei/services/shared/messaging"
)

func main() {
	if len(os.Args) > 1 && os.Args[1] == "healthcheck" {
		if err := runtime.RunHealthcheck(getenv("CHAT_PORT", "8082")); err != nil {
			os.Stderr.WriteString(err.Error() + "\n")
			os.Exit(1)
		}
		return
	}
	logger := runtime.ConfigureLogger("chat")
	ctx, cancel := runtime.SignalContext()
	defer cancel()
	secret := os.Getenv("JWT_SECRET")
	if len(secret) < 32 {
		panic("JWT_SECRET must contain at least 32 bytes")
	}
	db, err := pgxpool.New(ctx, getenv("DATABASE_URL", "postgres://messenger_user:user-password@database:5432/messenger?sslmode=disable"))
	if err != nil {
		panic(err)
	}
	defer db.Close()
	if err := db.Ping(ctx); err != nil {
		panic(err)
	}
	encryptionSecret := getenv("MESSAGE_ENCRYPTION_KEY", "local-development-key-change-me")
	redisURL := getenv("REDIS_URL", "redis://redis:6379/0")
	limiter, err := redisinfra.NewRequestLimiter(redisURL)
	if err != nil {
		panic(err)
	}
	defer limiter.Close()
	if err := limiter.Ping(ctx); err != nil {
		panic(err)
	}
	conversations := postgres.NewConversationRepository(db, encryptionSecret)
	journal, err := redisinfra.NewCallJournal(redisURL)
	if err != nil {
		panic(err)
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		journal.Run(ctx, conversations)
	}()
	defer func() { cancel(); <-done }()
	archive := application.NewArchive(conversations)
	publisher, err := redisinfra.NewMessagePublisher(redisURL)
	if err != nil {
		panic("invalid message publisher configuration")
	}
	defer publisher.Close()
	sender := application.NewLiveSender(messaging.NewSender(db, encryptionSecret), publisher.Publish)
	handler := httptransport.NewHandler(sender, sharedauth.NewSessionValidator(db, []byte(secret)), conversations, postgres.NewHistoryRepository(db, encryptionSecret), application.NewGroups(conversations), archive, application.NewOrganizer(conversations), limiter)
	mux := runtime.NewHealthHandler("chat")
	handler.Register(mux)
	origins, err := runtime.ParseOrigins(getenv("ALLOWED_ORIGINS", "https://chat.localhost"))
	if err != nil {
		panic(err)
	}
	server := &http.Server{Addr: ":" + getenv("CHAT_PORT", "8082"), Handler: runtime.WithCORS(cacheControl(mux), origins)}
	runtime.ConfigureHTTPServer(server)
	if err := runtime.RunHTTP(ctx, logger, server); err != nil {
		panic(err)
	}
}

func cacheControl(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		next.ServeHTTP(w, r)
	})
}
func getenv(key, fallback string) string {
	if value := os.Getenv(key); value != "" {
		return value
	}
	return fallback
}
