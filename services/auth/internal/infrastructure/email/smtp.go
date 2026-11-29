package email

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"net"
	"net/smtp"
	"time"
)

type SMTP struct {
	address string
	host    string
	from    string
	user    string
	pass    string
	timeout time.Duration
}

func NewSMTP(host, port, from, username, password string) *SMTP {
	return &SMTP{address: host + ":" + port, host: host, from: from, user: username, pass: password, timeout: 10 * time.Second}
}

func (s *SMTP) SendActivation(ctx context.Context, recipient, displayName, link string) error {
	return s.send(ctx, recipient, accountMessage{
		Subject: "Activate your Zwei account", Heading: "Activate your account", Action: "Activate account",
		Greeting: greeting(displayName), Purpose: "Your Zwei account has been approved.",
		Expiry: expiresIn72Hours, Link: link,
	})
}

func (s *SMTP) SendPasswordSetup(ctx context.Context, recipient, displayName, link string) error {
	return s.send(ctx, recipient, accountMessage{
		Subject: "Set your Zwei account password", Heading: "Set your account password", Action: "Set password",
		Greeting: greeting(displayName), Purpose: "Choose a password to finish setting up your Zwei account.",
		Expiry: expiresIn72Hours, Detail: "Completing password setup activates your account and signs you in automatically.",
		Link: link,
	})
}

func (s *SMTP) SendInvitation(ctx context.Context, recipient, link string) error {
	return s.send(ctx, recipient, accountMessage{
		Subject: "Your Zwei invitation", Heading: "You’re invited to Zwei", Action: "Create account",
		Greeting: "Hello,", Purpose: "You have been invited to Zwei.",
		Expiry: "This invitation expires in 7 days.", Link: link,
	})
}

func (s *SMTP) send(ctx context.Context, recipient string, message accountMessage) error {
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
	if !validActionLink(message.Link) {
		return errors.New("invalid email action link")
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
		if err := client.StartTLS(&tls.Config{ServerName: s.host, MinVersion: tls.VersionTLS12}); err != nil {
			return smtpError(ctx, "start TLS")
		}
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
	if err := client.Quit(); err != nil {
		return smtpError(ctx, "quit")
	}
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
