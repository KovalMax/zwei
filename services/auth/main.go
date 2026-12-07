package main

import (
	"bufio"
	"context"
	"errors"
	"flag"
	"fmt"
	"net/http"
	"os"
	"strings"
	"syscall"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"golang.org/x/term"

	"github.com/KovalMax/zwei/services/auth/internal/application"
	"github.com/KovalMax/zwei/services/auth/internal/infrastructure/config"
	"github.com/KovalMax/zwei/services/auth/internal/infrastructure/email"
	"github.com/KovalMax/zwei/services/auth/internal/infrastructure/otp"
	"github.com/KovalMax/zwei/services/auth/internal/infrastructure/password"
	"github.com/KovalMax/zwei/services/auth/internal/infrastructure/token"
	"github.com/KovalMax/zwei/services/auth/internal/persistence/postgres"
	httptransport "github.com/KovalMax/zwei/services/auth/internal/transport/http"
	"github.com/KovalMax/zwei/services/internal/runtime"
	sharedauth "github.com/KovalMax/zwei/services/shared/auth"
	"github.com/KovalMax/zwei/services/shared/pushcrypto"
)

func main() {
	if len(os.Args) > 1 && os.Args[1] == "healthcheck" {
		if err := runtime.RunHealthcheck(getenv("AUTH_PORT", "8081")); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	}
	ctx, cancel := runtime.SignalContext()
	defer cancel()
	cfg, err := config.Load()
	if err != nil {
		panic(err)
	}
	db, err := pgxpool.New(ctx, cfg.DatabaseURL)
	if err != nil {
		panic(err)
	}
	defer db.Close()
	if err := db.Ping(ctx); err != nil {
		panic(err)
	}
	pushCodec, err := pushcrypto.NewKeyring(cfg.PushEncryptionKeys, cfg.PushEncryptionCurrentVersion, cfg.PushFingerprintKey)
	if err != nil {
		panic(err)
	}
	repository := postgres.NewRepository(db, pushCodec, cfg.VAPIDKeyID)
	if cfg.BrowserV3ActivationReady {
		if err := repository.ConfigureBrowserCookieAdmission(ctx, cfg.BrowserV3ProvisionalLimit, cfg.BrowserV3ConfirmedLimit, cfg.BrowserV3ReservationLimit); err != nil {
			panic(err)
		}
	}
	repository.ConfigureOTPAccessLifetime(cfg.AccessLifetime)
	passwords := password.NewBcryptHasher()
	if len(os.Args) > 1 && os.Args[1] == "admin" {
		if len(os.Args) > 2 && os.Args[2] == "cutover-browser-v3" {
			origins, err := runtime.ParseOrigins(getenv("ALLOWED_ORIGINS", "https://chat.localhost"))
			if err != nil {
				panic(err)
			}
			if err := validateBrowserV3Bindings(cfg, origins); err != nil {
				panic(err)
			}
			if err := runBrowserV3Cutover(ctx, repository, cfg.BrowserV3ActivationReady && os.Getenv("DATABASE_URL") != "", os.Args[3:]); err != nil {
				panic(err)
			}
			return
		}
		if err := runAdminCommand(ctx, repository, passwords, os.Args[2:]); err != nil {
			panic(err)
		}
		return
	}
	if err := repository.EnsurePushFingerprintKeyIdentity(ctx); err != nil {
		panic(err)
	}
	issuer := token.NewJWTIssuer(cfg.JWTSecret)
	authService := application.NewService(repository, passwords, issuer, cfg.AccessLifetime, cfg.RefreshLifetime)
	emailSender := email.NewSMTP(cfg.SMTPHost, cfg.SMTPPort, cfg.SMTPFrom, cfg.SMTPUsername, cfg.SMTPPassword)
	adminService := application.NewAdminService(repository, passwords, emailSender, cfg.ActivationURL, cfg.InvitationURL)
	adminIPs, err := httptransport.NewIPAllowlist(cfg.AdminAllowedIPs, cfg.TrustedProxyCIDRs)
	if err != nil {
		panic(err)
	}
	origins, err := runtime.ParseOrigins(getenv("ALLOWED_ORIGINS", "https://chat.localhost"))
	if err != nil {
		panic(err)
	}
	validator := sharedauth.NewSessionValidator(db, cfg.JWTSecret)
	handler := httptransport.NewHandler(authService, adminService, validator, adminIPs, origins, cfg.VAPIDPublicKey, cfg.GiphyAPIKey)
	mux := runtime.NewHealthHandler("auth")
	handler.Register(mux)
	if cfg.OTPValidatorsReady && len(cfg.OTPVerifierKey) > 0 {
		if _, ok := origins[cfg.OTPChatOrigin]; !ok {
			panic("OTP chat origin must be allowed")
		}
		if cfg.OTPLocalMailpit {
			if err := emailSender.EnableLocalMailpitLogin(); err != nil {
				panic(err)
			}
		}
	}
	browserV2 := http.NewServeMux()
	dispatcher, err := registerBrowserV2(browserV2, cfg, handler, authService, repository, issuer, validator, emailSender)
	if err != nil {
		panic(err)
	}
	if dispatcher != nil {
		defer func() {
			shutdown, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			_ = dispatcher.Close(shutdown)
		}()
	}
	if err := validateBrowserV3Bindings(cfg, origins); err != nil {
		panic(err)
	}
	var browserV3 *httptransport.BrowserV3Runtime
	if cfg.BrowserV3ActivationReady {
		crypto, err := otp.NewPrimitives(cfg.OTPVerifierKey, cfg.OTPBudgetKey)
		if err != nil {
			panic(err)
		}
		if dispatcher == nil {
			panic("browser v3 readiness requires an OTP dispatcher")
		}
		registration := application.NewBrowserRegistration(authService, nil, nil)
		registration.SetPasswordSetupEmail(emailSender, cfg.ActivationURL)
		browserV3 = &httptransport.BrowserV3Runtime{
			Sessions:     application.NewBrowserV3Sessions(repository, passwords, issuer, cfg.AccessLifetime, cfg.RefreshLifetime),
			Registration: registration, OTP: application.NewLoginOTP(repository, nil, crypto, dispatcher),
			OTPCrypto: crypto, ChatOrigin: cfg.OTPChatOrigin,
		}
	}
	legacy := httptransport.RequireBrowserV2Epoch(runtime.WithCORS(browserV2, origins), repository.BrowserV2EpochActive)
	common := runtime.WithCORS(cacheControl(mux), origins)
	beforeV3 := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/auth/v2" || strings.HasPrefix(r.URL.Path, "/api/auth/v2/") {
			// Check the epoch even for old CORS preflight requests.
			legacy.ServeHTTP(w, r)
			return
		}
		common.ServeHTTP(w, r)
	})
	httpHandler := httptransport.WithBrowserV3Cookies(beforeV3, handler, repository,
		cfg.BrowserV3CookieBootstrapKey, cfg.BrowserV3CookieBindings, repository.BrowserV3EpochActive, browserV3)
	server := &http.Server{Addr: ":" + cfg.Port, Handler: httpHandler}
	runtime.ConfigureHTTPServer(server)
	if err := runtime.RunHTTP(ctx, runtime.NewLogger(), server); err != nil {
		panic(err)
	}
}

func validateBrowserV3Bindings(cfg config.Config, origins map[string]struct{}) error {
	for _, origin := range cfg.BrowserV3CookieBindings {
		if _, ok := origins[origin]; !ok {
			return errors.New("browser v3 cookie origin must be allowed")
		}
	}
	return nil
}

type browserV3Cutover interface {
	CutoverBrowserV3(context.Context) (bool, error)
}

func runBrowserV3Cutover(ctx context.Context, repository browserV3Cutover, ready bool, args []string) error {
	flags := flag.NewFlagSet("admin cutover-browser-v3", flag.ContinueOnError)
	maintenance := flags.Bool("confirm-maintenance", false, "confirm clients are closed and all API services and workers are stopped")
	globalSignout := flags.Bool("confirm-global-signout", false, "confirm the authorized global sign-out of old browser sessions")
	if err := flags.Parse(args); err != nil {
		return err
	}
	if !*maintenance || !*globalSignout || flags.NArg() != 0 {
		return errors.New("browser v3 cutover requires --confirm-maintenance and --confirm-global-signout")
	}
	if !ready {
		return errors.New("browser v3 cutover requires explicit DATABASE_URL and AUTH_V3_ACTIVATION_READY configuration")
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Minute)
	defer cancel()
	changed, err := repository.CutoverBrowserV3(ctx)
	if err != nil {
		return err
	}
	if changed {
		fmt.Println("browser epoch 3 active; old sessions revoked; accounts, messages, devices and push data preserved")
	} else {
		fmt.Println("browser epoch 3 was already active; no session changes made")
	}
	return nil
}

func registerBrowserV2(mux *http.ServeMux, cfg config.Config, handler *httptransport.Handler, authService *application.Service, repository *postgres.Repository, issuer *token.JWTIssuer, validator *sharedauth.SessionValidator, senders ...application.EmailSender) (*email.LoginDispatcher, error) {
	browserSessions := application.NewBrowserSessions(repository, issuer, cfg.AccessLifetime, cfg.RefreshLifetime)
	browser := httptransport.NewBrowserV2Handler(handler, authService, repository, browserSessions, validator)
	browser.SetPasswordSetup(application.NewPasswordSetupService(authService, browserSessions))
	registration := application.NewBrowserRegistration(authService, browserSessions, repository)
	if len(senders) > 0 {
		registration.SetPasswordSetupEmail(senders[0], cfg.ActivationURL)
	}
	browser.SetRegistration(registration)
	browser.SetCandidateDiscovery(repository)
	var dispatcher *email.LoginDispatcher
	if len(cfg.OTPVerifierKey) > 0 {
		crypto, err := otp.NewPrimitives(cfg.OTPVerifierKey, cfg.OTPBudgetKey)
		if err != nil {
			return nil, err
		}
		if !cfg.OTPValidatorsReady {
			browser.SetLoginOTPRecovery(application.NewLoginOTP(repository, browserSessions, crypto, nil), cfg.OTPChatOrigin)
		} else {
			if len(senders) == 0 {
				return nil, errors.New("login SMTP unavailable")
			}
			loginSender, ok := senders[0].(interface {
				SendLoginCode(context.Context, string, string) error
			})
			if !ok {
				return nil, errors.New("login SMTP unavailable")
			}
			dispatcher, err = email.NewLoginDispatcher(loginSender, 8, 32)
			if err != nil {
				return nil, err
			}
			browser.SetLoginOTP(application.NewLoginOTP(repository, browserSessions, crypto, dispatcher), cfg.OTPChatOrigin)
		}
	}
	browser.Register(mux)
	return dispatcher, nil
}

func runAdminCommand(ctx context.Context, repository application.Repository, passwords application.PasswordHasher, args []string) error {
	if len(args) > 0 && args[0] == "rekey-push-fingerprint-key" {
		flags := flag.NewFlagSet("admin rekey-push-fingerprint-key", flag.ContinueOnError)
		replicasStopped := flags.Bool("confirm-replicas-stopped", false, "confirm all Auth and Realtime replicas are stopped")
		if err := flags.Parse(args[1:]); err != nil {
			return err
		}
		if !*replicasStopped {
			return errors.New("re-key requires --confirm-replicas-stopped")
		}
		repository, ok := repository.(*postgres.Repository)
		if !ok {
			return errors.New("push fingerprint key re-key unavailable")
		}
		if err := repository.RekeyPushFingerprintKey(ctx); err != nil {
			return err
		}
		fmt.Println("push subscriptions deleted and fingerprint key identity reset; users must re-enroll")
		return nil
	}
	if len(args) == 0 || args[0] != "create" {
		return errors.New("usage: service admin create [--email email --display-name name] | admin rekey-push-fingerprint-key --confirm-replicas-stopped | admin cutover-browser-v3 --confirm-maintenance --confirm-global-signout")
	}
	flags := flag.NewFlagSet("admin create", flag.ContinueOnError)
	emailAddress := flags.String("email", "", "administrator email")
	displayName := flags.String("display-name", "", "administrator display name")
	if err := flags.Parse(args[1:]); err != nil {
		return err
	}
	reader := bufio.NewReader(os.Stdin)
	var err error
	if *emailAddress == "" {
		*emailAddress, err = prompt(reader, "Admin email: ")
		if err != nil {
			return err
		}
	}
	if *displayName == "" {
		*displayName, err = prompt(reader, "Display name: ")
		if err != nil {
			return err
		}
	}
	passwordValue, err := promptPassword(reader)
	if err != nil {
		return err
	}
	adminService := application.NewAdminService(repository, passwords, nil, "", "")
	if err := adminService.CreateAdmin(ctx, *emailAddress, passwordValue, *displayName); err != nil {
		return fmt.Errorf("create admin: %w", err)
	}
	fmt.Println("administrator created")
	return nil
}

func prompt(reader *bufio.Reader, label string) (string, error) {
	fmt.Print(label)
	value, err := reader.ReadString('\n')
	return strings.TrimSpace(value), err
}

func promptPassword(reader *bufio.Reader) (string, error) {
	if term.IsTerminal(int(syscall.Stdin)) {
		fmt.Print("Password: ")
		value, err := term.ReadPassword(int(syscall.Stdin))
		fmt.Println()
		return strings.TrimSpace(string(value)), err
	}
	return prompt(reader, "Password: ")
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
