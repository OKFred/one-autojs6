import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import {
  parseMobileQueueSnapshot,
  parseMobileTaskResult,
} from "@this-time-tech/rpa-mobile-protocol";
import { setTimeout as delay } from "node:timers/promises";

import { LocalTaskBridge } from "../src/local-task-bridge.js";
import { createInMemoryOutboxStorage, TaskResultOutboxDispatcher } from "../src/outbox-dispatcher.js";
import type { DeviceTaskResult } from "../src/protocol.js";
import type { ScenarioClientTaskContext } from "../src/scenario-bundle-loader.js";
import { TaskOrchestrator, type ScenarioExecutionPort } from "../src/task-orchestrator.js";
import type { DeviceTaskStateSnapshot } from "../src/task-state.js";

const submitId = "demo.submit";
const leaseId = "demo.lease";
const deviceId = "unit-device";
const allowed = [submitId, leaseId, "demo.autojs", "demo.inactive", "demo.remote"];
const submit = { action: "submit", taskId: "a".repeat(32), scriptId: submitId, mode: "QUEUE" };
const lease = { action: "lease", taskId: "b".repeat(32), scriptId: leaseId, mode: "QUEUE" };
const invalid = { status: "REJECTED", code: "LOCAL_REQUEST_INVALID", data: {} };
const internalLease = "local_" + lease.taskId;
type Frame = { action?: string; taskId?: string; status?: string; code?: string; data?: Record<string, unknown>;
  startedAt?: number; finishedAt?: number; durationMs?: number; message?: string };

/** 只模拟服务端 socket 的分帧和关闭事件，不绑定端口或发起连接。 */
class MemoryPeer extends EventEmitter {
  readonly frames: Frame[] = [];
  destroyed = false;

  /** @param encoding 服务端文本编码。 @returns 无返回值。 */
  setEncoding(encoding: string): void { assert.equal(encoding, "utf8"); }

  /**
   * 保留超时监听器，由测试显式触发。
   * @param ms 空闲超时。
   * @param handler 超时处理器。
   * @returns 无返回值。
   */
  setTimeout(ms: number, handler?: () => void): void {
    assert.ok(ms > 0);
    if (handler) this.once("timeout", handler);
  }

  /** @param line 服务端 JSON 行。 @returns 写入成功。 */
  write(line: string): boolean {
    if (this.destroyed) return false;
    assert.ok(line.endsWith("\n"));
    this.frames.push(JSON.parse(line));
    this.emit("frame");
    return true;
  }

  /** @param line 关闭连接时的末帧。 @returns 无返回值。 */
  end(line: string): void {
    this.write(line);
    this.destroy();
  }

  /** 模拟对端断开。 @returns 无返回值。 */
  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.emit("close");
  }

  /** 限时取出一帧。 @returns 服务端响应。 */
  async read(): Promise<Frame> {
    if (!this.frames.length) await once(this, "frame", { signal: AbortSignal.timeout(2_000) });
    return this.frames.shift()!;
  }
}

/**
 * 等待真实调度器完成异步清理。
 * @param ready 目标状态。
 * @returns 到达该状态时兑现的 Promise。
 */
async function until(ready: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!ready()) {
    assert.ok(Date.now() < deadline, "bridge did not settle");
    await delay(2);
  }
}

/**
 * 经真实 server 的 connection 回调驱动 bridge 和调度器。仅替代 Unix 监听、场景和设备端口。
 * @param t 测试生命周期。
 * @param previous 模拟重启时仅复制旧账本，不共享内存队列。
 * @returns 独立的本地入口、调度器和可观察的内存结果出口。
 */
function fixture(t: TestContext, previous?: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unit-local-bridge-"));
  const ledger = path.join(dir, "local-tasks");
  fs.mkdirSync(ledger, { mode: 0o700 });
  const peers: MemoryPeer[] = [];
  const runs: ScenarioClientTaskContext[] = [];
  const remote: DeviceTaskResult[] = [];
  const snapshots: DeviceTaskStateSnapshot[] = [];
  if (previous) {
    for (const name of fs.readdirSync(previous)) {
      fs.copyFileSync(path.join(previous, name), path.join(ledger, name));
    }
  }
  const port: ScenarioExecutionPort = {
    getActiveScript(id) {
      if (id === "demo.inactive") return undefined;
      const definition = {
        scriptId: id, title: id, entryFile: "fake.mjs", version: 1, cancellable: true,
        kind: id === "demo.autojs" ? "autojs" as const : "client" as const,
        defaultTimeoutMs: 30_000, maxTimeoutMs: 60_000,
      };
      return {
        definition, bundleDirectory: dir, entryPath: "fake.mjs", bundleId: "demo", bundleVersion: "v1",
        manifest: {
          formatVersion: 1, bundleId: "demo", bundleVersion: "v1", gitCommit: "a".repeat(40),
          createdAt: "2026-01-01T00:00:00Z", files: { "fake.mjs": "b".repeat(64) }, scripts: [definition],
        },
      };
    },
    async executeClientTask(_id, ctx) {
      runs.push(ctx);
      await ctx.reportCheckpoint({ phase: "READY", ignored: "omit-this" });
      return {
        status: "SUCCESS", code: "OK", message: "omit-this",
        data: { scrolls: 2, popupClosed: false, backs: 0, entered: false, ignored: "omit-this" },
      };
    },
  };
  const sink = new TaskResultOutboxDispatcher({
    deviceId, storage: createInMemoryOutboxStorage(),
    transport: { isMqttReady: () => true, publishMqtt: async (row) => { remote.push(row); } },
  });
  const dispatch = t.mock.method(sink, "recordAndDispatch");
  const bridge = new LocalTaskBridge(dir, deviceId, {
    localTaskScriptIds: [submitId, leaseId, "demo.autojs", "demo.inactive", "demo.denied"],
    localLeaseScriptIds: [leaseId, "demo.denied"],
  }, allowed, sink, port);
  const queue = new TaskOrchestrator({
    deviceId, stateDirectory: dir, sharedStateDirectory: dir, rawConfig: {}, allowedScriptIds: allowed,
    maxTaskTimeoutMs: 60_000, maxParamsBytes: 1024, queueLimit: 8, nextTaskDelayMs: 0,
    registry: {
      getScript: (id) => port.getActiveScript(id)?.definition,
      validateParams: () => null,
      readAutoJsScript: () => assert.fail("no AutoJS scripts"),
    },
    autoJsRunner: {
      prepareTask: async () => assert.fail("no device"),
      runSubScript: async () => assert.fail("no device"),
      restoreImeAfterClientTask: async () => undefined,
      resetForForcedDeployment: async () => assert.fail("no deployment"),
    },
    resultSink: bridge, scenarioPort: bridge, isExclusiveTask: (id) => bridge.isExclusive(id),
    onStateSnapshot: (snapshot) => snapshots.push(snapshot),
  });
  const intake = t.mock.method(queue, "submitTask");
  bridge["queue"] = queue;
  bridge["prune"]();
  const server: EventEmitter = bridge["server"];
  assert.equal(bridge["server"].listening, false);
  t.after(async () => {
    queue.blockForDeployment("unit-teardown");
    for (const peer of peers) peer.destroy();
    await until(() => queue.isIdle());
    for (const name of fs.readdirSync(ledger)) fs.unlinkSync(path.join(ledger, name));
    fs.rmdirSync(ledger);
    fs.rmdirSync(dir);
  });

  /**
   * 通过生产连接回调送入一行请求；字符串则按原始分片发送。
   * @param value 测试请求或原始字符串。
   * @returns 可继续发送 release 或断开的模拟连接。
   */
  function open(value: unknown): MemoryPeer {
    const peer = new MemoryPeer();
    peers.push(peer);
    server.emit("connection", peer);
    peer.emit("data", typeof value === "string" ? value : JSON.stringify(value) + "\n");
    return peer;
  }

  return {
    bridge, queue, ledger, runs, remote, snapshots, intake, dispatch, open,
    call: (value: unknown) => open(value).read(),
    result: (taskId: string) => open({ action: "result", taskId }).read(),
  };
}

/**
 * 生成合法的模拟远程请求，不调用网络客户端。
 * @returns 不带本地身份的 v2 请求。
 */
function remoteTask() {
  const now = Date.now();
  return {
    protocolVersion: 2, taskId: "remote_01", traceId: "trace_001", scriptId: submitId,
    params: {}, deviceId, timeoutMs: 30_000, createdAt: now, expiresAt: now + 30_000,
  };
}

test("local submit deduplicates in flight and after completion; only remote results reach the outbox", async (t) => {
  const f = fixture(t);
  assert.equal(f.bridge.isExclusive(submitId), true);
  assert.equal(f.bridge.isExclusive("demo.denied"), false);
  assert.equal(f.bridge.isExclusive("demo.remote"), false);
  assert.equal(f.bridge.permitsRemote(null), false);
  assert.equal(f.bridge.permitsRemote({ ...submit, taskId: "local_" + submit.taskId }), false);
  assert.equal(f.bridge.permitsRemote({ scriptId: leaseId, taskId: "remote_01" }), false);
  const [first, duplicate] = await Promise.all([f.call(submit), f.call(submit)]);
  assert.equal(first.taskId, submit.taskId);
  assert.equal(duplicate.taskId, submit.taskId);
  await until(() => f.queue.isIdle());
  const row = await f.result(submit.taskId);
  const { startedAt, finishedAt } = row;
  assert.ok(startedAt && finishedAt && startedAt <= finishedAt);
  assert.deepEqual(row, { protocolVersion: 2, taskId:submit.taskId, traceId:"local_"+submit.taskId,
    scriptId:submitId, status:"SUCCESS", code:"OK", message:"OK", startedAt, finishedAt,
    durationMs:finishedAt-startedAt, data:{ step:"READY", scrolls:2, popupClosed:false, backs:0, entered:false } });
  assert.deepEqual(parseMobileTaskResult({...row, deviceId}), {...row, deviceId});
  assert.deepEqual(await f.call(submit), row);
  assert.equal(f.intake.mock.callCount(), 1);
  assert.equal(f.runs.length, 1);
  assert.equal(f.runs[0]!.taskId, "local_" + submit.taskId);
  assert.deepEqual(f.runs[0]!.params, {});
  assert.equal(f.dispatch.mock.callCount(), 0);
  assert.equal(f.remote.length, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.ledger, "local_" + submit.taskId), "utf8")), row);

  const remote = remoteTask();
  assert.equal(f.bridge.permitsRemote(remote), true);
  await f.queue.submitTask(remote);
  await until(() => f.queue.isIdle());
  assert.deepEqual(f.remote.map((r) => r.taskId), ["remote_01"]);
  assert.deepEqual(parseMobileTaskResult(f.remote[0]), f.remote[0]);
  assert.equal(f.dispatch.mock.callCount(), 1);

  for (const snapshot of f.snapshots) {
    assert.equal(parseMobileQueueSnapshot(snapshot).deviceId, deviceId);
  }
});

test("LocalTaskBridge enforces closed summary whitelist, preserves retrySafe, and drops unknown/sensitive fields", async (t) => {
  const f = fixture(t);
  const customTask = {
    protocolVersion: 2 as const,
    taskId: "local_" + "f".repeat(32),
    traceId: "local_" + "f".repeat(32),
    deviceId,
    scriptId: submitId,
    params: {},
    timeoutMs: 30_000,
    createdAt: Date.now(),
    expiresAt: Date.now() + 30_000,
    priority: "NORMAL" as const,
    preemptRunning: false,
  };
  const saved = f.bridge.recordAndDispatch({
    request: customTask,
    startedAt: Date.now() - 10,
    status: "SUCCESS",
    code: "OK",
    message: "sensitive message must be replaced with code",
    data: {
      retrySafe: false,
      sideEffectCommitted: true,
      sideEffectMayHaveOccurred: true,
      preemptedByTaskId: "task_12345678",
      step: "READY",
      scrolls: 3,
      backs: 1,
      popupClosed: true,
      entered: true,
      readyCount: 2,
      ignored: "secret",
      businessTotal: 9900,
      leakedFlag: true,
    },
  });
  assert.equal(saved.message, "OK");
  assert.deepEqual(saved.data, {
    retrySafe: false,
    sideEffectCommitted: true,
    sideEffectMayHaveOccurred: true,
    preemptedByTaskId: "task_12345678",
    step: "READY",
    scrolls: 3,
    backs: 1,
    popupClosed: true,
    entered: true,
    readyCount: 2,
  });
  const stored = await f.result("f".repeat(32));
  assert.deepEqual(stored.data, saved.data);
  assert.equal("ignored" in (stored.data ?? {}), false);
  assert.equal("businessTotal" in (stored.data ?? {}), false);
  assert.equal("leakedFlag" in (stored.data ?? {}), false);
});

test("remote admission cannot claim a lease; ordinary group work must still wait for release", async (t) => {
  const f = fixture(t);
  const holder = f.open(lease);
  assert.deepEqual(await holder.read(), { action: "grant" });
  const candidate = { ...remoteTask(), mode: "IMMEDIATE" };
  assert.equal(f.bridge.permitsRemote({ ...candidate, scriptId: leaseId }), false);
  assert.equal(f.bridge.permitsRemote({ ...candidate, taskId: internalLease }), false);
  if (f.bridge.permitsRemote(candidate)) await f.queue.submitTask(candidate);
  assert.equal(f.queue.currentTask()?.taskId, internalLease);
  assert.equal(f.runs.length, 0);
  t.diagnostic("remote group request signalled cancel: " + holder.frames.some((r) => r.action === "cancel"));
  holder.emit("data", "release\n");
  await until(() => f.queue.isIdle());
  assert.ok(f.remote.every((r) => r.taskId === candidate.taskId));
  assert.equal(f.dispatch.mock.callCount(), f.remote.length);
});

test("rejects wrong action, script, mode, identity, extra fields and malformed frames before admission", async (t) => {
  const f = fixture(t);
  for (const request of [
    null, [], "not-json\n", "{}\n{}\n", { action: "status", extra: true },
    { action: "result", taskId: submit.taskId, scriptId: submitId },
    { ...submit, taskId: "../invalid" }, { ...lease, taskId: internalLease },
    { ...submit, action: "lease" }, { ...lease, action: "submit" }, { ...submit, action: "cancel" },
    { ...submit, scriptId: "demo.denied" }, { ...submit, scriptId: "demo.remote" },
    { ...submit, scriptId: "demo.autojs" }, { ...submit, scriptId: "demo.inactive" },
    { ...submit, mode: "HIGH" }, { ...lease, mode: ["NEXT"] }, { ...submit, mode: undefined },
    { ...submit, params: {} }, { ...lease, priority: "HIGH" }, { ...submit, preemptRunning: false },
    { ...submit, timeoutMs: 10 }, { ...lease, deviceId }, { ...submit, expectedRunningTaskId: "idle" },
    { ...lease, mode: "IMMEDIATE", expectedRunningTaskId: "short" },
  ]) {
    assert.deepEqual(await f.call(request), invalid);
  }
  assert.equal(f.open("x".repeat(1025)).destroyed, true);
  const partial = f.open('{"action":"sta');
  assert.equal(partial.frames.length, 0);
  partial.emit("data", 'tus"}\n');
  assert.deepEqual(await partial.read(), { status: "SUCCESS", code: "LOCAL_STATUS", data: { active: null, queued: 0 } });
  assert.equal((await f.result(submit.taskId)).code, "LOCAL_TASK_UNKNOWN");
  assert.equal(f.intake.mock.callCount(), 0);
  assert.deepEqual(fs.readdirSync(f.ledger), []);
});

test("lease grants once, rejects stale expectations, and requires a complete release before the waiting submit runs", async (t) => {
  const f = fixture(t);
  const holder = f.open(lease);
  assert.deepEqual(await holder.read(), { action: "grant" });
  assert.deepEqual(await f.call(lease), invalid);
  assert.equal(f.intake.mock.callCount(), 1);
  assert.equal(f.runs.length, 0);
  for (const [request, digit] of [[submit, "c"], [lease, "d"]] as const) {
    const mismatch = { ...request, taskId: digit.repeat(32), mode: "IMMEDIATE", expectedRunningTaskId: "idle" };
    const rejected = await f.call(mismatch);
    assert.equal(rejected.status, "REJECTED");
    assert.equal(rejected.code, "RUNNING_TASK_CHANGED");
    assert.equal(holder.frames.length, 0);
  }
  assert.equal((await f.call(submit)).status, "QUEUED");
  assert.deepEqual((await f.call({ action: "status" })).data, {
    active: { taskId: internalLease, scriptId: leaseId }, queued: 1,
  });
  holder.emit("data", "rel");
  assert.equal(f.queue.currentTask()?.taskId, internalLease);
  assert.equal(f.runs.length, 0);
  holder.emit("data", "ease\n");
  const released = await holder.read();
  assert.equal(released.taskId, lease.taskId);
  assert.equal(released.code, "LOCAL_RELEASED");
  assert.equal(released.status, "SUCCESS");
  assert.deepEqual(released.data, { sideEffectMayHaveOccurred: true, retrySafe: false });
  assert.deepEqual(await f.result(lease.taskId),released);
  await until(() => f.queue.isIdle());
  assert.equal(f.runs.length, 1);
  assert.equal((await f.result(submit.taskId)).status, "SUCCESS");
  assert.deepEqual(await f.call(lease), invalid);
  assert.equal(f.intake.mock.callCount(), 4);
  assert.equal(f.dispatch.mock.callCount(), 0);
});

// 中断与释放

test("operator cancellation signals the lease but does not reassign the slot before release", async (t) => {
  const f = fixture(t);
  const holder = f.open(lease);
  assert.deepEqual(await holder.read(), { action: "grant" });
  const running = f.snapshots.at(-1)?.running;
  if (running?.taskId === internalLease && running.scriptId === leaseId) {
    t.diagnostic("task-state includes the local lease ID and script ID");
  }
  const now = Date.now();
  await f.queue.submitControl({
    protocolVersion: 2, action: "CANCEL", taskId: internalLease, commandId: "control_01",
    createdAt: now, expiresAt: now + 30_000,
  });
  assert.deepEqual(await holder.read(), { action: "cancel" });
  assert.equal((await f.call(submit)).status, "QUEUED");
  assert.equal(f.queue.currentTask()?.taskId, internalLease);
  assert.equal(f.runs.length, 0);
  holder.emit("data", "release\n");
  const terminal = await holder.read();
  assert.equal(terminal.status, "CANCELLED");
  assert.equal(terminal.code, "OPERATOR_CANCELLED");
  assert.equal(terminal.data?.sideEffectMayHaveOccurred, true);
  assert.equal(terminal.data?.retrySafe, false);
  assert.deepEqual(await f.result(lease.taskId), terminal);
  await until(() => f.queue.isIdle());
  assert.equal(f.runs.length, 1);
  assert.equal(f.dispatch.mock.callCount(), 0);
});

for (const released of [true, false]) {
  test("IMMEDIATE waits for lease " + (released ? "release" : "loss and rejects unconfirmed handoff"), async (t) => {
    const f = fixture(t);
    const holder = f.open(lease);
    assert.deepEqual(await holder.read(), { action: "grant" });
    const incoming = { ...submit, mode: "IMMEDIATE", expectedRunningTaskId: internalLease };
    assert.equal((await f.call(incoming)).status, "QUEUED");
    assert.deepEqual(await holder.read(), { action: "cancel" });
    assert.equal((await f.call(incoming)).status, "QUEUED");
    assert.equal(holder.frames.length, 0);
    assert.equal(f.intake.mock.callCount(), 2);
    assert.equal(f.runs.length, 0);
    if (released) holder.emit("data", "release\n");
    else holder.destroy();
    await until(() => f.queue.isIdle());
    const prior = await f.result(lease.taskId);
    assert.equal(prior.data?.sideEffectMayHaveOccurred, true);
    assert.equal(prior.data?.retrySafe, false);
    const next = await f.result(submit.taskId);
    if (released) {
      assert.equal(prior.code, "PREEMPTED_BY_TASK");
      assert.equal(prior.data?.preemptedByTaskId, "local_" + submit.taskId);
      assert.equal(next.status, "SUCCESS");
      assert.equal(f.runs.length, 1);
    } else {
      assert.equal(next.code, "PREEMPTION_FAILED");
      assert.equal(next.status, "REJECTED");
      assert.equal(f.runs.length, 0);
    }
    assert.equal(f.dispatch.mock.callCount(), 0);
  });
}

// 非正常断开与重启

test("a waiting lease that disconnects or is cancelled never receives a grant", async (t) => {
  const f = fixture(t);
  const holder = f.open(lease);
  assert.deepEqual(await holder.read(), { action: "grant" });
  const lostId = "c".repeat(32);
  const cancelledId = "d".repeat(32);
  const lost = f.open({ ...lease, taskId: lostId });
  const cancelled = f.open({ ...lease, taskId: cancelledId });
  await until(() => f.queue.queuedCount() === 2);
  lost.destroy();
  const now = Date.now();
  await f.queue.submitControl({
    protocolVersion: 2, action: "CANCEL", taskId: "local_" + cancelledId, commandId: "control_02",
    createdAt: now, expiresAt: now + 30_000,
  });
  assert.equal((await cancelled.read()).code, "OPERATOR_CANCELLED");
  assert.equal(f.queue.isQueued("local_" + cancelledId), false);
  t.diagnostic("disconnected waiter still queued before holder releases: " + f.queue.isQueued("local_" + lostId));
  assert.equal(f.queue.currentTask()?.taskId, internalLease);
  holder.emit("data", "release\n");
  await until(() => f.queue.isIdle());
  const lostResult = await f.result(lostId);
  assert.equal(lostResult.code, "LOCAL_LEASE_LOST");
  assert.deepEqual(lostResult.data, { retrySafe: true, sideEffectMayHaveOccurred: false });
  assert.equal(f.runs.length, 0);
  assert.equal(f.dispatch.mock.callCount(), 0);
});

test("lease idle timeout is not a release; observe disposition of already queued work", async (t) => {
  const f = fixture(t);
  const holder = f.open(lease);
  assert.deepEqual(await holder.read(), { action: "grant" });
  assert.equal((await f.call(submit)).status, "QUEUED");
  holder.emit("data", "not-a-release\n");
  assert.equal(f.runs.length, 0);
  holder.emit("timeout");
  assert.equal(holder.destroyed, true);
  await until(() => f.queue.isIdle());
  const lost = await f.result(lease.taskId);
  assert.equal(lost.code, "LOCAL_LEASE_LOST");
  assert.equal(lost.status, "FAILURE");
  assert.equal(lost.data?.sideEffectMayHaveOccurred, true);
  assert.equal(lost.data?.retrySafe, false);
  t.diagnostic("queued submit after lease loss: " + (await f.result(submit.taskId)).status);
  assert.equal(f.dispatch.mock.callCount(), 0);
});

test("fresh bridge never re-enqueues an interrupted lease/submit or replays a completed result", async (t) => {
  const f = fixture(t);
  const completed = { ...submit, taskId: "c".repeat(32) };
  await f.call(completed);
  await until(() => f.queue.isIdle());
  const saved = await f.result(completed.taskId);
  assert.equal(saved.status, "SUCCESS");
  const holder = f.open(lease);
  assert.deepEqual(await holder.read(), { action: "grant" });
  assert.equal((await f.result(lease.taskId)).status, "RUNNING");
  assert.equal((await f.call(submit)).status, "QUEUED");

  const fresh = fixture(t, f.ledger);
  assert.deepEqual(await fresh.call(completed), saved);
  assert.deepEqual(await fresh.call(lease), invalid);
  for (const id of [lease.taskId, submit.taskId]) {
    assert.deepEqual(await fresh.result(id), {
      taskId: id, status: "FAILURE", code: "LOCAL_OUTCOME_UNKNOWN", data: { retrySafe: false },
    });
  }
  assert.equal((await fresh.call(submit)).code, "LOCAL_OUTCOME_UNKNOWN");
  assert.equal(fresh.intake.mock.callCount(), 0);
  assert.equal(fresh.runs.length, 0);
  assert.equal(fresh.dispatch.mock.callCount(), 0);
  assert.equal(fresh.queue.currentTask(), null);
  assert.equal(fresh.queue.queuedCount(), 0);
  holder.emit("data", "release\n");
  await until(() => f.queue.isIdle());
});

test("observe the replay boundary after ledger retention expires, without advancing real time", async (t) => {
  const original = fixture(t);
  const holder = original.open(lease);
  assert.deepEqual(await holder.read(), { action: "grant" });
  assert.equal((await original.call(submit)).status, "QUEUED");
  const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
  const snapshot = fixture(t, original.ledger);
  const file = path.join(snapshot.ledger, "local_" + submit.taskId);
  fs.utimesSync(file, old, old);
  snapshot.bridge["prune"]();
  assert.equal(snapshot.intake.mock.callCount(), 0);
  assert.equal((await snapshot.result(lease.taskId)).code, "LOCAL_OUTCOME_UNKNOWN");
  await snapshot.call(submit);
  await until(() => snapshot.queue.isIdle());
  t.diagnostic("same ID resubmitted after 25h: " + (await snapshot.result(submit.taskId)).code);
  assert.equal(snapshot.dispatch.mock.callCount(), 0);
  holder.emit("data", "release\n");
  await until(() => original.queue.isIdle());
});
