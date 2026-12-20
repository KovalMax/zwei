package user

import (
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

type IdentitySettings struct {
	DisplayName  string     `json:"display_name"`
	Bio          string     `json:"bio"`
	Availability string     `json:"availability"`
	Until        *time.Time `json:"dnd_until"`
	Bubble       *string    `json:"bubble"`
	Background   *string    `json:"background"`
}

type IdentityChange struct {
	DisplayName  *string `json:"display_name"`
	Bio          *string `json:"bio"`
	Availability *string `json:"availability"`
	Minutes      *int    `json:"minutes"`
	Bubble       *string `json:"bubble"`
	Background   *string `json:"background"`
}

func (c *IdentityChange) Normalize() bool {
	if c.DisplayName != nil {
		name, ok := NormalizeDisplayName(strings.TrimSpace(*c.DisplayName))
		if !ok || strings.IndexFunc(name, unicode.IsControl) >= 0 {
			return false
		}
		c.DisplayName = &name
	}
	if c.Bio != nil {
		bio := strings.TrimSpace(*c.Bio)
		if utf8.RuneCountInString(bio) > 160 || strings.IndexFunc(bio, unicode.IsControl) >= 0 {
			return false
		}
		c.Bio = &bio
	}
	if c.Availability != nil {
		switch *c.Availability {
		case "online", "away", "invisible":
		case "dnd":
			if c.Minutes == nil {
				return false
			}
			switch *c.Minutes {
			case 0, 30, 60, 480:
			default:
				return false
			}
		default:
			return false
		}
	}
	if c.Minutes != nil && (c.Availability == nil || *c.Availability != "dnd") {
		return false
	}
	if c.Bubble != nil {
		switch *c.Bubble {
		case "Mint", "Sky", "Lilac", "Sand", "Stone":
		default:
			return false
		}
	}
	if c.Background != nil {
		switch *c.Background {
		case "Dots", "Plain", "Mist":
		default:
			return false
		}
	}
	return c.DisplayName != nil || c.Bio != nil || c.Availability != nil || c.Bubble != nil || c.Background != nil
}
