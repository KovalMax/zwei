package email_test

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"html"
	"io"
	"mime"
	"mime/multipart"
	"mime/quotedprintable"
	"net"
	"net/mail"
	"net/textproto"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/KovalMax/zwei/services/auth/internal/infrastructure/email"
)

func TestSMTPDeliversBrandedAccountEmails(t *testing.T) {
	const recipient = "recipient@example.test"
	const name = `Zoë & <b>"Z"</b>`
	for _, tt := range []struct {
		name, subject, heading, action, link, purpose, expiry, detail string
		send                                                          func(context.Context, *email.SMTP, string) error
	}{
		{
			name: "activation", subject: "Activate your Zwei account", heading: "Activate your account",
			action: "Activate account", link: "https://chat.example.test/activate?token=test%2Fvalue",
			purpose: "Your Zwei account has been approved.", expiry: "This link expires in 72 hours.",
			send: func(ctx context.Context, s *email.SMTP, link string) error {
				return s.SendActivation(ctx, recipient, name, link)
			},
		},
		{
			name: "password setup", subject: "Set your Zwei account password", heading: "Set your account password",
			action: "Set password", link: "https://chat.example.test/activate#setup=test_value",
			purpose: "Choose a password to finish setting up your Zwei account.", expiry: "This link expires in 72 hours.",
			detail: "Completing password setup activates your account and signs you in automatically.",
			send: func(ctx context.Context, s *email.SMTP, link string) error {
				return s.SendPasswordSetup(ctx, recipient, name, link)
			},
		},
		{
			name: "invitation", subject: "Your Zwei invitation", heading: "You’re invited to Zwei",
			action: "Create account", link: "https://chat.example.test/sign-up?invite=1&code=test%2Bvalue%3D",
			purpose: "You have been invited to Zwei.", expiry: "This invitation expires in 7 days.",
			send: func(ctx context.Context, s *email.SMTP, link string) error {
				return s.SendInvitation(ctx, recipient, link)
			},
		},
	} {
		t.Run(tt.name, func(t *testing.T) {
			host, port, delivered := captureSMTP(t, "")
			sender := email.NewSMTP(host, port, "noreply@example.test", "", "")
			ctx, cancel := context.WithTimeout(t.Context(), 4*time.Second)
			defer cancel()
			if err := tt.send(ctx, sender, tt.link); err != nil {
				t.Fatalf("send: %v", err)
			}
			delivery := <-delivered
			if delivery.from != "MAIL FROM:<noreply@example.test>" || delivery.to != "RCPT TO:<"+recipient+">" {
				t.Fatal("unexpected SMTP envelope")
			}
			message, err := mail.ReadMessage(strings.NewReader(delivery.data))
			if err != nil {
				t.Fatal(err)
			}
			for field, want := range map[string]string{"From": "noreply@example.test", "To": recipient} {
				address, err := mail.ParseAddress(message.Header.Get(field))
				if err != nil || address.Address != want {
					t.Fatalf("incorrect %s header", field)
				}
			}
			if message.Header.Get("Subject") != tt.subject || message.Header.Get("MIME-Version") != "1.0" {
				t.Fatal("unexpected subject or MIME version")
			}
			alternative := multipart.NewReader(message.Body, mediaParams(t, message.Header.Get("Content-Type"), "multipart/alternative")["boundary"])
			plain := textPart(t, alternative, "text/plain")
			cut := strings.NewReplacer("\r\n", "\n").Replace(plain)
			greeting := "Hello,"
			if tt.name != "invitation" {
				greeting = "Hello " + name + ","
			}
			for _, want := range []string{greeting, tt.purpose, tt.action + ":\n" + tt.link + "\n", tt.expiry, tt.detail} {
				if !strings.Contains(cut, want) {
					t.Fatalf("plain text missing expected content %q", want)
				}
			}

			relatedPart := nextPart(t, alternative)
			relatedParams := mediaParams(t, relatedPart.Header.Get("Content-Type"), "multipart/related")
			if relatedParams["type"] != "text/html" {
				t.Fatal("related root must be HTML")
			}
			related := multipart.NewReader(relatedPart, relatedParams["boundary"])
			htmlBody := textPart(t, related, "text/html")
			msoOpen := `<!--[if mso]><table role="presentation" width="520" align="center"><tr><td><![endif]-->`
			msoClose := `<!--[if mso]></td></tr></table><![endif]-->`
			if open, close := strings.Index(htmlBody, msoOpen), strings.Index(htmlBody, msoClose); open < 0 || open >= close {
				t.Fatal("classic Outlook fixed-width wrapper missing from delivered HTML")
			}
			if !strings.Contains(htmlBody, "<h1") || !strings.Contains(htmlBody, tt.heading) ||
				!strings.Contains(htmlBody, greetingHTML(tt.name == "invitation", name)) {
				t.Fatal("HTML heading or escaped greeting missing")
			}
			if strings.Contains(htmlBody, "<b>\"Z\"</b>") {
				t.Fatal("display name interpreted as markup")
			}
			for _, want := range []string{tt.purpose, tt.expiry, tt.detail, ">Zwei<"} {
				if !strings.Contains(htmlBody, want) {
					t.Fatalf("HTML missing expected content %q", want)
				}
			}
			anchors := regexp.MustCompile(`<a\b[^>]*\bhref="([^"]+)"[^>]*>([^<]+)</a>`).FindAllStringSubmatch(htmlBody, -1)
			if len(anchors) != 1 || html.UnescapeString(anchors[0][1]) != tt.link || strings.TrimSpace(anchors[0][2]) != tt.action {
				t.Fatal("expected one action link with the exact destination")
			}
			image := nextPart(t, related)
			mediaParams(t, image.Header.Get("Content-Type"), "image/png")
			mediaParams(t, image.Header.Get("Content-Disposition"), "inline")
			if image.Header.Get("Content-Transfer-Encoding") != "base64" {
				t.Fatal("inline image is not base64-encoded")
			}
			images := regexp.MustCompile(`<img\b[^>]*\bsrc="([^"]+)"`).FindAllStringSubmatch(htmlBody, -1)
			cid := image.Header.Get("Content-ID")
			if len(images) != 1 || !strings.HasPrefix(cid, "<") || !strings.HasSuffix(cid, ">") ||
				images[0][1] != "cid:"+strings.Trim(cid, "<>") {
				t.Fatal("expected exactly one image referencing its bundled content ID")
			}
			raw := readPart(t, image)
			for line := range strings.SplitSeq(raw, "\r\n") {
				if len(line) > 76 {
					t.Fatal("base64 MIME line exceeds 76 characters")
				}
			}
			png, err := base64.StdEncoding.DecodeString(raw)
			if err != nil {
				t.Fatal(err)
			}
			// SHA-256 of frontend-app/src/assets/zwei-app-icon-192.png.
			hash := sha256.Sum256(png)
			if hex.EncodeToString(hash[:]) != "3fc10f1c10503216cfb632d6d6799fb8b8b7ea3edf8c7f8a18e7919d9e8c6e3f" {
				t.Fatal("inline image differs from the Zwei app icon")
			}
			for _, parts := range []*multipart.Reader{related, alternative} {
				if _, err := parts.NextPart(); err != io.EOF {
					t.Fatal("unexpected additional MIME part or malformed closing boundary")
				}
			}
		})
	}
}

func TestSMTPRejectsHeaderInjectionWithoutDialing(t *testing.T) {
	for _, tt := range []struct{ name, from, to, want string }{
		{"sender", "sender@example.test\r\nBcc: victim@example.test", "recipient@example.test", "invalid email sender"},
		{"recipient", "sender@example.test", "recipient@example.test\r\nBcc: victim@example.test", "invalid email recipient"},
	} {
		t.Run(tt.name, func(t *testing.T) {
			sender := email.NewSMTP("127.0.0.1", "0", tt.from, "", "")
			err := sender.SendInvitation(t.Context(), tt.to, "https://chat.example.test/sign-up?invite=1&code=test")
			if err == nil || err.Error() != tt.want {
				t.Fatal("expected a safe validation error before dialing")
			}
		})
	}
}

func TestSMTPDoesNotExposeRejectionText(t *testing.T) {
	host, port, _ := captureSMTP(t, "private SMTP reply with sensitive details")
	sender := email.NewSMTP(host, port, "noreply@example.test", "", "")
	ctx, cancel := context.WithTimeout(t.Context(), 4*time.Second)
	defer cancel()
	err := sender.SendInvitation(ctx, "recipient@example.test", "https://chat.example.test/sign-up?invite=1&code=test")
	if err == nil || err.Error() != "smtp: submit message failed" {
		t.Fatal("expected a safe submission error")
	}
}

func TestSMTPRejectsInvalidActionLinkWithoutExposingIt(t *testing.T) {
	sender := email.NewSMTP("127.0.0.1", "0", "noreply@example.test", "", "")
	for _, link := range []string{
		"javascript:confidential_value",
		"https://chat.example.test/activate#setup=confidential_value\r\n",
	} {
		err := sender.SendPasswordSetup(t.Context(), "recipient@example.test", "Test", link)
		if err == nil || err.Error() != "invalid email action link" {
			t.Fatal("expected a safe validation error before dialing")
		}
	}
}

func greetingHTML(invitation bool, name string) string {
	if invitation {
		return "Hello,"
	}
	return "Hello " + html.EscapeString(name) + ","
}

func mediaParams(t *testing.T, header, want string) map[string]string {
	t.Helper()
	got, params, err := mime.ParseMediaType(header)
	if err != nil || got != want {
		t.Fatalf("expected MIME type %s, got %q (%v)", want, got, err)
	}
	return params
}

func nextPart(t *testing.T, reader *multipart.Reader) *multipart.Part {
	t.Helper()
	part, err := reader.NextPart()
	if err != nil {
		t.Fatal(err)
	}
	return part
}

func readPart(t *testing.T, part io.Reader) string {
	t.Helper()
	data, err := io.ReadAll(part)
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

func textPart(t *testing.T, reader *multipart.Reader, want string) string {
	t.Helper()
	part, err := reader.NextRawPart()
	if err != nil {
		t.Fatal(err)
	}
	params := mediaParams(t, part.Header.Get("Content-Type"), want)
	if !strings.EqualFold(params["charset"], "utf-8") || part.Header.Get("Content-Transfer-Encoding") != "quoted-printable" {
		t.Fatal("expected quoted-printable UTF-8")
	}
	return readPart(t, quotedprintable.NewReader(part))
}

type smtpDelivery struct{ from, to, data string }

// captureSMTP speaks the minimal SMTP conversation needed to capture what the
// public adapter sends. It neither uses Mailpit nor touches the dev stack.
func captureSMTP(t *testing.T, rejection string) (host, port string, result <-chan smtpDelivery) {
	t.Helper()
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	delivered := make(chan smtpDelivery, 1)
	stopped := make(chan error, 1)
	go func() {
		defer close(delivered)
		stopped <- serveSMTP(listener, delivered, rejection)
	}()
	t.Cleanup(func() {
		_ = listener.Close()
		if err := <-stopped; err != nil && !t.Failed() {
			t.Errorf("fake SMTP: %v", err)
		}
	})
	address := listener.Addr().(*net.TCPAddr)
	return address.IP.String(), fmt.Sprint(address.Port), delivered
}

func serveSMTP(listener net.Listener, delivered chan<- smtpDelivery, rejection string) error {
	conn, err := listener.Accept()
	if err != nil {
		return err
	}
	defer conn.Close()
	if err := conn.SetDeadline(time.Now().Add(5 * time.Second)); err != nil {
		return err
	}
	smtp := textproto.NewConn(conn)
	replies := []string{"220 test ESMTP", "250 test", "250 sender accepted", "250 recipient accepted", "354 proceed"}
	commands := []string{"EHLO ", "MAIL FROM:", "RCPT TO:", "DATA"}
	lines := make([]string, 0, len(commands))
	for i, command := range commands {
		if err := smtp.PrintfLine("%s", replies[i]); err != nil {
			return err
		}
		line, err := smtp.ReadLine()
		if err != nil {
			return err
		}
		if !strings.HasPrefix(line, command) {
			return fmt.Errorf("unexpected command at stage %d", i)
		}
		lines = append(lines, line)
	}
	if err := smtp.PrintfLine("%s", replies[len(commands)]); err != nil {
		return err
	}
	// Read through DotReader to handle SMTP transparency and restore CRLF for
	// testing the MIME line wrapping on the wire.
	data, err := smtp.ReadDotBytes()
	if err != nil {
		return err
	}
	delivered <- smtpDelivery{from: lines[1], to: lines[2], data: strings.ReplaceAll(string(data), "\n", "\r\n")}
	if rejection != "" {
		return smtp.PrintfLine("554 %s", rejection)
	}
	if err := smtp.PrintfLine("250 queued"); err != nil {
		return err
	}
	line, err := smtp.ReadLine()
	if err != nil {
		return err
	}
	if line != "QUIT" {
		return fmt.Errorf("expected QUIT after delivery")
	}
	return smtp.PrintfLine("221 closing")
}
