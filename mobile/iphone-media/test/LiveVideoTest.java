package com.okfred.iphone;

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

/** Host verification of task video framing, time limits and stale queue rejection. */
public final class LiveVideoTest {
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
        if (args.length == 1 && "--dynamic".equals(args[0])) dynamic();
        System.out.println("Live video checks passed");
    }
}
