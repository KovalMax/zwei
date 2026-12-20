package application

import (
	"bytes"
	"context"
	"errors"
	"image"
	"image/jpeg"
	_ "image/png"
)

const MaxAvatarBytes = 5 << 20

var ErrAvatar = errors.New("invalid avatar")

// Bound both compressed input and decoded pixels before allocating the raster.
// Only the recompressed center crop survives, never EXIF or the source file.
func Avatar(ctx context.Context, data []byte) ([]byte, error) {
	if len(data) > MaxAvatarBytes {
		return nil, ErrAvatar
	}
	cfg, format, err := image.DecodeConfig(bytes.NewReader(data))
	if err != nil || (format != "jpeg" && format != "png") || cfg.Width < 1 || cfg.Height < 1 || cfg.Width > 8192 || cfg.Height > 8192 || cfg.Width*cfg.Height > 12_000_000 {
		return nil, ErrAvatar
	}
	src, _, err := image.Decode(bytes.NewReader(data))
	if err != nil {
		return nil, ErrAvatar
	}
	const size = 512
	dst := image.NewRGBA(image.Rect(0, 0, size, size))
	side := min(cfg.Width, cfg.Height)
	dx, dy := (cfg.Width-side)/2, (cfg.Height-side)/2
	for y := 0; y < size; y++ {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		for x := 0; x < size; x++ {
			var red, green, blue, count uint32
			left, top := x*side/size, y*side/size
			for j := top; j < max(top+1, (y+1)*side/size); j++ {
				for i := left; i < max(left+1, (x+1)*side/size); i++ {
					r, g, b, a := src.At(dx+i, dy+j).RGBA()
					red += r + 65535 - a
					green += g + 65535 - a
					blue += b + 65535 - a
					count++
				}
			}
			offset := dst.PixOffset(x, y)
			dst.Pix[offset], dst.Pix[offset+1], dst.Pix[offset+2], dst.Pix[offset+3] = byte(red/count>>8), byte(green/count>>8), byte(blue/count>>8), 255
		}
	}
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, dst, &jpeg.Options{Quality: 86}); err != nil {
		return nil, ErrAvatar
	}
	return buf.Bytes(), nil
}
