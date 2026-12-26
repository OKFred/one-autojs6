package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"testing"

	"github.com/pion/rtp"
)

var bootstrap = []byte{0, 0, 0, 1, 0x67, 0x42, 0xe0, 0x1f, 0, 0, 1, 0x68, 0xca, 0, 0, 1, 0x65, 0x88}

/**
 * Encode a synthetic access unit with its timestamp.
 * @param pts Presentation timestamp in microseconds.
 * @param data Synthetic NAL units, not a phone capture.
 * @returns A framed access unit for the publishing pipe.
 */
func frame(pts uint64, data []byte) []byte {
	header := make([]byte, 12)
	binary.BigEndian.PutUint32(header, uint32(len(data)))
	binary.BigEndian.PutUint64(header[4:], pts)
	return append(header, data...)
}

type recording []*rtp.Packet

/**
 * Record packets without opening any network connection.
 * @param packet Outgoing RTP packet.
 * @returns No error.
 */
func (r *recording) WriteRTP(packet *rtp.Packet) error {
	*r = append(*r, packet)
	return nil
}

/**
 * The upstream masking encoder may restart for each approved image. Consecutive
 * independent pictures retain their own configuration and irregular PTS.
 * @param t Test runner.
 * @returns Nothing.
 */
func TestIndependentAccessUnits(t *testing.T) {
	var input bytes.Buffer
	var sink recording
	for _, pts := range []uint64{1_000_000, 1_013_000, 1_041_000} {
		input.Write(frame(pts, bootstrap))
	}
	stats, err := publish(t.Context(), &input, &sink)
	if err != nil || stats.Frames != 3 || stats.Bytes != 3*len(bootstrap) || len(sink) != 9 {
		t.Fatal("independent frames rejected")
	}
	for i, ticks := range []uint32{0, 1170, 3690} {
		for j, kind := range []byte{7, 8, 5} {
			p := sink[3*i+j]
			if p.Payload[0]&31 != kind || p.Timestamp-sink[0].Timestamp != ticks || p.Marker != (j == 2) {
				t.Fatal("lost frame configuration or timing")
			}
		}
	}
}

/**
 * Check that damaged or incomplete frames are dropped before packetization.
 * @param t Test runner.
 * @returns Nothing.
 */
func TestMediaBounds(t *testing.T) {
	tooLarge := frame(0, nil)
	binary.BigEndian.PutUint32(tooLarge, maxFrame+1)
	for index, data := range [][]byte{
		nil, {0, 0}, tooLarge, frame(0, nil), frame(90_000_000, bootstrap),
		frame(0, bootstrap)[:15], frame(0, bootstrap[8:]), frame(0, bootstrap[:12]),
		frame(0, []byte{0x65, 0x01}), frame(0, []byte{0, 0, 1, 0x81, 1}),
		frame(0, append(bootstrap, 0, 0, 1, 0x16, 0)), frame(0, []byte{0, 0, 1, 0x41, 1}),
	} {
		var sink recording
		if _, err := publish(t.Context(), bytes.NewReader(data), &sink); !errors.Is(err, errFrame) || len(sink) > 0 {
			t.Fatalf("invalid frame %d was not rejected atomically", index)
		}
	}
	for _, pts := range []uint64{0, 1000, 1001} {
		var sink recording
		data := append(frame(1000, bootstrap), frame(pts, bootstrap)...)
		if _, err := publish(t.Context(), bytes.NewReader(data), &sink); !errors.Is(err, errFrame) || len(sink) != 3 {
			t.Fatal("non-increasing RTP timestamp was accepted")
		}
	}
}

/**
 * Verify marker bits, fragmentation, PTS deltas and removal of metadata.
 * @param t Test runner.
 * @returns Nothing.
 */
func TestPublishRTP(t *testing.T) {
	var sink recording
	dependent := append([]byte{0, 0, 0, 1, 0x06, 12, 13, 0, 0, 1, 0x41}, bytes.Repeat([]byte{1}, 2000)...)
	input := append(frame(0, bootstrap), frame(10_000, dependent)...)
	stats, err := publish(t.Context(), bytes.NewReader(input), &sink)
	if err != nil || stats.Frames != 2 || stats.Bytes != len(bootstrap)+len(dependent) || len(sink) != 5 {
		t.Fatalf("expected two frames, got %+v, %d packets (%v)", stats, len(sink), err)
	}
	for i, kind := range []byte{7, 8, 5, 28, 28} {
		p := sink[i]
		if len(p.Payload) > 1150 || p.Payload[0]&31 != kind || p.Marker != (i == 2 || i == 4) || p.SequenceNumber != sink[0].SequenceNumber+uint16(i) {
			t.Fatalf("bad payload or marker for packet %d", i)
		}
		if i > 2 && p.Timestamp-sink[0].Timestamp != 900 {
			t.Fatal("incorrect timebase")
		}
	}
	cancelled, stop := context.WithCancel(t.Context())
	stop()
	if _, err = publish(cancelled, bytes.NewReader(input), &sink); !errors.Is(err, context.Canceled) || len(sink) != 5 {
		t.Fatal("sent after cancellation")
	}
}
