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
 * Build a send-only H.264 peer. Local testing must never contact remote ICE endpoints.
 * @param config Validated server-provided loopback policy and TURN credentials.
 * @param stop Session cancellation function.
 * @returns Peer, publication track and connection notification, or an error.
 */
func newPeer(config webrtc.Configuration, stop context.CancelCauseFunc) (*webrtc.PeerConnection, *webrtc.TrackLocalStaticRTP, <-chan struct{}, error) {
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
	settings.SetIPFilter(net.IP.IsLoopback)
	settings.SetRemoteIPFilter(net.IP.IsLoopback)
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
	if !validOffer(offer) {
		return "", errPeer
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
	return description.SDP, nil
}
