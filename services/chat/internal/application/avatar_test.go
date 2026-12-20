package application

import (
	"bytes"
	"image"
	"image/jpeg"
	"image/png"
	"testing"
)

func TestPictureDecodeAndMetadataRemoval(t *testing.T) {
	var raw bytes.Buffer
	if err := png.Encode(&raw, image.NewRGBA(image.Rect(0, 0, 360, 90))); err != nil {
		t.Fatal(err)
	}
	source := append(raw.Bytes(), []byte("private-trailer")...)
	picture, err := Avatar(t.Context(), source)
	if err != nil || bytes.Contains(picture, []byte("private-trailer")) {
		t.Fatalf("picture was not sanitized: %v", err)
	}
	cfg, err := jpeg.DecodeConfig(bytes.NewReader(picture))
	if err != nil || cfg.Width != 512 || cfg.Height != 512 {
		t.Fatalf("unexpected dimensions %+v: %v", cfg, err)
	}
	for _, invalid := range [][]byte{source[:40], []byte("<svg/>"), make([]byte, MaxAvatarBytes+1)} {
		if _, err := Avatar(t.Context(), invalid); err != ErrAvatar {
			t.Fatalf("invalid input: %v", err)
		}
	}
}
