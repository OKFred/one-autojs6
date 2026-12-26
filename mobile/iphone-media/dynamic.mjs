/** Synthetic motion plus a frame number that survives HEVC, scaling, AVC, and WebRTC. */
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { ffmpeg, units } from './fixture-codec.mjs';

const width = 720, height = 1280, fps = 15, frames = 60;
const output = new URL('./dist/dynamic/', import.meta.url);
const digits = [0x7b6f, 0x2492, 0x73e7, 0x73cf, 0x5bc9, 0x79cf, 0x79ef, 0x7249, 0x7bef, 0x7bcf];

/** @param {number} n Zero-based frame index. @returns {number} Presentation time in microseconds. */
function pts(n) {
  return Math.round(n * 1_000_000 / fps);
}

/** @returns {Buffer} Four seconds of YUV420 with moving bars, binary index, frame and elapsed ms. */
function motion() {
  const size = width * height * 3 / 2;
  const video = Buffer.alloc(frames * size, 128);
  for (let n = 0; n < frames; n++) {
    const yPlane = video.subarray(n * size, n * size + width * height);
    yPlane.fill(30);
    for (let y = 0; y < 48; y++) {
      for (let bit = 0; bit < 16; bit++) {
        const start = y * width + bit * 45;
        yPlane.fill((n >> (15 - bit)) & 1 ? 235 : 16, start, start + 45);
      }
    }
    const label = String(n).padStart(2, '0') + ' ' + String(Math.round(pts(n) / 1000)).padStart(4, '0');
    for (let i = 0; i < label.length; i++) {
      const glyph = digits[label[i]];
      for (let j = 0; j < 15; j++) {
        if (!(glyph & (1 << (14 - j)))) continue;
        const start = (100 + Math.floor(j / 3) * 22) * width + 63 + i * 88 + (j % 3) * 22;
        for (let dy = 0; dy < 22; dy++) yPlane.fill(220, start + dy * width, start + dy * width + 22);
      }
    }
    for (let y = 280; y < height; y++) {
      const scroll = y + n * 14;
      if (scroll % 148 >= 117) continue;
      const row = Math.floor(scroll / 148);
      const start = y * width + 42;
      yPlane.fill(65 + (row % 6) * 28, start, start + 636);
      if (scroll % 148 >= 36 && scroll % 148 <= 81) {
        yPlane.fill(32, start + 40, start + 142 + row % 5 * 83);
      }
    }
  }
  return video;
}

/**
 * Frame each access unit and discard encoder metadata.
 * @param {Buffer} stream Annex B stream with access unit delimiters.
 * @param {boolean} hevc True for the original input, false for the browser fixture.
 * @returns {Buffer[]} Length, timestamp and picture records.
 */
function records(stream, hevc) {
  const all = units(stream);
  const result = [];
  for (let i = 0; i < all.length; i++) {
    const { offset, header } = all[i];
    const type = hevc ? (header >> 1) & 63 : header & 31;
    if (type === (hevc ? 35 : 9)) result.push([]);
    else if (!(hevc ? [39, 40] : [6]).includes(type)) {
      result.at(-1).push(stream.subarray(offset, all[i + 1]?.offset));
    }
  }
  assert.equal(result.length, frames);
  return result.map((nals, index) => {
    const picture = Buffer.concat(nals);
    const header = Buffer.alloc(12);
    header.writeUint32BE(picture.length);
    header.writeBigUInt64BE(BigInt(pts(index)), 4);
    return Buffer.concat([header, picture]);
  });
}

/**
 * Decode from an independent picture and verify every timecode after it.
 * @param {Buffer[]} samples AVC records.
 * @param {number} first Initial IDR index, possibly a late join.
 * @returns {void} Throws if any image is missing or out of order.
 */
function verify(samples, first) {
  const data = Buffer.concat(samples.slice(first).map((s) => s.subarray(12)));
  const pixels = ffmpeg(['-f', 'h264', '-i', 'pipe:0', '-pix_fmt', 'gray', '-f', 'rawvideo', 'pipe:1'], data);
  assert.equal(pixels.length, (frames - first) * 480 * 854);
  for (let n = first; n < frames; n++) {
    let code = 0;
    for (let bit = 0; bit < 16; bit++) {
      const value = pixels[((n - first) * 854 + 16) * 480 + bit * 30 + 15];
      assert(value < 32 || value > 223);
      code = code * 2 + Number(value > 128);
    }
    assert.equal(code, n);
  }
}

/** @param {Buffer} pixels Synthetic YUV input. @param {boolean} portrait Use the tall, cropped geometry.
 * @returns {Buffer[]} HEVC records with timecodes. */
function encode(pixels, portrait) {
  return records(ffmpeg([
    '-f', 'rawvideo', '-pixel_format', 'yuv420p', '-s', '720x1280', '-r', '15', '-i', 'pipe:0',
    ...(portrait ? ['-vf', 'scale=1290:2796:flags=neighbor'] : []),
    '-c:v', 'libx265', '-preset', 'ultrafast', '-x265-params',
    'pools=2:frame-threads=2:log-level=error:keyint=60:min-keyint=60:open-gop=0:bframes=0:repeat-headers=1:aud=1',
    '-f', 'hevc', 'pipe:1',
  ], pixels), true);
}

const pixels = motion();
const source = encode(pixels, false);
const avc = ffmpeg([
  '-f', 'hevc', '-i', 'pipe:0', '-vf', 'scale=480:854:flags=neighbor',
  '-c:v', 'libx264', '-profile:v', 'baseline', '-level:v', '3.1', '-tune', 'zerolatency',
  '-x264-params', 'threads=2:scenecut=0:keyint=15:bframes=0:repeat-headers=1:aud=1',
  '-f', 'h264', 'pipe:1',
], Buffer.concat(source.map((s) => s.subarray(12))));
const encoded = records(avc, false);
for (const first of [0, 15, 30, 45]) verify(encoded, first);
mkdirSync(output, { recursive: true });
writeFileSync(new URL('source.bin', output), Buffer.concat(source));
writeFileSync(new URL('source-portrait.bin', output), Buffer.concat(encode(pixels, true)));
writeFileSync(new URL('encoded.bin', output), Buffer.concat(encoded));
console.log(JSON.stringify({ frames, fps, width: 480, height: 854, independentStarts: [0, 15, 30, 45] }));
