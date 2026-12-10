import { execFile } from "child_process";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import dotenv from "dotenv";
import mqtt from "mqtt";

import { AdbKeyboardManager } from "./adb-keyboard.js";
import {
  buildAutoJsEngineStopScript,
  parseAutoJsEngineStopResult,
} from "./autojs-engine.js";
import { loadConfig, resolveReportChannels } from "./config.js";
import {
  DeploymentManager,
  type PendingActivation,
} from "./deployment-manager.js";
import type { DeviceDeploymentEvent } from "./deployment-protocol.js";
import { collectDeviceInfo } from "./device-info.js";
import {
  PROTOCOL_VERSION,
  isRecord,
  parseDeviceTaskRequest,
  type DeviceEventPayload,
  type DeviceInfoPayload,
  type DevicePresencePayload,
  type DeviceTaskRequest,
  type DeviceTaskResult,
  type TaskStatus,
} from "./protocol.js";
import { buildObserverScript } from "./scripts/index.js";
import {
  getRegisteredScript,
  listRegisteredScripts,
  readRegisteredScript,
  validateRegisteredTaskParams,
} from "./task-registry.js";
import {
  canPreemptRunning,
  findHighPriorityEvictionIndex,
  insertQueuedTask,
  type QueuedDeviceTask,
} from "./task-queue.js";
import {
  buildTaskStateSnapshot,
  canCancelActiveTask,
  canUsePackageFallback,
  parseTaskControlCommand,
  type DeviceTaskStateSnapshot,
} from "./task-state.js";
import { deliverPersistedTaskResult } from "./task-result-delivery.js";
import { TikTokLedger } from "./tiktok-ledger.js";
import { TikTokCommitAckGate, tikTokCommitReviewTimeoutMs } from "./tiktok-commit-ack.js";
import {
  applyTikTokPublicationCheckpoint,
  applyTikTokScriptResult,
  importLegacyTikTokState,
  markTikTokPublicationPhase,
  prepareTikTokTask,
  tikTokPostSettingsSummary,
  tikTokCreativeEvidenceSummary,
  type PreparedTikTokTask,
} from "./tiktok-policy.js";
import {
  attestTikTokNetwork,
  TikTokNetworkPolicyError,
} from "./tiktok-network-policy.js";
import { getEmqxBrokerUrl, rejectedSubscriptionTopics } from "./utils/mqtt.js";
import {
  deploymentRuntimeInfo,
  loadReleaseManifest,
} from "./release-manifest.js";
import { DEVICE_OPS } from "./ops-protocol.js";
import { DeviceOpsExecutor } from "./ops-executor.js";
import {
  DeviceOpsSessionManager,
  type DeviceOpsSessionEvent,
} from "./ops-session.js";
import { RemoteSessionPeer } from "./remote-session-peer.js";
import type { RemoteSessionEvent } from "./remote-session-protocol.js";
import { RTC_SIDECAR_RELEASE_PATH } from "./rtc-sidecar-client.js";
import { curlProbe, NetworkRoutingManager } from "./network-routing.js";
import { forceReconnectMqtt } from "./mqtt-reconnect.js";
import { AndroidNetworkChangeMonitor } from "./network-change-monitor.js";
import type { NetworkRoutingStatus } from "./network-routing.js";
import { createHttpReportError } from "./report-error.js";
import { PhoneHealthReporter } from "./phone-health.js";
import { runIphOrderPreflight } from "./iph-order-preflight.js";
import { runIphOrderPreview } from "./iph-order-preview.js";

const currentFile = fileURLToPath(import.meta.url);
const sourceDirectory = path.dirname(currentFile);
const mobileRoot = path.resolve(sourceDirectory, "..");
const logsDirectory = path.resolve(
  process.env.AUTOJS6_LOG_DIR || path.join(mobileRoot, "logs"),
);
const stateDirectory = path.resolve(
  process.env.AUTOJS6_STATE_DIR || path.join(mobileRoot, "state"),
);
const sharedStateDirectory = path.resolve(
  process.env.AUTOJS6_SHARED_STATE_DIR || stateDirectory,
);
const resultOutboxDirectory = path.join(
  sharedStateDirectory,
  "task-result-outbox",
);
const releaseManifest = loadReleaseManifest();
const runtimeDeployment = deploymentRuntimeInfo(releaseManifest);
const clientVersion = releaseManifest.packageVersion;
const rtcSidecarDigest = releaseManifest.files[RTC_SIDECAR_RELEASE_PATH];
const RESULT_OUTBOX_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const TASK_STATE_MAX_BYTES = 256 * 1024;

/** 格式化本地日期。 */
function formatLocalDate(date: Date, withTime = false): string {
  const pad = (value: number, length = 2) =>
    String(value).padStart(length, "0");
  const datePart = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  if (!withTime) return datePart;
  return `${datePart} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`;
}

/** 将控制台日志同步写入按天文件。 */
function initializeLogging(): void {
  fs.mkdirSync(logsDirectory, { recursive: true });
  const methods = {
    log: console.log.bind(console),
    error: console.error.bind(console),
    warn: console.warn.bind(console),
  };
  for (const level of Object.keys(methods) as Array<keyof typeof methods>) {
    console[level] = (...args: unknown[]) => {
      methods[level](...args);
      try {
        const filePath = path.join(
          logsDirectory,
          `${formatLocalDate(new Date())}.log`,
        );
        fs.appendFileSync(
          filePath,
          `[${formatLocalDate(new Date(), true)}] [${level.toUpperCase()}] ${args.map(String).join(" ")}\n`,
          "utf8",
        );
      } catch {
        // 日志失败不能影响守护进程。
      }
    };
  }
}

initializeLogging();
dotenv.config();

const mqttUsername = process.env.EMQX_USERNAME;
const mqttHost = process.env.EMQX_HOST;
if (!mqttUsername || !mqttHost) {
  throw new Error("EMQX_USERNAME and EMQX_HOST are required in .env");
}

const { config, configPath } = loadConfig();
const deviceId = config.deviceId || mqttUsername;
if (!/^[A-Za-z0-9._:-]{1,100}$/.test(deviceId)) {
  throw new Error(
    "deviceId may only contain letters, numbers, dot, underscore, colon and hyphen",
  );
}
const brokerUrl = getEmqxBrokerUrl();
const autojsPackageName = "org.autojs.autojs6";
const autojsAccessibilityService =
  "org.autojs.autojs6/org.autojs.autojs.core.accessibility.AccessibilityServiceUsher";
const tikTokPackageName = "com.zhiliaoapp.musically";
const tempScriptBase = process.env.TEMP_SCRIPT_DIR || "/sdcard/Download";
const tempScriptDirectory =
  process.env.AUTOJS6_TEMP_SCRIPT_DIR ||
  path.join(
    tempScriptBase,
    "one-autojs6-runtime",
    runtimeDeployment.environment,
    runtimeDeployment.lastDeploymentId || "development",
  );
const tasksTopic = `autojs6/v2/devices/${deviceId}/tasks`;
const resultsTopic = `autojs6/v2/devices/${deviceId}/results`;
const taskControlTopic = `autojs6/v2/devices/${deviceId}/task-control`;
const taskStateTopic = `autojs6/v2/devices/${deviceId}/task-state`;
const eventsTopic = `autojs6/v2/devices/${deviceId}/events`;
const presenceTopic = `autojs6/v2/devices/${deviceId}/presence`;
const infoTopic = `autojs6/v2/devices/${deviceId}/info`;
const networkRoutingStatusTopic = `autojs6/v2/devices/${deviceId}/network-routing/status`;
const deploymentCommandsTopic = `autojs6/deploy/v1/devices/${deviceId}/commands`;
const deploymentEventsTopic = `autojs6/deploy/v1/devices/${deviceId}/events`;
const opsCommandsTopic = `autojs6/ops/v1/devices/${deviceId}/commands`;
const opsEventsTopic = `autojs6/ops/v1/devices/${deviceId}/events`;
const remoteSessionCommandsTopic = `autojs6/remote/v1/devices/${deviceId}/commands`;
const remoteSessionEventsTopic = `autojs6/remote/v1/devices/${deviceId}/events`;
const deploymentRootDirectory = path.resolve(
  process.env.AUTOJS6_DEPLOYMENT_ROOT ||
    path.join(process.env.HOME || mobileRoot, ".local", "share", "one-autojs6"),
);
const deploymentReadyFile = process.env.AUTOJS6_DEPLOYMENT_READY_FILE || "";
fs.mkdirSync(tempScriptDirectory, { recursive: true });
const deviceLogId = crypto
  .createHash("sha256")
  .update(deviceId)
  .digest("hex")
  .slice(0, 12);
const reportToken = process.env.AUTOJS6_REPORT_TOKEN;
const reportChannels = resolveReportChannels(
  config.report.transport,
  process.env.AUTOJS6_REPORT_URL,
);
const usesMqttReporting = reportChannels.mqtt;
const usesHttpReporting = reportChannels.http;

if (usesHttpReporting && (!config.report.httpBaseUrl || !reportToken)) {
  throw new Error(
    "HTTP reporting requires report.httpBaseUrl and AUTOJS6_REPORT_TOKEN",
  );
}
if (config.ops.enabled && !reportToken) {
  throw new Error("WSS operations require AUTOJS6_REPORT_TOKEN");
}
if (config.remoteControl.enabled && !reportToken) {
  throw new Error("Remote-control relay requires AUTOJS6_REPORT_TOKEN");
}

/** 将旧共享目录中的 TikTok 去重历史迁移到 Termux 私有账本。 */
function migrateLegacyTikTokState(): void {
  try {
    const result = importLegacyTikTokState(
      new TikTokLedger(stateDirectory),
      "/sdcard/Download/tiktok_post_state.json",
      config.tiktok.allowedMaterialRoots,
    );
    if (result.imported) {
      console.log(
        `[TikTok] Migrated legacy reuse history (${result.materialFingerprints} media, ${result.captionFingerprints} captions)`,
      );
    }
  } catch (error) {
    console.warn(
      "[TikTok] Legacy history migration was deferred; the original file was preserved",
      error,
    );
  }
}

migrateLegacyTikTokState();

const adbKeyboardManager = new AdbKeyboardManager(
  config.tiktok.adbKeyboard,
  sharedStateDirectory,
);
try {
  if (await adbKeyboardManager.recoverOnStartup()) {
    console.log("[TikTok] Recovered input method state after interrupted task");
  }
} catch (error) {
  console.error(
    "[TikTok] Input method recovery failed; refusing to accept device tasks",
    error,
  );
  throw error;
}

/** 隐去 MQTT URL 中的认证信息，避免凭据进入控制台和本地日志。 */
function redactBrokerUrl(value: string): string {
  try {
    const parsed = new URL(value);
    if (parsed.username) parsed.username = "***";
    if (parsed.password) parsed.password = "***";
    return parsed.toString();
  } catch {
    return value.replace(/\/\/[^@/]+@/, "//***:***@");
  }
}

interface ActiveTask {
  request: DeviceTaskRequest;
  enqueuedAt: number;
  startedAt: number;
  launched: boolean;
  deadlineAt: number;
  sideEffectCommitted: boolean;
  checkpointPhase: string;
  timeoutTimer: NodeJS.Timeout | null;
  pollInterval: NodeJS.Timeout;
  tempFilePath: string;
  resultFilePath: string;
  checkpointFilePath: string;
  checkpointAckFilePath: string;
  engineStopScriptPath: string;
  engineStopResultPath: string;
  tiktok?: PreparedTikTokTask;
  adbKeyboardActive: boolean;
  cleanupPromise?: Promise<void>;
  checkpointPolling?: boolean;
  commitReviewAbort?: AbortController;
  commitAckGate?: TikTokCommitAckGate;
  commitReviewRejected?: boolean;
}

/**
 * Wait for one local same-draft release after immutable checkpoint persistence and before ACK.
 * @param current The one currently executing native task.
 * @param checkpoint Original trusted-script COMMITTING checkpoint.
 * @returns True only for unchanged legacy flow or a consumed local review on the same live draft.
 */
async function reviewTikTokCommittingCheckpoint(current: ActiveTask, checkpoint: Record<string, unknown>): Promise<boolean> {
  const timeoutMs = tikTokCommitReviewTimeoutMs(config.tiktok, current.tiktok);
  if (!timeoutMs) return true;
  if (current.commitReviewRejected || !current.tiktok) return false;
  const prepared = current.tiktok;
  const record = prepared.ledger.get(prepared.request.publicationId);
  const proof = tikTokPostSettingsSummary(record).postSettingsEvidence;
  const checkpointBinding = JSON.stringify(checkpoint);
  const isCurrent = () => {
    if (activeTask !== current || current.cleanupPromise || Date.now() >= current.deadlineAt) return false;
    try { return JSON.stringify(JSON.parse(fs.readFileSync(current.checkpointFilePath, "utf8"))) === checkpointBinding; }
    catch { return false; }
  };
  try {
    if (!record || !proof || !record.media.expectedSha256) throw new Error("COMMIT_REVIEW_INVALID_CONTEXT");
    current.commitReviewAbort ??= new AbortController();
    current.commitAckGate ??= new TikTokCommitAckGate();
    await current.commitAckGate.wait({
      action: "publish",
      phase: "COMMITTING",
      taskId: current.request.taskId,
      publicationId: record.publicationId,
      mediaSha256: record.media.expectedSha256,
      captionSha256: crypto.createHash("sha256").update(JSON.stringify({ title: record.caption.title, details: record.caption.details })).digest("hex"),
      checkpointNonce: typeof checkpoint.checkpointNonce === "string" ? checkpoint.checkpointNonce : "",
      checkpointTimestamp: typeof checkpoint.timestamp === "number" ? checkpoint.timestamp : 0,
      postSettingsEvidence: proof,
    }, {
      stateDirectory,
      enabled: true,
      timeoutMs: Math.min(timeoutMs, Math.max(0, current.deadlineAt - Date.now() - 120000)),
      signal: current.commitReviewAbort.signal,
      isCurrent,
    });
    if (!isCurrent()) throw new Error("COMMIT_REVIEW_CANCELLED");
    return true;
  } catch (error) {
    current.commitReviewRejected = true;
    const code = error instanceof Error && /^COMMIT_REVIEW_[A-Z_]+$/.test(error.message) ? error.message : "COMMIT_REVIEW_REJECTED";
    console.warn(`[TikTok] ${code}; COMMITTING was not acknowledged`);
    return false;
  }
}

interface TaskResultOutboxEntry {
  result: DeviceTaskResult;
  callbackUrl?: string;
  persistedAt: number;
}

interface ScriptResultFile {
  status: TaskStatus;
  code: string;
  message: string;
  data: unknown;
}

const taskQueue: QueuedDeviceTask[] = [];
const queuedTaskIds = new Set<string>();
const deliveringResultIds = new Set<string>();
let activeTask: ActiveTask | null = null;
let isStartingTask = false;
let iphPreviewOperation: { taskId: string; abort: AbortController } | null = null;
let startingTask: {
  request: DeviceTaskRequest;
  enqueuedAt: number;
  startedAt: number;
} | null = null;
const taskStateSessionId = crypto.randomUUID();
const taskStateSessionStartedAt = Date.now();
let taskStateRevision = 0;
let taskStateTimer: NodeJS.Timeout | null = null;
let queueSequence = 0;
let taskIntakeChain = Promise.resolve();
let taskControlIntakeChain = Promise.resolve();
let deploymentIntakeChain = Promise.resolve();
let remoteSessionIntakeChain = Promise.resolve();
let remoteSessionPeer: RemoteSessionPeer | null = null;
let observerWatcher: NodeJS.Timeout | null = null;
let observersStarted = false;
let heartbeatTimer: NodeJS.Timeout | null = null;
let resultOutboxRetryTimer: NodeJS.Timeout | null = null;
let deploymentBlockId: string | null = null;
const lastPublishedEvents = new Map<
  string,
  { key: string; timestamp: number }
>();

/** 构造最小在线状态消息。 */
function presence(status: "ONLINE" | "OFFLINE"): DevicePresencePayload {
  return {
    protocolVersion: PROTOCOL_VERSION,
    deviceId,
    status,
    timestamp: Date.now(),
  };
}

// 静态信息 Promise 在进程生命周期内只创建一次；MQTT 重连只复用结果。
const deviceInfoPromise: Promise<DeviceInfoPayload> = collectDeviceInfo(
  deviceId,
  clientVersion,
  listRegisteredScripts().filter(({ scriptId }) =>
    config.security.allowedScriptIds.includes(scriptId),
  ).map(({ scriptId, version }) => ({
    scriptId,
    version,
  })),
  runtimeDeployment,
  { enabled: config.ops.enabled, operations: [...DEVICE_OPS] },
);

const mqttClient = mqtt.connect(brokerUrl, {
  protocolVersion: 5,
  manualConnect: true,
  clean: false,
  clientId: deviceId,
  properties: { sessionExpiryInterval: config.mqtt.sessionExpirySeconds },
  ...(usesMqttReporting
    ? {
        will: {
          topic: presenceTopic,
          payload: JSON.stringify(presence("OFFLINE")),
          qos: config.mqtt.qos,
          retain: true,
        },
      }
    : {}),
});

/** Publish the current privacy-safe task stack as a retained MQTT snapshot. */
function publishTaskState(): void {
  taskStateRevision += 1;
  const snapshot = buildTaskStateSnapshot({
    deviceId,
    sessionId: taskStateSessionId,
    sessionStartedAt: taskStateSessionStartedAt,
    revision: taskStateRevision,
    timestamp: Date.now(),
    active: activeTask
      ? {
          request: activeTask.request,
          enqueuedAt: activeTask.enqueuedAt,
          startedAt: activeTask.startedAt,
          launched: activeTask.launched,
        }
      : iphPreviewOperation && startingTask ? { ...startingTask, launched: true } : null,
    starting: iphPreviewOperation ? null : startingTask,
    queue: taskQueue,
  });
  const serialized = JSON.stringify(snapshot);
  if (Buffer.byteLength(serialized, "utf8") > TASK_STATE_MAX_BYTES) {
    console.error("[TASK] Refused oversized task state snapshot");
    return;
  }
  if (mqttClient.connected) {
    mqttClient.publish(taskStateTopic, serialized, {
      qos: 1,
      retain: true,
    });
  }
  void postReport("task-state", snapshot).catch((error) =>
    console.warn("[TASK] HTTPS task state upload failed", error),
  );
}

/** Mark one dequeued task as preparing and refresh the retained stack. */
function markTaskStarting(request: DeviceTaskRequest, enqueuedAt: number): void {
  isStartingTask = true;
  startingTask = { request, enqueuedAt, startedAt: Date.now() };
  publishTaskState();
}

/** Clear the short preparation phase and refresh the retained stack. */
function clearTaskStarting(taskId: string): void {
  if (startingTask?.request.taskId === taskId) startingTask = null;
  isStartingTask = false;
  publishTaskState();
}

/** 强制管理 MQTT 套接字按当前默认路由重新建立。 */
function reconnectManagementMqtt(): Promise<void> {
  return forceReconnectMqtt(mqttClient);
}

/** 上报不含公网 IP 的最新分流运行状态，并用 retained 消息覆盖旧状态。 */
function publishNetworkRoutingStatus(status: NetworkRoutingStatus): void {
  const payload = { protocolVersion: 1 as const, deviceId, ...status };
  if (mqttClient.connected) {
    mqttClient.publish(networkRoutingStatusTopic, JSON.stringify(payload), {
      qos: config.mqtt.qos,
      retain: true,
    });
  }
  void postReport("network-routing", payload).catch((error) =>
    console.warn("[NETWORK_ROUTING] HTTPS status upload failed", error),
  );
}

const networkRoutingManager = new NetworkRoutingManager(sharedStateDirectory, {
  readRoot: readRootCommand,
  runRoot: runRootCommand,
  reconnectManagement: reconnectManagementMqtt,
  probe: curlProbe,
  now: () => Date.now(),
  reportStatus: publishNetworkRoutingStatus,
});

const networkChangeMonitor = new AndroidNetworkChangeMonitor(
  () => networkRoutingManager.checkDrift("NETWORK_CHANGE"),
  {
    onWarning: (message, error) =>
      console.warn(`[NETWORK_ROUTING] ${message}`, error || ""),
  },
);

try {
  await networkRoutingManager.restoreOnStartup();
} catch (error) {
  console.error("[NETWORK_ROUTING] Startup restore is degraded", error);
}
networkChangeMonitor.start();
process.once("exit", () => networkChangeMonitor.stop());
setInterval(
  () =>
    void networkRoutingManager
      .checkDrift()
      .catch((error) =>
        console.warn("[NETWORK_ROUTING] Drift check failed", error),
      ),
  60_000,
);

/** 将设备上报发送到配置的 HTTPS 接口。 */
async function postReport(
  kind:
    | "presence"
    | "info"
    | "event"
    | "deployment"
    | "network-routing"
    | "task-state",
  payload:
    | DevicePresencePayload
    | DeviceInfoPayload
    | DeviceEventPayload
    | DeviceDeploymentEvent
    | DeviceTaskStateSnapshot
    | (NetworkRoutingStatus & { protocolVersion: 1; deviceId: string }),
): Promise<void> {
  if (!usesHttpReporting || !config.report.httpBaseUrl || !reportToken) return;
  const response = await fetch(`${config.report.httpBaseUrl}/report/${kind}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Device-Token": reportToken,
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(config.report.requestTimeoutMs),
  });
  const responseBody: unknown = await response.json().catch(() => null);
  if (!response.ok || !isRecord(responseBody) || responseBody.ok !== true) {
    throw createHttpReportError(response.status, responseBody);
  }
}

/** 发送设备上报；双通道模式复用完全相同的 eventId 和载荷。 */
function publishReport(
  kind: "presence" | "info" | "event",
  topic: string,
  payload: DevicePresencePayload | DeviceInfoPayload | DeviceEventPayload,
  retain = false,
): void {
  if (usesMqttReporting && mqttClient.connected) {
    mqttClient.publish(topic, JSON.stringify(payload), {
      qos: config.mqtt.qos,
      retain,
    });
  }
  if (usesHttpReporting) {
    void postReport(kind, payload).catch((error) =>
      console.warn(`[REPORT] ${kind} HTTP upload failed`, error),
    );
  }
}

/** 使用 `su -c` 执行仅由本地代码构造的 Android 命令。 */
function runRootCommand(command: string): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile("su", ["-c", command], (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

/** 等待固定时长，不阻塞 Node.js 事件循环。 */
function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

/** 使用 `su -c` 读取仅由本地代码构造的 Android 命令输出。 */
function readRootCommand(command: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "su",
      ["-c", command],
      { encoding: "utf8", maxBuffer: 1024 * 1024 },
      (error, stdout) => {
        if (error) reject(error);
        else resolve(String(stdout));
      },
    );
  });
}

/** 为本地生成的路径添加 POSIX shell 单引号。 */
function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

/** 确保固定 AutoJS6 无障碍组件在强制终止脚本后重新启用。 */
async function ensureAutoJsAccessibilityService(): Promise<void> {
  const raw = (
    await readRootCommand("settings get secure enabled_accessibility_services")
  ).trim();
  const current = raw && raw !== "null" ? raw : "";
  const components = current ? current.split(":").filter(Boolean) : [];
  if (
    components.some(
      (component) => !/^[A-Za-z0-9._]+\/[A-Za-z0-9._]+$/.test(component),
    )
  ) {
    throw new Error("AUTOJS_ACCESSIBILITY_SETTINGS_INVALID");
  }
  if (!components.includes(autojsAccessibilityService)) {
    const next = [...components, autojsAccessibilityService].join(":");
    await runRootCommand(
      `settings put secure enabled_accessibility_services ${shellQuote(next)}`,
    );
  }
  const enabled = (
    await readRootCommand("settings get secure accessibility_enabled")
  ).trim();
  if (enabled !== "1") {
    await runRootCommand("settings put secure accessibility_enabled 1");
  }
}

/** 将设备事件按配置防抖后发布。 */
function publishEvent(value: unknown): void {
  if (!isRecord(value) || typeof value.type !== "string") return;
  const allowedTypes = ["battery", "network", "sms", "notification"] as const;
  if (!allowedTypes.some((type) => type === value.type)) return;
  const timestamp =
    typeof value.timestamp === "number" ? value.timestamp : Date.now();
  const data = isRecord(value.data) ? value.data : {};
  const eventConfig = config.events[value.type as keyof typeof config.events];
  const debounceMs = eventConfig?.debounceMs ?? 1000;
  const key = JSON.stringify(data);
  const previous = lastPublishedEvents.get(value.type);
  if (
    previous &&
    previous.key === key &&
    Date.now() - previous.timestamp < debounceMs
  ) {
    return;
  }
  lastPublishedEvents.set(value.type, { key, timestamp: Date.now() });
  const payload: DeviceEventPayload = {
    protocolVersion: PROTOCOL_VERSION,
    eventId: crypto.randomUUID(),
    deviceId,
    type: value.type as DeviceEventPayload["type"],
    timestamp,
    data,
  };
  publishReport("event", eventsTopic, payload);
}

/** 启动配置文件指定的本地事件监听脚本。 */
async function applyObserverConfig(): Promise<void> {
  if (observerWatcher) clearInterval(observerWatcher);
  observerWatcher = null;
  const observerControlPath = path.join(
    tempScriptDirectory,
    "autojs_observer.instance",
  );
  const observerInstanceId = crypto.randomUUID();
  const localControlPath = path.join(
    sourceDirectory,
    "local_autojs_observer.instance",
  );
  fs.writeFileSync(localControlPath, observerInstanceId, "utf8");
  const enabled = Object.values(config.events).some((item) => item.enabled);
  if (!enabled) {
    await runRootCommand(
      `cp ${shellQuote(localControlPath)} ${shellQuote(observerControlPath)} && chmod 600 ${shellQuote(observerControlPath)} && rm -f ${shellQuote(localControlPath)}`,
    );
    return;
  }
  await ensureAutoJsAccessibilityService();

  const observerPath = path.join(tempScriptDirectory, "autojs_observer.js");
  const eventPath = path.join(tempScriptDirectory, "autojs_events.txt");
  const processingEventPath = path.join(
    tempScriptDirectory,
    "autojs_events.processing",
  );
  const localPath = path.join(sourceDirectory, "local_autojs_observer.js");
  fs.writeFileSync(
    localPath,
    buildObserverScript(
      eventPath,
      config.events,
      observerControlPath,
      observerInstanceId,
    ),
    "utf8",
  );
  await runRootCommand(
    `cp ${shellQuote(localControlPath)} ${shellQuote(observerControlPath)} && cp ${shellQuote(localPath)} ${shellQuote(observerPath)} && chmod 600 ${shellQuote(observerControlPath)} ${shellQuote(observerPath)} && rm -f ${shellQuote(localControlPath)} ${shellQuote(localPath)} ${shellQuote(eventPath)} ${shellQuote(processingEventPath)} && am start -n ${autojsPackageName}/org.autojs.autojs.external.open.RunIntentActivity -d file://${observerPath} -t text/javascript`,
  );

  observerWatcher = setInterval(() => {
    if (!fs.existsSync(eventPath)) return;
    try {
      fs.renameSync(eventPath, processingEventPath);
      let content = "";
      try {
        content = fs.readFileSync(processingEventPath, "utf8");
      } finally {
        fs.rmSync(processingEventPath, { force: true });
      }
      for (const line of content.split("\n").filter(Boolean)) {
        try {
          publishEvent(JSON.parse(line) as unknown);
        } catch (error) {
          console.warn("[EVENT] Ignored malformed observer line", error);
        }
      }
    } catch (error) {
      console.error("[EVENT] Failed to read observer result", error);
    }
  }, 1000);
}

/** 返回单个任务结果的本地 outbox 文件。 */
function resultOutboxPath(taskId: string): string {
  return path.join(resultOutboxDirectory, `${taskId}.json`);
}

/** 在任何网络发送之前原子保存任务终态。 */
function persistTaskResult(entry: TaskResultOutboxEntry): void {
  fs.mkdirSync(resultOutboxDirectory, { recursive: true });
  const targetPath = resultOutboxPath(entry.result.taskId);
  const temporaryPath = `${targetPath}.${process.pid}.tmp`;
  fs.writeFileSync(temporaryPath, JSON.stringify(entry), "utf8");
  fs.renameSync(temporaryPath, targetPath);
}

/** 删除已经被至少一个可信通道确认的任务结果。 */
function removePersistedTaskResult(taskId: string): void {
  fs.rmSync(resultOutboxPath(taskId), { force: true });
}

/** 通过 MQTT QoS 1 发布并等待 Broker PUBACK。 */
function publishTaskResultMqtt(result: DeviceTaskResult): Promise<void> {
  return publishMqttWithAck(resultsTopic, result, false);
}

/** 通过 MQTT QoS 配置发布任意可信载荷并等待 PUBACK。 */
function publishMqttWithAck(
  topic: string,
  payload: unknown,
  retain: boolean,
): Promise<void> {
  if (!mqttClient.connected)
    return Promise.reject(new Error("MQTT client is disconnected"));
  return new Promise((resolve, reject) => {
    mqttClient.publish(
      topic,
      JSON.stringify(payload),
      { qos: config.mqtt.qos, retain },
      (error) => {
        if (error) reject(error);
        else resolve();
      },
    );
  });
}

/** 通过固定 MQTT QoS 1 发布独立健康遥测并等待 PUBACK。 */
function publishPhoneHealthMqtt(
  topic: string,
  payload: unknown,
): Promise<void> {
  if (!mqttClient.connected)
    return Promise.reject(new Error("MQTT client is disconnected"));
  return new Promise((resolve, reject) => {
    mqttClient.publish(
      topic,
      JSON.stringify(payload),
      { qos: 1, retain: false },
      (error) => {
        if (error) reject(error);
        else resolve();
      },
    );
  });
}

const phoneHealthReporter = new PhoneHealthReporter(
  config.phoneHealthTelemetry,
  sharedStateDirectory,
  publishPhoneHealthMqtt,
);

/** 通过带设备令牌的 HTTP callback 发送任务结果。 */
async function postTaskResult(entry: TaskResultOutboxEntry): Promise<void> {
  if (!entry.callbackUrl || !reportToken || !config.report.httpBaseUrl) {
    throw new Error("Authenticated HTTP callback is not configured");
  }
  const callbackUrl = new URL(entry.callbackUrl);
  if (callbackUrl.protocol !== "https:") {
    throw new Error("Task callback URL must use HTTPS");
  }
  const trustedReportOrigin = new URL(config.report.httpBaseUrl).origin;
  if (callbackUrl.origin !== trustedReportOrigin) {
    throw new Error(
      "Task callback origin does not match the trusted report origin",
    );
  }
  const response = await fetch(callbackUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Device-Token": reportToken,
    },
    body: JSON.stringify(entry.result),
    signal: AbortSignal.timeout(config.report.requestTimeoutMs),
  });
  const responseBody: unknown = await response.json().catch(() => null);
  if (!response.ok || !isRecord(responseBody) || responseBody.ok !== true) {
    throw new Error(`HTTP task callback rejected (${response.status})`);
  }
}

/** Deliver through MQTT, but require HTTP authority whenever callbackUrl exists. */
async function deliverTaskResult(entry: TaskResultOutboxEntry): Promise<void> {
  const taskId = entry.result.taskId;
  if (deliveringResultIds.has(taskId)) return;
  deliveringResultIds.add(taskId);
  try {
    const delivered = await deliverPersistedTaskResult({
      callbackRequired: Boolean(entry.callbackUrl),
      mqtt:
        usesMqttReporting && mqttClient.connected
          ? () => publishTaskResultMqtt(entry.result)
          : undefined,
      http: entry.callbackUrl ? () => postTaskResult(entry) : undefined,
    });
    if (delivered) removePersistedTaskResult(taskId);
  } catch (error) {
    console.warn(`[TASK] Result delivery pending for ${taskId}`, error);
  } finally {
    deliveringResultIds.delete(taskId);
  }
}

/** 从本地 outbox 读取一条由本进程生成的结果。 */
function readTaskResultOutboxEntry(filePath: string): TaskResultOutboxEntry {
  const parsed: unknown = JSON.parse(fs.readFileSync(filePath, "utf8"));
  if (
    !isRecord(parsed) ||
    !isRecord(parsed.result) ||
    typeof parsed.result.taskId !== "string" ||
    typeof parsed.persistedAt !== "number"
  ) {
    throw new Error("Invalid task result outbox entry");
  }
  return parsed as unknown as TaskResultOutboxEntry;
}

/** 重放尚未被任一可信通道确认的任务终态。 */
async function replayTaskResultOutbox(): Promise<void> {
  fs.mkdirSync(resultOutboxDirectory, { recursive: true });
  const now = Date.now();
  for (const fileName of fs.readdirSync(resultOutboxDirectory)) {
    if (!fileName.endsWith(".json")) continue;
    const filePath = path.join(resultOutboxDirectory, fileName);
    try {
      const entry = readTaskResultOutboxEntry(filePath);
      if (now - entry.persistedAt > RESULT_OUTBOX_MAX_AGE_MS) {
        fs.rmSync(filePath, { force: true });
        continue;
      }
      await deliverTaskResult(entry);
    } catch (error) {
      console.warn(
        `[TASK] Ignored corrupt result outbox file ${fileName}`,
        error,
      );
      fs.rmSync(filePath, { force: true });
    }
  }
}

/** 构造、持久化并异步投递统一任务结果。 */
function publishTaskResult(
  request: DeviceTaskRequest,
  startedAt: number,
  status: TaskStatus,
  code: string,
  message: string,
  data: unknown = null,
): void {
  const finishedAt = Date.now();
  const result: DeviceTaskResult = {
    protocolVersion: PROTOCOL_VERSION,
    taskId: request.taskId,
    deviceId,
    scriptId: request.scriptId,
    status,
    code,
    message,
    data,
    startedAt,
    finishedAt,
    durationMs: Math.max(0, finishedAt - startedAt),
    traceId: request.traceId,
  };
  const entry: TaskResultOutboxEntry = {
    result,
    callbackUrl: request.callbackUrl,
    persistedAt: Date.now(),
  };
  persistTaskResult(entry);
  void deliverTaskResult(entry);
}

/** 从脚本结果文件中解析统一字段。 */
function parseResultFile(content: string): ScriptResultFile {
  const parsed: unknown = JSON.parse(content);
  if (!isRecord(parsed)) throw new Error("Result file must contain an object");
  const allowedStatuses: TaskStatus[] = [
    "SUCCESS",
    "FAILURE",
    "TIMEOUT",
    "REJECTED",
    "CANCELLED",
  ];
  const status = allowedStatuses.includes(parsed.status as TaskStatus)
    ? (parsed.status as TaskStatus)
    : "FAILURE";
  return {
    status,
    code:
      typeof parsed.code === "string"
        ? parsed.code
        : status === "SUCCESS"
          ? "OK"
          : "SCRIPT_FAILED",
    message:
      typeof parsed.message === "string" ? parsed.message : "Task finished",
    data: parsed.data ?? null,
  };
}

/** 从策略异常中提取不含路径和文案的稳定错误码。 */
function tikTokPolicyError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const code = message.split(":", 1)[0];
  return /^[A-Z0-9_]{3,80}$/.test(code) ? code : "INVALID_TIKTOK_PARAMS";
}

/** 从网络门禁异常中提取不包含地址信息的稳定错误码。 */
function tikTokNetworkPolicyError(error: unknown): string {
  return error instanceof TikTokNetworkPolicyError
    ? error.code
    : "TIKTOK_NETWORK_PROBE_FAILED";
}

/**
 * Remove private account, material paths and captions from a script result.
 * @param value Original script result.
 * @param prepared Bound publication whose persisted proof may be exposed.
 * @returns Sanitized status, links and optional validated post settings.
 */
function sanitizeTikTokResult(value: unknown, prepared?: PreparedTikTokTask): unknown {
  if (!isRecord(value)) return value;
  const account = isRecord(value.account) ? value.account : {};
  const media = isRecord(value.media) ? value.media : {};
  const post = isRecord(value.post) ? value.post : {};
  const record = prepared?.ledger.get(prepared.request.publicationId);
  return {
    contractVersion: value.contractVersion,
    action: value.action,
    publicationId: value.publicationId,
    phase: value.phase,
    outcome: value.outcome,
    published: value.published === true,
    retrySafe: value.retrySafe === true,
    nextAction: value.nextAction,
    account: {
      verified: account.verified === true,
      matched:
        account.matched === undefined
          ? account.verified === true
          : account.matched === true,
    },
    media: {
      kind: media.kind,
      size: media.size,
      metadata: media.metadata,
    },
    post: {
      shareUrl: post.shareUrl,
      canonicalUrl: post.canonicalUrl,
      postId: post.postId,
      postType: post.postType,
      verified: post.verified === true,
    },
    warnings: Array.isArray(value.warnings) ? value.warnings : [],
    error: value.error ?? null,
    success: value.success === true,
    postUrl: value.postUrl,
    mediaType: value.mediaType,
    ...tikTokPostSettingsSummary(record),
    ...tikTokCreativeEvidenceSummary(record),
    ...(record?.postSettings ? {
      phase: record.phase,
      outcome: record.outcome,
      published: ["POST_CONFIRMED", "LINK_CONFIRMED"].includes(record.phase),
      success: record.outcome === "SUCCESS",
      retrySafe: record.outcome !== "PUBLISH_OUTCOME_UNKNOWN" &&
        !["COMMITTING", "SUBMITTED", "POST_CONFIRMED", "LINK_CONFIRMED"].includes(record.phase),
      nextAction: record.phase === "LINK_CONFIRMED" ? "none" :
        record.outcome === "PUBLISH_OUTCOME_UNKNOWN" ||
        ["COMMITTING", "SUBMITTED", "POST_CONFIRMED"].includes(record.phase) ? "recover" : "publish",
    } : {}),
  };
}

/** 将私有 TikTok 发布记录转换为可安全回传的结构化结果。 */
function tikTokPublicationResult(prepared: PreparedTikTokTask): unknown {
  const record =
    prepared.ledger.get(prepared.request.publicationId) ?? prepared.publication;
  if (!record) {
    return {
      contractVersion: 2,
      action: prepared.request.action,
      publicationId: prepared.request.publicationId,
      phase: "PREFLIGHT",
      outcome: "READY",
      published: false,
      retrySafe: true,
      nextAction: "publish",
    };
  }
  const committed = [
    "COMMITTING",
    "SUBMITTED",
    "POST_CONFIRMED",
    "LINK_CONFIRMED",
  ].includes(record.phase);
  const uncertain = record.outcome === "PUBLISH_OUTCOME_UNKNOWN";
  const published = ["POST_CONFIRMED", "LINK_CONFIRMED"].includes(record.phase);
  const canonicalUrl = record.canonicalUrl || record.postUrl || "";
  return {
    contractVersion: 2,
    action: prepared.request.action,
    publicationId: record.publicationId,
    phase: record.phase,
    outcome: record.outcome,
    published,
    retrySafe: !committed && !uncertain,
    nextAction:
      record.phase === "LINK_CONFIRMED"
        ? "none"
        : committed || uncertain
          ? "recover"
          : "publish",
    account: {
      verified: record.account !== "LEGACY_UNVERIFIED",
      matched: record.account !== "LEGACY_UNVERIFIED",
    },
    media: {
      kind: record.media.kind,
      size: record.media.size,
    },
    post: {
      shareUrl: record.shareUrl || canonicalUrl,
      canonicalUrl,
      postId: record.postId || "",
      postType: record.media.kind === "image" ? "photo" : "video",
      verified: record.phase === "LINK_CONFIRMED",
    },
    error: record.errorCode
      ? {
          code: record.errorCode,
          message: "TikTok publication requires attention",
        }
      : null,
    success: record.phase === "LINK_CONFIRMED",
    postUrl: canonicalUrl,
    mediaType: record.media.kind,
    ...tikTokPostSettingsSummary(record),
    ...tikTokCreativeEvidenceSummary(record),
  };
}

/** 将无需启动 AutoJS 的 TikTok 查询或幂等命中直接完成。 */
function completePreparedTikTokTask(
  request: DeviceTaskRequest,
  prepared: PreparedTikTokTask,
  startedAt: number,
): void {
  const cached = prepared.decision === "CACHED";
  publishTaskResult(
    request,
    startedAt,
    "SUCCESS",
    cached ? "POST_ALREADY_CONFIRMED" : "PUBLICATION_STATUS",
    cached
      ? "TikTok publication was already completed; no new post was created"
      : "TikTok publication status loaded from the private device ledger",
    tikTokPublicationResult(prepared),
  );
  queuedTaskIds.delete(request.taskId);
  clearTaskStarting(request.taskId);
  setTimeout(processNextTask, 100);
}

/** 将 TikTok 执行失败写入私有账本；账本故障不覆盖原任务结果。 */
function recordTikTokFailure(
  prepared: PreparedTikTokTask | undefined,
  code: string,
  published = false,
): void {
  if (!prepared?.publication) return;
  try {
    applyTikTokScriptResult(prepared, {
      contractVersion: 2,
      publicationId: prepared.request.publicationId,
      code,
      published,
    });
  } catch (error) {
    console.warn(
      "[TikTok] Failed to update the private publication ledger",
      error,
    );
  }
}

/** 清理当前任务、恢复输入法并在完成后调度下一项。 */
async function cleanupActiveTask(): Promise<void> {
  const current = activeTask;
  if (!current) return;
  current.commitReviewAbort?.abort();
  if (current.cleanupPromise) return current.cleanupPromise;
  if (current.timeoutTimer) clearTimeout(current.timeoutTimer);
  clearInterval(current.pollInterval);
  current.timeoutTimer = null;
  current.cleanupPromise = (async () => {
    if (current.adbKeyboardActive || adbKeyboardManager.hasPendingRecovery()) {
      await adbKeyboardManager.restore();
      current.adbKeyboardActive = false;
    }
    for (const filePath of [
      current.tempFilePath,
      current.resultFilePath,
      current.checkpointFilePath,
      current.checkpointAckFilePath,
      current.engineStopScriptPath,
      current.engineStopResultPath,
    ]) {
      await runRootCommand(`rm -f ${shellQuote(filePath)}`).catch((error) =>
        console.warn(`[TASK] Failed to remove ${filePath}`, error),
      );
    }
    queuedTaskIds.delete(current.request.taskId);
    if (activeTask === current) {
      activeTask = null;
      publishTaskState();
    }
    setTimeout(processNextTask, 100);
  })().catch((error) => {
    console.error(
      "[TikTok] Input method restore failed; restarting client before another task",
      error,
    );
    setTimeout(() => process.exit(1), 250);
  });
  return current.cleanupPromise;
}

/** 通过一个独立 AutoJS6 控制引擎停止指定任务脚本。 */
async function stopActiveTaskEngine(current: ActiveTask): Promise<boolean> {
  const localStopPath = path.join(
    sourceDirectory,
    `local_autojs_stop_${current.request.taskId}.js`,
  );
  fs.writeFileSync(
    localStopPath,
    buildAutoJsEngineStopScript(
      current.tempFilePath,
      current.engineStopResultPath,
    ),
    "utf8",
  );
  try {
    await ensureAutoJsAccessibilityService();
    await runRootCommand(
      `rm -f ${shellQuote(current.engineStopResultPath)} && cp ${shellQuote(localStopPath)} ${shellQuote(current.engineStopScriptPath)} && chmod 600 ${shellQuote(current.engineStopScriptPath)} && rm -f ${shellQuote(localStopPath)} && am start -n ${autojsPackageName}/org.autojs.autojs.external.open.RunIntentActivity -d file://${current.engineStopScriptPath} -t text/javascript`,
    );
    for (let attempt = 0; attempt < 25; attempt += 1) {
      if (fs.existsSync(current.engineStopResultPath)) {
        const result = parseAutoJsEngineStopResult(
          fs.readFileSync(current.engineStopResultPath, "utf8"),
        );
        return result.stopped && result.matchedEngines === 1;
      }
      await delay(200);
    }
    return false;
  } finally {
    fs.rmSync(localStopPath, { force: true });
  }
}

/**
 * 优先停止指定任务引擎；失败时才终止 AutoJS6 整包并恢复无障碍。
 */
async function terminateActiveTask(
  current: ActiveTask,
  allowPackageFallback = true,
): Promise<boolean> {
  try {
    if (await stopActiveTaskEngine(current)) {
      console.log(`[TASK] Stopped task engine ${current.request.taskId}`);
      return true;
    }
    console.warn(`[TASK] Target engine was not stopped ${current.request.taskId}`);
  } catch (error) {
    console.warn(
      `[TASK] Target engine stop failed ${current.request.taskId}`,
      error,
    );
  }
  if (
    !canUsePackageFallback(
      allowPackageFallback,
      current.request.taskId,
      activeTask?.request.taskId || null,
      Boolean(current.cleanupPromise),
    )
  ) {
    console.warn(
      `[TASK] Refused package fallback without a current exact task binding ${current.request.taskId}`,
    );
    return false;
  }
  try {
    await runRootCommand(`am force-stop ${autojsPackageName}`);
    await delay(500);
    await ensureAutoJsAccessibilityService();
    console.warn(
      `[TASK] AutoJS6 package fallback was required for ${current.request.taskId}`,
    );
    return true;
  } catch (error) {
    console.error(
      `[TASK] Failed to terminate ${current.request.taskId}; queue remains blocked`,
      error,
    );
    return false;
  }
}

/** 终止超过本机执行时限的运行中任务。 */
async function timeoutActiveTask(current: ActiveTask): Promise<void> {
  if (activeTask !== current) return;
  if (!(await terminateActiveTask(current))) {
    current.timeoutTimer = setTimeout(
      () => void timeoutActiveTask(current),
      1000,
    );
    return;
  }
  if (activeTask !== current) return;
  recordTikTokFailure(
    current.tiktok,
    current.sideEffectCommitted ? "PUBLISH_OUTCOME_UNKNOWN" : "TASK_TIMEOUT",
  );
  publishTaskResult(
    current.request,
    current.startedAt,
    "TIMEOUT",
    current.sideEffectCommitted ? "PUBLISH_OUTCOME_UNKNOWN" : "TASK_TIMEOUT",
    current.sideEffectCommitted
      ? "TikTok publish crossed the commit boundary before timing out; do not retry publish"
      : `Script exceeded ${Math.max(0, current.deadlineAt - current.startedAt)}ms and was terminated`,
    current.sideEffectCommitted
      ? current.tiktok
        ? tikTokPublicationResult(current.tiktok)
        : {
            contractVersion: 2,
            action: "publish",
            publicationId:
              typeof current.request.params.publicationId === "string"
                ? current.request.params.publicationId
                : current.request.taskId,
            phase: current.checkpointPhase || "COMMITTING",
            outcome: "UNKNOWN",
            published: false,
            retrySafe: false,
            nextAction: "recover",
          }
      : null,
  );
  await cleanupActiveTask();
  setTimeout(() => void applyObserverConfig(), 2000);
}

/** 根据剩余截止时间为运行中任务安装超时定时器。 */
function scheduleActiveTaskTimeout(current: ActiveTask): void {
  if (current.timeoutTimer) clearTimeout(current.timeoutTimer);
  current.timeoutTimer = setTimeout(
    () => void timeoutActiveTask(current),
    Math.max(1, current.deadlineAt - Date.now()),
  );
}

/** 显式中断当前任务并让不低于其优先级的新任务优先执行。 */
async function preemptActiveTask(incoming: DeviceTaskRequest): Promise<void> {
  const current = activeTask;
  if (!current) return;
  if (!current.launched) return;
  if (current.cleanupPromise) return;
  if (
    current.sideEffectCommitted &&
    canPreemptRunning(incoming, current.request, false)
  ) {
    console.warn(
      `[TASK] Deferred preemption of ${current.request.taskId}; TikTok publish is past the commit boundary`,
    );
    return;
  }
  if (
    !canPreemptRunning(incoming, current.request, current.sideEffectCommitted)
  )
    return;
  if (current.timeoutTimer) {
    clearTimeout(current.timeoutTimer);
    current.timeoutTimer = null;
  }
  if (!(await terminateActiveTask(current))) {
    if (activeTask === current) scheduleActiveTaskTimeout(current);
    return;
  }
  if (activeTask !== current) return;
  recordTikTokFailure(current.tiktok, "PREEMPTED_BY_TASK");
  publishTaskResult(
    current.request,
    current.startedAt,
    "CANCELLED",
    "PREEMPTED_BY_TASK",
    `Task was preempted by ${incoming.taskId}`,
    { preemptedByTaskId: incoming.taskId },
  );
  await cleanupActiveTask();
  setTimeout(() => void applyObserverConfig(), 2000);
}

/** Cancel one queued or running task after a trusted MQTT control command. */
async function handleTaskControl(value: unknown): Promise<void> {
  let command;
  try {
    command = parseTaskControlCommand(value);
  } catch (error) {
    console.warn("[TASK] Ignored malformed task control command", error);
    return;
  }
  if (command.expiresAt <= Date.now()) {
    console.warn("[TASK] Ignored expired task control command");
    return;
  }

  const queuedIndex = taskQueue.findIndex(
    ({ request }) => request.taskId === command.taskId,
  );
  if (queuedIndex >= 0) {
    const [queued] = taskQueue.splice(queuedIndex, 1);
    queuedTaskIds.delete(queued.request.taskId);
    publishTaskResult(
      queued.request,
      Date.now(),
      "CANCELLED",
      "OPERATOR_CANCELLED",
      "Task was cancelled before execution",
      { commandId: command.commandId, retrySafe: true },
    );
    publishTaskState();
    return;
  }

  if (iphPreviewOperation?.taskId === command.taskId) {
    iphPreviewOperation.abort.abort();
    return;
  }

  const current = activeTask;
  if (
    !current ||
    !canCancelActiveTask(
      command.taskId,
      current.request.taskId,
      current.launched,
      Boolean(current.cleanupPromise),
    )
  ) {
    publishTaskState();
    return;
  }
  if (current.timeoutTimer) {
    clearTimeout(current.timeoutTimer);
    current.timeoutTimer = null;
  }
  if (!(await terminateActiveTask(current, false))) {
    if (activeTask === current) scheduleActiveTaskTimeout(current);
    return;
  }
  if (activeTask !== current) return;
  const resultCode = current.sideEffectCommitted
    ? "PUBLISH_OUTCOME_UNKNOWN"
    : "OPERATOR_CANCELLED";
  recordTikTokFailure(current.tiktok, resultCode, current.sideEffectCommitted);
  publishTaskResult(
    current.request,
    current.startedAt,
    "CANCELLED",
    resultCode,
    current.sideEffectCommitted
      ? "Task was stopped after its external side effect may have been committed"
      : "Task was cancelled by an operator",
    {
      commandId: command.commandId,
      retrySafe: !current.sideEffectCommitted,
    },
  );
  await cleanupActiveTask();
  setTimeout(() => void applyObserverConfig(), 2000);
}

/** 取消部署进入排空态前已经排队但尚未启动的业务任务。 */
function cancelQueuedTasksForDeployment(deploymentId: string): void {
  while (taskQueue.length > 0) {
    const queued = taskQueue.shift();
    if (!queued) continue;
    queuedTaskIds.delete(queued.request.taskId);
    publishTaskResult(
      queued.request,
      Date.now(),
      "CANCELLED",
      "DEPLOYMENT_DRAINING",
      `Task was cancelled because deployment ${deploymentId} entered drain mode`,
      { deploymentId },
    );
  }
  publishTaskState();
}

/** 强制部署时停止当前任务，并确认设备级清理已经完成。 */
async function forceStopActiveTaskForDeployment(
  deploymentId: string,
): Promise<boolean> {
  iphPreviewOperation?.abort.abort();
  for (
    let attempt = 0;
    isStartingTask && !activeTask && attempt < 40;
    attempt += 1
  ) {
    await delay(250);
  }
  const current = activeTask;
  if (!current) {
    if (isStartingTask) return false;
    try {
      await adbKeyboardManager.recoverOnStartup({
        attempts: 3,
        initialDelayMs: 250,
        maximumDelayMs: 1000,
      });
      fs.rmSync(tempScriptDirectory, { recursive: true, force: true });
      fs.mkdirSync(tempScriptDirectory, { recursive: true });
      return !adbKeyboardManager.hasPendingRecovery();
    } catch {
      return false;
    }
  }
  if (current.timeoutTimer) {
    clearTimeout(current.timeoutTimer);
    current.timeoutTimer = null;
  }
  if (!(await terminateActiveTask(current))) return false;
  if (activeTask !== current) return activeTask === null;
  recordTikTokFailure(
    current.tiktok,
    current.sideEffectCommitted
      ? "PUBLISH_OUTCOME_UNKNOWN"
      : "FORCED_BY_DEPLOYMENT",
  );
  publishTaskResult(
    current.request,
    current.startedAt,
    "CANCELLED",
    current.sideEffectCommitted
      ? "PUBLISH_OUTCOME_UNKNOWN"
      : "FORCED_BY_DEPLOYMENT",
    `Task was stopped by forced deployment ${deploymentId}`,
    {
      deploymentId,
      retrySafe: !current.sideEffectCommitted,
    },
  );
  await cleanupActiveTask();
  try {
    await adbKeyboardManager.recoverOnStartup({
      attempts: 3,
      initialDelayMs: 250,
      maximumDelayMs: 1000,
    });
    fs.rmSync(tempScriptDirectory, { recursive: true, force: true });
    fs.mkdirSync(tempScriptDirectory, { recursive: true });
  } catch {
    return false;
  }
  return activeTask === null && !adbKeyboardManager.hasPendingRecovery();
}

/** 完成尚未进入执行状态的任务并继续队列。 */
function rejectQueuedTask(
  request: DeviceTaskRequest,
  code: string,
  message: string,
): void {
  publishTaskResult(request, Date.now(), "REJECTED", code, message);
  queuedTaskIds.delete(request.taskId);
  clearTaskStarting(request.taskId);
  setTimeout(processNextTask, 100);
}

/** 为可信脚本添加固定结果协议包装。 */
function buildWrappedScript(
  request: DeviceTaskRequest,
  scriptBody: string,
  resultPath: string,
  checkpointPath: string,
  checkpointAckPath: string,
  deadlineAt: number,
  committingReviewTimeoutMs = 0,
): string {
  const paramsLiteral = JSON.stringify(request.params);
  const trustedBody = scriptBody.replace(
    "__AUTOJS_TASK_PARAMS__",
    paramsLiteral,
  );
  return `
var taskResult = "Script execution succeeded";
var taskStatus = "SUCCESS";
var taskCode = "OK";
var taskMessage = "Script execution succeeded";
var taskId = ${JSON.stringify(request.taskId)};
var resPath = ${JSON.stringify(resultPath)};
var taskCheckpointPath = ${JSON.stringify(checkpointPath)};
var taskCheckpointAckPath = ${JSON.stringify(checkpointAckPath)};
var taskDeadlineAt = ${JSON.stringify(deadlineAt)};
var taskCommittingReviewTimeoutMs = ${JSON.stringify(committingReviewTimeoutMs)};
try {
  device.wakeUp();
  ${trustedBody}
  var parsedTaskData = null;
  try { parsedTaskData = JSON.parse(String(taskResult)); } catch (_) { parsedTaskData = taskResult; }
  files.write(resPath, JSON.stringify({
    status: String(taskStatus),
    code: String(taskCode),
    message: String(taskMessage),
    data: parsedTaskData
  }));
} catch (error) {
  files.write(resPath, JSON.stringify({
    status: "FAILURE",
    code: "SCRIPT_EXCEPTION",
    message: String(error && error.message ? error.message : error),
    data: null
  }));
}
`;
}

/** 执行一项已经完成协议校验的可信脚本任务。 */
async function executeTask(
  request: DeviceTaskRequest,
  enqueuedAt: number,
): Promise<void> {
  const definition = getRegisteredScript(request.scriptId);
  if (
    !definition ||
    !config.security.allowedScriptIds.includes(request.scriptId)
  ) {
    rejectQueuedTask(
      request,
      "SCRIPT_NOT_ALLOWED",
      `Script is not allowed: ${request.scriptId}`,
    );
    return;
  }
  if (request.scriptVersion && request.scriptVersion !== definition.version) {
    rejectQueuedTask(
      request,
      "SCRIPT_VERSION_MISMATCH",
      "Requested script version is not installed",
    );
    return;
  }
  if (request.expiresAt <= Date.now()) {
    publishTaskResult(
      request,
      Date.now(),
      "TIMEOUT",
      "TASK_EXPIRED",
      "Task expired before execution",
    );
    queuedTaskIds.delete(request.taskId);
    clearTaskStarting(request.taskId);
    setTimeout(processNextTask, 100);
    return;
  }

  const paramsBytes = Buffer.byteLength(JSON.stringify(request.params), "utf8");
  if (paramsBytes > config.security.maxParamsBytes) {
    rejectQueuedTask(
      request,
      "PARAMS_TOO_LARGE",
      `Task params exceed ${config.security.maxParamsBytes} bytes`,
    );
    return;
  }
  const remainingTaskMs = Math.min(
    request.timeoutMs,
    request.expiresAt - Date.now(),
  );
  const paramsError = validateRegisteredTaskParams(
    request.scriptId,
    request.params,
    remainingTaskMs,
  );
  if (paramsError) {
    rejectQueuedTask(request, "INVALID_PARAMS", paramsError);
    return;
  }

  if (
    request.scriptId === "device.network.switch" &&
    networkRoutingManager.isActive()
  ) {
    rejectQueuedTask(
      request,
      "NETWORK_ROUTING_ACTIVE",
      "Disable persistent network routing before using device.network.switch",
    );
    return;
  }

  if (request.scriptId === "iph-order.preview") {
    if (request.preemptRunning || opsSessionManager.isActive() || remoteSessionPeer?.isActive()) {
      rejectQueuedTask(request, "IPH_PREVIEW_CONTROL_BUSY", "Preview cannot preempt or share a device control session");
      return;
    }
    const startedAt = Date.now();
    const abort = new AbortController();
    iphPreviewOperation = { taskId: request.taskId, abort };
    try {
      publishTaskState();
      const result = await runIphOrderPreview(request.params, Math.min(remainingTaskMs, config.tasks.maxTimeoutMs, request.expiresAt - Date.now()), sharedStateDirectory, abort.signal);
      publishTaskResult(request, startedAt, result.status, result.code, result.message, result.data);
    } catch {
      publishTaskResult(request, startedAt, "FAILURE", "IPH_PREVIEW_FAILED", "Checkout preview stopped; do not retry automatically");
    } finally {
      iphPreviewOperation = null;
      queuedTaskIds.delete(request.taskId);
      clearTaskStarting(request.taskId);
      setTimeout(processNextTask, 100);
    }
    return;
  }

  if (request.scriptId === "iph-order.preflight") {
    const startedAt = Date.now();
    try {
      const result = await runIphOrderPreflight(Math.min(
        remainingTaskMs,
        definition.maxTimeoutMs,
        config.tasks.maxTimeoutMs,
        request.expiresAt - Date.now(),
      ));
      publishTaskResult(request, startedAt, result.status, result.code, result.message, result.data);
    } catch {
      publishTaskResult(request, startedAt, "FAILURE", "IPH_PREFLIGHT_FAILED", "iPhone preflight failed");
    } finally {
      queuedTaskIds.delete(request.taskId);
      clearTaskStarting(request.taskId);
      setTimeout(processNextTask, 100);
    }
    return;
  }

  if (definition.kind === "client") {
    const startedAt = Date.now();
    const result =
      request.scriptId === "device.network.routing.apply"
        ? await networkRoutingManager.apply(request.params)
        : await networkRoutingManager.disable(request.params);
    publishTaskResult(
      request,
      startedAt,
      result.status,
      result.code,
      result.message,
      result.data,
    );
    queuedTaskIds.delete(request.taskId);
    clearTaskStarting(request.taskId);
    setTimeout(processNextTask, 100);
    return;
  }

  const startedAt = Date.now();
  const timeoutMs = Math.max(
    1000,
    Math.min(
      request.timeoutMs || definition.defaultTimeoutMs,
      definition.maxTimeoutMs,
      config.tasks.maxTimeoutMs,
      request.expiresAt - Date.now(),
    ),
  );
  const resultPath = path.join(
    tempScriptDirectory,
    `autojs_res_${request.taskId}.json`,
  );
  const checkpointPath = path.join(
    tempScriptDirectory,
    `autojs_checkpoint_${request.taskId}.json`,
  );
  const checkpointAckPath = path.join(
    tempScriptDirectory,
    `autojs_checkpoint_${request.taskId}.ack`,
  );
  const engineStopScriptPath = path.join(
    tempScriptDirectory,
    `autojs_stop_${request.taskId}.js`,
  );
  const engineStopResultPath = path.join(
    tempScriptDirectory,
    `autojs_stop_${request.taskId}.json`,
  );
  const targetPath = path.join(
    tempScriptDirectory,
    `autojs_task_${request.taskId}.js`,
  );
  const localPath = path.join(
    sourceDirectory,
    `local_autojs_task_${request.taskId}.js`,
  );
  const deadlineAt = startedAt + timeoutMs;
  let tiktok: PreparedTikTokTask | undefined;
  let adbKeyboardActive = false;
  let scriptRequest = request;

  if (request.scriptId === "tiktok.post") {
    try {
      tiktok = prepareTikTokTask(request.params, config.tiktok, {
        stateDirectory,
      });
      if (!tiktok.scriptParams) {
        completePreparedTikTokTask(request, tiktok, startedAt);
        return;
      }
      scriptRequest = { ...request, params: tiktok.scriptParams };
      if (Date.now() >= deadlineAt) {
        recordTikTokFailure(tiktok, "TASK_EXPIRED_DURING_PREFLIGHT");
        publishTaskResult(
          request,
          startedAt,
          "TIMEOUT",
          "TASK_EXPIRED_DURING_PREFLIGHT",
          "TikTok task expired while validating media and local policy",
          tikTokPublicationResult(tiktok),
        );
        queuedTaskIds.delete(request.taskId);
        clearTaskStarting(request.taskId);
        setTimeout(processNextTask, 100);
        return;
      }
    } catch (error) {
      const code = tikTokPolicyError(error);
      rejectQueuedTask(
        request,
        code,
        `TikTok task rejected by local policy: ${code}`,
      );
      return;
    }
  }

  if (tiktok?.scriptParams && tiktok.request.action !== "status") {
    try {
      const attestation = await attestTikTokNetwork(
        config.tiktok.networkPolicy,
        {
          readConnectivityState: () =>
            readRootCommand("dumpsys connectivity | grep 'NetworkAgentInfo'"),
        },
      );
      if (attestation) {
        console.log(
          `[TikTok] Network policy passed ipv4=${attestation.ipv4Countries.join(",")} ipv6=${attestation.ipv6.status} durationMs=${attestation.durationMs}`,
        );
      }
    } catch (error) {
      const code = tikTokNetworkPolicyError(error);
      recordTikTokFailure(tiktok, code);
      publishTaskResult(
        request,
        startedAt,
        "REJECTED",
        code,
        "TikTok task was blocked by the device network policy",
        tikTokPublicationResult(tiktok),
      );
      queuedTaskIds.delete(request.taskId);
      clearTaskStarting(request.taskId);
      setTimeout(processNextTask, 100);
      return;
    }
  }

  if (tiktok?.scriptParams) {
    try {
      await runRootCommand(`am force-stop --user 0 ${tikTokPackageName}`);
    } catch (error) {
      recordTikTokFailure(tiktok, "TIKTOK_RESET_FAILED");
      publishTaskResult(
        request,
        startedAt,
        "REJECTED",
        "TIKTOK_RESET_FAILED",
        error instanceof Error ? error.message : String(error),
        tikTokPublicationResult(tiktok),
      );
      queuedTaskIds.delete(request.taskId);
      clearTaskStarting(request.taskId);
      setTimeout(processNextTask, 100);
      return;
    }
  }

  if (tiktok?.request.action === "publish") {
    try {
      adbKeyboardActive = await adbKeyboardManager.activateForPublish(
        request.taskId,
      );
    } catch (error) {
      const restorePending = adbKeyboardManager.hasPendingRecovery();
      recordTikTokFailure(tiktok, "ADB_KEYBOARD_PREPARE_FAILED");
      publishTaskResult(
        request,
        startedAt,
        "REJECTED",
        "ADB_KEYBOARD_PREPARE_FAILED",
        error instanceof Error ? error.message : String(error),
        tikTokPublicationResult(tiktok),
      );
      queuedTaskIds.delete(request.taskId);
      clearTaskStarting(request.taskId);
      if (restorePending) {
        console.error(
          "[TikTok] AdbKeyboard rollback is pending; restarting client",
        );
        setTimeout(() => process.exit(1), 250);
      } else {
        setTimeout(processNextTask, 100);
      }
      return;
    }
    if (Date.now() >= deadlineAt) {
      recordTikTokFailure(tiktok, "TASK_EXPIRED_DURING_IME_PREPARE");
      publishTaskResult(
        request,
        startedAt,
        "TIMEOUT",
        "TASK_EXPIRED_DURING_IME_PREPARE",
        "TikTok task expired while preparing the trusted input method",
        tikTokPublicationResult(tiktok),
      );
      queuedTaskIds.delete(request.taskId);
      clearTaskStarting(request.taskId);
      try {
        if (adbKeyboardActive) await adbKeyboardManager.restore();
      } catch (error) {
        console.error("[TikTok] AdbKeyboard restore failed", error);
        setTimeout(() => process.exit(1), 250);
        return;
      }
      setTimeout(processNextTask, 100);
      return;
    }
  }

  try {
    await ensureAutoJsAccessibilityService();
    const scriptBody = readRegisteredScript(definition);
    fs.writeFileSync(
      localPath,
      buildWrappedScript(
        scriptRequest,
        scriptBody,
        resultPath,
        checkpointPath,
        checkpointAckPath,
        deadlineAt,
        tikTokCommitReviewTimeoutMs(config.tiktok, tiktok),
      ),
      "utf8",
    );
    await runRootCommand(
      `rm -f ${shellQuote(resultPath)} ${shellQuote(checkpointPath)} ${shellQuote(checkpointAckPath)} && cp ${shellQuote(localPath)} ${shellQuote(targetPath)} && chmod 600 ${shellQuote(targetPath)} && rm -f ${shellQuote(localPath)}`,
    );
  } catch (error) {
    recordTikTokFailure(tiktok, "SCRIPT_PREPARE_FAILED");
    if (adbKeyboardActive) {
      try {
        await adbKeyboardManager.restore();
        adbKeyboardActive = false;
      } catch (restoreError) {
        publishTaskResult(
          request,
          startedAt,
          "FAILURE",
          "ADB_KEYBOARD_RESTORE_FAILED",
          "Input method restore failed; the mobile client will restart",
          tikTokPublicationResult(tiktok as PreparedTikTokTask),
        );
        queuedTaskIds.delete(request.taskId);
        clearTaskStarting(request.taskId);
        console.error("[TikTok] AdbKeyboard restore failed", restoreError);
        setTimeout(() => process.exit(1), 250);
        return;
      }
    }
    rejectQueuedTask(
      request,
      "SCRIPT_PREPARE_FAILED",
      error instanceof Error ? error.message : String(error),
    );
    return;
  }

  let firstResultSeenAt = 0;
  const pollInterval = setInterval(async () => {
    const current = activeTask;
    if (
      current?.request.taskId === request.taskId &&
      fs.existsSync(checkpointPath) && !current.checkpointPolling
    ) {
      current.checkpointPolling = true;
      try {
        const checkpoint: unknown = JSON.parse(
          fs.readFileSync(checkpointPath, "utf8"),
        );
        if (isRecord(checkpoint) && typeof checkpoint.phase === "string" &&
            !(checkpoint.phase === "COMMITTING" && current.commitReviewRejected)) {
          if (
            current.tiktok &&
            checkpoint.publicationId !== current.tiktok.request.publicationId
          ) {
            throw new Error("TikTok checkpoint publicationId mismatch");
          }
          const checkpointChanged =
            current.checkpointPhase !== checkpoint.phase;
          if (checkpoint.phase === "EDITOR_READY") {
            if (current.tiktok) {
              applyTikTokPublicationCheckpoint(current.tiktok, {
                postSettingsEvidence: checkpoint.postSettingsEvidence,
              });
              const publication = current.tiktok.ledger.get(current.tiktok.request.publicationId);
              if (publication?.postSettings && !tikTokPostSettingsSummary(publication).postSettingsEvidence) {
                throw new Error("POST_SETTINGS_NOT_VERIFIED");
              }
            }
            fs.writeFileSync(checkpointAckPath, checkpoint.phase, "utf8");
          }
          if (
            checkpoint.phase === "COMMITTING" ||
            checkpoint.phase === "SUBMITTED"
          ) {
            current.sideEffectCommitted = true;
            if (checkpointChanged && current.tiktok) {
              const baselinePostIds = Array.isArray(checkpoint.baselinePostIds)
                ? checkpoint.baselinePostIds.filter(
                    (value): value is string => typeof value === "string",
                  )
                : undefined;
              const baselineTileCount =
                typeof checkpoint.baselineTileCount === "number"
                  ? checkpoint.baselineTileCount
                  : undefined;
              applyTikTokPublicationCheckpoint(current.tiktok, {
                baselinePostIds,
                baselineTileCount,
                postId:
                  typeof checkpoint.postId === "string"
                    ? checkpoint.postId
                    : undefined,
                canonicalUrl:
                  typeof checkpoint.canonicalUrl === "string"
                    ? checkpoint.canonicalUrl
                    : undefined,
                postSettingsEvidence: checkpoint.postSettingsEvidence,
              });
              markTikTokPublicationPhase(current.tiktok, checkpoint.phase);
            }
            const reviewAccepted = checkpoint.phase !== "COMMITTING" || await reviewTikTokCommittingCheckpoint(current, checkpoint);
            if (!reviewAccepted || activeTask !== current || current.cleanupPromise) return;
            fs.writeFileSync(checkpointAckPath, checkpoint.phase, "utf8");
          }
          current.checkpointPhase = checkpoint.phase;
        }
      } catch (error) {
        console.warn(`[TASK] Ignored malformed TikTok checkpoint`, error);
      } finally {
        current.checkpointPolling = false;
      }
    }
    if (!fs.existsSync(resultPath)) return;
    if (!firstResultSeenAt) firstResultSeenAt = Date.now();
    try {
      const result = parseResultFile(fs.readFileSync(resultPath, "utf8"));
      if (tiktok) applyTikTokScriptResult(tiktok, result.data);
      publishTaskResult(
        request,
        startedAt,
        result.status,
        result.code,
        result.message,
        tiktok ? sanitizeTikTokResult(result.data, tiktok) : result.data,
      );
      await cleanupActiveTask();
    } catch (error) {
      if (Date.now() - firstResultSeenAt < 3000) return;
      publishTaskResult(
        request,
        startedAt,
        "FAILURE",
        "RESULT_PARSE_FAILED",
        error instanceof Error ? error.message : String(error),
      );
      recordTikTokFailure(
        tiktok,
        "RESULT_PARSE_FAILED",
        Boolean(activeTask?.sideEffectCommitted),
      );
      await cleanupActiveTask();
    }
  }, config.tasks.resultPollIntervalMs);

  const currentTask: ActiveTask = {
    request,
    enqueuedAt,
    startedAt,
    launched: false,
    deadlineAt,
    sideEffectCommitted: false,
    checkpointPhase: "",
    timeoutTimer: null,
    pollInterval,
    tempFilePath: targetPath,
    resultFilePath: resultPath,
    checkpointFilePath: checkpointPath,
    checkpointAckFilePath: checkpointAckPath,
    engineStopScriptPath,
    engineStopResultPath,
    tiktok,
    adbKeyboardActive,
  };
  activeTask = currentTask;
  scheduleActiveTaskTimeout(currentTask);
  clearTaskStarting(request.taskId);

  try {
    await runRootCommand(
      `am start -n ${autojsPackageName}/org.autojs.autojs.external.open.RunIntentActivity -d file://${targetPath} -t text/javascript`,
    );
    if (activeTask !== currentTask || currentTask.cleanupPromise) return;
    currentTask.launched = true;
    publishTaskState();
    console.log(
      `[TASK] Started ${request.taskId} ${request.scriptId} timeout=${timeoutMs}ms`,
    );
    const queuedPreemptor = taskQueue.find((queued) =>
      canPreemptRunning(queued.request, request),
    );
    if (queuedPreemptor) await preemptActiveTask(queuedPreemptor.request);
  } catch (error) {
    recordTikTokFailure(tiktok, "AUTOJS_LAUNCH_FAILED");
    publishTaskResult(
      request,
      startedAt,
      "FAILURE",
      "AUTOJS_LAUNCH_FAILED",
      error instanceof Error ? error.message : String(error),
    );
    await cleanupActiveTask();
  }
}

/** 串行执行队列中的下一项任务。 */
function processNextTask(): void {
  if (
    activeTask ||
    isStartingTask ||
    deploymentBlockId ||
    remoteSessionPeer?.isActive()
  )
    return;
  const queued = taskQueue.shift();
  if (queued) {
    const request = queued.request;
    markTaskStarting(request, queued.enqueuedAt);
    void executeTask(request, queued.enqueuedAt).catch((error) => {
      publishTaskResult(
        request,
        Date.now(),
        "FAILURE",
        "CLIENT_EXECUTOR_ERROR",
        error instanceof Error ? error.message : String(error),
      );
      queuedTaskIds.delete(request.taskId);
      clearTaskStarting(request.taskId);
      setTimeout(processNextTask, 100);
    });
  }
}

/** 校验、去重并将收到的任务加入本机优先队列。 */
async function enqueueTask(value: unknown): Promise<void> {
  let request: DeviceTaskRequest;
  try {
    request = parseDeviceTaskRequest(value);
  } catch (error) {
    console.warn("[TASK] Rejected malformed v2 payload", error);
    return;
  }
  if (request.deviceId !== deviceId) {
    publishTaskResult(
      request,
      Date.now(),
      "REJECTED",
      "DEVICE_MISMATCH",
      "Task targets another device",
    );
    return;
  }
  if (request.scriptId === "iph-order.preview" && request.preemptRunning) {
    publishTaskResult(request, Date.now(), "REJECTED", "IPH_PREVIEW_CONTROL_BUSY", "Preview cannot preempt another task");
    return;
  }
  if (deploymentBlockId) {
    publishTaskResult(
      request,
      Date.now(),
      "REJECTED",
      "DEPLOYMENT_DRAINING",
      `Device is draining for deployment ${deploymentBlockId}`,
      { deploymentId: deploymentBlockId },
    );
    return;
  }
  if (queuedTaskIds.has(request.taskId)) {
    console.warn(`[TASK] Ignored duplicate task ${request.taskId}`);
    return;
  }
  if (taskQueue.length >= config.tasks.queueLimit) {
    const evictionIndex = findHighPriorityEvictionIndex(taskQueue, request);
    if (evictionIndex < 0) {
      publishTaskResult(
        request,
        Date.now(),
        "REJECTED",
        "QUEUE_FULL",
        "Device task queue is full",
      );
      return;
    }
    const [evicted] = taskQueue.splice(evictionIndex, 1);
    queuedTaskIds.delete(evicted.request.taskId);
    publishTaskResult(
      evicted.request,
      Date.now(),
      "CANCELLED",
      "QUEUE_EVICTED",
      `Queued task was replaced by high-priority task ${request.taskId}`,
      { replacedByTaskId: request.taskId },
    );
  }
  queuedTaskIds.add(request.taskId);
  insertQueuedTask(taskQueue, {
    request,
    sequence: queueSequence++,
    enqueuedAt: Date.now(),
  });
  publishTaskState();
  if (activeTask) await preemptActiveTask(request);
  processNextTask();
}

/** 原子写入 supervisor 待激活描述并退出当前发布进程。 */
async function requestSupervisorActivation(
  pending: PendingActivation,
): Promise<void> {
  const pendingPath = path.join(
    deploymentRootDirectory,
    "run",
    "pending-activation.json",
  );
  fs.mkdirSync(path.dirname(pendingPath), { recursive: true });
  const temporaryPath = `${pendingPath}.${process.pid}.tmp`;
  fs.writeFileSync(temporaryPath, `${JSON.stringify(pending, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  fs.renameSync(temporaryPath, pendingPath);
  await delay(250);
  process.exit(98);
}

/** 发布部署事件并等待当前运行时的可信接收通道确认。 */
async function publishDeploymentEvent(
  event: DeviceDeploymentEvent,
): Promise<void> {
  const mqttDelivery = publishMqttWithAck(deploymentEventsTopic, event, false);
  if (!usesHttpReporting) {
    await mqttDelivery;
    return;
  }
  const [mqttResult, httpResult] = await Promise.allSettled([
    mqttDelivery,
    postReport("deployment", event),
  ]);
  if (mqttResult.status === "rejected") {
    console.warn(
      "[DEPLOYMENT] MQTT event delivery failed; HTTPS remains authoritative",
      mqttResult.reason,
    );
  }
  if (httpResult.status === "rejected") {
    console.warn(
      "[DEPLOYMENT] HTTPS event delivery failed; MQTT PUBACK remains authoritative",
      httpResult.reason,
    );
  }
  if (mqttResult.status === "rejected" && httpResult.status === "rejected") {
    throw new Error("DEPLOYMENT_EVENT_DELIVERY_FAILED");
  }
}

/** Publish a non-secret operations session lifecycle event. */
function publishOpsEvent(event: DeviceOpsSessionEvent): Promise<void> {
  return publishMqttWithAck(opsEventsTopic, event, false);
}

/**
 * Publish one non-secret remote-session lifecycle event for audit purposes.
 *
 * @param event Sanitized device-side session state.
 * @returns Completion after the MQTT delivery callback.
 */
function publishRemoteSessionEvent(event: RemoteSessionEvent): Promise<void> {
  return publishMqttWithAck(remoteSessionEventsTopic, event, false);
}

const opsExecutor = new DeviceOpsExecutor({
  fileRoots: [
    ...config.ops.fileRoots,
    { id: "client-logs", label: "Client logs", path: logsDirectory },
    {
      id: "client-run",
      label: "Deployment runtime",
      path: path.join(deploymentRootDirectory, "run"),
    },
  ],
  sharedStateDirectory,
});

const opsSessionManager = new DeviceOpsSessionManager({
  deviceId,
  reportToken: reportToken || "",
  allowedWsOrigins: config.ops.allowedWsOrigins,
  executor: opsExecutor,
  isDeploymentBlocked: () => Boolean(deploymentBlockId),
  isRemoteControlBlocked: () => Boolean(remoteSessionPeer?.isActive() || iphPreviewOperation),
  publishEvent: publishOpsEvent,
});

remoteSessionPeer = config.remoteControl.enabled
  ? new RemoteSessionPeer({
      deviceId,
      reportToken: reportToken || "",
      allowedRelayOrigins: config.remoteControl.allowedRelayOrigins,
      localScrcpyUrl: config.remoteControl.localScrcpyUrl,
      isDeploymentBlocked: () => Boolean(deploymentBlockId),
      isDeviceControlBusy: () =>
        Boolean(activeTask || isStartingTask || opsSessionManager.isActive()),
      onInactive: processNextTask,
      publishEvent: publishRemoteSessionEvent,
      ...(rtcSidecarDigest
        ? {
            rtcSidecarExecutable: {
              executablePath: path.join(mobileRoot, RTC_SIDECAR_RELEASE_PATH),
              expectedSha256: rtcSidecarDigest,
            },
          }
        : {}),
    })
  : null;

const deploymentManager = new DeploymentManager({
  deviceId,
  rootDirectory: deploymentRootDirectory,
  hooks: {
    blockTaskIntake: (deploymentId) => {
      deploymentBlockId = deploymentId;
      void opsSessionManager.close(
        "DEPLOYMENT_STARTED",
        "Operations session closed because deployment started",
      );
      void remoteSessionPeer?.close(
        "DEPLOYMENT_STARTED",
        "Remote session closed because deployment started",
      );
    },
    unblockTaskIntake: (deploymentId) => {
      if (deploymentBlockId === deploymentId) {
        deploymentBlockId = null;
        processNextTask();
      }
    },
    cancelQueuedTasks: cancelQueuedTasksForDeployment,
    isTaskExecutorIdle: () => !activeTask && !isStartingTask,
    forceStopActiveTask: forceStopActiveTaskForDeployment,
    publishEvent: publishDeploymentEvent,
    activate: requestSupervisorActivation,
  },
});

/** 重放 supervisor 生成但尚未上报的回滚结果。 */
async function replayDeploymentOutcomes(): Promise<void> {
  const outcomeDirectory = path.join(
    deploymentRootDirectory,
    "run",
    "deployment-outcomes",
  );
  if (!fs.existsSync(outcomeDirectory)) return;
  for (const fileName of fs.readdirSync(outcomeDirectory)) {
    if (!fileName.endsWith(".json")) continue;
    const filePath = path.join(outcomeDirectory, fileName);
    try {
      const value = JSON.parse(fs.readFileSync(filePath, "utf8")) as Omit<
        DeviceDeploymentEvent,
        "deviceId"
      >;
      await publishDeploymentEvent({ ...value, deviceId });
      fs.rmSync(filePath, { force: true });
    } catch (error) {
      console.warn("[DEPLOYMENT] Failed to replay supervisor outcome", error);
    }
  }
}

/** 新发布版本通过管理通道健康门禁后写入 ready 标记。 */
async function reportDeploymentReady(): Promise<void> {
  if (!deploymentReadyFile || !runtimeDeployment.lastDeploymentId) return;
  const baseEvent = {
    protocolVersion: 1 as const,
    deploymentId: runtimeDeployment.lastDeploymentId,
    deviceId,
    releaseVersion: runtimeDeployment.releaseVersion,
    environment: runtimeDeployment.environment,
    environmentRevision: runtimeDeployment.environmentRevision,
    timestamp: Date.now(),
  };
  await publishDeploymentEvent({
    ...baseEvent,
    phase: "VERIFYING",
    code: "CLIENT_CONNECTED",
    message: "New client connected to the stable management channel",
  });
  await publishMqttWithAck(infoTopic, await deviceInfoPromise, true);
  await publishDeploymentEvent({
    ...baseEvent,
    timestamp: Date.now(),
    phase: "SUCCEEDED",
    code: "DEPLOYMENT_READY",
    message: "New client passed deployment health checks",
  });
  fs.mkdirSync(path.dirname(deploymentReadyFile), { recursive: true });
  fs.writeFileSync(deploymentReadyFile, `${Date.now()}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
}

let mqttConnectionHandled = false;

function handleMqttConnect(): void {
  if (mqttConnectionHandled) return;
  mqttConnectionHandled = true;
  const managementTopics = [
    tasksTopic,
    taskControlTopic,
    deploymentCommandsTopic,
  ];
  if (config.ops.enabled) managementTopics.push(opsCommandsTopic);
  if (config.remoteControl.enabled) {
    managementTopics.push(remoteSessionCommandsTopic);
  }
  mqttClient.subscribe(
    managementTopics,
    { qos: config.mqtt.qos },
    (error, granted = []) => {
      const rejectedTopics = rejectedSubscriptionTopics(granted);
      if (error || rejectedTopics.length > 0) {
        const subscriptionError =
          error ||
          new Error(
            `Broker rejected management topics: ${rejectedTopics.join(", ")}`,
          );
        console.error(
          `[MQTT] Management subscription failed device=${deviceLogId}`,
          subscriptionError,
        );
        return;
      }
      console.log(
        `[MQTT] Management subscriptions ready device=${deviceLogId}`,
      );
      void replayDeploymentOutcomes();
      void phoneHealthReporter.replay();
      publishTaskState();
      void reportDeploymentReady().catch((readyError) =>
        console.error("[DEPLOYMENT] Health report failed", readyError),
      );
    },
  );
  publishReport("presence", presenceTopic, presence("ONLINE"), true);
  networkRoutingManager.reportCurrentStatus();
  void deviceInfoPromise
    .then((info) => publishReport("info", infoTopic, info, true))
    .catch((error) =>
      console.error("[DEVICE_INFO] Static collection failed safely", error),
    );
  void replayTaskResultOutbox();
}

mqttClient.on("connect", handleMqttConnect);
mqttClient.on("close", () => {
  mqttConnectionHandled = false;
});
// 持久路由恢复发生在事件处理器注册之前；补偿恢复期间已经建立的首个连接。
if (mqttClient.connected) handleMqttConnect();

mqttClient.on("message", (topic, payload, packet) => {
  if (
    topic !== tasksTopic &&
    topic !== taskControlTopic &&
    topic !== deploymentCommandsTopic &&
    topic !== opsCommandsTopic &&
    topic !== remoteSessionCommandsTopic
  )
    return;
  try {
    const value: unknown = JSON.parse(payload.toString());
    if (topic === taskControlTopic) {
      if (packet.retain) {
        console.warn("[TASK] Ignored retained task control command");
        return;
      }
      taskControlIntakeChain = taskControlIntakeChain
        .then(() => handleTaskControl(value))
        .catch((error) =>
          console.error("[TASK] Failed to process task control command", error),
        );
      return;
    }
    if (topic === deploymentCommandsTopic) {
      deploymentIntakeChain = deploymentIntakeChain
        .then(() => deploymentManager.handle(value))
        .catch((error) =>
          console.error(
            "[DEPLOYMENT] Failed to process deployment command",
            error,
          ),
        );
      return;
    }
    if (topic === opsCommandsTopic) {
      void opsSessionManager
        .handleOpenCommand(value)
        .catch((error) =>
          console.error("[OPS] Failed to process open-session command", error),
        );
      return;
    }
    if (topic === remoteSessionCommandsTopic) {
      if (!remoteSessionPeer) return;
      remoteSessionIntakeChain = remoteSessionIntakeChain
        .then(() => remoteSessionPeer.handleOpenCommand(value))
        .catch((error) =>
          console.error(
            "[REMOTE] Failed to process remote-session invitation",
            error,
          ),
        );
      return;
    }
    taskIntakeChain = taskIntakeChain
      .then(() => enqueueTask(value))
      .catch((error) =>
        console.error("[TASK] Failed to process queued task", error),
      );
  } catch (error) {
    console.warn("[MQTT] Ignored non-JSON management payload", error);
  }
});

mqttClient.on("error", (error) =>
  console.error("[MQTT] Connection error", error),
);

/** 启动与 MQTT 连接解耦的本地监听和 HTTP 心跳。 */
function startDeviceReporting(): void {
  if (!observersStarted) {
    observersStarted = true;
    void applyObserverConfig().catch((error) =>
      console.error("[EVENT] Failed to start configured observers", error),
    );
  }
  publishReport("presence", presenceTopic, presence("ONLINE"), true);
  void deviceInfoPromise
    .then((info) => publishReport("info", infoTopic, info, true))
    .catch((error) =>
      console.error("[DEVICE_INFO] Static collection failed safely", error),
    );
  if (heartbeatTimer) clearInterval(heartbeatTimer);
  heartbeatTimer = setInterval(() => {
    publishReport("presence", presenceTopic, presence("ONLINE"), true);
  }, config.report.heartbeatSeconds * 1000);
  if (resultOutboxRetryTimer) clearInterval(resultOutboxRetryTimer);
  resultOutboxRetryTimer = setInterval(
    () => void replayTaskResultOutbox(),
    30_000,
  );
  void replayTaskResultOutbox();
  if (taskStateTimer) clearInterval(taskStateTimer);
  publishTaskState();
  taskStateTimer = setInterval(publishTaskState, 15_000);
  phoneHealthReporter.start();
}

process.once("exit", () => {
  if (taskStateTimer) clearInterval(taskStateTimer);
  phoneHealthReporter.stop();
});

mqttClient.connect();
startDeviceReporting();

console.log(`[CLIENT] AutoJS6 device client ${clientVersion} started`);
console.log(
  `[CLIENT] deviceId=configured broker=${redactBrokerUrl(brokerUrl)}`,
);
console.log(`[CLIENT] config=${configPath} MQTT task subscription configured`);
