package email

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"net"
	"net/smtp"
	"strings"
	"time"
)

type SMTP struct {
	address         string
	host            string
	from            string
	user            string
	pass            string
	timeout         time.Duration
	localLoginRelay bool
	rootCAs         *x509.CertPool
}

// EnableLocalMailpitLogin is an explicit development-only exception. The host
// name and the connected IP are both checked; production relays require TLS
// and SMTP authentication for login codes.
func (s *SMTP) EnableLocalMailpitLogin() error {
	if s.host != "mailpit" {
		return errors.New("local login relay must be mailpit")
	}
	s.localLoginRelay = true
	return nil
}

func NewSMTP(host, port, from, username, password string) *SMTP {
	return &SMTP{address: host + ":" + port, host: host, from: from, user: username, pass: password, timeout: 10 * time.Second}
}

func (s *SMTP) SendActivation(ctx context.Context, recipient, displayName, link string) error {
	return s.send(ctx, recipient, accountMessage{
		Subject: "Activate your Zwei account", Heading: "Activate your account", Action: "Activate account",
		Greeting: greeting(displayName), Purpose: "Your Zwei account has been approved.",
		Expiry: expiresIn72Hours, Link: link,
	}, false)
}

func (s *SMTP) SendPasswordReset(ctx context.Context, recipient, link string) error {
	return s.send(ctx, recipient, accountMessage{
		Subject: "Reset your Zwei password", Heading: "Reset your password", Action: "Reset password",
		Greeting: "Hello,", Purpose: "An administrator requested a password reset for your account.",
		Expiry: "This single-use link expires in 30 minutes.", Detail: "If you did not request this change, ignore this email.", Link: link,
	}, false)
}

func (s *SMTP) SendPasswordSetup(ctx context.Context, recipient, displayName, link string) error {
	return s.send(ctx, recipient, accountMessage{
		Subject: "Set your Zwei account password", Heading: "Set your account password", Action: "Set password",
		Greeting: greeting(displayName), Purpose: "Choose a password to finish setting up your Zwei account.",
		Expiry: expiresIn72Hours, Detail: "Completing password setup activates your account and signs you in automatically.",
		Link: link,
	}, false)
}

func (s *SMTP) SendInvitation(ctx context.Context, recipient, link string) error {
	return s.send(ctx, recipient, accountMessage{
		Subject: "Your Zwei invitation", Heading: "You’re invited to Zwei", Action: "Create account",
		Greeting: "Hello,", Purpose: "You have been invited to Zwei.",
		Expiry: "This invitation expires in 7 days.", Link: link,
	}, false)
}

// SendLoginCode renders a code email; it is not wired to an authentication
// endpoint until shared rate limits and atomic redemption are in place.
func (s *SMTP) SendLoginCode(ctx context.Context, recipient, code string) error {
	if len(code) != 8 {
		return errors.New("invalid login code")
	}
	for i := range code {
		if code[i] < '0' || code[i] > '9' {
			return errors.New("invalid login code")
		}
	}
	return s.send(ctx, recipient, accountMessage{
		Subject: "Your Zwei sign-in code", Heading: "Sign in to Zwei",
		Greeting: "Hello,", Purpose: "Use this code to sign in to your Zwei account.",
		Action: "Sign-in code", Code: code, Expiry: "This code expires in 10 minutes.",
		Detail: "If you did not request this code, you can ignore this email.",
	}, true)
}

func (s *SMTP) send(ctx context.Context, recipient string, message accountMessage, login bool) error {
	ctx, cancel := context.WithTimeout(ctx, s.timeout)
	defer cancel()
	from, ok := parseMailbox(s.from)
	if !ok {
		return errors.New("invalid email sender")
	}
	to, ok := parseMailbox(recipient)
	if !ok {
		return errors.New("invalid email recipient")
	}
	if message.Code == "" && !validActionLink(message.Link) {
		return errors.New("invalid email action link")
	}
	if login && !s.localLoginRelay && (s.user == "" || s.pass == "") {
		return errors.New("login SMTP requires authenticated TLS")
	}
	if from.Name == "" {
		from.Name = "Zwei"
	}
	body, err := renderMessage(from, to, message)
	if err != nil {
		return errors.New("could not render account email")
	}
	connection, err := (&net.Dialer{}).DialContext(ctx, "tcp", s.address)
	if err != nil {
		return smtpError(ctx, "connect")
	}
	defer connection.Close()
	if login && s.localLoginRelay {
		peer, _, splitErr := net.SplitHostPort(connection.RemoteAddr().String())
		ip := net.ParseIP(strings.TrimSpace(peer))
		if s.host != "mailpit" || splitErr != nil || ip == nil || (!ip.IsPrivate() && !ip.IsLoopback()) {
			return errors.New("local login SMTP relay is not private")
		}
	}
	// A deadline alone does not interrupt a cancelled context whose deadline is
	// still in the future. Closing the active connection unblocks SMTP reads and
	// writes at every protocol stage, including greeting and DATA.
	stopCancellation := context.AfterFunc(ctx, func() { _ = connection.Close() })
	defer stopCancellation()
	if deadline, ok := ctx.Deadline(); ok {
		if err := connection.SetDeadline(deadline); err != nil {
			return smtpError(ctx, "set deadline")
		}
	}
	client, err := smtp.NewClient(connection, s.host)
	if err != nil {
		return smtpError(ctx, "greet server")
	}
	defer client.Close()
	if ok, _ := client.Extension("STARTTLS"); ok {
		if err := client.StartTLS(&tls.Config{ServerName: s.host, MinVersion: tls.VersionTLS12, RootCAs: s.rootCAs}); err != nil {
			return smtpError(ctx, "start TLS")
		}
	} else if login && !s.localLoginRelay {
		return errors.New("login SMTP requires authenticated TLS")
	}
	if s.user != "" {
		if err := client.Auth(smtp.PlainAuth("", s.user, s.pass, s.host)); err != nil {
			return smtpError(ctx, "authenticate")
		}
	}
	if err := client.Mail(from.Address); err != nil {
		return smtpError(ctx, "set sender")
	}
	if err := client.Rcpt(to.Address); err != nil {
		return smtpError(ctx, "set recipient")
	}
	writer, err := client.Data()
	if err != nil {
		return smtpError(ctx, "begin message")
	}
	if _, err := writer.Write(body); err != nil {
		_ = writer.Close()
		return smtpError(ctx, "write message")
	}
	if err := writer.Close(); err != nil {
		return smtpError(ctx, "submit message")
	}
	// The relay took over the message with that reply. A failed QUIT cannot
	// undo it, and reporting one would make callers treat the mail as unsent.
	_ = client.Quit()
	return nil
}

// SMTP replies and transport errors can contain addresses, credentials or
// message data. Expose only the operation and any caller-side context error.
func smtpError(ctx context.Context, operation string) error {
	if err := ctx.Err(); err != nil {
		return fmt.Errorf("smtp: %s failed: %w", operation, err)
	}
	return fmt.Errorf("smtp: %s failed", operation)
}
