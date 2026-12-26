import assert from "node:assert/strict";

import {
  createHttpTaskCallbackPoster,
  createInMemoryOutboxStorage,
  RESULT_OUTBOX_MAX_AGE_MS,
  TaskResultOutboxDispatcher,
  type TaskResultOutboxEntry,
} from "../src/outbox-dispatcher.js";
import type { DeviceTaskRequest, DeviceTaskResult } from "../src/protocol.js";

function makeRequest(
  taskId: string,
  callbackUrl?: string,
): DeviceTaskRequest {
  return {
    protocolVersion: 2,
    taskId,
    deviceId: "device-alpha",
    scriptId: "device.apps.list",
    params: {},
    timeoutMs: 30_000,
    createdAt: 1_000,
    expiresAt: 61_000,
    traceId: `trace_${taskId}`,
    ...(callbackUrl ? { callbackUrl } : {}),
    priority: "NORMAL",
    preemptRunning: false,
  };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
}

// 1. 先持久化再投递：MQTT 在线时自动确认并移除 Outbox 条目
{
  let currentNow = 10_000;
  const storage = createInMemoryOutboxStorage();
  const mqttDelivered: DeviceTaskResult[] = [];
  let sawPersistedDuringSend = false;

  const dispatcher = new TaskResultOutboxDispatcher({
    deviceId: "device-alpha",
    storage,
    now: () => currentNow,
    transport: {
      isMqttReady: () => true,
      publishMqtt: async (result) => {
        sawPersistedDuringSend = storage.has(result.taskId);
        mqttDelivered.push(result);
      },
    },
  });

  const recorded = dispatcher.recordAndDispatch({
    request: makeRequest("task_mqtt_ok_1"),
    startedAt: 9_250,
    status: "SUCCESS",
    code: "OK",
    message: "Completed",
    data: { count: 3 },
  });
  await flushMicrotasks();

  assert.equal(sawPersistedDuringSend, true, "entry must be persisted before network I/O");
  assert.equal(storage.size(), 0, "confirmed entry must be removed from outbox");
  assert.equal(mqttDelivered.length, 1);
  assert.equal(recorded.durationMs, 750);
  assert.deepEqual(recorded.data, { count: 3 });
}

// 2. MQTT 离线落盘缓冲，恢复连接后 replay 成功重放并清理
{
  let mqttOnline = false;
  let currentNow = 20_000;
  const storage = createInMemoryOutboxStorage();
  const mqttDelivered: string[] = [];

  const dispatcher = new TaskResultOutboxDispatcher({
    deviceId: "device-alpha",
    storage,
    now: () => currentNow,
    onWarning: () => undefined,
    transport: {
      isMqttReady: () => mqttOnline,
      publishMqtt: async (result) => {
        mqttDelivered.push(result.taskId);
      },
    },
  });

  dispatcher.recordAndDispatch({
    request: makeRequest("task_offline_01"),
    startedAt: 19_500,
    status: "SUCCESS",
    code: "OK",
    message: "Buffered while offline",
  });
  await flushMicrotasks();

  assert.equal(storage.has("task_offline_01"), true);
  assert.equal(mqttDelivered.length, 0);

  const stillOfflineSummary = await dispatcher.replay();
  assert.equal(stillOfflineSummary.pending, 1);
  assert.equal(storage.has("task_offline_01"), true);

  mqttOnline = true;
  currentNow = 25_000;
  const recoveredSummary = await dispatcher.replay();
  assert.equal(recoveredSummary.delivered, 1);
  assert.equal(storage.size(), 0);
  assert.deepEqual(mqttDelivered, ["task_offline_01"]);
}

// 3. MQTT 确认后跳过回调；双通道失败时保留终态，重放时仍优先 MQTT。
{
  const storage = createInMemoryOutboxStorage();
  let httpShouldFail = true;
  let mqttShouldFail = false;
  let mqttAttempts = 0;
  let httpAttempts = 0;

  const dispatcher = new TaskResultOutboxDispatcher({
    deviceId: "device-alpha",
    storage,
    onWarning: () => undefined,
    transport: {
      isMqttReady: () => true,
      publishMqtt: async () => {
        mqttAttempts += 1;
        if (mqttShouldFail) throw new Error("broker unavailable");
      },
      postHttpCallback: async () => {
        httpAttempts += 1;
        if (httpShouldFail) throw new Error("502 Bad Gateway");
      },
    },
  });

  dispatcher.recordAndDispatch({
    request: makeRequest(
      "task_cb_auth_01",
      "https://gate.example.test/api/mobile/callback/task_cb_auth_01",
    ),
    startedAt: 1_000,
    status: "SUCCESS",
    code: "OK",
    message: "Done",
  });
  await flushMicrotasks();

  assert.equal(mqttAttempts, 1);
  assert.equal(httpAttempts, 0);
  assert.equal(storage.has("task_cb_auth_01"), false);

  mqttShouldFail = true;
  dispatcher.recordAndDispatch({
    request: makeRequest("task_cb_retry", "https://gate.example.test/callback"),
    startedAt: 1_000, status: "SUCCESS", code: "OK", message: "Done",
  });
  await flushMicrotasks();
  assert.equal(httpAttempts, 1);
  assert.equal(storage.has("task_cb_retry"), true);

  // 切换到 HTTP 可用，并模拟同一条目并发重放幂等保护
  httpShouldFail = false;
  let releaseHttp!: () => void;
  const slowStorage = createInMemoryOutboxStorage();
  let slowHttpCalls = 0;
  const slowDispatcher = new TaskResultOutboxDispatcher({
    deviceId: "device-alpha",
    storage: slowStorage,
    transport: {
      postHttpCallback: () =>
        new Promise<void>((resolve) => {
          slowHttpCalls += 1;
          releaseHttp = resolve;
        }),
    },
  });
  const entry: TaskResultOutboxEntry = {
    result: {
      protocolVersion: 2,
      taskId: "task_concurrent_1",
      deviceId: "device-alpha",
      scriptId: "device.apps.list",
      status: "SUCCESS",
      code: "OK",
      message: "ok",
      data: null,
      startedAt: 100,
      finishedAt: 200,
      durationMs: 100,
      traceId: "trace_concurrent_1",
    },
    callbackUrl: "https://gate.example.test/cb",
    persistedAt: 200,
  };
  slowStorage.save(entry);
  const firstAttempt = slowDispatcher.deliverEntry(entry);
  const duplicateAttempt = slowDispatcher.deliverEntry(entry);
  assert.equal(await duplicateAttempt, false, "concurrent duplicate delivery must short-circuit");
  releaseHttp();
  assert.equal(await firstAttempt, true);
  assert.equal(slowHttpCalls, 1);
  assert.equal(slowStorage.size(), 0);

  const replaySummary = await dispatcher.replay();
  assert.equal(replaySummary.delivered, 1);
  assert.equal(httpAttempts, 2);
  assert.equal(storage.size(), 0);
}

// 4. 24h 过期淘汰与损坏 JSON 条目自愈清理
{
  const baseTime = 1_000_000_000;
  const expiredEntry: TaskResultOutboxEntry = {
    result: {
      protocolVersion: 2,
      taskId: "task_expired_24h",
      deviceId: "device-alpha",
      scriptId: "device.apps.list",
      status: "FAILURE",
      code: "ERR",
      message: "stale",
      data: null,
      startedAt: baseTime - 100,
      finishedAt: baseTime,
      durationMs: 100,
      traceId: "trace_expired_24h",
    },
    persistedAt: baseTime,
  };
  const freshEntry: TaskResultOutboxEntry = {
    result: {
      ...expiredEntry.result,
      taskId: "task_fresh_valid",
      traceId: "trace_fresh_valid",
    },
    persistedAt: baseTime + RESULT_OUTBOX_MAX_AGE_MS - 1_000,
  };

  const storage = createInMemoryOutboxStorage([expiredEntry, freshEntry]);
  storage.injectRaw("corrupt_entry.json", "{invalid-json");

  const warnings: string[] = [];
  const deliveredIds: string[] = [];
  const dispatcher = new TaskResultOutboxDispatcher({
    deviceId: "device-alpha",
    storage,
    now: () => baseTime + RESULT_OUTBOX_MAX_AGE_MS + 1,
    onWarning: (msg) => warnings.push(msg),
    transport: {
      isMqttReady: () => true,
      publishMqtt: async (res) => {
        deliveredIds.push(res.taskId);
      },
    },
  });

  const summary = await dispatcher.replay();
  assert.deepEqual(summary, {
    delivered: 1,
    expired: 1,
    corrupted: 1,
    pending: 0,
  });
  assert.deepEqual(deliveredIds, ["task_fresh_valid"]);
  assert.equal(storage.size(), 0);
  assert.equal(warnings.some((w) => w.includes("corrupt_entry.json")), true);
}

// 5. HTTP Callback 发送器同源与 HTTPS 安全边界校验（纯内存假 fetch）
{
  const capturedHeaders: Array<Record<string, string>> = [];
  const poster = createHttpTaskCallbackPoster({
    trustedHttpBaseUrl: "https://gate.example.test/api/v1",
    reportToken: "device-test-token",
    requestTimeoutMs: 5_000,
    fetchImpl: (async (_input, init) => {
      capturedHeaders.push((init?.headers ?? {}) as Record<string, string>);
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch,
  });

  const baseResult: DeviceTaskResult = {
    protocolVersion: 2,
    taskId: "task_http_poster",
    deviceId: "device-alpha",
    scriptId: "device.apps.list",
    status: "SUCCESS",
    code: "OK",
    message: "ok",
    data: null,
    startedAt: 10,
    finishedAt: 20,
    durationMs: 10,
    traceId: "trace_http_poster",
  };

  await assert.rejects(
    () =>
      poster({
        result: baseResult,
        callbackUrl: "http://gate.example.test/callback",
        persistedAt: 20,
      }),
    /HTTPS/,
  );

  await assert.rejects(
    () =>
      poster({
        result: baseResult,
        callbackUrl: "https://untrusted.example.test/callback",
        persistedAt: 20,
      }),
    /origin/,
  );

  await poster({
    result: baseResult,
    callbackUrl: "https://gate.example.test/callbacks/task_http_poster",
    persistedAt: 20,
  });
  assert.equal(capturedHeaders.length, 1);
  assert.equal(capturedHeaders[0]?.["X-Device-Token"], "device-test-token");
}

console.log("outbox dispatcher in-memory tests passed");
