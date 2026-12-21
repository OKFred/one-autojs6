import { isCommittedCheckpoint, type AutoJsRunnerPort } from "./autojs-engine.js";
import type { RecordTaskResultInput } from "./outbox-dispatcher.js";
import type { DeviceTaskRequest, DeviceTaskResult, TaskStatus } from "./protocol.js";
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
  registry?: TaskRegistryPort;
  scenarioPort?: ScenarioExecutionPort;
  networkRouting?: NetworkRoutingTaskPort;
  isExecutionPaused?: () => boolean;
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
  sideEffectCommitted: boolean;
  checkpointPhase: string;
  abort: AbortController;
  cancelReason?: "OPERATOR_CANCELLED" | "PREEMPTED_BY_TASK" | "TASK_TIMEOUT" | "FORCED_BY_DEPLOYMENT";
  preemptedByTaskId?: string;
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

/** 将 `kind: "client"` 场景任务正常返回值或中断原因映射为标准终态三元组。 */
export function resolveClientTaskOutcome(
  clientState: ActiveClientTaskState,
  timeoutMs: number,
  result: ScenarioScriptExecutionResult,
): { status: TaskStatus; code: string; message: string; data: unknown } {
  const committed = clientState.sideEffectCommitted;
  switch (clientState.cancelReason) {
    case "TASK_TIMEOUT":
      return {
        status: "TIMEOUT",
        code: committed ? "SIDE_EFFECT_OUTCOME_UNKNOWN" : "TASK_TIMEOUT",
        message: `Scenario task exceeded ${timeoutMs}ms`,
        data: result.data,
      };
    case "PREEMPTED_BY_TASK":
      return {
        status: "CANCELLED",
        code: "PREEMPTED_BY_TASK",
        message: `Task was preempted by ${clientState.preemptedByTaskId || "incoming task"}`,
        data: { preemptedByTaskId: clientState.preemptedByTaskId },
      };
    case "FORCED_BY_DEPLOYMENT":
      return {
        status: "CANCELLED",
        code: committed ? "SIDE_EFFECT_OUTCOME_UNKNOWN" : "FORCED_BY_DEPLOYMENT",
        message: `Task was stopped by forced deployment ${clientState.deploymentId || ""}`.trim(),
        data: { deploymentId: clientState.deploymentId, retrySafe: !committed },
      };
    case "OPERATOR_CANCELLED":
      return {
        status: "CANCELLED",
        code: committed ? "SIDE_EFFECT_OUTCOME_UNKNOWN" : "OPERATOR_CANCELLED",
        message: "Task was cancelled by an operator",
        data: { commandId: clientState.controlCommandId, retrySafe: !committed },
      };
    default:
      return result;
  }
}

/** 执行动态激活的 `kind: "client"` 场景脚本，并桥接检查点与子 AutoJS6 脚本调用。 */
export async function invokeScenarioClientTask(input: {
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
  try {
    const result = await scenarioPort.executeClientTask(request.scriptId, {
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
        if (typeof cp.phase === "string") clientState.checkpointPhase = cp.phase;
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
            clientState.checkpointPhase = update.phase;
            if (update.sideEffectCommitted) clientState.sideEffectCommitted = true;
          },
        }),
    });
    return resolveClientTaskOutcome(clientState, timeoutMs, result);
  } catch (error) {
    const rawMessage = error instanceof Error ? error.message : String(error);
    const extractedCode = rawMessage.split(":", 1)[0] || "";
    const code = /^[A-Z0-9_]{3,80}$/.test(extractedCode) ? extractedCode : "SCENARIO_EXECUTION_FAILED";
    return { status: "FAILURE", code, message: rawMessage, data: null };
  }
}

/** 执行 `kind: "client"` 任务完整生命周期（内置网络分流任务或动态场景客户端模块）。 */
export async function runClientTaskLifecycle(input: {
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
