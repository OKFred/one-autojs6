package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"io"
	"math/rand/v2"
	"time"

	"github.com/pion/rtp"
	"github.com/pion/rtp/codecs"
)

const (
	maxFrame    = 1 << 20
	maxBytes    = 96 << 20
	maxDuration = 90 * time.Second
)

var errFrame = errors.New("invalid access unit")

type totals struct {
	Frames int `json:"frames"`
	Bytes  int `json:"bytes"`
}

type videoSink interface {
	WriteRTP(*rtp.Packet) error
}

/**
 * Validate Annex-B before publishing, including decoder bootstrap. Exclude SEI metadata.
 * @param data One already privacy-approved access unit.
 * @param first Whether the decoder still requires an independent first picture.
 * @returns Video RTP payloads or a framing error.
 */
func packetize(data []byte, first bool) ([][]byte, error) {
	start := []byte{0, 0, 1}
	payloader := codecs.H264Payloader{DisableStapA: true}
	var packets [][]byte
	var sps, pps, picture bool
	for count := 0; len(data) > 0; count++ {
		prefix, body, ok := bytes.Cut(data, start)
		if !ok || len(prefix) > 1 || (len(prefix) > 0 && prefix[0] != 0) || count >= 128 {
			return nil, errFrame
		}
		end := bytes.Index(body, start)
		if end < 0 {
			end = len(body)
		} else if end > 0 && body[end-1] == 0 {
			end--
		}
		nalu := body[:end]
		data = body[end:]
		if len(nalu) < 2 || nalu[0]&0x80 != 0 {
			return nil, errFrame
		}
		switch nalu[0] & 31 {
		case 7:
			sps = true
		case 8:
			pps = true
		case 5:
			if first && (!sps || !pps) {
				return nil, errFrame
			}
			picture = true
		case 1:
			if first {
				return nil, errFrame
			}
			picture = true
		case 6, 9, 12:
			continue
		default:
			return nil, errFrame
		}
		packets = append(packets, payloader.Payload(1150, nalu)...)
	}
	if !picture {
		return nil, errFrame
	}
	return packets, nil
}

/**
 * Consume one bounded frame at a time. Preserve presentation intervals on the 90 kHz RTP clock.
 * @param ctx Authorization lifetime.
 * @param input Length (u32 BE), relative PTS in microseconds (u64 BE), then Annex-B bytes.
 * @param track The only outbound track.
 * @returns Non-sensitive counters and an error if input or transmission failed.
 */
func publish(ctx context.Context, input io.Reader, track videoSink) (totals, error) {
	var header [12]byte
	var stats totals
	var previous uint64
	var start time.Time
	offset := rand.Uint32()
	sequence := rtp.NewRandomSequencer()
	for {
		if err := ctx.Err(); err != nil {
			return stats, err
		}
		if _, err := io.ReadFull(input, header[:]); err != nil {
			if err == io.EOF && stats.Frames > 0 {
				return stats, nil
			}
			return stats, errFrame
		}
		size := binary.BigEndian.Uint32(header[:4])
		pts := binary.BigEndian.Uint64(header[4:])
		if size == 0 || size > maxFrame || stats.Bytes+int(size) > maxBytes ||
			pts >= uint64(maxDuration.Microseconds()) || stats.Frames >= 90*60 {
			return stats, errFrame
		}
		timestamp := pts * 9 / 100
		if stats.Frames != 0 && timestamp <= previous {
			return stats, errFrame
		}
		previous = timestamp
		data := make([]byte, size)
		if _, err := io.ReadFull(input, data); err != nil {
			return stats, errFrame
		}
		packets, err := packetize(data, stats.Frames == 0)
		if err != nil {
			return stats, err
		}
		if stats.Frames == 0 {
			start = time.Now().Add(-time.Duration(pts) * time.Microsecond)
		}
		if delay := time.Until(start.Add(time.Duration(pts) * time.Microsecond)); delay > 0 {
			select {
			case <-ctx.Done():
				return stats, ctx.Err()
			case <-time.After(delay):
			}
		}
		for index, payload := range packets {
			if err := ctx.Err(); err != nil {
				return stats, err
			}
			packet := &rtp.Packet{Header: rtp.Header{
				Version: 2, SequenceNumber: sequence.NextSequenceNumber(),
				Timestamp: offset + uint32(timestamp), Marker: index+1 == len(packets),
			}, Payload: payload}
			if err := track.WriteRTP(packet); err != nil {
				return stats, err
			}
		}
		stats.Frames++
		stats.Bytes += int(size)
	}
}
