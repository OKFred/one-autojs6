import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { setImmediate as tick } from "node:timers/promises";
import { DEFAULT_CONFIG } from "../src/config.js";
import {
  buildDeviceManagementTopics, ManagementReporter, type ManagementReporterOptions,
} from "../src/management-reporter.js";
import type { DeviceDeploymentEvent } from "../src/deployment-protocol.js";
import type { DeviceTaskStateSnapshot } from "../src/task-state.js";

type Ack = (error?: Error, packet?: { messageId: number }) => void;
const id = "fixture-device";
const topics = buildDeviceManagementTopics(id);
const event: DeviceDeploymentEvent = {
  deploymentId: "fixture", protocolVersion: 1, deviceId: id, phase: "VERIFYING",
  code: "OK", message: "ok", releaseVersion: "v1.0.0", environment: "development",
  environmentRevision: 1, timestamp: 1,
};
const idle: DeviceTaskStateSnapshot = {
  deviceId: id, protocolVersion: 2, timestamp: 100, revision: 1, sessionId: "session",
  sessionStartedAt: 1, queued: [], running: null,
};

/**
 * Record both channels without opening any network connection.
 * @param overrides Test-specific channel policy.
 * @returns Reporter with controllable broker and HTTP responses.
 */
function fixture(overrides: Partial<ManagementReporterOptions> = {}) {
  const sent: Array<{ topic: string; payload: string; qos: number; retain: boolean }> = [];
  const http: Array<{ kind: string; payload: string }> = [];
  const broker = Object.assign(new EventEmitter(), {
    connected: true,
    ack: (cb: Ack) => cb(),
    publish(topic: string, payload: string, opts: { qos: number; retain: boolean }, cb: Ack) {
      sent.push({ topic, payload, ...opts });
      this.ack(cb);
    },
  });
  const httpStatus = { ok: true };
  const options = {
    deviceId: id, topics, eventsConfig: DEFAULT_CONFIG.events, mqttQos: 0,
    mqttClient: broker, usesMqttReporting: true, usesHttpReporting: true,
    requestTimeoutMs: 250, mqttAckTimeoutMs: 25,
    httpBaseUrl: "https://gate.example.test/device", reportToken: "test",
    fetchImpl: async (url: string, init: RequestInit) => {
      assert.equal(init.redirect, "error");
      http.push({ kind: url.split("/").at(-1)!, payload: String(init.body) });
      return Response.json({ ok: httpStatus.ok }, { status: httpStatus.ok ? 200 : 503 });
    },
    deviceInfoPromise: Promise.resolve({ deviceId: id }),
    ...overrides,
  } as unknown as ManagementReporterOptions;
  return { reporter: new ManagementReporter(options), broker, http, httpStatus, sent };
}

{
  const { reporter, sent, http } = fixture({ taskStateMqttConsumer: true });
  reporter.publishOnlinePresence();
  reporter.publishStaticDeviceInfo();
  reporter.publishObserverEvent({ type: "battery", data: { level: 60 } });
  reporter.publishTaskStateSnapshot(idle);
  reporter.publishNetworkRoutingStatus({} as Parameters<typeof reporter.publishNetworkRoutingStatus>[0]);
  await reporter.publishDeploymentEvent(event);
  await tick();
  assert.equal(http.length, 0);
  assert.equal(sent.length, 6);
  assert.ok(sent.every((x) => x.qos === 1));
  assert.deepEqual(sent.filter((x) => !x.retain).map((x) => x.topic), [topics.events, topics.deploymentEvents]);
}

{
  const { reporter, broker, sent, http, httpStatus } = fixture();
  broker.connected = false;
  await reporter.publishDeploymentEvent(event);
  assert.equal(sent.length, 0);
  assert.equal(http.length, 1);
  broker.connected = true;
  broker.ack = (cb) => cb(new Error("nack"));
  reporter.publishObserverEvent({ type: "network", data: { isConnected: true } });
  await tick();
  assert.equal(http[1].payload, sent[0].payload);
  httpStatus.ok = false;
  await assert.rejects(reporter.publishDeploymentEvent(event));
}

{
  const { reporter, broker, sent, http } = fixture({ taskStateMqttConsumer: true });
  broker.ack = (cb) => {
    broker.emit("packetreceive", { cmd: "puback", reasonCode: 16, messageId: 7 });
    cb(undefined, { messageId: 7 });
  };
  reporter.publishOnlinePresence();
  reporter.publishStaticDeviceInfo();
  reporter.publishNetworkRoutingStatus({} as Parameters<typeof reporter.publishNetworkRoutingStatus>[0]);
  reporter.publishTaskStateSnapshot(idle);
  await tick();
  assert.deepEqual(http.map((x) => x.kind).sort(), ["info", "network-routing", "presence", "task-state"]);
  assert.ok(sent.every((x) => x.retain));
  assert.deepEqual(http.map((x) => x.payload).sort(), sent.map((x) => x.payload).sort());
  // A standalone readiness probe checks broker storage, not the presence of live readers.
  await reporter.publishMqttWithAck(topics.info, {}, true);
  assert.equal(http.length, 4);
}

for (const reason of ["close", "timeout", "no-consumer", "throw"]) {
  const { reporter, broker, http } = fixture();
  let late!: Ack;
  broker.ack = (cb) => {
    late = cb;
    if (reason === "throw") throw new Error("publish failed");
    if (reason === "close") broker.emit("close");
    if (reason === "no-consumer") {
      broker.emit("packetreceive", { cmd: "puback", reasonCode: 16, messageId: 42 });
      cb(undefined, { messageId: 42 });
    }
  };
  await reporter.publishDeploymentEvent(event);
  late();
  assert.equal(http.length, 1);
  assert.deepEqual(JSON.parse(http[0].payload), event);
}

{
  const { reporter, broker, http, sent } = fixture();
  for (const offset of [0, 15_000, 30_000]) {
    reporter.publishTaskStateSnapshot({ ...idle, timestamp: idle.timestamp + offset });
  }
  assert.equal(sent.length, 3);
  assert.equal(http.length, 2);
  reporter.publishTaskStateSnapshot({
    ...idle, timestamp: 31_000,
    running: { taskId: "example", scriptId: "device.apps.list", priority: "NORMAL",
      createdAt: 1, startedAt: 10, phase: "RUNNING", cancellable: true, position: null },
  });
  reporter.publishTaskStateSnapshot({ ...idle, timestamp: 32_000 });
  assert.equal(http.length, 4);
  broker.connected = false;
  reporter.publishTaskStateSnapshot({ ...idle, sessionId: "next", timestamp: 33_000 });
  await tick();
  assert.equal(http.length, 5);
}

{
  const { reporter, http, sent } = fixture({ usesMqttReporting: false });
  reporter.publishOnlinePresence();
  reporter.publishTaskStateSnapshot(idle);
  await reporter.publishDeploymentEvent(event);
  assert.equal(sent.length, 0);
  assert.equal(http.length, 3);
}
{
  const { reporter, http, broker } = fixture({ usesHttpReporting: false });
  broker.connected = false;
  await assert.rejects(reporter.publishDeploymentEvent(event));
  assert.equal(http.length, 0);
}
console.log("management report fallback tests passed");
