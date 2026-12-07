package httptransport

import (
	"crypto/sha256"
	"net/http"
	"strings"

	"github.com/KovalMax/zwei/services/auth/internal/application"
	"github.com/KovalMax/zwei/services/internal/runtime"
)

// prepareIndependentCookies never selects an ambient head. Near capacity it
// may remove only observed, name-bound proofs absent from every session and
// head on the primary database. It fails closed when that cannot be established.
func (h *BrowserV2Handler) prepareIndependentCookies(w http.ResponseWriter, r *http.Request) ([]*http.Cookie, bool) {
	if independentCookieCapacityAvailable(r) {
		return nil, true
	}
	reader, ok := h.discovery.(application.BrowserRefreshReferenceReader)
	if !ok || reader == nil {
		browserCookieCapacityError(w)
		return nil, false
	}
	size, count := 0, 0
	occurrences := map[string]int{}
	for i, header := range r.Header.Values("Cookie") {
		if i > 0 {
			size += 2
		}
		size += len(header)
		if size > maxCookieHeaderBytes {
			browserCookieCapacityError(w)
			return nil, false
		}
		for _, part := range strings.Split(header, ";") {
			name, _, ok := strings.Cut(strings.TrimSpace(part), "=")
			name = strings.TrimSpace(name)
			if ok && strings.HasPrefix(name, uniqueRefreshPrefix) {
				count++
				occurrences[name]++
			}
		}
	}
	cookies, err := v2RefreshCandidateCookies(r)
	if err != nil || len(cookies) == 0 {
		browserCookieCapacityError(w)
		return nil, false
	}
	hashes := make([][]byte, 0, len(cookies))
	observed := make(map[[32]byte]bool, len(cookies))
	for _, cookie := range cookies {
		hash := sha256.Sum256([]byte(cookie.Value))
		observed[hash] = true
		hashes = append(hashes, append([]byte(nil), hash[:]...))
	}
	refs, err := reader.ReferencedBrowserRefreshHashes(r.Context(), hashes)
	if err != nil || len(refs) > len(hashes) {
		errorJSON(w, http.StatusServiceUnavailable, "browser cookie cleanup unavailable")
		return nil, false
	}
	referenced := make(map[[32]byte]bool, len(refs))
	for _, raw := range refs {
		if len(raw) != 32 {
			errorJSON(w, http.StatusServiceUnavailable, "browser cookie cleanup unavailable")
			return nil, false
		}
		var hash [32]byte
		copy(hash[:], raw)
		if !observed[hash] || referenced[hash] {
			errorJSON(w, http.StatusServiceUnavailable, "browser cookie cleanup unavailable")
			return nil, false
		}
		referenced[hash] = true
	}
	var cleanup []*http.Cookie
	for _, cookie := range cookies {
		hash := sha256.Sum256([]byte(cookie.Value))
		if referenced[hash] || occurrences[cookie.Name] != 1 {
			continue
		}
		cleanup = append(cleanup, cookie)
		count--
		size -= len(cookie.Name) + 1 + len(cookie.Value)
	}
	if count >= application.MaxV2RefreshCandidates || size > maxCookieHeaderBytes-independentCookieHeadroom {
		browserCookieCapacityError(w)
		return nil, false
	}
	return cleanup, true
}

func browserCookieCapacityError(w http.ResponseWriter) {
	runtime.WriteJSON(w, http.StatusRequestHeaderFieldsTooLarge, struct {
		Error  string `json:"error"`
		Reason string `json:"reason"`
	}{"browser cookie capacity reached", "browser_cookie_capacity"})
}

func clearUnusedObservedCookies(w http.ResponseWriter, cookies []*http.Cookie) {
	for _, cookie := range cookies {
		writeRefreshCookie(w, cookie.Name, "", -1)
	}
}
