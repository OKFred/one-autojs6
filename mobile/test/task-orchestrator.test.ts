import assert from "node:assert/strict";
import { parseMobileQueueSnapshot } from "@this-time-tech/rpa-mobile-protocol";

import {
  buildWrappedAutoJsScript,
  type AutoJsPrepareTaskOptions,
  type AutoJsRunnerPort,
  type AutoJsSubScriptInvokeOptions,
  type AutoJsTaskHandle,
} from "../src/autojs-runner.js";
import { createInMemoryOutboxStorage, TaskResultOutboxDispatcher } from "../src/outbox-dispatcher.js";
import type { DeviceTaskResult, TaskMode, TaskPriority } from "../src/protocol.js";
import { createDeviceLogId, initializeRuntimeLogging, redactBrokerUrl } from "../src/runtime-logger.js";
import type {
  LoadedScenarioScript,
  ScenarioClientTaskContext,
  ScenarioScriptExecutionResult,
} from "../src/scenario-bundle-loader.js";
import { TaskOrchestrator, type ScenarioExecutionPort, type TaskRegistryPort } from "../src/task-orchestrator.js";
import type { RegisteredTaskScript } from "../src/task-registry.js";
import type { DeviceTaskStateSnapshot } from "../src/task-state.js";

interface ControlledAutoJsHandle {
  readonly taskId: string;
  readonly options: AutoJsPrepareTaskOptions;
  launched: boolean;
  committed: boolean;
  phase: string;
  cleaningUp: boolean;
  terminateCalls: Array<{ allowPackageFallback: boolean }>;
  complete: (result: ScenarioScriptExecutionResult) => Promise<void>;
  markCommitted: (phase?: string) => void;
}

/** 构造纯内存可控的 AutoJS6 执行器假端口，无需 Android Shell 或文件系统。 */
function createFakeAutoJsRunner(config: {
  terminateResult?: boolean;
  subScriptHandler?: (opts: AutoJsSubScriptInvokeOptions) => Promise<ScenarioScriptExecutionResult>;
} = {}) {
  const handles = new Map<string, ControlledAutoJsHandle>();
  let resetCalls = 0;
  let forceTerminatedCount = 0;
  let restoreImeCalls = 0;

  const port: AutoJsRunnerPort = {
    async prepareTask(options) {
      const ctrl: ControlledAutoJsHandle = {
        taskId: options.request.taskId,
        options,
        launched: false,
        committed: false,
        phase: "",
        cleaningUp: false,
        terminateCalls: [],
        complete: async (res) => { await options.onResult(res); },
        markCommitted: (phase = "COMMITTING") => { ctrl.phase = phase; ctrl.committed = true; },
      };
      const handle: AutoJsTaskHandle = {
        request: options.request,
        enqueuedAt: options.enqueuedAt,
        startedAt: options.startedAt,
        deadlineAt: options.deadlineAt,
        get launched() { return ctrl.launched; },
        get sideEffectCommitted() { return ctrl.committed; },
        get checkpointPhase() { return ctrl.phase; },
        get isCleaningUp() { return ctrl.cleaningUp; },
        pauseTimeout: () => undefined,
        resumeTimeout: () => undefined,
        launch: async () => { ctrl.launched = true; return true; },
        terminate: async (allowPackageFallback = true) => {
          ctrl.terminateCalls.push({ allowPackageFallback });
          return config.terminateResult ?? true;
        },
        cleanup: async () => { ctrl.cleaningUp = true; },
      };
      handles.set(options.request.taskId, ctrl);
      return handle;
    },
    async runSubScript(options) {
      if (config.subScriptHandler) return config.subScriptHandler(options);
      return { status: "SUCCESS", code: "OK", message: "sub-script ok", data: { ranSubScript: true } };
    },
    async restoreImeAfterClientTask() { restoreImeCalls += 1; },
    async resetForForcedDeployment() { resetCalls += 1; return true; },
    onForceTerminated() { forceTerminatedCount += 1; },
  };

  return { port, handles, stats: () => ({ resetCalls, forceTerminatedCount, restoreImeCalls }) };
}

function makeRegistry(extraScripts: readonly RegisteredTaskScript[] = []): TaskRegistryPort {
  const map = new Map<string, RegisteredTaskScript>([
    ["device.apps.list", { scriptId: "device.apps.list", kind: "autojs", fileName: "device_apps_list.js", version: 1, defaultTimeoutMs: 30_000, maxTimeoutMs: 120_000, source: "builtin" }],
    ["device.screen.lock", { scriptId: "device.screen.lock", kind: "autojs", fileName: "device_screen_lock.js", version: 1, defaultTimeoutMs: 15_000, maxTimeoutMs: 30_000, source: "builtin" }],
    ...extraScripts.map((s) => [s.scriptId, s] as const),
  ]);
  return {
    getScript: (id) => map.get(id),
    validateParams: () => null,
    readAutoJsScript: (def) => `taskResult = JSON.stringify({ script: "${def.scriptId}" });`,
  };
}

function makeTaskPayload(taskId: string, options: {
  deviceId?: string;
  scriptId?: string;
  priority?: TaskPriority;
  preemptRunning?: boolean;
  timeoutMs?: number;
  createdAt?: number;
  expiresAt?: number;
  params?: Record<string, unknown>;
} = {}) {
  const createdAt = options.createdAt ?? 1_000;
  return {
    protocolVersion: 2,
    taskId,
    deviceId: options.deviceId ?? "device-unit-01",
    scriptId: options.scriptId ?? "device.apps.list",
    params: options.params ?? { tokenHint: "never-expose-in-snapshot" },
    timeoutMs: options.timeoutMs ?? 30_000,
    createdAt,
    expiresAt: options.expiresAt ?? createdAt + 60_000,
    traceId: `trace_${taskId}`,
    priority: options.priority ?? "NORMAL",
    preemptRunning: options.preemptRunning ?? false,
  };
}

async function waitUntil(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("Timed out waiting for condition in task-orchestrator test");
}

// 0. 验证 runtime-logger 与 AutoJS 唤醒策略（device.screen.lock 不注入 wakeUp）
{
  const lockWrapped = buildWrappedAutoJsScript(
    "task_lock_001", "device.screen.lock", {}, "performGlobalAction(8);", "/tmp/r.json", "/tmp/c.json", "/tmp/c.ack", 99_000,
  );
  assert.equal(lockWrapped.includes("device.wakeUp()"), false, "device.screen.lock must not wake screen");
  const normalWrapped = buildWrappedAutoJsScript(
    "task_apps_001", "device.apps.list", {}, "taskResult = '[]';", "/tmp/r.json", "/tmp/c.json", "/tmp/c.ack", 99_000,
  );
  assert.equal(normalWrapped.includes("device.wakeUp();"), true, "regular scripts must wake screen");

  assert.equal(createDeviceLogId("device-unit-01").length, 12);
  assert.equal(
    redactBrokerUrl("mqtts://alice:super-secret@broker.example.test:8883"),
    "mqtts://***:***@broker.example.test:8883",
  );
  const appended: Array<{ file: string; line: string }> = [];
  const fakeConsole = { log: (..._args: unknown[]) => undefined, warn: () => undefined, error: () => undefined };
  initializeRuntimeLogging("/virtual/logs", {
    targetConsole: fakeConsole,
    port: {
      mkdirSync: () => undefined,
      appendFileSync: (file, line) => appended.push({ file, line }),
      now: () => new Date(2026, 11, 21, 9, 5, 3, 42),
    },
  });
  fakeConsole.log("[BOOT]", "ok");
  assert.equal(appended.length, 1);
  assert.equal(appended[0]?.file.endsWith("2026-12-21.log"), true);
  assert.equal(appended[0]?.line.includes("[LOG] [BOOT] ok"), true);
}

// 1. 优先级队列（HIGH > NORMAL > LOW）、同优 FIFO、满队列高优驱逐与单调递增 task-state 快照
{
  let clock = 5_000;
  const results: DeviceTaskResult[] = [];
  const snapshots: DeviceTaskStateSnapshot[] = [];
  const runner = createFakeAutoJsRunner();
  const outbox = new TaskResultOutboxDispatcher({
    deviceId: "device-unit-01",
    storage: createInMemoryOutboxStorage(),
    now: () => clock,
    transport: { isMqttReady: () => true, publishMqtt: async (res) => { results.push(res); } },
  });

  const orchestrator = new TaskOrchestrator({
    deviceId: "device-unit-01",
    allowedScriptIds: ["device.apps.list", "device.screen.lock"],
    maxParamsBytes: 4096,
    maxTaskTimeoutMs: 120_000,
    queueLimit: 3,
    stateDirectory: "/mem/state",
    sharedStateDirectory: "/mem/shared",
    rawConfig: {},
    resultSink: outbox,
    autoJsRunner: runner.port,
    registry: makeRegistry(),
    onStateSnapshot: (snap) => snapshots.push(snap),
    nextTaskDelayMs: 0,
    now: () => (clock += 10),
  });

  await orchestrator.submitTask(makeTaskPayload("task_running_1", { priority: "NORMAL" }));
  await waitUntil(() => runner.handles.get("task_running_1")?.launched === true);

  await orchestrator.submitTask(makeTaskPayload("task_wrong_dev", { deviceId: "other-device" }));
  await orchestrator.submitTask(makeTaskPayload("task_running_1", { priority: "HIGH" }));
  await orchestrator.submitTask(makeTaskPayload("task_low_0001", { priority: "LOW" }));
  await orchestrator.submitTask(makeTaskPayload("task_norm_001", { priority: "NORMAL" }));
  await orchestrator.submitTask(makeTaskPayload("task_norm_002", { priority: "NORMAL" }));
  await orchestrator.submitTask(makeTaskPayload("task_norm_full", { priority: "NORMAL" }));
  await orchestrator.submitTask(makeTaskPayload("task_high_001", { priority: "HIGH" }));

  const executionOrder: string[] = [];
  for (const expectedId of ["task_running_1", "task_high_001", "task_norm_001", "task_norm_002"]) {
    await waitUntil(() => runner.handles.get(expectedId)?.launched === true);
    executionOrder.push(expectedId);
    await runner.handles.get(expectedId)!.complete({ status: "SUCCESS", code: "OK", message: "ok", data: null });
  }
  await waitUntil(() => orchestrator.isIdle());

  assert.deepEqual(executionOrder, ["task_running_1", "task_high_001", "task_norm_001", "task_norm_002"]);
  assert.equal(results.find((r) => r.taskId === "task_wrong_dev")?.code, "DEVICE_MISMATCH");
  assert.equal(results.find((r) => r.taskId === "task_norm_full")?.code, "QUEUE_FULL");
  const evicted = results.find((r) => r.taskId === "task_low_0001");
  assert.equal(evicted?.status, "CANCELLED");
  assert.equal(evicted?.code, "QUEUE_EVICTED");

  assert.ok(snapshots.length >= 6);
  for (let i = 1; i < snapshots.length; i += 1) {
    assert.equal(snapshots[i]!.revision, snapshots[i - 1]!.revision + 1);
    assert.equal(snapshots[i]!.sessionId, snapshots[0]!.sessionId);
    assert.equal(JSON.stringify(snapshots[i]).includes("never-expose-in-snapshot"), false);
  }
  const beforeLoopRev = snapshots.at(-1)!.revision;
  orchestrator.startStatePublishLoop(15);
  await waitUntil(() => snapshots.at(-1)!.revision >= beforeLoopRev + 2);
  orchestrator.stopStatePublishLoop();
}

// 2. 抢占（PREEMPTED_BY_TASK）、不可逆副作用边界保护与操作员取消（OPERATOR_CANCELLED vs SIDE_EFFECT_OUTCOME_UNKNOWN）
{
  const now = 10_000;
  const results: DeviceTaskResult[] = [];
  const runner = createFakeAutoJsRunner();
  const outbox = new TaskResultOutboxDispatcher({
    deviceId: "device-unit-01",
    storage: createInMemoryOutboxStorage(),
    now: () => now,
    transport: { isMqttReady: () => true, publishMqtt: async (res) => { results.push(res); } },
  });

  const orchestrator = new TaskOrchestrator({
    deviceId: "device-unit-01",
    allowedScriptIds: ["device.apps.list"],
    maxParamsBytes: 4096,
    maxTaskTimeoutMs: 120_000,
    queueLimit: 10,
    stateDirectory: "/mem/state",
    sharedStateDirectory: "/mem/shared",
    rawConfig: {},
    resultSink: outbox,
    autoJsRunner: runner.port,
    registry: makeRegistry(),
    onStateSnapshot: () => undefined,
    nextTaskDelayMs: 0,
    now: () => now,
  });

  await orchestrator.submitTask(makeTaskPayload("task_preemptee", { priority: "NORMAL" }));
  await waitUntil(() => runner.handles.get("task_preemptee")?.launched === true);
  await orchestrator.submitTask(makeTaskPayload("task_preemptor", { priority: "HIGH", preemptRunning: true }));
  await waitUntil(() => runner.handles.get("task_preemptor")?.launched === true);
  assert.equal(results.find((r) => r.taskId === "task_preemptee")?.code, "PREEMPTED_BY_TASK");

  const activePreemptor = runner.handles.get("task_preemptor")!;
  activePreemptor.markCommitted("COMMITTING");
  await orchestrator.submitTask(makeTaskPayload("task_queued_hi", { priority: "HIGH", preemptRunning: true }));
  assert.equal(activePreemptor.cleaningUp, false);
  assert.equal(runner.handles.has("task_queued_hi"), false);

  await orchestrator.submitControl({
    protocolVersion: 2, action: "CANCEL", commandId: "cmd_cancel_queued",
    taskId: "task_queued_hi", createdAt: now, expiresAt: now + 60_000,
  });
  const cancelledQueued = results.find((r) => r.taskId === "task_queued_hi");
  assert.equal(cancelledQueued?.code, "OPERATOR_CANCELLED");
  assert.deepEqual(cancelledQueued?.data, { commandId: "cmd_cancel_queued", retrySafe: true });

  await orchestrator.submitControl({
    protocolVersion: 2, action: "CANCEL", commandId: "cmd_cancel_committed",
    taskId: "task_preemptor", createdAt: now, expiresAt: now + 60_000,
  });
  await waitUntil(() => orchestrator.isIdle());
  assert.deepEqual(activePreemptor.terminateCalls, [{ allowPackageFallback: false }]);
  const cancelledCommitted = results.find((r) => r.taskId === "task_preemptor");
  assert.equal(cancelledCommitted?.code, "SIDE_EFFECT_OUTCOME_UNKNOWN");
  assert.deepEqual(cancelledCommitted?.data, { commandId: "cmd_cancel_committed", retrySafe: false });
  assert.equal(runner.stats().forceTerminatedCount, 2);
}

// 3. ScenarioBundle（client 模块 + 子 AutoJS 脚本桥接）与部署排空/强制停止
{
  const now = 50_000;
  const results: DeviceTaskResult[] = [];
  const subScriptCalls: string[] = [];
  const runner = createFakeAutoJsRunner({
    subScriptHandler: async (opts) => {
      const entry = typeof opts.runOptions === "string" ? opts.runOptions : opts.runOptions.entryFile || "inline";
      subScriptCalls.push(entry);
      opts.onCheckpointState({ phase: "PREPARED_UI", sideEffectCommitted: false });
      return { status: "SUCCESS", code: "OK", message: "ui step ok", data: { step: entry } };
    },
  });

  const outbox = new TaskResultOutboxDispatcher({
    deviceId: "device-unit-01",
    storage: createInMemoryOutboxStorage(),
    now: () => now,
    transport: { isMqttReady: () => true, publishMqtt: async (res) => { results.push(res); } },
  });

  const scenarioId = "scenario.demo.workflow";
  const scriptDef = {
    scriptId: scenarioId, title: "Demo", kind: "client" as const, entryFile: "workflow.mjs",
    control: { mode: "remote" as const },
    version: 1, defaultTimeoutMs: 30_000, maxTimeoutMs: 60_000,
  };
  const fakeScenarioLoaded: LoadedScenarioScript = {
    binding: { bundleId: "demo-bundle", bundleVersion: "v0.2.0", artifactSha256: "d".repeat(64) },
    bundleId: "demo-bundle",
    bundleVersion: "v0.2.0",
    bundleDirectory: "/mem/bundles/demo-bundle/v0.2.0",
    entryPath: "/mem/bundles/demo-bundle/v0.2.0/workflow.mjs",
    manifest: {
      formatVersion: 1, bundleId: "demo-bundle", bundleVersion: "v0.2.0",
      createdAt: "2026-12-21T00:00:00.000Z", gitCommit: "a".repeat(40),
      files: { "workflow.mjs": "a".repeat(64), "steps/collect.js": "b".repeat(64) },
      scripts: [scriptDef],
    },
    definition: scriptDef,
  };

  let active = fakeScenarioLoaded;
  let paused = false;
  let holdSecondClientTask = false;
  const scenarioPort: ScenarioExecutionPort = {
    getActiveScript: (id) => (id === scenarioId ? active : undefined),
    executeClientTask: async (_id, ctx: ScenarioClientTaskContext) => {
      if (holdSecondClientTask) {
        await ctx.reportCheckpoint({ phase: "COMMITTING", sideEffectCommitted: true });
        await new Promise<void>((resolve) => { ctx.signal?.addEventListener("abort", () => resolve(), { once: true }); });
        return { status: "CANCELLED", code: "ABORTED", message: "aborted", data: null };
      }
      const sub = await ctx.runAutoJsScript("steps/collect.js");
      return { status: "SUCCESS", code: "OK", message: "workflow finished", data: { sub, customFlag: ctx.config.featureFlag } };
    },
  };

  const orchestrator = new TaskOrchestrator({
    deviceId: "device-unit-01",
    allowedScriptIds: [scenarioId, "device.apps.list"],
    maxParamsBytes: 4096,
    maxTaskTimeoutMs: 120_000,
    queueLimit: 10,
    stateDirectory: "/mem/state",
    sharedStateDirectory: "/mem/shared",
    rawConfig: { featureFlag: "enabled" },
    isExecutionPaused: () => paused,
    resultSink: outbox,
    autoJsRunner: runner.port,
    registry: makeRegistry([{ ...scriptDef, fileName: "workflow.mjs", source: "scenario" }]),
    scenarioPort,
    onStateSnapshot: () => undefined,
    nextTaskDelayMs: 0,
    forceStopPollIntervalMs: 5,
    now: () => now,
  });

  const bound = (id: string) => ({
    ...makeTaskPayload(id, { scriptId: scenarioId, priority: "LOW" }),
    scenario: fakeScenarioLoaded.binding!, scriptVersion: 1,
  });
  await orchestrator.submitTask({ ...makeTaskPayload("task_unbound", { scriptId: scenarioId }), origin: "local" });
  await orchestrator.submitTask({ ...bound("task_wrong_digest"), scenario: { ...active.binding, artifactSha256: "a".repeat(64) } });
  await orchestrator.submitTask({ ...bound("task_wrong_version"), scriptVersion: 2 });
  await orchestrator.submitTask({ ...bound("task_wrong_time"), timeoutMs: 15_000 });
  active = { ...active, definition: { ...scriptDef, control: { mode: "local" } } };
  await orchestrator.submitTask(bound("task_local_only"));
  active = fakeScenarioLoaded;
  paused = true;
  await orchestrator.submitTask(bound("task_old_activation"));
  assert.equal(orchestrator.queuedCount(), 1);
  active = { ...active, binding: { ...active.binding!, bundleVersion: "v0.3.0" } };
  paused = false;
  orchestrator.processNextTask();
  await waitUntil(() => results.length === 6);
  assert.ok(results.every(result => result.code === "SCENARIO_BINDING_MISMATCH"));
  assert.deepEqual(subScriptCalls, []);
  active = fakeScenarioLoaded;
  await orchestrator.submitTask(bound("task_scen_ok_1"));
  await waitUntil(() => orchestrator.isIdle());
  assert.deepEqual(subScriptCalls, ["steps/collect.js"]);
  assert.equal(results.find((r) => r.taskId === "task_scen_ok_1")?.status, "SUCCESS");
  assert.equal(runner.stats().restoreImeCalls, 1);

  await orchestrator.submitTask(bound("task_scen_ok_1"));
  assert.deepEqual(subScriptCalls, ["steps/collect.js"]);

  holdSecondClientTask = true;
  await orchestrator.submitTask(makeTaskPayload("task_scen_hold", { scriptId: scenarioId }), "local");
  await waitUntil(() => orchestrator.hasActiveClientTask());
  await orchestrator.submitTask(makeTaskPayload("task_queued_d1", { scriptId: "device.apps.list" }));

  orchestrator.blockForDeployment("deploy-230");
  await orchestrator.submitTask(makeTaskPayload("task_reject_d1", { scriptId: "device.apps.list" }));
  orchestrator.cancelQueuedTasksForDeployment("deploy-230");

  assert.equal(await orchestrator.forceStopActiveTaskForDeployment("deploy-230"), true);
  assert.equal(orchestrator.isIdle(), true);
  assert.equal(results.find((r) => r.taskId === "task_reject_d1")?.code, "DEPLOYMENT_DRAINING");
  assert.equal(results.find((r) => r.taskId === "task_queued_d1")?.code, "DEPLOYMENT_DRAINING");
  const forcedResult = results.find((r) => r.taskId === "task_scen_hold");
  assert.equal(forcedResult?.code, "SIDE_EFFECT_OUTCOME_UNKNOWN");
  assert.deepEqual(forcedResult?.data, { deploymentId: "deploy-230", retrySafe: false });
}

const groupA = "scenario.shared.a";
const groupB = "scenario.shared.b";
const unrelated = "scenario.unrelated";
const done: ScenarioScriptExecutionResult = { status: "SUCCESS", code: "OK", message: "done", data: null };

/**
 * 构造不携带旧调度字段的原始 v2 请求。
 * @param taskId 请求标识。
 * @param mode 显式模式。
 * @param scriptId 合成脚本。
 * @param expectedRunningTaskId 入队时执行位的预期值。
 * @returns 交给调度器解析的请求。
 */
function modeTask(taskId: string, mode: TaskMode, scriptId = groupA, expectedRunningTaskId?: string) {
  const { priority, preemptRunning, ...payload } = makeTaskPayload(taskId, { scriptId });
  return { ...payload, mode, expectedRunningTaskId };
}

/**
 * 构造由测试显式结束的场景任务；所有执行和结果端口均为内存实现。
 * @param options 测试所需的队列、取消与清理策略。
 * @returns 调度器、运行记录及手动控制端口。
 */
function clientFixture(options: {
  queueLimit?: number;
  noGroup?: boolean;
  preemptionTimeoutMs?: number;
  restore?: () => Promise<void>;
} = {}) {
  const now = 10_000;
  const runner = createFakeAutoJsRunner();
  if (options.restore) runner.port.restoreImeAfterClientTask = options.restore;
  const results: DeviceTaskResult[] = [];
  const runs = new Map<string, {
    ctx: ScenarioClientTaskContext;
    finish: (result: ScenarioScriptExecutionResult) => void;
    fail: (error: Error) => void;
  }>();
  const scripts = [groupA, groupB, unrelated, "scenario.locked", "scenario.denied", "scenario.inactive"].map((scriptId) => ({
    scriptId, title: scriptId, kind: "client" as const, entryFile: "memory.mjs", version: 1, cancellable: scriptId !== "scenario.locked",
    defaultTimeoutMs: 30_000, maxTimeoutMs: 60_000,
  }));
  const registry = makeRegistry(scripts);
  registry.validateParams = (_id, params) => params.invalid ? "invalid" : null;
  const orchestrator = new TaskOrchestrator({
    deviceId: "device-unit-01",
    allowedScriptIds: [...scripts.map((s) => s.scriptId).filter((id) => id !== "scenario.denied"), "device.apps.list"],
    maxParamsBytes: 256, maxTaskTimeoutMs: 60_000, queueLimit: options.queueLimit ?? 10,
    stateDirectory: "/mem/state", sharedStateDirectory: "/mem/shared", rawConfig: {},
    resultSink: new TaskResultOutboxDispatcher({
      deviceId: "device-unit-01", storage: createInMemoryOutboxStorage(), now: () => now,
      transport: { isMqttReady: () => true, publishMqtt: async (res) => { results.push(res); } },
    }),
    registry, autoJsRunner: runner.port,
    scenarioPort: {
      getActiveScript: (id) => {
        const definition = scripts.find((s) => s.scriptId === id);
        if (!definition || id === "scenario.inactive") return undefined;
        return {
          definition, bundleId: "demo", bundleVersion: "v1", entryPath: "/mem/memory.mjs", bundleDirectory: "/mem",
          manifest: {
            formatVersion: 1, bundleId: "demo", bundleVersion: "v1",
            createdAt: "2026-12-21T00:00:00.000Z", gitCommit: "a".repeat(40), files: { "memory.mjs": "a".repeat(64) }, scripts,
          },
        };
      },
      executeClientTask: (_id, ctx) => new Promise((finish, fail) => runs.set(ctx.taskId, { ctx, finish, fail })),
    },
    isExclusiveTask: options.noGroup ? undefined : (id) => id !== unrelated,
    preemptionTimeoutMs: options.preemptionTimeoutMs,
    onStateSnapshot: () => undefined, nextTaskDelayMs: 0, now: () => now,
  });
  return {
    orchestrator, results, runs, runner,
    result: (taskId: string) => results.find((r) => r.taskId === taskId),
    cancel: (taskId: string) => orchestrator.submitControl({
      protocolVersion: 2, action: "CANCEL", commandId: "cmd_cancel_test",
      taskId, createdAt: now, expiresAt: now + 60_000,
    }),
  };
}

// 4. IMMEDIATE 预留下一执行位；信号送达、场景退出、清理完成是三个不同时间点。
{
  let releaseCleanup: (() => void) | undefined;
  const { orchestrator: o, runs, result, results, cancel } = clientFixture({
    restore: () => releaseCleanup ? Promise.resolve() : new Promise((resolve) => { releaseCleanup = resolve; }),
  });
  assert.equal(o.currentTask(), null);
  await o.submitTask(modeTask("active_001", "QUEUE", groupA, "idle"));
  const first = runs.get("active_001")!;
  let aborts = 0;
  first.ctx.signal!.addEventListener("abort", () => { aborts += 1; });
  assert.deepEqual(o.currentTask(), { taskId: "active_001", scriptId: groupA });
  assert.equal(o.isQueued("active_001"), false);
  await o.submitTask(makeTaskPayload("old_low_01", { priority: "LOW", scriptId: groupA }));
  await o.submitTask(modeTask("now_tail_1", "QUEUE"));
  await o.submitTask(modeTask("now_next_1", "NEXT", groupB, "active_001"));
  assert.equal(aborts, 0);
  assert.equal(o.queuedCount(), 3);
  const incoming = modeTask("immediate_1", "IMMEDIATE", groupB);
  await Promise.all([o.submitTask(incoming), o.submitTask(incoming), o.submitTask(modeTask("immediate_2", "IMMEDIATE"))]);
  assert.equal(aborts, 1);
  assert.equal(first.ctx.signal!.aborted, true);
  assert.equal(result("immediate_2")?.status, "REJECTED");
  await cancel("active_001");
  await o.submitTask(modeTask("now_next_2", "NEXT"));
  const mixedSnap = o.publishTaskState();
  assert.ok(mixedSnap);
  assert.deepEqual(parseMobileQueueSnapshot(mixedSnap).queued.map((t) => t.taskId),
    ["immediate_1", "now_next_2", "now_next_1", "old_low_01", "now_tail_1"]);
  assert.equal(o.isQueued("immediate_1"), true);
  assert.equal(runs.size, 1);
  first.finish({ ...done, status: "CANCELLED", data: { sideEffectMayHaveOccurred: true, privateText: "omitted" } });
  await waitUntil(() => !!releaseCleanup);
  o.processNextTask();
  assert.equal(o.currentTask()?.taskId, "active_001");
  const snapWhileCleaning = o.publishTaskState();
  assert.ok(snapWhileCleaning);
  assert.equal(parseMobileQueueSnapshot(snapWhileCleaning).running?.cancellable, false);
  assert.equal(snapWhileCleaning.running?.cancellable, false);
  assert.equal(runs.size, 1);
  releaseCleanup!();
  await waitUntil(() => runs.has("immediate_1"));
  assert.equal(result("active_001")?.code, "PREEMPTED_BY_TASK");
  assert.deepEqual(result("active_001")?.data, {
    preemptedByTaskId: "immediate_1",
    sideEffectMayHaveOccurred: true,
    retrySafe: false,
  });
  assert.equal(o.isQueued("immediate_1"), false);
  runs.get("immediate_1")!.finish(done);
  await waitUntil(() => runs.has("now_next_2"));
  await o.submitTask(incoming);
  assert.equal(runs.get("now_next_2")!.ctx.signal!.aborted, false);
  assert.equal(results.filter((r) => r.taskId === incoming.taskId).length, 1);
  for (const id of ["now_next_2", "now_next_1", "old_low_01", "now_tail_1"]) {
    await waitUntil(() => runs.has(id));
    assert.equal(o.currentTask()?.taskId, id);
    runs.get(id)!.finish(done);
  }
  await waitUntil(() => o.isIdle());
  assert.equal(o.queuedCount(), 0);
}

// 5. 请求和状态不满足抢占条件时不触碰运行任务；满队列不会借用 HIGH 驱逐。
{
  const { orchestrator: o, runs, result, results } = clientFixture({ queueLimit: 1 });
  await o.submitTask(modeTask("guard_run_1", "IMMEDIATE", groupA, "idle"));
  const active = runs.get("guard_run_1")!;
  const cases = [
    [{ deviceId: "other" }, "DEVICE_MISMATCH"],
    [{ expectedRunningTaskId: "idle" }, "RUNNING_TASK_CHANGED"],
    [{ expectedRunningTaskId: "guard_old_1" }, "RUNNING_TASK_CHANGED"],
    [{ scriptId: "scenario.denied" }, "SCRIPT_NOT_ALLOWED"],
    [{ scriptId: "scenario.unknown" }, "SCRIPT_NOT_ALLOWED"],
    [{ scriptId: "scenario.inactive" }, "TASK_NOT_PREEMPTIBLE"],
    [{ scriptId: unrelated }, "TASK_NOT_PREEMPTIBLE"],
    [{ scriptId: "device.apps.list" }, "TASK_NOT_PREEMPTIBLE"],
    [{ scriptVersion: 2 }, "SCRIPT_VERSION_MISMATCH"],
    [{ expiresAt: 9_999 }, "TASK_EXPIRED"],
    [{ params: { invalid: true } }, "INVALID_PARAMS"],
    [{ params: { big: "a".repeat(257) } }, "PARAMS_TOO_LARGE"],
  ] as const;
  for (const [index, [fields, code]] of cases.entries()) {
    const taskId = `guard_bad_${index}`;
    await o.submitTask({ ...modeTask(taskId, "IMMEDIATE", groupB, "guard_run_1"), ...fields });
    assert.equal(result(taskId)?.code, code);
    assert.equal(active.ctx.signal!.aborted, false);
    assert.equal(o.queuedCount(), 0);
  }
  await o.submitTask(modeTask("guard_run_1", "IMMEDIATE", groupB));
  await o.submitTask(makeTaskPayload("guard_low_1", { priority: "LOW", scriptId: groupA }));
  for (const mode of ["IMMEDIATE", "NEXT", "QUEUE"] as const) {
    const id = `guard_full_${mode}`;
    await o.submitTask(modeTask(id, mode, groupB, "guard_run_1"));
    assert.equal(result(id)?.code, "QUEUE_FULL");
  }
  assert.equal(o.isQueued("guard_low_1"), true);
  assert.equal(active.ctx.signal!.aborted, false);
  assert.equal(results.some((r) => r.code === "QUEUE_EVICTED"), false);
  active.finish(done);
  await waitUntil(() => runs.has("guard_low_1"));
  await o.submitTask(modeTask("guard_full_IMMEDIATE", "IMMEDIATE", groupB));
  assert.equal(runs.get("guard_low_1")!.ctx.signal!.aborted, false);
  runs.get("guard_low_1")!.finish(done);
  await waitUntil(() => o.isIdle());
}

// 6. 无分组注入、跨组、不可取消和越过提交边界的任务均不能被中断。
for (const scenario of ["noGroup", "unrelated", "locked", "committed"]) {
  const { orchestrator: o, runs, result } = clientFixture({ noGroup: scenario === "noGroup" });
  const id = scenario === "unrelated" ? unrelated : scenario === "locked" ? "scenario.locked" : groupA;
  await o.submitTask(modeTask("group_run_1", "QUEUE", id));
  const active = runs.get("group_run_1")!;
  if (scenario === "committed") await active.ctx.reportCheckpoint({ phase: "SUBMITTED" });
  await o.submitTask(modeTask("group_new_1", "IMMEDIATE", groupB, "group_run_1"));
  assert.equal(result("group_new_1")?.code, "TASK_NOT_PREEMPTIBLE");
  assert.equal(active.ctx.signal!.aborted, false);
  assert.equal(o.queuedCount(), 0);
  active.finish(done);
  await waitUntil(() => o.isIdle());
}

// 7. 取消信号未获响应时只撤销新任务；目标最终退出也不能复活过期抢占。
{
  const { orchestrator: o, runs, result } = clientFixture({ preemptionTimeoutMs: 20 });
  await o.submitTask(modeTask("slow_task_1", "QUEUE"));
  await o.submitTask(modeTask("slow_next_1", "NEXT"));
  const incoming = modeTask("slow_imm_1", "IMMEDIATE", groupB);
  await o.submitTask(incoming);
  await waitUntil(() => !!result("slow_imm_1"));
  assert.equal(result("slow_imm_1")?.code, "PREEMPTION_TIMEOUT");
  assert.equal(o.isQueued("slow_imm_1"), false);
  assert.equal(o.queuedCount(), 1);
  assert.equal(o.currentTask()?.taskId, "slow_task_1");
  assert.equal(runs.size, 1);
  runs.get("slow_task_1")!.finish(done);
  await waitUntil(() => runs.has("slow_next_1"));
  await o.submitTask(incoming);
  assert.equal(runs.get("slow_next_1")!.ctx.signal!.aborted, false);
  assert.equal(runs.has("slow_imm_1"), false);
  runs.get("slow_next_1")!.finish(done);
  await waitUntil(() => o.isIdle());
}

// 8. 手动取消时保留布尔风险标记，AbortError 也必须走取消终态。
for (const flag of [true, false, "throw"] as const) {
  const { orchestrator: o, result, runs, cancel } = clientFixture();
  await o.submitTask(modeTask("cancel_001", "QUEUE"));
  const active = runs.get("cancel_001")!;
  if (flag === "throw") await active.ctx.reportCheckpoint({ sideEffectMayHaveOccurred: true });
  await cancel("cancel_001");
  assert.equal(active.ctx.signal!.aborted, true);
  await o.submitTask(modeTask("cancel_002", "IMMEDIATE", groupB));
  assert.equal(result("cancel_002")?.code, "TASK_NOT_PREEMPTIBLE");
  if (flag === "throw") active.fail(active.ctx.signal!.reason);
  else active.finish({ ...done, data: { sideEffectMayHaveOccurred: flag, other: "omitted" } });
  await waitUntil(() => o.isIdle());
  assert.equal(result("cancel_001")?.code, "OPERATOR_CANCELLED");
  assert.deepEqual(result("cancel_001")?.data,
    { commandId: "cmd_cancel_test", sideEffectMayHaveOccurred: flag !== false, retrySafe: flag === false });
}

// 9. 目标晚报提交时不再兑现预留位；取消等待中的抢占请求也不能影响原队列。
for (const lateCommit of [true, false]) {
  const { orchestrator: o, runs, result, cancel } = clientFixture();
  await o.submitTask(modeTask("race_old_1", "QUEUE"));
  await o.submitTask(modeTask("race_new_1", "IMMEDIATE", groupB));
  const active = runs.get("race_old_1")!;
  if (lateCommit) await active.ctx.reportCheckpoint({ sideEffectCommitted: true });
  else await cancel("race_new_1");
  active.fail(active.ctx.signal!.reason);
  await waitUntil(() => o.isIdle());
  assert.equal(result("race_new_1")?.code, lateCommit ? "PREEMPTION_FAILED" : "OPERATOR_CANCELLED");
  assert.equal(result("race_old_1")?.code, lateCommit ? "SIDE_EFFECT_OUTCOME_UNKNOWN" : "PREEMPTED_BY_TASK");
  assert.equal(result("race_old_1")?.data && (result("race_old_1")!.data as Record<string, unknown>).retrySafe, !lateCommit);
  assert.equal(runs.size, 1);
}

// 10. 清理失败不能假装设备已空闲，也不能抹去通用副作用风险标记。
{
  const { orchestrator: o, runs, result } = clientFixture({
    restore: async () => { throw new Error("synthetic cleanup failure"); },
  });
  await o.submitTask(modeTask("cleanup_01", "QUEUE"));
  await o.submitTask(modeTask("cleanup_02", "IMMEDIATE", groupB));
  runs.get("cleanup_01")!.finish({ ...done, data: { sideEffectMayHaveOccurred: true } });
  await waitUntil(() => !!result("cleanup_01"));
  assert.equal(result("cleanup_01")?.code, "CLIENT_CLEANUP_FAILED");
  assert.deepEqual(result("cleanup_01")?.data, { retrySafe: false, sideEffectMayHaveOccurred: true });
  assert.equal(result("cleanup_02")?.code, "PREEMPTION_FAILED");
  o.processNextTask();
  assert.equal(o.isIdle(), false);
  assert.equal(o.queuedCount(), 0);
  assert.equal(runs.size, 1);
}

// 11. 任何 IMMEDIATE 都不能触发 AutoJS 终止或全包停止。
{
  const { orchestrator: o, runner, result } = clientFixture();
  await o.submitTask(makeTaskPayload("autojs_001"));
  await waitUntil(() => runner.handles.get("autojs_001")?.launched === true);
  await o.submitTask(modeTask("autojs_002", "IMMEDIATE", groupB, "autojs_001"));
  const handle = runner.handles.get("autojs_001")!;
  assert.deepEqual(handle.terminateCalls, []);
  assert.equal(result("autojs_002")?.code, "TASK_NOT_PREEMPTIBLE");
  await handle.complete(done);
  assert.equal(o.isIdle(), true);
}

// 12. 失败或超时并不是场景已安全释放的确认，正常 AbortError 则是。
for (const status of ["FAILURE", "TIMEOUT", "AbortError"] as const) {
  const { orchestrator: o, runs, result } = clientFixture();
  await o.submitTask(modeTask("exit_run_1", "QUEUE"));
  await o.submitTask(modeTask("exit_new_1", "IMMEDIATE", groupB));
  const active = runs.get("exit_run_1")!;
  if (status === "AbortError") {
    active.fail(active.ctx.signal!.reason);
    await waitUntil(() => runs.has("exit_new_1"));
    runs.get("exit_new_1")!.finish(done);
  } else {
    active.finish({ ...done, status, code: "STOP_UNCONFIRMED" });
  }
  await waitUntil(() => o.isIdle());
  assert.equal(result("exit_new_1")?.code, status === "AbortError" ? "OK" : "PREEMPTION_FAILED");
  assert.equal(runs.has("exit_new_1"), status === "AbortError");
}

// 13. 旧 HIGH 仍可优先排队，但不能跨设备操作组绕过 IMMEDIATE 抢占限制。
{
  const { orchestrator: o, runs } = clientFixture();
  await o.submitTask(modeTask("legacy_run_1", "QUEUE"));
  await o.submitTask(makeTaskPayload("legacy_new_1", { scriptId: unrelated, priority: "HIGH", preemptRunning: true }));
  assert.equal(o.isQueued("legacy_new_1"), true);
  assert.equal(runs.get("legacy_run_1")!.ctx.signal!.aborted, false);
  runs.get("legacy_run_1")!.finish(done);
  await waitUntil(() => runs.has("legacy_new_1"));
  runs.get("legacy_new_1")!.finish(done);
  await waitUntil(() => o.isIdle());
}

console.log("task orchestrator in-memory tests passed");
