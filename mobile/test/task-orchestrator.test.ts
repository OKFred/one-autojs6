import assert from "node:assert/strict";

import {
  buildWrappedAutoJsScript,
  type AutoJsPrepareTaskOptions,
  type AutoJsRunnerPort,
  type AutoJsSubScriptInvokeOptions,
  type AutoJsTaskHandle,
} from "../src/autojs-runner.js";
import { createInMemoryOutboxStorage, TaskResultOutboxDispatcher } from "../src/outbox-dispatcher.js";
import type { DeviceTaskResult, TaskPriority } from "../src/protocol.js";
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
  const fakeConsole = { log: () => undefined, warn: () => undefined, error: () => undefined };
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
    scriptId: scenarioId, kind: "client" as const, entryFile: "workflow.mjs",
    version: 1, defaultTimeoutMs: 30_000, maxTimeoutMs: 60_000,
  };
  const fakeScenarioLoaded: LoadedScenarioScript = {
    bundleId: "demo-bundle",
    bundleVersion: "v0.2.0",
    bundleDirectory: "/mem/bundles/demo-bundle/v0.2.0",
    entryPath: "/mem/bundles/demo-bundle/v0.2.0/workflow.mjs",
    manifest: {
      formatVersion: 1, bundleId: "demo-bundle", bundleVersion: "v0.2.0", minClientVersion: "2.2.0",
      createdAt: "2026-12-21T00:00:00.000Z",
      files: { "workflow.mjs": "a".repeat(64), "steps/collect.js": "b".repeat(64) },
      scripts: [scriptDef],
    },
    definition: scriptDef,
  };

  let holdSecondClientTask = false;
  const scenarioPort: ScenarioExecutionPort = {
    getActiveScript: (id) => (id === scenarioId ? fakeScenarioLoaded : undefined),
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
    resultSink: outbox,
    autoJsRunner: runner.port,
    registry: makeRegistry([{ ...scriptDef, fileName: "workflow.mjs", source: "scenario" }]),
    scenarioPort,
    onStateSnapshot: () => undefined,
    nextTaskDelayMs: 0,
    forceStopPollIntervalMs: 5,
    now: () => now,
  });

  await orchestrator.submitTask(makeTaskPayload("task_scen_ok_1", { scriptId: scenarioId }));
  await waitUntil(() => orchestrator.isIdle());
  assert.deepEqual(subScriptCalls, ["steps/collect.js"]);
  assert.equal(results.find((r) => r.taskId === "task_scen_ok_1")?.status, "SUCCESS");
  assert.equal(runner.stats().restoreImeCalls, 1);

  holdSecondClientTask = true;
  await orchestrator.submitTask(makeTaskPayload("task_scen_hold", { scriptId: scenarioId }));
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

console.log("task orchestrator in-memory tests passed");
