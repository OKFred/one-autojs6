import assert from "node:assert/strict";
import { Readable, Writable } from "node:stream";
import test from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import { pumpTaskVideo } from "../src/task-media-demux.js";

const picture = Buffer.from([0, 0, 0, 1, 0x65, 42]);
const jpeg = Buffer.from([255, 216, ...Array(12).fill(3), 255, 217]);

/** @param pts Relative us. @param still Select JPEG. @param payload Binary fixture. @returns Wire record. */
function record(pts: number, still = false, payload = still ? jpeg : picture): Buffer {
  const header = Buffer.alloc(12);
  header.writeUInt32BE(payload.length + (still ? 0x80000000 : 0));
  header.writeBigUInt64BE(BigInt(pts), 4);
  return Buffer.concat([header, payload]);
}

/** @param received Optional observation sink. @returns In-memory synchronous video consumer. */
function sink(received: Buffer[] = []): Writable {
  return new Writable({ write(data, _encoding, done) { received.push(Buffer.from(data)); done(); } });
}

test("fragmented and coalesced records keep the AVC bytes and clock, wiping every borrowed still", async () => {
  const bytes = Buffer.concat([record(1), record(1, true), record(100_000),
    record(2_500_001), record(2_500_001, true)]);
  for (const split of [false, true]) {
    const received: Buffer[] = [];
    const borrowed: Uint8Array[] = [];
    const pts: number[] = [];
    const parts = split ? [...bytes].map(x => Buffer.from([x])) : [Buffer.from(bytes)];
    await pumpTaskVideo(Readable.from(parts), sink(received), (time, still) => {
      if (still) {
        assert.deepEqual(still, jpeg);
        pts.push(time);
        borrowed.push(still);
      }
      return true;
    });
    assert.deepEqual(received, [record(1), record(100_000), record(2_500_001)]);
    assert.deepEqual(pts, [1, 2_500_001]);
    for (const chunk of [...parts, ...borrowed]) assert.ok(chunk.every(b => b === 0));
  }
});

test("bounds declared lengths, AVC clock, matching still time and cadence before forwarding stills", async () => {
  const oversize = record(0, true);
  oversize.writeUInt32BE(0x80040001);
  const tooLarge = record(0);
  tooLarge.writeUInt32BE(0x100001);
  for (const corrupt of [
    Buffer.alloc(12), Buffer.alloc(0), tooLarge, record(0, true), record(90_000_000), record(0, false, jpeg),
    record(0).subarray(0, 11), record(0).subarray(0, 16),
    Buffer.concat([record(0), record(0)]), Buffer.concat([record(0), record(10)]),
    Buffer.concat([record(0), oversize]), Buffer.concat([record(0), record(1, true)]),
    Buffer.concat([record(0), record(0, true).subarray(0, 20)]),
    Buffer.concat([record(0), record(0, true, jpeg.subarray(1))]),
    Buffer.concat([record(0), record(0, true, Buffer.alloc(16))]),
    Buffer.concat([record(0), record(0, true, Buffer.concat([jpeg, Buffer.from([0])]))]),
    Buffer.concat([record(0), record(0, true), record(0, true)]),
    Buffer.concat([record(0), record(0, true), record(2_499_999), record(2_499_999, true)]),
  ]) {
    let stills = 0;
    await assert.rejects(pumpTaskVideo(Readable.from([corrupt]), sink(), (_, data) => {
      if (data) stills++;
      return true;
    }));
    assert.ok(stills <= 1);
    assert.ok(corrupt.every(b => b === 0));
  }
});

test("a slow sidecar never receives duplicate or out-of-order writes, even if write returns false", async () => {
  const video: Buffer[] = [];
  const borrowed: Buffer[] = [];
  let drain!: () => void;
  const slow = new Writable({
    highWaterMark: 1,
    write(data, _encoding, done) {
      borrowed.push(data);
      drain = () => { video.push(Buffer.from(data)); done(); };
    },
  });
  const input = Buffer.concat([record(0), record(0, true), record(300_000)]);
  const sequence: number[] = [];
  const finished = pumpTaskVideo(Readable.from([input]), slow, (pts, still) => {
    sequence.push(still ? -1 : pts);
    return true;
  });
  await turn();
  assert.equal(slow.writableNeedDrain, true);
  assert.deepEqual(sequence, [0]);
  drain();
  await turn();
  assert.deepEqual(sequence, [0, -1, 300_000]);
  drain();
  await finished;
  assert.deepEqual(video, [record(0), record(300_000)]);
  assert.ok(borrowed.every(b => b.every(n => n === 0)));
});

test("revoking a viewer while writing video never forwards a delayed still or next access unit", async () => {
  const bytes = Buffer.concat([record(0), record(0, true), record(300_000)]);
  let writes = 0;
  let active = true;
  let late: Uint8Array | undefined;
  const video = new Writable({
    write(_data, _encoding, done) { writes++; active = false; done(); },
  });
  await assert.rejects(pumpTaskVideo(Readable.from([bytes]), video, (_, data) => {
    if (data) late = data;
    return active;
  }));
  assert.equal(writes, 1);
  assert.ok(late?.every(n => n === 0));
  assert.ok(bytes.every(n => n === 0));
});

test("pipe failure stops all forwarding and clears an incomplete record", async () => {
  const bytes = Buffer.concat([record(0), record(0, true)]);
  const video = new Writable({
    write(_data, _encoding, done) { done(new Error("sidecar closed")); },
  });
  let calls = 0;
  await assert.rejects(pumpTaskVideo(Readable.from([bytes]), video, () => { calls++; return true; }));
  assert.equal(calls, 1);
  assert.ok(bytes.every(n => n === 0));
});

test("tearing down the sidecar during a blocked write wipes the pending video and trailing bytes", async () => {
  const bytes = Buffer.concat([record(0), record(0, true)]);
  let pending: Buffer | undefined;
  const video = new Writable({ write(data) { pending = data; } });
  const pump = pumpTaskVideo(Readable.from([bytes]), video, (_, still) => !still);
  await turn();
  video.destroy();
  await assert.rejects(pump);
  assert.ok(pending?.every(n => n === 0));
  assert.ok(bytes.every(n => n === 0));
});
