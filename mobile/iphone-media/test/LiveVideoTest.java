package com.okfred.iphone;

import java.awt.image.BufferedImage;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.DataInputStream;
import java.io.DataOutputStream;
import java.io.IOException;
import java.io.PipedInputStream;
import java.io.PipedOutputStream;
import java.nio.ByteBuffer;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Arrays;
import javax.imageio.ImageIO;
import javax.imageio.stream.MemoryCacheImageInputStream;
import javax.imageio.stream.MemoryCacheImageOutputStream;

/** Host verification of task video framing, time limits and stale queue rejection. */
public final class LiveVideoTest {
    /** Keep a reference to the final borrowed buffer to check its lifetime after the write. */
    private static final class Sink extends ByteArrayOutputStream {
        byte[] last;

        /** @param data borrowed bytes @param off offset @param len count @returns nothing. */
        @Override public void write(byte[] data, int off, int len) {
            last = data;
            super.write(data, off, len);
        }
    }

    /** @param operation blocked operation @returns nothing if rejected. */
    private static void reject(BridgeTest.Rejected operation) {
        try {
            operation.run();
            throw new AssertionError("accepted malformed stream");
        } catch (IOException expected) {
            // Closed the session before emitting the invalid picture.
        }
    }

    /** @param data byte string @returns binary input. */
    private static DataInputStream input(byte[] data) {
        return new DataInputStream(new ByteArrayInputStream(data));
    }

    /** @param pts media time @returns one structurally valid synthetic HEVC NAL group. */
    private static byte[] frame(long pts) {
        byte[] au = {0, 0, 1, 64, 1, 1, 0, 0, 1, 66, 1, 2, 0, 0, 1, 68, 1, 3,
                0, 0, 1, 38, 1, (byte)128};
        return ByteBuffer.allocate(12 + au.length).putInt(au.length).putLong(pts).put(au).array();
    }

    /** @returns nothing. Reject bad starts, changing headers, duration overrun and gaps in output. */
    private static void clocks() throws IOException {
        AccessUnits.Reader reader = new AccessUnits.Reader(true);
        reject(() -> reader.next(input(frame(1))));
        assert reader.next(input(frame(0))) != null;
        reject(() -> new LiveVideo.Format(reader.config));
        assert reader.next(input(frame(11_234_500))) != null;
        reject(() -> reader.next(input(frame(11_234_500))));
        reject(() -> reader.next(input(frame(LiveVideo.MAX_US))));
        byte[] changed = frame(12_000_000);
        changed[17]++;
        reject(() -> reader.next(input(changed)));
        LiveVideo.Clock clock = new LiveVideo.Clock();
        clock.sent(0);
        clock.sent(6000);
        clock.received(0);
        reject(clock::finish);
        clock.received(6000);
        clock.finish();
        reject(() -> clock.sent(6000));
        for (int i = 0; i < 16; i++) clock.sent(10_000L + i);
        reject(() -> clock.sent(20_000));
        reject(() -> clock.received(10_001));
    }

    /** @returns nothing. A stopped input cannot hold the codec drain loop; a full queue must fail. */
    private static void lifecycle() throws Exception {
        try (PipedInputStream stream = new PipedInputStream();
             PipedOutputStream sink = new PipedOutputStream(stream)) {
            sink.write(frame(0));
            LiveVideo.Source source = new LiveVideo.Source(new DataInputStream(stream));
            source.start();
            assert source.poll().pts == 0;
            assert source.poll() == null;
            sink.close();
            LiveVideo.Frame end = null;
            for (int n = 0; n < 100 && end == null; n++) {
                Thread.sleep(5);
                end = source.poll();
            }
            assert end != null && end.data == null;
        }
        ByteArrayOutputStream bytes = new ByteArrayOutputStream();
        for (int i = 0; i < 10; i++) bytes.write(frame(1000L * i));
        LiveVideo.Source saturated = new LiveVideo.Source(input(bytes.toByteArray()));
        saturated.start();
        for (int n = 0; n < 200; n++) {
            Thread.sleep(5);
            try {
                saturated.check();
            } catch (IOException expected) {
                reject(saturated::poll);
                return;
            }
        }
        throw new AssertionError("producer did not stop");
    }

    /** @returns nothing. Preserve visible samples without inter-plane or row padding leakage. */
    private static void scaling() throws IOException {
        ByteBuffer src = ByteBuffer.allocate(96).position(4);
        for (int i = 0; i < 96; i++) src.put(i, (byte) i);
        ByteBuffer dst = ByteBuffer.allocate(24).position(2);
        LiveVideo.scale(src, 20, 2, 8, 4, dst, 10, 2, 4, 2);
        for (int i = 0; i < 8; i++) {
            int at = 2 + i / 4 * 10 + i % 4 * 2;
            assert dst.get(at) == 26 + i / 4 * 40 + i % 4 * 4;
            assert dst.get(at + 1) == 0;
        }
        src.limit(40);
        reject(() -> LiveVideo.scale(src, 20, 2, 8, 4, dst, 10, 2, 4, 2));
    }

    /** @returns nothing. Confirm chroma order, crop, stride and padding on the scaled image. */
    private static void packing() throws IOException {
        int height = 640, area = 480 * height;
        byte[] result = new byte[area * 3 / 2];
        ByteBuffer src = ByteBuffer.allocate(512 * height).position(7);
        for (int i = 0; i < 3; i++) {
            int step = i == 0 ? 1 : 2;
            Arrays.fill(src.array(), (byte) 99);
            for (int y = 0; y < height / step; y++) {
                for (int x = 0; x < 480; x += step) src.put(7 + y * 512 + x, (byte) (i + 1));
            }
            LiveVideo.pack(src, 512, step, i, height, result);
            assert src.position() == 7;
        }
        for (int i = 0; i < area; i++) assert result[i] == 1;
        for (int i = area; i < result.length; i += 2) assert result[i] == 3 && result[i + 1] == 2;
        src.limit(16);
        reject(() -> LiveVideo.pack(src, 512, 1, 0, height, result));
        reject(() -> LiveVideo.pack(src, 512, 1, 3, height, result));
    }

    /** @returns a generated baseline JPEG with application and comment markers, entirely in memory. */
    private static byte[] jpeg() throws IOException {
        ByteArrayOutputStream raw = new ByteArrayOutputStream();
        try (MemoryCacheImageOutputStream stream = new MemoryCacheImageOutputStream(raw)) {
            assert ImageIO.write(new BufferedImage(480, 640, BufferedImage.TYPE_INT_RGB), "jpeg", stream);
        }
        byte[] image = raw.toByteArray();
        ByteArrayOutputStream tagged = new ByteArrayOutputStream();
        tagged.write(image, 0, 2);
        tagged.write(new byte[] {-1, -31, 0, 6, 69, 120, 105, 102, -1, -2, 0, 4, 17, 22});
        tagged.write(image, 2, image.length - 2);
        return tagged.toByteArray();
    }

    /** @returns nothing. One serialized stream with no changes to legacy AVC bytes. */
    private static void stillRecords() throws IOException {
        assert LiveVideo.withStills(new String[] {"--live-stills"});
        for (String mode : new String[] {"--live", "--snapshot", "--probe", "--calculator", "--transcode"}) {
            assert !LiveVideo.withStills(new String[] {mode});
            assert !LiveVideo.withStills(new String[] {"--live-stills", mode});
        }
        byte[] photo = jpeg();
        byte[] config = {0, 0, 0, 1, 103, 1, 0, 0, 0, 1, 104, 1};
        byte[] idr = {0, 0, 0, 1, 101, 2};
        byte[] avc = ByteBuffer.allocate(12 + config.length + idr.length)
                .putInt(config.length + idr.length).putLong(0).put(config).put(idr).array();
        for (boolean enabled : new boolean[] {false, true}) {
            LiveVideo.Clock clock = new LiveVideo.Clock();
            LiveVideo.Stills stills = enabled ? new LiveVideo.Stills() : null;
            AccessUnits.Writer writer = new AccessUnits.Writer(clock, stills);
            Sink stream = new Sink();
            DataOutputStream out = new DataOutputStream(new LiveVideo.PipeBuffer(stream));
            if (enabled) {
                byte[][] borrowed = new byte[1][];
                stills.capture(0, 0, 640, pixels -> {
                    borrowed[0] = pixels;
                    Arrays.fill(pixels, (byte) 12);
                }, (pixels, quality, sink) -> {
                    assert pixels[0] == 12;
                    sink.write(quality == 84 ? new byte[LiveVideo.Stills.LIMIT + 1] : photo);
                    return true;
                });
                assert Arrays.equals(borrowed[0], new byte[480 * 640 * 3 / 2]);
            }
            clock.sent(0);
            writer.accept(out, config, 0);
            assert stream.size() == 0;
            writer.accept(out, idr, 0);
            clock.finish();
            assert Arrays.equals(stream.last, new byte[stream.last.length]);
            DataInputStream wire = input(stream.toByteArray());
            assert Arrays.equals(avc, wire.readNBytes(avc.length));
            if (enabled) {
                int tag = wire.readInt();
                assert tag < 0 && (tag & Integer.MAX_VALUE) <= LiveVideo.Stills.LIMIT;
                assert wire.readLong() == 0;
                byte[] data = wire.readNBytes(tag & Integer.MAX_VALUE);
                assert data.length == (tag & Integer.MAX_VALUE) && data.length < photo.length - 12;
                assert data[2] == -1 && data[3] == (byte) 0xdb;
                // ImageIO.read closes the supplied image stream after decoding.
                BufferedImage decoded = ImageIO.read(new MemoryCacheImageInputStream(new ByteArrayInputStream(data)));
                assert decoded.getWidth() == 480 && decoded.getHeight() == 640;
            }
            assert wire.read() == -1 && writer.frames == 1;
        }
    }

    /** @returns nothing. Reject early attempts on either clock and all failed or stale encodings. */
    private static void stillFailures() throws IOException {
        byte[] good = jpeg();
        byte[] trailing = Arrays.copyOf(good, good.length + 2);
        trailing[trailing.length - 2] = -1;
        trailing[trailing.length - 1] = -39;
        ByteArrayOutputStream stream = new ByteArrayOutputStream();
        DataOutputStream out = new DataOutputStream(stream);
        for (LiveVideo.Stills.Compressor compressor : new LiveVideo.Stills.Compressor[] {
                (p, q, sink) -> { sink.write(good); return false; },
                (p, q, sink) -> { sink.write(good); throw new IOException(); },
                (p, q, sink) -> { sink.write(new byte[LiveVideo.Stills.LIMIT + 1]); return true; },
                (p, q, sink) -> { sink.write(trailing); return true; },
                (p, q, sink) -> { sink.write(good, 0, 19); return true; }
        }) {
            LiveVideo.Stills stills = new LiveVideo.Stills();
            stills.capture(0, 0, 640, p -> {}, compressor);
            stills.afterFrame(out, 0);
            assert stream.size() == 0;
        }
        LiveVideo.Stills stills = new LiveVideo.Stills();
        LiveVideo.Stills.Compressor ok = (p, q, sink) -> { sink.write(good); return true; };
        LiveVideo.Stills.Pixels denied = p -> { throw new AssertionError("too soon"); };
        stills.capture(0, 0, 640, p -> {}, (p, q, sink) -> false);
        stills.capture(2_499_999, 2_500_000_000L, 640, denied, ok);
        stills.capture(2_500_000, 2_499_999_999L, 640, denied, ok);
        stills.capture(2_500_000, 2_500_000_000L, 640, p -> {}, ok);
        stills.afterFrame(out, 2_499_999);
        assert stream.size() == 0;
        stills.afterFrame(out, 2_500_000);
        int size = stream.size();
        assert size > 12 && ByteBuffer.wrap(stream.toByteArray()).getLong(4) == 2_500_000;
        stills.afterFrame(out, 2_500_000);
        long later = System.nanoTime() + 2_500_000_000L;
        stills.capture(5_000_000, later, 640, p -> {}, ok);
        stills.afterFrame(out, 5_000_001);
        stills.afterFrame(out, 5_000_000);
        assert stream.size() == size;
        stills.capture(7_500_000, later + 2_500_000_000L, 640, p -> {}, ok);
        DataOutputStream closed = new DataOutputStream(java.io.OutputStream.nullOutputStream());
        closed.close();
        reject(() -> stills.afterFrame(closed, 7_500_000));
        stills.afterFrame(out, 7_500_000);
        assert stream.size() == size;
    }

    /** @returns nothing. Inspect actual HEVC and AVC records created by dynamic.mjs. */
    private static void dynamic() throws IOException {
        AccessUnits.Reader portrait = new AccessUnits.Reader(true);
        try (DataInputStream stream = new DataInputStream(Files.newInputStream(Path.of("dist/dynamic/source-portrait.bin")))) {
            for (int i = 0; i < 60; i++) assert portrait.next(stream) != null;
            LiveVideo.Format format = new LiveVideo.Format(portrait.config);
            assert format.width == 1290 && format.height == 2796 && format.outHeight == 1040;
            assert portrait.next(stream) == null;
        }
        AccessUnits.Reader reader = new AccessUnits.Reader(true);
        LiveVideo.Clock clock = new LiveVideo.Clock();
        AccessUnits.Writer writer = new AccessUnits.Writer(clock);
        ByteArrayOutputStream accepted = new ByteArrayOutputStream();
        try (DataInputStream hevc = new DataInputStream(Files.newInputStream(Path.of("dist/dynamic/source.bin")));
             DataInputStream avc = new DataInputStream(Files.newInputStream(Path.of("dist/dynamic/encoded.bin")))) {
            for (int i = 0; i < 60; i++) {
                assert reader.next(hevc) != null;
                if (i == 0) {
                    LiveVideo.Format format = new LiveVideo.Format(reader.config);
                    assert format.width == 720 && format.height == 1280 && format.outHeight == 854;
                    byte[] shortSps = Arrays.copyOf(reader.config, 40);
                    reject(() -> new LiveVideo.Format(shortSps));
                }
                int len = avc.readInt();
                long pts = avc.readLong();
                assert pts == reader.pts && len > 0 && len <= (1 << 20);
                clock.sent(pts);
                writer.accept(new DataOutputStream(accepted), avc.readNBytes(len), pts);
            }
            assert reader.next(hevc) == null && avc.read() == -1;
            assert writer.frames == 60 && accepted.size() > 0;
            clock.finish();
        }
    }

    /** @param args optional dynamic fixture flag @returns nothing. */
    public static void main(String[] args) throws Exception {
        if (!LiveVideoTest.class.desiredAssertionStatus()) throw new AssertionError("run with -ea");
        clocks();
        lifecycle();
        scaling();
        packing();
        stillRecords();
        stillFailures();
        if (args.length == 1 && "--dynamic".equals(args[0])) dynamic();
        System.out.println("Live video checks passed");
    }
}
