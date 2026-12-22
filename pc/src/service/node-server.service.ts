import {
  MobileProtocolError,
  parseMobileTaskResult,
  resolveMobileTaskSchedule,
  type MobileTaskMode,
  type MobileTaskPriority,
  type MobileTaskResultPayload,
  type MobileTaskSchedule,
} from "@this-time-tech/rpa-mobile-protocol";
import { MqttService } from "./mqtt.service.js";

const DEVICE_ID_PATTERN = /^[A-Za-z0-9._:-]{1,100}$/;
const LOCAL_TASK_RETENTION_MS = 24 * 60 * 60 * 1000;
const TERMINAL_STATUSES = new Set([
  "SUCCESS",
  "FAILURE",
  "TIMEOUT",
  "REJECTED",
  "CANCELLED",
]);

/** 手机任务调度优先级。 */
export type TaskPriority = MobileTaskPriority;

/** 直发调度模式；由手机原子校验运行任务前置条件。 */
export type TaskMode = MobileTaskMode;

/** HTTP 与 MQTT 入口共用的调度参数错误。 */
export class TaskScheduleError extends Error {
  /**
   * 创建一个可安全返回给客户端的调度错误。
   * @param message 固定错误说明。
   * @param status 参数错误或传输模式冲突。
   */
  constructor(message: string, readonly status: 400 | 409 = 400) {
    super(message);
  }
}

type TaskSchedule = MobileTaskSchedule;

/** Node Server 标准响应信封。 */
interface ApiEnvelope<T> {
  ok: boolean;
  message: string;
  data: T;
}

/** PC 内置通用核心脚本标识列表。 */
export const CORE_TRUSTED_SCRIPT_IDS = [
  "device.apps.list",
  "device.screen.lock",
  "app.install",
  "app.version.check",
  "app.update.store",
  "app.update.zip",
  "file.download",
  "device.network.switch",
] as const;

const MANAGEMENT_ONLY_SCRIPT_IDS = new Set([
  "device.network.routing.apply",
  "device.network.routing.disable",
]);

/** PC 允许请求的内置通用或动态场景脚本标识。 */
export type CoreTrustedScriptId = (typeof CORE_TRUSTED_SCRIPT_IDS)[number];
export type TrustedScriptId = CoreTrustedScriptId | (string & {});

/**
 * 校验脚本标识是否符合通用内置脚本或 ScenarioBundle 脚本规范，且不属于专用管理面内部脚本。
 *
 * @param value 待校验脚本标识。
 * @returns 合法可下发脚本 ID 时返回 true。
 */
export function isValidTrustedScriptId(
  value: unknown,
): value is TrustedScriptId {
  return (
    typeof value === "string" &&
    value.length >= 3 &&
    value.length <= 100 &&
    /^[a-z0-9]+(?:[._-][a-z0-9]+)+$/.test(value) &&
    !MANAGEMENT_ONLY_SCRIPT_IDS.has(value)
  );
}

/** Node Server 客户端部署视图。 */
export interface ClientDeployment {
  deploymentId: string;
  clientId: string;
  releaseVersion: string;
  environment: "development" | "staging" | "production";
  environmentRevision: number;
  activationMode: "GRACEFUL" | "FORCE";
  phase: string;
  resultCode: string | null;
  resultMessage: string | null;
  createTimeUtc: number;
  finishedAtUtc: number | null;
}

export interface NetworkRoutingView {
  id: number;
  clientId: string;
  policyRevision: number;
  generation: number;
  lanCidrs: string[];
  lanProbeUrls: string[];
  internetProbeUrl: string;
  probeTimeoutMs: number;
  desiredTarget: "default" | "wifi" | "carrier" | null;
  actualTarget: "default" | "wifi" | "carrier" | null;
  state: string;
  lastTaskId: string | null;
  lastErrorCode: string | null;
  lastResult: Record<string, unknown> | null;
  lastVerifiedTimeUtc: number | null;
}

export interface NetworkRoutingTask {
  taskId: string;
  status: "PENDING";
  generation: number;
  traceId: string;
  expiresAtUtc: number;
}

/** Node Server 返回的任务创建结果。 */
export interface DispatchedTask {
  taskId: string;
  status: "PENDING" | "EXECUTING";
  traceId: string;
  expiresAtUtc: number;
}

/** Node Server 任务详情的 PC 兼容视图。 */
export interface RemoteTask {
  taskId: string;
  clientId: string;
  scriptId: string | null;
  traceId: string | null;
  priority?: TaskPriority;
  preemptRunning?: boolean;
  mode?: TaskMode;
  expectedRunningTaskId?: string;
  preemptedByTaskId: string | null;
  status: string;
  resultMessage: string | null;
  resultCode: string | null;
  resultDataJson: string | null;
  createTimeUtc: number;
  expiresAtUtc: number;
  finishedAtUtc: number | null;
  [key: string]: unknown;
}

interface TaskListResult {
  list: RemoteTask[];
  total: number;
  totalPage: number;
  currentPage: number;
  pageNo: number;
  pageSize: number;
}

export type DeviceTaskResultPayload = MobileTaskResultPayload;

/** 普通 JSON 对象类型守卫。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 严格解析设备任务终态。 */
export function parseTaskResult(
  value: unknown,
): DeviceTaskResultPayload | null {
  try {
    return parseMobileTaskResult(value);
  } catch {
    return null;
  }
}

/**
 * 校验结果是否精确属于本地已知任务与 Topic。
 * @param task 本地任务关联字段。
 * @param topicDeviceId 来源主题内的设备标识。
 * @param result 解析后的设备终态。
 * @returns 仅匹配尚未终结的任务时为真。
 */
export function isMatchingTaskResult(
  task: Pick<RemoteTask, "status" | "clientId" | "taskId" | "scriptId" | "traceId">,
  topicDeviceId: string,
  result: DeviceTaskResultPayload,
): boolean {
  return (
    !TERMINAL_STATUSES.has(task.status) &&
    task.clientId === topicDeviceId &&
    task.clientId === result.deviceId &&
    task.taskId === result.taskId &&
    task.scriptId === result.scriptId &&
    task.traceId === result.traceId
  );
}

/**
 * 先判定协议分支，再填旧协议默认值，避免给新模式隐式注入抢占字段。
 * @param scriptId 旧协议用于推导默认优先级的脚本标识。
 * @param input 未经信任的顶层调度字段。
 * @returns 仅含所选协议字段的调度对象。
 */
export function resolveTaskSchedule(
  scriptId: string,
  input: {
    mode?: unknown;
    expectedRunningTaskId?: unknown;
    priority?: unknown;
    preemptRunning?: unknown;
  },
): TaskSchedule {
  try {
    return resolveMobileTaskSchedule(scriptId, input);
  } catch (error) {
    if (error instanceof MobileProtocolError) {
      throw new TaskScheduleError(error.message, 400);
    }
    throw error;
  }
}

/**
 * 为异步 HTTP 网关和独立 CLI 生成相同的 v2 直发报文。
 * @param deviceId 明确的单设备标识，禁止通配符。
 * @param scriptId 已注册脚本标识。
 * @param params 脚本结构化参数。
 * @param timeoutMs 任务超时时间（毫秒）。
 * @param schedule 已校验的顶层调度字段。
 * @returns 带唯一关联标识及绝对失效时间的 MQTT 载荷。
 */
export function createDirectTask(
  deviceId: string,
  scriptId: string,
  params: Record<string, unknown>,
  timeoutMs: number,
  schedule: TaskSchedule,
) {
  if (!DEVICE_ID_PATTERN.test(deviceId) || !isValidTrustedScriptId(scriptId)) {
    throw new Error("Invalid device or trusted script identifier");
  }
  const createdAt = Date.now();
  return {
    protocolVersion: 2 as const,
    taskId: crypto.randomUUID(),
    traceId: crypto.randomUUID(),
    deviceId,
    scriptId,
    params,
    timeoutMs,
    createdAt,
    expiresAt: createdAt + timeoutMs,
    ...schedule,
  };
}

/** PC 到 Node Server / 外部 MQTT 的设备任务网关。 */
export class NodeServerService {
  private static instance: NodeServerService;
  private readonly localTasks = new Map<string, RemoteTask>();

  private constructor() {
    MqttService.getInstance().setTaskResultHandler((topicDeviceId, payload) =>
      this.handleTaskResult(topicDeviceId, payload),
    );
    const cleanupTimer = setInterval(() => this.cleanupLocalTasks(), 60_000);
    cleanupTimer.unref();
  }

  /** 获取 Node Server 网关单例。 */
  public static getInstance(): NodeServerService {
    if (!NodeServerService.instance) {
      NodeServerService.instance = new NodeServerService();
    }
    return NodeServerService.instance;
  }

  /** 将本地过期任务置为超时。 */
  private refreshLocalTask(task: RemoteTask, now = Date.now()): void {
    if (
      !TERMINAL_STATUSES.has(task.status) &&
      task.expiresAtUtc > 0 &&
      task.expiresAtUtc <= now
    ) {
      task.status = "TIMEOUT";
      task.resultCode = "SERVER_TIMEOUT";
      task.resultMessage = "PC waited for the device result until timeout";
      task.finishedAtUtc = now;
    }
  }

  /** 清理超过保留期的本地终态记录。 */
  private cleanupLocalTasks(): void {
    const now = Date.now();
    for (const [taskId, task] of this.localTasks) {
      this.refreshLocalTask(task, now);
      if (
        task.finishedAtUtc !== null &&
        task.finishedAtUtc < now - LOCAL_TASK_RETENTION_MS
      ) {
        this.localTasks.delete(taskId);
      }
    }
  }

  /** 严格关联并保存直接 MQTT 回传。 */
  public handleTaskResult(topicDeviceId: string, payload: unknown): void {
    const result = parseTaskResult(payload);
    if (!result || result.deviceId !== topicDeviceId) return;
    const existing = this.localTasks.get(result.taskId);
    if (!existing) return;
    this.refreshLocalTask(existing);
    if (!isMatchingTaskResult(existing, topicDeviceId, result)) return;
    existing.status = result.status;
    existing.resultCode = result.code;
    existing.resultMessage = result.message;
    existing.resultDataJson = JSON.stringify(result.data ?? null);
    existing.finishedAtUtc = result.finishedAt;
    if (
      result.status === "CANCELLED" &&
      isRecord(result.data) &&
      typeof result.data.preemptedByTaskId === "string"
    ) {
      existing.preemptedByTaskId = result.data.preemptedByTaskId;
    }
  }

  /** 调用 Node Server POST API 并解析标准响应信封。 */
  private async request<T>(
    path: string,
    body: Record<string, unknown>,
  ): Promise<T> {
    const baseUrl = String(process.env.NODE_SERVER_BASE_URL || "").replace(
      /\/$/,
      "",
    );
    const token = String(process.env.NODE_SERVER_TOKEN || "");
    if (!baseUrl) throw new Error("NODE_SERVER_BASE_URL is required");
    if (!token) throw new Error("NODE_SERVER_TOKEN is required");
    const response = await fetch(`${baseUrl}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    const responseText = await response.text();
    let payload: ApiEnvelope<T>;
    try {
      payload = JSON.parse(responseText) as ApiEnvelope<T>;
    } catch {
      throw new Error(
        `Node Server HTTP ${response.status}: ${responseText.slice(0, 500)}`,
      );
    }
    if (!response.ok || !payload.ok) {
      throw new Error(payload.message || `Node Server HTTP ${response.status}`);
    }
    return payload.data;
  }

  /** 按显式配置或唯一在线设备解析目标设备。 */
  private resolveTargetClientId(clientId?: string): string {
    const configured = String(process.env.AUTOJS6_CLIENT_ID || "").trim();
    const target =
      String(clientId || "").trim() ||
      configured ||
      MqttService.getInstance().getUniqueOnlineDeviceId() ||
      "";
    if (!target) {
      throw new Error(
        "clientId is required when there is not exactly one recently ONLINE device",
      );
    }
    if (!DEVICE_ID_PATTERN.test(target)) {
      throw new Error("clientId contains unsupported characters");
    }
    return target;
  }

  /**
   * 下发一项手机本地或已激活场景包的可信脚本任务。
   *
   * @param scriptId 手机端注册的内置或场景可信脚本标识。
   * @param params 结构化脚本参数对象。
   * @param timeoutSeconds 任务总超时秒数。
   * @param clientId 可选目标设备标识。
   * @param requestedPriority 可选调度优先级。
   * @param preemptRunning 是否显式抢占同级或更低优先级运行中任务。
   * @param mode 仅 MQTT 直发支持的新调度模式。
   * @param expectedRunningTaskId 设备应匹配的运行任务 ID 或 idle。
   * @returns 异步受理的任务信息。
   */
  public async dispatch(
    scriptId: TrustedScriptId,
    params: Record<string, unknown>,
    timeoutSeconds: number,
    clientId?: string,
    requestedPriority?: TaskPriority,
    preemptRunning?: boolean,
    mode?: TaskMode,
    expectedRunningTaskId?: string,
  ): Promise<DispatchedTask> {
    if (!isValidTrustedScriptId(scriptId)) {
      throw new Error("A valid trusted scriptId is required");
    }
    if (!isRecord(params)) {
      throw new Error("params must be a JSON object");
    }
    if (
      scriptId === "device.screen.lock" &&
      Object.keys(params).length !== 0
    ) {
      throw new Error("device.screen.lock accepts only an empty params object");
    }
    const schedule = resolveTaskSchedule(scriptId, {
      priority: requestedPriority,
      preemptRunning,
      mode,
      expectedRunningTaskId,
    });
    const baseUrl = String(process.env.NODE_SERVER_BASE_URL || "").trim();
    if (baseUrl && "mode" in schedule) {
      throw new TaskScheduleError(
        "mode requires direct MQTT; Node Server is configured. Use the explicit direct-mqtt CLI.",
        409,
      );
    }
    const targetClientId = this.resolveTargetClientId(clientId);
    let normalizedTimeout = Number.isFinite(timeoutSeconds)
      ? Math.min(900, Math.max(1, Math.trunc(timeoutSeconds)))
      : 120;
    if (scriptId === "device.network.switch") {
      const target = String(params.target || "").toLowerCase();
      if (target !== "wifi" && target !== "ethernet" && target !== "carrier") {
        throw new Error("network target must be wifi, ethernet, or carrier");
      }
      const detectionTimeoutMs = params.timeoutMs ?? 20_000;
      if (
        typeof detectionTimeoutMs !== "number" ||
        !Number.isFinite(detectionTimeoutMs) ||
        detectionTimeoutMs < 1_000 ||
        detectionTimeoutMs > 120_000
      ) {
        throw new Error(
          "network detection timeoutMs must be between 1000 and 120000",
        );
      }
      normalizedTimeout = Math.min(
        150,
        Math.max(normalizedTimeout, Math.ceil(detectionTimeoutMs / 1_000) + 20),
      );
    }
    if (baseUrl) {
      return this.request<DispatchedTask>("/admin/mobile/async-task/dispatch", {
        clientId: targetClientId,
        scriptId,
        params,
        timeoutMs: normalizedTimeout * 1000,
        ...schedule,
        remark: "Dispatched by one-autojs6 PC compatibility API",
      });
    }
    const mqttService = MqttService.getInstance();
    if (!mqttService.hasExternalBroker()) {
      throw new Error(
        "Standalone trusted tasks require an authenticated external MQTT Broker",
      );
    }

    const payload = createDirectTask(
      targetClientId, scriptId, params, normalizedTimeout * 1000, schedule,
    );
    const { taskId, traceId, createdAt, expiresAt: expiresAtUtc } = payload;
    const taskRecord: RemoteTask = {
      taskId,
      clientId: targetClientId,
      scriptId,
      traceId,
      ...schedule,
      preemptedByTaskId: null,
      status: "EXECUTING",
      resultMessage: null,
      resultCode: null,
      resultDataJson: null,
      createTimeUtc: createdAt,
      expiresAtUtc,
      finishedAtUtc: null,
    };
    this.localTasks.set(taskId, taskRecord);
    try {
      await mqttService.publishExternal(
        `autojs6/v2/devices/${targetClientId}/tasks`,
        payload,
      );
    } catch (error) {
      taskRecord.status = "FAILURE";
      taskRecord.resultCode = "MQTT_PUBLISH_FAILED";
      taskRecord.resultMessage =
        error instanceof Error ? error.message : String(error);
      taskRecord.finishedAtUtc = Date.now();
      throw error;
    }
    return { taskId, status: "EXECUTING", traceId, expiresAtUtc };
  }

  /** 查询单个设备任务。 */
  public async getTask(taskId: string): Promise<RemoteTask> {
    const baseUrl = String(process.env.NODE_SERVER_BASE_URL || "").trim();
    if (baseUrl) {
      return this.request<RemoteTask>("/admin/mobile/async-task/get", {
        taskId,
      });
    }
    const local = this.localTasks.get(taskId);
    if (local) {
      this.refreshLocalTask(local);
      return local;
    }
    return {
      taskId,
      clientId: "",
      scriptId: null,
      traceId: null,
      priority: "NORMAL",
      preemptRunning: false,
      preemptedByTaskId: null,
      status: "MISSING",
      resultMessage: "Task not found in local system",
      resultCode: "NOT_FOUND",
      resultDataJson: null,
      createTimeUtc: 0,
      expiresAtUtc: 0,
      finishedAtUtc: null,
    };
  }

  /** 查询最近的设备任务。 */
  public async listTasks(clientId?: string): Promise<TaskListResult> {
    const baseUrl = String(process.env.NODE_SERVER_BASE_URL || "").trim();
    if (baseUrl) {
      const targetClientId = clientId
        ? this.resolveTargetClientId(clientId)
        : String(process.env.AUTOJS6_CLIENT_ID || "").trim();
      return this.request<TaskListResult>("/admin/mobile/async-task/list", {
        pageNo: 1,
        pageSize: 100,
        ...(targetClientId ? { clientId: targetClientId } : {}),
        descend: true,
      });
    }
    this.cleanupLocalTasks();
    const list = [...this.localTasks.values()]
      .filter((task) => !clientId || task.clientId === clientId)
      .sort((left, right) => right.createTimeUtc - left.createTimeUtc);
    return {
      list,
      total: list.length,
      totalPage: list.length > 0 ? 1 : 0,
      currentPage: 1,
      pageNo: 1,
      pageSize: 100,
    };
  }

  /** 通过 Node Server 创建不可变客户端部署。 */
  public async applyClientDeployment(input: {
    clientId: string;
    releaseVersion: string;
    environment: "development" | "staging" | "production";
    activationMode: "GRACEFUL" | "FORCE";
    drainTimeoutMs?: number;
    confirmForce?: boolean;
  }): Promise<ClientDeployment> {
    if (!String(process.env.NODE_SERVER_BASE_URL || "").trim()) {
      throw new Error("Client deployment requires NODE_SERVER_BASE_URL");
    }
    const { confirmForce, ...deployment } = input;
    return this.request<ClientDeployment>(
      "/admin/mobile/client-deployment/apply",
      {
        ...deployment,
        forceConfirmed: confirmForce === true,
      },
    );
  }

  /** 查询客户端部署状态。 */
  public async getClientDeployment(
    deploymentId: string,
  ): Promise<ClientDeployment> {
    return this.request<ClientDeployment>(
      "/admin/mobile/client-deployment/get",
      { deploymentId },
    );
  }

  /** 回滚到指定部署的前一个健康组合。 */
  public async rollbackClientDeployment(input: {
    deploymentId: string;
    activationMode: "GRACEFUL" | "FORCE";
    confirmForce?: boolean;
  }): Promise<ClientDeployment> {
    const { confirmForce, ...deployment } = input;
    return this.request<ClientDeployment>(
      "/admin/mobile/client-deployment/rollback",
      { ...deployment, forceConfirmed: confirmForce === true },
    );
  }

  /** 查询 Node Server 持有的每设备网络分流配置。 */
  public getNetworkRouting(clientId: string): Promise<NetworkRoutingView> {
    return this.request<NetworkRoutingView>(
      "/admin/mobile/network-routing/get",
      {
        clientId: this.resolveTargetClientId(clientId),
      },
    );
  }

  /** 仅通过 Node Server 控制面应用持久网络分流。 */
  public applyNetworkRouting(input: {
    clientId: string;
    internetTarget: "default" | "wifi" | "carrier";
  }): Promise<NetworkRoutingTask> {
    return this.request<NetworkRoutingTask>(
      "/admin/mobile/network-routing/apply",
      {
        clientId: this.resolveTargetClientId(input.clientId),
        internetTarget: input.internetTarget,
      },
    );
  }

  /** 仅通过 Node Server 控制面停用持久网络分流。 */
  public disableNetworkRouting(clientId: string): Promise<NetworkRoutingTask> {
    return this.request<NetworkRoutingTask>(
      "/admin/mobile/network-routing/disable",
      {
        clientId: this.resolveTargetClientId(clientId),
      },
    );
  }
}
