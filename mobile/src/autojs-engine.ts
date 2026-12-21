import {
  parseAutoJsEngineStopResult,
  type AutoJsEnginePort,
  type AutoJsEngineStopResult,
} from "@this-time-tech/rpa-mobile-android";
import type { AdbKeyboardRecoveryOptions } from "./adb-keyboard.js";
import { isRecord, type DeviceTaskRequest, type TaskStatus } from "./protocol.js";
import type {
  LoadedScenarioScript,
  ScenarioAutoJsRunOptions,
  ScenarioScriptExecutionResult,
} from "./scenario-bundle-loader.js";

export {
  parseAutoJsEngineStopResult,
  type AutoJsEnginePort,
  type AutoJsEngineStopResult,
};

/** AutoJS6 Android 应用包名。 */
export const AUTOJS_PACKAGE_NAME = "org.autojs.autojs6";

/** AutoJS6 无障碍服务固定组件名。 */
export const AUTOJS_ACCESSIBILITY_SERVICE =
  "org.autojs.autojs6/org.autojs.autojs.core.accessibility.AccessibilityServiceUsher";

/** Android Root Shell 窄端口：隔离真实 `su -c` 调用。 */
export interface RootCommandPort {
  runRoot(command: string): Promise<void>;
  readRoot(command: string): Promise<string>;
}

/** 受控输入法（AdbKeyboard）恢复窄端口。 */
export interface ImeRecoveryPort {
  hasPendingRecovery(): boolean;
  restore(): Promise<boolean>;
  recoverOnStartup(options?: AdbKeyboardRecoveryOptions): Promise<boolean>;
}

/** 单个运行中 AutoJS6 引擎任务的受控生命周期句柄。 */
export interface AutoJsTaskHandle {
  readonly request: DeviceTaskRequest;
  readonly enqueuedAt: number;
  readonly startedAt: number;
  readonly deadlineAt: number;
  readonly launched: boolean;
  readonly sideEffectCommitted: boolean;
  readonly checkpointPhase: string;
  readonly isCleaningUp: boolean;
  launch(): Promise<boolean>;
  pauseTimeout(): void;
  resumeTimeout(): void;
  terminate(allowPackageFallback?: boolean, currentActiveTaskId?: string | null): Promise<boolean>;
  cleanup(): Promise<void>;
}

/** 准备顶层 AutoJS6 任务的参数。 */
export interface AutoJsPrepareTaskOptions {
  request: DeviceTaskRequest;
  enqueuedAt: number;
  startedAt: number;
  deadlineAt: number;
  scriptBody: string;
  getActiveTaskId: () => string | null;
  onResult: (result: ScenarioScriptExecutionResult) => Promise<void> | void;
  onTimedOut: (handle: AutoJsTaskHandle) => Promise<void> | void;
}

/** 场景 `kind: "client"` 任务内部触发子 AutoJS6 脚本的参数。 */
export interface AutoJsSubScriptInvokeOptions {
  scenario: LoadedScenarioScript;
  request: DeviceTaskRequest;
  parentDeadlineAt: number;
  signal: AbortSignal;
  getCancelReason: () =>
    | "OPERATOR_CANCELLED"
    | "PREEMPTED_BY_TASK"
    | "TASK_TIMEOUT"
    | "FORCED_BY_DEPLOYMENT"
    | undefined;
  runOptions: ScenarioAutoJsRunOptions | string;
  onCheckpointState: (update: { phase: string; sideEffectCommitted: boolean }) => void;
}

/** 供 `TaskOrchestrator` 依赖注入的 AutoJS6 执行器窄端口。 */
export interface AutoJsRunnerPort {
  prepareTask(options: AutoJsPrepareTaskOptions): Promise<AutoJsTaskHandle>;
  runSubScript(options: AutoJsSubScriptInvokeOptions): Promise<ScenarioScriptExecutionResult>;
  restoreImeAfterClientTask(): Promise<void>;
  resetForForcedDeployment(): Promise<boolean>;
  onForceTerminated?(): void;
}

/** 为本地生成的路径添加安全 POSIX shell 单引号。 */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

/** 判断检查点对象是否跨越了外部不可逆副作用提交边界。 */
export function isCommittedCheckpoint(cp: Record<string, unknown>): boolean {
  return (
    cp.sideEffectCommitted === true ||
    cp.phase === "COMMITTING" ||
    cp.phase === "SUBMITTED"
  );
}

/**
 * 构造只停止指定脚本源文件的 AutoJS6 控制脚本。
 * 目标路径和结果路径由手机客户端生成，任务参数不会进入控制逻辑。
 */
export function buildAutoJsEngineStopScript(
  targetScriptPath: string,
  resultPath: string,
): string {
  return `
var targetScriptPath = ${JSON.stringify(targetScriptPath)};
var engineStopResultPath = ${JSON.stringify(resultPath)};
var matchedEngines = 0;

/** 将 AutoJS6 引擎来源统一为 Android 绝对路径。 */
function normalizeEngineSource(value) {
  return String(value || "")
    .replace(/^file:\\/\\//, "")
    .replace(/^\\[remote]\\s*/, "")
    .trim();
}

try {
  var allEngines = engines.all();
  for (var engineIndex = 0; engineIndex < allEngines.length; engineIndex += 1) {
    var candidateEngine = allEngines[engineIndex];
    var source = "";
    try {
      source = normalizeEngineSource(candidateEngine.getSource());
    } catch (_) {
      source = "";
    }
    if (source === targetScriptPath) {
      matchedEngines += 1;
      candidateEngine.forceStop();
    }
  }
  files.write(engineStopResultPath, JSON.stringify({
    stopped: matchedEngines > 0,
    matchedEngines: matchedEngines
  }));
} catch (error) {
  files.write(engineStopResultPath, JSON.stringify({
    stopped: false,
    matchedEngines: matchedEngines,
    error: "ENGINE_STOP_FAILED"
  }));
}
exit();
`;
}

/**
 * 为可信 AutoJS6 脚本包装统一的结果与检查点落盘协议。
 * 严格保留 `device.screen.lock` 不注入 `device.wakeUp()` 的锁屏不唤醒规则。
 */
export function buildWrappedAutoJsScript(
  taskId: string,
  scriptId: string,
  params: Readonly<Record<string, unknown>>,
  scriptBody: string,
  resultPath: string,
  checkpointPath: string,
  checkpointAckPath: string,
  deadlineAt: number,
): string {
  const trustedBody = scriptBody.replace(
    "__AUTOJS_TASK_PARAMS__",
    JSON.stringify(params),
  );
  const wakePrefix =
    scriptId === "device.screen.lock" ? "" : "device.wakeUp();";
  return `
var taskResult = "Script execution succeeded";
var taskStatus = "SUCCESS";
var taskCode = "OK";
var taskMessage = "Script execution succeeded";
var taskId = ${JSON.stringify(taskId)};
var resPath = ${JSON.stringify(resultPath)};
var taskCheckpointPath = ${JSON.stringify(checkpointPath)};
var taskCheckpointAckPath = ${JSON.stringify(checkpointAckPath)};
var taskDeadlineAt = ${JSON.stringify(deadlineAt)};
var taskCommittingReviewTimeoutMs = 0;
try {
  ${wakePrefix}
  ${trustedBody}
  var parsedTaskData = null;
  try { parsedTaskData = JSON.parse(String(taskResult)); } catch (_) { parsedTaskData = taskResult; }
  files.write(resPath, JSON.stringify({ status: String(taskStatus), code: String(taskCode), message: String(taskMessage), data: parsedTaskData }));
} catch (error) {
  files.write(resPath, JSON.stringify({ status: "FAILURE", code: "SCRIPT_EXCEPTION", message: String(error && error.message ? error.message : error), data: null }));
}
`;
}

/** 解析 AutoJS6 脚本写出的标准结果 JSON 文件。 */
export function parseAutoJsResultFile(
  content: string,
): ScenarioScriptExecutionResult {
  const parsed: unknown = JSON.parse(content);
  if (!isRecord(parsed)) throw new Error("Result file must contain an object");
  const allowed: TaskStatus[] = ["SUCCESS", "FAILURE", "TIMEOUT", "REJECTED", "CANCELLED"];
  const status = allowed.includes(parsed.status as TaskStatus)
    ? (parsed.status as TaskStatus)
    : "FAILURE";
  return {
    status,
    code: typeof parsed.code === "string" ? parsed.code : status === "SUCCESS" ? "OK" : "SCRIPT_FAILED",
    message: typeof parsed.message === "string" ? parsed.message : "Task finished",
    data: parsed.data ?? null,
  };
}
