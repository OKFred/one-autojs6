import crypto from "node:crypto";
import { matchesScenarioDispatch } from "@this-time-tech/rpa-mobile-protocol";

import type { AutoJsTaskHandle } from "./autojs-runner.js";
import { parseDeviceTaskRequest, type DeviceTaskRequest, type TaskStatus } from "./protocol.js";
import {
  DEFAULT_REGISTRY_PORT, DEFAULT_SCENARIO_PORT, runClientTaskLifecycle, validateTaskBeforeExecution,
  type ActiveClientTaskState, type NetworkRoutingTaskPort, type PreExecutionCheckResult, type ScenarioExecutionPort,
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
 * 封装显式调度和旧优先级队列、抢占与满队列高优驱逐、任务取消、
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
  private readonly localRequests = new WeakSet<DeviceTaskRequest>();
  /** 终态和拒绝不解除防重放保护；只保留有效期内的调度请求 ID。 */
  private readonly admissionExpiries = new Map<string, number>();
  private pendingPreemption: {
    target: ActiveClientTaskState;
    incoming: DeviceTaskRequest;
    deadlineAt: number;
    timer: NodeJS.Timeout;
  } | null = null;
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

  /**
   * 获取占有执行位的任务，启动和清理阶段也视为非空闲。
   * @returns 不包含业务参数的标识副本，空闲时为 null。
   */
  currentTask(): { taskId: string; scriptId: string } | null {
    const task = this.activeAutoJsTask ?? this.activeClientTask ?? this.startingTask;
    return task ? { taskId: task.request.taskId, scriptId: task.request.scriptId } : null;
  }

  /**
   * 检查等待队列，不把正在执行或清理的任务计入。
   * @param taskId 要查询的任务标识。
   * @returns 任务是否仍在等待执行。
   */
  isQueued(taskId: string): boolean {
    return this.taskQueue.some(({ request }) => request.taskId === taskId);
  }

  /**
   * 统计尚未占用执行位的任务。
   * @returns 当前等待数。
   */
  queuedCount(): number {
    return this.taskQueue.length;
  }

  /**
   * 发布下一版隐私安全的任务状态。
   * @returns 已发布的快照，超过字节限制时为 null。
   */
  publishTaskState(): DeviceTaskStateSnapshot | null {
    this.revision += 1;
    const runningEntry = this.activeAutoJsTask
      ? { request: this.activeAutoJsTask.request, enqueuedAt: this.activeAutoJsTask.enqueuedAt, startedAt: this.activeAutoJsTask.startedAt, launched: this.activeAutoJsTask.launched }
      : this.activeClientTask
        ? {
            request: this.activeClientTask.request, enqueuedAt: this.activeClientTask.enqueuedAt,
            startedAt: this.activeClientTask.startedAt, launched: true,
            cancellable: this.activeClientTask.cancellable && !this.activeClientTask.isCleaningUp && !this.activeClientTask.cancelReason,
          }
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

  /**
   * 串行接收本地和远程的任务请求。
   * @param value 未归一化的协议载荷。
   * @param origin 仅由本机受信任入口指定，禁止从消息读取。
   * @returns 准入处理完成的 Promise，不等待任务执行。
   */
  submitTask(value: unknown, origin: "remote" | "local" = "remote"): Promise<void> {
    this.taskIntakeChain = this.taskIntakeChain
      .then(() => this.enqueue(value, origin))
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

  /**
   * 对显式调度和抢占请求做跨终态去重，避免重投在另一运行任务上生效。
   * @param request 已校验设备的请求。
   * @returns 是否为重复请求。
   */
  private isDuplicate(request: DeviceTaskRequest): boolean {
    const now = this.now();
    for (const [taskId, expiresAt] of this.admissionExpiries) {
      if (expiresAt <= now) this.admissionExpiries.delete(taskId);
    }
    if (this.queuedTaskIds.has(request.taskId) || this.admissionExpiries.has(request.taskId)) return true;
    if ((request.scenario || request.mode || request.preemptRunning) && request.expiresAt > now) {
      this.admissionExpiries.set(request.taskId, request.expiresAt);
    }
    return false;
  }

  /**
   * 校验、去重并入队；显式抢占的准入、预留位置和发出取消信号之间没有异步间隙。
   * @param value 原始 v2 设备任务。
   * @param origin 进程内调用者身份，不接受外部声明。
   * @returns 入队或拒绝处理完成的 Promise。
   */
  async enqueue(value: unknown, origin: "remote" | "local" = "remote"): Promise<void> {
    let request: DeviceTaskRequest;
    try {
      request = parseDeviceTaskRequest(value);
    } catch (error) {
      console.warn("[TASK] Rejected malformed v2 payload", error);
      return;
    }
    if (origin === "local") this.localRequests.add(request);
    if (request.deviceId !== this.opts.deviceId) {
      this.recordResult(request, this.now(), "REJECTED", "DEVICE_MISMATCH", "Task targets another device");
      return;
    }
    if (this.isDuplicate(request)) {
      console.warn(`[TASK] Ignored duplicate task ${request.taskId}`);
      return;
    }
    if (this.deploymentBlockId) {
      this.recordResult(request, this.now(), "REJECTED", "DEPLOYMENT_DRAINING", `Device is draining for deployment ${this.deploymentBlockId}`, { deploymentId: this.deploymentBlockId });
      return;
    }
    if (request.expectedRunningTaskId !== undefined &&
        request.expectedRunningTaskId !== (this.currentTask()?.taskId ?? "idle")) {
      this.recordResult(request, this.now(), "REJECTED", "RUNNING_TASK_CHANGED", "Running task no longer matches the expected task");
      return;
    }
    let target: ActiveClientTaskState | null = null;
    if (request.mode || request.preemptRunning || request.scenario ||
        (origin === "remote" && this.registry.getScript(request.scriptId)?.source === "scenario")) {
      const check = this.validateTask(request);
      if (!check.ok) {
        this.recordResult(request, this.now(), check.status, check.code, check.message);
        return;
      }
      if (request.mode === "IMMEDIATE") {
        if (this.isExecutionPaused() || this.taskQueue[0]?.request.mode === "IMMEDIATE") {
          this.recordResult(request, this.now(), "REJECTED", "IMMEDIATE_UNAVAILABLE", "Device is paused or the next slot is reserved");
          return;
        }
        if (!this.isIdle()) {
          target = this.activeClientTask;
          if (!target || !this.canInterruptClient(target, check.definition)) {
            this.recordResult(request, this.now(), "REJECTED", "TASK_NOT_PREEMPTIBLE", "Current task cannot be interrupted by this request");
            return;
          }
        }
      }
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
    const enqueuedAt = this.now();
    if (request.mode === "IMMEDIATE" && request.expiresAt <= enqueuedAt) {
      this.recordResult(request, enqueuedAt, "TIMEOUT", "TASK_EXPIRED", "Task expired before admission");
      return;
    }
    if (request.scenario && this.opts.claimScenarioTask) {
      try {
        if (!this.opts.claimScenarioTask(request)) return;
      } catch {
        this.recordResult(request, enqueuedAt, "REJECTED", "TASK_LEDGER_UNAVAILABLE", "Unable to guard against duplicate execution");
        return;
      }
    }
    this.queuedTaskIds.add(request.taskId);
    insertQueuedTask(this.taskQueue, { request, sequence: this.queueSequence++, enqueuedAt });
    if (target) this.interruptClient(target, request, enqueuedAt);
    this.publishTaskState();
    if (request.preemptRunning && (this.activeAutoJsTask || this.activeClientTask)) await this.preemptActiveTask(request);
    this.processNextTask();
  }

  /**
   * 只允许同一个本机操作组内的场景客户端相互抢占。
   * @param target 当前占用执行位的实例。
   * @param incoming 已通过白名单和参数校验的脚本。
   * @returns 当前是否能向该实例发出中止信号。
   */
  private canInterruptClient(target: ActiveClientTaskState, incoming: RegisteredTaskScript): boolean {
    const { isExclusiveTask } = this.opts;
    return incoming.kind === "client" && !!isExclusiveTask &&
      isExclusiveTask(incoming.scriptId) && isExclusiveTask(target.request.scriptId) &&
      this.scenarioPort.getActiveScript(incoming.scriptId)?.definition.kind === "client" &&
      target.cancellable && !target.isCleaningUp && !target.cancelReason &&
      !target.abort.signal.aborted && !target.sideEffectCommitted && target.deadlineAt > this.now();
  }

  /**
   * 锁定被抢占实例；信号只请求退出，清理完成前仍由旧任务占用执行位。
   * @param target 通过校验的运行实例。
   * @param incoming 已预留下一执行位的任务。
   * @param now 本机入队时间。
   * @returns 无返回值。
   */
  private interruptClient(target: ActiveClientTaskState, incoming: DeviceTaskRequest, now: number): void {
    const deadlineAt = Math.min(now + (this.opts.preemptionTimeoutMs ?? 10_000), target.deadlineAt, incoming.expiresAt);
    this.pendingPreemption = {
      target, incoming, deadlineAt,
      timer: setTimeout(() => this.settlePreemption(target, "PREEMPTION_TIMEOUT"), deadlineAt - now),
    };
    target.cancelReason = "PREEMPTED_BY_TASK";
    target.preemptedByTaskId = incoming.taskId;
    target.abort.abort();
  }

  /**
   * 仅在原实例安全退出后兑现预留位；超时或失败只移除此次抢占请求。
   * @param target 本次退出或超时对应的实例。
   * @param failure 退出前已知的失败原因。
   * @returns 无返回值。
   */
  private settlePreemption(target: ActiveClientTaskState, failure?: string): void {
    const pending = this.pendingPreemption;
    if (!pending || pending.target !== target) return;
    clearTimeout(pending.timer);
    this.pendingPreemption = null;
    const index = this.taskQueue.findIndex(({ request }) => request === pending.incoming);
    if (index < 0) return;
    const now = this.now();
    if (now >= pending.deadlineAt) failure = "PREEMPTION_TIMEOUT";
    if (!failure && (this.activeClientTask !== target || target.sideEffectCommitted ||
        target.cancelReason !== "PREEMPTED_BY_TASK" || !target.interruptionConfirmed)) {
      failure = "PREEMPTION_FAILED";
    }
    if (!failure) return;
    this.taskQueue.splice(index, 1);
    this.queuedTaskIds.delete(pending.incoming.taskId);
    this.recordResult(pending.incoming, now, "REJECTED", failure, "Could not confirm safe task interruption in time");
    this.publishTaskState();
  }

  /**
   * 处理运维人员下发的任务取消控制指令。
   * @param value 未解析的控制命令。
   * @returns 控制命令处理完成的 Promise。
   */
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
      if (this.activeClientTask.cancelReason || this.activeClientTask.isCleaningUp || !this.activeClientTask.cancellable) return;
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

  /**
   * 执行旧协议的优先级抢占，不能覆盖已有中止原因。
   * @param incoming 旧协议任务。
   * @returns 抢占处理结束的 Promise。
   */
  private async preemptActiveTask(incoming: DeviceTaskRequest): Promise<void> {
    const currentRequest = this.activeClientTask?.request ?? this.activeAutoJsTask?.request;
    if (!currentRequest || incoming.expiresAt <= this.now()) return;
    const isExclusive = this.opts.isExclusiveTask;
    if (isExclusive?.(currentRequest.scriptId) || isExclusive?.(incoming.scriptId)) {
      const definition = this.registry.getScript(incoming.scriptId);
      if (!this.activeClientTask || !definition || !this.canInterruptClient(this.activeClientTask, definition)) return;
    }
    if (this.activeClientTask) {
      if (this.activeClientTask.cancelReason || this.activeClientTask.isCleaningUp || !this.activeClientTask.cancellable) return;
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
      const active = this.activeClientTask;
      if (active?.request === request && active.isCleaningUp) {
        this.settlePreemption(active, "PREEMPTION_FAILED");
        const { sideEffectMayHaveOccurred } = active;
        this.recordResult(request, active.startedAt, "FAILURE", "CLIENT_CLEANUP_FAILED",
          "Client cleanup failed; execution remains blocked", {
            retrySafe: false,
            ...(sideEffectMayHaveOccurred === undefined ? {} : { sideEffectMayHaveOccurred }),
          });
        this.publishTaskState();
        return;
      }
      this.completeBeforeLaunch(request, "FAILURE", "CLIENT_EXECUTOR_ERROR", error instanceof Error ? error.message : String(error));
    });
  }

  /**
   * 准入与实际出队共享预检，避免排队后权限、版本或有效期发生变化。
   * @param request 解析后的任务请求。
   * @returns 可执行的脚本定义与时限，或拒绝原因。
   */
  private validateTask(request: DeviceTaskRequest): PreExecutionCheckResult {
    const local = this.localRequests.has(request);
    if (!local && (request.scenario || this.registry.getScript(request.scriptId)?.source === "scenario")) {
      const active = this.scenarioPort.getActiveScript(request.scriptId);
      if (!active?.binding || !matchesScenarioDispatch(active.definition, active.binding, request)) {
        return { ok: false, status: "REJECTED", code: "SCENARIO_BINDING_MISMATCH",
          message: "Remote scenario is not enabled or does not match the active bundle" };
      }
    }
    return validateTaskBeforeExecution({
      request,
      allowedScriptIds: this.allowedScriptIds,
      maxParamsBytes: this.opts.maxParamsBytes,
      maxTaskTimeoutMs: this.opts.maxTaskTimeoutMs,
      registry: this.registry,
      networkRouting: this.opts.networkRouting,
      now: this.now,
    });
  }

  /**
   * 重新校验并启动已占用执行位的任务。
   * @param request 已出队的任务。
   * @param enqueuedAt 本机收到任务的时间。
   * @returns 启动或客户端任务结束后的 Promise。
   */
  private async executeTask(request: DeviceTaskRequest, enqueuedAt: number): Promise<void> {
    const check = this.validateTask(request);
    if (!check.ok) {
      this.completeBeforeLaunch(request, check.status, check.code, check.message);
      return;
    }
    const { definition, startedAt, timeoutMs } = check;
    if (definition.kind === "client") {
      await runClientTaskLifecycle({
        sessionId: this.sessionId,
        request,
        enqueuedAt,
        startedAt,
        timeoutMs,
        opts: this.opts,
        scenarioPort: this.scenarioPort,
        setActiveClientTask: (next, expected) => {
          if (expected) this.settlePreemption(expected);
          if (next && definition.cancellable === false) next.cancellable = false;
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
