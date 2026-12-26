import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import {
  parseScenarioBundleReference,
  type ScenarioBundleReference,
} from "@this-time-tech/rpa-mobile-protocol";
import { isRecord, type DeviceEventPayload } from "./protocol.js";
import {
  DEFAULT_LOCAL_SCRCPY_URL,
  parseLocalScrcpyUrl,
  parseRemoteRelayOrigin,
} from "./remote-session-protocol.js";

/** 单个手机事件监听器配置。 */
export interface EventObserverConfig {
  enabled: boolean;
  debounceMs: number;
  packageAllowList: string[];
  packageDenyList: string[];
}

/** 本机受控输入法辅助配置。 */
export interface InputMethodConfig {
  adbKeyboard: {
    enabled: boolean;
    apkSha256: string;
  };
}

/** Temporary WSS device operations configuration. */
export interface DeviceOpsConfig {
  enabled: boolean;
  allowedWsOrigins: string[];
  fileRoots: Array<{ id: string; label: string; path: string }>;
}

/** Device-initiated ws-scrcpy relay configuration. */
export interface RemoteControlConfig {
  enabled: boolean;
  allowedRelayOrigins: string[];
  localScrcpyUrl: string;
}

/** 独立的一分钟手机健康遥测配置。 */
export interface PhoneHealthTelemetryConfig {
  enabled: boolean;
  siteId: string;
  gatewayId: string;
  deviceId: string;
  intervalSeconds: number;
  outboxLimit: number;
}

/** 手机守护进程配置。 */
export interface Autojs6Config {
  deviceId?: string;
  mqtt: {
    qos: 0 | 1 | 2;
    sessionExpirySeconds: number;
  };
  report: {
    transport: "mqtt" | "http" | "both";
    taskStateMqttConsumer?: boolean;
    httpBaseUrl?: string;
    requestTimeoutMs: number;
    heartbeatSeconds: number;
  };
  security: {
    allowedScriptIds: string[];
    maxParamsBytes: number;
  };
  tasks: {
    defaultTimeoutMs: number;
    maxTimeoutMs: number;
    queueLimit: number;
    resultPollIntervalMs: number;
  };
  ops: DeviceOpsConfig;
  remoteControl: RemoteControlConfig;
  phoneHealthTelemetry: PhoneHealthTelemetryConfig;
  inputMethod: InputMethodConfig;
  scenarioBundles: ScenarioBundleReference[];
  events: Record<DeviceEventPayload["type"], EventObserverConfig>;
}

/** 暂停短信采集，保留旧配置但不允许旧配置在升级后重新启用。 */
const SMS_OBSERVER_PAUSED = true;

const DEFAULT_EVENT: EventObserverConfig = {
  enabled: false,
  debounceMs: 1000,
  packageAllowList: [],
  packageDenyList: [],
};

/** 安全优先的手机端默认配置。 */
export const DEFAULT_CONFIG: Autojs6Config = {
  mqtt: {
    qos: 1,
    sessionExpirySeconds: 86400,
  },
  report: {
    transport: "mqtt",
    requestTimeoutMs: 15000,
    heartbeatSeconds: 60,
  },
  security: {
    allowedScriptIds: [
      "device.apps.list",
      "device.screen.lock",
      "app.install",
      "app.version.check",
      "app.update.store",
      "app.update.zip",
      "file.download",
      "device.network.switch",
      "device.network.routing.apply",
      "device.network.routing.disable",
    ],
    maxParamsBytes: 65536,
  },
  tasks: {
    defaultTimeoutMs: 120000,
    maxTimeoutMs: 900000,
    queueLimit: 20,
    resultPollIntervalMs: 500,
  },
  ops: {
    enabled: false,
    allowedWsOrigins: ["wss://hodor.this-time.com"],
    fileRoots: [
      { id: "shared-download", label: "Downloads", path: "/sdcard/Download" },
      { id: "camera", label: "Camera", path: "/sdcard/DCIM" },
    ],
  },
  remoteControl: {
    enabled: false,
    allowedRelayOrigins: ["wss://hodor.this-time.com"],
    localScrcpyUrl: DEFAULT_LOCAL_SCRCPY_URL,
  },
  phoneHealthTelemetry: {
    enabled: false,
    siteId: "",
    gatewayId: "mobile",
    deviceId: "",
    intervalSeconds: 60,
    outboxLimit: 180,
  },
  inputMethod: {
    adbKeyboard: {
      enabled: false,
      apkSha256: "",
    },
  },
  scenarioBundles: [],
  events: {
    battery: { ...DEFAULT_EVENT, enabled: true },
    network: { ...DEFAULT_EVENT, enabled: true },
    sms: { ...DEFAULT_EVENT, enabled: false },
    notification: { ...DEFAULT_EVENT, enabled: true },
  },
};

/**
 * 解析可用通道；管理 URL 仅提供兜底能力，不要求并行上报。
 *
 * @param transport 环境模板声明的上报模式。
 * @param managementReportUrl supervisor 注入的设备级 HTTPS 上报地址。
 * @returns 当前客户端应启用的 MQTT 与 HTTPS 通道。
 */
export function resolveReportChannels(
  transport: Autojs6Config["report"]["transport"],
  managementReportUrl?: string,
): { mqtt: boolean; http: boolean } {
  return {
    mqtt: transport === "mqtt" || transport === "both",
    http:
      Boolean(managementReportUrl?.trim()) ||
      transport === "http" ||
      transport === "both",
  };
}

/**
 * 返回当前 mobile 项目的根目录。
 *
 * @returns mobile 包根目录绝对路径。
 */
function getMobileRoot(): string {
  const currentFile = fileURLToPath(import.meta.url);
  return path.resolve(path.dirname(currentFile), "..");
}

/**
 * 从未知输入中提取字符串数组。
 *
 * @param value 未知配置值。
 * @param fallback 类型不匹配时的默认值。
 * @returns 已验证的字符串数组。
 */
function stringArray(value: unknown, fallback: string[]): string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string")
    ? value
    : fallback;
}

/**
 * Parse an explicit list of trusted remote relay origins.
 *
 * @param value Unknown configuration value.
 * @param fallback Safe default origin list.
 * @returns Canonical WSS origins plus optional IPv4-loopback demo origins.
 */
function remoteRelayOrigins(value: unknown, fallback: string[]): string[] {
  return stringArray(value, fallback).flatMap((origin) => {
    try {
      return [parseRemoteRelayOrigin(origin)];
    } catch {
      return [];
    }
  });
}

/**
 * Parse the fixed loopback ws-scrcpy endpoint without accepting a remote host.
 *
 * @param value Unknown configuration value.
 * @param fallback Known-safe loopback endpoint.
 * @returns Canonical loopback WebSocket URL.
 */
function localScrcpyUrl(value: unknown, fallback: string): string {
  try {
    return parseLocalScrcpyUrl(value);
  } catch {
    return fallback;
  }
}

/**
 * 将有限整数配置约束在安全范围内。
 *
 * @param value 未知配置输入。
 * @param fallback 非数字时的回退默认值。
 * @param minimum 最小允许整数。
 * @param maximum 最大允许整数。
 * @returns 截断并夹紧后的整数。
 */
function boundedInteger(
  value: unknown,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(minimum, Math.min(Math.trunc(value), maximum));
}

/**
 * 返回严格限定的遥测主题标识，非法值退化为空字符串。
 *
 * @param value 未知标识字符串。
 * @returns 安全遥测标识符或空字符串。
 */
function telemetryIdentifier(value: unknown): string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value)
    ? value
    : "";
}

/**
 * 合并单个事件配置。
 *
 * @param value 未知事件配置对象。
 * @param fallback 默认事件配置。
 * @returns 合并后的事件监听配置。
 */
function mergeEventConfig(
  value: unknown,
  fallback: EventObserverConfig,
): EventObserverConfig {
  if (!isRecord(value)) return fallback;
  return {
    enabled:
      typeof value.enabled === "boolean" ? value.enabled : fallback.enabled,
    debounceMs:
      typeof value.debounceMs === "number"
        ? value.debounceMs
        : fallback.debounceMs,
    packageAllowList: stringArray(
      value.packageAllowList,
      fallback.packageAllowList,
    ),
    packageDenyList: stringArray(
      value.packageDenyList,
      fallback.packageDenyList,
    ),
  };
}

/**
 * 解析通用输入法配置，并向后兼容历史环境文件中嵌套在其他配置块下的 `adbKeyboard` 字段。
 *
 * @param parsed 顶层已解析配置对象。
 * @returns 归一化后的本机输入法配置。
 */
function resolveInputMethodConfig(
  parsed: Record<string, unknown>,
): InputMethodConfig {
  let candidate: Record<string, unknown> | null = null;
  if (isRecord(parsed.inputMethod)) {
    candidate = isRecord(parsed.inputMethod.adbKeyboard)
      ? parsed.inputMethod.adbKeyboard
      : parsed.inputMethod;
  } else {
    for (const [key, section] of Object.entries(parsed)) {
      if (key === "inputMethod" || !isRecord(section)) continue;
      if (isRecord(section.adbKeyboard)) {
        candidate = section.adbKeyboard;
        break;
      }
    }
  }
  return {
    adbKeyboard: {
      enabled:
        candidate !== null && typeof candidate.enabled === "boolean"
          ? candidate.enabled
          : DEFAULT_CONFIG.inputMethod.adbKeyboard.enabled,
      apkSha256:
        candidate !== null && typeof candidate.apkSha256 === "string"
          ? candidate.apkSha256.trim().toLowerCase()
          : DEFAULT_CONFIG.inputMethod.adbKeyboard.apkSha256,
    },
  };
}

/**
 * 解析可选的动态场景包引用数组。
 *
 * @param value 顶层 `scenarioBundles` 配置字段。
 * @returns 经过协议层校验的场景包引用列表。
 */
function parseConfiguredScenarioBundles(
  value: unknown,
): ScenarioBundleReference[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new Error("scenarioBundles must be an array");
  }
  const seenBundleIds = new Set<string>();
  return value.map((item) => {
    const reference = parseScenarioBundleReference(item);
    if (seenBundleIds.has(reference.bundleId)) {
      throw new Error(`Duplicate scenario bundleId: ${reference.bundleId}`);
    }
    seenBundleIds.add(reference.bundleId);
    return reference;
  });
}

/**
 * 读取并校验 `autojs6-config.json`（或 `AUTOJS6_CONFIG_PATH`）。
 * 文件不存在时使用安全默认值；未知历史扩展字段不会报错，并通过 `rawConfig` 原样透传给动态场景包。
 *
 * @returns 归一化配置、原始配置对象与实际读取路径。
 */
export function loadConfig(): {
  config: Autojs6Config;
  rawConfig: Record<string, unknown>;
  configPath: string;
} {
  const configPath =
    process.env.AUTOJS6_CONFIG_PATH ||
    path.join(getMobileRoot(), "autojs6-config.json");
  if (!fs.existsSync(configPath)) {
    return { config: DEFAULT_CONFIG, rawConfig: {}, configPath };
  }

  const parsed: unknown = JSON.parse(fs.readFileSync(configPath, "utf8"));
  if (!isRecord(parsed)) {
    throw new Error("autojs6-config.json must be an object");
  }
  const mqtt = isRecord(parsed.mqtt) ? parsed.mqtt : {};
  const report = isRecord(parsed.report) ? parsed.report : {};
  const security = isRecord(parsed.security) ? parsed.security : {};
  const tasks = isRecord(parsed.tasks) ? parsed.tasks : {};
  const ops = isRecord(parsed.ops) ? parsed.ops : {};
  const remoteControl = isRecord(parsed.remoteControl)
    ? parsed.remoteControl
    : {};
  const phoneHealthTelemetry = isRecord(parsed.phoneHealthTelemetry)
    ? parsed.phoneHealthTelemetry
    : {};
  const events = isRecord(parsed.events) ? parsed.events : {};
  const qos = mqtt.qos === 0 || mqtt.qos === 2 ? mqtt.qos : 1;

  return {
    configPath,
    rawConfig: { ...parsed },
    config: {
      deviceId:
        typeof parsed.deviceId === "string" ? parsed.deviceId : undefined,
      mqtt: {
        qos,
        sessionExpirySeconds:
          typeof mqtt.sessionExpirySeconds === "number"
            ? mqtt.sessionExpirySeconds
            : DEFAULT_CONFIG.mqtt.sessionExpirySeconds,
      },
      report: {
        taskStateMqttConsumer: report.taskStateMqttConsumer === true,
        transport:
          report.transport === "http" || report.transport === "both"
            ? report.transport
            : DEFAULT_CONFIG.report.transport,
        httpBaseUrl:
          typeof report.httpBaseUrl === "string"
            ? report.httpBaseUrl.replace(/\/+$/, "")
            : process.env.AUTOJS6_REPORT_URL?.replace(/\/+$/, ""),
        requestTimeoutMs:
          typeof report.requestTimeoutMs === "number"
            ? Math.max(1000, Math.min(report.requestTimeoutMs, 60000))
            : DEFAULT_CONFIG.report.requestTimeoutMs,
        heartbeatSeconds:
          typeof report.heartbeatSeconds === "number"
            ? Math.max(30, Math.min(report.heartbeatSeconds, 300))
            : DEFAULT_CONFIG.report.heartbeatSeconds,
      },
      security: {
        allowedScriptIds: [
          ...new Set([
            ...stringArray(
              security.allowedScriptIds,
              DEFAULT_CONFIG.security.allowedScriptIds,
            ),
            // 分流属于固定管理面能力，不能被环境模板移除。
            "device.network.routing.apply",
            "device.network.routing.disable",
          ]),
        ],
        maxParamsBytes:
          typeof security.maxParamsBytes === "number"
            ? security.maxParamsBytes
            : DEFAULT_CONFIG.security.maxParamsBytes,
      },
      tasks: {
        defaultTimeoutMs:
          typeof tasks.defaultTimeoutMs === "number"
            ? tasks.defaultTimeoutMs
            : DEFAULT_CONFIG.tasks.defaultTimeoutMs,
        maxTimeoutMs:
          typeof tasks.maxTimeoutMs === "number"
            ? tasks.maxTimeoutMs
            : DEFAULT_CONFIG.tasks.maxTimeoutMs,
        queueLimit: boundedInteger(
          tasks.queueLimit,
          DEFAULT_CONFIG.tasks.queueLimit,
          1,
          256,
        ),
        resultPollIntervalMs:
          typeof tasks.resultPollIntervalMs === "number"
            ? tasks.resultPollIntervalMs
            : DEFAULT_CONFIG.tasks.resultPollIntervalMs,
      },
      ops: {
        enabled:
          typeof ops.enabled === "boolean"
            ? ops.enabled
            : DEFAULT_CONFIG.ops.enabled,
        allowedWsOrigins: stringArray(
          ops.allowedWsOrigins,
          DEFAULT_CONFIG.ops.allowedWsOrigins,
        ).filter((origin) => {
          try {
            const url = new URL(origin);
            return (
              url.origin === origin &&
              (url.protocol === "wss:" ||
                (url.protocol === "ws:" &&
                  (url.hostname === "localhost" ||
                    url.hostname === "127.0.0.1")))
            );
          } catch {
            return false;
          }
        }),
        fileRoots: Array.isArray(ops.fileRoots)
          ? ops.fileRoots.flatMap((value) =>
              isRecord(value) &&
              typeof value.id === "string" &&
              typeof value.label === "string" &&
              typeof value.path === "string"
                ? [{ id: value.id, label: value.label, path: value.path }]
                : [],
            )
          : DEFAULT_CONFIG.ops.fileRoots,
      },
      remoteControl: {
        enabled:
          typeof remoteControl.enabled === "boolean"
            ? remoteControl.enabled
            : DEFAULT_CONFIG.remoteControl.enabled,
        allowedRelayOrigins: remoteRelayOrigins(
          remoteControl.allowedRelayOrigins,
          DEFAULT_CONFIG.remoteControl.allowedRelayOrigins,
        ),
        localScrcpyUrl: localScrcpyUrl(
          remoteControl.localScrcpyUrl,
          DEFAULT_CONFIG.remoteControl.localScrcpyUrl,
        ),
      },
      phoneHealthTelemetry: {
        enabled:
          phoneHealthTelemetry.enabled === true &&
          Boolean(telemetryIdentifier(phoneHealthTelemetry.siteId)) &&
          Boolean(telemetryIdentifier(phoneHealthTelemetry.deviceId)),
        siteId: telemetryIdentifier(phoneHealthTelemetry.siteId),
        gatewayId:
          telemetryIdentifier(phoneHealthTelemetry.gatewayId) || "mobile",
        deviceId: telemetryIdentifier(phoneHealthTelemetry.deviceId),
        intervalSeconds: boundedInteger(
          phoneHealthTelemetry.intervalSeconds,
          DEFAULT_CONFIG.phoneHealthTelemetry.intervalSeconds,
          60,
          300,
        ),
        outboxLimit: boundedInteger(
          phoneHealthTelemetry.outboxLimit,
          DEFAULT_CONFIG.phoneHealthTelemetry.outboxLimit,
          10,
          1440,
        ),
      },
      inputMethod: resolveInputMethodConfig(parsed),
      scenarioBundles: parseConfiguredScenarioBundles(parsed.scenarioBundles),
      events: {
        battery: mergeEventConfig(
          events.battery,
          DEFAULT_CONFIG.events.battery,
        ),
        network: mergeEventConfig(
          events.network,
          DEFAULT_CONFIG.events.network,
        ),
        sms: SMS_OBSERVER_PAUSED
          ? DEFAULT_CONFIG.events.sms
          : mergeEventConfig(events.sms, DEFAULT_CONFIG.events.sms),
        notification: mergeEventConfig(
          events.notification,
          DEFAULT_CONFIG.events.notification,
        ),
      },
    },
  };
}
