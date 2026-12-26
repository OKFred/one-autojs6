package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/pion/rtp/codecs"
	"github.com/pion/webrtc/v4"
	"golang.org/x/net/websocket"
)

const bridgeFrames = 60

var annexBStartCode = regexp.MustCompile(`\x00\x00\x00?\x01`)

type bridgeFrame struct {
	ticks uint32
	nals  [][]byte
}

/**
 * Split the fixture independently of the publisher. Annex B permits either
 * three or four bytes for the boundary, which is not carried over RTP.
 * @param au Original synthetic access unit.
 * @returns Ordered NAL units including headers, or nil for malformed input.
 */
func bridgeNALs(au []byte) [][]byte {
	bounds := annexBStartCode.FindAllIndex(au, 129)
	if len(bounds) == 0 || len(bounds) > 128 || bounds[0][0] != 0 {
		return nil
	}
	nals := make([][]byte, len(bounds))
	for i, boundary := range bounds {
		end := len(au)
		if i+1 < len(bounds) {
			end = bounds[i+1][0]
		}
		nal := au[boundary[1]:end]
		if len(nal) < 2 || nal[0]&0x80 != 0 {
			return nil
		}
		nals[i] = nal
	}
	return nals
}

/**
 * Check both boundary widths and preserve even escaped start-code bytes.
 * @param t Test runner.
 * @returns Nothing.
 */
func TestBridgeNALBoundaries(t *testing.T) {
	const short = "\x00\x00\x01"
	const long = "\x00" + short
	const sps = "\x67\x42\x00\x00\x03\x01"
	const idr = "\x65\x88"
	for _, input := range []string{long + sps + short + idr, short + sps + long + idr} {
		nals := bridgeNALs([]byte(input))
		if len(nals) != 2 || string(nals[0]) != sps || string(nals[1]) != idr {
			t.Fatal("NAL content or order changed")
		}
	}
	for _, input := range []string{
		"", sps, "x" + short + sps, short + long + sps, short + sps + long,
		short + "\x67", long + "\xe5\x88", strings.Repeat(short+idr, 129),
	} {
		if bridgeNALs([]byte(input)) != nil {
			t.Fatal("malformed fixture accepted")
		}
	}
}

/**
 * Read only the opt-in synthetic MediaBridge output. Match Pattern.checkTime's
 * 15 fps cadence and one-microsecond tolerance before negotiating a session.
 * @param t Test runner.
 * @returns The bounded records and expected RTP times and payloads.
 */
func bridgeFixture(t *testing.T) ([]byte, [bridgeFrames]bridgeFrame) {
	t.Helper()
	dir := os.Getenv("IPHONE_MEDIA_DIR")
	if dir == "" {
		t.Skip("set IPHONE_MEDIA_DIR to the private synthetic MediaBridge directory")
	}
	parent, err := os.Lstat(dir)
	if err != nil || !filepath.IsAbs(dir) || !parent.IsDir() ||
		(runtime.GOOS != "windows" && parent.Mode().Perm()&0077 != 0) {
		t.Fatal("private fixture directory required")
	}
	const limit = 24 << 20
	path := filepath.Join(dir, "encoded.bin")
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Size() > limit ||
		(runtime.GOOS != "windows" && info.Mode().Perm()&0077 != 0) {
		t.Fatal("private encoded.bin required")
	}
	file, err := os.Open(path)
	if err != nil {
		t.Fatal("fixture open failed")
	}
	defer file.Close()
	if opened, err := file.Stat(); err != nil || !os.SameFile(info, opened) {
		t.Fatal("fixture changed")
	}
	data, err := io.ReadAll(io.LimitReader(file, limit+1))
	if err != nil || int64(len(data)) != info.Size() {
		t.Fatal("fixture read failed")
	}
	var frames [bridgeFrames]bridgeFrame
	remaining := data
	for i := range frames {
		if len(remaining) < 12 {
			t.Fatalf("missing access unit %d", i)
		}
		size := binary.BigEndian.Uint32(remaining)
		pts := binary.BigEndian.Uint64(remaining[4:])
		nominal := uint64(i*1_000_000+7) / 15
		remaining = remaining[12:]
		if size == 0 || size > maxFrame || int(size) > len(remaining) || pts > nominal+1 || pts+1 < nominal {
			t.Fatalf("invalid record %d", i)
		}
		nals := bridgeNALs(remaining[:size])
		if len(nals) == 0 {
			t.Fatalf("invalid Annex B at frame %d", i)
		}
		frames[i] = bridgeFrame{uint32(pts * 90_000 / 1_000_000), nals}
		remaining = remaining[size:]
	}
	if len(remaining) != 0 {
		t.Fatal("unexpected trailing input")
	}
	return data, frames
}

/**
 * Verify the order, headers, content and number of NALs in each access unit.
 * @param t Test runner.
 * @param track The sole receive-only peer's track.
 * @param frames Expected MediaBridge output in presentation order.
 * @returns Received packet count.
 */
func verifyBridgeRTP(t *testing.T, track *webrtc.TrackRemote, frames [bridgeFrames]bridgeFrame) int {
	t.Helper()
	if track.Kind() != webrtc.RTPCodecTypeVideo || track.Codec().MimeType != webrtc.MimeTypeH264 ||
		track.Codec().ClockRate != 90_000 || track.SetReadDeadline(time.Now().Add(9*time.Second)) != nil {
		t.Fatal("expected a single H.264 track")
	}
	var first uint32
	var next uint16
	var packets int
	for i, frame := range frames {
		var received int
		var decoder codecs.H264Packet
		for {
			p, _, err := track.ReadRTP()
			if err != nil {
				t.Fatalf("RTP stopped at frame %d after %d packets", i, packets)
			}
			if packets == 0 {
				first, next = p.Timestamp, p.SequenceNumber
			}
			if p.Timestamp-first != frame.ticks || p.SequenceNumber != next ||
				p.SSRC != uint32(track.SSRC()) || len(p.Payload) > 1150 {
				t.Fatalf("invalid RTP timing, sequence or payload at packet %d", packets)
			}
			next++
			packets++
			part, err := decoder.Unmarshal(p.Payload)
			if err != nil || (p.Marker && len(part) == 0) {
				t.Fatalf("invalid H.264 payload at packet %d", packets)
			}
			// With STAP-A disabled, each completed NAL has one Pion start code.
			if len(part) > 0 {
				nal, ok := bytes.CutPrefix(part, []byte{0, 0, 0, 1})
				if !ok || received >= len(frame.nals) || !bytes.Equal(nal, frame.nals[received]) {
					t.Fatalf("NAL mismatch at frame %d, unit %d", i, received)
				}
				received++
			}
			if p.Marker {
				break
			}
		}
		if received != len(frame.nals) {
			t.Fatalf("frame %d received %d NALs, expected %d", i, received, len(frame.nals))
		}
	}
	return packets
}

/**
 * Exercise the real publisher session, WSS lease and loopback UDP/SRTP path.
 * Only synthetic encoded.bin is accepted by this opt-in test. No external ICE.
 * @param t Test runner.
 * @returns Nothing.
 */
func TestMediaBridgeLoopback(t *testing.T) {
	data, frames := bridgeFixture(t)
	pc, _ := viewer(t)
	var tracks, channels atomic.Int32
	arrived := make(chan *webrtc.TrackRemote, 1)
	pc.OnTrack(func(track *webrtc.TrackRemote, _ *webrtc.RTPReceiver) {
		if tracks.Add(1) == 1 {
			arrived <- track
		}
	})
	pc.OnDataChannel(func(*webrtc.DataChannel) { channels.Add(1) })
	offer := pc.LocalDescription().SDP
	if !validOffer(offer) || !strings.Contains(offer, "a=candidate:") {
		t.Fatal("missing loopback viewer candidate")
	}
	client, server := sockets(t)
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	if err := server.SetReadDeadline(time.Now().Add(15 * time.Second)); err != nil {
		t.Fatal("signaling deadline")
	}
	type outcome struct {
		stats totals
		err   error
	}
	done := make(chan outcome, 1)
	reader, source := io.Pipe()
	defer source.Close()
	go func() {
		if _, err := source.Write(data); err != nil {
			source.CloseWithError(err)
		}
	}()
	go func() {
		stats, err := session(ctx, client, reader)
		done <- outcome{stats, err}
	}()
	if websocket.Message.Send(server, direct) != nil || send(server, signal{Type: "offer", SDP: offer}) != nil {
		t.Fatal("offer failed")
	}
	go func() {
		ticker := time.NewTicker(time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-ticker.C:
				if send(server, signal{Type: "lease"}) != nil {
					cancel()
					return
				}
			case <-ctx.Done():
				return
			}
		}
	}()
	var answer signal
	if websocket.JSON.Receive(server, &answer) != nil || answer.Type != "answer" ||
		strings.Count(answer.SDP, "\r\nm=") != 1 || !strings.Contains(answer.SDP, "\r\nm=video ") ||
		!strings.Contains(answer.SDP, "\r\na=sendonly\r\n") || strings.Contains(answer.SDP, "a=sctp") {
		t.Fatal("expected one send-only video section")
	}
	if pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: answer.SDP}) != nil {
		t.Fatal("answer rejected")
	}
	var packets int
	select {
	case track := <-arrived:
		packets = verifyBridgeRTP(t, track, frames)
	case <-ctx.Done():
		t.Fatal("track timed out")
	case <-done:
		t.Fatal("publisher ended before first packet")
	}
	// Keep the producer pipe open until the receiver verifies all packets.
	// Immediate EOF tears down SRTP and does not guarantee last-packet delivery.
	if source.Close() != nil {
		t.Fatal("input close failed")
	}
	select {
	case end := <-done:
		var terminal signal
		if end.err != nil || end.stats.Frames != bridgeFrames || end.stats.Bytes != len(data)-12*bridgeFrames ||
			websocket.JSON.Receive(server, &terminal) != nil || terminal != (signal{Type: "ended"}) {
			t.Fatal("unexpected publisher statistics or missing ended message")
		}
		if tracks.Load() != 1 || channels.Load() != 0 || len(pc.GetReceivers()) != 1 || len(pc.GetSenders()) != 0 {
			t.Fatal("unexpected track, sender or data channel")
		}
		t.Logf("frames=%d bytes=%d packets=%d ticks=%d audio=0 dataChannels=0 ended=true",
			end.stats.Frames, end.stats.Bytes, packets, frames[bridgeFrames-1].ticks)
	case <-ctx.Done():
		t.Fatal("publisher did not exit on EOF")
	}
}
