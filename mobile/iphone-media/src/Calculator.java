package com.okfred.iphone;

import java.io.DataInputStream;
import java.io.IOException;
import java.nio.ByteBuffer;

/** Isolated screenshot protocol. The caller must verify Calculator AX identity around each capture. */
final class Calculator {
    static final int WIDTH = 430;
    static final int HEIGHT = 932;
    static final int TOP = 288;
    static final int BOTTOM = 876;
    static final int OUT_WIDTH = 480;
    static final int OUT_HEIGHT = 656;
    static final long MAX_TIME_US = 65_000_000;
    private static final int MAX_RECORD = 4 << 20;
    private static final int MAX_BYTES = 96 << 20;
    private static final long PNG = 0x89504e470d0a1a0aL;
    int frames;
    long pts;
    private int total;
    private int scale;

    /** @param in length-prefixed PNG or JPEG input @returns exactly one complete image or null on EOF. */
    byte[] next(DataInputStream in) throws IOException {
        int high = in.read();
        if (high == -1) {
            if (frames == 0) throw new IOException("empty");
            return null;
        }
        int length = high << 24 | in.readUnsignedByte() << 16
                | in.readUnsignedByte() << 8 | in.readUnsignedByte();
        if (frames >= 36 || length < 32 || length > MAX_RECORD || (total += length) > MAX_BYTES) {
            throw new IOException("length");
        }
        long next = in.readLong();
        if (next < 0 || next >= MAX_TIME_US ||
                (frames == 0 ? next != 0 : next - pts < 250_000 || next - pts > 12_000_000)) {
            throw new IOException("timestamp");
        }
        byte[] bytes = new byte[length];
        in.readFully(bytes);
        ByteBuffer buffer = ByteBuffer.wrap(bytes);
        boolean png = buffer.getLong(0) == PNG && buffer.getInt(8) == 13
                && buffer.getInt(12) == 0x49484452 && buffer.getInt(length - 12) == 0
                && buffer.getLong(length - 8) == 0x49454e44ae426082L;
        boolean jpeg = buffer.getShort(0) == (short) 0xffd8 && buffer.getShort(length - 2) == (short) 0xffd9;
        if (!png && !jpeg) throw new IOException("image-format");
        pts = next;
        frames++;
        return bytes;
    }

    /** @param width decoded bounds @param height decoded bounds @returns nothing, limits allocation before decode. */
    void dimensions(int width, int height) throws IOException {
        int factor = width / WIDTH;
        if (factor < 1 || factor > 3 || width != WIDTH * factor || height != HEIGHT * factor
                || (scale != 0 && scale != factor)) throw new IOException("geometry");
        scale = factor;
    }

    /** @param rgb opaque sRGB pixel @returns true for a saturated Calculator operation-key fill. */
    private static boolean orange(int rgb) {
        int r = rgb >> 16 & 255, g = rgb >> 8 & 255, b = rgb & 255;
        return r > 155 && g > 54 && g < 205 && r - g > 32 && g - b > 28;
    }

    /**
     * Count high-contrast glyph pixels in a keypad cell, excluding its circular boundary.
     * @param rgb AX-scale bitmap @param cx cell center @param cy cell center
     * @returns true when a centered digit contrasts with its locally uniform key background.
     */
    private static boolean digit(int[] rgb, int cx, int cy) {
        int bg = rgb[cy * WIDTH + cx - 26] & 255;
        int count = 0;
        for (int y = cy - 23; y <= cy + 23; y++) {
            for (int x = cx - 19; x <= cx + 19; x++) {
                if (Math.abs((rgb[y * WIDTH + x] & 255) - bg) > 78) count++;
            }
        }
        return count >= 42 && count <= 760;
    }

    /**
     * Accept only a portrait basic keypad with a display, five operator rows, and three digit columns.
     * The active operator may be highlighted. No pixel outside the crop is examined for approval.
     * @param rgb opaque sRGB pixels normalized to Calculator AX points
     * @returns nothing, rejects foreign layouts before any image is handed to the encoder.
     */
    static void verify(int[] rgb) {
        if (rgb.length != WIDTH * HEIGHT) throw new IllegalArgumentException("geometry");
        int[] operators = new int[5];
        int background = rgb[TOP * WIDTH + 8] & 255;
        if (background > 65 && background < 190) throw new SecurityException("background");
        int outside = 0, display = 0, covered = 0;
        for (int y = TOP; y < BOTTOM; y++) {
            for (int x = 0; x < WIDTH; x++) {
                int c = rgb[y * WIDTH + x];
                if ((c >>> 24) != 255) throw new SecurityException("alpha");
                int r = c >> 16 & 255, g = c >> 8 & 255, b = c & 255;
                int row = (y - 384) / 98;
                int dx = x - 368, dy = y - (433 + row * 98);
                if (row >= 0 && row < 5 && dx * dx + dy * dy <= 49 * 49 && orange(c)) {
                    operators[row]++;
                } else if (Math.max(r, Math.max(g, b)) - Math.min(r, Math.min(g, b)) > 38) {
                    if (++outside > 1200) throw new SecurityException("palette");
                }
                if ((x < 8 || x >= 422 || (y >= 383 && Math.abs(dy) >= 48))
                        && Math.abs(b - background) > 50) covered++;
                if (x >= 215 && x < 415 && y < 384 && Math.abs(b - background) > 100) display++;
            }
        }
        if (display < 90 || display > 7500 || covered > 650) throw new SecurityException("display");
        int filled = 0;
        for (int area : operators) {
            if (area > 7150) throw new SecurityException("shape");
            if (area >= 3500) filled++;
        }
        if (filled < 4 || operators[4] < 3500) throw new SecurityException("operators");
        for (int row = 1; row <= 3; row++) {
            for (int cx : new int[] {63, 164, 266}) {
                if (!digit(rgb, cx, 433 + row * 98)) throw new SecurityException("keypad");
            }
        }
    }

    /**
     * Write visible pixels as limited-range BT.601. Chroma is averaged over a 2x2 block.
     * @param rgb verified AX bitmap @param plane 0 Y, 1 U, 2 V @param data codec plane origin
     * @param row row stride @param pixel pixel stride @returns nothing, rejects partial planes.
     */
    static void render(int[] rgb, int plane, ByteBuffer data, int row, int pixel) {
        int factor = plane == 0 ? 1 : 2;
        int w = OUT_WIDTH / factor, h = OUT_HEIGHT / factor;
        if (rgb.length != WIDTH * HEIGHT || plane < 0 || plane > 2 || pixel < 1 || pixel > 2
                || row < w * pixel || (long) (h - 1) * row + (w - 1) * pixel >= data.remaining()) {
            throw new IllegalArgumentException("layout");
        }
        for (int y = 0; y < h; y++) {
            for (int x = 0; x < w; x++) {
                int r = 0, g = 0, b = 0;
                for (int dy = 0; dy < factor; dy++) {
                    int sourceY = TOP + (y * factor + dy) * (BOTTOM - TOP) / OUT_HEIGHT;
                    for (int dx = 0; dx < factor; dx++) {
                        int sourceX = (x * factor + dx) * WIDTH / OUT_WIDTH;
                        int c = rgb[sourceY * WIDTH + sourceX];
                        r += c >> 16 & 255;
                        g += c >> 8 & 255;
                        b += c & 255;
                    }
                }
                int sample = plane == 0 ? 16 + ((66 * r + 129 * g + 25 * b + 128) >> 8)
                        : plane == 1 ? 128 + ((-38 * r - 74 * g + 112 * b + 512) >> 10)
                        : 128 + ((112 * r - 94 * g - 18 * b + 512) >> 10);
                data.put(data.position() + y * row + x * pixel, (byte) sample);
            }
        }
    }
}
