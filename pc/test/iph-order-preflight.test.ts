import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { Hono } from "hono";
import { createTask } from "../src/controller/createTask.js";
import { AutojsService } from "../src/service/autojs.service.js";

test("preflight dispatch is asynchronous and rejects executable task parameters", async () => {
  const dispatched: unknown[][] = [];
  const stub = mock.method(AutojsService.getInstance(), "dispatchTask", async (...args: unknown[]) => {
    dispatched.push(args);
    return { taskId: "test_preflight", status: "EXECUTING" as const, traceId: "test_trace", expiresAtUtc: 30_000 };
  });
  const app = new Hono();
  app.post("/api/tasks", createTask);
  try {
    for (const params of [null, [], "devices", { command: "id" }, { path: "/tmp/iph" },
      { url: "https://example.test" }, { argv: ["tap"] }, { env: { HOME: "/" } }]) {
      const response = await app.request("/api/tasks", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scriptId: "iph-order.preflight", params }),
      });
      assert.equal(response.status, 400);
      assert.equal((await response.json()).ok, false);
    }
    assert.equal(dispatched.length, 0);
    const response = await app.request("/api/tasks", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scriptId: "iph-order.preflight", params: {}, clientId: "test_pixel", priority: "LOW", preemptRunning: false }),
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).data.taskId, "test_preflight");
    assert.deepEqual(dispatched, [["iph-order.preflight", {}, 30, "test_pixel", "LOW", false]]);
  } finally {
    stub.mock.restore();
  }
});
