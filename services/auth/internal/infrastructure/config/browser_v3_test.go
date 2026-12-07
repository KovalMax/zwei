package config

import (
	"strings"
	"testing"
)

func TestBrowserV3CookieConfig(t *testing.T) {
	keyHex := strings.Repeat("12", 32)
	valid := "https://auth.localhost=https://chat.localhost,https://kyc.localhost:8443=https://kyc.localhost:8443"
	key, bindings, err := browserV3CookieConfig(keyHex, valid)
	if err != nil || key[0] != 0x12 || len(bindings) != 2 || bindings["auth.localhost"] != "https://chat.localhost" ||
		bindings["kyc.localhost:8443"] != "https://kyc.localhost:8443" {
		t.Fatal("configured key and exact authority bindings were not loaded")
	}
	if key, bindings, err := browserV3CookieConfig("", ""); err != nil || key != [32]byte{} || len(bindings) != 0 {
		t.Fatal("absent v3 configuration must leave the ledger disabled")
	}
	for _, invalid := range []struct{ key, pair string }{
		{keyHex, ""}, {"", valid}, {strings.Repeat("00", 32), valid}, {strings.Repeat("gg", 32), valid},
		{keyHex, "https://auth.localhost=https://chat.localhost/"},
		{keyHex, "http://auth.localhost=https://chat.localhost"},
		{keyHex, "https://user@auth.localhost=https://chat.localhost"},
		{keyHex, "https://auth.localhost=https://chat.localhost?"},
		{keyHex, "https://auth.localhost:443=https://chat.localhost"},
		{keyHex, "https://auth.localhost=https://chat.localhost,https://auth.localhost:8443=https://chat.localhost"},
		{keyHex, "https://auth.localhost=https://CHAT.localhost"},
	} {
		if _, _, err := browserV3CookieConfig(invalid.key, invalid.pair); err == nil {
			t.Errorf("accepted invalid v3 config binding %q", invalid.pair)
		}
	}
}

func TestPositiveIntEnvRejectsUnboundedOrInvalidCapacity(t *testing.T) {
	for _, raw := range []string{"0", "-1", "invalid"} {
		t.Setenv("AUTH_TEST_LIMIT", raw)
		if _, err := positiveIntEnv("AUTH_TEST_LIMIT", 4); err == nil {
			t.Errorf("accepted invalid capacity %q", raw)
		}
	}
	t.Setenv("AUTH_TEST_LIMIT", "")
	if got, err := positiveIntEnv("AUTH_TEST_LIMIT", 4); err != nil || got != 4 {
		t.Fatalf("default capacity = %d, %v", got, err)
	}
	for _, tc := range []struct {
		name string
		want int
	}{{"AUTH_V3_COOKIE_PROVISIONAL_LIMIT", 10000}, {"AUTH_V3_COOKIE_CONFIRMED_LIMIT", 10000}, {"AUTH_V3_COOKIE_RESERVATION_LIMIT", 10000000}} {
		t.Setenv(tc.name, "")
		if got, err := positiveIntEnv(tc.name, tc.want); err != nil || got != tc.want {
			t.Errorf("%s suggested default = %d, %v; want %d", tc.name, got, err, tc.want)
		}
	}
}
