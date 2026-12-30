package runtime

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"strings"
	"time"
)

// RunHealthcheck probes this service's existing readiness endpoint. It is
// intended for direct invocation by container healthchecks, before normal
// startup configuration and infrastructure connections are initialized.
func RunHealthcheck(port string) error {
	client := &http.Client{Timeout: 2 * time.Second}
	response, err := client.Get("http://127.0.0.1:" + port + "/health/ready")
	if err != nil {
		return fmt.Errorf("readiness probe: %w", err)
	}
	defer response.Body.Close()
	if response.StatusCode < http.StatusOK || response.StatusCode >= http.StatusMultipleChoices {
		return fmt.Errorf("readiness probe returned HTTP %d", response.StatusCode)
	}
	return nil
}

type HealthResponse struct {
	Service string `json:"service"`
	Status  string `json:"status"`
}

const (
	httpReadHeaderTimeout = 5 * time.Second
	httpReadTimeout       = 15 * time.Second
	httpWriteTimeout      = 15 * time.Second
	httpIdleTimeout       = 60 * time.Second
	httpMaxHeaderBytes    = 1 << 20
)

// ConfigureHTTPServer applies bounded timeouts to request/response servers.
// Streaming upgrades use ConfigureWebSocketServer instead because a finite
// write timeout would terminate an otherwise healthy long-lived socket.
func ConfigureHTTPServer(server *http.Server) {
	server.ReadHeaderTimeout = httpReadHeaderTimeout
	server.ReadTimeout = httpReadTimeout
	server.WriteTimeout = httpWriteTimeout
	server.IdleTimeout = httpIdleTimeout
	server.MaxHeaderBytes = httpMaxHeaderBytes
}

// ConfigureWebSocketServer protects the HTTP upgrade handshake without
// imposing request/response deadlines on the hijacked WebSocket connection.
func ConfigureWebSocketServer(server *http.Server) {
	server.ReadHeaderTimeout = httpReadHeaderTimeout
	server.MaxHeaderBytes = httpMaxHeaderBytes
}

func NewHealthHandler(service string) *http.ServeMux {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /health/live", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, HealthResponse{Service: service, Status: "ok"})
	})
	mux.HandleFunc("GET /health/ready", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, HealthResponse{Service: service, Status: "ok"})
	})
	return mux
}

func RunHTTP(ctx context.Context, logger *slog.Logger, server *http.Server) error {
	server.Handler = withAccessLog(logger, server.Handler)
	serverErr := make(chan error, 1)
	go func() {
		logger.Info("http server started", "address", server.Addr)
		serverErr <- server.ListenAndServe()
	}()

	select {
	case err := <-serverErr:
		if errors.Is(err, http.ErrServerClosed) {
			return nil
		}
		return err
	case <-ctx.Done():
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		return server.Shutdown(shutdownCtx)
	}
}

// ConfigureLogger gives HTTP requests and background workers the same service label.
func ConfigureLogger(service string) *slog.Logger {
	logger := slog.New(slog.NewJSONHandler(os.Stdout, nil)).With("service", service)
	if _, digest, ok := strings.Cut(os.Getenv("ZWEI_RELEASE_IMAGE"), "@sha256:"); ok && len(digest) == 64 {
		if _, err := hex.DecodeString(digest); err == nil {
			logger = logger.With("release", digest[:16])
		}
	}
	slog.SetDefault(logger)
	return logger
}

func WriteJSON(w http.ResponseWriter, status int, value any) {
	writeJSON(w, status, value)
}

func WithCORS(next http.Handler, allowedOrigins map[string]struct{}) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		origin := r.Header.Get("Origin")
		if _, allowed := allowedOrigins[origin]; allowed {
			w.Header().Set("Access-Control-Allow-Origin", origin)
			w.Header().Set("Vary", "Origin")
			w.Header().Set("Access-Control-Allow-Credentials", "true")
			w.Header().Set("Access-Control-Expose-Headers", "Retry-After, X-Request-ID")
			w.Header().Set("Access-Control-Allow-Headers", "Authorization, Content-Type")
			w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS")
		}
		if r.Method == http.MethodOptions {
			if _, allowed := allowedOrigins[origin]; allowed && origin != "" {
				w.Header().Set("Access-Control-Max-Age", "600")
			}
			if _, allowed := allowedOrigins[origin]; !allowed && origin != "" {
				http.Error(w, "origin not allowed", http.StatusForbidden)
				return
			}
			w.WriteHeader(http.StatusNoContent)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	if err := json.NewEncoder(w).Encode(value); err != nil {
		slog.Error("JSON response encoding failed")
	}
}
