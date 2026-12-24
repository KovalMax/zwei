package email

import (
	"context"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"html"
	"io"
	"mime"
	"mime/multipart"
	"mime/quotedprintable"
	"net"
	"net/http"
	"net/http/httptest"
	"net/mail"
	"net/textproto"
	"regexp"
	"strings"
	"testing"
	"time"
)

func TestSMTPDeliversBrandedAccountEmails(t *testing.T) {
	const recipient = "recipient@example.test"
	const name = `Zoë & <b>"Z"</b>`
	for _, tt := range []struct {
		name, subject, heading, action, link, purpose, expiry, detail string
		send                                                          func(context.Context, *SMTP, string) error
	}{
		{
			name: "activation", subject: "Activate your Zwei account", heading: "Activate your account",
			action: "Activate account", link: "https://chat.example.test/activate?token=test%2Fvalue",
			purpose: "Your Zwei account has been approved.", expiry: "This link expires in 72 hours.",
			send: func(ctx context.Context, s *SMTP, link string) error {
				return s.SendActivation(ctx, recipient, name, link)
			},
		},
		{
			name: "password setup", subject: "Set your Zwei account password", heading: "Set your account password",
			action: "Set password", link: "https://chat.example.test/activate#setup=test_value",
			purpose: "Choose a password to finish setting up your Zwei account.", expiry: "This link expires in 72 hours.",
			detail: "Completing password setup activates your account and signs you in automatically.",
			send: func(ctx context.Context, s *SMTP, link string) error {
				return s.SendPasswordSetup(ctx, recipient, name, link)
			},
		},
		{
			name: "invitation", subject: "Your Zwei invitation", heading: "You’re invited to Zwei",
			action: "Create account", link: "https://chat.example.test/sign-up?invite=1&code=test%2Bvalue%3D",
			purpose: "You have been invited to Zwei.", expiry: "This invitation expires in 7 days.",
			send: func(ctx context.Context, s *SMTP, link string) error {
				return s.SendInvitation(ctx, recipient, link)
			},
		},
	} {
		t.Run(tt.name, func(t *testing.T) {
			host, port, delivered := captureSMTP(t, "")
			sender := NewSMTP(host, port, "noreply@example.test", "", "")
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
			if hex.EncodeToString(hash[:]) != "dc29dd8e99a3084c5c3d05787627769a70614f12c4cfab3a86f648968ab0afa3" {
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

func TestSMTPDeliversBrandedLoginCode(t *testing.T) {
	host, port, delivered := captureSMTP(t, "")
	sender := NewSMTP(host, port, "noreply@example.test", "", "")
	// The loopback fake stands in for the explicitly configured Mailpit relay.
	sender.host = "mailpit"
	if err := sender.EnableLocalMailpitLogin(); err != nil {
		t.Fatal(err)
	}
	if err := sender.SendLoginCode(t.Context(), "recipient@example.test", "00123456"); err != nil {
		t.Fatal(err)
	}
	message, err := mail.ReadMessage(strings.NewReader((<-delivered).data))
	if err != nil {
		t.Fatal(err)
	}
	if message.Header.Get("Subject") != "Your Zwei sign-in code" {
		t.Fatal("unexpected subject")
	}
	alternative := multipart.NewReader(message.Body, mediaParams(t, message.Header.Get("Content-Type"), "multipart/alternative")["boundary"])
	plain := textPart(t, alternative, "text/plain")
	relatedPart := nextPart(t, alternative)
	related := multipart.NewReader(relatedPart, mediaParams(t, relatedPart.Header.Get("Content-Type"), "multipart/related")["boundary"])
	htmlBody := textPart(t, related, "text/html")
	for _, body := range []string{plain, htmlBody} {
		for _, want := range []string{"00123456", "10 minutes", "If you did not request"} {
			if !strings.Contains(body, want) {
				t.Fatal("login code email missing expected content")
			}
		}
	}
	if !strings.Contains(htmlBody, ">Zwei<") || !strings.Contains(htmlBody, "cid:") || strings.Contains(htmlBody, "<a ") {
		t.Fatal("login email must use the branded template without an action link")
	}
	for _, code := range []string{"123", "1234567\n", "１２３４５６７８"} {
		if err := sender.SendLoginCode(t.Context(), "recipient@example.test", code); err == nil {
			t.Fatal("accepted malformed login code")
		}
	}
}

func TestSMTPRejectsHeaderInjectionWithoutDialing(t *testing.T) {
	for _, tt := range []struct{ name, from, to, want string }{
		{"sender", "sender@example.test\r\nBcc: victim@example.test", "recipient@example.test", "invalid email sender"},
		{"recipient", "sender@example.test", "recipient@example.test\r\nBcc: victim@example.test", "invalid email recipient"},
	} {
		t.Run(tt.name, func(t *testing.T) {
			sender := NewSMTP("127.0.0.1", "0", tt.from, "", "")
			err := sender.SendInvitation(t.Context(), tt.to, "https://chat.example.test/sign-up?invite=1&code=test")
			if err == nil || err.Error() != tt.want {
				t.Fatal("expected a safe validation error before dialing")
			}
		})
	}
}

func TestSMTPDoesNotExposeRejectionText(t *testing.T) {
	host, port, _ := captureSMTP(t, "private SMTP reply with sensitive details")
	sender := NewSMTP(host, port, "noreply@example.test", "", "")
	ctx, cancel := context.WithTimeout(t.Context(), 4*time.Second)
	defer cancel()
	err := sender.SendInvitation(ctx, "recipient@example.test", "https://chat.example.test/sign-up?invite=1&code=test")
	if err == nil || err.Error() != "smtp: submit message failed" {
		t.Fatal("expected a safe submission error")
	}
}

// The reply to the message decides whether the relay has it. Whatever happens to
// the connection before or after that reply must not blur the result.
func TestSMTPResultFollowsTheMessageReply(t *testing.T) {
	for _, tt := range []struct {
		name   string
		finish func(relay *textproto.Conn, cancel func(), deadline time.Time) error
		want   string // the send error, empty once the relay has the message
	}{
		{"connection lost before the reply", func(*textproto.Conn, func(), time.Time) error { return nil }, "smtp: submit message failed"},
		{"QUIT refused", func(relay *textproto.Conn, _ func(), _ time.Time) error {
			if err := acceptSMTP(relay); err != nil {
				return err
			}
			return relay.PrintfLine("421 relay closing connection")
		}, ""},
		{"connection lost during QUIT", func(relay *textproto.Conn, _ func(), _ time.Time) error { return acceptSMTP(relay) }, ""},
		{"cancelled during QUIT", func(relay *textproto.Conn, cancel func(), deadline time.Time) error {
			if err := acceptSMTP(relay); err != nil {
				return err
			}
			cancel()
			if _, err := relay.ReadLine(); !errors.Is(err, io.EOF) {
				return fmt.Errorf("expected sender to close after cancellation, got %v", err)
			}
			// A sender stuck waiting for the QUIT reply also closes at its deadline.
			if !time.Now().Before(deadline) {
				return errors.New("sender stayed connected until its original deadline")
			}
			return nil
		}, ""},
	} {
		t.Run(tt.name, func(t *testing.T) {
			deadline := time.Now().Add(4 * time.Second)
			ctx, cancel := context.WithDeadline(t.Context(), deadline)
			defer cancel()
			host, port, _ := captureSMTPUntil(t, func(relay *textproto.Conn) error {
				return tt.finish(relay, cancel, deadline)
			})
			sender := NewSMTP(host, port, "sender@example.test", "", "")
			got := ""
			if err := sender.SendPasswordSetup(ctx, "recipient@example.test", "Test", "https://chat.example.test/activate#setup=test_value"); err != nil {
				got = err.Error()
			}
			if got != tt.want {
				t.Fatalf("send error = %q, want %q", got, tt.want)
			}
		})
	}
}

func TestSMTPCancellationInterruptsStalledNetwork(t *testing.T) {
	for _, stage := range []string{"greeting", "data"} {
		t.Run(stage, func(t *testing.T) {
			listener, err := net.Listen("tcp", "127.0.0.1:0")
			if err != nil {
				t.Fatal(err)
			}
			defer listener.Close()
			ready := make(chan struct{})
			go func() {
				c, err := listener.Accept()
				if err != nil {
					return
				}
				defer c.Close()
				p := textproto.NewConn(c)
				if stage == "data" {
					_ = p.PrintfLine("220 test")
					_, _ = p.ReadLine()
					_ = p.PrintfLine("250 test")
					_, _ = p.ReadLine()
					_ = p.PrintfLine("250 ok")
					_, _ = p.ReadLine()
					_ = p.PrintfLine("250 ok")
					_, _ = p.ReadLine()
					_ = p.PrintfLine("354 continue")
					for {
						line, e := p.ReadLine()
						if e != nil || line == "." {
							break
						}
					}
				}
				close(ready)
				_, _ = p.ReadLine()
			}()
			host, port, _ := net.SplitHostPort(listener.Addr().String())
			sender := NewSMTP(host, port, "sender@example.test", "", "")
			ctx, cancel := context.WithCancel(t.Context())
			done := make(chan error, 1)
			go func() {
				done <- sender.SendInvitation(ctx, "recipient@example.test", "https://chat.example.test/sign-up")
			}()
			select {
			case <-ready:
			case <-time.After(time.Second):
				t.Fatal("SMTP stage not reached")
			}
			cancel()
			select {
			case err := <-done:
				if !errors.Is(err, context.Canceled) {
					t.Fatalf("cancel: %v", err)
				}
			case <-time.After(time.Second):
				t.Fatal("SMTP remained blocked")
			}
		})
	}
}

func TestLoginSMTPRequiresAuthenticatedTLSBeforeMail(t *testing.T) {
	if err := NewSMTP("127.0.0.1", "0", "sender@example.test", "", "").SendLoginCode(t.Context(), "recipient@example.test", "12345678"); err == nil {
		t.Fatal("unauthenticated production relay accepted")
	}
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	commands := make(chan string, 1)
	go func() {
		conn, err := listener.Accept()
		if err != nil {
			commands <- "accept failed"
			return
		}
		defer conn.Close()
		p := textproto.NewConn(conn)
		_ = p.PrintfLine("220 test")
		_, _ = p.ReadLine()
		_ = p.PrintfLine("250 no-tls")
		line, _ := p.ReadLine()
		commands <- line
	}()
	host, port, _ := net.SplitHostPort(listener.Addr().String())
	sender := NewSMTP(host, port, "sender@example.test", "user", "password")
	if err := sender.SendLoginCode(t.Context(), "recipient@example.test", "12345678"); err == nil {
		t.Fatal("plaintext relay accepted")
	}
	if cmd := <-commands; strings.HasPrefix(cmd, "MAIL") || strings.HasPrefix(cmd, "DATA") {
		t.Fatal("sent mail before TLS")
	}
	if err := sender.EnableLocalMailpitLogin(); err == nil {
		t.Fatal("non-Mailpit exception accepted")
	}
}

func TestLoginSMTPVerifiesTLSAndAuthenticatesBeforeDelivery(t *testing.T) {
	for _, trusted := range []bool{false, true} {
		t.Run(fmt.Sprintf("trusted=%t", trusted), func(t *testing.T) {
			fixture := httptest.NewTLSServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
			serverTLS, certificate := fixture.TLS.Clone(), fixture.Certificate()
			fixture.Close()
			listener, err := net.Listen("tcp", "127.0.0.1:0")
			if err != nil {
				t.Fatal(err)
			}
			defer listener.Close()
			result := make(chan string, 1)
			go func() {
				c, err := listener.Accept()
				if err != nil {
					result <- "accept"
					return
				}
				defer c.Close()
				_ = c.SetDeadline(time.Now().Add(4 * time.Second))
				p := textproto.NewConn(c)
				_ = p.PrintfLine("220 test")
				_, _ = p.ReadLine()
				_ = p.PrintfLine("250-test\r\n250 STARTTLS")
				line, _ := p.ReadLine()
				if line != "STARTTLS" {
					result <- "missing starttls"
					return
				}
				_ = p.PrintfLine("220 begin")
				secured := tls.Server(c, serverTLS)
				if err := secured.Handshake(); err != nil {
					result <- "rejected certificate"
					return
				}
				p = textproto.NewConn(secured)
				_, _ = p.ReadLine()
				_ = p.PrintfLine("250-test\r\n250 AUTH PLAIN")
				line, _ = p.ReadLine()
				if !strings.HasPrefix(line, "AUTH PLAIN ") {
					result <- "missing authentication"
					return
				}
				_ = p.PrintfLine("235 authenticated")
				for _, prefix := range []string{"MAIL FROM:", "RCPT TO:", "DATA"} {
					line, _ = p.ReadLine()
					if !strings.HasPrefix(line, prefix) {
						result <- "bad envelope"
						return
					}
					if prefix == "DATA" {
						_ = p.PrintfLine("354 continue")
					} else {
						_ = p.PrintfLine("250 ok")
					}
				}
				if _, err := p.ReadDotBytes(); err != nil {
					result <- "bad data"
					return
				}
				_ = p.PrintfLine("250 queued")
				_, _ = p.ReadLine()
				_ = p.PrintfLine("221 bye")
				result <- "delivered"
			}()
			host, port, _ := net.SplitHostPort(listener.Addr().String())
			sender := NewSMTP(host, port, "sender@example.test", "user", "password")
			if trusted {
				sender.rootCAs = x509.NewCertPool()
				sender.rootCAs.AddCert(certificate)
			}
			err = sender.SendLoginCode(t.Context(), "recipient@example.test", "12345678")
			outcome := <-result
			if trusted && (err != nil || outcome != "delivered") {
				t.Fatalf("secure delivery: %v %s", err, outcome)
			}
			if !trusted && (err == nil || outcome != "rejected certificate") {
				t.Fatalf("untrusted TLS accepted: %v %s", err, outcome)
			}
		})
	}
}

func TestSMTPRejectsInvalidActionLinkWithoutExposingIt(t *testing.T) {
	sender := NewSMTP("127.0.0.1", "0", "noreply@example.test", "", "")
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
	return captureSMTPUntil(t, func(relay *textproto.Conn) error {
		if rejection != "" {
			return relay.PrintfLine("554 %s", rejection)
		}
		if err := acceptSMTP(relay); err != nil {
			return err
		}
		return relay.PrintfLine("221 closing")
	})
}

// acceptSMTP confirms the message and leaves the following QUIT unanswered.
func acceptSMTP(relay *textproto.Conn) error {
	if err := relay.PrintfLine("250 queued"); err != nil {
		return err
	}
	line, err := relay.ReadLine()
	if err != nil {
		return err
	}
	if line != "QUIT" {
		return fmt.Errorf("expected QUIT after delivery")
	}
	return nil
}

// captureSMTPUntil leaves the reply to the message, and all that follows it, to
// finish. The connection closes when finish returns.
func captureSMTPUntil(t *testing.T, finish func(*textproto.Conn) error) (host, port string, result <-chan smtpDelivery) {
	t.Helper()
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	delivered := make(chan smtpDelivery, 1)
	stopped := make(chan error, 1)
	go func() {
		defer close(delivered)
		stopped <- serveSMTP(listener, delivered, finish)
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

func serveSMTP(listener net.Listener, delivered chan<- smtpDelivery, finish func(*textproto.Conn) error) error {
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
	return finish(smtp)
}
