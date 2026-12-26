import { isCommittedCheckpoint, type AutoJsRunnerPort } from "./autojs-engine.js";
import type { RecordTaskResultInput } from "./outbox-dispatcher.js";
import { isRecord, type DeviceTaskRequest, type DeviceTaskResult, type TaskStatus } from "./protocol.js";
import {
  executeActiveScenarioClientTask,
  getActiveScenarioScript,
  type LoadedScenarioScript,
  type ScenarioClientTaskContext,
  type ScenarioScriptExecutionResult,
} from "./scenario-bundle-loader.js";
import {
  getRegisteredScript,
  readRegisteredScript,
  validateRegisteredTaskParams,
  type RegisteredTaskScript,
} from "./task-registry.js";
import type { DeviceTaskStateSnapshot } from "./task-state.js";
import type { TaskMediaSession } from "./task-media.js";

/** 任务终态记录窄端口（由 `TaskResultOutboxDispatcher` 实现）。 */
export interface TaskResultSinkPort {
  recordAndDispatch(input: RecordTaskResultInput): DeviceTaskResult;
}

/** 可信脚本注册表窄端口。 */
export interface TaskRegistryPort {
  getScript(scriptId: string): RegisteredTaskScript | undefined;
  validateParams(scriptId: string, params: Record<string, unknown>, taskTimeoutMs?: number): string | null;
  readAutoJsScript(definition: RegisteredTaskScript): string;
}

/** 动态场景包客户端脚本分发窄端口。 */
export interface ScenarioExecutionPort {
  getActiveScript(scriptId: string): LoadedScenarioScript | undefined;
  executeClientTask(scriptId: string, ctx: ScenarioClientTaskContext): Promise<ScenarioScriptExecutionResult>;
}

/** 持久网络分流控制窄端口。 */
export interface NetworkRoutingTaskPort {
  isActive(): boolean;
  apply(params: Record<string, unknown>): Promise<ScenarioScriptExecutionResult>;
  disable(params: Record<string, unknown>): Promise<ScenarioScriptExecutionResult>;
}

/** `TaskOrchestrator` 构造参数。 */
export interface TaskOrchestratorOptions {
  deviceId: string;
  allowedScriptIds: readonly string[];
  maxParamsBytes: number;
  maxTaskTimeoutMs: number;
  queueLimit: number;
  stateDirectory: string;
  sharedStateDirectory: string;
  rawConfig: Readonly<Record<string, unknown>>;
  resultSink: TaskResultSinkPort;
  autoJsRunner: AutoJsRunnerPort;
  onStateSnapshot: (snapshot: DeviceTaskStateSnapshot) => void;
  claimScenarioTask?: (request: DeviceTaskRequest) => boolean;
  openMedia?: (request: DeviceTaskRequest, sessionId: string, signal: AbortSignal) => TaskMediaSession | undefined;
  registry?: TaskRegistryPort;
  scenarioPort?: ScenarioExecutionPort;
  networkRouting?: NetworkRoutingTaskPort;
  isExecutionPaused?: () => boolean;
  /** 由本机指定唯一可相互抢占的设备操作组；缺省禁止 IMMEDIATE 中断任务。 */
  isExclusiveTask?: (scriptId: string) => boolean;
  /** 等待被抢占任务退出并清理的上限；超时只拒绝新任务，不释放旧任务。 */
  preemptionTimeoutMs?: number;
  sessionId?: string;
  sessionStartedAt?: number;
  statePublishIntervalMs?: number;
  nextTaskDelayMs?: number;
  forceStopPollIntervalMs?: number;
  now?: () => number;
}

export const DEFAULT_REGISTRY_PORT: TaskRegistryPort = {
  getScript: getRegisteredScript,
  validateParams: validateRegisteredTaskParams,
  readAutoJsScript: readRegisteredScript,
};

export const DEFAULT_SCENARIO_PORT: ScenarioExecutionPort = {
  getActiveScript: getActiveScenarioScript,
  executeClientTask: executeActiveScenarioClientTask,
};

/** 运行中的 `kind: "client"` 任务可变状态。 */
export interface ActiveClientTaskState {
  request: DeviceTaskRequest;
  enqueuedAt: number;
  startedAt: number;
  deadlineAt: number;
  cancellable: boolean;
  isCleaningUp: boolean;
  sideEffectMayHaveOccurred?: boolean;
  sideEffectCommitted: boolean;
  checkpointPhase: string;
  abort: AbortController;
  cancelReason?: "OPERATOR_CANCELLED" | "PREEMPTED_BY_TASK" | "TASK_TIMEOUT" | "FORCED_BY_DEPLOYMENT";
  preemptedByTaskId?: string;
  interruptionConfirmed?: boolean;
  controlCommandId?: string;
  deploymentId?: string;
}

/** 任务执行前协议与安全策略预检结果。 */
export type PreExecutionCheckResult =
  | { ok: true; definition: RegisteredTaskScript; startedAt: number; timeoutMs: number }
  | { ok: false; status: "REJECTED" | "TIMEOUT"; code: string; message: string };

/** 对已出队任务执行白名单、版本、过期、参数字节上限、Schema 与网络分流冲突预检。 */
export function validateTaskBeforeExecution(input: {
  request: DeviceTaskRequest;
  allowedScriptIds: ReadonlySet<string>;
  maxParamsBytes: number;
  maxTaskTimeoutMs: number;
  registry: TaskRegistryPort;
  networkRouting?: NetworkRoutingTaskPort;
  now: () => number;
}): PreExecutionCheckResult {
  const { request, allowedScriptIds, maxParamsBytes, maxTaskTimeoutMs, registry, networkRouting, now } = input;
  const definition = registry.getScript(request.scriptId);
  if (!definition || !allowedScriptIds.has(request.scriptId)) {
    return { ok: false, status: "REJECTED", code: "SCRIPT_NOT_ALLOWED", message: `Script is not allowed: ${request.scriptId}` };
  }
  if (request.scriptVersion && request.scriptVersion !== definition.version) {
    return { ok: false, status: "REJECTED", code: "SCRIPT_VERSION_MISMATCH", message: "Requested script version is not installed" };
  }
  const currentNow = now();
  if (request.expiresAt <= currentNow) {
    return { ok: false, status: "TIMEOUT", code: "TASK_EXPIRED", message: "Task expired before execution" };
  }
  if (Buffer.byteLength(JSON.stringify(request.params), "utf8") > maxParamsBytes) {
    return { ok: false, status: "REJECTED", code: "PARAMS_TOO_LARGE", message: `Task params exceed ${maxParamsBytes} bytes` };
  }
  const remainingTaskMs = Math.min(request.timeoutMs, request.expiresAt - currentNow);
  const paramsError = registry.validateParams(request.scriptId, request.params, remainingTaskMs);
  if (paramsError) {
    return { ok: false, status: "REJECTED", code: "INVALID_PARAMS", message: paramsError };
  }
  if (request.scriptId === "device.network.switch" && networkRouting?.isActive()) {
    return {
      ok: false,
      status: "REJECTED",
      code: "NETWORK_ROUTING_ACTIVE",
      message: "Disable persistent network routing before using device.network.switch",
    };
  }
  const startedAt = now();
  const timeoutMs = Math.max(
    1000,
    Math.min(request.timeoutMs || definition.defaultTimeoutMs, definition.maxTimeoutMs, maxTaskTimeoutMs, request.expiresAt - startedAt),
  );
  return { ok: true, definition, startedAt, timeoutMs };
}

/**
 * 按中断原因生成终态，只透传通用副作用风险标记，不复制场景的业务字段。
 * @param clientState 任务生命周期状态。
 * @param timeoutMs 任务执行时限。
 * @param result 场景原始终态。
 * @returns 供结果发件箱记录的终态。
 */
export function resolveClientTaskOutcome(
  clientState: ActiveClientTaskState,
  timeoutMs: number,
  result: ScenarioScriptExecutionResult,
): { status: TaskStatus; code: string; message: string; data: unknown } {
  const committed = clientState.sideEffectCommitted;
  const reported = isRecord(result.data) ? result.data.sideEffectMayHaveOccurred : undefined;
  if (typeof reported === "boolean") clientState.sideEffectMayHaveOccurred ||= reported;
  const { sideEffectMayHaveOccurred } = clientState;
  const uncertain = sideEffectMayHaveOccurred === undefined ? {} : { sideEffectMayHaveOccurred };
  const retrySafe = !committed && !sideEffectMayHaveOccurred;
  switch (clientState.cancelReason) {
    case "TASK_TIMEOUT":
      return {
        status: "TIMEOUT",
        code: committed ? "SIDE_EFFECT_OUTCOME_UNKNOWN" : "TASK_TIMEOUT",
        message: `Scenario task exceeded ${timeoutMs}ms`,
        data: result.data,
      };
    case "PREEMPTED_BY_TASK":
      clientState.interruptionConfirmed = result.status === "CANCELLED" || result.status === "SUCCESS";
      return {
        status: "CANCELLED",
        code: committed ? "SIDE_EFFECT_OUTCOME_UNKNOWN" : "PREEMPTED_BY_TASK",
        message: `Task was preempted by ${clientState.preemptedByTaskId || "incoming task"}`,
        data: { preemptedByTaskId: clientState.preemptedByTaskId, retrySafe, ...uncertain },
      };
    case "FORCED_BY_DEPLOYMENT":
      return {
        status: "CANCELLED",
        code: committed ? "SIDE_EFFECT_OUTCOME_UNKNOWN" : "FORCED_BY_DEPLOYMENT",
        message: `Task was stopped by forced deployment ${clientState.deploymentId || ""}`.trim(),
        data: { deploymentId: clientState.deploymentId, retrySafe, ...uncertain },
      };
    case "OPERATOR_CANCELLED":
      return {
        status: "CANCELLED",
        code: committed ? "SIDE_EFFECT_OUTCOME_UNKNOWN" : "OPERATOR_CANCELLED",
        message: "Task was cancelled by an operator",
        data: { commandId: clientState.controlCommandId, retrySafe, ...uncertain },
      };
    default:
      return result;
  }
}

/**
 * 执行客户端场景，向场景及子脚本传递同一个实时取消信号。
 * @param input 场景端口、运行上下文与生命周期状态。
 * @returns 已按中断原因归一化的结果。
 */
export async function invokeScenarioClientTask(input: {
  media?: TaskMediaSession;
  deviceId: string;
  stateDirectory: string;
  sharedStateDirectory: string;
  rawConfig: Readonly<Record<string, unknown>>;
  timeoutMs: number;
  scenarioScript: LoadedScenarioScript;
  clientState: ActiveClientTaskState;
  scenarioPort: ScenarioExecutionPort;
  autoJsRunner: AutoJsRunnerPort;
}): Promise<{ status: TaskStatus; code: string; message: string; data: unknown }> {
  const { clientState, scenarioScript, timeoutMs, scenarioPort, autoJsRunner } = input;
  const { request, abort } = clientState;
  const media = input.media;
  let failed = true;
  try {
    abort.signal.throwIfAborted();
    const result = await scenarioPort.executeClientTask(request.scriptId, {
      ...(media ? { media: {
        register: source => media.register(source),
        finish: interrupted => media.finish(interrupted),
      } } : {}),
      taskId: request.taskId,
      deviceId: input.deviceId,
      scriptId: request.scriptId,
      traceId: request.traceId,
      params: request.params,
      timeoutMs,
      stateDirectory: input.stateDirectory,
      sharedStateDirectory: input.sharedStateDirectory,
      bundleDirectory: scenarioScript.bundleDirectory,
      config: input.rawConfig,
      signal: abort.signal,
      reportCheckpoint: (cp) => {
        media?.checkpoint(cp.phase);
        if (typeof cp.phase === "string") clientState.checkpointPhase = cp.phase;
        if (typeof cp.sideEffectMayHaveOccurred === "boolean") {
          clientState.sideEffectMayHaveOccurred ||= cp.sideEffectMayHaveOccurred;
        }
        if (isCommittedCheckpoint(cp as Record<string, unknown>)) {
          clientState.sideEffectCommitted = true;
        }
      },
      runAutoJsScript: (runOptions) =>
        autoJsRunner.runSubScript({
          scenario: scenarioScript,
          request,
          parentDeadlineAt: clientState.deadlineAt,
          signal: abort.signal,
          getCancelReason: () => clientState.cancelReason,
          runOptions,
          onCheckpointState: (update) => {
            media?.checkpoint(update.phase);
            clientState.checkpointPhase = update.phase;
            if (update.sideEffectCommitted) clientState.sideEffectCommitted = true;
          },
        }),
    });
    const resolved = resolveClientTaskOutcome(clientState, timeoutMs, result);
    failed = resolved.status !== "SUCCESS";
    return resolved;
  } catch (error) {
    const aborted = abort.signal.aborted &&
      (error === abort.signal.reason || (error instanceof Error && error.name === "AbortError"));
    const rawMessage = error instanceof Error ? error.message : String(error);
    const extractedCode = rawMessage.split(":", 1)[0] || "";
    const code = /^[A-Z0-9_]{3,80}$/.test(extractedCode) ? extractedCode : "SCENARIO_EXECUTION_FAILED";
    return resolveClientTaskOutcome(clientState, timeoutMs, {
      status: aborted ? "CANCELLED" : "FAILURE", code, message: rawMessage, data: null,
    });
  } finally {
    clientState.isCleaningUp = true;
    await media?.finish(failed);
  }
}

/**
 * 执行客户端任务，直到场景退出并完成输入法恢复后才释放运行位。
 * @param input 任务、运行端口和调度状态回调。
 * @returns 清理和终态通知完成后兑现的 Promise。
 */
export async function runClientTaskLifecycle(input: {
  sessionId: string;
  request: DeviceTaskRequest;
  enqueuedAt: number;
  startedAt: number;
  timeoutMs: number;
  opts: TaskOrchestratorOptions;
  scenarioPort: ScenarioExecutionPort;
  setActiveClientTask: (next: ActiveClientTaskState | null, expected?: ActiveClientTaskState) => void;
  clearStarting: (taskId: string) => void;
  completeBeforeLaunch: (request: DeviceTaskRequest, status: TaskStatus, code: string, message: string) => void;
  finishClientTask: (
    taskId: string,
    startedAt: number,
    outcome: { status: TaskStatus; code: string; message: string; data: unknown },
    wasStillStarting?: boolean,
  ) => void;
}): Promise<void> {
  const { request, enqueuedAt, startedAt, timeoutMs, opts, scenarioPort } = input;
  if (request.scriptId === "device.network.routing.apply" || request.scriptId === "device.network.routing.disable") {
    if (!opts.networkRouting) {
      input.completeBeforeLaunch(request, "REJECTED", "SCRIPT_NOT_ALLOWED", "Network routing manager is unavailable");
      return;
    }
    const res =
      request.scriptId === "device.network.routing.apply"
        ? await opts.networkRouting.apply(request.params)
        : await opts.networkRouting.disable(request.params);
    input.finishClientTask(request.taskId, startedAt, res, true);
    return;
  }
  const scenarioScript = scenarioPort.getActiveScript(request.scriptId);
  if (!scenarioScript) {
    input.completeBeforeLaunch(request, "REJECTED", "SCRIPT_NOT_ALLOWED", `Scenario script is not active: ${request.scriptId}`);
    return;
  }
  const clientState: ActiveClientTaskState = {
    request,
    enqueuedAt,
    startedAt,
    deadlineAt: startedAt + timeoutMs,
    cancellable: scenarioScript.definition.cancellable !== false,
    isCleaningUp: false,
    sideEffectCommitted: false,
    checkpointPhase: "",
    abort: new AbortController(),
  };
  input.setActiveClientTask(clientState);
  input.clearStarting(request.taskId);
  const timeoutHandle = setTimeout(() => {
    if (!clientState.cancelReason) {
      clientState.cancelReason = "TASK_TIMEOUT";
      clientState.abort.abort();
    }
  }, timeoutMs);

  let outcome: { status: TaskStatus; code: string; message: string; data: unknown };
  try {
    outcome = await invokeScenarioClientTask({
      media: request.scenario ? opts.openMedia?.(request, input.sessionId, clientState.abort.signal) : undefined,
      deviceId: opts.deviceId,
      stateDirectory: opts.stateDirectory,
      sharedStateDirectory: opts.sharedStateDirectory,
      rawConfig: opts.rawConfig,
      timeoutMs,
      scenarioScript,
      clientState,
      scenarioPort,
      autoJsRunner: opts.autoJsRunner,
    });
  } finally {
    clearTimeout(timeoutHandle);
    await opts.autoJsRunner.restoreImeAfterClientTask();
    input.setActiveClientTask(null, clientState);
  }
  input.finishClientTask(request.taskId, startedAt, outcome);
}
