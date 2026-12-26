package main

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"io"
	"net/netip"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/pion/webrtc/v4"
	"golang.org/x/net/websocket"
)

const (
	maxMessage = 64 << 10
	lease      = 5 * time.Second
	loopback   = "127.0.0.1"
)

var (
	errProtocol = errors.New("publisher protocol error")
	errStop     = errors.New("publisher stopped")
)

type options struct {
	Port   uint16  `json:"port"`
	Ticket string  `json:"ticket"`
	CAPEM  string  `json:"caPem"`
	Host   lanHost `json:"host,omitempty"`
}

type lanHost string

/**
 * Permit loopback only via omission. An invalid or duplicate host must fail closed.
 * @param data Optional JSON host value.
 * @returns A protocol error unless it is a literal RFC1918 IPv4 address.
 */
func (h *lanHost) UnmarshalJSON(data []byte) error {
	var host string
	if *h != "" || json.Unmarshal(data, &host) != nil {
		return errProtocol
	}
	addr, err := netip.ParseAddr(host)
	if err != nil || !addr.Is4() || !addr.IsPrivate() {
		return errProtocol
	}
	*h = lanHost(host)
	return nil
}

/**
 * Refuse extension fields and trailing values on private configuration and control messages.
 * @param data Bounded JSON.
 * @param value Expected structure.
 * @returns A generic protocol error on malformed input.
 */
func decode(data []byte, value any) error {
	d := json.NewDecoder(bytes.NewReader(data))
	d.DisallowUnknownFields()
	if d.Decode(value) != nil || d.Decode(new(any)) != io.EOF {
		return errProtocol
	}
	return nil
}

/**
 * Open the private per-session configuration, never putting credentials in arguments or logs.
 * @param path Config path supplied by the parent process. On Windows it must be ACL-isolated.
 * @returns A WSS configuration pinned to the local CA.
 */
func readConfig(path string) (*websocket.Config, error) {
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Size() > maxMessage ||
		(runtime.GOOS != "windows" && info.Mode().Perm() != 0600) {
		return nil, errProtocol
	}
	file, err := os.Open(path)
	if err != nil {
		return nil, errProtocol
	}
	defer file.Close()
	opened, err := file.Stat()
	if err != nil || !os.SameFile(info, opened) {
		return nil, errProtocol
	}
	data, err := io.ReadAll(io.LimitReader(file, maxMessage+1))
	var o options
	if err != nil || len(data) > maxMessage || decode(data, &o) != nil || o.Port == 0 {
		return nil, errProtocol
	}
	ticket, err := base64.RawURLEncoding.Strict().DecodeString(o.Ticket)
	if err != nil || len(ticket) != 32 || len(o.Ticket) != 43 {
		return nil, errProtocol
	}
	ip := loopback
	roots := x509.NewCertPool()
	if o.Host != "" {
		ip = string(o.Host)
		block, rest := pem.Decode([]byte(o.CAPEM))
		if block == nil || block.Type != "CERTIFICATE" || len(bytes.TrimSpace(rest)) != 0 {
			return nil, errProtocol
		}
		cert, err := x509.ParseCertificate(block.Bytes)
		if err != nil || cert.IsCA || cert.VerifyHostname(ip) != nil {
			return nil, errProtocol
		}
		roots.AddCert(cert)
	} else if !roots.AppendCertsFromPEM([]byte(o.CAPEM)) {
		return nil, errProtocol
	}
	host := ip + ":" + strconv.Itoa(int(o.Port))
	cfg, err := websocket.NewConfig("wss://"+host+"/publish", "https://"+host)
	if err != nil {
		return nil, errProtocol
	}
	cfg.TlsConfig = &tls.Config{RootCAs: roots, ServerName: ip, MinVersion: tls.VersionTLS12}
	cfg.Protocol = []string{"ticket." + o.Ticket}
	return cfg, nil
}

type ready struct {
	Type    string `json:"type"`
	Relay   *bool  `json:"relay"`
	Servers []struct {
		URLs       []string `json:"urls"`
		Username   string   `json:"username"`
		Credential string   `json:"credential"`
	} `json:"iceServers"`
}

/**
 * Direct ICE is local only. LAN sessions are bound to TURN/TCP on the pinned PC.
 * @param data First signaling message.
 * @param host Validated address of the authenticated WSS server.
 * @returns A policy for a single publisher.
 */
func parseReady(data []byte, host string) (webrtc.Configuration, error) {
	var r ready
	var cfg webrtc.Configuration
	if decode(data, &r) != nil || r.Type != "ready" || r.Relay == nil || r.Servers == nil {
		return cfg, errProtocol
	}
	if host == loopback && !*r.Relay && len(r.Servers) == 0 {
		return cfg, nil
	}
	if !*r.Relay || len(r.Servers) != 1 {
		return cfg, errProtocol
	}
	server := r.Servers[0]
	if len(server.URLs) != 1 || len(server.Username) == 0 || len(server.Username) > 256 || len(server.Credential) == 0 || len(server.Credential) > 512 {
		return cfg, errProtocol
	}
	if host != loopback && (len(server.Username) < 20 || len(server.Credential) < 20 || server.Username == server.Credential) {
		return cfg, errProtocol
	}
	prefix := "turn:" + host + ":"
	raw := strings.TrimSuffix(strings.TrimPrefix(server.URLs[0], prefix), "?transport=tcp")
	port, err := strconv.ParseUint(raw, 10, 16)
	if err != nil || port == 0 || server.URLs[0] != prefix+strconv.FormatUint(port, 10)+"?transport=tcp" {
		return cfg, errProtocol
	}
	cfg.ICETransportPolicy = webrtc.ICETransportPolicyRelay
	cfg.ICEServers = []webrtc.ICEServer{{URLs: server.URLs, Username: server.Username, Credential: server.Credential}}
	return cfg, nil
}

type signal struct {
	Type string `json:"type"`
	SDP  string `json:"sdp,omitempty"`
}

var textFrame = websocket.Codec{Unmarshal: func(data []byte, kind byte, v any) error {
	if kind != websocket.TextFrame {
		return errProtocol
	}
	*v.(*[]byte) = data
	return nil
}}

/**
 * Maintain authorization independently of ICE gathering and any blocked stdin read.
 * @param ws Authenticated local WSS channel.
 * @param offer Receives exactly one complete offer.
 * @param expires Startup deadline extended only by a lease.
 * @returns Reason to close the peer.
 */
func supervise(ws *websocket.Conn, offer chan<- string, expires time.Time) error {
	offered := false
	for {
		if err := ws.SetReadDeadline(expires); err != nil {
			return err
		}
		var data []byte
		var msg signal
		if textFrame.Receive(ws, &data) != nil || time.Now().After(expires) || decode(data, &msg) != nil {
			return errProtocol
		}
		switch {
		case msg.Type == "lease" && msg.SDP == "":
			expires = time.Now().Add(lease)
		case msg.Type == "offer" && !offered && msg.SDP != "":
			offered = true
			offer <- msg.SDP
		case msg.Type == "stop" && msg.SDP == "":
			return errStop
		default:
			return errProtocol
		}
	}
}

/**
 * Send a bounded text message, without exposing its body on stdout.
 * @param ws Authenticated local WSS channel.
 * @param msg Answer or EOF notification.
 * @returns Transmission status.
 */
func send(ws *websocket.Conn, msg signal) error {
	data, err := json.Marshal(msg)
	if err != nil || len(data) > maxMessage {
		return errProtocol
	}
	if err := ws.SetWriteDeadline(time.Now().Add(time.Second)); err != nil {
		return err
	}
	return websocket.Message.Send(ws, string(data))
}

/**
 * Signal the producer once, only after the publisher transport is connected.
 * @param ctx Remaining authorization lifetime.
 * @param connected ICE/DTLS transport readiness.
 * @param host Authenticated WSS host. Local fixtures remain silent.
 * @param out A dedicated stderr pipe for the LAN producer.
 * @returns An error on cancellation or failure to notify the producer.
 */
func awaitTransport(ctx context.Context, connected <-chan struct{}, host string, out io.Writer) error {
	select {
	case <-ctx.Done():
		return context.Cause(ctx)
	case <-connected:
	}
	if err := context.Cause(ctx); err != nil {
		return err
	}
	if host != loopback {
		const readyLine = "ready\n"
		if n, err := io.WriteString(out, readyLine); err != nil || n != len(readyLine) {
			return errProtocol
		}
	}
	return context.Cause(ctx)
}

/**
 * Serve exactly one session. Authorization expiry closes the peer even when input is stalled.
 * @param parent Host lifetime.
 * @param ws Authenticated signaling connection.
 * @param input Owned frame reader.
 * @returns Completed publication counters and stop reason.
 */
func session(parent context.Context, ws *websocket.Conn, input io.ReadCloser) (totals, error) {
	ctx, cancel := context.WithCancelCause(parent)
	defer cancel(nil)
	defer input.Close()
	closeOnCancel := context.AfterFunc(ctx, func() { _ = ws.SetDeadline(time.Now()) })
	defer closeOnCancel()
	ws.MaxPayloadBytes = maxMessage
	if err := ws.SetReadDeadline(time.Now().Add(lease)); err != nil {
		return totals{}, err
	}
	var data []byte
	if textFrame.Receive(ws, &data) != nil {
		return totals{}, errProtocol
	}
	host := ws.Config().Location.Hostname()
	policy, err := parseReady(data, host)
	if err != nil {
		return totals{}, err
	}
	offers := make(chan string, 1)
	go func() { cancel(supervise(ws, offers, time.Now().Add(lease))) }()
	var offer string
	select {
	case <-ctx.Done():
		return totals{}, context.Cause(ctx)
	case offer = <-offers:
	}
	pc, track, connected, err := newPeer(policy, cancel)
	if err != nil {
		return totals{}, err
	}
	defer pc.Close()
	response, err := answer(ctx, pc, offer)
	if err != nil {
		return totals{}, err
	}
	if err = send(ws, signal{Type: "answer", SDP: response}); err != nil {
		return totals{}, err
	}
	if err := awaitTransport(ctx, connected, host, os.Stderr); err != nil {
		return totals{}, err
	}
	type result struct {
		totals
		err error
	}
	done := make(chan result, 1)
	go func() {
		stats, err := publish(ctx, input, track)
		done <- result{stats, err}
	}()
	select {
	case <-ctx.Done():
		return totals{}, context.Cause(ctx)
	case end := <-done:
		if end.err == nil && ctx.Err() == nil {
			end.err = send(ws, signal{Type: "ended"})
		}
		return end.totals, end.err
	}
}

/**
 * Start one bounded local publisher.
 * @param path Private config filename.
 * @returns Non-sensitive counters and exit status.
 */
func run(path string) (totals, error) {
	cfg, err := readConfig(path)
	if err != nil {
		return totals{}, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), maxDuration)
	defer cancel()
	dial, finish := context.WithTimeout(ctx, lease)
	ws, err := cfg.DialContext(dial)
	finish()
	if err != nil {
		return totals{}, err
	}
	defer ws.Close()
	return session(ctx, ws, os.Stdin)
}

/**
 * Termux may run the ELF through Android's linker with a duplicate executable path.
 * @param args Raw argument vector, including argv[0].
 * @param android Whether this is an Android build.
 * @returns One configuration path or the empty string on ambiguity.
 */
func configPath(args []string, android bool) string {
	if len(args) == 2 {
		return args[1]
	}
	if android && len(args) == 3 && filepath.IsAbs(args[1]) {
		self, err := filepath.Abs(args[0])
		if err == nil && self == args[1] {
			return args[2]
		}
	}
	return ""
}

/**
 * Use a single configuration argument. Never emit credentials, addresses, SDP or frame data.
 * @returns Process exit status.
 */
func main() {
	path := configPath(os.Args, runtime.GOOS == "android")
	if path == "" {
		os.Exit(2)
	}
	if path == "--task" {
		if err := taskSession(); err != nil && !errors.Is(err, errStop) {
			os.Exit(1)
		}
		return
	}
	stats, err := run(path)
	if err != nil && !errors.Is(err, errStop) {
		os.Exit(1)
	}
	if json.NewEncoder(os.Stdout).Encode(stats) != nil {
		os.Exit(1)
	}
}
