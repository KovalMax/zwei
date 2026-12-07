package messaging

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestMessageBodyFormatWireCompatibility(t *testing.T) {
	for _, tt := range []struct {
		format string
		want   bool
	}{{"", false}, {"basic_v1", true}} {
		wire, err := json.Marshal(Message{Body: "**literal**", BodyFormat: tt.format})
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(string(wire), `"body_format":"basic_v1"`) != tt.want || !strings.Contains(string(wire), `"body":"**literal**"`) {
			t.Fatalf("format %q encoded as %s", tt.format, wire)
		}
	}
}
