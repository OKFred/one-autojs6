package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"io"
	"net"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/pion/ice/v4"
	"github.com/pion/webrtc/v4"
	"golang.org/x/net/websocket"
)

/**
 * Bind a private TLS server to loopback with a temporary, pinned CA.
 * @param t Test runner.
 * @returns Client and signaling peer, both closed automatically.
 */
func sockets(t *testing.T) (*websocket.Conn, *websocket.Conn) {
	t.Helper()
	peer := make(chan *websocket.Conn, 1)
	finish := make(chan struct{})
	server := httptest.NewTLSServer(websocket.Handler(func(ws *websocket.Conn) {
		peer <- ws
		<-finish
	}))
	t.Cleanup(server.Close)
	t.Cleanup(func() { close(finish) })
	path := filepath.Join(t.TempDir(), "private.json")
	config := options{
		Port:   uint16(server.Listener.Addr().(*net.TCPAddr).Port),
		Ticket: base64.RawURLEncoding.EncodeToString(make([]byte, 32)),
		CAPEM:  string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: server.Certificate().Raw})),
	}
	data, err := json.Marshal(config)
	if err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	cfg, err := readConfig(path)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), lease)
	defer cancel()
	client, err := cfg.DialContext(ctx)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { client.Close() })
	remote := <-peer
	if remote.Request().Header.Get("Origin") != server.URL || remote.Request().URL.Path != "/publish" ||
		remote.Request().Header.Get("Sec-WebSocket-Protocol") != "ticket."+config.Ticket {
		t.Fatal("incorrect operator handshake")
	}
	if err = remote.SetDeadline(time.Now().Add(8 * time.Second)); err != nil {
		t.Fatal(err)
	}
	return client, remote
}

/**
 * Ensure no ICE policy can slip untrusted destinations or credentials into a session.
 * @param t Test runner.
 * @returns Nothing.
 */
func TestPolicy(t *testing.T) {
	const valid = `{"type":"ready","relay":true,"iceServers":[{"urls":["turn:127.0.0.1:10001?transport=tcp"],"username":"fixture","credential":"fixture"}]}`
	cfg, err := parseReady([]byte(valid), loopback)
	if err != nil || cfg.ICETransportPolicy != webrtc.ICETransportPolicyRelay || len(cfg.ICEServers) != 1 {
		t.Fatal("valid relay policy rejected")
	}
	for _, invalid := range []string{
		`{"type":"ready","relay":true,"iceServers":[]}`,
		`{"type":"ready","iceServers":[]}`,
		strings.Replace(valid, "127.0.0.1", "example.invalid", 1),
		strings.Replace(valid, "10001", "65536", 1),
		strings.Replace(valid, "true", "false", 1),
		strings.Replace(valid, "tcp", "udp", 1),
		valid + "{}",
	} {
		if _, err := parseReady([]byte(invalid), loopback); err == nil {
			t.Fatal("invalid ICE policy accepted")
		}
	}
}

const direct = `{"type":"ready","relay":false,"iceServers":[]}`

/**
 * No unknown operations, binary channels, duplicate offers or oversized frames.
 * @param t Test runner.
 * @returns Nothing.
 */
func TestRejectControl(t *testing.T) {
	for _, msg := range []any{`{"type":"tap"}`, `{"type":"lease","extra":1}`, []byte(`{"type":"stop"}`), strings.Repeat("x", maxMessage+1)} {
		client, server := sockets(t)
		if err := websocket.Message.Send(server, direct); err != nil {
			t.Fatal(err)
		}
		if err := websocket.Message.Send(server, msg); err != nil {
			t.Fatal(err)
		}
		if _, err := session(t.Context(), client, io.NopCloser(strings.NewReader(""))); !errors.Is(err, errProtocol) {
			t.Fatal("untrusted signal was not rejected")
		}
	}
}

/**
 * An unresponsive viewer must not hold the publisher open indefinitely.
 * @param t Test runner.
 * @returns Nothing.
 */
func TestLeaseExpiry(t *testing.T) {
	client, server := sockets(t)
	if err := websocket.Message.Send(server, direct); err != nil {
		t.Fatal(err)
	}
	start := time.Now()
	ctx, cancel := context.WithTimeout(t.Context(), lease+2*time.Second)
	defer cancel()
	_, err := session(ctx, client, io.NopCloser(strings.NewReader("")))
	if !errors.Is(err, errProtocol) || time.Since(start) < lease-100*time.Millisecond || ctx.Err() != nil {
		t.Fatal("lease was not enforced")
	}
}

/**
 * Offer one receive-only browser track over loopback. No discovery or public STUN.
 * @param t Test runner.
 * @returns Viewer peer with a non-trickle local description and the incoming NAL types.
 */
func viewer(t *testing.T) (*webrtc.PeerConnection, <-chan byte) {
	t.Helper()
	var settings webrtc.SettingEngine
	settings.SetNetworkTypes([]webrtc.NetworkType{webrtc.NetworkTypeUDP4})
	settings.SetIncludeLoopbackCandidate(true)
	settings.SetICEMulticastDNSMode(ice.MulticastDNSModeDisabled)
	settings.SetIPFilter(net.IP.IsLoopback)
	settings.SetRemoteIPFilter(net.IP.IsLoopback)
	pc, err := webrtc.NewAPI(webrtc.WithSettingEngine(settings)).NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { pc.Close() })
	packets := make(chan byte, 3)
	pc.OnTrack(func(track *webrtc.TrackRemote, _ *webrtc.RTPReceiver) {
		for {
			packet, _, readErr := track.ReadRTP()
			if readErr != nil {
				return
			}
			packets <- packet.Payload[0] & 31
		}
	})
	if _, err = pc.AddTransceiverFromKind(webrtc.RTPCodecTypeVideo, webrtc.RTPTransceiverInit{Direction: webrtc.RTPTransceiverDirectionRecvonly}); err != nil {
		t.Fatal(err)
	}
	offer, err := pc.CreateOffer(nil)
	if err != nil {
		t.Fatal(err)
	}
	done := webrtc.GatheringCompletePromise(pc)
	if err = pc.SetLocalDescription(offer); err != nil {
		t.Fatal(err)
	}
	select {
	case <-done:
	case <-time.After(lease):
		t.Fatal("gathering timed out")
	}
	return pc, packets
}

/**
 * Confirm WSS negotiation and actual H.264 RTP delivery before stopping mid-read.
 * @param t Test runner.
 * @returns Nothing.
 */
func TestLoopbackVideo(t *testing.T) {
	pc, packets := viewer(t)
	sdp := pc.LocalDescription().SDP
	for _, bad := range []string{
		strings.Replace(sdp, "a=recvonly", "a=sendrecv", 1),
		strings.Replace(sdp, "m=video", "m=audio", 1),
		sdp + "m=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n",
	} {
		if validOffer(bad) {
			t.Fatal("invalid media direction or channel permitted")
		}
	}
	client, server := sockets(t)
	reader, writer := io.Pipe()
	defer writer.Close()
	ctx, cancel := context.WithTimeout(t.Context(), 8*time.Second)
	defer cancel()
	done := make(chan error, 1)
	go func() { _, err := session(ctx, client, reader); done <- err }()
	if err := websocket.Message.Send(server, direct); err != nil {
		t.Fatal(err)
	}
	if err := send(server, signal{Type: "lease"}); err != nil {
		t.Fatal(err)
	}
	if err := send(server, signal{Type: "offer", SDP: sdp}); err != nil {
		t.Fatal(err)
	}
	var response signal
	if err := websocket.JSON.Receive(server, &response); err != nil {
		t.Fatal(err)
	}
	if response.Type != "answer" || !strings.Contains(response.SDP, "a=sendonly") ||
		strings.Contains(response.SDP, "m=audio") || strings.Contains(response.SDP, "m=application") {
		t.Fatal("unexpected publication")
	}
	if err := pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: response.SDP}); err != nil {
		t.Fatal(err)
	}
	if _, err := writer.Write(frame(0, bootstrap)); err != nil {
		t.Fatal(err)
	}
	for _, want := range []byte{7, 8, 5} {
		select {
		case got := <-packets:
			if got != want {
				t.Fatalf("NAL type %d, want %d", got, want)
			}
		case err := <-done:
			t.Fatalf("session closed early: %v", err)
		case <-ctx.Done():
			t.Fatal("RTP delivery timed out")
		}
	}
	if err := send(server, signal{Type: "stop"}); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-done:
		if !errors.Is(err, errStop) {
			t.Fatal("unexpected stop result", err)
		}
	case <-time.After(time.Second):
		t.Fatal("stalled stdin blocked session shutdown")
	}
}
