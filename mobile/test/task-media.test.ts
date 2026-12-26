import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import { TaskMediaSession, type TaskVideoSource } from "../src/task-media.js";
import type { LiveFrame } from "../src/task-media-demux.js";
import "./task-media-demux.test.js";
import { codecEnvironment, mediaEndpoints } from "../src/task-media-host.js";
import { parseDeviceTaskRequest } from "../src/protocol.js";

const lease = { type: "lease", live: true };
const start = { type: "start", ticket: "x".repeat(43) };

test("ART receives boot jars from trusted system partitions and no unrelated environment", () => {
  const BOOTCLASSPATH = "/apex/com.android.art/javalib/core-oj.jar:/system/framework/framework.jar";
  const DEX2OATBOOTCLASSPATH = "/apex/com.android.art/javalib/core-oj.jar";
  const jar = "/private/bridge.jar";
  assert.deepEqual(codecEnvironment(jar, {
    BOOTCLASSPATH, DEX2OATBOOTCLASSPATH, ANDROID_ART_ROOT: "/apex/com.android.art",
    CLASSPATH: "/data/other.jar", AUTOJS6_REPORT_TOKEN: "private", LD_PRELOAD: "/data/other.so",
  }), {
    CLASSPATH: jar, PATH: "/system/bin", ANDROID_ROOT: "/system", ANDROID_DATA: "/data",
    BOOTCLASSPATH, DEX2OATBOOTCLASSPATH, ANDROID_ART_ROOT: "/apex/com.android.art",
  });
  for (const path of ["/data/other.jar", "/system/../data/other.jar", "/apex/lib.so", "/system/demo.jar:"]) {
    assert.throws(() => codecEnvironment(jar, { BOOTCLASSPATH: path }));
  }
  assert.throws(() => codecEnvironment(jar, { ANDROID_ART_ROOT: "/data/app" }));
});

/** @param override Snapshot adapter overrides. @returns An isolated in-process task and its observations. */
function fixture(override: Partial<TaskVideoSource> = {}) {
  const events: Record<string, unknown>[] = [];
  const calls: string[] = [];
  const controller = new AbortController();
  let ready: (() => boolean) | undefined;
  let lost: (() => void) | undefined;
  let liveFrame: LiveFrame | undefined;
  let frame: ((value: Uint8Array) => boolean) | undefined;
  let pressure = false;
  const session = new TaskMediaSession({
    send: event => {
      events.push(event);
      void turn().then(() => session.receive({ type: "ack", seq: event.seq }));
      return true;
    },
    close: () => { calls.push("close"); },
    publish: (_ticket, connected, disconnected, onFrame) => {
      ready = connected;
      lost = disconnected;
      liveFrame = onFrame;
      calls.push("publish");
      return {
        write: () => { calls.push("write"); return !pressure; },
        stop: () => calls.push("stop-publish"),
      };
    },
    jpeg: async () => new Uint8Array([255, 216, ...Array(12).fill(0), 255, 217]),
  }, controller.signal);
  const detach = session.register({
    start: async input => { calls.push("start"); frame = input; },
    stop: async () => { calls.push("stop"); },
    snapshot: async () => { calls.push("snap"); return new Uint8Array(100); },
    ...override,
  });
  return {
    calls, events, controller, session, detach, connect: () => ready?.(),
    disconnected: () => lost?.(), liveFrame: () => liveFrame!,
    write: () => frame?.(new Uint8Array(32)),
    congest: () => { pressure = true; },
  };
}

test("strict HTTPS scope without callback or query overrides", () => {
  const request = parseDeviceTaskRequest({
    protocolVersion: 2, taskId: "sc_00000001", traceId: "trace_123456", deviceId: "phone-001",
    scriptId: "demo.unit", scriptVersion: 1, params: {}, timeoutMs: 1000,
    createdAt: 1000, expiresAt: 2000, priority: "LOW", preemptRunning: false,
    scenario: { bundleId: "demo-unit", bundleVersion: "v1.0.1", artifactSha256: "a".repeat(64) },
  });
  const base = "https://gate.example/api/v1/admin/mobile/device";
  const host = { root: "/private", files: {}, reportUrl: base, managementUrl: base };
  assert.equal(mediaEndpoints(host, request)?.control, "wss://gate.example/api/v1/mobile-media/control/sc_00000001");
  for (const url of [base + "?token=test", base.replace("https:", "http:"), base.replace("gate.", "user@gate.")]) {
    assert.equal(mediaEndpoints({ ...host, reportUrl: url, managementUrl: url }, request), undefined);
  }
  assert.equal(mediaEndpoints({ ...host, reportUrl: base + "/extra" }, request), undefined);
  assert.equal(mediaEndpoints(host, { ...request, scenario: undefined }), undefined);
});

/** @returns A fresh, distinguishable synthetic JPEG envelope for one borrowed still. */
function still(): Uint8Array {
  return new Uint8Array([255, 216, ...Array(12).fill(7), 255, 217]);
}

test("the first actual AVC cancels a competing shot and keeps exception capture independent", async () => {
  let attempts = 0;
  let release!: (data: Uint8Array) => void;
  let regular: AbortSignal | undefined;
  const f = fixture({ snapshot: async signal => {
    if (attempts++ === 0) {
      regular = signal;
      return new Promise(resolve => { release = resolve; });
    }
    assert.notEqual(signal, regular);
    return new Uint8Array(32);
  } });
  f.session.receive(lease);
  f.session.receive(start);
  const live = f.liveFrame();
  assert.equal(live(0), false);
  await turn();
  assert.equal(f.connect(), true);
  assert.equal(regular?.aborted, false);
  assert.equal(live(0), true);
  assert.equal(regular?.aborted, true);
  f.session.checkpoint("phase_2");
  assert.equal(live(0, still()), true);
  const late = new Uint8Array(32).fill(9);
  release(late);
  await turn();
  assert.ok(late.every(byte => byte === 0));
  const done = f.session.finish(true);
  assert.equal(live(2_500_000, still()), false);
  await done;
  assert.equal(attempts, 2);
  assert.deepEqual(f.events.map(e => [e.type, e.step, e.seq]),
    [["step", "running", 1], ["step", "phase_2", 2], ["frame", "phase_2", 3], ["exception", "phase_2", 4]]);
  assert.equal(f.events[2].image, Buffer.from(still()).toString("base64"));
  assert.notEqual(f.events[3].image, f.events[2].image);
});

test("video, independent snapshots and fallback share a single wall-clock rate limit", async t => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const f = fixture();
  f.session.receive(lease);
  f.session.receive(start);
  f.connect();
  await turn();
  const live = f.liveFrame();
  live(0);
  live(0, still());
  assert.equal(f.events.filter(e => e.type === "frame").length, 1);
  now = 2499;
  live(2_500_000);
  live(2_500_000, still());
  now = 2500;
  f.session.checkpoint("motion");
  await turn();
  assert.equal(f.calls.filter(c => c === "snap").length, 1);
  assert.equal(f.events.filter(e => e.type === "frame").length, 1);
  f.session.receive(lease);
  now = 5000;
  live(5_000_000);
  live(5_000_000, still());
  assert.equal(f.events.filter(e => e.type === "frame").length, 2);
  f.session.receive(lease);
  now = 7501;
  f.session.checkpoint("idle");
  await turn();
  assert.equal(f.calls.filter(c => c === "snap").length, 2);
  assert.equal(f.events.at(-1)?.type, "frame");
  f.session.receive(lease);
  now = 9990;
  live(9_990_000);
  f.disconnected();
  await turn();
  now = 10002;
  f.session.checkpoint("fallback");
  await turn();
  assert.equal(f.calls.filter(c => c === "snap").length, 3);
  assert.equal(live(10_000_000, still()), false);
  await f.session.finish(false);
});

test("expired, detached, revoked and replaced publishers cannot submit late frames", async t => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  for (const mode of ["detach", "stop", "expired", "aborted", "lost", "replaced", "closed"]) {
    const f = fixture({ snapshot: async () => null });
    f.session.receive(lease);
    f.session.receive(start);
    f.connect();
    await turn();
    const old = f.liveFrame();
    assert.equal(old(0), true);
    if (mode === "detach") f.detach();
    else if (mode === "expired") now += 5001;
    else if (mode === "aborted") f.controller.abort();
    else if (mode === "closed") f.session.close();
    else if (mode === "lost") f.disconnected();
    else {
      f.session.receive({ type: "stop" });
      if (mode === "replaced") {
        await turn();
        f.session.receive(lease);
        f.session.receive({ ...start, ticket: "y".repeat(43) });
        assert.equal(f.connect(), true);
        assert.equal(f.liveFrame()(0), true);
      }
    }
    assert.equal(old(0, still()), false, mode);
    assert.equal(old(2_500_000), false, mode);
    assert.ok(!f.events.some(e => e.image));
    f.session.close();
  }
});

test("180 regular frames across publishers leave room for one independent failure image", async t => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const f = fixture();
  for (let i = 0; i < 182; i++) {
    f.session.receive(lease);
    if (i % 30 === 0) {
      f.session.receive(start);
      f.connect();
      await turn();
    }
    const pts = i % 30 * 2_500_000;
    assert.equal(f.liveFrame()(pts), true);
    assert.equal(f.liveFrame()(pts, still()), true);
    if (i % 30 === 29) {
      f.disconnected();
      await turn();
    }
    now += 2500;
  }
  await f.session.finish(true);
  assert.equal(f.events.filter(e => e.type === "frame").length, 180);
  assert.equal(f.events.filter(e => e.type === "exception").length, 1);
  assert.equal(f.events.at(-1)?.type, "exception");
});

test("only an active viewer can start a source, and only after the transport is connected", async () => {
  const f = fixture();
  f.session.receive({ ...lease, live: false });
  f.session.checkpoint("stage_1");
  f.session.checkpoint("stage_1");
  f.session.checkpoint("unexpected input");
  await turn();
  assert.deepEqual(f.calls, []);
  f.session.receive(lease);
  f.session.receive(start);
  await turn();
  assert.deepEqual(f.calls, ["publish", "snap"]);
  f.connect();
  await turn();
  assert.equal(f.write(), true);
  f.congest();
  assert.equal(f.write(), false);
  await turn();
  assert.equal(f.write(), false);
  assert.deepEqual(f.calls.slice(-2), ["stop-publish", "stop"]);
  assert.deepEqual(f.events.map(e => e.step), ["running", "stage_1", "stage_1"]);
  f.session.receive({ type: "stop" });
  await f.session.finish(false);
  assert.deepEqual(f.events.map(e => e.type), ["step", "step", "frame"]);
});

test("no regular capture with no viewer, one original exception even on cancellation", async () => {
  const f = fixture();
  f.session.receive({ ...lease, live: false });
  f.controller.abort();
  await Promise.all([f.session.finish(false), f.session.finish(true)]);
  assert.deepEqual(f.calls, ["snap", "close"]);
  assert.deepEqual(f.events.map(e => [e.type,e.seq]), [["step", 1], ["exception", 2]]);
  assert.equal(typeof f.events[1].image, "string");
});

test("late delivery after detach or revocation never uploads pixels", async () => {
  for (const revoke of ["detach", "close", "stop"]) {
    let release!: (png: Uint8Array) => void;
    const f = fixture({ snapshot: () => new Promise(resolve => { release = resolve; }) });
    f.session.receive(lease);
    f.session.receive(start);
    await turn();
    if (revoke === "detach") f.detach();
    else if (revoke === "close") f.session.close();
    else f.session.receive({ type: "stop" });
    release(new Uint8Array(100));
    f.connect();
    await turn();
    assert.equal(f.events.some(e => e.image), false);
    assert.equal(f.calls.includes("start"), false);
    await f.session.finish(false);
  }
});

test("no late capture after release, unavailable source or malformed JPEG records a single miss", async () => {
  for (const mode of ["detach", "reject", "oversize"]) {
    const f = fixture({ snapshot: async () => {
      if (mode === "reject") throw new Error("private");
      return new Uint8Array(9 << 20);
    } });
    f.session.receive({ ...lease, live: false });
    if (mode === "detach") f.detach();
    await f.session.finish(true);
    assert.equal(f.events.at(-1)?.type, "missed");
    assert.equal(JSON.stringify(f.events).includes("private"), false);
  }
});

test("a lost lease invalidates video and the outstanding exception permission", async () => {
  const f = fixture();
  f.session.receive(lease);
  f.session.receive(start);
  f.connect();
  await turn();
  assert.equal(f.write(), true);
  f.session.receive({ type: "lease", live: "true" });
  assert.equal(f.write(), false);
  await f.session.finish(true);
  assert.equal(f.events.some(e => e.type === "exception"), false);
});

test("no renewal shuts the session down even with an idle source", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const f = fixture();
  f.session.receive(lease);
  f.session.receive(start);
  f.connect();
  await turn();
  assert.equal(f.write(), true);
  t.mock.timers.tick(5001);
  assert.equal(f.write(), false);
  assert.ok(f.calls.includes("close"));
  await f.session.finish(false);
});

test("in-flight frame cancellation cannot cancel the distinct terminal snapshot", async () => {
  const signals: AbortSignal[] = [];
  const png = new Uint8Array(32).fill(42);
  const f = fixture({ snapshot: async signal => {
    assert.ok(signal);
    assert.equal(signal.aborted, false);
    signals.push(signal);
    if (signals.length === 1) {
      return new Promise(resolve => signal.addEventListener("abort", () => resolve(null), { once: true }));
    }
    return png;
  } });
  f.session.receive(lease);
  await turn();
  f.controller.abort();
  assert.ok(signals[0].aborted);
  await f.session.finish(true);
  assert.notEqual(signals[0], signals[1]);
  assert.equal(f.events.at(-1)?.type, "exception");
  assert.ok(png.every(sample => sample === 0));
});

test("an unresponsive source is revoked on timeout and only a miss is uploaded", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  let pending: AbortSignal | undefined;
  const f = fixture({ snapshot: signal => {
    pending = signal;
    return new Promise(resolve => signal?.addEventListener("abort", () => resolve(null), { once: true }));
  } });
  f.session.receive({ ...lease, live: false });
  const done = f.session.finish(true);
  await turn();
  assert.equal(pending?.aborted, false);
  t.mock.timers.tick(2501);
  await done;
  assert.equal(pending?.aborted, true);
  assert.equal(f.events.at(-1)?.type, "missed");
});
