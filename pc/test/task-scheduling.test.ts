import assert from "node:assert/strict";
import { test } from "node:test";
import { Hono } from "hono";
import { createTask } from "../src/controller/createTask.js";
import { switchNetwork } from "../src/controller/switchNetwork.js";
import { getTaskStatus } from "../src/controller/getTaskStatus.js";
import { createApiAuthMiddleware } from "../src/middleware/api-auth.js";
import { MqttService } from "../src/service/mqtt.service.js";
import { registerSwagger } from "../src/swagger.js";

test("Bearer task routes isolate new MQTT scheduling, legacy dispatch and Node Server", async (t) => {
  const original = process.env;
  const token = crypto.randomUUID();
  process.env = { ONE_AUTOJS6_API_TOKEN: token };
  t.after(() => {
    process.env = original;
  });
  const publishes: { topic: string; payload: Record<string, unknown> }[] = [];
  const mqtt = MqttService.getInstance();
  t.mock.method(mqtt, "hasExternalBroker", () => true);
  t.mock.method(
    mqtt,
    "publishExternal",
    async (topic: string, payload: Record<string, unknown>) => {
      publishes.push({ topic, payload });
    },
  );
  const upstream = t.mock.method(
    globalThis,
    "fetch",
    async (_url: string, init: RequestInit) => {
      const sent = JSON.parse(String(init.body));
      assert.equal(sent.priority, "NORMAL");
      assert.equal(sent.preemptRunning, false);
      assert.equal("mode" in sent || "expectedRunningTaskId" in sent, false);
      return Response.json({
        ok: true,
        message: "",
        data: { taskId: "legacy_remote", status: "PENDING" },
      });
    },
  );
  const app = new Hono();
  app.use("/api/*", createApiAuthMiddleware());
  registerSwagger(app);
  app.post("/api/tasks", createTask);
  app.post("/api/network/switch", switchNetwork);
  app.get("/api/tasks/:taskId", getTaskStatus);
  const scriptId = "scenario.sample.locate";
  const clientId = "device_test";
  const headers = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
  };
  /**
   * 通过进程内 Hono 路由提交模拟请求。
   * @param body 本次测试的调度字段。
   * @param path 待测试的兼容路由。
   * @returns 进程内 HTTP 响应。
   */
  const post = (body: object, path = "/api/tasks") =>
    app.request(path, {
      method: "POST",
      headers,
      body: JSON.stringify({ clientId, scriptId, ...body }),
    });

  for (const path of ["/api/tasks", "/api/network/switch"]) {
    const unauthorized = await app.request(path, { method: "POST" });
    assert.equal(unauthorized.status, 401);
    const malformed = await app.request(path, {
      method: "POST",
      headers,
      body: '{"mode":',
    });
    assert.equal(malformed.status, 400);
    const spec = await (await app.request("/api-spec")).json();
    assert.deepEqual(spec.security, [{ bearerAuth: [] }]);
    const route = spec.paths[path].post;
    const schema = route.requestBody.content["application/json"].schema;
    assert.deepEqual(schema.properties.mode.enum, [
      "IMMEDIATE",
      "NEXT",
      "QUEUE",
    ]);
    assert.deepEqual(schema.dependentRequired.expectedRunningTaskId, ["mode"]);
    assert.ok(route.responses[409]);
    for (const input of [
      { mode: "now" },
      { mode: null },
      { mode: false },
      { expectedRunningTaskId: "idle" },
      { priority: "URGENT" },
      { preemptRunning: 0 },
      { mode: "NEXT", priority: "HIGH" },
      { mode: "NEXT", priority: null },
      { mode: "IMMEDIATE", preemptRunning: true },
      { mode: "QUEUE", preemptRunning: false },
      ...[null, "", " IDLE ", "short", "unsafe/id", 1, [], "x".repeat(101)].map(
        (expectedRunningTaskId) => ({ mode: "QUEUE", expectedRunningTaskId }),
      ),
    ]) {
      const rejected = await post(input, path);
      assert.equal(rejected.status, 400);
      assert.deepEqual((await rejected.json()).data, {});
    }
    assert.equal(publishes.length, 0);
    for (const schedule of [
      { mode: "IMMEDIATE", expectedRunningTaskId: "idle" },
      { mode: "NEXT", expectedRunningTaskId: "current_01" },
      { mode: "QUEUE" },
    ]) {
      const response = await post(schedule, path);
      assert.equal(response.status, 200);
      const { data: receipt } = await response.json();
      assert.equal(receipt.status, "EXECUTING");
      const published = publishes.pop()!;
      assert.equal(published.topic, `autojs6/v2/devices/${clientId}/tasks`);
      const task = published.payload;
      const detail = await app.request(`/api/tasks/${receipt.taskId}`, {
        headers,
      });
      const local = (await detail.json()).data.task;
      const network = path === "/api/network/switch";
      const timeoutMs = network ? 40_000 : 120_000;
      assert.deepEqual(task, {
        taskId: receipt.taskId,
        traceId: local.traceId,
        protocolVersion: 2,
        deviceId: clientId,
        scriptId: network ? "device.network.switch" : scriptId,
        params: network ? { target: "wifi", timeoutMs: 20_000 } : {},
        timeoutMs,
        createdAt: local.expiresAtUtc - timeoutMs,
        expiresAt: local.expiresAtUtc,
        ...schedule,
      });
      assert.equal(local.mode, schedule.mode);
      assert.equal(local.expectedRunningTaskId, schedule.expectedRunningTaskId);
      assert.equal("priority" in local || "preemptRunning" in local, false);
    }
    await post({}, path);
    const legacy = publishes.pop()!.payload;
    assert.equal(legacy.priority, path === "/api/tasks" ? "NORMAL" : "HIGH");
    assert.equal(legacy.preemptRunning, false);
    assert.equal("mode" in legacy || "expectedRunningTaskId" in legacy, false);
  }
  const queryOnly = await app.request(
    `/api/network/switch?clientId=${clientId}&target=carrier`,
    {
      method: "POST",
      headers,
    },
  );
  assert.equal(queryOnly.status, 200);
  assert.deepEqual(publishes.pop()!.payload.params, {
    target: "carrier",
    timeoutMs: 20_000,
  });
  await post({ priority: "LOW", preemptRunning: true });
  const legacy = publishes.pop()!.payload;
  assert.equal(legacy.priority, "LOW");
  assert.equal(legacy.preemptRunning, true);
  process.env.NODE_SERVER_BASE_URL = "https://unused.invalid";
  for (const path of ["/api/tasks", "/api/network/switch"]) {
    const conflict = await post(
      { mode: "QUEUE", expectedRunningTaskId: "idle" },
      path,
    );
    assert.equal(conflict.status, 409);
    assert.match((await conflict.json()).message, /direct MQTT/);
  }
  assert.equal(upstream.mock.callCount(), 0);
  process.env.NODE_SERVER_TOKEN = crypto.randomUUID();
  const remote = await post({});
  assert.equal((await remote.json()).data.taskId, "legacy_remote");
  assert.equal(upstream.mock.callCount(), 1);
  assert.equal(publishes.length, 0);
});
