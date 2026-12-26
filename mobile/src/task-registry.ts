import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import {
  DEVICE_SCREEN_LOCK_SCRIPT_ID,
  isPlainObject,
} from "@this-time-tech/rpa-mobile-protocol";
import { parseNetworkRoutingPolicy } from "./network-routing.js";
import {
  getActiveScenarioScript,
  listActiveScenarioScripts,
  readScenarioBundleTextFile,
  validateActiveScenarioTaskParams,
  type LoadedScenarioScript,
} from "./scenario-bundle-loader.js";

/** 手机本地或激活场景包中的可信脚本定义。 */
export interface RegisteredTaskScript {
  scriptId: string;
  kind: "autojs" | "client";
  fileName?: string;
  version: number;
  defaultTimeoutMs: number;
  maxTimeoutMs: number;
  source?: "builtin" | "scenario";
  scenario?: LoadedScenarioScript["binding"];
  bundleId?: string;
  bundleVersion?: string;
  bundleDirectory?: string;
  title?: string;
  cancellable?: boolean;
}

const BUILTIN_REGISTRY: readonly RegisteredTaskScript[] = [
  {
    scriptId: "device.apps.list",
    kind: "autojs",
    fileName: "device_apps_list.js",
    version: 1,
    defaultTimeoutMs: 120_000,
    maxTimeoutMs: 300_000,
    source: "builtin",
  },
  {
    scriptId: DEVICE_SCREEN_LOCK_SCRIPT_ID,
    kind: "autojs",
    fileName: "device_screen_lock.js",
    version: 1,
    defaultTimeoutMs: 15_000,
    maxTimeoutMs: 30_000,
    source: "builtin",
  },
  {
    scriptId: "app.install",
    kind: "autojs",
    fileName: "app_install.js",
    version: 1,
    defaultTimeoutMs: 300_000,
    maxTimeoutMs: 900_000,
    source: "builtin",
  },
  {
    scriptId: "app.version.check",
    kind: "autojs",
    fileName: "app_version_check.js",
    version: 1,
    defaultTimeoutMs: 60_000,
    maxTimeoutMs: 120_000,
    source: "builtin",
  },
  {
    scriptId: "app.update.store",
    kind: "autojs",
    fileName: "app_update_store.js",
    version: 1,
    defaultTimeoutMs: 120_000,
    maxTimeoutMs: 300_000,
    source: "builtin",
  },
  {
    scriptId: "app.update.zip",
    kind: "autojs",
    fileName: "app_update_zip.js",
    version: 1,
    defaultTimeoutMs: 600_000,
    maxTimeoutMs: 900_000,
    source: "builtin",
  },
  {
    scriptId: "file.download",
    kind: "autojs",
    fileName: "file_download.js",
    version: 1,
    defaultTimeoutMs: 300_000,
    maxTimeoutMs: 900_000,
    source: "builtin",
  },
  {
    scriptId: "device.network.switch",
    kind: "autojs",
    fileName: "device_network_switch.js",
    version: 1,
    defaultTimeoutMs: 60_000,
    maxTimeoutMs: 150_000,
    source: "builtin",
  },
  {
    scriptId: "device.network.routing.apply",
    kind: "client",
    version: 1,
    defaultTimeoutMs: 120_000,
    maxTimeoutMs: 300_000,
    source: "builtin",
  },
  {
    scriptId: "device.network.routing.disable",
    kind: "client",
    version: 1,
    defaultTimeoutMs: 60_000,
    maxTimeoutMs: 120_000,
    source: "builtin",
  },
];

/**
 * 将已加载场景脚本转换为统一的任务注册表条目。
 *
 * @param loaded 已激活的场景脚本。
 * @returns 统一的 `RegisteredTaskScript` 元数据。
 */
function toRegisteredScenarioScript(
  loaded: LoadedScenarioScript,
): RegisteredTaskScript {
  return {
    scriptId: loaded.definition.scriptId,
    kind: loaded.definition.kind,
    fileName: loaded.definition.entryFile,
    version: loaded.definition.version,
    defaultTimeoutMs: loaded.definition.defaultTimeoutMs,
    maxTimeoutMs: loaded.definition.maxTimeoutMs,
    source: "scenario",
    ...(loaded.binding ? { scenario: loaded.binding } : {}),
    bundleId: loaded.bundleId,
    bundleVersion: loaded.bundleVersion,
    bundleDirectory: loaded.bundleDirectory,
    title: loaded.definition.title,
    ...(typeof loaded.definition.cancellable === "boolean"
      ? { cancellable: loaded.definition.cancellable }
      : {}),
  };
}

/**
 * 获取全部可信脚本（内置通用脚本 + 当前环境激活的场景包脚本）的只读元数据。
 *
 * @returns 合并后的注册脚本列表。
 */
export function listRegisteredScripts(): readonly RegisteredTaskScript[] {
  const scenarioEntries = listActiveScenarioScripts().map(
    toRegisteredScenarioScript,
  );
  return scenarioEntries.length > 0
    ? [...BUILTIN_REGISTRY, ...scenarioEntries]
    : BUILTIN_REGISTRY;
}

/**
 * 按标识获取内置或已激活场景包的可信脚本定义。
 *
 * @param scriptId 服务端下发的脚本标识。
 * @returns 匹配的脚本定义或 undefined。
 */
export function getRegisteredScript(
  scriptId: string,
): RegisteredTaskScript | undefined {
  const builtin = BUILTIN_REGISTRY.find((item) => item.scriptId === scriptId);
  if (builtin) return builtin;
  const scenario = getActiveScenarioScript(scriptId);
  return scenario ? toRegisteredScenarioScript(scenario) : undefined;
}

/**
 * 校验需要在最终执行端再次约束的脚本参数（含场景脚本 JSON Schema 与自定义 `validateParams`）。
 *
 * @param scriptId 目标脚本标识。
 * @param params 任务参数对象。
 * @param taskTimeoutMs 当前任务有效超时毫秒数。
 * @returns 合法时返回 null，否则返回稳定的错误说明。
 */
export function validateRegisteredTaskParams(
  scriptId: string,
  params: Record<string, unknown>,
  taskTimeoutMs?: number,
): string | null {
  if (scriptId === DEVICE_SCREEN_LOCK_SCRIPT_ID) {
    return isPlainObject(params) && Object.keys(params).length === 0
      ? null
      : "device.screen.lock accepts only an empty params object";
  }
  if (scriptId === "device.network.routing.apply") {
    try {
      parseNetworkRoutingPolicy(params);
      return null;
    } catch (error) {
      return error instanceof Error
        ? error.message
        : "Invalid network routing policy";
    }
  }
  if (scriptId === "device.network.routing.disable") {
    return Number.isInteger(params.generation) && Number(params.generation) >= 1
      ? null
      : "generation must be a positive integer";
  }
  if (scriptId === "device.network.switch") {
    const target = String(
      params.target ?? params.network ?? "wifi",
    ).toLowerCase();
    if (
      !["wifi", "ethernet", "carrier", "cellular", "mobile", "data"].includes(
        target,
      )
    ) {
      return "Network target must be wifi, ethernet or carrier";
    }
    if (params.timeoutMs !== undefined) {
      if (
        typeof params.timeoutMs !== "number" ||
        !Number.isFinite(params.timeoutMs) ||
        params.timeoutMs < 1_000 ||
        params.timeoutMs > 120_000
      ) {
        return "Network detection timeoutMs must be between 1000 and 120000";
      }
    }
    const detectionTimeoutMs =
      typeof params.timeoutMs === "number" ? params.timeoutMs : 20_000;
    if (
      taskTimeoutMs !== undefined &&
      taskTimeoutMs < detectionTimeoutMs + 15_000
    ) {
      return "Network task timeout must reserve 15000ms for restore and result delivery";
    }
    return null;
  }
  return validateActiveScenarioTaskParams(scriptId, params, taskTimeoutMs);
}

/**
 * 从手机客户端部署目录或已激活场景包目录读取 AutoJS 脚本正文。
 *
 * @param definition 已注册脚本定义。
 * @returns UTF-8 脚本内容。
 */
export function readRegisteredScript(definition: RegisteredTaskScript): string {
  if (definition.kind !== "autojs" || !definition.fileName) {
    throw new Error(`Task ${definition.scriptId} is not an AutoJS script`);
  }
  const activeScenario = getActiveScenarioScript(definition.scriptId);
  if (activeScenario) {
    return readScenarioBundleTextFile(
      activeScenario.bundleDirectory,
      activeScenario.definition.entryFile,
      activeScenario.manifest,
    );
  }
  if (definition.source === "scenario" && definition.bundleDirectory) {
    return readScenarioBundleTextFile(
      definition.bundleDirectory,
      definition.fileName,
    );
  }
  const currentFile = fileURLToPath(import.meta.url);
  const mobileRoot = path.resolve(path.dirname(currentFile), "..");
  const candidates = [
    path.join(mobileRoot, "task-scripts", definition.fileName),
    path.join(path.dirname(currentFile), "task-scripts", definition.fileName),
  ];
  const scriptPath = candidates.find((candidate) => fs.existsSync(candidate));
  if (!scriptPath) {
    throw new Error(`Trusted script file is missing: ${definition.fileName}`);
  }
  return fs.readFileSync(scriptPath, "utf8");
}
