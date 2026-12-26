package main

import (
	"context"
	"errors"
	"io"
	"net"
	"strings"

	"github.com/pion/ice/v4"
	"github.com/pion/logging"
	"github.com/pion/sdp/v3"
	"github.com/pion/webrtc/v4"
)

var errPeer = errors.New("invalid read-only peer")

/**
 * Allow exactly one active, receive-only video section and no other media or data.
 * @param offer Complete SDP from the viewer.
 * @returns Whether the requested media direction and type are safe to answer.
 */
func validOffer(offer string) bool {
	var desc sdp.SessionDescription
	if desc.UnmarshalString(offer) != nil || len(desc.MediaDescriptions) != 1 {
		return false
	}
	m := desc.MediaDescriptions[0]
	if m.MediaName.Media != "video" || m.MediaName.Port.Value == 0 ||
		strings.Join(m.MediaName.Protos, "/") != "UDP/TLS/RTP/SAVPF" {
		return false
	}
	directions := 0
	for _, a := range append(desc.Attributes, m.Attributes...) {
		switch a.Key {
		case "recvonly":
			directions++
		case "sendrecv", "sendonly", "inactive", "sctp-port", "sctpmap":
			return false
		}
	}
	return directions == 1
}

/**
 * Check each relay endpoint before ICE and omit diagnostic related addresses.
 * The TCP connection to the PC is distinct from its loopback UDP allocations.
 * @param raw Non-trickle offer or answer.
 * @returns SDP stripped of the device's TURN socket address, or an error.
 */
func relayDescription(raw string) (string, error) {
	return candidateDescription(raw, func(ip net.IP) bool { return ip.Equal(net.IPv4(127, 0, 0, 1)) }, ice.CandidateTypeRelay)
}

/**
 * @param raw Complete SDP.
 * @param allowed Independently approved candidate addresses.
 * @param kind Relay for production, or host only on the configured lab subnet.
 * @returns SDP without related addresses.
 */
func candidateDescription(raw string, allowed func(net.IP) bool, kind ice.CandidateType) (string, error) {
	lines := strings.Split(raw, "\r\n")
	found := false
	for i, line := range lines {
		if strings.ContainsAny(line, "\r\n") {
			return "", errPeer
		}
		text, ok := strings.CutPrefix(line, "a=candidate:")
		if !ok {
			continue
		}
		candidate, err := ice.UnmarshalCandidate(text)
		if err != nil || candidate.Type() != kind || candidate.NetworkType() != ice.NetworkTypeUDP4 ||
			!allowed(net.ParseIP(candidate.Address())) || candidate.Port() == 0 || strings.Contains(text, "%") {
			return "", errPeer
		}
		lines[i], _, _ = strings.Cut(line, " raddr ")
		found = found || candidate.Component() == ice.ComponentRTP
	}
	if !found {
		return "", errPeer
	}
	return strings.Join(lines, "\r\n"), nil
}

/**
 * Build a send-only H.264 peer. All remote ICE peers are PC-local allocations.
 * @param config Validated server-provided policy and TURN credentials.
 * @param stop Session cancellation function.
 * @returns Peer, publication track and connection notification, or an error.
 */
func newPeer(config webrtc.Configuration, stop context.CancelCauseFunc) (*webrtc.PeerConnection, *webrtc.TrackLocalStaticRTP, <-chan struct{}, error) {
	return scopedPeer(config, stop, net.IP.IsLoopback, func(ip net.IP) bool { return ip.Equal(net.IPv4(127, 0, 0, 1)) })
}

/**
 * @param config Validated transport.
 * @param stop Session cancellation.
 * @param local Approved interfaces.
 * @param remote Approved addresses.
 * @returns Single send-only peer with no audio or data.
 */
func scopedPeer(config webrtc.Configuration, stop context.CancelCauseFunc, local, remote func(net.IP) bool) (*webrtc.PeerConnection, *webrtc.TrackLocalStaticRTP, <-chan struct{}, error) {
	var engine webrtc.MediaEngine
	codec := webrtc.RTPCodecCapability{
		MimeType: webrtc.MimeTypeH264, ClockRate: 90000,
		SDPFmtpLine: "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f",
	}
	if err := engine.RegisterCodec(webrtc.RTPCodecParameters{RTPCodecCapability: codec, PayloadType: 106}, webrtc.RTPCodecTypeVideo); err != nil {
		return nil, nil, nil, err
	}
	var settings webrtc.SettingEngine
	settings.LoggerFactory = &logging.DefaultLoggerFactory{Writer: io.Discard}
	settings.SetNetworkTypes([]webrtc.NetworkType{webrtc.NetworkTypeUDP4})
	settings.SetIncludeLoopbackCandidate(true)
	settings.SetICEMulticastDNSMode(ice.MulticastDNSModeDisabled)
	settings.SetIPFilter(local)
	settings.SetRemoteIPFilter(remote)
	api := webrtc.NewAPI(webrtc.WithMediaEngine(&engine), webrtc.WithSettingEngine(settings))
	track, err := webrtc.NewTrackLocalStaticRTP(codec, "screen", "iphone")
	if err != nil {
		return nil, nil, nil, err
	}
	pc, err := api.NewPeerConnection(config)
	if err != nil {
		return nil, nil, nil, err
	}
	transceiver, err := pc.AddTransceiverFromTrack(track, webrtc.RTPTransceiverInit{Direction: webrtc.RTPTransceiverDirectionSendonly})
	if err != nil {
		pc.Close()
		return nil, nil, nil, err
	}
	connected := make(chan struct{}, 1)
	pc.OnConnectionStateChange(func(state webrtc.PeerConnectionState) {
		switch state {
		case webrtc.PeerConnectionStateConnected:
			select {
			case connected <- struct{}{}:
			default:
			}
		case webrtc.PeerConnectionStateFailed, webrtc.PeerConnectionStateDisconnected:
			stop(errPeer)
		}
	})
	sender := transceiver.Sender()
	go func() {
		for {
			if _, _, err := sender.ReadRTCP(); err != nil {
				return
			}
		}
	}()
	return pc, track, connected, nil
}

/**
 * Negotiate once, with non-trickle candidates and a single H.264 track.
 * @param ctx Signaling lifetime.
 * @param pc Publisher peer.
 * @param offer Complete receive-only offer.
 * @returns Answer including ICE candidates.
 */
func answer(ctx context.Context, pc *webrtc.PeerConnection, offer string) (string, error) {
	var filter func(string) (string, error)
	if pc.GetConfiguration().ICETransportPolicy == webrtc.ICETransportPolicyRelay {
		filter = relayDescription
	}
	return scopedAnswer(ctx, pc, offer, filter)
}

/**
 * @param ctx Signaling lifetime.
 * @param pc Video publisher peer.
 * @param offer Complete receive-only offer.
 * @param filter Candidate policy applied independently in both directions.
 * @returns Send-only answer.
 */
func scopedAnswer(ctx context.Context, pc *webrtc.PeerConnection, offer string, filter func(string) (string, error)) (string, error) {
	if !validOffer(offer) {
		return "", errPeer
	}
	if filter != nil {
		var err error
		offer, err = filter(offer)
		if err != nil {
			return "", err
		}
	}
	if err := pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: offer}); err != nil {
		return "", err
	}
	local, err := pc.CreateAnswer(nil)
	if err != nil {
		return "", err
	}
	complete := webrtc.GatheringCompletePromise(pc)
	if err := pc.SetLocalDescription(local); err != nil {
		return "", err
	}
	select {
	case <-ctx.Done():
		return "", ctx.Err()
	case <-complete:
	}
	description := pc.LocalDescription()
	if description == nil || !strings.Contains(description.SDP, "a=sendonly\r\n") || !strings.Contains(description.SDP, "a=candidate:") {
		return "", errPeer
	}
	if filter != nil {
		return filter(description.SDP)
	}
	return description.SDP, nil
}
