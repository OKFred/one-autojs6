import type { Readable, Writable } from "node:stream";

const MAX_VIDEO = 1 << 20;
const MAX_JPEG = 256 << 10;
const MAX_US = 90_000_000;
const HEADER = 12;
export const SHOT_INTERVAL = 2500;

/**
 * @param ptsUs Validated presentation time in the current publisher generation.
 * @param jpeg Optional still borrowed only for this synchronous call.
 * @returns Whether the same authenticated owner still authorizes this record.
 */
export type LiveFrame = (ptsUs: number, jpeg?: Uint8Array) => boolean;

/** @param image One compressed picture. @returns Whether its envelope fits the evidence channel. */
export function validJpeg(image: Uint8Array): boolean {
  return image.length >= 16 && image.length <= MAX_JPEG &&
    image[0] === 0xff && image[1] === 0xd8 && image.at(-2) === 0xff && image.at(-1) === 0xd9;
}

/** @param ok Framing or authorization predicate. @returns Nothing. Never resynchronize a failed stream. */
function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("Invalid task media stream");
}

/**
 * Wait for completion even when write() accepts a record into its queue above the high water mark.
 * @param output Exclusive sidecar pipe.
 * @param record One intact AVC record, owned until completion.
 * @returns Completion of this write, never a request to retry.
 */
function forward(output: Writable, record: Buffer): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    check(output.writable && !output.destroyed);
    const closed = () => reject(new Error("Task media pipe closed"));
    output.once("close", closed);
    output.write(record, error => {
      output.off("close", closed);
      if (error) closed();
      else resolve();
    });
  });
}

/**
 * Separate the private codec's records, buffering at most one access unit beyond stream buffers.
 * @param input Binary codec stdout after ICE connection.
 * @param output Exclusive sidecar stdin. The owner closes it on termination.
 * @param onFrame Recheck the same viewer grant before forwarding any video or consuming a still.
 * @returns Clean EOF only at a record boundary. Any error terminates this publisher.
 */
export async function pumpTaskVideo(input: Readable, output: Writable, onFrame: LiveFrame): Promise<void> {
  const header = Buffer.alloc(HEADER);
  let record: Buffer | undefined;
  let used = 0;
  let still = false;
  let pts = 0;
  let videoPts = -1;
  let stillPts = -Infinity;
  let frames = 0;
  let bytes = 0;
  const fail = () => input.destroy(new Error("Task media pipe lost"));
  output.once("error", fail);
  output.once("close", fail);
  try {
    for await (const chunk of input) {
      check(Buffer.isBuffer(chunk));
      try {
        let offset = 0;
        while (offset < chunk.length) {
          const target = record ?? header;
          const n = chunk.copy(target, used, offset);
          offset += n;
          used += n;
          if (used < target.length) break;
          used = 0;
          if (!record) {
            const word = header.readUInt32BE();
            const size = word & 0x7fffffff;
            still = word >= 0x80000000;
            pts = Number(header.readBigUInt64BE(4));
            check(pts < MAX_US);
            if (still) {
              check(size >= 16 && size <= MAX_JPEG && pts === videoPts &&
                pts - stillPts >= SHOT_INTERVAL * 1000);
              record = Buffer.alloc(size);
            } else {
              check(size >= 5 && size <= MAX_VIDEO && ++frames <= 90 * 60 &&
                (bytes += size) <= (96 << 20) && Math.floor(pts * 9 / 100) > Math.floor(videoPts * 9 / 100));
              record = Buffer.alloc(HEADER + size);
              used = header.copy(record);
            }
            header.fill(0);
            continue;
          }
          if (still) {
            check(validJpeg(record) && onFrame(pts, record));
            stillPts = pts;
          } else {
            // Reject a mistagged still before the sidecar's full Annex-B and IDR validation.
            check(record[HEADER] === 0 && record[HEADER + 1] === 0 &&
              (record[HEADER + 2] === 1 || record.readUInt32BE(HEADER) === 1));
            check(onFrame(pts));
            await forward(output, record);
            videoPts = pts;
          }
          record.fill(0);
          record = undefined;
        }
      } finally {
        chunk.fill(0);
      }
    }
    check(frames > 0 && used === 0 && !record);
  } finally {
    header.fill(0);
    record?.fill(0);
    output.off("error", fail);
    output.off("close", fail);
  }
}
