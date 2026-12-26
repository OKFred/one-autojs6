/** Generate only known HEVC test frames, or inspect a bounded transcription of the same sequence. */
import assert from 'node:assert/strict';
import { ffmpeg, units } from './fixture-codec.mjs';
import { readSync } from 'node:fs';

const frames = 60;
const width = 720;
const height = 1280;
const maxBytes = 12 * 1024 * 1024;

/** Emit fixed-size four-quadrant fixtures, never reading external video.
 * @param {boolean} deny Use uniform gray to exercise rejection.
 * @returns {void} Writes framed HEVC to stdout.
 */
function generate(deny) {
  const y = deny ? '128' : '16+64*mod(gte(X,W/2)+2*gte(Y,H/2)+floor(N/15),4)';
  const data = ffmpeg([
    '-f',
    'lavfi',
    '-i',
    `color=c=black:s=${width}x${height}:r=15:d=4,format=yuv420p,geq=lum='${y}':cb=128:cr=128`,
    '-c:v',
    'libx265',
    '-preset',
    'ultrafast',
    '-x265-params',
    'pools=2:frame-threads=2:log-level=error:keyint=15:min-keyint=15:open-gop=0:bframes=0:repeat-headers=1:aud=1',
    '-f',
    'hevc',
    'pipe:1',
  ]);
  const starts = units(data).filter((nal) => ((nal.header >> 1) & 63) === 35);
  assert.equal(starts.length, frames);
  for (let i = 0; i < frames; i++) {
    const frame = data.subarray(starts[i].offset, starts[i + 1]?.offset);
    const header = Buffer.alloc(12);
    header.writeUInt32BE(frame.length);
    header.writeBigUInt64BE(BigInt(Math.round((i * 1e6) / 15)), 4);
    process.stdout.write(header);
    process.stdout.write(frame);
  }
}

/** Check the synthetic AVC stream including framing, keyframe cadence and decoded content.
 * @returns {void} Reports only aggregate measurements.
 */
function verify() {
  const data = Buffer.alloc(maxBytes);
  let used = 0;
  while (used < maxBytes) {
    const count = readSync(0, data, used, maxBytes - used);
    if (count === 0) break;
    used += count;
  }
  assert(used > 0 && used < maxBytes);
  const stream = data.subarray(0, used);
  const samples = [];
  const idr = [];
  for (let at = 0; at < stream.length;) {
    const size = stream.readUInt32BE(at);
    const index = samples.length;
    assert(index < frames && size > 0 && at + 12 + size <= stream.length);
    assert(Math.abs(Number(stream.readBigUInt64BE(at + 4)) - Math.round((index * 1e6) / 15)) <= 1);
    const sample = stream.subarray(at + 12, at + 12 + size);
    const types = units(sample).map((nal) => nal.header & 31);
    if (types.includes(5)) {
      assert.deepEqual(types.slice(0, 2), [7, 8]);
      idr.push(index);
    } else assert(types.includes(1));
    samples.push(sample);
    at += 12 + size;
  }
  assert.equal(samples.length, frames);
  assert.equal(idr[0], 0);
  for (let i = 0; i < idr.length; i++) assert((idr[i + 1] ?? frames) - idr[i] <= 17);
  const raw = ffmpeg(
    ['-f', 'h264', '-i', 'pipe:0', '-pix_fmt', 'yuv420p', '-f', 'rawvideo', 'pipe:1'],
    Buffer.concat(samples),
  );
  const area = 480 * 854;
  assert.equal(raw.length, (frames * area * 3) / 2);
  for (let i = 0; i < frames; i++) {
    const at = (i * area * 3) / 2;
    for (let q = 0; q < 4; q++) {
      const index = at + (q < 2 ? 213 : 640) * 480 + (q % 2 === 0 ? 120 : 360);
      assert(Math.abs(raw[index] - (16 + 64 * ((q + Math.floor(i / 15)) % 4))) <= 9);
    }
  }
  console.log(JSON.stringify({ frames, idr, bytes: stream.length, width: 480, height: 854 }));
}

switch (process.argv[2]) {
  case 'generate':
    generate(false);
    break;
  case 'deny':
    generate(true);
    break;
  case 'verify':
    verify();
    break;
  default:
    throw new Error('usage: node fixture.mjs generate|deny|verify');
}
