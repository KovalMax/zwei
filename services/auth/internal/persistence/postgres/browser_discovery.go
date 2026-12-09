package postgres

import (
	"context"

	"github.com/KovalMax/zwei/services/auth/internal/application"
)

// BrowserV2EpochActive checks primary state before admitting an old route.
// Credential mutations also enforce the epoch inside their transactions.
func (r *Repository) BrowserV2EpochActive(ctx context.Context) (bool, error) {
	var active bool
	err := r.db.QueryRow(ctx, `SELECT epoch = 2 FROM browser_session_protocol WHERE singleton`).Scan(&active)
	return active, err
}

// BrowserV3EpochActive is read-only. The current schema holds epoch 2.
func (r *Repository) BrowserV3EpochActive(ctx context.Context) (bool, error) {
	var active bool
	err := r.db.QueryRow(ctx, `SELECT epoch = $1 FROM browser_session_protocol WHERE singleton`, BrowserCookieScopeEpoch).Scan(&active)
	return active, err
}

var _ application.BrowserHeadDiscovery = (*Repository)(nil)
var _ application.BrowserCandidateDiscovery = (*Repository)(nil)
var _ application.BrowserRefreshReferenceReader = (*Repository)(nil)

// ReferencedBrowserRefreshHashes is a bounded primary-database snapshot. Any
// token still referenced by a session or head is retained, even if expired or
// revoked; no user or session data is returned.
func (r *Repository) ReferencedBrowserRefreshHashes(ctx context.Context, hashes [][]byte) ([][]byte, error) {
	if len(hashes) == 0 || len(hashes) > application.MaxV2RefreshCandidates {
		return nil, application.ErrInvalidInput
	}
	for _, hash := range hashes {
		if len(hash) != 32 {
			return nil, application.ErrInvalidInput
		}
	}
	rows, err := r.db.Query(ctx, `SELECT refresh_token_hash FROM sessions WHERE refresh_token_hash=ANY($1::bytea[]) UNION SELECT current_refresh_hash FROM browser_auth_heads WHERE current_refresh_hash=ANY($1::bytea[])`, hashes)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var result [][]byte
	for rows.Next() {
		var hash []byte
		if err = rows.Scan(&hash); err != nil {
			return nil, err
		}
		result = append(result, hash)
	}
	if err = rows.Err(); err != nil {
		return nil, err
	}
	return result, nil
}

// Candidate discovery is a bounded snapshot. Mutations must revalidate proof.
func (r *Repository) DiscoverBrowserCandidates(ctx context.Context, hashes [][]byte) ([]application.BrowserCandidateHead, error) {
	if len(hashes) == 0 || len(hashes) > application.MaxV2RefreshCandidates {
		return nil, application.ErrInvalidInput
	}
	for _, hash := range hashes {
		if len(hash) != 32 {
			return nil, application.ErrInvalidInput
		}
	}
	rows, err := r.db.Query(ctx, `SELECT h.browser_id,h.generation,u.display_name,h.current_refresh_hash
 FROM browser_auth_heads h JOIN sessions s ON s.refresh_token_hash=h.current_refresh_hash AND s.user_id=h.user_id
 JOIN users u ON u.id=s.user_id
 JOIN browser_session_protocol p ON p.singleton AND p.epoch=h.protocol_epoch
 WHERE h.current_refresh_hash=ANY($1::bytea[]) AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp() AND s.user_session_version=u.session_version
 AND h.protocol_epoch=2
 AND (h.otp_fence_id IS NULL OR EXISTS (SELECT 1 FROM login_otp_fence_records f WHERE f.challenge_id=h.otp_fence_id AND f.fenced_at IS NULL))
 ORDER BY h.browser_id LIMIT $2`, hashes, application.MaxV2RefreshCandidates+1)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var heads []application.BrowserCandidateHead
	for rows.Next() {
		var head application.BrowserCandidateHead
		if err := rows.Scan(&head.BrowserID, &head.Generation, &head.DisplayName, &head.RefreshHash); err != nil {
			return nil, err
		}
		heads = append(heads, head)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if len(heads) > application.MaxV2RefreshCandidates {
		return nil, application.ErrRefreshToken
	}
	return heads, nil
}

// Discovery is a snapshot only; all write operations revalidate under locks.
func (r *Repository) DiscoverBrowserHead(ctx context.Context, hashes [][]byte) (application.BrowserHead, error) {
	if len(hashes) == 0 || len(hashes) > application.MaxV2RefreshCandidates {
		return application.BrowserHead{}, application.ErrInvalidInput
	}
	for _, hash := range hashes {
		if len(hash) != 32 {
			return application.BrowserHead{}, application.ErrInvalidInput
		}
	}
	rows, err := r.db.Query(ctx, `SELECT h.browser_id,h.generation,h.current_refresh_hash
 FROM browser_auth_heads h JOIN sessions s ON s.refresh_token_hash=h.current_refresh_hash AND s.user_id=h.user_id
 JOIN users u ON u.id=s.user_id
 JOIN browser_session_protocol p ON p.singleton AND p.epoch=h.protocol_epoch
 WHERE h.current_refresh_hash=ANY($1::bytea[]) AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp() AND s.user_session_version=u.session_version
 AND h.protocol_epoch=2
 AND (h.otp_fence_id IS NULL OR EXISTS (SELECT 1 FROM login_otp_fence_records f WHERE f.challenge_id=h.otp_fence_id AND f.fenced_at IS NULL))
 LIMIT 2`, hashes)
	if err != nil {
		return application.BrowserHead{}, err
	}
	defer rows.Close()
	var head application.BrowserHead
	count := 0
	for rows.Next() {
		count++
		if err := rows.Scan(&head.BrowserID, &head.Generation, &head.RefreshHash); err != nil {
			return application.BrowserHead{}, err
		}
	}
	if err := rows.Err(); err != nil {
		return application.BrowserHead{}, err
	}
	if count == 0 {
		return application.BrowserHead{}, application.ErrNoLiveBrowserHead
	}
	if count != 1 {
		return application.BrowserHead{}, application.ErrRefreshToken
	}
	return head, nil
}
