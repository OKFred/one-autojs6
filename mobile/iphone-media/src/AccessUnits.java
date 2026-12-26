package com.okfred.iphone;

import java.io.ByteArrayOutputStream;
import java.io.DataInputStream;
import java.io.DataOutputStream;
import java.io.IOException;
import java.util.Arrays;

/** Bounded, binary media records. No input metadata is forwarded to the viewer. */
final class AccessUnits {
    static final int MAX_PACKET = 2 * 1024 * 1024;
    private static final int MAX_STREAM = 24 * 1024 * 1024;
    private static final byte[] PREFIX = {0, 0, 0, 1};

    /** @param data Annex B packet @param from search position @returns NAL prefix offset or end. */
    static int prefix(byte[] data, int from) {
        for (int i = from; i + 2 < data.length; i++) {
            if (data[i] == 0 && data[i + 1] == 0 && (data[i + 2] == 1 ||
                    (i + 3 < data.length && data[i + 2] == 0 && data[i + 3] == 1))) return i;
        }
        return data.length;
    }

    /** @param target normalized packet @param data source @param from NAL header @param end limit @returns nothing. */
    static void append(ByteArrayOutputStream target, byte[] data, int from, int end) {
        target.write(PREFIX, 0, PREFIX.length);
        target.write(data, from, end - from);
    }

    /** Input side. Only one access unit per record and one fixed HEVC configuration per stream. */
    static final class Reader {
        int frames;
        long pts;
        byte[] config;
        private int bytes;
        private final boolean live;

        /** @returns the strict synthetic fixture reader. */
        Reader() {
            this(false);
        }

        /** @param live true only for a separate, task-owned stream with a variable clock. */
        Reader(boolean live) {
            this.live = live;
        }

        /** @param input binary records @returns a decoder access unit or null on clean EOF. */
        byte[] next(DataInputStream input) throws IOException {
            int high = input.read();
            if (high == -1) return null;
            int size = high << 24 | input.readUnsignedByte() << 16
                    | input.readUnsignedByte() << 8 | input.readUnsignedByte();
            if (size < 6 || size > (live ? LiveVideo.MAX_PACKET : MAX_PACKET)
                    || (bytes += size) > (live ? LiveVideo.MAX_BYTES : MAX_STREAM)) {
                throw new IOException("length");
            }
            long stamp = input.readLong();
            if (live) {
                if ((frames == 0 ? stamp != 0 : stamp <= pts) || stamp >= LiveVideo.MAX_US
                        || frames >= 90 * 120) throw new IOException("timestamp");
            } else {
                Pattern.checkTime(frames, stamp);
            }
            pts = stamp;
            byte[] data = new byte[size];
            input.readFully(data);
            if (prefix(data, 0) != 0) throw new IOException("annexb");
            ByteArrayOutputStream params = new ByteArrayOutputStream();
            ByteArrayOutputStream slices = new ByteArrayOutputStream();
            int nextParam = 32;
            int units = 0;
            boolean picture = false;
            for (int offset = 0; offset < data.length;) {
                int at = offset + (data[offset + 2] == 1 ? 3 : 4);
                int end = prefix(data, at);
                if (end - at < 3 || ++units > 128 || (data[at] & 0x80) != 0) {
                    throw new IOException("nal");
                }
                if (live && ((data[at] & 1) != 0 || (data[at + 1] & 0xf8) != 0
                        || (data[at + 1] & 7) == 0)) throw new IOException("hevc-layer");
                int type = (data[at] >> 1) & 63;
                if (type >= 32 && type <= 34) {
                    if (picture || type != nextParam++) throw new IOException("hevc-config");
                    append(params, data, at, end);
                } else if (type < 32) {
                    boolean first = (data[at + 2] & 0x80) != 0;
                    if (picture == first || (frames == 0 && type != 19 && type != 20)) {
                        throw new IOException("hevc-picture");
                    }
                    picture = true;
                    append(slices, data, at, end);
                } else if (type != 35 && type != 39 && type != 40) {
                    throw new IOException("hevc-unit");
                }
                offset = end;
            }
            if (frames == 0) config = params.toByteArray();
            if (!picture || config.length == 0 || (nextParam != 32 &&
                    (nextParam != 35 || !Arrays.equals(config, params.toByteArray())))) {
                throw new IOException("hevc-change");
            }
            frames++;
            return slices.toByteArray();
        }
    }

    /** Output side. Retain the encoder configuration and prefix each independently decodable frame. */
    static final class Writer {
        int frames;
        private final long singlePts;
        private byte[] sps;
        private byte[] pps;
        private int key = -1;
        private LiveVideo.Clock live;
        private LiveVideo.Stills stills;

        /** @param clock live encoder input timestamps, consumed only by output pictures. */
        Writer(LiveVideo.Clock clock) {
            this(clock, null);
        }

        /** @param clock live encoder timestamps @param stills optional paired JPEG records. */
        Writer(LiveVideo.Clock clock, LiveVideo.Stills stills) {
            singlePts = -1;
            live = clock;
            this.stills = stills;
        }

        /** @returns a writer using the original fixed synthetic frame clock. */
        Writer() {
            singlePts = -1;
        }

        /** @param pts caller clock for one fresh encoder instance, whose sole input has timestamp zero. */
        Writer(long pts) {
            if (pts < 0 || pts >= Calculator.MAX_TIME_US) throw new IllegalArgumentException("timestamp");
            singlePts = pts;
        }

        /**
         * @param output binary destination
         * @param data AVC configuration or access unit
         * @param pts relative presentation timestamp
         * @returns nothing, drops non-picture metadata.
         */
        void accept(DataOutputStream output, byte[] data, long pts) throws IOException {
            if (data.length < 4 || data.length > MAX_PACKET || prefix(data, 0) != 0) {
                throw new IOException("avc-framing");
            }
            boolean sync = false;
            ByteArrayOutputStream video = new ByteArrayOutputStream();
            for (int offset = 0; offset < data.length;) {
                int at = offset + (data[offset + 2] == 1 ? 3 : 4);
                int end = prefix(data, at);
                if (at >= end) throw new IOException("avc-unit");
                int type = data[at] & 31;
                if (singlePts >= 0 && (end - at < 2 || (data[at] & 128) != 0
                        || (type != 5 && type != 7 && type != 8 && type != 6 && type != 9 && type != 12))) {
                    throw new IOException("avc-independent");
                }
                if (type == 7) sps = Arrays.copyOfRange(data, at, end);
                if (type == 8) pps = Arrays.copyOfRange(data, at, end);
                if (type == 5 || type == 1) {
                    append(video, data, at, end);
                    sync |= type == 5;
                }
                offset = end;
            }
            if (video.size() == 0) return;
            if (live != null) {
                live.received(pts);
            } else if (singlePts < 0) {
                Pattern.checkTime(frames, pts);
            } else {
                if (frames != 0 || !sync || pts != 0) throw new IOException("avc-independent");
                pts = singlePts;
            }
            int maxInterval = live == null ? Pattern.FPS + 1 : Pattern.FPS * 2;
            if (sps == null || pps == null || (!sync && (key == -1 || frames - key > maxInterval))) {
                throw new IOException("avc-sync");
            }
            int size = video.size() + (sync ? 8 + sps.length + pps.length : 0);
            if (size > (singlePts < 0 && live == null ? MAX_PACKET : 1 << 20)) throw new IOException("avc-size");
            output.writeInt(size);
            output.writeLong(pts);
            if (sync) {
                key = frames;
                output.write(PREFIX);
                output.write(sps);
                output.write(PREFIX);
                output.write(pps);
            }
            video.writeTo(output);
            output.flush();
            frames++;
            if (stills != null) stills.afterFrame(output, pts);
        }
    }
}
