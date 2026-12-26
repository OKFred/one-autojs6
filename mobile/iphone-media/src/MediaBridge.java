package com.okfred.iphone;

import android.graphics.ImageFormat;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.ColorSpace;
import android.graphics.Rect;
import android.graphics.YuvImage;
import android.media.Image;
import android.media.MediaCodec;
import android.media.MediaCodecInfo;
import android.media.MediaCodecList;
import android.media.MediaFormat;
import android.os.Bundle;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.DataInputStream;
import java.io.DataOutputStream;
import java.io.FileDescriptor;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;

/** One-shot app_process bridge. No camera, screen, device, file path, or network input. */
public final class MediaBridge {
    private static final String HEVC = MediaFormat.MIMETYPE_VIDEO_HEVC;
    private static final String AVC = MediaFormat.MIMETYPE_VIDEO_AVC;
    private static final int FLEXIBLE = MediaCodecInfo.CodecCapabilities.COLOR_FormatYUV420Flexible;
    private static final int EOS = MediaCodec.BUFFER_FLAG_END_OF_STREAM;
    private static volatile long lastProgress;
    private static volatile long writingSince;
    private final AccessUnits.Reader reader = new AccessUnits.Reader();
    private AccessUnits.Writer writer = new AccessUnits.Writer();
    private static final DataInputStream input = new DataInputStream(
            new BufferedInputStream(new FileInputStream(FileDescriptor.in)));
    private final DataOutputStream output = new DataOutputStream(
            new LiveVideo.PipeBuffer(new FileOutputStream(FileDescriptor.out)));
    private final int width;
    private final int height;
    private final int outHeight;
    private MediaCodec decoder;
    private MediaCodec encoder;
    private int checked;
    private boolean encodedEnd;

    /** @param width expected source width @param height expected source height. */
    private MediaBridge(int width, int height) {
        this.width = width;
        this.height = height;
        this.outHeight = Pattern.scaledHeight(width, height);
    }

    /** Fixed Calculator geometry is independent of the synthetic HEVC profile. */
    private MediaBridge() {
        width = Calculator.WIDTH;
        height = Calculator.HEIGHT;
        outHeight = Calculator.OUT_HEIGHT;
    }

    /**
     * @param encode true for AVC output, false for HEVC input
     * @param width expected width
     * @param height expected height
     * @param probe optional list of available candidates
     * @param portraitStream allow the live HEVC stream to check a landscape-only size declaration
     * @returns first matching hardware component; no implicit software fallback.
     */
    private static String choose(boolean encode, int width, int height, JSONArray probe, boolean portraitStream) throws Exception {
        String mime = encode ? AVC : HEVC;
        String selected = null;
        for (MediaCodecInfo info : new MediaCodecList(MediaCodecList.REGULAR_CODECS).getCodecInfos()) {
            if (info.isEncoder() != encode || info.isAlias()) continue;
            for (String type : info.getSupportedTypes()) {
                if (!mime.equalsIgnoreCase(type)) continue;
                MediaCodecInfo.CodecCapabilities caps = info.getCapabilitiesForType(type);
                boolean flexible = false;
                for (int color : caps.colorFormats) flexible |= color == FLEXIBLE;
                boolean supported = caps.getVideoCapabilities().areSizeAndRateSupported(width, height, Pattern.FPS);
                // Some devices only declare a landscape maximum. Configure the original size
                // and validate every output crop even when the equivalent rate fits sideways.
                if (portraitStream && !encode && height > width && !supported) {
                    supported = caps.getVideoCapabilities().areSizeAndRateSupported(height, width, Pattern.FPS);
                }
                if (probe != null) {
                    probe.put(new JSONObject().put("name", info.getName())
                            .put("hardware", info.isHardwareAccelerated())
                            .put("flexible", flexible).put("sizeAndRate", supported));
                }
                if (selected == null && flexible && supported && info.isHardwareAccelerated()) {
                    selected = info.getName();
                }
            }
        }
        if (selected == null && probe == null) throw new IOException("unsupported");
        return selected;
    }

    /** @returns fixed-geometry codec capabilities, no device identifiers or source pixels. */
    private static JSONObject probe() throws Exception {
        JSONArray decode = new JSONArray();
        JSONArray encode = new JSONArray();
        String dec = choose(false, 720, 1280, decode, false);
        String enc = choose(true, Pattern.OUT_WIDTH, Pattern.scaledHeight(720, 1280), encode, false);
        return new JSONObject().put("available", dec != null && enc != null)
                .put("hevcDecoders", decode).put("avcEncoders", encode);
    }

    /**
     * Decode a bounded screenshot to AX coordinates, never carrying a metadata field into AVC.
     * @param shots live protocol state @param data encoded PNG or JPEG
     * @returns opaque sRGB pixels to verify before starting an encoder.
     */
    private int[] decode(Calculator shots, byte[] data) throws IOException {
        BitmapFactory.Options options = new BitmapFactory.Options();
        options.inJustDecodeBounds = true;
        BitmapFactory.decodeByteArray(data, 0, data.length, options);
        shots.dimensions(options.outWidth, options.outHeight);
        if (!"image/png".equals(options.outMimeType) && !"image/jpeg".equals(options.outMimeType)) {
            throw new IOException("image-format");
        }
        options.inJustDecodeBounds = false;
        options.inScaled = false;
        options.inPreferredConfig = Bitmap.Config.ARGB_8888;
        options.inPreferredColorSpace = ColorSpace.get(ColorSpace.Named.SRGB);
        Bitmap full = BitmapFactory.decodeByteArray(data, 0, data.length, options);
        if (full == null) throw new IOException("image");
        Bitmap scaled = null;
        try {
            shots.dimensions(full.getWidth(), full.getHeight());
            scaled = Bitmap.createScaledBitmap(full, width, height, true);
            int[] pixels = new int[width * height];
            scaled.getPixels(pixels, 0, width, 0, 0, width, height);
            return pixels;
        } finally {
            if (scaled != null && scaled != full) scaled.recycle();
            full.recycle();
        }
    }

    /** @returns nothing, processes one authorized picture fully before the next blocking read. */
    private void calculator() throws Exception {
        Calculator shots = new Calculator();
        for (byte[] data; (data = shots.next(input)) != null;) {
            int[] rgb = null;
            try {
                rgb = decode(shots, data);
                Calculator.verify(rgb);
                encodeShot(rgb, shots.pts);
            } finally {
                Arrays.fill(data, (byte) 0);
                if (rgb != null) Arrays.fill(rgb, 0);
            }
        }
    }

    /**
     * One codec instance and immediate EOS per screenshot prevent inter-frame dependencies or
     * waiting on the next stdin record. Only one checked IDR with fresh SPS/PPS may be emitted.
     * @param rgb verified screenshot @param pts caller-relative timestamp @returns nothing.
     */
    private void encodeShot(int[] rgb, long pts) throws Exception {
        int w = Calculator.OUT_WIDTH;
        writer = new AccessUnits.Writer(pts);
        encodedEnd = false;
        encoder = MediaCodec.createByCodecName(choose(true, w, outHeight, null, false));
        try {
            MediaFormat target = MediaFormat.createVideoFormat(AVC, w, outHeight);
            target.setInteger(MediaFormat.KEY_COLOR_FORMAT, FLEXIBLE);
            target.setInteger(MediaFormat.KEY_BIT_RATE, 1_200_000);
            target.setInteger(MediaFormat.KEY_FRAME_RATE, 4);
            target.setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, 0);
            target.setInteger(MediaFormat.KEY_MAX_B_FRAMES, 0);
            target.setInteger(MediaFormat.KEY_PROFILE, MediaCodecInfo.CodecProfileLevel.AVCProfileBaseline);
            target.setInteger(MediaFormat.KEY_COLOR_RANGE, MediaFormat.COLOR_RANGE_LIMITED);
            target.setInteger(MediaFormat.KEY_COLOR_STANDARD, MediaFormat.COLOR_STANDARD_BT601_NTSC);
            encoder.configure(target, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE);
            encoder.start();
            int in = encoder.dequeueInputBuffer(1_000_000);
            if (in < 0) throw new IOException("input");
            Image image = encoder.getInputImage(in);
            if (image == null || image.getFormat() != ImageFormat.YUV_420_888) throw new IOException("image");
            Rect crop = image.getCropRect();
            Image.Plane[] planes = image.getPlanes();
            if (crop.width() != w || crop.height() != outHeight || planes.length != 3
                    || (crop.left | crop.top) % 2 != 0) throw new IOException("crop");
            for (int i = 0; i < planes.length; i++) {
                int scale = i == 0 ? 1 : 2;
                int row = planes[i].getRowStride(), pixel = planes[i].getPixelStride();
                ByteBuffer plane = planes[i].getBuffer().duplicate();
                plane.position(plane.position() + crop.top / scale * row + crop.left / scale * pixel);
                Calculator.render(rgb, i, plane, row, pixel);
            }
            encoder.queueInputBuffer(in, 0, w * outHeight * 3 / 2, 0, 0);
            boolean ended = false;
            while (!encodedEnd) {
                if (!ended && (in = encoder.dequeueInputBuffer(1_000)) >= 0) {
                    encoder.queueInputBuffer(in, 0, 0, 250_000, EOS);
                    ended = true;
                }
                drain(5_000);
            }
            if (!ended || writer.frames != 1) throw new IOException("encode-count");
        } finally {
            encoder.release();
        }
    }

    /** @param format inspected HEVC portrait dimensions and visible output height. */
    private MediaBridge(LiveVideo.Format format) {
        width = format.width;
        height = format.height;
        outHeight = format.outHeight;
    }

    /** @param config HEVC parameter sets @param live true for the variable-rate stream @returns nothing. */
    private void prepare(byte[] config, boolean live) throws Exception {
        decoder = MediaCodec.createByCodecName(choose(false, width, height, null, live));
        MediaFormat source = MediaFormat.createVideoFormat(HEVC, width, height);
        source.setByteBuffer("csd-0", ByteBuffer.wrap(config));
        source.setInteger(MediaFormat.KEY_COLOR_FORMAT, FLEXIBLE);
        source.setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, live ? LiveVideo.MAX_PACKET : AccessUnits.MAX_PACKET);
        if (live && android.os.Build.VERSION.SDK_INT >= 30) source.setInteger(MediaFormat.KEY_LOW_LATENCY, 1);
        decoder.configure(source, null, null, 0);
        decoder.start();

        encoder = MediaCodec.createByCodecName(choose(true, Pattern.OUT_WIDTH, outHeight, null, false));
        MediaFormat target = MediaFormat.createVideoFormat(AVC, Pattern.OUT_WIDTH, outHeight);
        target.setInteger(MediaFormat.KEY_COLOR_FORMAT, FLEXIBLE);
        target.setInteger(MediaFormat.KEY_BIT_RATE, 1_200_000);
        target.setInteger(MediaFormat.KEY_FRAME_RATE, Pattern.FPS);
        target.setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, 1);
        target.setInteger(MediaFormat.KEY_MAX_B_FRAMES, 0);
        target.setInteger(MediaFormat.KEY_PROFILE, MediaCodecInfo.CodecProfileLevel.AVCProfileBaseline);
        target.setInteger(MediaFormat.KEY_COLOR_RANGE, MediaFormat.COLOR_RANGE_LIMITED);
        encoder.configure(target, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE);
        encoder.start();
        lastProgress = System.nanoTime();
    }

    /**
     * @param plane decoded or encoder plane @param crop visible crop @param scale plane subsampling
     * @returns plane view restricted to the crop origin.
     */
    private static ByteBuffer view(Image.Plane plane, Rect crop, int scale) throws IOException {
        ByteBuffer data = plane.getBuffer().duplicate();
        if (crop.top < 0 || crop.left < 0 || ((crop.top | crop.left) & 1) != 0) throw new IOException("crop");
        data.position(data.position() + crop.top / scale * plane.getRowStride()
                + crop.left / scale * plane.getPixelStride());
        return data;
    }

    /**
     * @param decoded authorized source @param target encoder image @param pts relative microseconds
     * @param stills optional session-owned still sink @returns nothing.
     */
    private void resize(Image decoded, Image target, long pts, LiveVideo.Stills stills) throws IOException {
        if (decoded == null || target == null || decoded.getFormat() != ImageFormat.YUV_420_888
                || target.getFormat() != ImageFormat.YUV_420_888) throw new IOException("image");
        Rect src = decoded.getCropRect(), dst = target.getCropRect();
        Image.Plane[] source = decoded.getPlanes(), dest = target.getPlanes();
        if (src.width() != width || src.height() != height || dst.width() != LiveVideo.OUTPUT_WIDTH
                || dst.height() != outHeight || source.length != 3 || dest.length != 3) throw new IOException("crop");
        for (int i = 0; i < 3; i++) {
            Image.Plane a = source[i], b = dest[i];
            int d = i == 0 ? 1 : 2;
            LiveVideo.scale(view(a, src, d), a.getRowStride(), a.getPixelStride(), width / d, height / d,
                    view(b, dst, d), b.getRowStride(), b.getPixelStride(), dst.width() / d, outHeight / d);
        }
        if (stills != null) {
            stills.capture(pts, System.nanoTime(), outHeight, pixels -> {
                for (int i = 0; i < 3; i++) {
                    Image.Plane plane = dest[i];
                    LiveVideo.pack(view(plane, dst, i == 0 ? 1 : 2), plane.getRowStride(),
                            plane.getPixelStride(), i, outHeight, pixels);
                }
            }, (pixels, quality, sink) ->
                    new YuvImage(pixels, ImageFormat.NV21, LiveVideo.OUTPUT_WIDTH, outHeight, null)
                            .compressToJpeg(new Rect(0, 0, LiveVideo.OUTPUT_WIDTH, outHeight), quality, sink));
        }
    }

    /**
     * Keep the newest decoded picture while rate-limiting AVC. Never skip HEVC dependencies,
     * and flush even the final still image after an idle interval.
     * @param pipe bounded producer started after the first verified IDR
     * @param stills optional JPEG output, valid only for the explicit live-stills mode
     * @returns nothing. The host kills this single-use process on revocation or transport close.
     */
    private void live(LiveVideo.Source pipe, LiveVideo.Stills stills) throws Exception {
        LiveVideo.Clock decoding = new LiveVideo.Clock(), encoding = new LiveVideo.Clock();
        writer = new AccessUnits.Writer(encoding, stills);
        try {
            prepare(pipe.reader.config, true);
            pipe.start();
            LiveVideo.Frame frame = null;
            boolean inputEnd = false, decodedEnd = false, sentEnd = false;
            MediaCodec.BufferInfo meta = new MediaCodec.BufferInfo();
            long lastPts = -1, pts = 0, nextSync = 1_000_000, heldSince = 0;
            int held = -1;
            while (!encodedEnd) {
                pipe.check();
                drain(sentEnd ? 5_000 : 0);
                if (sentEnd) continue;
                int out = decodedEnd ? -1 : decoder.dequeueOutputBuffer(meta, 2_000);
                if (out >= 0) {
                    if (meta.size > 0) {
                        decoding.received(meta.presentationTimeUs);
                        if (held >= 0) decoder.releaseOutputBuffer(held, false);
                        held = out;
                        pts = meta.presentationTimeUs;
                        heldSince = System.nanoTime();
                    } else {
                        decoder.releaseOutputBuffer(out, false);
                    }
                    if ((meta.flags & EOS) != 0) {
                        if (!inputEnd) throw new IOException("early-eos");
                        decoding.finish();
                        decodedEnd = true;
                    }
                }
                boolean ready = held >= 0 && (lastPts < 0 || pts - lastPts >= 66_000
                        || System.nanoTime() - heldSince >= 67_000_000L);
                if (ready || decodedEnd) {
                    int index = encoder.dequeueInputBuffer(1_000);
                    if (index >= 0) {
                        if (held >= 0) {
                            if (pts >= nextSync) {
                                Bundle request = new Bundle();
                                request.putInt(MediaCodec.PARAMETER_KEY_REQUEST_SYNC_FRAME, 0);
                                encoder.setParameters(request);
                                nextSync = pts + 1_000_000;
                            }
                            resize(decoder.getOutputImage(held), encoder.getInputImage(index), pts, stills);
                            decoder.releaseOutputBuffer(held, false);
                            held = -1;
                            encoding.sent(pts);
                            encoder.queueInputBuffer(index, 0, LiveVideo.OUTPUT_WIDTH * outHeight * 3 / 2, pts, 0);
                            lastPts = pts;
                        } else {
                            encoder.queueInputBuffer(index, 0, 0, lastPts + 1, EOS);
                            sentEnd = true;
                        }
                    }
                }
                if (inputEnd) continue;
                if (frame == null) frame = pipe.poll();
                if (frame == null) continue;
                int index = decoder.dequeueInputBuffer(1_000);
                if (index < 0) continue;
                if (frame.data == null) {
                    decoder.queueInputBuffer(index, 0, 0, frame.pts + 1, EOS);
                    inputEnd = true;
                } else {
                    ByteBuffer buffer = decoder.getInputBuffer(index);
                    if (buffer == null || frame.data.length > buffer.remaining()) throw new IOException("buffer");
                    decoding.sent(frame.pts);
                    buffer.put(frame.data);
                    decoder.queueInputBuffer(index, 0, frame.data.length, frame.pts, 0);
                }
                frame = null;
            }
            encoding.finish();
            if (!sentEnd || writer.frames == 0) throw new IOException("encode-count");
        } finally {
            if (stills != null) stills.clear();
            try {
                if (decoder != null) decoder.release();
            } finally {
                if (encoder != null) encoder.release();
            }
        }
    }

    /** @returns nothing. First packet carries HEVC decoder parameter sets. */
    private void run() throws Exception {
        byte[] pending = reader.next(input);
        if (pending == null) throw new IOException("empty");
        try {
            prepare(reader.config, false);

            boolean inputEnd = false;
            boolean decodedEnd = false;
            MediaCodec.BufferInfo meta = new MediaCodec.BufferInfo();
            while (!encodedEnd) {
                drain(decodedEnd ? 5_000 : 0);
                if (decodedEnd) continue;
                int out = decoder.dequeueOutputBuffer(meta, 2_000);
                if (out >= 0) {
                    try {
                        if (meta.size > 0) {
                            Pattern.checkTime(checked, meta.presentationTimeUs);
                            if (checked >= reader.frames) throw new IOException("extra-frame");
                            pixels(decoder.getOutputImage(out), false);
                            submit(false);
                            checked++;
                        }
                        if ((meta.flags & EOS) != 0) {
                            if (!inputEnd || checked != reader.frames) throw new IOException("decode-count");
                            decodedEnd = true;
                            submit(true);
                        }
                    } finally {
                        decoder.releaseOutputBuffer(out, false);
                    }
                }
                if (inputEnd || decodedEnd) continue;
                int index = decoder.dequeueInputBuffer(1_000);
                if (index < 0) continue;
                if (pending == null) pending = reader.next(input);
                if (pending == null) {
                    decoder.queueInputBuffer(index, 0, 0, Pattern.time(reader.frames), EOS);
                    inputEnd = true;
                } else {
                    ByteBuffer buffer = decoder.getInputBuffer(index);
                    if (buffer == null || pending.length > buffer.remaining()) throw new IOException("buffer");
                    buffer.put(pending);
                    decoder.queueInputBuffer(index, 0, pending.length, reader.pts, 0);
                    pending = null;
                }
            }
            if (!decodedEnd || writer.frames != checked) throw new IOException("encode-count");
        } finally {
            try {
                if (decoder != null) decoder.release();
            } finally {
                if (encoder != null) encoder.release();
            }
        }
    }

    /**
     * @param image temporary flexible YUV frame, released by its codec buffer owner
     * @param render false to check the decoder, true to reconstruct the fixture in a new image
     * @returns nothing, rejects non-planar or misaligned visible crops.
     */
    private void pixels(Image image, boolean render) throws IOException {
        if (image == null || image.getFormat() != ImageFormat.YUV_420_888) throw new IOException("image");
        Rect crop = image.getCropRect();
        if (crop.width() != (render ? Pattern.OUT_WIDTH : width)
                || crop.height() != (render ? outHeight : height)
                || (crop.left | crop.top) % 2 != 0) throw new IOException("crop");
        Image.Plane[] planes = image.getPlanes();
        if (planes.length != 3) throw new IOException("planes");
        for (int i = 0; i < 3; i++) {
            int scale = i == 0 ? 1 : 2;
            int row = planes[i].getRowStride();
            int pixel = planes[i].getPixelStride();
            ByteBuffer bytes = planes[i].getBuffer().duplicate();
            bytes.position(bytes.position() + crop.top / scale * row + crop.left / scale * pixel);
            Pattern.plane(bytes, row, pixel, crop.width() / scale, crop.height() / scale,
                    checked, i != 0, render);
        }
    }

    /** @param end true for terminal packet @returns nothing, sends only regenerated pixels. */
    private void submit(boolean end) throws IOException {
        int index;
        while ((index = encoder.dequeueInputBuffer(5_000)) < 0) {
            drain(1_000);
            if (encodedEnd) throw new IOException("early-eos");
        }
        int size = 0;
        if (!end) {
            if (checked > 0 && checked % Pattern.FPS == 0) {
                Bundle request = new Bundle();
                request.putInt(MediaCodec.PARAMETER_KEY_REQUEST_SYNC_FRAME, 0);
                encoder.setParameters(request);
            }
            pixels(encoder.getInputImage(index), true);
            size = Pattern.OUT_WIDTH * outHeight * 3 / 2;
        }
        encoder.queueInputBuffer(index, 0, size, Pattern.time(checked), end ? EOS : 0);
    }

    /** @param buffer codec-owned buffer window @param pts normalized timestamp @returns nothing. */
    private void emit(ByteBuffer buffer, long pts) throws IOException {
        if (buffer == null || buffer.remaining() > AccessUnits.MAX_PACKET) throw new IOException("output");
        byte[] bytes = new byte[buffer.remaining()];
        buffer.get(bytes);
        writingSince = System.nanoTime();
        writer.accept(output, bytes, pts);
        writingSince = 0;
    }

    /** @param waitUs bounded wait for one encoder output @returns nothing. */
    private void drain(long waitUs) throws IOException {
        MediaCodec.BufferInfo meta = new MediaCodec.BufferInfo();
        int index = encoder.dequeueOutputBuffer(meta, waitUs);
        if (index == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
            MediaFormat format = encoder.getOutputFormat();
            for (String key : new String[] {"csd-0", "csd-1"}) {
                if (format.containsKey(key)) emit(format.getByteBuffer(key), 0);
            }
        } else if (index >= 0) {
            try {
                if (meta.size > 0) {
                    ByteBuffer data = encoder.getOutputBuffer(index);
                    if (data == null) throw new IOException("output");
                    data.position(meta.offset);
                    data.limit(meta.offset + meta.size);
                    emit(data, meta.presentationTimeUs);
                    lastProgress = System.nanoTime();
                }
                encodedEnd = (meta.flags & EOS) != 0;
            } finally {
                encoder.releaseOutputBuffer(index, false);
            }
        }
    }

    /** @param calculator bounded screenshot mode @param live static input allowed @returns nothing. */
    private static void timeout(boolean calculator, boolean live) {
        long lifetime = live ? LiveVideo.MAX_US * 1000 : (calculator ? Calculator.MAX_TIME_US * 1000 : 35_000_000_000L);
        final long start = lastProgress = System.nanoTime();
        Thread watchdog = new Thread(() -> {
            while (true) {
                long now = System.nanoTime();
                long writing = writingSince;
                if (now - start > lifetime || (live && writing != 0 && now - writing > 1_000_000_000L) || (!live
                        && now - lastProgress > (calculator ? 14_000_000_000L : 7_000_000_000L))) {
                    System.exit(124);
                }
                android.os.SystemClock.sleep(100);
            }
        });
        watchdog.setDaemon(true);
        watchdog.start();
    }

    /** @returns nothing. Reduce one in-memory PNG to a bounded JPEG without forwarding metadata. */
    private static void snapshot() throws Exception {
        int size = input.readInt();
        if (size < 24 || size > 8 * 1024 * 1024) throw new IOException("snapshot-size");
        byte[] png = new byte[size];
        input.readFully(png);
        if (input.read() != -1 || ByteBuffer.wrap(png).getLong() != 0x89504e470d0a1a0aL) {
            throw new IOException("snapshot-framing");
        }
        BitmapFactory.Options bounds = new BitmapFactory.Options();
        bounds.inJustDecodeBounds = true;
        BitmapFactory.decodeByteArray(png, 0, size, bounds);
        int w = bounds.outWidth, h = bounds.outHeight;
        if (w < 320 || w > 1440 || h < w || h > 3200 || h * 2 > w * 5) throw new IOException("snapshot-layout");
        Bitmap raw = BitmapFactory.decodeByteArray(png, 0, size);
        Arrays.fill(png, (byte) 0);
        if (raw == null || w != raw.getWidth() || h != raw.getHeight()) throw new IOException("snapshot-pixels");
        int target = Math.min(w, 480);
        Bitmap scaled = Bitmap.createScaledBitmap(raw, target, Math.round((float) h * target / w), true);
        try {
            ByteArrayOutputStream bytes = new ByteArrayOutputStream();
            for (int quality : new int[] {84, 66, 48}) {
                bytes.reset();
                if (!scaled.compress(Bitmap.CompressFormat.JPEG, quality, bytes)) throw new IOException("snapshot-jpeg");
                if (bytes.size() < 1 || bytes.size() > 256 * 1024) continue;
                bytes.writeTo(new FileOutputStream(FileDescriptor.out));
                return;
            }
            throw new IOException("snapshot-limit");
        } finally {
            if (scaled != raw) scaled.recycle();
            raw.recycle();
        }
    }

    /** @param args --probe, --calculator, --live, --live-stills, --snapshot or --transcode WIDTH HEIGHT @returns nothing, exits nonzero on failure. */
    public static void main(String[] args) {
        boolean calculator = args.length == 1 && "--calculator".equals(args[0]);
        boolean stills = LiveVideo.withStills(args);
        boolean live = stills || (args.length == 1 && "--live".equals(args[0]));
        timeout(calculator, live);
        try {
            if (args.length == 1 && "--probe".equals(args[0])) {
                new FileOutputStream(FileDescriptor.out).write((probe() + "\n").getBytes(StandardCharsets.UTF_8));
            } else if (args.length == 1 && "--snapshot".equals(args[0])) {
                snapshot();
            } else if (live) {
                LiveVideo.Source pipe = new LiveVideo.Source(input);
                new MediaBridge(new LiveVideo.Format(pipe.reader.config)).live(pipe, stills ? new LiveVideo.Stills() : null);
            } else if (calculator) {
                new MediaBridge().calculator();
            } else if (args.length == 3 && "--transcode".equals(args[0])) {
                new MediaBridge(Integer.parseInt(args[1]), Integer.parseInt(args[2])).run();
            } else {
                throw new IllegalArgumentException("arguments");
            }
        } catch (Exception failure) {
            String category = failure instanceof SecurityException ? (calculator ? "calculator-rejected" : "pattern-rejected")
                    : failure instanceof IOException ? failure.getMessage()
                    : failure.getClass().getSimpleName();
            if (category == null || !category.matches("[a-zA-Z-]{1,30}")) category = "io-failed";
            System.err.println("iphone-media: " + category);
            System.exit(1);
        }
        System.exit(0);
    }
}
