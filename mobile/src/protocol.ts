import {
  MOBILE_PROTOCOL_VERSION,
  parseMobileTaskDispatch,
  type ScenarioBinding,
  type MobileTaskMode,
  type MobileTaskPriority,
  type MobileTaskResultPayload,
  type MobileTaskTerminalOutcome,
} from "@this-time-tech/rpa-mobile-protocol";

/** AutoJS6 设备任务协议版本。 */
export const PROTOCOL_VERSION = MOBILE_PROTOCOL_VERSION;

/** 手机任务调度优先级。 */
export type TaskPriority = MobileTaskPriority;

/** 显式调度方式，不能与旧优先级或抢占标志混用。 */
export type TaskMode = MobileTaskMode;

/** 设备任务终态。 */
export type TaskStatus = MobileTaskTerminalOutcome;

/** 服务端下发给单台设备的可信脚本任务。 */
export interface DeviceTaskRequest {
  protocolVersion: 2;
  taskId: string;
  deviceId: string;
  scriptId: string;
  scriptVersion?: number;
  scenario?: ScenarioBinding;
  params: Record<string, unknown>;
  timeoutMs: number;
  createdAt: number;
  expiresAt: number;
  traceId: string;
  callbackUrl?: string;
  mode?: TaskMode;
  expectedRunningTaskId?: string;
  priority: TaskPriority;
  preemptRunning: boolean;
}

/** 手机端向服务端上报的统一任务结果。 */
export type DeviceTaskResult = MobileTaskResultPayload;

/** 设备观察器允许上报的事件类型。 */
export const DEVICE_EVENT_TYPES = ["battery", "network", "sms", "notification"] as const;

/** 手机端事件监听结果。 */
export interface DeviceEventPayload {
  protocolVersion: 2;
  eventId: string;
  deviceId: string;
  type: (typeof DEVICE_EVENT_TYPES)[number];
  timestamp: number;
  data: Record<string, unknown>;
}

/** 手机端最小在线状态。 */
export interface DevicePresencePayload {
  protocolVersion: 2;
  deviceId: string;
  status: "ONLINE" | "OFFLINE";
  timestamp: number;
}

/** 标识采集状态。 */
export type IdentifierAvailability = "available" | "unavailable";

/** 进程启动时只采集一次的静态设备信息。 */
export interface DeviceInfoPayload {
  protocolVersion: 2;
  deviceId: string;
  timestamp: number;
  manufacturer: string;
  brand: string;
  model: string;
  androidVersion: string;
  androidSdk: number | null;
  autojs6Version: string;
  clientVersion: string;
  identifiers: {
    imeis: string[];
    imeiStatus: IdentifierAvailability;
    serialNumber: string | null;
    serialStatus: IdentifierAvailability;
  };
  capabilities: {
    trustedScripts: Array<{ scriptId: string; version: number; scenario?: ScenarioBinding }>;
    root: boolean;
    deployment: {
      protocolVersion: 1;
      supervisorVersion: string;
    };
    ops: {
      protocolVersion: 1;
      enabled: boolean;
      arbitraryShell: false;
      operations: string[];
    };
  };
  reportedExtra: {
    deployment: {
      releaseVersion: string;
      releaseDigest: string;
      environment: string;
      environmentRevision: number;
      lastDeploymentId: string | null;
    };
  };
}

/** 判断值是否为普通 JSON 对象。 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 解析并校验 v2 任务的必需字段。
 *
 * @param value MQTT JSON 载荷。
 * @returns 合法任务。
 */
export function parseDeviceTaskRequest(value: unknown): DeviceTaskRequest {
  const dispatch = parseMobileTaskDispatch(value);
  return {
    ...dispatch,
    params: { ...dispatch.params },
  };
}
