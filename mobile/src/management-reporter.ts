import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { MqttClient } from "mqtt";

import {
  AUTOJS_PACKAGE_NAME,
  shellQuote,
  type RootCommandPort,
} from "./autojs-runner.js";
import type { Autojs6Config } from "./config.js";
import type { PendingActivation } from "./deployment-manager.js";
import type { DeviceDeploymentEvent } from "./deployment-protocol.js";
import type { NetworkRoutingStatus } from "./network-routing.js";
import {
  DEVICE_EVENT_TYPES,
  PROTOCOL_VERSION,
  isRecord,
  type DeviceEventPayload,
  type DeviceInfoPayload,
  type DevicePresencePayload,
} from "./protocol.js";
import type { DeploymentRuntimeInfo } from "./release-manifest.js";
import { createHttpReportError } from "./report-error.js";
import { buildObserverScript } from "./scripts/index.js";
import { deliverMqttFirst } from "./task-result-delivery.js";
import type { DeviceTaskStateSnapshot } from "./task-state.js";

/** 设备管理面 Topic 集合。 */
export interface DeviceManagementTopics {
  readonly tasks: string;
  readonly results: string;
  readonly taskControl: string;
  readonly taskState: string;
  readonly events: string;
  readonly presence: string;
  readonly info: string;
  readonly networkRoutingStatus: string;
  readonly deploymentCommands: string;
  readonly deploymentEvents: string;
  readonly opsCommands: string;
  readonly opsEvents: string;
  readonly remoteSessionCommands: string;
  readonly remoteSessionEvents: string;
}

/** 根据 `deviceId` 构造全量 v1/v2 管理面 MQTT Topic。 */
export function buildDeviceManagementTopics(deviceId: string): DeviceManagementTopics {
  return {
    tasks: `autojs6/v2/devices/${deviceId}/tasks`,
    results: `autojs6/v2/devices/${deviceId}/results`,
    taskControl: `autojs6/v2/devices/${deviceId}/task-control`,
    taskState: `autojs6/v2/devices/${deviceId}/task-state`,
    events: `autojs6/v2/devices/${deviceId}/events`,
    presence: `autojs6/v2/devices/${deviceId}/presence`,
    info: `autojs6/v2/devices/${deviceId}/info`,
    networkRoutingStatus: `autojs6/v2/devices/${deviceId}/network-routing/status`,
    deploymentCommands: `autojs6/deploy/v1/devices/${deviceId}/commands`,
    deploymentEvents: `autojs6/deploy/v1/devices/${deviceId}/events`,
    opsCommands: `autojs6/ops/v1/devices/${deviceId}/commands`,
    opsEvents: `autojs6/ops/v1/devices/${deviceId}/events`,
    remoteSessionCommands: `autojs6/remote/v1/devices/${deviceId}/commands`,
    remoteSessionEvents: `autojs6/remote/v1/devices/${deviceId}/events`,
  };
}

/** 构造最小在线状态载荷。 */
export function buildPresencePayload(
  deviceId: string,
  status: "ONLINE" | "OFFLINE",
): DevicePresencePayload {
  return { protocolVersion: PROTOCOL_VERSION, deviceId, status, timestamp: Date.now() };
}

/** `ManagementReporter` 构造参数。 */
export interface ManagementReporterOptions {
  deviceId: string;
  mqttClient: MqttClient;
  mqttQos: 0 | 1 | 2;
  topics: DeviceManagementTopics;
  usesMqttReporting: boolean;
  usesHttpReporting: boolean;
  taskStateMqttConsumer?: boolean;
  mqttAckTimeoutMs?: number;
  httpBaseUrl?: string;
  fetchImpl?: typeof fetch;
  reportToken?: string;
  requestTimeoutMs: number;
  eventsConfig: Autojs6Config["events"];
  deploymentRootDirectory: string;
  deploymentReadyFile: string;
  runtimeDeployment: DeploymentRuntimeInfo;
  deviceInfoPromise: Promise<DeviceInfoPayload>;
}

/**
 * 封装设备上报（MQTT + HTTPS 双通道）、事件防抖、部署结果重放与 Supervisor Ready 握手。
 */
export class ManagementReporter {
  private readonly opts: ManagementReporterOptions;
  private readonly lastPublishedEvents = new Map<string, { key: string; timestamp: number }>();
  private readonly inFlight = new Set<() => void>();
  private readonly noSubscribers = new Set<number>();
  private lastIdleSync?: { sessionId: string; timestamp: number };

  constructor(options: ManagementReporterOptions) {
    this.opts = options;
    const client = options.mqttClient;
    client.on("close", () => {
      this.noSubscribers.clear();
      for (const abort of this.inFlight) abort();
    });
    // MQTT.js treats "no matching subscribers" as success and returns the
    // original PUBLISH in its callback. Capture the broker response first.
    client.on("packetreceive", (packet) => {
      if ((packet.cmd === "puback" || packet.cmd === "pubrec") && packet.reasonCode === 16 && packet.messageId)
        this.noSubscribers.add(packet.messageId);
    });
    client.on("packetsend", (packet) => {
      if (packet.cmd === "publish" && packet.messageId && !packet.dup)
        this.noSubscribers.delete(packet.messageId);
    });
  }

  /**
   * Publish with a bounded acknowledgement deadline, including in-flight disconnects.
   * @param topic Device-specific topic.
   * @param payload Serializable report.
   * @param retain Whether late subscribers should receive the latest state.
   * @param qos Requested delivery level, promoted to at least QoS 1.
   * @param requireSubscriber Treat a broker's explicit no-match as a failed delivery.
   * @returns Resolves only after broker acknowledgement.
   */
  publishMqttWithAck(
    topic: string,
    payload: unknown,
    retain: boolean,
    qos: 0 | 1 | 2 = this.opts.mqttQos,
    requireSubscriber = !retain,
  ): Promise<void> {
    if (!this.opts.mqttClient.connected) {
      return Promise.reject(new Error("MQTT client is disconnected"));
    }
    return new Promise<void>((resolve, reject) => {
      const finish = (reason?: string) => {
        if (!this.inFlight.delete(abort)) return;
        clearTimeout(timer);
        if (reason) reject(new Error(reason));
        else resolve();
      };
      const abort = () => finish("MQTT_DISCONNECTED");
      const timer = setTimeout(() => finish("MQTT_ACK_TIMEOUT"), this.opts.mqttAckTimeoutMs ?? 5000);
      this.inFlight.add(abort);
      try {
        this.opts.mqttClient.publish(topic, JSON.stringify(payload), { qos: qos || 1, retain },
          (error, packet) => {
            const unmatched = !!packet?.messageId && this.noSubscribers.delete(packet.messageId);
            if (error) return finish("MQTT_PUBLISH_FAILED");
            if (unmatched && requireSubscriber) return finish("MQTT_NO_SUBSCRIBERS");
            finish();
          });
      } catch {
        finish("MQTT_PUBLISH_FAILED");
      }
    });
  }

  /** 将结构化设备上报发送到配置的 HTTPS 端点。 */
  async postReport(
    kind: "presence" | "info" | "event" | "deployment" | "network-routing" | "task-state",
    payload:
      | DevicePresencePayload
      | DeviceInfoPayload
      | DeviceEventPayload
      | DeviceDeploymentEvent
      | DeviceTaskStateSnapshot
      | (NetworkRoutingStatus & { protocolVersion: 1; deviceId: string }),
  ): Promise<void> {
    const { usesHttpReporting, httpBaseUrl, reportToken, requestTimeoutMs } = this.opts;
    if (!usesHttpReporting || !httpBaseUrl || !reportToken)
      throw new Error("HTTP_REPORT_UNAVAILABLE");
    if (new URL(httpBaseUrl).protocol !== "https:") throw new Error("HTTPS_REQUIRED");
    const post = this.opts.fetchImpl ?? fetch;
    const response = await post(`${httpBaseUrl}/report/${kind}`, {
      method: "POST",
      redirect: "error",
      headers: { "Content-Type": "application/json", "X-Device-Token": reportToken },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(requestTimeoutMs),
    });
    const responseBody: unknown = await response.json().catch(() => null);
    if (!response.ok || !isRecord(responseBody) || responseBody.ok !== true) {
      throw createHttpReportError(response.status, responseBody);
    }
  }

  /**
   * Use MQTT first; reuse the original event ID, timestamp and data on fallback.
   * @param kind HTTP report type and safe diagnostic label.
   * @param topic Device MQTT topic.
   * @param payload Immutable report body.
   * @param retain Whether the topic stores the latest snapshot.
   * @returns Resolves on the first successful channel.
   */
  private async deliverReport(
    kind: Parameters<ManagementReporter["postReport"]>[0],
    topic: string,
    payload: Parameters<ManagementReporter["postReport"]>[1],
    retain: boolean,
  ): Promise<void> {
    const { usesMqttReporting, usesHttpReporting } = this.opts;
    const sent = await deliverMqttFirst({
      mqtt: usesMqttReporting
        // Retention covers late readers, but does not refresh an HTTP-only live view.
        ? () => this.publishMqttWithAck(topic, payload, retain, this.opts.mqttQos, !retain || usesHttpReporting)
        : undefined,
      http: usesHttpReporting ? () => {
        if (usesMqttReporting) console.warn(`[REPORT] HTTPS fallback: ${kind}`);
        return this.postReport(kind, payload);
      } : undefined,
    });
    if (!sent) throw new Error("NO_REPORT_CHANNEL");
  }

  /** 发送常规设备上报（presence / info / event）。 */
  publishReport(
    kind: "presence" | "info" | "event",
    topic: string,
    payload: DevicePresencePayload | DeviceInfoPayload | DeviceEventPayload,
    retain = false,
  ): void {
    void this.deliverReport(kind, topic, payload, retain).catch(() =>
      console.warn(`[REPORT] Delivery failed: ${kind}`),
    );
  }

  /** 上报 ONLINE 心跳状态。 */
  publishOnlinePresence(): void {
    this.publishReport(
      "presence",
      this.opts.topics.presence,
      buildPresencePayload(this.opts.deviceId, "ONLINE"),
      true,
    );
  }

  /** 上报单次采集的设备静态信息。 */
  publishStaticDeviceInfo(): void {
    void this.opts.deviceInfoPromise
      .then((info) => this.publishReport("info", this.opts.topics.info, info, true))
      .catch((error) => console.error("[DEVICE_INFO] Static collection failed safely", error));
  }

  /**
   * Keep HTTP-only queue consumers fresh without mirroring every idle heartbeat.
   * @param snapshot Privacy-safe, ordered queue state.
   * @returns Nothing; delivery never blocks the task executor.
   */
  publishTaskStateSnapshot(snapshot: DeviceTaskStateSnapshot): void {
    const { topics, usesMqttReporting, usesHttpReporting, taskStateMqttConsumer } = this.opts;
    if (taskStateMqttConsumer || !usesHttpReporting || !usesMqttReporting) {
      void this.deliverReport("task-state", topics.taskState, snapshot, true)
        .catch(() => console.warn("[TASK] State delivery failed"));
      return;
    }
    // The legacy queue API expires after 60 s and does not consume this topic.
    void this.publishMqttWithAck(topics.taskState, snapshot, true, 1)
      .catch(() => console.warn("[TASK] MQTT state unavailable"));
    const idle = !snapshot.running && snapshot.queued.length === 0;
    const previous = this.lastIdleSync;
    if (idle && previous?.sessionId === snapshot.sessionId &&
        snapshot.timestamp >= previous.timestamp && snapshot.timestamp - previous.timestamp < 30_000) return;
    const marker = idle ? { sessionId: snapshot.sessionId, timestamp: snapshot.timestamp } : undefined;
    this.lastIdleSync = marker;
    void this.postReport("task-state", snapshot).catch(() => {
      if (this.lastIdleSync === marker) this.lastIdleSync = undefined;
      console.warn("[TASK] HTTPS queue sync failed");
    });
  }

  /** 上报网络分流运行状态。 */
  publishNetworkRoutingStatus(status: NetworkRoutingStatus): void {
    const payload = { protocolVersion: 1 as const, deviceId: this.opts.deviceId, ...status };
    void this.deliverReport("network-routing", this.opts.topics.networkRoutingStatus, payload, true)
      .catch(() => console.warn("[NETWORK_ROUTING] Status delivery failed"));
  }

  /** 对本地观察脚本输出的事件防抖后发布。 */
  publishObserverEvent(value: unknown): void {
    if (!isRecord(value) || typeof value.type !== "string") return;
    const type = DEVICE_EVENT_TYPES.find((candidate) => candidate === value.type);
    if (!type || !this.opts.eventsConfig[type].enabled) return;
    const timestamp = typeof value.timestamp === "number" ? value.timestamp : Date.now();
    const data = isRecord(value.data) ? value.data : {};
    const debounceMs = this.opts.eventsConfig[type].debounceMs;
    const key = JSON.stringify(data);
    const previous = this.lastPublishedEvents.get(type);
    if (previous && previous.key === key && Date.now() - previous.timestamp < debounceMs) return;
    this.lastPublishedEvents.set(type, { key, timestamp: Date.now() });
    this.publishReport("event", this.opts.topics.events, {
      protocolVersion: PROTOCOL_VERSION,
      eventId: crypto.randomUUID(),
      deviceId: this.opts.deviceId,
      type,
      timestamp,
      data,
    });
  }

  /** 发布部署事件并要求至少一个权威接收通道确认。 */
  async publishDeploymentEvent(event: DeviceDeploymentEvent): Promise<void> {
    await this.deliverReport("deployment", this.opts.topics.deploymentEvents, event, false);
  }

  /** 重放 Supervisor 生成但尚未上报的回滚结果。 */
  async replayDeploymentOutcomes(): Promise<void> {
    const outcomeDir = path.join(this.opts.deploymentRootDirectory, "run", "deployment-outcomes");
    if (!fs.existsSync(outcomeDir)) return;
    for (const fileName of fs.readdirSync(outcomeDir)) {
      if (!fileName.endsWith(".json")) continue;
      const filePath = path.join(outcomeDir, fileName);
      try {
        const value = JSON.parse(fs.readFileSync(filePath, "utf8")) as Omit<DeviceDeploymentEvent, "deviceId">;
        await this.publishDeploymentEvent({ ...value, deviceId: this.opts.deviceId });
        fs.rmSync(filePath, { force: true });
      } catch (error) {
        console.warn("[DEPLOYMENT] Failed to replay supervisor outcome", error);
      }
    }
  }

  /** 新发布版本通过管理通道健康门禁后写入 `AUTOJS6_DEPLOYMENT_READY_FILE` 标记。 */
  async reportDeploymentReady(): Promise<void> {
    const { deploymentReadyFile, runtimeDeployment, deviceId, topics, deviceInfoPromise } = this.opts;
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
    await this.publishDeploymentEvent({
      ...baseEvent,
      phase: "VERIFYING",
      code: "CLIENT_CONNECTED",
      message: "New client connected to the stable management channel",
    });
    await this.publishMqttWithAck(topics.info, await deviceInfoPromise, true);
    await this.publishDeploymentEvent({
      ...baseEvent,
      timestamp: Date.now(),
      phase: "SUCCEEDED",
      code: "DEPLOYMENT_READY",
      message: "New client passed deployment health checks",
    });
    fs.mkdirSync(path.dirname(deploymentReadyFile), { recursive: true });
    fs.writeFileSync(deploymentReadyFile, `${Date.now()}\n`, { encoding: "utf8", mode: 0o600 });
  }

  /** 原子写入 Supervisor 待激活描述并以退出码 98 交接给守护进程。 */
  async requestSupervisorActivation(pending: PendingActivation): Promise<void> {
    const pendingPath = path.join(this.opts.deploymentRootDirectory, "run", "pending-activation.json");
    fs.mkdirSync(path.dirname(pendingPath), { recursive: true });
    const temporaryPath = `${pendingPath}.${process.pid}.tmp`;
    fs.writeFileSync(temporaryPath, `${JSON.stringify(pending, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    fs.renameSync(temporaryPath, pendingPath);
    await new Promise((resolve) => setTimeout(resolve, 250));
    process.exit(98);
  }
}

/** 管理本地设备事件观察脚本的拉起、轮询与恢复。 */
export class DeviceEventObserverRunner {
  private watcher: NodeJS.Timeout | null = null;
  private restartTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly options: {
      stagingDirectory: string;
      tempScriptDirectory: string;
      eventsConfig: Autojs6Config["events"];
      rootPort: RootCommandPort;
      ensureAccessibility: () => Promise<void>;
      onEvent: (raw: unknown) => void;
      restartDelayMs?: number;
    },
  ) {}

  /** 启动或重新应用观察器脚本。 */
  async apply(): Promise<void> {
    if (this.watcher) clearInterval(this.watcher);
    this.watcher = null;
    const { stagingDirectory, tempScriptDirectory, eventsConfig, rootPort } = this.options;
    const controlPath = path.join(tempScriptDirectory, "autojs_observer.instance");
    const instanceId = crypto.randomUUID();
    const localControlPath = path.join(stagingDirectory, "local_autojs_observer.instance");
    fs.writeFileSync(localControlPath, instanceId, "utf8");
    if (!Object.values(eventsConfig).some((item) => item.enabled)) {
      await rootPort.runRoot(
        `cp ${shellQuote(localControlPath)} ${shellQuote(controlPath)} && chmod 600 ${shellQuote(controlPath)} && rm -f ${shellQuote(localControlPath)}`,
      );
      return;
    }
    await this.options.ensureAccessibility();
    const observerPath = path.join(tempScriptDirectory, "autojs_observer.js");
    const eventPath = path.join(tempScriptDirectory, "autojs_events.txt");
    const processingPath = path.join(tempScriptDirectory, "autojs_events.processing");
    const localPath = path.join(stagingDirectory, "local_autojs_observer.js");
    fs.writeFileSync(localPath, buildObserverScript(eventPath, eventsConfig, controlPath, instanceId), "utf8");
    await rootPort.runRoot(
      `cp ${shellQuote(localControlPath)} ${shellQuote(controlPath)} && cp ${shellQuote(localPath)} ${shellQuote(observerPath)} && chmod 600 ${shellQuote(controlPath)} ${shellQuote(observerPath)} && rm -f ${shellQuote(localControlPath)} ${shellQuote(localPath)} ${shellQuote(eventPath)} ${shellQuote(processingPath)} && am start -n ${AUTOJS_PACKAGE_NAME}/org.autojs.autojs.external.open.RunIntentActivity -d file://${observerPath} -t text/javascript`,
    );
    this.watcher = setInterval(() => {
      if (!fs.existsSync(eventPath)) return;
      try {
        fs.renameSync(eventPath, processingPath);
        let content = "";
        try {
          content = fs.readFileSync(processingPath, "utf8");
        } finally {
          fs.rmSync(processingPath, { force: true });
        }
        for (const line of content.split("\n").filter(Boolean)) {
          try {
            this.options.onEvent(JSON.parse(line) as unknown);
          } catch (error) {
            console.warn("[EVENT] Ignored malformed observer line", error);
          }
        }
      } catch (error) {
        console.error("[EVENT] Failed to read observer result", error);
      }
    }, 1000);
  }

  /** 在强制终止任务引擎后延迟重新拉起观察器脚本。 */
  scheduleRestart(): void {
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      void this.apply().catch((error) =>
        console.error("[EVENT] Failed to restart configured observers", error),
      );
    }, this.options.restartDelayMs ?? 2000);
  }

  /** 停止观察器轮询与待执行重启定时器。 */
  stop(): void {
    if (this.watcher) clearInterval(this.watcher);
    this.watcher = null;
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = null;
  }
}
