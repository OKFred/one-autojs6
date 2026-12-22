package com.okfred.iphone;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.DataInputStream;
import java.io.DataOutputStream;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.util.Arrays;

/** Host-side protocol and fail-closed tests. Android codecs are not emulated. */
public final class BridgeTest {
    /** An operation expected to fail before publication. */
    interface Rejected {
        /** @returns nothing, throws for rejected data. */
        void run() throws IOException;
    }

    /** @param task invalid operation @returns nothing if the operation failed closed. */
    private static void reject(Rejected task) {
        try {
            task.run();
            throw new AssertionError("unexpected acceptance");
        } catch (IllegalArgumentException | SecurityException | IOException expected) {
            // Expected input rejection.
        }
    }

    /** @param data wire bytes @returns bounded input over the supplied record. */
    private static DataInputStream input(byte[] data) {
        return new DataInputStream(new ByteArrayInputStream(data));
    }

    /** @returns nothing, exercises crop position, padding, UV interleave and single-byte mutations. */
    private static void pixels() {
        assert Pattern.scaledHeight(720, 1280) == 854;
        reject(() -> Pattern.scaledHeight(321, 480));
        reject(() -> Pattern.scaledHeight(1920, 1080));
        reject(() -> Pattern.checkTime(0, Long.MIN_VALUE));
        reject(() -> Pattern.checkTime(1, 0));
        reject(() -> Pattern.checkTime(Pattern.MAX_FRAMES, Pattern.time(Pattern.MAX_FRAMES)));
        for (int frame : new int[] {0, 15, 30, 45}) {
            for (boolean chroma : new boolean[] {false, true}) {
                int step = chroma ? 2 : 1;
                ByteBuffer view = ByteBuffer.allocate(100).position(3);
                Pattern.plane(view, 24, step, 8, 4, frame, chroma, true);
                Pattern.plane(view, 24, step, 8, 4, frame, chroma, false);
                int at = 3 + 24 * 3 + step * 7;
                int value = view.get(at) & 255;
                assert value == (chroma ? 128 : Pattern.luma(frame, 3));
                view.put(at, (byte) (value + 3));
                Pattern.plane(view, 24, step, 8, 4, frame, chroma, false);
                view.put(at, (byte) (value + 10));
                reject(() -> Pattern.plane(view, 24, step, 8, 4, frame, chroma, false));
                view.limit(at);
                reject(() -> Pattern.plane(view, 24, step, 8, 4, frame, chroma, true));
            }
        }
    }

    /** @returns nothing, checks rejection of missing decoder config, partial/oversize and reordered records. */
    private static void inputProtocol() throws IOException {
        byte[] idr = {0, 0, 0, 1, 38, 1, (byte) 128};
        byte[] config = {0, 0, 0, 1, 64, 1, 1, 0, 0, 0, 1, 66, 1, 1, 0, 0, 0, 1, 68, 1, 1};
        ByteBuffer packet = ByteBuffer.allocate(12 + config.length + idr.length);
        packet.putInt(packet.capacity() - 12).putLong(0).put(config).put(idr);
        byte[] data = packet.array();
        AccessUnits.Reader reader = new AccessUnits.Reader();
        assert Arrays.equals(reader.next(input(data)), idr);
        assert Arrays.equals(reader.config, config);
        assert reader.next(input(new byte[0])) == null;
        reject(() -> reader.next(input(data)));
        reject(() -> new AccessUnits.Reader().next(input(Arrays.copyOf(data, data.length - 1))));
        reject(() -> new AccessUnits.Reader().next(input(new byte[] {127, 0, 0, 0})));
        packet.put(16, (byte) 70);
        reject(() -> new AccessUnits.Reader().next(input(data)));
    }

    /** @returns nothing, verifies AVC header repetition, IDR requirements and metadata stripping. */
    private static void outputProtocol() throws IOException {
        byte[] csd = {0, 0, 1, 103, 1, 0, 0, 1, 104, 2};
        byte[] sync = {0, 0, 1, 6, 88, 0, 0, 1, 101, 3};
        byte[] predicted = {0, 0, 1, 65, 4};
        ByteArrayOutputStream wire = new ByteArrayOutputStream();
        DataOutputStream out = new DataOutputStream(wire);
        AccessUnits.Writer writer = new AccessUnits.Writer();
        reject(() -> writer.accept(out, sync, 0));
        writer.accept(out, csd, 0);
        reject(() -> writer.accept(out, predicted, 0));
        assert wire.size() == 0;
        writer.accept(out, sync, 0);
        DataInputStream record = input(wire.toByteArray());
        assert record.readInt() == 18 && record.readLong() == 0;
        for (int type : new int[] {7, 8, 5}) {
            assert record.readInt() == 1 && (record.readByte() & 31) == type;
            record.readByte();
        }
        assert record.available() == 0;
        for (int i = 1; i <= 16; i++) writer.accept(out, predicted, Pattern.time(i));
        reject(() -> writer.accept(out, predicted, Pattern.time(17)));
        writer.accept(out, sync, Pattern.time(17));
        assert writer.frames == 18;
    }

    /** @param args unused @returns nothing, fails when a host check fails. */
    public static void main(String[] args) throws IOException {
        if (!BridgeTest.class.desiredAssertionStatus()) throw new AssertionError("run with -ea");
        pixels();
        inputProtocol();
        outputProtocol();
        System.out.println("Media fixture checks passed");
    }
}
