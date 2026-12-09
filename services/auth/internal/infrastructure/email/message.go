package email

import (
	"bytes"
	_ "embed"
	"encoding/base64"
	"fmt"
	"html/template"
	"io"
	"mime"
	"mime/multipart"
	"mime/quotedprintable"
	"net/mail"
	"net/textproto"
	"net/url"
	"strings"
	"time"
	"unicode"
)

// Copy of frontend-app/src/assets/zwei-app-icon-192.png, the canonical app
// icon. Keep it in sync so the auth image can embed it without frontend files.
//
//go:embed zwei-app-icon-192.png
var appIcon []byte

//go:embed account.html
var accountHTML string

// html/template strips comments in template source, including Outlook's
// conditional markup. Only these literal fragments bypass escaping.
var accountTemplate = template.Must(template.New("account").Funcs(template.FuncMap{
	"msoOpen": func() template.HTML {
		return `<!--[if mso]><table role="presentation" width="520" align="center"><tr><td><![endif]-->`
	},
	"msoClose": func() template.HTML {
		return `<!--[if mso]></td></tr></table><![endif]-->`
	},
}).Parse(accountHTML))

type accountMessage struct {
	Subject, Heading, Action, Greeting, Purpose, Expiry, Detail, Link, Code string
}

const expiresIn72Hours = "This link expires in 72 hours."

func greeting(displayName string) string {
	if displayName == "" {
		return "Hello,"
	}
	return "Hello " + displayName + ","
}

func (m accountMessage) plain() string {
	action := m.Action + ":\n" + m.Link
	if m.Code != "" {
		action = m.Action + ":\n" + m.Code
	}
	body := m.Greeting + "\n\n" + m.Purpose + "\n\n" + action + "\n\n" + m.Expiry
	if m.Detail != "" {
		body += " " + m.Detail
	}
	return body + "\n"
}

func validActionLink(link string) bool {
	// url.Parse can accept control characters in a fragment. Reject them
	// before placing the original link on a standalone plain-text line.
	if strings.ContainsFunc(link, unicode.IsControl) {
		return false
	}
	u, err := url.Parse(link)
	return err == nil && u.Hostname() != "" && u.User == nil &&
		(u.Scheme == "https" || u.Scheme == "http")
}

// parseMailbox never places a display name in an SMTP command. Re-parse the
// envelope address to reject forms that require quoting before use in <...>.
func parseMailbox(raw string) (*mail.Address, bool) {
	if strings.ContainsAny(raw, "\r\n") {
		return nil, false
	}
	address, err := mail.ParseAddress(raw)
	// Reserve space for either field name and keep each RFC 5322 header
	// below the hard limit of 998 octets.
	if err != nil || len(address.String()) > 990 {
		return nil, false
	}
	envelope, err := mail.ParseAddress(address.Address)
	return address, err == nil && envelope.Name == "" && envelope.Address == address.Address
}

func renderMessage(from, to *mail.Address, m accountMessage) ([]byte, error) {
	var message bytes.Buffer
	alternative := multipart.NewWriter(&message)
	fmt.Fprintf(&message, "From: %s\r\nTo: %s\r\nSubject: %s\r\nDate: %s\r\nMIME-Version: 1.0\r\nContent-Type: %s\r\n\r\n",
		from.String(), to.String(), m.Subject, time.Now().UTC().Format(time.RFC1123Z),
		mime.FormatMediaType("multipart/alternative", map[string]string{"boundary": alternative.Boundary()}))
	if err := writeTextPart(alternative, "text/plain", func(w io.Writer) error {
		_, err := io.WriteString(w, m.plain())
		return err
	}); err != nil {
		return nil, err
	}
	if err := writeRelatedPart(alternative, m); err != nil {
		return nil, err
	}
	if err := alternative.Close(); err != nil {
		return nil, err
	}
	return message.Bytes(), nil
}

func writeRelatedPart(alternative *multipart.Writer, m accountMessage) error {
	var body bytes.Buffer
	related := multipart.NewWriter(&body)
	// MIME boundaries already have sufficient entropy for a unique content ID.
	iconID := related.Boundary() + "@zwei.local"
	if err := writeTextPart(related, "text/html", func(w io.Writer) error {
		return accountTemplate.Execute(w, struct {
			accountMessage
			IconID string
		}{m, iconID})
	}); err != nil {
		return err
	}
	if err := writeIconPart(related, iconID); err != nil {
		return err
	}
	if err := related.Close(); err != nil {
		return err
	}
	part, err := alternative.CreatePart(textproto.MIMEHeader{
		"Content-Type": {mime.FormatMediaType("multipart/related", map[string]string{
			"boundary": related.Boundary(),
			"type":     "text/html",
		})},
	})
	if err != nil {
		return err
	}
	_, err = body.WriteTo(part)
	return err
}

func writeTextPart(parts *multipart.Writer, mediaType string, write func(io.Writer) error) error {
	part, err := parts.CreatePart(textproto.MIMEHeader{
		"Content-Type":              {mediaType + "; charset=UTF-8"},
		"Content-Transfer-Encoding": {"quoted-printable"},
	})
	if err != nil {
		return err
	}
	encoded := quotedprintable.NewWriter(part)
	if err := write(encoded); err != nil {
		return err
	}
	return encoded.Close()
}

func writeIconPart(parts *multipart.Writer, iconID string) error {
	part, err := parts.CreatePart(textproto.MIMEHeader{
		"Content-Type":              {"image/png"},
		"Content-Id":                {"<" + iconID + ">"},
		"Content-Disposition":       {"inline"},
		"Content-Transfer-Encoding": {"base64"},
	})
	if err != nil {
		return err
	}
	const lineLength = 76
	encoded := base64.StdEncoding.EncodeToString(appIcon)
	for len(encoded) > lineLength {
		if _, err := io.WriteString(part, encoded[:lineLength]+"\r\n"); err != nil {
			return err
		}
		encoded = encoded[lineLength:]
	}
	_, err = io.WriteString(part, encoded)
	return err
}
