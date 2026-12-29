package runtime

import (
	"bytes"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gorilla/websocket"
)

func TestAccessLog(t *testing.T) {
	for _, tc := range []struct {
		status int
		level  string
	}{{200, "INFO"}, {204, "INFO"}, {403, "WARN"}, {503, "ERROR"}} {
		var buf bytes.Buffer
		mux := http.NewServeMux()
		mux.HandleFunc("GET /items/{id}", func(w http.ResponseWriter, r *http.Request) {
			if tc.status != 200 {
				w.WriteHeader(tc.status)
			}
		})
		r := httptest.NewRequest("GET", "/items/secret?ticket=secret", nil)
		r.Header.Set("Authorization", "secret")
		w := httptest.NewRecorder()
		withAccessLog(slog.New(slog.NewJSONHandler(&buf, nil)), mux).ServeHTTP(w, r)
		var event map[string]any
		if json.Unmarshal(buf.Bytes(), &event) != nil || bytes.Contains(buf.Bytes(), []byte("secret")) ||
			event["route"] != "GET /items/{id}" || event["level"] != tc.level || event["status"] != float64(tc.status) || event["duration_ms"] == nil || w.Code != tc.status ||
			w.Header().Get("X-Request-ID") == "" || event["request_id"] != w.Header().Get("X-Request-ID") {
			t.Fatalf("status %d: %s", w.Code, buf.String())
		}
	}
}

func TestUpgradeAccessLog(t *testing.T) {
	var buf bytes.Buffer
	mux := http.NewServeMux()
	mux.HandleFunc("GET /ws", func(w http.ResponseWriter, r *http.Request) {
		var upgrader websocket.Upgrader
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			t.Error(err)
			return
		}
		WebSocketUpgraded(w)
		conn.Close()
	})
	done := make(chan struct{})
	handler := withAccessLog(slog.New(slog.NewJSONHandler(&buf, nil)), mux)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer close(done)
		handler.ServeHTTP(w, r)
	}))
	defer server.Close()
	conn, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(server.URL, "http")+"/ws?ticket=secret", nil)
	if err != nil {
		t.Fatal(err)
	}
	conn.Close()
	<-done
	if !strings.Contains(buf.String(), `"status":101`) || strings.Contains(buf.String(), "secret") {
		t.Fatal(buf.String())
	}
}

func TestAbortedRequestDoesNotLogSecretsOrSuccess(t *testing.T) {
	var buf bytes.Buffer
	handler := withAccessLog(slog.New(slog.NewJSONHandler(&buf, nil)), http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		panic("secret")
	}))
	defer func() {
		if recover() != http.ErrAbortHandler || !strings.Contains(buf.String(), `"level":"ERROR"`) ||
			!strings.Contains(buf.String(), `"status":0`) || strings.Contains(buf.String(), "secret") {
			t.Fatal(buf.String())
		}
	}()
	handler.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest("GET", "/secret", nil))
}
