package postgres

import (
	"bytes"
	"context"
	"errors"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/KovalMax/zwei/services/realtime/internal/application/messagepush"
	"github.com/KovalMax/zwei/services/shared/pushcrypto"
)

func isolatedPushDB(t *testing.T) (*pgxpool.Pool, context.Context) {
	t.Helper()
	dsn := os.Getenv("ZWEI_TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("set ZWEI_TEST_DATABASE_URL to run PostgreSQL integration tests")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	t.Cleanup(cancel)
	admin, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(admin.Close)
	schema := "push_test_" + strings.ReplaceAll(uuid.NewString(), "-", "")
	if _, err := admin.Exec(ctx, "CREATE SCHEMA "+schema); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		cleanup, stop := context.WithTimeout(context.Background(), 5*time.Second)
		defer stop()
		_, _ = admin.Exec(cleanup, "DROP SCHEMA IF EXISTS "+schema+" CASCADE")
	})
	config, err := pgxpool.ParseConfig(dsn)
	if err != nil {
		t.Fatal(err)
	}
	config.ConnConfig.RuntimeParams["search_path"] = schema
	db, err := pgxpool.NewWithConfig(ctx, config)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(db.Close)
	return db, ctx
}

func TestMessagePushClaimLeaseCoversDispatchDeadline(t *testing.T) {
	if MessagePushClaimLease <= messagepush.ClaimHoldLimit {
		t.Fatalf("lease %s must exceed the dispatch deadline %s", MessagePushClaimLease, messagepush.ClaimHoldLimit)
	}
}

func TestMessagePushClaimIsIsolatedAndStaleClaimsCannotComplete(t *testing.T) {
	db, ctx := isolatedPushDB(t)
	_, err := db.Exec(ctx, `CREATE TABLE message_push_outbox (LIKE public.message_push_outbox INCLUDING ALL);
		CREATE TABLE outbox_events (id uuid PRIMARY KEY, event_type text NOT NULL, claim_token uuid)`)
	if err != nil {
		t.Fatal(err)
	}
	id := uuid.New()
	_, err = db.Exec(ctx, `INSERT INTO message_push_outbox(id,message_id,conversation_id,sender_id,recipient_id,expires_at) VALUES($1,$2,$3,$4,$5,now()+interval '1 hour')`, id, uuid.New(), uuid.New(), uuid.New(), uuid.New())
	if err != nil {
		t.Fatal(err)
	}
	expiredID := uuid.New()
	if _, err = db.Exec(ctx, `INSERT INTO message_push_outbox(id,message_id,conversation_id,sender_id,recipient_id,expires_at) VALUES($1,$2,$3,$4,$5,now()-interval '1 second')`, expiredID, uuid.New(), uuid.New(), uuid.New(), uuid.New()); err != nil {
		t.Fatal(err)
	}
	if _, err = db.Exec(ctx, `INSERT INTO outbox_events(id,event_type) VALUES($1,'conversation.created')`, uuid.New()); err != nil {
		t.Fatal(err)
	}
	repo := NewMessagePushOutbox(db, nil)
	claimed, err := repo.Claim(ctx, 2)
	if err != nil || len(claimed) != 1 || claimed[0].ID != id || len(claimed[0].AcceptedEndpoints) != 0 {
		t.Fatalf("claim=%v err=%v", claimed, err)
	}
	var expiredProcessed bool
	if err := db.QueryRow(ctx, `SELECT processed_at IS NOT NULL FROM message_push_outbox WHERE id=$1`, expiredID).Scan(&expiredProcessed); err != nil || expiredProcessed {
		t.Fatalf("expired row processed=%t err=%v", expiredProcessed, err)
	}
	if other, err := repo.Claim(ctx, 1); err != nil || len(other) != 0 {
		t.Fatalf("duplicate claim=%v err=%v", other, err)
	}
	stale := claimed[0]
	stale.ClaimToken = uuid.New()
	if err := repo.Complete(ctx, stale); err != nil {
		t.Fatal(err)
	}
	firstFingerprint, secondFingerprint := bytes.Repeat([]byte{1}, 32), bytes.Repeat([]byte{2}, 32)
	for _, fingerprint := range [][]byte{firstFingerprint, firstFingerprint, nil, {}} {
		if err := repo.RecordAccepted(ctx, claimed[0], fingerprint); err != nil {
			t.Fatalf("record acceptance: %v", err)
		}
	}
	if _, err := db.Exec(ctx, `UPDATE message_push_outbox SET claim_expires_at=now()-interval '1 second' WHERE id=$1`, id); err != nil {
		t.Fatal(err)
	}
	reclaimed, err := repo.Claim(ctx, 1)
	if err != nil || len(reclaimed) != 1 || reclaimed[0].ClaimToken == claimed[0].ClaimToken {
		t.Fatalf("reclaim=%v err=%v", reclaimed, err)
	}
	if accepted := reclaimed[0].AcceptedEndpoints; len(accepted) != 1 || !bytes.Equal(accepted[0], firstFingerprint) {
		t.Fatalf("reclaimed acceptance=%x, want the recorded fingerprint once", accepted)
	}
	if err := repo.RecordAccepted(ctx, claimed[0], secondFingerprint); !errors.Is(err, messagepush.ErrClaimLost) {
		t.Fatalf("acceptance under a superseded claim: %v", err)
	}
	stale = claimed[0]
	stale.AcceptedEndpoints = [][]byte{bytes.Repeat([]byte{3}, 32)}
	if err := repo.Retry(ctx, stale); err != nil {
		t.Fatal(err)
	}
	var attempts int
	var token uuid.UUID
	if err := db.QueryRow(ctx, `SELECT attempt_count,claim_token FROM message_push_outbox WHERE id=$1`, id).Scan(&attempts, &token); err != nil {
		t.Fatal(err)
	}
	if attempts != 0 || token != reclaimed[0].ClaimToken {
		t.Fatalf("stale claim changed row attempts=%d token=%s", attempts, token)
	}
	// Simulate an acceptance whose individual write failed. Retry must merge
	// it with the recorded fingerprint, even if the caller omits that one.
	reclaimed[0].AcceptedEndpoints = [][]byte{secondFingerprint, secondFingerprint, nil, {}}
	if err := repo.Retry(ctx, reclaimed[0]); err != nil {
		t.Fatal(err)
	}
	if err := db.QueryRow(ctx, `SELECT attempt_count FROM message_push_outbox WHERE id=$1`, id).Scan(&attempts); err != nil {
		t.Fatal(err)
	}
	if attempts != 1 {
		t.Fatalf("attempts=%d, want 1", attempts)
	}
	if ready, err := repo.Claim(ctx, 1); err != nil || len(ready) != 0 {
		t.Fatalf("intent was claimed before backoff: events=%v err=%v", ready, err)
	}
	if _, err := db.Exec(ctx, `UPDATE message_push_outbox SET attempt_count=11,next_attempt_at=now() WHERE id=$1`, id); err != nil {
		t.Fatal(err)
	}
	finalAttempt, err := repo.Claim(ctx, 1)
	if err != nil || len(finalAttempt) != 1 {
		t.Fatalf("final attempt claim=%v err=%v", finalAttempt, err)
	}
	accepted := finalAttempt[0].AcceptedEndpoints
	if len(accepted) != 2 || !((bytes.Equal(accepted[0], firstFingerprint) && bytes.Equal(accepted[1], secondFingerprint)) ||
		(bytes.Equal(accepted[1], firstFingerprint) && bytes.Equal(accepted[0], secondFingerprint))) {
		t.Fatalf("acceptance after retry=%x, want both fingerprints once", accepted)
	}
	if err := repo.Retry(ctx, finalAttempt[0]); err != nil {
		t.Fatal(err)
	}
	var terminal bool
	if err := db.QueryRow(ctx, `SELECT processed_at IS NOT NULL FROM message_push_outbox WHERE id=$1`, id).Scan(&terminal); err != nil || !terminal {
		t.Fatalf("attempt limit terminal=%t err=%v", terminal, err)
	}
	if err := repo.RecordAccepted(ctx, finalAttempt[0], firstFingerprint); !errors.Is(err, messagepush.ErrClaimLost) {
		t.Fatalf("acceptance for a terminal intent: %v", err)
	}
	if _, err := db.Exec(ctx, `DELETE FROM message_push_outbox WHERE id=$1`, id); err != nil {
		t.Fatal(err)
	}
	if err := repo.RecordAccepted(ctx, finalAttempt[0], firstFingerprint); !errors.Is(err, messagepush.ErrIntentGone) {
		t.Fatalf("acceptance for a deleted intent: %v", err)
	}
	var otherClaim uuid.NullUUID
	if err := db.QueryRow(ctx, `SELECT claim_token FROM outbox_events`).Scan(&otherClaim); err != nil {
		t.Fatal(err)
	}
	if otherClaim.Valid {
		t.Fatal("message push claimed a conversation event")
	}
}

func TestMessagePushExpirySkipsActiveClaimsAndBatchesOldestFirst(t *testing.T) {
	db, ctx := isolatedPushDB(t)
	if _, err := db.Exec(ctx, `CREATE TABLE message_push_outbox (LIKE public.message_push_outbox INCLUDING ALL)`); err != nil {
		t.Fatal(err)
	}
	active, oldest, stale, live := uuid.New(), uuid.New(), uuid.New(), uuid.New()
	if _, err := db.Exec(ctx, `INSERT INTO message_push_outbox (id,message_id,conversation_id,sender_id,recipient_id,expires_at,claim_token,claim_expires_at)
		SELECT id, gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), now() + expiry,
			CASE WHEN lease IS NOT NULL THEN gen_random_uuid() END, now() + lease
		FROM (VALUES
			($1::uuid, interval '-3 hours', interval '1 minute'),
			($2::uuid, interval '-2 hours', NULL),
			($3::uuid, interval '-1 hour', interval '-1 minute'),
			($4::uuid, interval '1 hour', NULL)
		) AS intents(id, expiry, lease)`, active, oldest, stale, live); err != nil {
		t.Fatal(err)
	}
	repo := NewMessagePushOutbox(db, nil)
	assertState := func(id uuid.UUID, wantTerminal, wantClaimed bool) {
		t.Helper()
		var terminal, claimed bool
		if err := db.QueryRow(ctx, `SELECT processed_at IS NOT NULL, claim_token IS NOT NULL FROM message_push_outbox WHERE id=$1`, id).Scan(&terminal, &claimed); err != nil || terminal != wantTerminal || claimed != wantClaimed {
			t.Fatalf("intent %s terminal=%t claimed=%t err=%v, want terminal=%t claimed=%t", id, terminal, claimed, err, wantTerminal, wantClaimed)
		}
	}
	if n, err := repo.ExpirePending(ctx, 1); err != nil || n != 1 {
		t.Fatalf("first expiry batch=%d err=%v", n, err)
	}
	assertState(oldest, true, false)
	assertState(stale, false, true)
	if n, err := repo.ExpirePending(ctx, 500); err != nil || n != 1 {
		t.Fatalf("second expiry batch=%d err=%v", n, err)
	}
	assertState(stale, true, false)
	assertState(active, false, true)
	assertState(live, false, false)
}

func TestPurgeProcessedDeletesOnlyOldTerminalRowsInBoundedBatches(t *testing.T) {
	db, ctx := isolatedPushDB(t)
	_, err := db.Exec(ctx, `CREATE TABLE message_push_outbox (
		id uuid PRIMARY KEY, processed_at timestamptz, claim_token uuid,
		claim_expires_at timestamptz, message_id uuid NOT NULL
	);
	CREATE TABLE messages (id uuid PRIMARY KEY);
	CREATE TABLE push_subscriptions (id uuid PRIMARY KEY);
	CREATE INDEX message_push_outbox_processed_retention_idx
		ON message_push_outbox(processed_at, id) WHERE processed_at IS NOT NULL`)
	if err != nil {
		t.Fatal(err)
	}
	oldID, secondOldID, recentID, pendingID, activeClaimID, terminalActiveClaimID := uuid.New(), uuid.New(), uuid.New(), uuid.New(), uuid.New(), uuid.New()
	messageID, subscriptionID := uuid.New(), uuid.New()
	if _, err := db.Exec(ctx, `INSERT INTO messages VALUES($1)`, messageID); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(ctx, `INSERT INTO push_subscriptions VALUES($1)`, subscriptionID); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(ctx, `INSERT INTO message_push_outbox(id,processed_at,message_id) VALUES
		($1,now()-interval '32 days',$7),($2,now()-interval '31 days',$7),
		($3,now()-interval '29 days',$7),($4,NULL,$7),($5,NULL,$7),($6,now()-interval '32 days',$7)`,
		oldID, secondOldID, recentID, pendingID, activeClaimID, terminalActiveClaimID, messageID); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(ctx, `UPDATE message_push_outbox SET claim_token=$2, claim_expires_at=now()+interval '1 minute' WHERE id=$1 OR id=$3`, activeClaimID, uuid.New(), terminalActiveClaimID); err != nil {
		t.Fatal(err)
	}
	repo := NewMessagePushOutbox(db, nil)
	if n, err := repo.PurgeProcessed(ctx, 1); err != nil || n != 1 {
		t.Fatalf("first purge deleted=%d err=%v", n, err)
	}
	var oldExists, secondOldExists, recentExists, pendingExists, activeClaimExists, terminalActiveClaimExists bool
	for id, exists := range map[uuid.UUID]*bool{
		oldID: &oldExists, secondOldID: &secondOldExists, recentID: &recentExists,
		pendingID: &pendingExists, activeClaimID: &activeClaimExists, terminalActiveClaimID: &terminalActiveClaimExists,
	} {
		if err := db.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM message_push_outbox WHERE id=$1)`, id).Scan(exists); err != nil {
			t.Fatal(err)
		}
	}
	if oldExists || !secondOldExists || !recentExists || !pendingExists || !activeClaimExists || !terminalActiveClaimExists {
		t.Fatalf("after one-row batch: old=%t second_old=%t recent=%t pending=%t active_claim=%t terminal_active_claim=%t", oldExists, secondOldExists, recentExists, pendingExists, activeClaimExists, terminalActiveClaimExists)
	}
	if n, err := repo.PurgeProcessed(ctx, 500); err != nil || n != 1 {
		t.Fatalf("second purge deleted=%d err=%v", n, err)
	}
	if err := db.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM message_push_outbox WHERE id=$1 OR id=$2)`, oldID, secondOldID).Scan(&oldExists); err != nil || oldExists {
		t.Fatalf("eligible terminal rows remain=%t err=%v", oldExists, err)
	}
	for table, id := range map[string]uuid.UUID{"messages": messageID, "push_subscriptions": subscriptionID} {
		var exists bool
		if err := db.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM `+table+` WHERE id=$1)`, id).Scan(&exists); err != nil || !exists {
			t.Fatalf("%s row exists=%t err=%v", table, exists, err)
		}
	}
	canceled, cancel := context.WithCancel(ctx)
	cancel()
	if _, err := repo.PurgeProcessed(canceled, 100); err == nil {
		t.Fatal("PurgeProcessed with canceled context succeeded")
	}
}

type recordingMessagePushSender struct{ endpoints []string }

func (s *recordingMessagePushSender) Send(_ context.Context, _ []byte, subscription messagepush.Subscription) (int, error) {
	s.endpoints = append(s.endpoints, subscription.Endpoint)
	return 201, nil
}

type offlineMessagePushPresence struct{}

func (offlineMessagePushPresence) Online(context.Context, []uuid.UUID) (map[uuid.UUID]bool, error) {
	return nil, nil
}

func TestPushTargetsAndAttemptsResolveOnlyEligibleOwnedEndpoints(t *testing.T) {
	db, ctx := isolatedPushDB(t)
	_, err := db.Exec(ctx, `CREATE TABLE quiet_periods(user_id uuid,started_at timestamptz,ended_at timestamptz); CREATE TABLE users(id uuid PRIMARY KEY,display_name text NOT NULL,alert_mode text NOT NULL); CREATE TABLE messages(id uuid PRIMARY KEY,conversation_id uuid NOT NULL,sender_id uuid NOT NULL,sequence bigint NOT NULL,expires_at timestamptz); CREATE TABLE conversation_members(conversation_id uuid,user_id uuid,active boolean NOT NULL,visible_from_sequence bigint NOT NULL); CREATE TABLE devices(id uuid PRIMARY KEY,user_id uuid NOT NULL,revoked_at timestamptz); CREATE TABLE push_subscriptions(id uuid PRIMARY KEY,user_id uuid NOT NULL,device_id uuid NOT NULL,encryption_version text NOT NULL,encrypted_subscription bytea NOT NULL,endpoint_fingerprint bytea NOT NULL,vapid_key_id text,created_at timestamptz NOT NULL DEFAULT now());`)
	if err != nil {
		t.Fatal(err)
	}
	senderID, recipientID, conversationID, messageID, deviceID, secondDeviceID, subscriptionID, secondSubscriptionID := uuid.New(), uuid.New(), uuid.New(), uuid.New(), uuid.New(), uuid.New(), uuid.New(), uuid.New()
	endpoint := "https://fcm.googleapis.com/fcm/send/" + uuid.NewString()
	secondEndpoint := "https://fcm.googleapis.com/fcm/send/" + uuid.NewString()
	indexKey := bytes.Repeat([]byte{3}, 32)
	codec, err := pushcrypto.NewKeyring(map[string][]byte{"v1": make([]byte, 32), "v2": bytes.Repeat([]byte{2}, 32)}, "v2", indexKey)
	if err != nil {
		t.Fatal(err)
	}
	oldCodec, err := pushcrypto.NewKeyring(map[string][]byte{"v1": make([]byte, 32)}, "v1", indexKey)
	if err != nil {
		t.Fatal(err)
	}
	version, ciphertext, fingerprint, err := oldCodec.Seal(pushcrypto.Subscription{Endpoint: endpoint, P256DH: "p256", Auth: "auth"})
	if err != nil {
		t.Fatal(err)
	}
	secondVersion, secondCiphertext, secondFingerprint, err := codec.Seal(pushcrypto.Subscription{Endpoint: secondEndpoint, P256DH: "p256", Auth: "auth"})
	if err != nil {
		t.Fatal(err)
	}
	for _, query := range []struct {
		sql  string
		args []any
	}{
		{`INSERT INTO users VALUES($1,'Sender','off')`, []any{senderID}},
		{`INSERT INTO users VALUES($1,'Recipient','notifications')`, []any{recipientID}},
		{`ALTER TABLE messages ADD COLUMN deleted_at timestamptz`, nil},
		{`INSERT INTO messages VALUES($1,$2,$3,5,now()+interval '1 hour',NULL)`, []any{messageID, conversationID, senderID}},
		{`INSERT INTO conversation_members VALUES($1,$2,true,5)`, []any{conversationID, recipientID}},
		{`INSERT INTO devices VALUES($1,$2,NULL)`, []any{deviceID, recipientID}},
		{`INSERT INTO devices VALUES($1,$2,NULL)`, []any{secondDeviceID, recipientID}},
		{`INSERT INTO push_subscriptions(id,user_id,device_id,encryption_version,encrypted_subscription,endpoint_fingerprint,vapid_key_id) VALUES($1,$2,$3,$4,$5,$6,'current')`, []any{subscriptionID, recipientID, deviceID, version, ciphertext, fingerprint}},
		{`INSERT INTO push_subscriptions(id,user_id,device_id,encryption_version,encrypted_subscription,endpoint_fingerprint,vapid_key_id) VALUES($1,$2,$3,$4,$5,$6,'current')`, []any{secondSubscriptionID, recipientID, secondDeviceID, secondVersion, secondCiphertext, secondFingerprint}},
	} {
		if _, err := db.Exec(ctx, query.sql, query.args...); err != nil {
			t.Fatal(err)
		}
	}
	thirdDevice, thirdSubscription := uuid.New(), uuid.New()
	if _, err := db.Exec(ctx, `INSERT INTO devices VALUES($1,$2,NULL)`, thirdDevice, recipientID); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(ctx, `INSERT INTO push_subscriptions(id,user_id,device_id,encryption_version,encrypted_subscription,endpoint_fingerprint,vapid_key_id) VALUES($1,$2,$3,$4,$5,$6,'old')`, thirdSubscription, recipientID, thirdDevice, secondVersion, secondCiphertext, secondFingerprint); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(ctx, `ALTER TABLE messages ADD COLUMN created_at timestamptz DEFAULT now()-interval '1 minute'`); err != nil {
		t.Fatal(err)
	}
	repo := NewMessagePushOutbox(db, codec, "current")
	intent := messagepush.Intent{MessageID: messageID, ConversationID: conversationID, SenderID: senderID, RecipientID: recipientID, ExpiresAt: time.Now().Add(time.Hour)}
	targets, eligible, err := repo.Targets(ctx, intent)
	if err != nil || !eligible || len(targets) != 2 {
		t.Fatalf("eligible=%t targets=%v err=%v, want the two current registrations", eligible, targets, err)
	}
	if _, err := db.Exec(ctx, `INSERT INTO quiet_periods VALUES($1,now()-interval '2 minutes',now()-interval '30 seconds')`, recipientID); err != nil {
		t.Fatal(err)
	}
	if suppressed, eligible, err := repo.Targets(ctx, intent); err != nil || eligible || len(suppressed) > 0 {
		t.Fatalf("replayed quiet message eligible=%v err=%v", eligible, err)
	}
	if attempt, err := repo.ResolveTarget(ctx, intent, subscriptionID); err != nil || attempt.Eligible || attempt.Found {
		t.Fatalf("quiet message reached dispatch: eligible=%v found=%v err=%v", attempt.Eligible, attempt.Found, err)
	}
	if _, err := db.Exec(ctx, `DELETE FROM quiet_periods`); err != nil {
		t.Fatal(err)
	}
	fingerprints := make(map[uuid.UUID][]byte, len(targets))
	for _, target := range targets {
		fingerprints[target.SubscriptionID] = target.Fingerprint
	}
	if !bytes.Equal(fingerprints[subscriptionID], fingerprint) || !bytes.Equal(fingerprints[secondSubscriptionID], secondFingerprint) {
		t.Fatalf("incorrect target fingerprints: %x", fingerprints)
	}
	for id, want := range map[uuid.UUID]string{subscriptionID: endpoint, secondSubscriptionID: secondEndpoint} {
		attempt, err := repo.ResolveTarget(ctx, intent, id)
		if err != nil || !attempt.Eligible || !attempt.Found || attempt.SenderName != "Sender" ||
			attempt.Subscription.ID != id || attempt.Subscription.Endpoint != want ||
			!bytes.Equal(attempt.Subscription.Fingerprint, fingerprints[id]) {
			t.Fatalf("attempt for %s = %+v err=%v", id, attempt, err)
		}
	}
	assertMissing := func(id uuid.UUID) {
		t.Helper()
		if attempt, err := repo.ResolveTarget(ctx, intent, id); err != nil || !attempt.Eligible || attempt.Found {
			t.Fatalf("excluded subscription %s: attempt=%+v err=%v", id, attempt, err)
		}
	}
	assertMissing(thirdSubscription)
	// An unreadable current registration is still listed, and resolving a
	// different registration can succeed without opening it.
	if _, err := db.Exec(ctx, `UPDATE push_subscriptions SET vapid_key_id='current', encrypted_subscription='\x01' WHERE id=$1`, thirdSubscription); err != nil {
		t.Fatal(err)
	}
	if targets, eligible, err := repo.Targets(ctx, intent); err != nil || !eligible || len(targets) != 3 {
		t.Fatalf("targets=%v eligible=%t err=%v with unreadable credentials", targets, eligible, err)
	}
	if attempt, err := repo.ResolveTarget(ctx, intent, subscriptionID); err != nil || !attempt.Found {
		t.Fatalf("another registration's unreadable credentials affected resolution: %+v err=%v", attempt, err)
	}
	if _, err := repo.ResolveTarget(ctx, intent, thirdSubscription); err == nil {
		t.Fatal("resolving unreadable credentials succeeded")
	}
	if _, err := db.Exec(ctx, `UPDATE devices SET revoked_at=now() WHERE id=$1`, thirdDevice); err != nil {
		t.Fatal(err)
	}
	assertMissing(thirdSubscription)
	replacementEndpoint := "https://fcm.googleapis.com/fcm/send/" + uuid.NewString()
	replacementVersion, replacementCiphertext, replacementFingerprint, err := codec.Seal(pushcrypto.Subscription{Endpoint: replacementEndpoint, P256DH: "new-p256", Auth: "new-auth"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(ctx, `UPDATE push_subscriptions SET encryption_version=$2,encrypted_subscription=$3,endpoint_fingerprint=$4 WHERE id=$1`, subscriptionID, replacementVersion, replacementCiphertext, replacementFingerprint); err != nil {
		t.Fatal(err)
	}
	if err := repo.DeleteSubscription(ctx, subscriptionID, fingerprints[subscriptionID]); err != nil {
		t.Fatal(err)
	}
	attempt, err := repo.ResolveTarget(ctx, intent, subscriptionID)
	if err != nil || !attempt.Found || attempt.Subscription.Endpoint != replacementEndpoint || !bytes.Equal(attempt.Subscription.Fingerprint, replacementFingerprint) {
		t.Fatalf("replacement subscription did not survive stale delete: %+v err=%v", attempt, err)
	}
	// The unchanged registration already accepted this intent. The old
	// fingerprint for the replaced registration must not suppress a send.
	if _, err := db.Exec(ctx, `CREATE TABLE message_push_outbox (LIKE public.message_push_outbox INCLUDING ALL)`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(ctx, `INSERT INTO message_push_outbox
		(message_id,conversation_id,sender_id,recipient_id,expires_at,attempt_count,accepted_endpoint_fingerprints)
		VALUES($1,$2,$3,$4,now()+interval '1 hour',1,$5::bytea[])`,
		messageID, conversationID, senderID, recipientID, [][]byte{fingerprints[subscriptionID], fingerprints[secondSubscriptionID]}); err != nil {
		t.Fatal(err)
	}
	sender := &recordingMessagePushSender{}
	if err := messagepush.New(repo, offlineMessagePushPresence{}, sender).Process(ctx, 1); err != nil {
		t.Fatalf("dispatch retry: %v", err)
	}
	if len(sender.endpoints) != 1 || sender.endpoints[0] != replacementEndpoint {
		t.Fatalf("retry endpoints=%v, want only the replacement", sender.endpoints)
	}
	if err := repo.DeleteSubscription(ctx, subscriptionID, replacementFingerprint); err != nil {
		t.Fatal(err)
	}
	assertMissing(subscriptionID)
	if targets, eligible, err := repo.Targets(ctx, intent); err != nil || !eligible || len(targets) != 1 || targets[0].SubscriptionID != secondSubscriptionID {
		t.Fatalf("exact delete left targets=%v eligible=%t err=%v", targets, eligible, err)
	}
	assertIneligible := func(label string, event messagepush.Intent) {
		t.Helper()
		if targets, eligible, err := repo.Targets(ctx, event); err != nil || eligible || len(targets) != 0 {
			t.Fatalf("%s: eligible=%t targets=%v err=%v", label, eligible, targets, err)
		}
		if attempt, err := repo.ResolveTarget(ctx, event, secondSubscriptionID); err != nil || attempt.Eligible || attempt.Found {
			t.Fatalf("%s: attempt=%+v err=%v", label, attempt, err)
		}
	}
	if _, err := db.Exec(ctx, `UPDATE conversation_members SET visible_from_sequence=6 WHERE user_id=$1`, recipientID); err != nil {
		t.Fatal(err)
	}
	assertIneligible("invisible message", intent)
	if _, err := db.Exec(ctx, `UPDATE conversation_members SET visible_from_sequence=5 WHERE user_id=$1`, recipientID); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(ctx, `UPDATE users SET alert_mode='sounds' WHERE id=$1`, recipientID); err != nil {
		t.Fatal(err)
	}
	assertIneligible("sounds mode", intent)
	if _, err := db.Exec(ctx, `UPDATE users SET alert_mode='notifications' WHERE id=$1`, recipientID); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(ctx, `UPDATE messages SET deleted_at=now() WHERE id=$1`, messageID); err != nil {
		t.Fatal(err)
	}
	assertIneligible("deleted message", intent)
	if _, err := db.Exec(ctx, `UPDATE messages SET deleted_at=NULL WHERE id=$1`, messageID); err != nil {
		t.Fatal(err)
	}
	intent.ExpiresAt = time.Now().Add(-time.Second)
	assertIneligible("expired intent", intent)
	if _, err := db.Exec(ctx, `DELETE FROM messages WHERE id=$1`, messageID); err != nil {
		t.Fatal(err)
	}
	if _, _, err := repo.Targets(ctx, intent); !errors.Is(err, messagepush.ErrIntentGone) {
		t.Fatalf("planning for a deleted message: %v", err)
	}
	if _, err := repo.ResolveTarget(ctx, intent, secondSubscriptionID); !errors.Is(err, messagepush.ErrIntentGone) {
		t.Fatalf("resolving for a deleted message: %v", err)
	}
}
