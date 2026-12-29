package config

import "testing"

func TestLoadDefaultsTrustedProxyToLocalTraefikAddress(t *testing.T) {
	t.Setenv("JWT_SECRET", "0123456789abcdef0123456789abcdef")
	t.Setenv("PUSH_SUBSCRIPTION_ENCRYPTION_KEY_V1", "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f")
	t.Setenv("PUSH_SUBSCRIPTION_FINGERPRINT_KEY", "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f")
	t.Setenv("TRUSTED_PROXY_CIDRS", "")
	t.Setenv("VAPID_PUBLIC_KEY", "")

	config, err := Load()
	if err != nil {
		t.Fatalf("Load() error = %v", err)
	}
	if config.TrustedProxyCIDRs != "172.30.0.250/32" {
		t.Fatalf("TrustedProxyCIDRs = %q, want local Traefik address", config.TrustedProxyCIDRs)
	}
}

func TestLoadPushKeyringCurrentVersionAndOldKey(t *testing.T) {
	t.Setenv("JWT_SECRET", "0123456789abcdef0123456789abcdef")
	t.Setenv("PUSH_SUBSCRIPTION_ENCRYPTION_KEY_V1", "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f")
	t.Setenv("PUSH_SUBSCRIPTION_ENCRYPTION_KEY_V2", "101112131415161718191a1b1c1d1e1f000102030405060708090a0b0c0d0e0f")
	t.Setenv("PUSH_SUBSCRIPTION_FINGERPRINT_KEY", "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f")
	t.Setenv("PUSH_SUBSCRIPTION_ENCRYPTION_CURRENT_VERSION", "v2")
	cfg, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	if cfg.PushEncryptionCurrentVersion != "v2" || len(cfg.PushEncryptionKeys) != 2 || len(cfg.PushEncryptionKeys["v1"]) != 32 || len(cfg.PushEncryptionKeys["v2"]) != 32 {
		t.Fatalf("unexpected keyring config: %#v", cfg)
	}
}

func TestLoadRejectsCurrentVersionWithoutKey(t *testing.T) {
	t.Setenv("JWT_SECRET", "0123456789abcdef0123456789abcdef")
	t.Setenv("PUSH_SUBSCRIPTION_ENCRYPTION_KEY_V1", "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f")
	t.Setenv("PUSH_SUBSCRIPTION_ENCRYPTION_KEY_V2", "")
	t.Setenv("PUSH_SUBSCRIPTION_ENCRYPTION_CURRENT_VERSION", "v2")
	t.Setenv("PUSH_SUBSCRIPTION_FINGERPRINT_KEY", "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f")
	if _, err := Load(); err == nil {
		t.Fatal("accepted missing current key")
	}
}

func TestLoadRejectsV2RotationWithoutV1ReadKey(t *testing.T) {
	t.Setenv("JWT_SECRET", "0123456789abcdef0123456789abcdef")
	t.Setenv("PUSH_SUBSCRIPTION_ENCRYPTION_KEY_V1", "")
	t.Setenv("PUSH_SUBSCRIPTION_ENCRYPTION_KEY_V2", "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f")
	t.Setenv("PUSH_SUBSCRIPTION_ENCRYPTION_CURRENT_VERSION", "v2")
	t.Setenv("PUSH_SUBSCRIPTION_FINGERPRINT_KEY", "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f")
	if _, err := Load(); err == nil {
		t.Fatal("accepted v2 rotation without the v1 read key")
	}
}

func TestLoadRejectsMissingPushKeys(t *testing.T) {
	t.Setenv("JWT_SECRET", "0123456789abcdef0123456789abcdef")
	valid := "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f"
	for _, test := range []struct{ name, encryption, fingerprint string }{
		{name: "encryption", fingerprint: valid},
		{name: "fingerprint", encryption: valid},
	} {
		t.Run(test.name, func(t *testing.T) {
			t.Setenv("PUSH_SUBSCRIPTION_ENCRYPTION_KEY_V1", test.encryption)
			t.Setenv("PUSH_SUBSCRIPTION_FINGERPRINT_KEY", test.fingerprint)
			if _, err := Load(); err == nil {
				t.Fatal("Load() accepted absent push key")
			}
		})
	}
}

func TestLoadRejectsMalformedPushKeys(t *testing.T) {
	t.Setenv("JWT_SECRET", "0123456789abcdef0123456789abcdef")
	for _, test := range []struct{ name, encryption, fingerprint string }{
		{name: "encryption", encryption: "not-hex", fingerprint: "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f"},
		{name: "fingerprint", encryption: "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f", fingerprint: "01"},
	} {
		t.Run(test.name, func(t *testing.T) {
			t.Setenv("PUSH_SUBSCRIPTION_ENCRYPTION_KEY_V1", test.encryption)
			t.Setenv("PUSH_SUBSCRIPTION_FINGERPRINT_KEY", test.fingerprint)
			if _, err := Load(); err == nil {
				t.Fatal("Load() accepted malformed push key")
			}
		})
	}
}

func TestLoadRejectsMalformedVAPIDPublicKey(t *testing.T) {
	t.Setenv("JWT_SECRET", "0123456789abcdef0123456789abcdef")
	t.Setenv("PUSH_SUBSCRIPTION_ENCRYPTION_KEY_V1", "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f")
	t.Setenv("PUSH_SUBSCRIPTION_FINGERPRINT_KEY", "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f")
	t.Setenv("VAPID_PUBLIC_KEY", "not-a-vapid-key")
	if _, err := Load(); err == nil {
		t.Fatal("Load() accepted malformed VAPID public key")
	}
}

func TestLoadPreservesExplicitTrustedProxyCIDRs(t *testing.T) {
	t.Setenv("JWT_SECRET", "0123456789abcdef0123456789abcdef")
	t.Setenv("PUSH_SUBSCRIPTION_ENCRYPTION_KEY_V1", "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f")
	t.Setenv("PUSH_SUBSCRIPTION_FINGERPRINT_KEY", "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f")
	configured := "192.168.10.0/24,fd12:3456:789a::/48,127.0.0.1/32,::1/128"
	t.Setenv("TRUSTED_PROXY_CIDRS", configured)

	config, err := Load()
	if err != nil {
		t.Fatalf("Load() error = %v", err)
	}
	if config.TrustedProxyCIDRs != configured {
		t.Fatalf("TrustedProxyCIDRs = %q, want explicitly configured ranges", config.TrustedProxyCIDRs)
	}
}

func TestLoadAllowsGiphyAPIKeyToBeUnset(t *testing.T) {
	t.Setenv("JWT_SECRET", "0123456789abcdef0123456789abcdef")
	t.Setenv("PUSH_SUBSCRIPTION_ENCRYPTION_KEY_V1", "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f")
	t.Setenv("PUSH_SUBSCRIPTION_FINGERPRINT_KEY", "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f")
	t.Setenv("GIPHY_API_KEY", "")

	config, err := Load()
	if err != nil {
		t.Fatalf("Load() error = %v", err)
	}
	if config.GiphyAPIKey != "" {
		t.Fatalf("GiphyAPIKey = %q, want empty when feature key is unconfigured", config.GiphyAPIKey)
	}
}

func TestLoginOTPRequiresIndependentKeysAndSecureSMTP(t *testing.T) {
	t.Setenv("LOGIN_OTP_VALIDATORS_READY", "true")
	t.Setenv("JWT_SECRET", "0123456789abcdef0123456789abcdef")
	t.Setenv("PUSH_SUBSCRIPTION_ENCRYPTION_KEY_V1", "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f")
	t.Setenv("PUSH_SUBSCRIPTION_FINGERPRINT_KEY", "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f")
	t.Setenv("LOGIN_OTP_VERIFIER_KEY", "1111111111111111111111111111111111111111111111111111111111111111")
	t.Setenv("LOGIN_OTP_BUDGET_KEY", "")
	if _, err := Load(); err == nil {
		t.Fatal("accepted missing OTP key")
	}
	t.Setenv("LOGIN_OTP_BUDGET_KEY", "1111111111111111111111111111111111111111111111111111111111111111")
	if _, err := Load(); err == nil {
		t.Fatal("accepted reused OTP key")
	}
	t.Setenv("LOGIN_OTP_BUDGET_KEY", "2222222222222222222222222222222222222222222222222222222222222222")
	t.Setenv("LOGIN_OTP_LOCAL_MAILPIT", "false")
	t.Setenv("SMTP_USERNAME", "")
	t.Setenv("SMTP_PASSWORD", "")
	if _, err := Load(); err == nil {
		t.Fatal("accepted unauthenticated production SMTP")
	}
	t.Setenv("SMTP_HOST", "mailpit")
	t.Setenv("LOGIN_OTP_LOCAL_MAILPIT", "true")
	cfg, err := Load()
	if err != nil || len(cfg.OTPVerifierKey) != 32 || cfg.OTPChatOrigin != "https://chat.localhost" {
		t.Fatalf("local OTP config: %v", err)
	}
	t.Setenv("ACCESS_TOKEN_LIFETIME", "61m")
	if _, err := Load(); err == nil {
		t.Fatal("accepted access lifetime beyond fence horizon")
	}
	t.Setenv("ACCESS_TOKEN_LIFETIME", "15m")
	t.Setenv("SMTP_HOST", "remote.example.test")
	if _, err := Load(); err == nil {
		t.Fatal("accepted non-Mailpit exception")
	}
}

func TestLoginOTPRolloutGateDefaultsOffWithoutPasswordLockout(t *testing.T) {
	t.Setenv("AUTH_V3_ACTIVATION_READY", "")
	t.Setenv("JWT_SECRET", "0123456789abcdef0123456789abcdef")
	t.Setenv("PUSH_SUBSCRIPTION_ENCRYPTION_KEY_V1", "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f")
	t.Setenv("PUSH_SUBSCRIPTION_FINGERPRINT_KEY", "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f")
	t.Setenv("LOGIN_OTP_VERIFIER_KEY", "1111111111111111111111111111111111111111111111111111111111111111")
	t.Setenv("LOGIN_OTP_BUDGET_KEY", "2222222222222222222222222222222222222222222222222222222222222222")
	t.Setenv("LOGIN_OTP_VALIDATORS_READY", "")
	t.Setenv("LOGIN_OTP_LOCAL_MAILPIT", "")
	t.Setenv("SMTP_USERNAME", "")
	t.Setenv("SMTP_PASSWORD", "")
	cfg, err := Load()
	if err != nil || cfg.OTPValidatorsReady {
		t.Fatalf("rollout gate must default off: %v", err)
	}
	t.Setenv("LOGIN_OTP_LOCAL_MAILPIT", "true")
	t.Setenv("SMTP_HOST", "smtp.example.test")
	cfg, err = Load()
	if err != nil || cfg.OTPValidatorsReady {
		t.Fatalf("disabled OTP must not block password auth for non-Mailpit SMTP: %v", err)
	}
}
