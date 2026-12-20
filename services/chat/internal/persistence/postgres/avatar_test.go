package postgres

import (
	"os"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
)

func TestPictureAndBioFollowMembership(t *testing.T) {
	url := os.Getenv("ZWEI_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("set ZWEI_TEST_DATABASE_URL for PostgreSQL integration")
	}
	ctx := t.Context()
	db, err := pgxpool.New(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	owner, peer := uuid.New(), uuid.New()
	defer db.Exec(ctx, `DELETE FROM users WHERE id=ANY($1)`, []uuid.UUID{owner, peer})
	for _, id := range []uuid.UUID{owner, peer} {
		if _, err := db.Exec(ctx, `INSERT INTO users(id,email,password_hash,display_name,bio,kyc_status,email_verified_at)
			VALUES($1,$2,'test','Member','private',1,now())`, id, id.String()+"@example.test"); err != nil {
			t.Fatal(err)
		}
	}
	repo := NewConversationRepository(db, "integration")
	if err := repo.SetPicture(ctx, owner, owner, false, []byte("image")); err != nil {
		t.Fatal(err)
	}
	if _, _, err := repo.Picture(ctx, peer, owner, false); err != ErrNotFound {
		t.Fatalf("stranger access: %v", err)
	}
	group, err := repo.CreateGroup(ctx, owner, "Test", []uuid.UUID{peer})
	if err != nil {
		t.Fatal(err)
	}
	defer db.Exec(ctx, `DELETE FROM conversations WHERE id=$1`, group.ID)
	if err := repo.SetPicture(ctx, peer, group.ID, true, []byte("image")); err != ErrNotFound {
		t.Fatalf("non-owner changed picture: %v", err)
	}
	if err := repo.SetPicture(ctx, owner, group.ID, true, []byte("image")); err != nil {
		t.Fatal(err)
	}
	if data, bio, err := repo.Picture(ctx, peer, owner, false); err != nil || string(data) != "image" || bio != "private" {
		t.Fatalf("shared profile: %v", err)
	}
	if _, err := repo.RemoveMember(ctx, owner, group.ID, peer); err != nil {
		t.Fatal(err)
	}
	for id, isGroup := range map[uuid.UUID]bool{owner: false, group.ID: true} {
		if data, bio, err := repo.Picture(ctx, peer, id, isGroup); err != ErrNotFound || len(data) != 0 || bio != "" {
			t.Fatalf("removed member access: %v", err)
		}
	}
	if ids, err := repo.VisiblePictures(ctx, peer, []uuid.UUID{owner}, []uuid.UUID{group.ID}); err != nil || len(ids) != 0 {
		t.Fatalf("removed member lookup: %v %v", ids, err)
	}
}
