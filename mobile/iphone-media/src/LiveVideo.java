package com.okfred.iphone;

import java.io.BufferedOutputStream;
import java.io.DataInputStream;
import java.io.DataOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.nio.ByteBuffer;
import java.util.ArrayDeque;
import java.util.Arrays;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.TimeUnit;

/** One trusted host-owned pipe. No file, capture, network or task controls. */
final class LiveVideo {
    static final int MAX_PACKET = 4 << 20;
    static final int MAX_BYTES = 96 << 20;
    static final long MAX_US = 90_000_000L;
    static final int OUTPUT_WIDTH = 480;

    /** @param args exact bridge invocation @returns true only for authorized video with stills. */
    static boolean withStills(String[] args) {
        return args.length == 1 && "--live-stills".equals(args[0]);
    }

    /** Erase the serialized stream's scratch space, including small JPEGs copied during write. */
    static final class PipeBuffer extends BufferedOutputStream {
        /** @param out process-owned binary pipe. */
        PipeBuffer(OutputStream out) {
            super(out);
        }

        /** @returns nothing. Transport errors are fatal and must not leave buffered pixels. */
        @Override public synchronized void flush() throws IOException {
            int used = count;
            try {
                super.flush();
            } finally {
                Arrays.fill(buf, 0, used, (byte) 0);
            }
        }
    }

    /** One pending still at most, owned by the same thread that writes complete AVC records. */
    static final class Stills extends OutputStream {
        static final int LIMIT = 256 * 1024;
        private static final long PERIOD_US = 2_500_000L;
        private final byte[] bytes = new byte[LIMIT];
        private int count;
        private boolean overflow;
        private boolean ready;
        private long lastPts = -1;
        private long lastTime;

        /** Copy only visible samples from the borrowed encoder image. */
        interface Pixels {
            /** @param nv21 tightly packed destination @returns nothing. */
            void copy(byte[] nv21) throws IOException;
        }

        /** Synchronous, in-memory compression of one newly packed picture. */
        interface Compressor {
            /** @param nv21 visible samples @param quality JPEG quality @param out bounded sink @returns success. */
            boolean compress(byte[] nv21, int quality, OutputStream out) throws IOException;
        }

        /** @param value one JPEG byte @returns nothing. Discard overflow without growing the sink. */
        @Override public void write(int value) {
            if (count == LIMIT) overflow = true;
            else bytes[count++] = (byte) value;
        }

        /** @param data JPEG bytes @param offset first byte @param length bytes to append @returns nothing. */
        @Override public void write(byte[] data, int offset, int length) {
            if (length > LIMIT - count) {
                overflow = true;
                return;
            }
            System.arraycopy(data, offset, bytes, count, length);
            count += length;
        }

        /** @returns nothing. Erase temporary and pending bytes on failure, emission or shutdown. */
        void clear() {
            Arrays.fill(bytes, 0, count, (byte) 0);
            count = 0;
            overflow = ready = false;
        }

        /** @param offset start of a validated big-endian JPEG field @returns unsigned value. */
        private int word(int offset) {
            return (bytes[offset] & 255) << 8 | (bytes[offset + 1] & 255);
        }

        /**
         * Accept a single baseline scan from the platform encoder. Strip application and comment
         * segments in place, and reject extra scans, unexpected markers and trailing bytes.
         * @param height visible output rows @returns sanitized size or zero on malformed output.
         */
        private int clean(int height) {
            if (count < 16 || word(0) != 0xffd8 || word(count - 2) != 0xffd9) return 0;
            boolean frame = false;
            int dst = 2;
            for (int pos = 2; pos + 4 <= count - 2;) {
                int marker = word(pos), length = word(pos + 2);
                int end = pos + 2 + length;
                if (length < 2 || end > count - 2) return 0;
                if ((marker >= 0xffe0 && marker <= 0xffef) || marker == 0xfffe) {
                    pos = end;
                    continue;
                }
                if (marker == 0xffc0) {
                    if (frame || length != 17 || bytes[pos + 4] != 8 || word(pos + 5) != height
                            || word(pos + 7) != OUTPUT_WIDTH || bytes[pos + 9] != 3) return 0;
                    frame = true;
                } else if (marker == 0xffda) {
                    if (!frame || length != 12 || bytes[pos + 4] != 3 || end >= count - 2) return 0;
                    for (int i = end; i < count - 2; i++) {
                        if (bytes[i] != (byte) 255) continue;
                        int next = bytes[++i] & 255;
                        if (next != 0 && (next < 0xd0 || next > 0xd7)) return 0;
                    }
                    System.arraycopy(bytes, pos, bytes, dst, count - pos);
                    return dst + count - pos;
                } else if (marker != 0xffdb && marker != 0xffc4 && marker != 0xffdd) return 0;
                System.arraycopy(bytes, pos, bytes, dst, end - pos);
                dst += end - pos;
                pos = end;
            }
            return 0;
        }

        /**
         * @param pts relative video time in microseconds @param now monotonic nanoseconds
         * @param height output rows @param pixels authorized scaled picture @param codec JPEG encoder
         * @returns nothing. Invalid or oversized images never reach the output stream.
         */
        void capture(long pts, long now, int height, Pixels pixels, Compressor codec) {
            if (ready || pts < 0 || pts >= MAX_US || height <= OUTPUT_WIDTH || height > 1200 || (height & 1) != 0
                    || (lastPts >= 0 && (pts - lastPts < PERIOD_US || now - lastTime < PERIOD_US * 1000))) return;
            lastPts = pts;
            lastTime = now;
            byte[] nv21 = new byte[OUTPUT_WIDTH * height * 3 / 2];
            try {
                pixels.copy(nv21);
                for (int quality : new int[] {84, 66, 48}) {
                    clear();
                    if (!codec.compress(nv21, quality, this)) return;
                    if (overflow) continue;
                    int size = clean(height);
                    if (size == 0) return;
                    Arrays.fill(bytes, size, count, (byte) 0);
                    count = size;
                    ready = true;
                    return;
                }
            } catch (IOException | RuntimeException ignored) {
                // Stills are optional. Transport write failures below remain fatal.
            } finally {
                Arrays.fill(nv21, (byte) 0);
                if (!ready) clear();
            }
        }

        /**
         * @param out the AVC writer's serialized stream @param pts just-flushed picture timestamp
         * @returns nothing. A failed write terminates the stream to prevent a framing mismatch.
         */
        void afterFrame(DataOutputStream out, long pts) throws IOException {
            if (!ready || pts < lastPts) return;
            try {
                if (pts != lastPts) return;
                out.writeInt(Integer.MIN_VALUE | count);
                out.writeLong(pts);
                out.write(bytes, 0, count);
                out.flush();
                lastTime = System.nanoTime();
            } finally {
                clear();
            }
        }
    }

    /**
     * @param src scaled crop view @param row row stride @param step sample stride
     * @param plane Y, U or V index @param height visible output rows @param nv21 packed Y then VU
     * @returns nothing. Padding and pixels outside the crop are not copied.
     */
    static void pack(ByteBuffer src, int row, int step, int plane, int height, byte[] nv21) throws IOException {
        if (plane < 0 || plane > 2 || height <= OUTPUT_WIDTH || height > 1200 || (height & 1) != 0
                || nv21.length != OUTPUT_WIDTH * height * 3 / 2) throw new IOException("still-layout");
        int d = plane == 0 ? 1 : 2;
        check(src, row, step, OUTPUT_WIDTH / d, height / d);
        int offset = plane == 0 ? 0 : OUTPUT_WIDTH * height + (plane == 1 ? 1 : 0);
        for (int y = 0; y < height / d; y++) {
            int base = src.position() + row * y;
            int dst = offset + OUTPUT_WIDTH * y;
            for (int x = 0; x < OUTPUT_WIDTH / d; x++) nv21[dst + x * d] = src.get(base + x * step);
        }
    }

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
