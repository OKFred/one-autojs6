package com.okfred.iphone;

import java.nio.ByteBuffer;

/** A closed set of synthetic frames. The encoder never receives decoded pixel values. */
final class Pattern {
    static final int FPS = 15;
    static final int MAX_FRAMES = 225;
    static final int OUT_WIDTH = 480;
    private static final int TOLERANCE = 9;

    /** @param width input pixels @param height input pixels @returns nearest even scaled height. */
    static int scaledHeight(int width, int height) {
        if (width < OUT_WIDTH || width > 1440 || height <= width || height > 3200
                || height > width * 5 / 2 || (width | height) % 4 != 0) {
            throw new IllegalArgumentException("geometry");
        }
        return 2 * Math.round(OUT_WIDTH * height / (2f * width));
    }

    /** @param frame zero-based index @returns nominal media time in microseconds. */
    static long time(int frame) {
        return (frame * 1_000_000L + FPS / 2) / FPS;
    }

    /** @param frame index @param pts relative media time @returns nothing, throws for gaps or reordering. */
    static void checkTime(int frame, long pts) {
        if (frame < 0 || frame >= MAX_FRAMES || pts < 0 || pts > time(frame) + 1 || pts < time(frame) - 1) {
            throw new IllegalArgumentException("timestamp");
        }
    }

    /** @param frame index @param quadrant top left to bottom right @returns limited-range 8-bit luma. */
    static int luma(int frame, int quadrant) {
        return 16 + 64 * ((quadrant + frame / FPS) % 4);
    }

    /**
     * Check every visible sample, including interleaved U/V planes, or generate a fresh plane.
     * @param bytes plane view beginning at its crop origin
     * @param row bytes per row
     * @param pixel byte distance between samples
     * @param width plane width
     * @param height plane height
     * @param frame source clock index
     * @param chroma true on either chroma plane
     * @param render true only for the separate encoder input
     * @returns nothing, rejects unknown content or unsupported geometry.
     */
    static void plane(ByteBuffer bytes, int row, int pixel, int width, int height,
                      int frame, boolean chroma, boolean render) {
        int start = bytes.position();
        if (width < 1 || height < 1 || pixel < 1 || pixel > 2 || row < width * pixel
                || (long) (height - 1) * row + (width - 1) * pixel >= bytes.remaining()) {
            throw new IllegalArgumentException("layout");
        }
        for (int y = 0; y < height; y++) {
            int at = start + y * row;
            int first = y < height / 2 ? 0 : 2;
            int left = chroma ? 128 : luma(frame, first);
            int right = chroma ? 128 : luma(frame, first + 1);
            for (int x = 0; x < width; x++, at += pixel) {
                int expected = x < width / 2 ? left : right;
                if (render) {
                    bytes.put(at, (byte) expected);
                } else if (Math.abs((bytes.get(at) & 255) - expected) > TOLERANCE) {
                    throw new SecurityException("pattern");
                }
            }
        }
    }
}
