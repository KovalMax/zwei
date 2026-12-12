package httptransport

import (
	"crypto/sha256"
	"encoding/base64"
	"net/http"
	"strings"
	"time"

	"github.com/KovalMax/zwei/services/auth/internal/application"
)

const (
	browserV3ProvisionalPrefix = "__Host-zwei_v3_scope_p_"
	browserV3ConfirmedPrefix   = "__Host-zwei_v3_scope_c_"
	browserV3ProofPrefix       = application.BrowserV3RefreshPrefix
	browserV3ReceiptPrefix     = "__Host-zwei_v3_delete_"
	browserV3ScopeMaxAge       = 400 * 24 * 60 * 60
	browserV3ReceiptMaxAge     = 24 * 60 * 60
	browserV3ReceiptLimit      = 8
	browserV3ProofNameLen      = len(browserV3ProofPrefix) + 32
)

var browserV3Encoding = base64.RawURLEncoding.Strict()

type browserV3CookieJar struct {
	values   map[string]string
	snapshot application.BrowserCookieSnapshot
}

func parseBrowserV3Cookies(r *http.Request) (browserV3CookieJar, error) {
	headers := r.Header.Values("Cookie")
	// Budget separators across split Cookie fields too. Bound the total
	// number of name/value pairs before invoking the stdlib cookie parser.
	bytes, pairs := 0, 0
	for _, line := range headers {
		if line == "" || len(line) > maxCookieHeaderBytes-bytes {
			return browserV3CookieJar{}, application.ErrInvalidInput
		}
		bytes += len(line) + 2
		pairs += strings.Count(line, ";") + 1
		if bytes > maxCookieHeaderBytes || pairs > application.MaxBrowserSnapshotCookies {
			return browserV3CookieJar{}, application.ErrInvalidInput
		}
	}
	names := make([]string, 0, pairs)
	values := make(map[string]string, pairs)
	for _, line := range headers {
		cookies, err := http.ParseCookie(line)
		if err != nil || len(cookies) != strings.Count(line, ";")+1 {
			return browserV3CookieJar{}, application.ErrInvalidInput
		}
		for _, cookie := range cookies {
			if _, duplicate := values[cookie.Name]; duplicate {
				return browserV3CookieJar{}, application.ErrInvalidInput
			}
			names = append(names, cookie.Name)
			values[cookie.Name] = cookie.Value
		}
	}
	snapshot, err := application.NewBrowserCookieSnapshot(names)
	return browserV3CookieJar{values: values, snapshot: snapshot}, err
}

func (jar browserV3CookieJar) contains(name string) bool { return jar.snapshot.Contains(name) }

func (jar browserV3CookieJar) hasPriorScopeEvidence() bool {
	for name := range jar.values {
		if strings.HasPrefix(name, browserV3ProofPrefix) || strings.HasPrefix(name, browserV3ReceiptPrefix) {
			return true
		}
	}
	return false
}

func (jar browserV3CookieJar) hasConfirmedScopeOtherThan(selector string) bool {
	for name := range jar.values {
		if strings.HasPrefix(name, browserV3ConfirmedPrefix) && name != browserV3ConfirmedPrefix+selector {
			return true
		}
	}
	return false
}

func (jar browserV3CookieJar) confirmedScopeSelectors() ([]string, bool) {
	var selectors []string
	for name := range jar.values {
		if !strings.HasPrefix(name, browserV3ConfirmedPrefix) {
			continue
		}
		selector := strings.TrimPrefix(name, browserV3ConfirmedPrefix)
		if id, valid := browserV3UUID(selector); !valid || id.String() != selector {
			return nil, false
		}
		selectors = append(selectors, selector)
	}
	return selectors, true
}

func (jar browserV3CookieJar) hasProvisionalScopeOtherThan(selector string) bool {
	for name := range jar.values {
		if strings.HasPrefix(name, browserV3ProvisionalPrefix) && name != browserV3ProvisionalPrefix+selector {
			return true
		}
	}
	return false
}

func encodeBrowserV3Scope(scope application.BrowserCookieScope) string {
	return scope.ID.String() + "." + browserV3Encoding.EncodeToString(scope.Secret[:])
}

func (jar browserV3CookieJar) scope(authority, selector string, prefix string) (application.BrowserCookieScope, error) {
	if jar.hasConfirmedScopeOtherThan(selector) {
		return application.BrowserCookieScope{}, application.ErrBrowserCookieReservation
	}
	return jar.exactScope(authority, selector, prefix)
}

func (jar browserV3CookieJar) exactScope(authority, selector string, prefix string) (application.BrowserCookieScope, error) {
	id, ok := browserV3UUID(selector)
	if !ok {
		return application.BrowserCookieScope{}, application.ErrInvalidInput
	}
	cookieID, secret, found := strings.Cut(jar.values[prefix+selector], ".")
	key, valid := parseBrowserV3Key(secret)
	if !found || cookieID != selector || !valid {
		return application.BrowserCookieScope{}, application.ErrBrowserCookieScope
	}
	return application.BrowserCookieScope{ID: id, Secret: key, Authority: authority, Epoch: application.BrowserCookieScopeEpoch}, nil
}

func parseBrowserV3Key(value string) ([32]byte, bool) {
	var key [32]byte
	if len(value) != browserV3Encoding.EncodedLen(len(key)) {
		return key, false
	}
	n, err := browserV3Encoding.Decode(key[:], []byte(value))
	return key, err == nil && n == len(key) && key != [32]byte{}
}

func browserV3ReceiptName(scope, proofName string) string {
	return browserV3ReceiptPrefix + scope + "_" + strings.TrimPrefix(proofName, browserV3ProofPrefix)
}

func (jar browserV3CookieJar) canWriteReceipt(scope, name string) bool {
	if jar.contains(name) {
		return true
	}
	count := 0
	for name := range jar.values {
		if strings.HasPrefix(name, browserV3ReceiptPrefix+scope+"_") {
			count++
		}
	}
	return count < browserV3ReceiptLimit
}

// withoutBrowserV3Cookies keeps the root-scoped __Host- cookies inside the
// v3 transport boundary. Other auth routes still receive their own cookies,
// such as the legacy refresh cookie, but never v3 proofs or scope credentials.
func withoutBrowserV3Cookies(r *http.Request) *http.Request {
	headers := r.Header.Values("Cookie")
	if len(headers) == 0 {
		return r
	}

	var retained []string
	removed := false
	for _, header := range headers {
		cookies, err := http.ParseCookie(header)
		if err != nil {
			// A malformed Cookie header must not become a way to bypass the
			// v3-cookie boundary. Fail closed for cookie-based auth on this
			// unrelated route; bearer-authenticated requests remain unaffected.
			return requestWithoutCookies(r)
		}
		for _, cookie := range cookies {
			if isBrowserV3CookieName(cookie.Name) {
				removed = true
				continue
			}
			retained = append(retained, cookie.String())
		}
	}
	if !removed {
		return r
	}

	filtered := r.Clone(r.Context())
	filtered.Header = r.Header.Clone()
	filtered.Header.Del("Cookie")
	if len(retained) > 0 {
		filtered.Header.Set("Cookie", strings.Join(retained, "; "))
	}
	return filtered
}

func requestWithoutCookies(r *http.Request) *http.Request {
	filtered := r.Clone(r.Context())
	filtered.Header = r.Header.Clone()
	filtered.Header.Del("Cookie")
	return filtered
}

func isBrowserV3CookieName(name string) bool {
	return strings.HasPrefix(name, browserV3ProvisionalPrefix) ||
		strings.HasPrefix(name, browserV3ConfirmedPrefix) ||
		strings.HasPrefix(name, browserV3ProofPrefix) ||
		strings.HasPrefix(name, browserV3ReceiptPrefix)
}

func validBrowserV3ProofName(name string) bool {
	if len(name) != browserV3ProofNameLen || !strings.HasPrefix(name, browserV3ProofPrefix) {
		return false
	}
	suffix := name[len(browserV3ProofPrefix):]
	return strings.IndexFunc(suffix, func(c rune) bool {
		return !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f')
	}) < 0
}

func (jar browserV3CookieJar) proof(name string) (application.BrowserCookieProof, error) {
	if !validBrowserV3ProofName(name) {
		return application.BrowserCookieProof{}, application.ErrInvalidInput
	}
	value := jar.values[name]
	if _, ok := parseBrowserV3Key(value); !ok {
		return application.BrowserCookieProof{}, application.ErrBrowserCookieReservation
	}
	proof := application.BrowserV3RefreshProof(sha256.Sum256([]byte(value)))
	if name != proof.Name {
		return application.BrowserCookieProof{}, application.ErrBrowserCookieReservation
	}
	return proof, nil
}

func writeBrowserV3Cookie(w http.ResponseWriter, name, value string, maxAge int) {
	writeBrowserV3CookieExpiry(w, name, value, maxAge, time.Time{})
}

func writeBrowserV3CookieExpiry(w http.ResponseWriter, name, value string, maxAge int, expires time.Time) {
	// __Host- requires Secure, no Domain, and Path=/. All v3 proofs and
	// receipts have this exact scope so retirement sees the same cookie jar.
	http.SetCookie(w, &http.Cookie{
		Name: name, Value: value, Path: "/", MaxAge: maxAge, Expires: expires,
		HttpOnly: true, Secure: true, SameSite: http.SameSiteNoneMode,
	})
}
