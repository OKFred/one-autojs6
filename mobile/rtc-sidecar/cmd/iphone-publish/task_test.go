package main

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net"
	"strings"
	"testing"
	"time"

	"github.com/pion/ice/v4"
	"github.com/pion/webrtc/v4"
)

const maskedAddress = "9ca2bc60-ec72-4e60-ae9e-c4a3d594528a.local"
const maskedCandidate = "a=candidate:10599 1 udp 2113937151 " + maskedAddress + " 53610 typ host generation 0 ufrag yY12 network-cost 999\r\n"

/**
 * @param t Test runner.
 * @returns Nothing. Only browser LAN offers can contain a masked RTP hint.
 */
func TestMaskedLANOffer(t *testing.T) {
	route, err := routeFor(t.Context(), taskPolicy{LAN: "192.168.42.0/24"}, []byte(direct))
	if err != nil {
		t.Fatal(err)
	}
	const literal = "a=candidate:1 1 udp 2113937151 192.168.42.9 53780 typ host\r\n"
	const end = "a=end-of-candidates\r\n"
	for _, extra := range []string{"", literal} {
		got, err := route.filterOffer(maskedCandidate + extra + end)
		if err != nil || got != extra+end {
			t.Fatal("masked offer leaked an address or changed another line")
		}
	}
	if _, err := route.filterAnswer(maskedCandidate); err == nil {
		t.Fatal("masked answer accepted")
	}
	relay := taskRoute{kind: ice.CandidateTypeRelay, remote: route.remote}
	if _, err := relay.filterOffer(maskedCandidate); err == nil {
		t.Fatal("masked relay offer accepted")
	}
	for _, bad := range []string{
		"", end, strings.Replace(maskedCandidate, "udp", "tcp", 1),
		strings.Replace(maskedCandidate, " 1 udp", " 2 udp", 1),
		strings.Replace(maskedCandidate, "2113937151", "4294967297", 1),
		strings.Replace(maskedCandidate, "53610", "0", 1),
		strings.Replace(maskedCandidate, "typ host", "typ relay", 1),
		strings.Replace(maskedCandidate, "typ host", "typ host raddr 192.168.42.9 rport 8080", 1),
		strings.Replace(maskedCandidate, maskedAddress, "viewer.local", 1),
		strings.Replace(maskedCandidate, maskedAddress, "viewer.invalid", 1),
		strings.Replace(maskedCandidate, "-4e60-", "-1e60-", 1),
		strings.Replace(maskedCandidate, "-ae9e-", "-0e9e-", 1),
		strings.Replace(maskedCandidate, maskedAddress, maskedAddress+".example", 1),
		strings.Replace(maskedCandidate, maskedAddress, maskedAddress+"%zone", 1),
		maskedCandidate + strings.Replace(literal, "192.168.42.9", "192.168.43.9", 1),
		maskedCandidate + strings.Replace(literal, "192.168.42.9", "2001:db8::1", 1),
		maskedCandidate + strings.Replace(literal, "192.168.42.9", "viewer.local", 1),
	} {
		if _, err := route.filterOffer(bad); err == nil {
			t.Fatal("invalid or out-of-scope candidate accepted")
		}
	}
}

/**
 * Replace the loopback viewer's addresses with a browser hint without changing
 * its credentials. ICE must discover the real source from an authenticated check.
 * @param t Test runner.
 * @returns Nothing. Verify the remote filter is applied before media starts.
 */
func TestMaskedLoopbackICE(t *testing.T) {
	for name, allow := range map[string]bool{"allowed": true, "blocked": false} {
		t.Run(name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), lease)
			defer cancel()
			ctx, stop := context.WithCancelCause(ctx)
			defer stop(nil)
			browser, packets := viewer(t)
			lines := strings.Split(browser.LocalDescription().SDP, "\r\n")
			for i, line := range lines {
				if strings.HasPrefix(line, "a=candidate:") {
					lines[i] = strings.TrimSuffix(maskedCandidate, "\r\n")
				}
			}
			filtered := make(chan struct{}, 1)
			remote := func(ip net.IP) bool {
				if !ip.IsLoopback() {
					return false
				}
				select {
				case filtered <- struct{}{}:
				default:
				}
				return allow
			}
			device, track, connected, err := scopedPeer(webrtc.Configuration{}, stop, net.IP.IsLoopback, remote)
			if err != nil {
				t.Fatal(err)
			}
			defer device.Close()
			route := taskRoute{kind: ice.CandidateTypeHost, remote: net.IP.IsLoopback}
			reply, err := scopedAnswer(ctx, device, strings.Join(lines, "\r\n"), route.filterOffer, route.filterAnswer)
			if err != nil {
				t.Fatal(err)
			}
			if strings.Contains(device.RemoteDescription().SDP, "a=candidate:") || strings.Contains(reply, ".local") {
				t.Fatal("masked address reached ICE")
			}
			if err = browser.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: reply}); err != nil {
				t.Fatal(err)
			}
			select {
			case <-filtered:
			case <-ctx.Done():
				t.Fatal("no inbound ICE check reached the remote filter")
			}
			transport := device.GetSenders()[0].Transport().ICETransport()
			if !allow {
				select {
				case <-connected:
					t.Fatal("blocked peer connected")
				case <-time.After(300 * time.Millisecond):
				}
				if pair, err := transport.GetSelectedCandidatePair(); err != nil || pair != nil {
					t.Fatal("blocked source selected")
				}
				return
			}
			select {
			case <-connected:
			case <-ctx.Done():
				t.Fatal("passive ICE failed")
			}
			pair, err := transport.GetSelectedCandidatePair()
			if err != nil || pair == nil || pair.Remote == nil || pair.Remote.Typ != webrtc.ICECandidateTypePrflx ||
				!net.ParseIP(pair.Remote.Address).IsLoopback() {
				t.Fatal("expected a peer-reflexive source")
			}
			if _, err = publish(ctx, bytes.NewReader(frame(0, bootstrap)), track); err != nil {
				t.Fatal(err)
			}
			for _, want := range []byte{7, 8, 5} {
				select {
				case got := <-packets:
					if got != want {
						t.Fatal("unexpected RTP payload")
					}
				case <-ctx.Done():
					t.Fatal("RTP delivery failed")
				}
			}
		})
	}
}

/**
 * @param t Go test runner.
 * @returns Nothing. Prove unconfigured LAN and untrusted TURN endpoints are refused before dialing.
 */
func TestScopedRoute(t *testing.T) {
	ctx := context.Background()
	for _, bad := range []string{"", "0.0.0.0/0", "10.0.0.0/8", "192.168.42.1/24", "127.0.0.0/24", "203.0.113.0/24", "::1/128"} {
		if _, err := routeFor(ctx, taskPolicy{LAN: bad}, []byte(direct)); err == nil {
			t.Fatal("unsafe subnet")
		}
	}
	route, err := routeFor(ctx, taskPolicy{LAN: "192.168.42.0/24"}, []byte(direct))
	if err != nil || !route.local(net.ParseIP("192.168.42.3")) || route.remote(net.ParseIP("10.1.2.3")) {
		t.Fatal("wrong interface scope")
	}
	const valid = `{"type":"ready","relay":true,"iceServers":[{"urls":["turns:192.0.2.2:443?transport=tcp"],"username":"sample01","credential":"fixture-not-a-real-key"}]}`
	if _, err = routeFor(ctx, taskPolicy{Host: "192.0.2.2"}, []byte(valid)); err != nil {
		t.Fatal("TLS relay refused")
	}
	for _, bad := range []string{strings.Replace(valid, "turns:", "turn:", 1), strings.Replace(valid, "tcp", "udp", 1), strings.Replace(valid, "192.0.2.2", "127.0.0.1", 1)} {
		if _, err = routeFor(ctx, taskPolicy{Host: "192.0.2.2"}, []byte(bad)); err == nil {
			t.Fatal("unsafe relay")
		}
	}
	raw := strings.Replace(valid, "192.0.2.2", "10.0.0.1", 1)
	if _, err = routeFor(ctx, taskPolicy{Host: "10.0.0.1"}, []byte(raw)); err == nil {
		t.Fatal("private relay")
	}
}

/**
 * @param t Go test runner.
 * @returns Nothing. A stop must end authorization without an offer or video input.
 */
func TestPublisherHostStop(t *testing.T) {
	ctx, cancel := context.WithCancelCause(context.Background())
	defer cancel(nil)
	reader, writer := io.Pipe()
	defer reader.Close()
	defer writer.Close()
	routes := make(chan taskRoute, 1)
	offers := make(chan string, 1)
	go readHost(ctx, reader, cancel, routes, offers)
	wire := `{"host":"host.test","lan":"192.168.42.0/24"}` + "\n" + direct + "\n" + `{"type":"lease"}` + "\n" + `{"type":"stop"}` + "\n"
	if _, err := io.WriteString(writer, wire); err != nil {
		t.Fatal(err)
	}
	select {
	case <-ctx.Done():
		if !errors.Is(context.Cause(ctx), errStop) || len(routes) != 1 || len(offers) != 0 {
			t.Fatal("unexpected signaling state")
		}
	case <-time.After(time.Second):
		t.Fatal("stop timed out")
	}
}
