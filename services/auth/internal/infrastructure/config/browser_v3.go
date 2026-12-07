package config

import (
	"encoding/hex"
	"errors"
	"net/url"
	"strconv"
	"strings"
)

// browserV3CookieConfig loads an optional dedicated shared key and exact
// authority-to-origin bindings. The active database epoch is a separate gate.
func browserV3CookieConfig(rawKey, rawBindings string) ([32]byte, map[string]string, error) {
	var key [32]byte
	if rawKey == "" && rawBindings == "" {
		return key, nil, nil
	}
	if len(rawKey) != 64 {
		return key, nil, errors.New("AUTH_V3_COOKIE_BOOTSTRAP_KEY must be a nonzero 32-byte hex key")
	}
	if _, err := hex.Decode(key[:], []byte(rawKey)); err != nil || key == [32]byte{} {
		return [32]byte{}, nil, errors.New("AUTH_V3_COOKIE_BOOTSTRAP_KEY must be a nonzero 32-byte hex key")
	}
	bindings, hosts := map[string]string{}, map[string]bool{}
	for pair := range strings.SplitSeq(rawBindings, ",") {
		target, source, found := strings.Cut(pair, "=")
		authority, host, targetValid := browserV3HTTPSOrigin(target)
		_, _, sourceValid := browserV3HTTPSOrigin(source)
		if !found || !targetValid || !sourceValid || hosts[host] {
			return [32]byte{}, nil, errors.New("AUTH_V3_COOKIE_BINDINGS requires unique HTTPS cookie hosts with exact origin pairs")
		}
		hosts[host] = true // Cookies ignore ports; never share a browser jar across two bindings.
		bindings[authority] = source
	}
	return key, bindings, nil
}

func browserV3HTTPSOrigin(raw string) (authority, hostname string, valid bool) {
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" || raw != "https://"+u.Host || len(u.Host) > 253 {
		return "", "", false
	}
	host, port, hasPort := strings.Cut(u.Host, ":")
	if hasPort {
		n, err := strconv.Atoi(port)
		if err != nil || n <= 0 || n > 65535 || n == 443 || strconv.Itoa(n) != port {
			return "", "", false
		}
	}
	for label := range strings.SplitSeq(host, ".") {
		if len(label) == 0 || len(label) > 63 || label[0] == '-' || label[len(label)-1] == '-' ||
			strings.IndexFunc(label, func(c rune) bool {
				return !(c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '-')
			}) != -1 {
			return "", "", false
		}
	}
	return u.Host, host, true
}
