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

    /** @param pts relative microseconds @returns one bounded JPEG envelope (decoder tested on Android). */
    private static byte[] picture(long pts) {
        ByteBuffer record = ByteBuffer.allocate(44);
        record.putInt(32).putLong(pts).putShort((short) 0xffd8);
        record.putShort(42, (short) 0xffd9);
        return record.array();
    }

    /** @returns nothing, checks image boundaries, size, geometry and timing limits. */
    private static void calculatorProtocol() throws IOException {
        Calculator shots = new Calculator();
        reject(() -> shots.next(input(new byte[0])));
        reject(() -> shots.next(input(new byte[] {0, 65, 0, 0})));
        reject(() -> shots.next(input(picture(-1))));
        reject(() -> shots.next(input(picture(1))));
        reject(() -> shots.next(input(Arrays.copyOf(picture(0), 43))));
        byte[] malformed = picture(0);
        malformed[43] = 0;
        reject(() -> shots.next(input(malformed)));
        assert shots.next(input(picture(0))).length == 32;
        assert shots.next(input(picture(6_000_000))).length == 32;
        reject(() -> shots.next(input(picture(6_000_000))));
        reject(() -> shots.next(input(picture(6_249_999))));
        reject(() -> shots.next(input(picture(18_000_001))));
        for (int i = 2; i < 36; i++) assert shots.next(input(picture(5_000_000 + i * 900_000L))) != null;
        reject(() -> shots.next(input(picture(39_500_000))));
        assert shots.next(input(new byte[0])) == null;
        shots.dimensions(1290, 2796);
        reject(() -> shots.dimensions(430, 932));
        reject(() -> new Calculator().dimensions(430, 933));
        reject(() -> new Calculator().dimensions(1720, 3728));
        byte[] png = picture(0);
        ByteBuffer.wrap(png).position(12).putLong(0x89504e470d0a1a0aL)
                .putInt(13).putInt(0x49484452).putLong(36, 0x49454e44ae426082L);
        Calculator first = new Calculator();
        assert first.next(input(png)).length == 32;
        for (int i = 1; i <= 5; i++) first.next(input(picture(12_000_000L * i)));
        reject(() -> first.next(input(picture(65_000_000L))));
    }

    /** @param light choose the background polarity @returns simple keypad geometry for host-only tests. */
    private static int[] keypad(boolean light) {
        int[] rgb = new int[430 * 932];
        int background = light ? 0xffeeeeee : 0xff000000;
        int button = light ? 0xffd8d8d8 : 0xff333333;
        int ink = light ? 0xff000000 : 0xffffffff;
        Arrays.fill(rgb, background);
        for (int y = 312; y < 360; y++) Arrays.fill(rgb, y * 430 + 360, y * 430 + 368, ink);
        for (int row = 0; row < 5; row++) {
            int cy = 433 + row * 98;
            for (int cx : new int[] {63, 164, 266, 368}) {
                for (int y = -45; y <= 45; y++) {
                    for (int x = -45; x <= 45; x++) {
                        if (x * x + y * y > 45 * 45) continue;
                        int c = cx == 368 ? 0xfff19837 : button;
                        rgb[(cy + y) * 430 + cx + x] = Math.abs(x) < 4 && Math.abs(y) < 15 ? ink : c;
                    }
                }
            }
        }
        return rgb;
    }

    /** @returns nothing, rejects unrelated screens, covered keys, missing results and foreign colors. */
    private static void calculatorLayout() {
        for (boolean light : new boolean[] {false, true}) {
            int[] rgb = keypad(light);
            Calculator.verify(rgb);
            Arrays.fill(rgb, 450 * 430, 560 * 430, 0xff808080);
            reject(() -> Calculator.verify(rgb));
            int[] missing = keypad(light);
            Arrays.fill(missing, 300 * 430, 379 * 430, missing[0]);
            reject(() -> Calculator.verify(missing));
            int[] other = keypad(light);
            Arrays.fill(other, 601 * 430, 610 * 430, 0xff00ff40);
            reject(() -> Calculator.verify(other));
            int[] monochrome = keypad(light);
            for (int i = 0; i < monochrome.length; i++) {
                if (monochrome[i] == 0xfff19837) monochrome[i] = 0xffcccccc;
            }
            reject(() -> Calculator.verify(monochrome));
        }
        reject(() -> Calculator.verify(new int[430 * 932]));
        reject(() -> Calculator.verify(new int[438 * 932]));
    }

    /** @returns nothing, verifies the exact privacy crop and interleaved chroma in padded planes. */
    private static void calculatorPlanes() {
        int[] rgb = keypad(false);
        int w = Calculator.OUT_WIDTH, h = Calculator.OUT_HEIGHT;
        int start = 5, stride = w + 8;
        for (int plane = 0; plane < 3; plane++) {
            ByteBuffer a = ByteBuffer.allocate(stride * h + start).position(start);
            ByteBuffer b = ByteBuffer.allocate(stride * h + start).position(start);
            int step = plane == 0 ? 1 : 2;
            Calculator.render(rgb, plane, a, stride, step);
            int[] cropped = rgb.clone();
            Arrays.fill(cropped, 0, 288 * 430, 0xff00ff00);
            Arrays.fill(cropped, 876 * 430, cropped.length, 0xffff00ff);
            Calculator.verify(cropped);
            Calculator.render(cropped, plane, b, stride, step);
            assert Arrays.equals(a.array(), b.array());
            assert a.get(0) == 0 && a.get(start + w) == 0;
            int orange = a.get(start + (145 * h / 588 / step) * stride + (340 * w / 430 / step) * step) & 255;
            assert plane == 0 ? orange > 145 && orange < 170 : plane == 1 ? orange < 80 : orange > 165;
            if (step == 2) assert a.get(start + 1) == 0;
        }
        reject(() -> Calculator.render(rgb, 0, ByteBuffer.allocate(100), 480, 1));
    }

    /** @returns nothing, verifies one independently decodable AVC record per captured timestamp. */
    private static void independentOutput() throws IOException {
        byte[] csd = {0, 0, 1, 103, 1, 0, 0, 1, 104, 2};
        byte[] idr = {0, 0, 1, 101, 3};
        byte[] predicted = {0, 0, 1, 65, 4};
        ByteArrayOutputStream wire = new ByteArrayOutputStream();
        DataOutputStream out = new DataOutputStream(wire);
        for (long pts : new long[] {0, 4_000_000, 4_250_000}) {
            AccessUnits.Writer single = new AccessUnits.Writer(pts);
            reject(() -> single.accept(out, idr, 0));
            single.accept(out, csd, 0);
            reject(() -> single.accept(out, predicted, 0));
            reject(() -> single.accept(out, idr, 1));
            assert wire.size() == 0;
            single.accept(out, idr, 0);
            reject(() -> single.accept(out, idr, 0));
            DataInputStream record = input(wire.toByteArray());
            assert record.readInt() == 18 && record.readLong() == pts;
            for (int type : new int[] {7, 8, 5}) {
                assert record.readInt() == 1 && (record.readByte() & 31) == type;
                record.readByte();
            }
            assert record.available() == 0;
            wire.reset();
        }
    }

    /** @param args unused @returns nothing, fails when a host check fails. */
    public static void main(String[] args) throws IOException {
        if (!BridgeTest.class.desiredAssertionStatus()) throw new AssertionError("run with -ea");
        pixels();
        inputProtocol();
        outputProtocol();
        calculatorProtocol();
        calculatorLayout();
        calculatorPlanes();
        independentOutput();
        System.out.println("Media fixture and Calculator checks passed");
    }
}
