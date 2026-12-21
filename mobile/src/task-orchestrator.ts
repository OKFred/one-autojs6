import crypto from "node:crypto";

import type { AutoJsTaskHandle } from "./autojs-runner.js";
import { parseDeviceTaskRequest, type DeviceTaskRequest, type TaskStatus } from "./protocol.js";
import {
  DEFAULT_REGISTRY_PORT, DEFAULT_SCENARIO_PORT, runClientTaskLifecycle, validateTaskBeforeExecution,
  type ActiveClientTaskState, type NetworkRoutingTaskPort, type ScenarioExecutionPort,
  type TaskOrchestratorOptions, type TaskRegistryPort, type TaskResultSinkPort,
} from "./task-client-executor.js";
import { canPreemptRunning, findHighPriorityEvictionIndex, insertQueuedTask, type QueuedDeviceTask } from "./task-queue.js";
import type { RegisteredTaskScript } from "./task-registry.js";
import { buildTaskStateSnapshot, canCancelActiveTask, parseTaskControlCommand, type DeviceTaskStateSnapshot } from "./task-state.js";

export type { NetworkRoutingTaskPort, ScenarioExecutionPort, TaskOrchestratorOptions, TaskRegistryPort, TaskResultSinkPort };

/** 单条 `task-state` 快照允许的最大 UTF-8 字节数（256 KiB）。 */
export const TASK_STATE_MAX_BYTES = 256 * 1024;

/** 静默期默认重发 `task-state` 快照的周期（15s，可按需注入 60s 等周期）。 */
export const DEFAULT_TASK_STATE_INTERVAL_MS = 15_000;

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 封装设备任务优先级队列（HIGH/NORMAL/LOW）、抢占与满队列高优驱逐、任务取消、
 * `ScenarioBundle`（`autojs` 与 `client` 模块）动态分发与单调递增 `task-state` 快照生成。
 */
export class TaskOrchestrator {
  private readonly opts: TaskOrchestratorOptions;
  private readonly allowedScriptIds: ReadonlySet<string>;
  private readonly registry: TaskRegistryPort;
  private readonly scenarioPort: ScenarioExecutionPort;
  private readonly isExecutionPaused: () => boolean;
  private readonly now: () => number;
  private readonly sessionId: string;
  private readonly sessionStartedAt: number;
  private readonly statePublishIntervalMs: number;
  private readonly nextTaskDelayMs: number;
  private readonly forceStopPollIntervalMs: number;

  private readonly taskQueue: QueuedDeviceTask[] = [];
  private readonly queuedTaskIds = new Set<string>();
  private activeAutoJsTask: AutoJsTaskHandle | null = null;
  private activeClientTask: ActiveClientTaskState | null = null;
  private isStartingTask = false;
  private startingTask: { request: DeviceTaskRequest; enqueuedAt: number; startedAt: number } | null = null;
  private revision = 0;
  private queueSequence = 0;
  private deploymentBlockId: string | null = null;
  private stateTimer: NodeJS.Timeout | null = null;
  private taskIntakeChain = Promise.resolve();
  private controlIntakeChain = Promise.resolve();

  constructor(options: TaskOrchestratorOptions) {
    this.opts = options;
    this.allowedScriptIds = new Set(options.allowedScriptIds);
    this.registry = options.registry ?? DEFAULT_REGISTRY_PORT;
    this.scenarioPort = options.scenarioPort ?? DEFAULT_SCENARIO_PORT;
    this.isExecutionPaused = options.isExecutionPaused ?? (() => false);
    this.now = options.now ?? (() => Date.now());
    this.sessionId = options.sessionId ?? crypto.randomUUID();
    this.sessionStartedAt = options.sessionStartedAt ?? this.now();
    this.statePublishIntervalMs = options.statePublishIntervalMs ?? DEFAULT_TASK_STATE_INTERVAL_MS;
    this.nextTaskDelayMs = options.nextTaskDelayMs ?? 100;
    this.forceStopPollIntervalMs = options.forceStopPollIntervalMs ?? 250;
  }

  isDeploymentBlocked(): boolean { return Boolean(this.deploymentBlockId); }
  hasActiveClientTask(): boolean { return Boolean(this.activeClientTask); }
  isIdle(): boolean { return !this.activeAutoJsTask && !this.activeClientTask && !this.isStartingTask; }

  /** 生成并发布下一版单调递增的隐私安全 `task-state` 快照。 */
  publishTaskState(): DeviceTaskStateSnapshot | null {
    this.revision += 1;
    const runningEntry = this.activeAutoJsTask
      ? { request: this.activeAutoJsTask.request, enqueuedAt: this.activeAutoJsTask.enqueuedAt, startedAt: this.activeAutoJsTask.startedAt, launched: this.activeAutoJsTask.launched }
      : this.activeClientTask
        ? { request: this.activeClientTask.request, enqueuedAt: this.activeClientTask.enqueuedAt, startedAt: this.activeClientTask.startedAt, launched: true }
        : null;
    const snapshot = buildTaskStateSnapshot({
      deviceId: this.opts.deviceId, sessionId: this.sessionId, sessionStartedAt: this.sessionStartedAt,
      revision: this.revision, timestamp: this.now(), active: runningEntry,
      starting: runningEntry ? null : this.startingTask, queue: this.taskQueue,
    });
    if (Buffer.byteLength(JSON.stringify(snapshot), "utf8") > TASK_STATE_MAX_BYTES) {
      console.error("[TASK] Refused oversized task state snapshot");
      return null;
    }
    this.opts.onStateSnapshot(snapshot);
    return snapshot;
  }

  startStatePublishLoop(intervalMs = this.statePublishIntervalMs): void {
    this.stopStatePublishLoop();
    this.publishTaskState();
    this.stateTimer = setInterval(() => { this.publishTaskState(); }, intervalMs);
  }

  stopStatePublishLoop(): void {
    if (this.stateTimer) clearInterval(this.stateTimer);
    this.stateTimer = null;
  }

  submitTask(value: unknown): Promise<void> {
    this.taskIntakeChain = this.taskIntakeChain
      .then(() => this.enqueue(value))
      .catch((error) => console.error("[TASK] Failed to process queued task", error));
    return this.taskIntakeChain;
  }

  submitControl(value: unknown): Promise<void> {
    this.controlIntakeChain = this.controlIntakeChain
      .then(() => this.handleControl(value))
      .catch((error) => console.error("[TASK] Failed to process task control command", error));
    return this.controlIntakeChain;
  }

  private recordResult(request: DeviceTaskRequest, startedAt: number, status: TaskStatus, code: string, message: string, data: unknown = null): void {
    this.opts.resultSink.recordAndDispatch({ request, startedAt, status, code, message, data });
  }

  private markTaskStarting(request: DeviceTaskRequest, enqueuedAt: number): void {
    this.isStartingTask = true;
    this.startingTask = { request, enqueuedAt, startedAt: this.now() };
    this.publishTaskState();
  }

  private clearTaskStarting(taskId: string): void {
    if (this.startingTask?.request.taskId === taskId) this.startingTask = null;
    this.isStartingTask = false;
    this.publishTaskState();
  }

  private scheduleNextTask(): void {
    if (this.nextTaskDelayMs <= 0) this.processNextTask();
    else setTimeout(() => this.processNextTask(), this.nextTaskDelayMs);
  }

  private completeBeforeLaunch(request: DeviceTaskRequest, status: TaskStatus, code: string, message: string): void {
    this.recordResult(request, this.now(), status, code, message);
    this.queuedTaskIds.delete(request.taskId);
    this.clearTaskStarting(request.taskId);
    this.scheduleNextTask();
  }

  private async finishAutoJsTask(handle: AutoJsTaskHandle, notifyForceTerminated: boolean): Promise<void> {
    await handle.cleanup();
    this.queuedTaskIds.delete(handle.request.taskId);
    if (this.activeAutoJsTask === handle) {
      this.activeAutoJsTask = null;
      this.publishTaskState();
    }
    this.scheduleNextTask();
    if (notifyForceTerminated) this.opts.autoJsRunner.onForceTerminated?.();
  }

  /** 校验、去重并将收到的任务加入优先级队列，必要时触发抢占或满队列驱逐。 */
  async enqueue(value: unknown): Promise<void> {
    let request: DeviceTaskRequest;
    try {
      request = parseDeviceTaskRequest(value);
    } catch (error) {
      console.warn("[TASK] Rejected malformed v2 payload", error);
      return;
    }
    if (request.deviceId !== this.opts.deviceId) {
      this.recordResult(request, this.now(), "REJECTED", "DEVICE_MISMATCH", "Task targets another device");
      return;
    }
    if (this.deploymentBlockId) {
      this.recordResult(request, this.now(), "REJECTED", "DEPLOYMENT_DRAINING", `Device is draining for deployment ${this.deploymentBlockId}`, { deploymentId: this.deploymentBlockId });
      return;
    }
    if (this.queuedTaskIds.has(request.taskId)) {
      console.warn(`[TASK] Ignored duplicate task ${request.taskId}`);
      return;
    }
    if (this.taskQueue.length >= this.opts.queueLimit) {
      const evictionIndex = findHighPriorityEvictionIndex(this.taskQueue, request);
      if (evictionIndex < 0) {
        this.recordResult(request, this.now(), "REJECTED", "QUEUE_FULL", "Device task queue is full");
        return;
      }
      const [evicted] = this.taskQueue.splice(evictionIndex, 1);
      this.queuedTaskIds.delete(evicted.request.taskId);
      this.recordResult(evicted.request, this.now(), "CANCELLED", "QUEUE_EVICTED", `Queued task was replaced by high-priority task ${request.taskId}`, { replacedByTaskId: request.taskId });
    }
    this.queuedTaskIds.add(request.taskId);
    insertQueuedTask(this.taskQueue, { request, sequence: this.queueSequence++, enqueuedAt: this.now() });
    this.publishTaskState();
    if (this.activeAutoJsTask || this.activeClientTask) await this.preemptActiveTask(request);
    this.processNextTask();
  }

  /** 处理运维人员下发的任务取消控制指令。 */
  async handleControl(value: unknown): Promise<void> {
    let command;
    try {
      command = parseTaskControlCommand(value, this.now());
    } catch (error) {
      console.warn("[TASK] Ignored malformed task control command", error);
      return;
    }
    if (command.expiresAt <= this.now()) {
      console.warn("[TASK] Ignored expired task control command");
      return;
    }
    const queuedIndex = this.taskQueue.findIndex(({ request }) => request.taskId === command.taskId);
    if (queuedIndex >= 0) {
      const [queued] = this.taskQueue.splice(queuedIndex, 1);
      this.queuedTaskIds.delete(queued.request.taskId);
      this.recordResult(queued.request, this.now(), "CANCELLED", "OPERATOR_CANCELLED", "Task was cancelled before execution", { commandId: command.commandId, retrySafe: true });
      this.publishTaskState();
      return;
    }
    if (this.activeClientTask?.request.taskId === command.taskId) {
      this.activeClientTask.cancelReason = "OPERATOR_CANCELLED";
      this.activeClientTask.controlCommandId = command.commandId;
      this.activeClientTask.abort.abort();
      return;
    }
    const current = this.activeAutoJsTask;
    if (!current || !canCancelActiveTask(command.taskId, current.request.taskId, current.launched, current.isCleaningUp)) {
      this.publishTaskState();
      return;
    }
    current.pauseTimeout();
    if (!(await current.terminate(false, this.activeAutoJsTask?.request.taskId ?? null))) {
      if (this.activeAutoJsTask === current) current.resumeTimeout();
      return;
    }
    if (this.activeAutoJsTask !== current) return;
    const committed = current.sideEffectCommitted;
    this.recordResult(
      current.request,
      current.startedAt,
      "CANCELLED",
      committed ? "SIDE_EFFECT_OUTCOME_UNKNOWN" : "OPERATOR_CANCELLED",
      committed ? "Task was stopped after its external side effect may have been committed" : "Task was cancelled by an operator",
      { commandId: command.commandId, retrySafe: !committed },
    );
    await this.finishAutoJsTask(current, true);
  }

  private async preemptActiveTask(incoming: DeviceTaskRequest): Promise<void> {
    if (this.activeClientTask) {
      if (canPreemptRunning(incoming, this.activeClientTask.request, this.activeClientTask.sideEffectCommitted)) {
        this.activeClientTask.cancelReason = "PREEMPTED_BY_TASK";
        this.activeClientTask.preemptedByTaskId = incoming.taskId;
        this.activeClientTask.abort.abort();
      }
      return;
    }
    const current = this.activeAutoJsTask;
    if (!current || !current.launched || current.isCleaningUp) return;
    if (current.sideEffectCommitted && canPreemptRunning(incoming, current.request, false)) {
      console.warn(`[TASK] Deferred preemption of ${current.request.taskId}; task is past the commit boundary`);
      return;
    }
    if (!canPreemptRunning(incoming, current.request, current.sideEffectCommitted)) return;
    current.pauseTimeout();
    if (!(await current.terminate(true, this.activeAutoJsTask?.request.taskId ?? null))) {
      if (this.activeAutoJsTask === current) current.resumeTimeout();
      return;
    }
    if (this.activeAutoJsTask !== current) return;
    this.recordResult(current.request, current.startedAt, "CANCELLED", "PREEMPTED_BY_TASK", `Task was preempted by ${incoming.taskId}`, { preemptedByTaskId: incoming.taskId });
    await this.finishAutoJsTask(current, true);
  }

  blockForDeployment(deploymentId: string): void { this.deploymentBlockId = deploymentId; }

  unblockForDeployment(deploymentId: string): void {
    if (this.deploymentBlockId === deploymentId) {
      this.deploymentBlockId = null;
      this.processNextTask();
    }
  }

  cancelQueuedTasksForDeployment(deploymentId: string): void {
    while (this.taskQueue.length > 0) {
      const queued = this.taskQueue.shift();
      if (!queued) continue;
      this.queuedTaskIds.delete(queued.request.taskId);
      this.recordResult(queued.request, this.now(), "CANCELLED", "DEPLOYMENT_DRAINING", `Task was cancelled because deployment ${deploymentId} entered drain mode`, { deploymentId });
    }
    this.publishTaskState();
  }

  async forceStopActiveTaskForDeployment(deploymentId: string): Promise<boolean> {
    if (this.activeClientTask) {
      this.activeClientTask.cancelReason = "FORCED_BY_DEPLOYMENT";
      this.activeClientTask.deploymentId = deploymentId;
      this.activeClientTask.abort.abort();
    }
    for (let attempt = 0; (this.isStartingTask || this.activeClientTask) && !this.activeAutoJsTask && attempt < 40; attempt += 1) {
      await delay(this.forceStopPollIntervalMs);
    }
    const current = this.activeAutoJsTask;
    if (!current) {
      if (this.isStartingTask || this.activeClientTask) return false;
      return this.opts.autoJsRunner.resetForForcedDeployment();
    }
    current.pauseTimeout();
    if (!(await current.terminate(true, this.activeAutoJsTask?.request.taskId ?? null))) return false;
    if (this.activeAutoJsTask !== current) return this.activeAutoJsTask === null;
    this.recordResult(
      current.request,
      current.startedAt,
      "CANCELLED",
      current.sideEffectCommitted ? "SIDE_EFFECT_OUTCOME_UNKNOWN" : "FORCED_BY_DEPLOYMENT",
      `Task was stopped by forced deployment ${deploymentId}`,
      { deploymentId, retrySafe: !current.sideEffectCommitted },
    );
    await this.finishAutoJsTask(current, false);
    const clean = await this.opts.autoJsRunner.resetForForcedDeployment();
    return clean && this.activeAutoJsTask === null && this.activeClientTask === null;
  }

  /** 尝试出队并启动下一项任务。 */
  processNextTask(): void {
    if (!this.isIdle() || this.deploymentBlockId || this.isExecutionPaused()) return;
    const queued = this.taskQueue.shift();
    if (!queued) return;
    const { request, enqueuedAt } = queued;
    this.markTaskStarting(request, enqueuedAt);
    void this.executeTask(request, enqueuedAt).catch((error) => {
      this.completeBeforeLaunch(request, "FAILURE", "CLIENT_EXECUTOR_ERROR", error instanceof Error ? error.message : String(error));
    });
  }

  private async executeTask(request: DeviceTaskRequest, enqueuedAt: number): Promise<void> {
    const check = validateTaskBeforeExecution({
      request,
      allowedScriptIds: this.allowedScriptIds,
      maxParamsBytes: this.opts.maxParamsBytes,
      maxTaskTimeoutMs: this.opts.maxTaskTimeoutMs,
      registry: this.registry,
      networkRouting: this.opts.networkRouting,
      now: this.now,
    });
    if (!check.ok) {
      this.completeBeforeLaunch(request, check.status, check.code, check.message);
      return;
    }
    const { definition, startedAt, timeoutMs } = check;
    if (definition.kind === "client") {
      await runClientTaskLifecycle({
        request,
        enqueuedAt,
        startedAt,
        timeoutMs,
        opts: this.opts,
        scenarioPort: this.scenarioPort,
        setActiveClientTask: (next, expected) => {
          if (!expected || this.activeClientTask === expected) this.activeClientTask = next;
        },
        clearStarting: (taskId) => this.clearTaskStarting(taskId),
        completeBeforeLaunch: (req, status, code, msg) => this.completeBeforeLaunch(req, status, code, msg),
        finishClientTask: (taskId, startTs, outcome, wasStillStarting) => {
          this.recordResult(request, startTs, outcome.status, outcome.code, outcome.message, outcome.data);
          this.queuedTaskIds.delete(taskId);
          if (wasStillStarting) this.clearTaskStarting(taskId);
          else this.publishTaskState();
          this.scheduleNextTask();
        },
      });
      return;
    }
    await this.executeAutoJsTask(definition, request, enqueuedAt, startedAt, timeoutMs);
  }

  private async executeAutoJsTask(
    definition: RegisteredTaskScript,
    request: DeviceTaskRequest,
    enqueuedAt: number,
    startedAt: number,
    timeoutMs: number,
  ): Promise<void> {
    let handle: AutoJsTaskHandle;
    try {
      const scriptBody = this.registry.readAutoJsScript(definition);
      handle = await this.opts.autoJsRunner.prepareTask({
        request,
        enqueuedAt,
        startedAt,
        deadlineAt: startedAt + timeoutMs,
        scriptBody,
        getActiveTaskId: () => this.activeAutoJsTask?.request.taskId ?? null,
        onResult: async (res) => {
          if (this.activeAutoJsTask !== handle) return;
          this.recordResult(request, startedAt, res.status, res.code, res.message, res.data);
          await this.finishAutoJsTask(handle, false);
        },
        onTimedOut: async (timedOut) => {
          if (this.activeAutoJsTask !== timedOut) return;
          const committed = timedOut.sideEffectCommitted;
          this.recordResult(
            request,
            startedAt,
            "TIMEOUT",
            committed ? "SIDE_EFFECT_OUTCOME_UNKNOWN" : "TASK_TIMEOUT",
            committed
              ? "Task crossed the commit boundary before timing out; inspect outcome before retrying"
              : `Script exceeded ${Math.max(0, timedOut.deadlineAt - startedAt)}ms and was terminated`,
            committed ? { phase: timedOut.checkpointPhase || "COMMITTING", retrySafe: false } : null,
          );
          await this.finishAutoJsTask(timedOut, true);
        },
      });
    } catch (error) {
      this.completeBeforeLaunch(request, "REJECTED", "SCRIPT_PREPARE_FAILED", error instanceof Error ? error.message : String(error));
      return;
    }

    this.activeAutoJsTask = handle;
    this.clearTaskStarting(request.taskId);

    try {
      const launched = await handle.launch();
      if (!launched || this.activeAutoJsTask !== handle || handle.isCleaningUp) return;
      this.publishTaskState();
      console.log(`[TASK] Started ${request.taskId} ${request.scriptId} timeout=${timeoutMs}ms`);
      const queuedPreemptor = this.taskQueue.find((queued) => canPreemptRunning(queued.request, request));
      if (queuedPreemptor) await this.preemptActiveTask(queuedPreemptor.request);
    } catch (error) {
      this.recordResult(request, startedAt, "FAILURE", "AUTOJS_LAUNCH_FAILED", error instanceof Error ? error.message : String(error));
      await this.finishAutoJsTask(handle, false);
    }
  }
}
