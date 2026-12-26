import { spawnSync } from 'node:child_process';

/** Run FFmpeg with fixed local inputs.
 * @param {string[]} args Codec and test pattern options.
 * @param {Buffer} [input] Synthetic encoded bytes.
 * @returns {Buffer} Captured stdout.
 */
export function ffmpeg(args, input) {
  const result = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', ...args], {
    input,
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
    timeout: 30000,
  });
  if (result.status !== 0) throw new Error('Local FFmpeg with libx265 and h264 is required');
  return result.stdout;
}

/** Find Annex-B NAL units.
 * @param {Buffer} data An elementary stream.
 * @returns {Array<{offset:number,header:number}>} NAL offsets and first header bytes.
 */
export function units(data) {
  const values = [];
  for (let i = 2; i < data.length - 1; i++) {
    if (data[i] === 1 && data[i - 1] === 0 && data[i - 2] === 0) {
      values.push({ offset: data[i - 3] === 0 ? i - 3 : i - 2, header: data[i + 1] });
      i++;
    }
  }
  return values;
}
