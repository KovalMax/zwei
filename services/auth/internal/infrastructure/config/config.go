package config

import (
	"bytes"
	"encoding/hex"
	"errors"
	"fmt"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/KovalMax/zwei/services/shared/pushcrypto"
)

type Config struct {
	DatabaseURL                  string
	JWTSecret                    []byte
	GiphyAPIKey                  string
	AccessLifetime               time.Duration
	RefreshLifetime              time.Duration
	Port                         string
	SMTPHost                     string
	SMTPPort                     string
	SMTPFrom                     string
	SMTPUsername                 string
	SMTPPassword                 string
	ActivationURL                string
	InvitationURL                string
	AdminAllowedIPs              string
	TrustedProxyCIDRs            string
	PushEncryptionKey            []byte
	PushEncryptionKeys           map[string][]byte
	PushEncryptionCurrentVersion string
	PushFingerprintKey           []byte
	VAPIDPublicKey               string
	VAPIDKeyID                   string
	OTPVerifierKey, OTPBudgetKey []byte
	OTPChatOrigin                string
	OTPLocalMailpit              bool
	OTPValidatorsReady           bool
	BrowserV3CookieBootstrapKey  [32]byte
	BrowserV3CookieBindings      map[string]string
	BrowserV3ActivationReady     bool
	BrowserV3ProvisionalLimit    int
	BrowserV3ConfirmedLimit      int
	BrowserV3ReservationLimit    int
}

func Load() (Config, error) {
	secret := os.Getenv("JWT_SECRET")
	if len(secret) < 32 {
		return Config{}, errors.New("JWT_SECRET must contain at least 32 bytes")
	}
	access, err := durationEnv("ACCESS_TOKEN_LIFETIME", 15*time.Minute)
	if err != nil {
		return Config{}, err
	}
	refresh, err := durationEnv("REFRESH_TOKEN_LIFETIME", 30*24*time.Hour)
	if err != nil {
		return Config{}, err
	}
	keys := map[string][]byte{}
	for version, name := range map[string]string{"v1": "PUSH_SUBSCRIPTION_ENCRYPTION_KEY_V1", "v2": "PUSH_SUBSCRIPTION_ENCRYPTION_KEY_V2"} {
		value := os.Getenv(name)
		if value == "" {
			continue
		}
		key, decodeErr := hex.DecodeString(value)
		if decodeErr != nil || len(key) != 32 {
			return Config{}, fmt.Errorf("%s must be 32 bytes encoded as hex", name)
		}
		keys[version] = key
	}
	currentVersion := getenv("PUSH_SUBSCRIPTION_ENCRYPTION_CURRENT_VERSION", "v1")
	if _, ok := keys[currentVersion]; !ok || (currentVersion != "v1" && currentVersion != "v2") {
		return Config{}, errors.New("current push encryption version must name a configured v1 or v2 key")
	}
	if currentVersion == "v2" && len(keys["v1"]) != 32 {
		return Config{}, errors.New("v2 rotation requires retaining PUSH_SUBSCRIPTION_ENCRYPTION_KEY_V1 for old rows")
	}
	fingerprintKey, err := hex.DecodeString(os.Getenv("PUSH_SUBSCRIPTION_FINGERPRINT_KEY"))
	if err != nil || len(fingerprintKey) < 32 {
		return Config{}, errors.New("PUSH_SUBSCRIPTION_FINGERPRINT_KEY must be at least 32 bytes encoded as hex")
	}
	vapidPublicKey := os.Getenv("VAPID_PUBLIC_KEY")
	vapidKeyID := ""
	if vapidPublicKey != "" {
		vapidKeyID, err = pushcrypto.VAPIDFingerprint(vapidPublicKey)
		if err != nil {
			return Config{}, err
		}
	}
	var otpVerifier, otpBudget []byte
	verifierValue, budgetValue := os.Getenv("LOGIN_OTP_VERIFIER_KEY"), os.Getenv("LOGIN_OTP_BUDGET_KEY")
	if verifierValue != "" || budgetValue != "" {
		otpVerifier, err = hex.DecodeString(verifierValue)
		if err != nil || len(otpVerifier) != 32 {
			return Config{}, errors.New("LOGIN_OTP_VERIFIER_KEY must be 32 bytes encoded as hex")
		}
		otpBudget, err = hex.DecodeString(budgetValue)
		if err != nil || len(otpBudget) != 32 || string(otpBudget) == string(otpVerifier) {
			return Config{}, errors.New("LOGIN_OTP_BUDGET_KEY must be an independent 32-byte hex key")
		}
	}
	activationURL := getenv("ACTIVATION_URL", "https://chat.localhost/activate")
	otpOrigin := ""
	if len(otpVerifier) != 0 {
		originURL, err := url.Parse(activationURL)
		if err != nil || originURL.Scheme != "https" || originURL.Host == "" || originURL.User != nil || strings.HasPrefix(strings.ToLower(originURL.Hostname()), "kyc.") {
			return Config{}, errors.New("ACTIVATION_URL must identify an HTTPS chat origin")
		}
		otpOrigin = originURL.Scheme + "://" + originURL.Host
	}
	localMailpit := os.Getenv("LOGIN_OTP_LOCAL_MAILPIT") == "true"
	if value := os.Getenv("LOGIN_OTP_LOCAL_MAILPIT"); value != "" && value != "true" && value != "false" {
		return Config{}, errors.New("LOGIN_OTP_LOCAL_MAILPIT must be true or false")
	}
	readyValue := os.Getenv("LOGIN_OTP_VALIDATORS_READY")
	if readyValue != "" && readyValue != "true" && readyValue != "false" {
		return Config{}, errors.New("LOGIN_OTP_VALIDATORS_READY must be true or false")
	}
	validatorsReady := readyValue == "true"
	if validatorsReady && len(otpVerifier) != 0 && localMailpit && getenv("SMTP_HOST", "mailpit") != "mailpit" {
		return Config{}, errors.New("local login relay must be mailpit")
	}
	if validatorsReady && len(otpVerifier) != 0 && !localMailpit && (os.Getenv("SMTP_USERNAME") == "" || os.Getenv("SMTP_PASSWORD") == "") {
		return Config{}, errors.New("login SMTP requires authentication")
	}
	if validatorsReady && len(otpVerifier) != 0 && (access <= 0 || access > time.Hour || refresh <= 0) {
		return Config{}, errors.New("OTP requires positive token lifetimes and an access lifetime at most one hour")
	}
	bootstrapKey, cookieBindings, err := browserV3CookieConfig(os.Getenv("AUTH_V3_COOKIE_BOOTSTRAP_KEY"), os.Getenv("AUTH_V3_COOKIE_BINDINGS"))
	if err != nil {
		return Config{}, err
	}
	if len(cookieBindings) != 0 {
		otherKeys := [][]byte{[]byte(secret), otpVerifier, otpBudget, fingerprintKey, keys["v1"], keys["v2"]}
		for _, other := range otherKeys {
			if bytes.Equal(other, bootstrapKey[:]) {
				return Config{}, errors.New("AUTH_V3_COOKIE_BOOTSTRAP_KEY must be independent of other configured keys")
			}
		}
	}
	v3Ready := os.Getenv("AUTH_V3_ACTIVATION_READY")
	if v3Ready != "" && v3Ready != "false" && v3Ready != "true" {
		return Config{}, errors.New("AUTH_V3_ACTIVATION_READY must be true or false")
	}
	if v3Ready == "true" {
		provisional, e1 := positiveIntEnv("AUTH_V3_COOKIE_PROVISIONAL_LIMIT", 10000)
		confirmed, e2 := positiveIntEnv("AUTH_V3_COOKIE_CONFIRMED_LIMIT", 10000)
		reservations, e3 := positiveIntEnv("AUTH_V3_COOKIE_RESERVATION_LIMIT", 10000000)
		if e1 != nil || e2 != nil || e3 != nil {
			return Config{}, errors.New("v3 activation readiness requires positive cookie ledger capacity limits")
		}
		if len(cookieBindings) == 0 || !validatorsReady || len(otpVerifier) == 0 || access < time.Second || refresh < time.Second {
			return Config{}, errors.New("v3 activation readiness requires cookie bindings, OTP validators, and positive token lifetimes")
		}
		bound := false
		for _, origin := range cookieBindings {
			bound = bound || origin == otpOrigin
		}
		if !bound {
			return Config{}, errors.New("v3 activation readiness requires a binding for the OTP chat origin")
		}
		return Config{
			DatabaseURL:                  getenv("DATABASE_URL", "postgres://messenger_user:user-password@database:5432/messenger?sslmode=disable"),
			JWTSecret:                    []byte(secret),
			GiphyAPIKey:                  os.Getenv("GIPHY_API_KEY"),
			AccessLifetime:               access,
			RefreshLifetime:              refresh,
			Port:                         getenv("AUTH_PORT", "8081"),
			SMTPHost:                     getenv("SMTP_HOST", "mailpit"),
			SMTPPort:                     getenv("SMTP_PORT", "1025"),
			SMTPFrom:                     getenv("SMTP_FROM", "noreply@chat.localhost"),
			SMTPUsername:                 os.Getenv("SMTP_USERNAME"),
			SMTPPassword:                 os.Getenv("SMTP_PASSWORD"),
			ActivationURL:                activationURL,
			InvitationURL:                getenv("INVITATION_URL", "https://chat.localhost/sign-up"),
			AdminAllowedIPs:              getenv("ADMIN_ALLOWED_IPS", "172.16.0.0/12,127.0.0.1/32,::1/128"),
			TrustedProxyCIDRs:            getenv("TRUSTED_PROXY_CIDRS", "172.30.0.250/32"),
			PushEncryptionKey:            keys[currentVersion],
			PushEncryptionKeys:           keys,
			PushEncryptionCurrentVersion: currentVersion,
			PushFingerprintKey:           fingerprintKey,
			VAPIDPublicKey:               vapidPublicKey,
			VAPIDKeyID:                   vapidKeyID,
			OTPVerifierKey:               otpVerifier,
			OTPBudgetKey:                 otpBudget,
			OTPChatOrigin:                otpOrigin,
			OTPLocalMailpit:              localMailpit,
			OTPValidatorsReady:           validatorsReady,
			BrowserV3CookieBootstrapKey:  bootstrapKey,
			BrowserV3CookieBindings:      cookieBindings,
			BrowserV3ActivationReady:     true,
			BrowserV3ProvisionalLimit:    provisional,
			BrowserV3ConfirmedLimit:      confirmed,
			BrowserV3ReservationLimit:    reservations,
		}, nil
	}
	return Config{
		DatabaseURL:                  getenv("DATABASE_URL", "postgres://messenger_user:user-password@database:5432/messenger?sslmode=disable"),
		JWTSecret:                    []byte(secret),
		GiphyAPIKey:                  os.Getenv("GIPHY_API_KEY"),
		AccessLifetime:               access,
		RefreshLifetime:              refresh,
		Port:                         getenv("AUTH_PORT", "8081"),
		SMTPHost:                     getenv("SMTP_HOST", "mailpit"),
		SMTPPort:                     getenv("SMTP_PORT", "1025"),
		SMTPFrom:                     getenv("SMTP_FROM", "noreply@chat.localhost"),
		SMTPUsername:                 os.Getenv("SMTP_USERNAME"),
		SMTPPassword:                 os.Getenv("SMTP_PASSWORD"),
		ActivationURL:                activationURL,
		InvitationURL:                getenv("INVITATION_URL", "https://chat.localhost/sign-up"),
		AdminAllowedIPs:              getenv("ADMIN_ALLOWED_IPS", "172.16.0.0/12,127.0.0.1/32,::1/128"),
		TrustedProxyCIDRs:            getenv("TRUSTED_PROXY_CIDRS", "172.30.0.250/32"),
		PushEncryptionKey:            keys[currentVersion],
		PushEncryptionKeys:           keys,
		PushEncryptionCurrentVersion: currentVersion,
		PushFingerprintKey:           fingerprintKey,
		VAPIDPublicKey:               vapidPublicKey,
		VAPIDKeyID:                   vapidKeyID,
		OTPVerifierKey:               otpVerifier,
		OTPBudgetKey:                 otpBudget,
		OTPChatOrigin:                otpOrigin,
		OTPLocalMailpit:              localMailpit,
		OTPValidatorsReady:           validatorsReady,
		BrowserV3CookieBootstrapKey:  bootstrapKey,
		BrowserV3CookieBindings:      cookieBindings,
		BrowserV3ActivationReady:     v3Ready == "true",
		BrowserV3ProvisionalLimit:    intEnvOrDefault("AUTH_V3_COOKIE_PROVISIONAL_LIMIT", 10000),
		BrowserV3ConfirmedLimit:      intEnvOrDefault("AUTH_V3_COOKIE_CONFIRMED_LIMIT", 10000),
		BrowserV3ReservationLimit:    intEnvOrDefault("AUTH_V3_COOKIE_RESERVATION_LIMIT", 10000000),
	}, nil
}

func positiveIntEnv(key string, fallback int) (int, error) {
	raw := getenv(key, strconv.Itoa(fallback))
	value, err := strconv.Atoi(raw)
	if err != nil || value <= 0 {
		return 0, fmt.Errorf("%s must be a positive integer", key)
	}
	return value, nil
}

func intEnvOrDefault(key string, fallback int) int {
	value, _ := positiveIntEnv(key, fallback)
	return value
}

func getenv(key, fallback string) string {
	if value := os.Getenv(key); value != "" {
		return value
	}
	return fallback
}

func durationEnv(key string, fallback time.Duration) (time.Duration, error) {
	value := getenv(key, fallback.String())
	parsed, err := time.ParseDuration(value)
	if err != nil {
		return 0, fmt.Errorf("%s: %w", key, err)
	}
	return parsed, nil
}
