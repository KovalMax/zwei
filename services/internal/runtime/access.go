package runtime

import (
	"bufio"
	"log/slog"
	"net"
	"net/http"
	"time"

	"github.com/google/uuid"
)

type accessWriter struct {
	http.ResponseWriter
	status  int
	failure string
	start   time.Time
	elapsed time.Duration
}

func (w *accessWriter) Unwrap() http.ResponseWriter { return w.ResponseWriter }

func (w *accessWriter) WriteHeader(code int) {
	w.ResponseWriter.WriteHeader(code)
	if w.status == 0 && (code >= 200 || code == http.StatusSwitchingProtocols) {
		w.status = code
	}
}

func (w *accessWriter) Write(p []byte) (int, error) {
	if w.status == 0 {
		w.status = http.StatusOK
	}
	n, err := w.ResponseWriter.Write(p)
	if err != nil {
		w.failure = "response_write"
	}
	return n, err
}

func (w *accessWriter) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	conn, rw, err := http.NewResponseController(w.ResponseWriter).Hijack()
	// Gorilla writes the handshake directly to the connection.
	w.failure = "upgrade_failed"
	return conn, rw, err
}

func WebSocketUpgraded(w http.ResponseWriter) {
	if a, ok := w.(*accessWriter); ok {
		a.status, a.failure, a.elapsed = http.StatusSwitchingProtocols, "", time.Since(a.start)
	}
}

func withAccessLog(logger *slog.Logger, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requestID := uuid.NewString()
		w.Header().Set("X-Request-ID", requestID)
		a := &accessWriter{ResponseWriter: w, start: time.Now()}
		defer func() {
			p := recover()
			if p != nil {
				a.failure = "panic"
			}
			if a.status == 0 && a.failure == "" {
				a.status = http.StatusOK
			}
			if a.elapsed == 0 {
				a.elapsed = time.Since(a.start)
			}
			level := slog.LevelInfo
			switch {
			case a.failure != "", a.status >= 500:
				level = slog.LevelError
			case a.status >= 400:
				level = slog.LevelWarn
			}
			if a.failure == "" && a.status >= 400 {
				a.failure = http.StatusText(a.status)
			}
			route := r.Pattern
			if route == "" {
				route = "unmatched"
			}
			method := r.Method
			switch method {
			case "GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS":
			default:
				method = "OTHER"
			}
			logger.Log(r.Context(), level, "http request", "method", method, "route", route, "status", a.status,
				"duration_ms", float64(a.elapsed)/float64(time.Millisecond), "failure", a.failure, "request_id", requestID)
			if p != nil {
				panic(http.ErrAbortHandler)
			}
		}()
		next.ServeHTTP(a, r)
	})
}
