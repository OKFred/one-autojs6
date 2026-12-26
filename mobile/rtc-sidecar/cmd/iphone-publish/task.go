package main

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"net"
	"net/netip"
	"os"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/pion/ice/v4"
	"github.com/pion/webrtc/v4"
)

// Supplied by the local process on inherited fd 3, never by a network message.
type taskPolicy struct {
	Host string `json:"host"`
	LAN  string `json:"lan"`
}

type taskRoute struct {
	cfg           webrtc.Configuration
	local, remote func(net.IP) bool
	kind          ice.CandidateType
}

var taskName = regexp.MustCompile(`^[a-z0-9][a-z0-9.-]{0,251}[a-z0-9]$`)
var maskedHost = regexp.MustCompile(`(?i)^[a-z0-9+/]{1,32} 1 udp ([1-9][0-9]{0,9}) ` +
	`[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\.local ` +
	`[0-9]{1,5} typ host( (generation|network-id|network-cost) [0-9]{1,10}| ufrag [a-z0-9+/]{1,256})*$`)

/**
 * Pion temporarily labels every unresolved .local host UDP4. Check the actual
 * transport, component and UUID before treating the hint as a passive offer.
 * @param text Candidate body already parsed by ICE.
 * @returns True only for a browser's masked UDP RTP host.
 */
func maskedHostCandidate(text string) bool {
	match := maskedHost.FindStringSubmatch(text)
	if match == nil {
		return false
	}
	_, err := strconv.ParseUint(match[1], 10, 31)
	return err == nil
}

/**
 * @param raw Incoming browser offer.
 * @returns Validated SDP with LAN mDNS hints removed before ICE sees them.
 */
func (r taskRoute) filterOffer(raw string) (string, error) {
	return candidateDescription(raw, r.remote, r.kind, r.kind == ice.CandidateTypeHost)
}

/**
 * @param raw Outbound device answer.
 * @returns Validated SDP containing only explicit permitted addresses.
 */
func (r taskRoute) filterAnswer(raw string) (string, error) {
	return candidateDescription(raw, r.remote, r.kind, false)
}

/**
 * @param ctx Session lifetime.
 * @param policy Device-owned relay host or a single private test subnet.
 * @param data Ready message from the authenticated signaling channel.
 * @returns Network and SDP constraints. Deny public direct ICE and non-TLS TURN.
 */
func routeFor(ctx context.Context, policy taskPolicy, data []byte) (taskRoute, error) {
	var msg ready
	var r taskRoute
	if decode(data, &msg) != nil || msg.Type != "ready" || msg.Relay == nil || msg.Servers == nil {
		return r, errProtocol
	}
	if !*msg.Relay {
		prefix, err := netip.ParsePrefix(policy.LAN)
		if err != nil || prefix != prefix.Masked() || !prefix.Addr().Is4() || !prefix.Addr().IsPrivate() ||
			prefix.Bits() < 24 || prefix.Bits() > 30 || len(msg.Servers) != 0 {
			return r, errProtocol
		}
		r.kind = ice.CandidateTypeHost
		r.remote = func(ip net.IP) bool {
			addr, ok := netip.AddrFromSlice(ip)
			return ok && prefix.Contains(addr.Unmap())
		}
		r.local = r.remote
		return r, nil
	}
	if len(msg.Servers) != 1 || !taskName.MatchString(policy.Host) {
		return r, errProtocol
	}
	entry := msg.Servers[0]
	if len(entry.URLs) != 1 || len(entry.Username) < 8 || len(entry.Username) > 256 ||
		len(entry.Credential) < 20 || len(entry.Credential) > 512 || entry.Credential == entry.Username {
		return r, errProtocol
	}
	raw := entry.URLs[0]
	start := "turns:" + policy.Host + ":"
	const end = "?transport=tcp"
	port, err := strconv.ParseUint(strings.TrimSuffix(strings.TrimPrefix(raw, start), end), 10, 16)
	if err != nil || port == 0 || raw != start+strconv.FormatUint(port, 10)+end {
		return r, errProtocol
	}
	ips, err := net.DefaultResolver.LookupIP(ctx, "ip4", policy.Host)
	if err != nil || len(ips) == 0 {
		return r, errProtocol
	}
	for _, ip := range ips {
		if !ip.IsGlobalUnicast() || ip.IsPrivate() {
			return r, errProtocol
		}
	}
	r.kind = ice.CandidateTypeRelay
	r.cfg.ICETransportPolicy = webrtc.ICETransportPolicyRelay
	r.cfg.ICEServers = []webrtc.ICEServer{{URLs: entry.URLs, Username: entry.Username, Credential: entry.Credential}}
	r.local = func(ip net.IP) bool { return !ip.IsLoopback() && ip.To4() != nil }
	r.remote = func(ip net.IP) bool {
		for _, allowed := range ips {
			if ip.Equal(allowed) {
				return true
			}
		}
		return false
	}
	return r, nil
}

/**
 * @param ctx Host lifetime.
 * @param control Dedicated bounded host pipe.
 * @param stop Lease cancellation.
 * @param routes Receives exactly one validated policy.
 * @param offers Receives exactly one complete offer.
 * @returns Nothing. Any framing, authorization or negotiation error ends this process.
 */
func readHost(ctx context.Context, control io.Reader, stop context.CancelCauseFunc,
	routes chan<- taskRoute, offers chan<- string) {
	defer stop(errProtocol)
	scanner := bufio.NewScanner(control)
	scanner.Buffer(make([]byte, 4096), maxMessage+1)
	var policy taskPolicy
	if !scanner.Scan() || decode(scanner.Bytes(), &policy) != nil || !scanner.Scan() {
		return
	}
	route, err := routeFor(ctx, policy, scanner.Bytes())
	if err != nil {
		return
	}
	routes <- route
	timer := time.AfterFunc(lease, func() { stop(errProtocol) })
	defer timer.Stop()
	offered := false
	for scanner.Scan() {
		var msg signal
		if ctx.Err() != nil || decode(scanner.Bytes(), &msg) != nil {
			return
		}
		switch {
		case msg.Type == "lease" && msg.SDP == "":
			if !timer.Stop() {
				return
			}
			timer.Reset(lease)
		case msg.Type == "offer" && !offered && msg.SDP != "":
			offered = true
			offers <- msg.SDP
		case msg.Type == "stop" && msg.SDP == "":
			stop(errStop)
			return
		default:
			return
		}
	}
}

/**
 * @returns Session status only. The Node host owns TLS signaling, file descriptors
 * and capture permissions. No secrets, SDP or frames are written to the filesystem.
 */
func taskSession() error {
	pipe := os.NewFile(3, "signal")
	if pipe == nil {
		return errProtocol
	}
	defer pipe.Close()
	parent, finish := context.WithTimeout(context.Background(), maxDuration)
	defer finish()
	ctx, stop := context.WithCancelCause(parent)
	defer stop(nil)
	routes := make(chan taskRoute, 1)
	offers := make(chan string, 1)
	go readHost(ctx, pipe, stop, routes, offers)
	var route taskRoute
	select {
	case <-ctx.Done():
		return context.Cause(ctx)
	case <-time.After(lease):
		return errProtocol
	case route = <-routes:
	}
	var offer string
	select {
	case <-ctx.Done():
		return context.Cause(ctx)
	case offer = <-offers:
	}
	pc, track, connected, err := scopedPeer(route.cfg, stop, route.local, route.remote)
	if err != nil {
		return err
	}
	defer pc.Close()
	response, err := scopedAnswer(ctx, pc, offer, route.filterOffer, route.filterAnswer)
	if err != nil {
		return err
	}
	output := json.NewEncoder(os.Stdout)
	if err = output.Encode(signal{Type: "answer", SDP: response}); err != nil {
		return err
	}
	select {
	case <-ctx.Done():
		return context.Cause(ctx)
	case <-connected:
	}
	if ctx.Err() != nil || output.Encode(signal{Type: "connected"}) != nil {
		return errProtocol
	}
	done := make(chan error, 1)
	go func() { _, err := publish(ctx, os.Stdin, track); done <- err }()
	select {
	case <-ctx.Done():
		return context.Cause(ctx)
	case err = <-done:
		if err == nil && ctx.Err() == nil {
			return output.Encode(signal{Type: "ended"})
		}
		return err
	}
}
