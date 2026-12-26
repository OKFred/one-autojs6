import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import mqtt from "mqtt";
import { LocalTaskBridge } from "./local-task-bridge.js";
import { claimScenarioTask } from "./scenario-admission.js";
import { openTaskMedia } from "./task-media-host.js";

import { AdbKeyboardManager } from "./adb-keyboard.js";
import { AutoJsRunner, createSuRootCommandPort } from "./autojs-runner.js";
import { loadConfig, resolveReportChannels } from "./config.js";
import { DeploymentManager } from "./deployment-manager.js";
import { collectDeviceInfo } from "./device-info.js";
import { createGateVisitor } from "./gate-visitor.js";
import {
  buildDeviceManagementTopics,
  buildPresencePayload,
  DeviceEventObserverRunner,
  ManagementReporter,
} from "./management-reporter.js";
import { forceReconnectMqtt } from "./mqtt-reconnect.js";
import { AndroidNetworkChangeMonitor } from "./network-change-monitor.js";
import { curlProbe, NetworkRoutingManager } from "./network-routing.js";
import { DeviceOpsExecutor } from "./ops-executor.js";
import { DEVICE_OPS } from "./ops-protocol.js";
import { DeviceOpsSessionManager, type DeviceOpsSessionEvent } from "./ops-session.js";
import {
  createFileOutboxStorage,
  createHttpTaskCallbackPoster,
  TaskResultOutboxDispatcher,
} from "./outbox-dispatcher.js";
import { PhoneHealthReporter } from "./phone-health.js";
import type { DeviceInfoPayload } from "./protocol.js";
import { deploymentRuntimeInfo, loadReleaseManifest } from "./release-manifest.js";
import { RemoteSessionPeer } from "./remote-session-peer.js";
import type { RemoteSessionEvent } from "./remote-session-protocol.js";
import { RTC_SIDECAR_RELEASE_PATH } from "./rtc-sidecar-client.js";
import {
  createDeviceLogId,
  initializeRuntimeLogging,
  redactBrokerUrl,
} from "./runtime-logger.js";
import { activateScenarioBundles } from "./scenario-bundle-loader.js";
import { TaskOrchestrator } from "./task-orchestrator.js";
import { listRegisteredScripts } from "./task-registry.js";
import { getEmqxBrokerUrl, rejectedSubscriptionTopics } from "./utils/mqtt.js";

const currentFile = fileURLToPath(import.meta.url);
const sourceDirectory = path.dirname(currentFile);
const mobileRoot = path.resolve(sourceDirectory, "..");
const logsDirectory = path.resolve(process.env.AUTOJS6_LOG_DIR || path.join(mobileRoot, "logs"));
const stateDirectory = path.resolve(process.env.AUTOJS6_STATE_DIR || path.join(mobileRoot, "state"));
const sharedStateDirectory = path.resolve(process.env.AUTOJS6_SHARED_STATE_DIR || stateDirectory);
const resultOutboxDirectory = path.join(sharedStateDirectory, "task-result-outbox");
const releaseManifest = loadReleaseManifest();
const runtimeDeployment = deploymentRuntimeInfo(releaseManifest);
const clientVersion = releaseManifest.packageVersion;
const rtcSidecarDigest = releaseManifest.files[RTC_SIDECAR_RELEASE_PATH];

initializeRuntimeLogging(logsDirectory);
dotenv.config();

const mqttUsername = process.env.EMQX_USERNAME;
const mqttHost = process.env.EMQX_HOST;
if (!mqttUsername || !mqttHost) {
  throw new Error("EMQX_USERNAME and EMQX_HOST are required in .env");
}

const { config, rawConfig, configPath } = loadConfig();
const gateVisitor = createGateVisitor(
  process.env.AUTOJS6_GATE_VISITOR_PORT,
  process.env.AUTOJS6_REPORT_URL,
  config.report.httpBaseUrl,
  process.env.AUTOJS6_GATE_VISITOR_CA_FILE,
);
const deviceId = config.deviceId || mqttUsername;
if (!/^[A-Za-z0-9._:-]{1,100}$/.test(deviceId)) {
  throw new Error("deviceId may only contain letters, numbers, dot, underscore, colon and hyphen");
}

const brokerUrl = getEmqxBrokerUrl();
const tempScriptBase = process.env.TEMP_SCRIPT_DIR || "/sdcard/Download";
const tempScriptDirectory =
  process.env.AUTOJS6_TEMP_SCRIPT_DIR ||
  path.join(
    tempScriptBase,
    "one-autojs6-runtime",
    runtimeDeployment.environment,
    runtimeDeployment.lastDeploymentId || "development",
  );
const deploymentRootDirectory = path.resolve(
  process.env.AUTOJS6_DEPLOYMENT_ROOT ||
    path.join(process.env.HOME || mobileRoot, ".local", "share", "one-autojs6"),
);
const deploymentReadyFile = process.env.AUTOJS6_DEPLOYMENT_READY_FILE || "";
fs.mkdirSync(tempScriptDirectory, { recursive: true });

const deviceLogId = createDeviceLogId(deviceId);
const reportToken = process.env.AUTOJS6_REPORT_TOKEN;
const reportChannels = resolveReportChannels(config.report.transport, process.env.AUTOJS6_REPORT_URL);
const usesMqttReporting = reportChannels.mqtt;
const usesHttpReporting = reportChannels.http;

if (usesHttpReporting && (!config.report.httpBaseUrl || !reportToken)) {
  throw new Error("HTTP reporting requires report.httpBaseUrl and AUTOJS6_REPORT_TOKEN");
}
if (config.ops.enabled && !reportToken) {
  throw new Error("WSS operations require AUTOJS6_REPORT_TOKEN");
}
if (config.remoteControl.enabled && !reportToken) {
  throw new Error("Remote-control relay requires AUTOJS6_REPORT_TOKEN");
}

if (config.scenarioBundles.length > 0) {
  const loadedBundles = await activateScenarioBundles({
    deploymentRoot: deploymentRootDirectory,
    references: config.scenarioBundles,
  });
  console.log(`[SCENARIO] Activated ${loadedBundles.length} scenario bundle(s)`);
}

const adbKeyboardManager = new AdbKeyboardManager(
  config.inputMethod.adbKeyboard,
  sharedStateDirectory,
);
try {
  if (await adbKeyboardManager.recoverOnStartup()) {
    console.log("[IME] Recovered input method state after interrupted task");
  }
} catch (error) {
  console.error("[IME] Input method recovery failed; refusing to accept device tasks", error);
  throw error;
}

const topics = buildDeviceManagementTopics(deviceId);
const deviceInfoPromise: Promise<DeviceInfoPayload> = collectDeviceInfo(
  deviceId,
  clientVersion,
  listRegisteredScripts()
    .filter(({ scriptId }) => config.security.allowedScriptIds.includes(scriptId))
    .map(({ scriptId, version, scenario }) => ({ scriptId, version, ...(scenario ? { scenario } : {}) })),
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
          topic: topics.presence,
          payload: JSON.stringify(buildPresencePayload(deviceId, "OFFLINE")),
          qos: config.mqtt.qos,
          retain: true,
        },
      }
    : {}),
});

const reporter = new ManagementReporter({
  deviceId,
  mqttClient,
  mqttQos: config.mqtt.qos,
  topics,
  usesMqttReporting,
  usesHttpReporting,
  taskStateMqttConsumer: config.report.taskStateMqttConsumer,
  httpBaseUrl: config.report.httpBaseUrl,
  fetchImpl: gateVisitor?.fetch,
  reportToken,
  requestTimeoutMs: config.report.requestTimeoutMs,
  eventsConfig: config.events,
  deploymentRootDirectory,
  deploymentReadyFile,
  runtimeDeployment,
  deviceInfoPromise,
});

const rootCommandPort = createSuRootCommandPort();
let reportingStarted = false;
const networkRoutingManager = new NetworkRoutingManager(sharedStateDirectory, {
  readRoot: rootCommandPort.readRoot,
  runRoot: rootCommandPort.runRoot,
  reconnectManagement: () => forceReconnectMqtt(mqttClient),
  probe: curlProbe,
  now: () => Date.now(),
  reportStatus: (status) => {
    if (reportingStarted) reporter.publishNetworkRoutingStatus(status);
  },
});
const networkChangeMonitor = new AndroidNetworkChangeMonitor(
  () => networkRoutingManager.checkDrift("NETWORK_CHANGE"),
  { onWarning: (message, error) => console.warn(`[NETWORK_ROUTING] ${message}`, error || "") },
);

try {
  await networkRoutingManager.restoreOnStartup();
} catch (error) {
  console.error("[NETWORK_ROUTING] Startup restore is degraded", error);
}
networkChangeMonitor.start();
setInterval(
  () =>
    void networkRoutingManager
      .checkDrift()
      .catch((error) => console.warn("[NETWORK_ROUTING] Drift check failed", error)),
  60_000,
);

const phoneHealthReporter = new PhoneHealthReporter(
  config.phoneHealthTelemetry,
  sharedStateDirectory,
  (topic, payload) => reporter.publishMqttWithAck(topic, payload, false, 1),
);

const outboxDispatcher = new TaskResultOutboxDispatcher({
  deviceId,
  storage: createFileOutboxStorage(resultOutboxDirectory),
  transport: {
    isMqttReady: () => usesMqttReporting && mqttClient.connected,
    publishMqtt: (result) => reporter.publishMqttWithAck(topics.results, result, false),
    postHttpCallback: createHttpTaskCallbackPoster({
      trustedHttpBaseUrl: config.report.httpBaseUrl,
      fetchImpl: gateVisitor?.fetch,
      reportToken,
      requestTimeoutMs: config.report.requestTimeoutMs,
    }),
  },
});

let observerRunner: DeviceEventObserverRunner | null = null;
const autoJsRunner = new AutoJsRunner({
  stagingDirectory: sourceDirectory,
  tempScriptDirectory,
  resultPollIntervalMs: config.tasks.resultPollIntervalMs,
  rootPort: rootCommandPort,
  imePort: adbKeyboardManager,
  onForceTerminated: () => observerRunner?.scheduleRestart(),
});
observerRunner = new DeviceEventObserverRunner({
  stagingDirectory: sourceDirectory,
  tempScriptDirectory,
  eventsConfig: config.events,
  rootPort: rootCommandPort,
  ensureAccessibility: () => autoJsRunner.ensureAccessibilityService(),
  onEvent: (raw) => reporter.publishObserverEvent(raw),
});

let remoteSessionPeer: RemoteSessionPeer | null = null;
const localBridge = new LocalTaskBridge(
  path.join(process.env.HOME || mobileRoot, ".one-autojs6-private"),
  deviceId, rawConfig, config.security.allowedScriptIds, outboxDispatcher,
);
const taskOrchestrator = new TaskOrchestrator({
  deviceId,
  allowedScriptIds: config.security.allowedScriptIds,
  maxParamsBytes: config.security.maxParamsBytes,
  maxTaskTimeoutMs: config.tasks.maxTimeoutMs,
  queueLimit: config.tasks.queueLimit,
  stateDirectory,
  sharedStateDirectory,
  rawConfig,
  resultSink: localBridge,
  claimScenarioTask: request => claimScenarioTask(sharedStateDirectory, request),
  openMedia: process.env.AUTOJS6_TASK_MEDIA === "1" ? (request, sessionId, signal) => openTaskMedia({
    managementUrl: process.env.AUTOJS6_REPORT_URL,
    reportUrl: config.report.httpBaseUrl,
    reportToken,
    visitor: gateVisitor,
    root: mobileRoot,
    files: releaseManifest.files,
    relayHost: process.env.AUTOJS6_MEDIA_TURN_HOST,
    lan: process.env.AUTOJS6_MEDIA_LAN_CIDR,
  }, request, sessionId, signal) : undefined,
  scenarioPort: localBridge,
  isExclusiveTask: id => localBridge.isExclusive(id),
  autoJsRunner,
  onStateSnapshot: (snapshot) => reporter.publishTaskStateSnapshot(snapshot),
  networkRouting: networkRoutingManager,
  isExecutionPaused: () => Boolean(remoteSessionPeer?.isActive()),
});

const opsExecutor = new DeviceOpsExecutor({
  fileRoots: [
    ...config.ops.fileRoots,
    { id: "client-logs", label: "Client logs", path: logsDirectory },
    { id: "client-run", label: "Deployment runtime", path: path.join(deploymentRootDirectory, "run") },
  ],
  sharedStateDirectory,
});

const opsSessionManager = new DeviceOpsSessionManager({
  deviceId,
  reportToken: reportToken || "",
  allowedWsOrigins: config.ops.allowedWsOrigins,
  gateVisitor,
  executor: opsExecutor,
  isDeploymentBlocked: () => taskOrchestrator.isDeploymentBlocked(),
  isRemoteControlBlocked: () =>
    Boolean(remoteSessionPeer?.isActive() || taskOrchestrator.hasActiveClientTask()),
  publishEvent: (event: DeviceOpsSessionEvent) =>
    reporter.publishMqttWithAck(topics.opsEvents, event, false),
});

remoteSessionPeer = config.remoteControl.enabled
  ? new RemoteSessionPeer({
      deviceId,
      reportToken: reportToken || "",
      allowedRelayOrigins: config.remoteControl.allowedRelayOrigins,
      localScrcpyUrl: config.remoteControl.localScrcpyUrl,
      isDeploymentBlocked: () => taskOrchestrator.isDeploymentBlocked(),
      isDeviceControlBusy: () => Boolean(!taskOrchestrator.isIdle() || opsSessionManager.isActive()),
      onInactive: () => taskOrchestrator.processNextTask(),
      publishEvent: (event: RemoteSessionEvent) =>
        reporter.publishMqttWithAck(topics.remoteSessionEvents, event, false),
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
  fetchArtifact: gateVisitor?.fetch,
  rootDirectory: deploymentRootDirectory,
  hooks: {
    blockTaskIntake: (deploymentId) => {
      taskOrchestrator.blockForDeployment(deploymentId);
      void opsSessionManager.close("DEPLOYMENT_STARTED", "Operations session closed because deployment started");
      void remoteSessionPeer?.close("DEPLOYMENT_STARTED", "Remote session closed because deployment started");
    },
    unblockTaskIntake: (deploymentId) => taskOrchestrator.unblockForDeployment(deploymentId),
    cancelQueuedTasks: (deploymentId) => taskOrchestrator.cancelQueuedTasksForDeployment(deploymentId),
    isTaskExecutorIdle: () => taskOrchestrator.isIdle(),
    forceStopActiveTask: (deploymentId) => taskOrchestrator.forceStopActiveTaskForDeployment(deploymentId),
    publishEvent: (event) => reporter.publishDeploymentEvent(event),
    activate: (pending) => reporter.requestSupervisorActivation(pending),
  },
});

let mqttConnectionHandled = false;
let heartbeatTimer: NodeJS.Timeout | null = null;
let deploymentIntakeChain = Promise.resolve();
let remoteSessionIntakeChain = Promise.resolve();

function handleMqttConnect(): void {
  if (mqttConnectionHandled) return;
  mqttConnectionHandled = true;
  const managementTopics = [topics.tasks, topics.taskControl, topics.deploymentCommands];
  if (config.ops.enabled) managementTopics.push(topics.opsCommands);
  if (config.remoteControl.enabled) managementTopics.push(topics.remoteSessionCommands);
  mqttClient.subscribe(managementTopics, { qos: config.mqtt.qos }, (error, granted = []) => {
    const rejectedTopics = rejectedSubscriptionTopics(granted);
    if (error || rejectedTopics.length > 0) {
      console.error(
        `[MQTT] Management subscription failed device=${deviceLogId}`,
        error || new Error(`Broker rejected management topics: ${rejectedTopics.join(", ")}`),
      );
      return;
    }
    console.log(`[MQTT] Management subscriptions ready device=${deviceLogId}`);
    void reporter.replayDeploymentOutcomes();
    void phoneHealthReporter.replay();
    taskOrchestrator.publishTaskState();
    void reporter
      .reportDeploymentReady()
      .catch((readyError) => console.error("[DEPLOYMENT] Health report failed", readyError));
  });
  if (reportingStarted) {
    reporter.publishOnlinePresence();
    networkRoutingManager.reportCurrentStatus();
    reporter.publishStaticDeviceInfo();
  } else {
    startDeviceReporting();
  }
  void outboxDispatcher.replay();
}

mqttClient.on("connect", handleMqttConnect);
mqttClient.on("close", () => { mqttConnectionHandled = false; });
if (mqttClient.connected) handleMqttConnect();

mqttClient.on("message", (topic, payload, packet) => {
  if (
    topic !== topics.tasks &&
    topic !== topics.taskControl &&
    topic !== topics.deploymentCommands &&
    topic !== topics.opsCommands &&
    topic !== topics.remoteSessionCommands
  )
    return;
  try {
    const value: unknown = JSON.parse(payload.toString());
    if (topic === topics.taskControl) {
      if (packet.retain) {
        console.warn("[TASK] Ignored retained task control command");
        return;
      }
      void taskOrchestrator.submitControl(value);
      return;
    }
    if (topic === topics.deploymentCommands) {
      deploymentIntakeChain = deploymentIntakeChain
        .then(() => deploymentManager.handle(value))
        .catch((error) => console.error("[DEPLOYMENT] Failed to process deployment command", error));
      return;
    }
    if (topic === topics.opsCommands) {
      void opsSessionManager
        .handleOpenCommand(value)
        .catch((error) => console.error("[OPS] Failed to process open-session command", error));
      return;
    }
    if (topic === topics.remoteSessionCommands) {
      if (!remoteSessionPeer) return;
      const peer = remoteSessionPeer;
      remoteSessionIntakeChain = remoteSessionIntakeChain
        .then(() => peer.handleOpenCommand(value))
        .catch((error) => console.error("[REMOTE] Failed to process remote-session invitation", error));
      return;
    }
    if (!packet.retain && localBridge.permitsRemote(value)) void taskOrchestrator.submitTask(value);
  } catch (error) {
    console.warn("[MQTT] Ignored non-JSON management payload", error);
  }
});

mqttClient.on("error", (error) => console.error("[MQTT] Connection error", error));

/** Start once on the first broker connection or after the startup grace period. */
function startDeviceReporting(): void {
  if (reportingStarted) return;
  reportingStarted = true;
  void observerRunner
    ?.apply()
    .catch((error) => console.error("[EVENT] Failed to start configured observers", error));
  networkRoutingManager.reportCurrentStatus();
  reporter.publishOnlinePresence();
  reporter.publishStaticDeviceInfo();
  if (heartbeatTimer) clearInterval(heartbeatTimer);
  heartbeatTimer = setInterval(() => {
    reporter.publishOnlinePresence();
  }, config.report.heartbeatSeconds * 1000);
  outboxDispatcher.startRetryLoop();
  taskOrchestrator.startStatePublishLoop();
  phoneHealthReporter.start();
}

process.once("exit", () => {
  networkChangeMonitor.stop();
  observerRunner?.stop();
  outboxDispatcher.stopRetryLoop();
  taskOrchestrator.stopStatePublishLoop();
  phoneHealthReporter.stop();
});

await localBridge.listen(taskOrchestrator);
mqttClient.connect();
// A normal TLS handshake is not a delivery failure. Still report if MQTT stays offline.
setTimeout(startDeviceReporting, 5000).unref();

console.log(`[CLIENT] AutoJS6 device client ${clientVersion} started`);
console.log(`[CLIENT] deviceId=configured broker=${redactBrokerUrl(brokerUrl)}`);
console.log(`[CLIENT] config=${configPath} MQTT task subscription configured`);
