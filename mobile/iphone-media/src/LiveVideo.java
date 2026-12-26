package com.okfred.iphone;

import java.io.DataInputStream;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.util.ArrayDeque;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.TimeUnit;

/** One trusted host-owned pipe. No file, capture, network or task controls. */
final class LiveVideo {
    static final int MAX_PACKET = 4 << 20;
    static final int MAX_BYTES = 96 << 20;
    static final long MAX_US = 90_000_000L;
    static final int OUTPUT_WIDTH = 480;

    /** Bound the number of outstanding codec buffers and reject missing or reordered frames. */
    static final class Clock {
        private final ArrayDeque<Long> pending = new ArrayDeque<>();
        private final ArrayDeque<Long> arrivals = new ArrayDeque<>();
        private long last = -1;

        /** @param pts timestamp submitted to the codec @returns nothing. */
        void sent(long pts) throws IOException {
            if (pts <= last || pts >= MAX_US || pending.size() == 16) throw new IOException("codec-lag");
            last = pts;
            pending.addLast(pts);
            arrivals.addLast(System.nanoTime());
        }

        /** @param pts timestamp returned by the codec @returns nothing, fails on any mismatch. */
        void received(long pts) throws IOException {
            if (pending.isEmpty() || pending.removeFirst() != pts) throw new IOException("codec-time");
            if (System.nanoTime() - arrivals.removeFirst() > 1_000_000_000L) throw new IOException("codec-stale");
        }

        /** @returns nothing, fails if any submitted picture is unaccounted for. */
        void finish() throws IOException {
            if (!pending.isEmpty()) throw new IOException("codec-count");
        }
    }

    /** Input frame. A null payload is the explicit clean EOF marker. */
    static final class Frame {
        final byte[] data;
        final long pts;

        /** @param data HEVC slices @param pts relative microseconds. */
        Frame(byte[] data, long pts) {
            this.data = data;
            this.pts = pts;
        }
    }

    /** Consume stdin independently of MediaCodec so a stationary source never delays draining. */
    static final class Source {
        final AccessUnits.Reader reader = new AccessUnits.Reader(true);
        private final ArrayBlockingQueue<Frame> frames = new ArrayBlockingQueue<>(4);
        private final DataInputStream input;
        private volatile boolean failed;

        /** @param input single task-scoped binary stream. */
        Source(DataInputStream input) throws IOException {
            this.input = input;
            byte[] first = reader.next(input);
            if (first == null) throw new IOException("empty");
            frames.add(new Frame(first, reader.pts));
        }

        /** @returns nothing. Start only after decoder and encoder startup. */
        void start() {
            Thread pump = new Thread(() -> {
                try {
                    while (true) {
                        byte[] data = reader.next(input);
                        if (!frames.offer(new Frame(data, reader.pts), 250, TimeUnit.MILLISECONDS)) {
                            throw new IOException("backpressure");
                        }
                        if (data == null) return;
                    }
                } catch (Exception failure) {
                    failed = true;
                    frames.clear();
                }
            }, "input");
            pump.setDaemon(true);
            pump.start();
        }

        /** @returns nothing. A blocked or malformed pipe invalidates the whole prediction chain. */
        void check() throws IOException {
            if (failed) throw new IOException("live-input");
        }

        /** @returns next complete picture, EOF marker, or null while stationary. */
        Frame poll() throws IOException {
            check();
            return frames.poll();
        }
    }

    /** Parse bounded HEVC SPS dimensions before allocating a decoder. */
    static final class Format {
        final int width;
        final int height;
        final int outHeight;
        private final byte[] rbsp;
        private int limit;
        private int cursor;

        /** @param config normalized VPS, SPS, PPS from the opening IDR. */
        Format(byte[] config) throws IOException {
            if (config.length > 64 * 1024) throw new IOException("config-size");
            int start = AccessUnits.prefix(config, 4) + 4;
            int end = AccessUnits.prefix(config, start);
            if (end <= start + 2 || ((config[start] & 126) >> 1) != 33) throw new IOException("sps");
            rbsp = new byte[end - start];
            for (int j = start + 2; j < end; j++) {
                if (config[j] == 3 && config[j - 1] == 0 && config[j - 2] == 0) continue;
                rbsp[limit++] = config[j];
            }
            bits(4);
            int layers = bits(3);
            if (layers > 6) throw new IOException("sps-layers");
            bits(1);
            cursor += 96;
            int skip = 0;
            for (int j = 0; j < layers; j++) skip += 88 * bits(1) + 8 * bits(1);
            cursor += skip + (layers == 0 ? 0 : (8 - layers) * 2);
            if (ue() > 15 || ue() != 1) throw new IOException("sps-chroma");
            int w = ue(), h = ue();
            if (w > 1536 || h > 3264) throw new IOException("sps-size");
            if (bits(1) == 1) {
                w -= 2 * (ue() + ue());
                h -= 2 * (ue() + ue());
            }
            if (w < OUTPUT_WIDTH || w > 1440 || h <= w || h > 3200 || 2 * h > 5 * w
                    || ((w | h) & 1) != 0 || ue() != 0 || ue() != 0) throw new IOException("sps-layout");
            width = w;
            height = h;
            outHeight = 2 * Math.round(OUTPUT_WIDTH * height / (2f * width));
        }

        /** @param count bit width @returns next unsigned field. */
        private int bits(int count) throws IOException {
            if (cursor + count > limit * 8) throw new IOException("short-sps");
            int value = 0;
            while (count-- > 0) {
                value = (value << 1) | ((rbsp[cursor / 8] >> (7 - cursor % 8)) & 1);
                cursor++;
            }
            return value;
        }

        /** @returns a small unsigned Exp-Golomb field. */
        private int ue() throws IOException {
            int n = 0;
            while (bits(1) == 0) if (++n > 15) throw new IOException("sps-value");
            return (1 << n) - 1 + bits(n);
        }
    }

    /**
     * @param data visible plane beginning at the crop origin
     * @param row stride in bytes @param step sample stride
     * @param w visible columns @param h visible rows
     * @returns nothing. Reject ambiguous padding and short/interleaved planes.
     */
    private static void check(ByteBuffer data, int row, int step, int w, int h) throws IOException {
        if (w < 1 || h < 1 || step < 1 || step > 2 || row < w * step
                || (long)(h - 1) * row + (w - 1) * step >= data.remaining()) throw new IOException("plane-layout");
    }

    /**
     * @param src visible Y, U or V plane @param stride input stride @param pixel input pixel stride
     * @param w source width @param h source height
     * @param dst matching encoder plane @param pitch output stride @param step output pixel stride
     * @param outW target width @param outH target height
     * @returns nothing. Only copy the visible image, never padding or metadata.
     */
    static void scale(ByteBuffer src, int stride, int pixel, int w, int h,
                      ByteBuffer dst, int pitch, int step, int outW, int outH) throws IOException {
        check(src, stride, pixel, w, h);
        check(dst, pitch, step, outW, outH);
        for (int y = 0; y < outH; y++) {
            int base = src.position() + (2 * y + 1) * h / (2 * outH) * stride;
            int target = dst.position() + y * pitch;
            for (int x = 0; x < outW; x++) {
                int from = base + (2 * x + 1) * w / (2 * outW) * pixel;
                dst.put(target + x * step, src.get(from));
            }
        }
    }
}
