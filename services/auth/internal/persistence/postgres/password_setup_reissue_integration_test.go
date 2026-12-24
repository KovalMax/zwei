package postgres

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/KovalMax/zwei/services/auth/internal/application"
	"github.com/KovalMax/zwei/services/auth/internal/domain/user"
)

const (
	reissueSetupURL = "https://chat.localhost/activate"
	storedSetupName = "Stored name"
)

var errRelayRefused = errors.New("test relay refused the message")

type setupMail struct{ recipient, name, link string }

// setupRelay captures password setup mail. The answer runs after the capture,
// while the sender still waits for the relay, so it can also stage a race.
type setupRelay struct {
	application.EmailSender // any other mail is unexpected
	mu                      sync.Mutex
	mails                   []setupMail
	answer                  func(context.Context, setupMail) error
}

func (r *setupRelay) SendPasswordSetup(ctx context.Context, recipient, name, link string) error {
	mail := setupMail{recipient, name, link}
	r.mu.Lock()
	r.mails = append(r.mails, mail)
	answer := r.answer
	r.mu.Unlock()
	if answer == nil {
		return nil
	}
	return answer(ctx, mail)
}

func (r *setupRelay) sentTo(recipient string) []setupMail {
	r.mu.Lock()
	defer r.mu.Unlock()
	var sent []setupMail
	for _, mail := range r.mails {
		if mail.recipient == recipient {
			sent = append(sent, mail)
		}
	}
	return sent
}

func refuseSetupMail(context.Context, setupMail) error { return errRelayRefused }

// hold keeps mail for one recipient waiting until accept is called. The first
// such mail closes received.
func (r *setupRelay) hold(recipient string) (received <-chan struct{}, accept func()) {
	arrived, accepted := make(chan struct{}), make(chan struct{})
	arrive := sync.OnceFunc(func() { close(arrived) })
	r.answer = func(ctx context.Context, mail setupMail) error {
		if mail.recipient != recipient {
			return nil
		}
		arrive()
		select {
		case <-accepted:
			return nil
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	return arrived, sync.OnceFunc(func() { close(accepted) })
}

type reissueFixture struct {
	t            *testing.T
	ctx          context.Context
	db           *pgxpool.Pool
	repo         *Repository
	relay        *setupRelay
	registration *application.BrowserRegistration
}

func newReissueFixture(t *testing.T, ctx context.Context, db *pgxpool.Pool) reissueFixture {
	f := reissueFixture{t: t, ctx: ctx, db: db, repo: NewRepository(db, nil), relay: &setupRelay{}}
	f.registration = application.NewBrowserRegistration(application.NewService(f.repo, nil, nil, time.Minute, time.Hour), nil, nil)
	f.registration.SetPasswordSetupEmail(f.relay, reissueSetupURL)
	return f
}

func openReissueTest(t *testing.T, configure ...func(*pgxpool.Config)) reissueFixture {
	t.Helper()
	databaseURL := os.Getenv("ZWEI_TEST_DATABASE_URL")
	if databaseURL == "" {
		t.Skip("set ZWEI_TEST_DATABASE_URL for PostgreSQL integration")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	t.Cleanup(cancel)
	config, err := pgxpool.ParseConfig(databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	config.MaxConns = 16
	for _, change := range configure {
		change(config)
	}
	db, err := pgxpool.NewWithConfig(ctx, config)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(db.Close)
	return newReissueFixture(t, ctx, db)
}

// openReissueClockTest runs the fixture on a database clock that only the test
// moves. Listing pg_catalog after a private schema makes these connections
// resolve clock_timestamp() to that schema first.
func openReissueClockTest(t *testing.T) (reissueFixture, func(time.Time)) {
	t.Helper()
	schema := "setup_clock_" + uuid.NewString()[:8]
	f := openReissueTest(t, func(config *pgxpool.Config) {
		config.ConnConfig.RuntimeParams["search_path"] = schema + ",pg_catalog,public"
	})
	f.exec(`CREATE SCHEMA ` + schema)
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if _, err := f.db.Exec(ctx, `DROP SCHEMA `+schema+` CASCADE`); err != nil {
			t.Errorf("drop the test clock: %v", err)
		}
	})
	f.exec(`CREATE TABLE ` + schema + `.clock(at timestamptz NOT NULL)`)
	f.exec(`INSERT INTO ` + schema + `.clock VALUES(now())`)
	f.exec(`CREATE FUNCTION ` + schema + `.clock_timestamp() RETURNS timestamptz VOLATILE LANGUAGE sql AS 'SELECT at FROM ` + schema + `.clock'`)
	return f, func(at time.Time) {
		t.Helper()
		f.exec(`UPDATE `+schema+`.clock SET at=$1`, at)
	}
}

// newEmail reserves an address and removes its account after the test.
func (f reissueFixture) newEmail() string {
	email := uuid.NewString() + "@example.test"
	f.t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if _, err := f.db.Exec(ctx, `DELETE FROM users WHERE email=$1`, email); err != nil {
			f.t.Errorf("delete the test account: %v", err)
		}
	})
	return email
}

// unfinishedAccount stores an account whose setup link was mailed 15 minutes
// ago, so its next retry is due. The change adjusts the stored row.
func (f reissueFixture) unfinishedAccount(change string) string {
	f.t.Helper()
	email := f.newEmail()
	hash := sha256.Sum256([]byte(email))
	f.exec(`INSERT INTO users(email,display_name,kyc_status,email_verified_at,activation_token_hash,activation_token_purpose,activation_expires_at)
		VALUES($1,$2,$3,NULL,$4,'setup',clock_timestamp()+interval '72 hours'-interval '15 minutes')`, email, storedSetupName, user.KYCPending, hash[:])
	if change != "" {
		f.exec(`UPDATE users SET `+change+` WHERE email=$1`, email)
	}
	return email
}

func (f reissueFixture) exec(sql string, args ...any) {
	f.t.Helper()
	if _, err := f.db.Exec(f.ctx, sql, args...); err != nil {
		f.t.Fatal(err)
	}
}

// storedRow holds one complete row by column name.
type storedRow map[string]json.RawMessage

// changes names the columns that differ, never their contents. Columns with an
// allowed prefix are left out.
func (before storedRow) changes(after storedRow, allowed ...string) []string {
	columns := maps.Clone(before)
	maps.Copy(columns, after)
	maps.DeleteFunc(columns, func(column string, _ json.RawMessage) bool {
		return bytes.Equal(before[column], after[column]) ||
			slices.ContainsFunc(allowed, func(prefix string) bool { return strings.HasPrefix(column, prefix) })
	})
	return slices.Sorted(maps.Keys(columns))
}

type setupRow struct {
	id              uuid.UUID
	version         int64
	hash            []byte
	purpose         *string
	expiresAt       *time.Time
	attemptedAt     *time.Time
	windowStartedAt *time.Time
	attempts        int
	stored          storedRow
}

// row reads an account by its address or its ID.
func (f reissueFixture) row(account string) setupRow {
	f.t.Helper()
	var row setupRow
	if err := f.db.QueryRow(f.ctx, `SELECT id, session_version, activation_token_hash, activation_token_purpose, activation_expires_at,
		setup_reissue_attempted_at, setup_reissue_window_started_at, setup_reissue_attempts, to_jsonb(u)
		FROM users u WHERE $1 IN (email, id::text)`, account).
		Scan(&row.id, &row.version, &row.hash, &row.purpose, &row.expiresAt,
			&row.attemptedAt, &row.windowStartedAt, &row.attempts, &row.stored); err != nil {
		f.t.Fatal(err)
	}
	return row
}

func (f reissueFixture) expectSetupLink(row setupRow, credential [32]byte) {
	f.t.Helper()
	if !bytes.Equal(row.hash, credential[:]) || row.purpose == nil || *row.purpose != "setup" || row.expiresAt == nil {
		f.t.Fatal("the stored setup credential is not the mailed one")
	}
	if row.attemptedAt == nil || !row.expiresAt.Equal(row.attemptedAt.Add(72*time.Hour)) {
		f.t.Fatalf("setup link admitted at %v expires at %v, want 72 hours later", row.attemptedAt, row.expiresAt)
	}
}

// lockAccount holds the account row until the returned release is called.
func (f reissueFixture) lockAccount(email string) (hold pgx.Tx, release func()) {
	f.t.Helper()
	hold, err := f.db.Begin(f.ctx)
	if err != nil {
		f.t.Fatal(err)
	}
	release = func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := hold.Rollback(ctx); err != nil && !errors.Is(err, pgx.ErrTxClosed) {
			f.t.Errorf("release the account row: %v", err)
		}
	}
	if _, err := hold.Exec(f.ctx, `SELECT 1 FROM users WHERE email=$1 FOR UPDATE`, email); err != nil {
		release()
		f.t.Fatal(err)
	}
	return hold, release
}

// awaitAdmission returns once want retries wait for the locked account row.
func (f reissueFixture) awaitAdmission(want int) {
	f.t.Helper()
	awaitBrowserV3Locks(f.t, f.ctx, f.db, `SELECT id FROM users WHERE email=%FOR UPDATE`, want)
}

func (f reissueFixture) result(results <-chan error) error {
	f.t.Helper()
	select {
	case err := <-results:
		return err
	case <-f.ctx.Done():
		f.t.Fatal("a concurrent operation did not return")
		return nil
	}
}

// await waits until an operation gets to its barrier. It fails at once if the
// operation returns instead.
func (f reissueFixture) await(barrier <-chan struct{}, operation <-chan error) {
	f.t.Helper()
	select {
	case <-barrier:
	case err := <-operation:
		f.t.Fatalf("a concurrent operation returned before its barrier: %v", err)
	case <-f.ctx.Done():
		f.t.Fatal("a concurrent operation did not get to its barrier")
	}
}

func (f reissueFixture) expectMails(recipient string, want int) []setupMail {
	f.t.Helper()
	sent := f.relay.sentTo(recipient)
	if len(sent) != want {
		f.t.Fatalf("sent %d setup mails, want %d", len(sent), want)
	}
	return sent
}

// retry repeats the registration as the account's owner might: another case,
// surrounding spaces, a different name and a different device.
func (f reissueFixture) retry(email string) error {
	return f.registration.RegisterPending(f.ctx, application.Credentials{
		Email: "  " + strings.ToUpper(email) + " ", DisplayName: "Submitted name", DeviceID: "other-device", DeviceName: "Other",
	})
}

func (f reissueFixture) credential(link string) [32]byte {
	f.t.Helper()
	token, found := strings.CutPrefix(link, reissueSetupURL+"#setup=")
	if !found || len(token) != 43 {
		f.t.Fatal("setup mail must carry a 32-byte credential only in the link fragment")
	}
	return sha256.Sum256([]byte(token))
}

func TestPendingRegistrationRecoversAfterFailedSetupMail(t *testing.T) {
	f := openReissueTest(t)
	email := f.newEmail()
	f.relay.answer = refuseSetupMail
	earliestExpiry := time.Now().Truncate(time.Microsecond).Add(72 * time.Hour)
	err := f.registration.RegisterPending(f.ctx, application.Credentials{
		Email: email, DisplayName: storedSetupName, DeviceID: "first-device", DeviceName: "First",
	})
	latestExpiry := time.Now().Add(72 * time.Hour)
	if !errors.Is(err, errRelayRefused) || !errors.Is(err, application.ErrPasswordSetupDelivery) {
		t.Fatalf("initial handoff: want the classified relay failure, got %v", err)
	}
	first := f.credential(f.expectMails(email, 1)[0].link)
	initial := f.row(email)
	if !bytes.Equal(initial.hash, first[:]) || initial.purpose == nil || *initial.purpose != "setup" {
		t.Fatal("the failed initial handoff must retain the first mailed setup credential")
	}
	if initial.expiresAt == nil || initial.expiresAt.Before(earliestExpiry) || initial.expiresAt.After(latestExpiry) {
		t.Fatalf("the first setup link expires at %v, want 72 hours after registration", initial.expiresAt)
	}
	if initial.attempts != 0 || initial.attemptedAt != nil || initial.windowStartedAt != nil {
		t.Fatal("the initial handoff must leave the reissue budget unused")
	}

	f.relay.answer = nil
	if err := f.retry(email); !errors.Is(err, application.ErrEmailAlreadyRegistered) {
		t.Fatalf("immediate retry: %v", err)
	}
	f.expectMails(email, 1)
	if changed := initial.stored.changes(f.row(email).stored); len(changed) > 0 {
		t.Fatalf("retry during cooldown changed %v", changed)
	}

	f.exec(`UPDATE users SET activation_expires_at=activation_expires_at-interval '15 minutes' WHERE email=$1`, email)
	before := f.row(email)
	if err := f.retry(email); err != nil {
		t.Fatalf("retry after the interval: %v", err)
	}
	mail := f.expectMails(email, 2)[1]
	if mail.name != storedSetupName {
		t.Fatalf("replacement mail addressed %q instead of the stored name", mail.name)
	}
	replacement := f.credential(mail.link)
	if replacement == first {
		t.Fatal("retry mailed the previous credential again")
	}
	after := f.row(email)
	f.expectSetupLink(after, replacement)
	if changed := before.stored.changes(after.stored, "activation_", "setup_reissue_", "updated_at"); len(changed) > 0 {
		t.Fatalf("retry changed %v", changed)
	}
	var accounts, devices, sessions, heads int
	if err := f.db.QueryRow(f.ctx, `SELECT count(*),
		(SELECT count(*) FROM devices WHERE user_id=$1), (SELECT count(*) FROM sessions WHERE user_id=$1),
		(SELECT count(*) FROM browser_auth_heads WHERE user_id=$1) FROM users WHERE lower(trim(email))=$2`, before.id, email).
		Scan(&accounts, &devices, &sessions, &heads); err != nil {
		t.Fatal(err)
	}
	if accounts != 1 || devices != 1 || sessions != 0 || heads != 0 {
		t.Fatalf("registration left accounts=%d devices=%d sessions=%d heads=%d", accounts, devices, sessions, heads)
	}
}

const noCredential = `activation_token_hash=NULL, activation_token_purpose=NULL, activation_expires_at=NULL`

func TestPasswordSetupReissueServesOnlyUnfinishedAccounts(t *testing.T) {
	for _, test := range []struct {
		name, change string
		mails        int
	}{
		{"pending", ``, 1},
		{"approved before password setup", fmt.Sprintf(`kyc_status=%d`, user.KYCActive), 1},
		{"without a credential", noCredential, 1},
		{"expired setup link", `activation_expires_at=clock_timestamp()-interval '1 day'`, 1},
		{"setup link without an expiry", `activation_expires_at=NULL`, 1},
		{"blocked", fmt.Sprintf(`kyc_status=%d`, user.KYCBlocked), 0},
		{"blocked without a credential", fmt.Sprintf(`kyc_status=%d, `, user.KYCBlocked) + noCredential, 0},
		{"administrator", `is_admin=true`, 0},
		{"verified", `email_verified_at=clock_timestamp()`, 0},
		{"password already set", `password_hash='hash'`, 0},
		{"administrator activation credential", `activation_token_purpose='admin'`, 0},
		{"unclassified credential", `activation_token_purpose=NULL`, 0},
		{"purpose without a credential", `activation_token_hash=NULL`, 0},
	} {
		t.Run(test.name, func(t *testing.T) {
			f := openReissueTest(t)
			email := f.unfinishedAccount(test.change)
			before := f.row(email)
			err := f.retry(email)
			sent := f.expectMails(email, test.mails)
			after := f.row(email)
			if test.mails == 0 {
				if !errors.Is(err, application.ErrEmailAlreadyRegistered) {
					t.Fatalf("want the ordinary duplicate result, got %v", err)
				}
				if changed := before.stored.changes(after.stored); len(changed) > 0 {
					t.Fatalf("refused retry changed %v", changed)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			f.expectSetupLink(after, f.credential(sent[0].link))
			changed := before.stored.changes(after.stored, "activation_", "setup_reissue_", "updated_at")
			if len(changed) > 0 || sent[0].name != storedSetupName {
				t.Fatalf("reissue addressed %q and changed %v", sent[0].name, changed)
			}
		})
	}
}

func TestPasswordSetupReissueFollowsSpacingAndFixedWindow(t *testing.T) {
	const day, tick = 24 * time.Hour, time.Microsecond
	minutes := func(n int) time.Duration { return time.Duration(n) * time.Minute }
	type step struct {
		at       time.Duration // since the earlier link was issued
		admitted bool
		attempts int           // charged to the window afterwards
		window   time.Duration // when that window started
	}
	for _, test := range []struct {
		name, change string
		steps        []step
	}{
		{"spacing outlasts the window", ``, []step{
			{minutes(14), false, 0, 0},
			{minutes(15) - tick, false, 0, 0},
			{minutes(15), true, 1, minutes(15)},
			{minutes(30) - tick, false, 1, minutes(15)},
			{minutes(30), true, 2, minutes(15)},
			{minutes(45), true, 3, minutes(15)},
			{minutes(60), true, 4, minutes(15)},
			{minutes(75), true, 5, minutes(15)},
			{day + minutes(10), true, 6, minutes(15)},
			{day + minutes(15), false, 6, minutes(15)},
			{day + minutes(25) - tick, false, 6, minutes(15)},
			{day + minutes(25), true, 1, day + minutes(25)},
		}},
		{"six attempts exhaust the window", ``, []step{
			{minutes(15), true, 1, minutes(15)},
			{minutes(30), true, 2, minutes(15)},
			{minutes(45), true, 3, minutes(15)},
			{minutes(60), true, 4, minutes(15)},
			{minutes(75), true, 5, minutes(15)},
			{minutes(90), true, 6, minutes(15)},
			{minutes(105), false, 6, minutes(15)},
			{day + minutes(15) - tick, false, 6, minutes(15)},
			{day + minutes(15), true, 1, day + minutes(15)},
		}},
		{"no credential to wait for", noCredential, []step{
			{0, true, 1, 0},
			{minutes(15) - tick, false, 1, 0},
			{minutes(15), true, 2, 0},
		}},
		{"expired credential", `activation_expires_at=clock_timestamp()-interval '1 day'`, []step{
			{0, true, 1, 0},
			{minutes(15) - tick, false, 1, 0},
			{minutes(15), true, 2, 0},
		}},
	} {
		t.Run(test.name, func(t *testing.T) {
			f, setClock := openReissueClockTest(t)
			// Every handoff fails, so each admitted attempt must be charged
			// although the earlier credential stays in place.
			f.relay.answer = refuseSetupMail
			issued := time.Date(2031, 3, 1, 0, 0, 0, 0, time.UTC)
			setClock(issued.Add(15 * time.Minute))
			email := f.unfinishedAccount(test.change)
			sent := 0
			for _, step := range test.steps {
				at := issued.Add(step.at)
				setClock(at)
				before := f.row(email)
				err := f.retry(email)
				after := f.row(email)
				want := application.ErrEmailAlreadyRegistered
				var mayChange []string
				if step.admitted {
					sent++
					want = errRelayRefused
					mayChange = []string{"setup_reissue_"}
				}
				if mails := len(f.relay.sentTo(email)); mails != sent {
					t.Fatalf("at %v: sent %d mails, want %d", step.at, mails, sent)
				}
				if !errors.Is(err, want) {
					t.Fatalf("at %v: retry returned %v, want %v", step.at, err, want)
				}
				if changed := before.stored.changes(after.stored, mayChange...); len(changed) > 0 {
					t.Fatalf("at %v: retry changed %v", step.at, changed)
				}
				if step.admitted && !after.attemptedAt.Equal(at) {
					t.Fatalf("at %v: attempt recorded at %v", step.at, after.attemptedAt)
				}
				if after.attempts != step.attempts {
					t.Fatalf("at %v: %d attempts charged, want %d", step.at, after.attempts, step.attempts)
				}
				if after.attempts > 0 && !after.windowStartedAt.Equal(issued.Add(step.window)) {
					t.Fatalf("at %v: window started at %v, want %v", step.at, after.windowStartedAt, issued.Add(step.window))
				}
			}
		})
	}
}

func TestPasswordSetupReissueWaitsForFreshAdministratorLink(t *testing.T) {
	rotated := sha256.Sum256([]byte("administrator link"))
	for _, test := range []struct {
		name   string
		rotate func(reissueFixture, uuid.UUID, time.Time) error
	}{
		{"approval", func(f reissueFixture, id uuid.UUID, expiresAt time.Time) error {
			_, _, _, _, err := f.repo.PrepareActivation(f.ctx, id, rotated[:], expiresAt)
			return err
		}},
		{"resent activation", func(f reissueFixture, id uuid.UUID, expiresAt time.Time) error {
			_, _, _, err := f.repo.PrepareActivationEmail(f.ctx, id, rotated[:], expiresAt)
			return err
		}},
	} {
		t.Run(test.name, func(t *testing.T) {
			f, setClock := openReissueClockTest(t)
			issued := time.Date(2031, 3, 1, 0, 0, 0, 0, time.UTC)
			setClock(issued)
			email := f.unfinishedAccount(fmt.Sprintf(`kyc_status=%d`, user.KYCActive))
			if err := test.rotate(f, f.row(email).id, issued.Add(72*time.Hour)); err != nil {
				t.Fatal(err)
			}
			fresh := f.row(email)
			setClock(issued.Add(15*time.Minute - time.Microsecond))
			if err := f.retry(email); !errors.Is(err, application.ErrEmailAlreadyRegistered) {
				t.Fatalf("retry before the interval: %v", err)
			}
			f.expectMails(email, 0)
			if changed := fresh.stored.changes(f.row(email).stored); len(changed) > 0 {
				t.Fatalf("refused retry changed %v", changed)
			}
			setClock(issued.Add(15 * time.Minute))
			if err := f.retry(email); err != nil {
				t.Fatalf("retry at the interval: %v", err)
			}
			f.expectSetupLink(f.row(email), f.credential(f.expectMails(email, 1)[0].link))
		})
	}
}

func TestPasswordSetupReissueAdmitsOneOfManyConcurrentRetries(t *testing.T) {
	const contenders = 8
	f := openReissueTest(t)
	email, unrelated := f.unfinishedAccount(""), f.unfinishedAccount("")
	// Deferred calls run in reverse: open the row and the relay, join every
	// retry, and only then let the cleanup delete the accounts and the pool.
	var retries sync.WaitGroup
	defer retries.Wait()
	received, accept := f.relay.hold(email)
	defer accept()
	_, unlock := f.lockAccount(email)
	defer unlock()
	results := make(chan error, contenders)
	for range contenders {
		retries.Go(func() { results <- f.retry(email) })
	}
	f.awaitAdmission(contenders)
	unlock()
	for range contenders - 1 {
		if err := f.result(results); !errors.Is(err, application.ErrEmailAlreadyRegistered) {
			t.Fatalf("losing retry: %v", err)
		}
	}
	f.await(received, results)

	// The winner still waits for its relay. Neither its row nor any other
	// account may be blocked by that.
	f.exec(`SELECT 1 FROM users WHERE email=$1 FOR UPDATE NOWAIT`, email)
	if err := f.retry(unrelated); err != nil {
		t.Fatalf("retry for another account: %v", err)
	}
	f.expectMails(unrelated, 1)
	select {
	case err := <-results:
		t.Fatalf("winning retry returned %v before the relay answered", err)
	default:
	}

	accept()
	if err := f.result(results); err != nil {
		t.Fatalf("winning retry: %v", err)
	}
	after := f.row(email)
	f.expectSetupLink(after, f.credential(f.expectMails(email, 1)[0].link))
	if after.attempts != 1 {
		t.Fatalf("%d attempts charged for one admission", after.attempts)
	}
}

// A retry can queue behind another writer of the account. Its attempt starts
// when it is admitted, not when it began to wait.
func TestPasswordSetupReissueDatesAdmissionAfterItsRowLock(t *testing.T) {
	f := openReissueTest(t)
	email := f.unfinishedAccount("")
	results := make(chan error, 1)
	var retries sync.WaitGroup
	defer retries.Wait()
	hold, unlock := f.lockAccount(email)
	defer unlock()
	retries.Go(func() { results <- f.retry(email) })
	f.awaitAdmission(1)
	var waited time.Time
	if err := hold.QueryRow(f.ctx, `SELECT clock_timestamp()`).Scan(&waited); err != nil {
		t.Fatal(err)
	}
	unlock()
	if err := f.result(results); err != nil {
		t.Fatal(err)
	}
	if admitted := f.row(email).attemptedAt; admitted == nil || admitted.Before(waited) {
		t.Fatalf("admission recorded at %v although the retry still waited at %v", admitted, waited)
	}
}

// The mail relay can hold an admitted retry while the account moves on. The
// write that follows its acceptance must then leave the newer state alone.
func TestPasswordSetupReissueYieldsToNewerAccountState(t *testing.T) {
	type intervention func(f reissueFixture, id uuid.UUID, email string) error
	rotated := sha256.Sum256([]byte("administrator link"))
	status := func(states ...user.KYCStatus) intervention {
		return func(f reissueFixture, id uuid.UUID, _ string) error {
			for _, state := range states {
				if err := f.repo.SetKYCStatus(f.ctx, id, state); err != nil {
					return err
				}
			}
			return nil
		}
	}
	column := func(change string) intervention {
		return func(f reissueFixture, id uuid.UUID, _ string) error {
			_, err := f.db.Exec(f.ctx, `UPDATE users SET `+change+` WHERE id=$1`, id)
			return err
		}
	}
	// A later attempt needs the interval to have passed since the first one.
	// Only that time is moved, so the credential stays as the first one saw it.
	laterAttempt := func(answer func(context.Context, setupMail) error, want error) intervention {
		return func(f reissueFixture, id uuid.UUID, email string) error {
			f.exec(`UPDATE users SET setup_reissue_attempted_at=setup_reissue_attempted_at-interval '15 minutes' WHERE id=$1`, id)
			f.relay.answer = answer
			if err := f.retry(email); !errors.Is(err, want) {
				return fmt.Errorf("later attempt: %w", err)
			}
			f.expectMails(email, 2)
			return nil
		}
	}
	for _, test := range []struct {
		name      string
		versions  int64 // session versions the intervention adds
		intervene intervention
	}{
		{"approval", 1, func(f reissueFixture, id uuid.UUID, _ string) error {
			_, _, _, _, err := f.repo.PrepareActivation(f.ctx, id, rotated[:], time.Now().Add(72*time.Hour))
			return err
		}},
		{"resent activation", 0, func(f reissueFixture, id uuid.UUID, _ string) error {
			_, _, _, err := f.repo.PrepareActivationEmail(f.ctx, id, rotated[:], time.Now().Add(72*time.Hour))
			return err
		}},
		{"block", 1, status(user.KYCBlocked)},
		{"block and return to pending", 2, status(user.KYCBlocked, user.KYCPending)},
		{"later attempt with a failed handoff", 0, laterAttempt(refuseSetupMail, errRelayRefused)},
		{"later attempt with an accepted handoff", 0, laterAttempt(nil, nil)},
		{"changed address", 0, func(f reissueFixture, id uuid.UUID, _ string) error {
			_, err := f.db.Exec(f.ctx, `UPDATE users SET email=$2 WHERE id=$1`, id, f.newEmail())
			return err
		}},
		{"administrator role", 0, column(`is_admin=true`)},
		{"verified address", 0, column(`email_verified_at=clock_timestamp()`)},
		{"password", 0, column(`password_hash='hash'`)},
	} {
		for _, earlier := range []struct{ name, change string }{
			{"with an earlier link", ``}, {"without an earlier link", `, ` + noCredential},
		} {
			t.Run(test.name+"/"+earlier.name, func(t *testing.T) {
				f := openReissueTest(t)
				// Approved, so that an administrator can also resend the activation.
				email := f.unfinishedAccount(fmt.Sprintf(`kyc_status=%d`, user.KYCActive) + earlier.change)
				claimed := f.row(email)
				var newer setupRow
				f.relay.answer = func(context.Context, setupMail) error {
					if err := test.intervene(f, claimed.id, email); err != nil {
						t.Fatal(err)
					}
					newer = f.row(claimed.id.String())
					return nil
				}
				err := f.retry(email)
				if newer.version != claimed.version+test.versions {
					t.Fatalf("intervention moved session version %d to %d, want %d more", claimed.version, newer.version, test.versions)
				}
				if changed := newer.stored.changes(f.row(claimed.id.String()).stored); len(changed) > 0 {
					t.Fatalf("superseded retry overwrote %v", changed)
				}
				if !errors.Is(err, application.ErrEmailAlreadyRegistered) {
					t.Fatalf("superseded retry: %v", err)
				}
			})
		}
	}
}

// A client can leave while its retry still queues for the account. Nothing was
// admitted by then, so nothing may be mailed or charged.
func TestPasswordSetupReissueAbandonedInTheQueueIsNotCharged(t *testing.T) {
	f := openReissueTest(t)
	email := f.unfinishedAccount("")
	before := f.row(email)
	client := f
	var disconnect context.CancelFunc
	client.ctx, disconnect = context.WithCancel(f.ctx)
	var retries sync.WaitGroup
	defer retries.Wait()
	defer disconnect()
	_, unlock := f.lockAccount(email)
	defer unlock()
	results := make(chan error, 1)
	retries.Go(func() { results <- client.retry(email) })
	f.awaitAdmission(1)
	disconnect()
	err := f.result(results)
	if !errors.Is(err, context.Canceled) || !errors.Is(err, application.ErrPasswordSetupDelivery) || errors.Is(err, application.ErrEmailAlreadyRegistered) {
		t.Fatalf("abandoned retry: %v", err)
	}
	unlock()
	f.expectMails(email, 0)
	if changed := before.stored.changes(f.row(email).stored); len(changed) > 0 {
		t.Fatalf("abandoned retry changed %v", changed)
	}
}

func TestPasswordSetupReissueKeepsEarlierLinkUntilTheRelayAccepts(t *testing.T) {
	for _, test := range []struct {
		name     string
		accepted bool // before the client disconnects
		result   error
	}{
		{"disconnected before acceptance", false, context.Canceled},
		{"disconnected after acceptance", true, nil},
	} {
		t.Run(test.name, func(t *testing.T) {
			f := openReissueTest(t)
			email := f.unfinishedAccount("")
			before := f.row(email)
			request, disconnect := context.WithCancel(f.ctx)
			defer disconnect()
			f.relay.answer = func(ctx context.Context, _ setupMail) error {
				disconnect()
				if test.accepted {
					return nil
				}
				return ctx.Err()
			}
			client := f
			client.ctx = request
			if err := client.retry(email); !errors.Is(err, test.result) || errors.Is(err, application.ErrPasswordSetupDelivery) == test.accepted {
				t.Fatalf("registration error = %v", err)
			}
			after := f.row(email)
			if test.accepted {
				f.expectSetupLink(after, f.credential(f.expectMails(email, 1)[0].link))
			} else if changed := before.stored.changes(after.stored, "setup_reissue_"); len(changed) > 0 {
				t.Fatalf("abandoned handoff changed %v", changed)
			}
			if after.attempts != 1 {
				t.Fatalf("%d attempts charged for one admission", after.attempts)
			}
		})
	}
}

// The relay has accepted the message, but other writers keep the account locked.
// The installation must give up by itself, lose to the approval that queued
// first, and leave the attempt charged.
func TestPasswordSetupReissueInstallationIsBounded(t *testing.T) {
	f := openReissueTest(t)
	email := f.unfinishedAccount("")
	id := f.row(email).id
	approved := sha256.Sum256([]byte("administrator link"))
	var running sync.WaitGroup
	defer running.Wait()
	received, accept := f.relay.hold(email)
	defer accept()
	reissued, approval := make(chan error, 1), make(chan error, 1)
	running.Go(func() { reissued <- f.retry(email) })
	f.await(received, reissued)
	_, unlock := f.lockAccount(email)
	defer unlock()
	running.Go(func() {
		_, _, _, _, err := f.repo.PrepareActivation(f.ctx, id, approved[:], time.Now().Add(72*time.Hour))
		approval <- err
	})
	awaitBrowserV3Locks(t, f.ctx, f.db, `UPDATE users SET kyc_status = $1%`, 1)
	accept()
	if err := f.result(reissued); !errors.Is(err, context.DeadlineExceeded) || !errors.Is(err, application.ErrPasswordSetupDelivery) {
		t.Fatalf("installation behind a locked account: %v", err)
	}
	unlock()
	if err := f.result(approval); err != nil {
		t.Fatal(err)
	}
	after := f.row(email)
	if !bytes.Equal(after.hash, approved[:]) || after.attempts != 1 {
		t.Fatalf("the approval must keep its link and the attempt its charge, attempts=%d", after.attempts)
	}
}

type setupInstallQueryEnd func(context.Context, pgx.TraceQueryEndData)

func (setupInstallQueryEnd) TraceQueryStart(ctx context.Context, _ *pgx.Conn, _ pgx.TraceQueryStartData) context.Context {
	return ctx
}

func (end setupInstallQueryEnd) TraceQueryEnd(ctx context.Context, _ *pgx.Conn, data pgx.TraceQueryEndData) {
	end(ctx, data)
}

func TestPasswordSetupReissueCanceledInstallationRollsBack(t *testing.T) {
	type cancelInstallKey struct{}
	f := openReissueTest(t, func(config *pgxpool.Config) {
		config.ConnConfig.Tracer = setupInstallQueryEnd(func(ctx context.Context, data pgx.TraceQueryEndData) {
			// Cancel after PostgreSQL updates the row, before the repository can commit.
			if cancel, ok := ctx.Value(cancelInstallKey{}).(context.CancelFunc); ok && data.Err == nil && data.CommandTag.String() == "UPDATE 1" {
				cancel()
			}
		})
	})
	email := f.unfinishedAccount("")
	const lifetime = 72 * time.Hour
	claim, err := f.repo.ClaimPasswordSetupReissue(f.ctx, email, application.PasswordSetupReissuePolicy{
		LinkLifetime: lifetime, Interval: 15 * time.Minute, Window: 24 * time.Hour, MaxAttempts: 6,
	})
	if err != nil {
		t.Fatal(err)
	}
	before := f.row(email)
	if before.attempts != 1 {
		t.Fatalf("the claim charged %d attempts, want 1", before.attempts)
	}

	ctx, cancel := context.WithCancel(f.ctx)
	defer cancel()
	replacement := sha256.Sum256([]byte("replacement setup link"))
	err = f.repo.InstallPasswordSetupReissue(context.WithValue(ctx, cancelInstallKey{}, cancel), claim, replacement[:], claim.AttemptedAt.Add(lifetime))
	if !errors.Is(ctx.Err(), context.Canceled) {
		t.Fatal("installation did not reach cancellation after updating the row")
	}
	if changed := before.stored.changes(f.row(email).stored); len(changed) > 0 {
		t.Errorf("canceled installation changed %v", changed)
	}
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled installation returned %v, want context cancellation", err)
	}
}

func TestPasswordSetupReissueMigrationUpgradesAndReplays(t *testing.T) {
	f := openReissueTest(t)
	schema := pgx.Identifier{"setup_reissue_" + uuid.NewString()}.Sanitize()
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if _, err := f.db.Exec(ctx, "DROP SCHEMA IF EXISTS "+schema+" CASCADE"); err != nil {
			t.Errorf("drop the migration test schema: %v", err)
		}
	})
	f.exec("CREATE SCHEMA " + schema)
	conn, err := f.db.Acquire(f.ctx)
	if err != nil {
		t.Fatal(err)
	}
	// Closing this session first ends any failed transaction before the pool drops the schema.
	db := conn.Hijack()
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := db.Close(ctx); err != nil {
			t.Errorf("close the migration test connection: %v", err)
		}
	})
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := db.Exec(f.ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec("SET search_path TO " + schema)
	// The columns of an unfinished account as migration 0060 leaves them.
	exec(`CREATE TABLE schema_migrations(version text PRIMARY KEY);
		CREATE TABLE users(id uuid PRIMARY KEY, email text NOT NULL, password_hash text, display_name text NOT NULL,
			kyc_status smallint NOT NULL, session_version bigint NOT NULL, email_verified_at timestamptz,
			activation_token_hash bytea, activation_token_purpose text, activation_expires_at timestamptz)`)
	exec(`INSERT INTO users VALUES ($1,'pending@example.test',NULL,'Pending',2,3,NULL,'\x01','setup',now()+interval '1 day')`, uuid.New())
	row := func() (stored storedRow) {
		t.Helper()
		if err := db.QueryRow(f.ctx, `SELECT to_jsonb(u) FROM users u`).Scan(&stored); err != nil {
			t.Fatal(err)
		}
		return stored
	}
	existing := row()
	migration, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "..", "migrations", "0061_password_setup_reissue.sql"))
	if err != nil {
		t.Fatal(err)
	}
	exec(string(migration))
	upgraded := row()
	if changed := existing.changes(upgraded, "setup_reissue_"); len(changed) > 0 {
		t.Fatalf("upgrade changed %v of an existing account", changed)
	}
	maps.Copy(existing, storedRow{"setup_reissue_attempted_at": []byte("null"),
		"setup_reissue_window_started_at": []byte("null"), "setup_reissue_attempts": []byte("0")})
	if changed := existing.changes(upgraded); len(changed) > 0 {
		t.Fatalf("an existing account must start with an unused budget, not with %v", changed)
	}

	exec(`UPDATE users SET setup_reissue_attempted_at=now(), setup_reissue_window_started_at=now()-interval '3 hours', setup_reissue_attempts=4`)
	charged := row()
	exec(string(migration))
	if changed := charged.changes(row()); len(changed) > 0 {
		t.Fatalf("replay changed %v", changed)
	}
	var markers, checks int
	if err := db.QueryRow(f.ctx, `SELECT (SELECT count(*) FROM schema_migrations WHERE version='0061_password_setup_reissue'),
		(SELECT count(*) FROM pg_constraint WHERE conrelid='users'::regclass AND contype='c')`).Scan(&markers, &checks); err != nil {
		t.Fatal(err)
	}
	if markers != 1 || checks != 1 {
		t.Fatalf("replay left %d migration markers and %d checks, want one of each", markers, checks)
	}
	var violation *pgconn.PgError
	if _, err := db.Exec(f.ctx, `UPDATE users SET setup_reissue_attempts=-1`); !errors.As(err, &violation) || violation.Code != "23514" {
		t.Fatalf("a negative attempt count must be rejected, got %v", err)
	}
}

// passwordSetupReissue runs on the active browser-v3 epoch, where links are
// redeemed by the transaction that also opens the first session.
func (f v3FlowFixture) passwordSetupReissue() {
	for _, test := range []struct {
		name string
		run  func(v3FlowFixture)
	}{
		{"setup with the earlier link wins while the relay has the replacement", func(f v3FlowFixture) { f.raceSetupWithReissue(false) }},
		{"setup with the earlier link wins while the installation waits for it", func(f v3FlowFixture) { f.raceSetupWithReissue(true) }},
		{"accepted replacement works exactly once", func(f v3FlowFixture) { f.redeemAfterReissue(true) }},
		{"earlier link works exactly once after a failed replacement", func(f v3FlowFixture) { f.redeemAfterReissue(false) }},
	} {
		f.t.Run(test.name, func(t *testing.T) {
			subtest := f
			subtest.t = t
			test.run(subtest)
		})
	}
}

// setupAttempt prepares a fresh browser scope and reservation, so only the
// credential can decide whether redeeming it there succeeds.
func (f v3FlowFixture) setupAttempt() (session application.BrowserV3Issue, redeem func(credential [32]byte, issue func(user.Session) error) error) {
	f.t.Helper()
	scope, request := f.scope(), v3FlowRequest(application.BrowserCookieSetup)
	f.reserve(scope, request)
	session, _ = f.proof(time.Now().Add(time.Hour))
	return session, func(credential [32]byte, issue func(user.Session) error) error {
		return f.repo.CompleteBrowserV3Setup(f.ctx, scope, request, application.BrowserV3SetupParams{
			TokenHash: credential, PasswordHash: "chosen-password", ClientDeviceID: "setup-device", DeviceName: "Setup",
		}, session, issue)
	}
}

// expectFinishedSetup proves that one setup finished the account and that its
// session and browser head are the only ones.
func (f v3FlowFixture) expectFinishedSetup(account uuid.UUID, session application.BrowserV3Issue) {
	f.t.Helper()
	f.count(1, `SELECT count(*) FROM users WHERE id=$1 AND password_hash='chosen-password' AND email_verified_at IS NOT NULL
		AND kyc_status=$2 AND activation_token_hash IS NULL AND activation_token_purpose IS NULL AND activation_expires_at IS NULL`, account, user.KYCActive)
	f.count(1, `SELECT count(*) FROM sessions WHERE user_id=$1`, account)
	f.count(1, `SELECT count(*) FROM sessions s JOIN browser_auth_heads h ON h.user_id=s.user_id AND h.current_refresh_hash=s.refresh_token_hash
		WHERE s.user_id=$1 AND s.refresh_token_hash=$2 AND s.revoked_at IS NULL`, account, session.Proof.Hash[:])
}

// raceSetupWithReissue redeems the earlier link after the relay received its
// replacement. With overlap, the setup also keeps the account locked until the
// installation of the replacement waits for it.
func (f v3FlowFixture) raceSetupWithReissue(overlap bool) {
	r := newReissueFixture(f.t, f.ctx, f.db)
	email := r.unfinishedAccount("")
	earlier := r.row(email)
	var running sync.WaitGroup
	defer running.Wait()
	received, accept := r.relay.hold(email)
	defer accept()
	reissued := make(chan error, 1)
	running.Go(func() { reissued <- r.retry(email) })
	r.await(received, reissued)

	session, redeem := f.setupAttempt()
	if overlap {
		locked, commit := make(chan struct{}), make(chan struct{})
		finish := sync.OnceFunc(func() { close(commit) })
		defer finish()
		completed := make(chan error, 1)
		running.Go(func() {
			completed <- redeem([32]byte(earlier.hash), func(user.Session) error {
				close(locked)
				select {
				case <-commit:
					return nil
				case <-f.ctx.Done():
					return f.ctx.Err()
				}
			})
		})
		r.await(locked, completed)
		accept()
		awaitBrowserV3Locks(f.t, f.ctx, f.db, `UPDATE users SET activation_token_hash=$3%`, 1)
		finish()
		f.expects(r.result(completed), nil)
	} else {
		f.expects(redeem([32]byte(earlier.hash), v3NoOpIssue), nil)
		accept()
	}
	err := r.result(reissued)
	f.expectFinishedSetup(earlier.id, session)
	f.expects(err, application.ErrEmailAlreadyRegistered)

	_, redeem = f.setupAttempt()
	f.expects(redeem(r.credential(r.expectMails(email, 1)[0].link), v3NoOpIssue), application.ErrPasswordSetupInvalid)
	f.expectFinishedSetup(earlier.id, session)
}

func (f v3FlowFixture) redeemAfterReissue(accepted bool) {
	r := newReissueFixture(f.t, f.ctx, f.db)
	email := r.unfinishedAccount("")
	earlier := r.row(email)
	if !accepted {
		r.relay.answer = refuseSetupMail
	}
	if err := r.retry(email); (err == nil) != accepted {
		f.t.Fatalf("reissue: %v", err)
	}
	current, other := r.credential(r.expectMails(email, 1)[0].link), [32]byte(earlier.hash)
	if !accepted {
		current, other = other, current
	}
	_, redeem := f.setupAttempt()
	f.expects(redeem(other, v3NoOpIssue), application.ErrPasswordSetupInvalid)
	session, redeem := f.setupAttempt()
	f.expects(redeem(current, v3NoOpIssue), nil)
	_, redeem = f.setupAttempt()
	f.expects(redeem(current, v3NoOpIssue), application.ErrPasswordSetupInvalid)
	f.expectFinishedSetup(earlier.id, session)
}
