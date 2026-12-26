package main

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"io"
	"math/big"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/pion/webrtc/v4"
)

/**
 * Require a live transport before signaling. Lost authorization never permits capture.
 * @param t Test runner.
 * @returns Nothing.
 */
func TestLANReadySignal(t *testing.T) {
	const host = "10.8.9.1"
	var out bytes.Buffer
	connected := make(chan struct{}, 2)
	expired, cancel := context.WithCancel(t.Context())
	cancel()
	if awaitTransport(expired, connected, host, &out) == nil || out.Len() != 0 {
		t.Fatal("expired session signaled")
	}
	connected <- struct{}{}
	connected <- struct{}{}
	if awaitTransport(t.Context(), connected, host, &out) != nil || out.String() != "ready\n" || len(connected) != 1 {
		t.Fatal("expected a single fixed readiness line")
	}
	out.Reset()
	if awaitTransport(t.Context(), connected, loopback, &out) != nil || out.Len() != 0 {
		t.Fatal("loopback wrote a readiness line")
	}
	close(connected)
	if awaitTransport(expired, connected, host, &out) == nil || out.Len() != 0 {
		t.Fatal("late connection authorized capture")
	}
	r, w := io.Pipe()
	r.Close()
	defer w.Close()
	if awaitTransport(t.Context(), connected, host, w) == nil {
		t.Fatal("continued with no signal reader")
	}
}

/**
 * Test LAN configuration and IP-bound certificate trust without dialing the network.
 * @param t Test runner.
 * @returns Nothing.
 */
func TestLANConfig(t *testing.T) {
	for _, ip := range []string{"10.8.7.6", "172.16.0.1", "172.31.254.3", "192.168.0.1"} {
		var h lanHost
		if json.Unmarshal([]byte(`"`+ip+`"`), &h) != nil || string(h) != ip {
			t.Fatal("private address rejected")
		}
	}
	for _, host := range []string{
		`null`, `""`, `1`, `"127.0.0.1"`, `"0.0.0.0"`, `"pc.local"`, `"10.0.1.01"`, `"10.0.1.1:123"`,
		`"169.254.9.1"`, `"172.15.0.1"`, `"172.32.0.1"`, `"::ffff:10.0.1.1"`, `"fd00::1"`, `"203.0.113.2"`,
	} {
		var h lanHost
		if json.Unmarshal([]byte(host), &h) == nil {
			t.Fatal("invalid host accepted")
		}
	}
	var dup options
	if decode([]byte(`{"host":"10.0.0.1","host":"10.0.0.2"}`), &dup) == nil {
		t.Fatal("duplicate host accepted")
	}

	const host = "192.168.1.10"
	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	template := &x509.Certificate{
		SerialNumber: big.NewInt(1), NotBefore: time.Now().Add(-time.Minute), NotAfter: time.Now().Add(time.Minute),
		IPAddresses: []net.IP{net.ParseIP(host)}, KeyUsage: x509.KeyUsageDigitalSignature,
		ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	der, err := x509.CreateCertificate(rand.Reader, template, template, &priv.PublicKey, priv)
	if err != nil {
		t.Fatal(err)
	}
	cert, err := x509.ParseCertificate(der)
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "publish.json")
	opt := options{
		Port: 4433, Ticket: base64.RawURLEncoding.EncodeToString(make([]byte, 32)), Host: host,
		CAPEM: string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})),
	}
	write := func(o options) {
		b, err := json.Marshal(o)
		if err != nil || os.WriteFile(path, b, 0600) != nil {
			t.Fatal("private config write failed")
		}
	}
	write(opt)
	cfg, err := readConfig(path)
	if err != nil || cfg.Location.String() != "wss://"+host+":4433/publish" ||
		cfg.Origin.String() != "https://"+host+":4433" || cfg.TlsConfig.ServerName != host ||
		cfg.TlsConfig.InsecureSkipVerify || cfg.TlsConfig.RootCAs == nil {
		t.Fatal("WSS endpoint not bound to grant")
	}
	if _, err := cert.Verify(x509.VerifyOptions{Roots: cfg.TlsConfig.RootCAs, DNSName: cfg.TlsConfig.ServerName}); err != nil {
		t.Fatal("private certificate not trusted")
	}
	bad := opt
	bad.Host = "192.168.1.11"
	write(bad)
	if _, err := readConfig(path); err == nil {
		t.Fatal("certificate for a different PC accepted")
	}
	bad = opt
	bad.CAPEM += opt.CAPEM
	write(bad)
	if _, err := readConfig(path); err == nil {
		t.Fatal("multiple certificates accepted")
	}
}

/**
 * Ensure the pinned WSS server is the only permitted TURN/TCP server.
 * @param t Test runner.
 * @returns Nothing.
 */
func TestLANPolicy(t *testing.T) {
	const host = "10.1.1.9"
	user, password := rand.Text(), rand.Text()
	msg := `{"type":"ready","relay":true,"iceServers":[{"urls":["turn:` + host + `:4573?transport=tcp"],"username":"` + user + `","credential":"` + password + `"}]}`
	policy, err := parseReady([]byte(msg), host)
	if err != nil || policy.ICETransportPolicy != webrtc.ICETransportPolicyRelay || len(policy.ICEServers) != 1 {
		t.Fatal("valid LAN relay rejected")
	}
	for _, bad := range []string{
		direct, strings.Replace(msg, "true", "false", 1), strings.Replace(msg, host, loopback, 1),
		strings.Replace(msg, host, "10.1.1.8", 1), strings.Replace(msg, host, "pc.local", 1),
		strings.Replace(msg, "tcp", "udp", 1), strings.Replace(msg, "4573", "0", 1),
		strings.Replace(msg, password, user, 1), strings.Replace(msg, password, "", 1),
		strings.Replace(msg, "turn:", "stun:", 1), strings.Replace(msg, "tcp", "tcp&other=1", 1),
	} {
		if _, err := parseReady([]byte(bad), host); err == nil {
			t.Fatal("unexpected TURN policy accepted")
		}
	}
}

/**
 * Relay candidates are usable only at the PC loopback address. Discard raddr.
 * @param t Test runner.
 * @returns Nothing.
 */
func TestRelayDescription(t *testing.T) {
	const candidate = "a=candidate:1 1 udp 16777215 127.0.0.1 50900 typ relay"
	for _, suffix := range []string{"", " raddr 10.1.0.3 rport 55100", " raddr 0.0.0.0 rport 0 generation 0 ufrag abc"} {
		if got, err := relayDescription(candidate + suffix + "\r\n"); err != nil || got != candidate+"\r\n" {
			t.Fatal("relay rejected or address leaked")
		}
	}
	for _, bad := range []string{
		"", strings.Replace(candidate, "udp", "tcp", 1),
		strings.Replace(candidate, "relay", "host", 1), strings.Replace(candidate, "relay", "srflx", 1),
		strings.Replace(candidate, loopback, "192.168.1.1", 1), strings.Replace(candidate, loopback, "127.0.0.2", 1),
		strings.Replace(candidate, loopback, "test.local", 1), strings.Replace(candidate, "50900", "0", 1),
		candidate + "\r\n" + strings.Replace(candidate, loopback, "10.0.0.1", 1),
	} {
		if _, err := relayDescription(bad); err == nil {
			t.Fatal("untrusted relay candidate accepted")
		}
	}
}
