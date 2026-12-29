package main

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"strings"
	"testing"

	"github.com/KovalMax/zwei/services/realtime/internal/application"
)

type expiryProbe struct {
	direct, group, notify, ack error
	acknowledged               int
}

func (p *expiryProbe) ExpireCalls(context.Context) ([]application.Call, error) {
	return nil, p.direct
}

func (p *expiryProbe) ExpireGroupRooms(context.Context, int) ([]application.GroupRoom, error) {
	return []application.GroupRoom{{}}, p.group
}

func (p *expiryProbe) AckExpiredGroupRoom(context.Context, application.GroupRoom) error {
	p.acknowledged++
	return p.ack
}

func (*expiryProbe) NotifyExpiredCalls(context.Context, []application.Call) {}

func (p *expiryProbe) NotifyExpiredGroupRoom(context.Context, application.GroupRoom) error {
	return p.notify
}

func TestExpiryFailuresAreRedactedAndUnpublishedRoomsRemainPending(t *testing.T) {
	var buf bytes.Buffer
	logger := slog.New(slog.NewJSONHandler(&buf, nil))
	err := errors.New("private details")
	p := &expiryProbe{direct: err, group: err}
	run := func() { processCallExpiries(t.Context(), p, p, logger) }
	run()
	p.direct, p.group, p.notify = nil, nil, err
	run()
	if p.acknowledged != 0 {
		t.Fatal("acknowledged an unpublished expiry")
	}
	p.notify, p.ack = nil, err
	run()
	p.ack = nil
	run()
	if p.acknowledged != 2 || strings.Contains(buf.String(), "private") || strings.Count(buf.String(), "\n") != 4 {
		t.Fatal("unexpected recovery or logging")
	}
	for _, stage := range []string{"direct", "group", "notify", "ack"} {
		if !strings.Contains(buf.String(), `"stage":"`+stage+`"`) {
			t.Errorf("missing failure for %s", stage)
		}
	}
}
