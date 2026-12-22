import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import type { IClientOptions, MqttClient } from "mqtt";
import { parseDirectTask, runDirectMqtt } from "../src/cli/direct-mqtt.js";

const args = [
  "--client-id",
  "test_client",
  "--script-id",
  "scenario.sample.locate",
  "--mode",
  "QUEUE",
  "--expected-running-task-id",
  "idle",
];
const env = {
  EMQX_PROTOCOL: "mqtts",
  EMQX_HOST: "unused.invalid",
  EMQX_PORT: "8883",
  EMQX_USERNAME: "test-user",
  EMQX_PASSWORD: crypto.randomUUID(),
  AUTOJS6_PC_MQTT_CLIENT_ID: "resident-session",
  NODE_SERVER_BASE_URL: "https://unused.invalid",
};
const prefix = "autojs6/v2/devices/test_client";
const results = `${prefix}/results`;

test("direct CLI rejects ambiguous inputs and missing TLS authentication before connecting", async () => {
  let attempts = 0;
  /**
   * 记录校验失败时的意外连接。
   * @returns 始终拒绝，不创建网络连接。
   */
  const connect = async () => {
    attempts++;
    throw new Error("Must not connect");
  };
  for (const invalid of [
    [],
    args.slice(0, 4),
    args.slice(2),
    [...args, "--mode", "NEXT"],
    [...args, "--params", "{}"],
    [...args, "--priority", "LOW"],
    [...args, "--preempt-running", "false"],
    [...args, "--timeout-ms", "0"],
    [...args, "--timeout-ms", "900001"],
    [...args, "--password", "invalid"],
    args.map((value) => (value === "test_client" ? "all/+" : value)),
    args.map((value) => (value === "idle" ? "x" : value)),
    args.map((value) => (value === "QUEUE" ? "queue" : value)),
    args.map((value) =>
      value === "scenario.sample.locate"
        ? "device.network.routing.apply"
        : value,
    ),
  ]) {
    await assert.rejects(runDirectMqtt(invalid, env, connect));
  }
  for (const override of [
    { EMQX_PROTOCOL: "mqtt" },
    { EMQX_PASSWORD: "" },
    { EMQX_USERNAME: "" },
    { EMQX_HOST: "invalid/path" },
    { EMQX_PORT: "0" },
  ]) {
    await assert.rejects(runDirectMqtt(args, { ...env, ...override }, connect));
  }
  assert.equal(attempts, 0);
  assert.equal(
    parseDirectTask([
      ...args.slice(0, 4),
      "--mode",
      "NEXT",
      "--timeout-ms",
      "12000",
    ]).timeoutMs,
    12_000,
  );
});

test("explicit CLI uses an isolated TLS session and only accepts a correlated result plus PUBACK", async () => {
  for (const order of [
    "ack-first",
    "result-first",
    "busy",
    "denied",
    "publish-error",
    "closed",
  ]) {
    const events: string[] = [];
    let taskId = "";
    let traceId = "";
    const bus = new EventEmitter();
    const client = Object.assign(bus, {
      /**
       * 模拟单设备结果订阅。
       * @param topic 结果主题。
       * @param options 订阅参数。
       * @param done SUBACK 回调。
       * @returns 无返回值。
       */
      subscribe(
        topic: string,
        options: unknown,
        done: (error: null, grants: { topic: string; qos: number }[]) => void,
      ) {
        events.push("subscribe");
        assert.equal(topic, results);
        assert.deepEqual(options, { qos: 1, rh: 2 });
        done(null, [{ topic, qos: order === "denied" ? 128 : 1 }]);
      },
      /**
       * 校验出站任务并模拟不同顺序的确认与设备回报。
       * @param topic 任务主题。
       * @param text 序列化任务。
       * @param options 发布选项。
       * @param done 发布确认回调。
       * @returns 无返回值。
       */
      publish(
        topic: string,
        text: string,
        options: { qos: number; retain: boolean },
        done: (error: Error | null, packet?: { cmd: string }) => void,
      ) {
        events.push("publish");
        assert.equal(topic, `${prefix}/tasks`);
        assert.equal(options.qos, 1);
        assert.equal(options.retain, false);
        const request = JSON.parse(text);
        taskId = request.taskId;
        traceId = request.traceId;
        assert.deepEqual(request, {
          protocolVersion: 2,
          scriptId: "scenario.sample.locate",
          deviceId: "test_client",
          taskId,
          traceId: request.traceId,
          params: {},
          timeoutMs: 120_000,
          createdAt: request.createdAt,
          expiresAt: request.createdAt + 120_000,
          mode: "QUEUE",
          expectedRunningTaskId: "idle",
        });
        const result = {
          protocolVersion: 2,
          taskId,
          traceId: request.traceId,
          deviceId: request.deviceId,
          scriptId: request.scriptId,
          status: "SUCCESS",
          code: "VERIFIED",
          message: "must not return",
          data: {
            raw: "private",
            retrySafe: true,
            sideEffectMayHaveOccurred: false,
            step: "verify_step",
            scrolls: 2,
            readyCount: 1,
          },
          startedAt: 1,
          finishedAt: 2,
          durationMs: 1,
        };
        /**
         * 向内存客户端注入模拟终态。
         * @param patch 终态字段覆盖值。
         * @param source 消息主题。
         * @param retain 是否为保留消息。
         * @returns 无返回值。
         */
        const emit = (patch: object, source = results, retain = false) => {
          bus.emit(
            "message",
            source,
            Buffer.from(JSON.stringify({ ...result, code: "WRONG", ...patch })),
            { retain },
          );
        };
        bus.emit("message", results, Buffer.from("{"), {});
        emit({}, "unrelated");
        emit({}, results, true);
        emit({ deviceId: "other" });
        emit({ taskId: "other" });
        emit({ traceId: "other" });
        emit({ scriptId: "other" });
        if (order === "busy") {
          done(null);
          emit({ code: "RUNNING_TASK_CHANGED", status: "REJECTED" });
          return;
        }
        if (order === "ack-first") done(null, { cmd: "publish" });
        emit({ code: result.code });
        if (order === "result-first") done(null);
        if (order === "publish-error") done(new Error("no ack"));
        if (order === "closed") bus.emit("close");
      },
      /**
       * 记录会话清理。
       * @param force 是否强制断开。
       * @returns 已完成的清理。
       */
      async endAsync(force: boolean) {
        assert.equal(force, true);
        events.push("end");
      },
    });
    const result = runDirectMqtt(args, env, async (options: IClientOptions) => {
      events.push("connect");
      assert.equal(options.protocol, "mqtts");
      assert.equal(options.rejectUnauthorized, true);
      assert.equal(options.reconnectPeriod, 0);
      assert.equal(options.clean, true);
      assert.notEqual(options.clientId, env.AUTOJS6_PC_MQTT_CLIENT_ID);
      return client as unknown as MqttClient;
    });
    if (order === "ack-first" || order === "result-first") {
      assert.deepEqual(await result, {
        protocolVersion:2, taskId, traceId, scriptId:"scenario.sample.locate",
        data: {
          retrySafe: true,
          sideEffectMayHaveOccurred: false,
          step: "verify_step",
          scrolls: 2,
          readyCount: 1,
        },
        startedAt:1, finishedAt:2, durationMs:1, message:"VERIFIED",
        status: "SUCCESS",
        code: "VERIFIED",
      });
    } else if (order === "busy") {
      assert.deepEqual(await result, {
        protocolVersion:2, taskId, traceId, scriptId:"scenario.sample.locate",
        data: {
          retrySafe: true,
          sideEffectMayHaveOccurred: false,
          step: "verify_step",
          scrolls: 2,
          readyCount: 1,
        },
        startedAt:1, finishedAt:2, durationMs:1, message:"RUNNING_TASK_CHANGED",
        status: "REJECTED",
        code: "RUNNING_TASK_CHANGED",
      });
    } else {
      await assert.rejects(result, {
        message: "Direct MQTT result unconfirmed",
      });
    }
    assert.deepEqual(
      events,
      order === "denied"
        ? ["connect", "subscribe", "end"]
        : ["connect", "subscribe", "publish", "end"],
    );
  }
});

test("late subscription after timeout cannot publish a task", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let grant: (() => void) | undefined;
  let published = false;
  const client = Object.assign(new EventEmitter(), {
    /**
     * 延迟授权以模拟超时后才送达的 SUBACK。
     * @param topic 结果主题。
     * @param _options 订阅选项。
     * @param done 延迟调用的订阅回调。
     * @returns 无返回值。
     */
    subscribe(
      topic: string,
      _options: unknown,
      done: (error: null, grants: unknown[]) => void,
    ) {
      grant = () => done(null, [{ qos: 1, topic }]);
    },
    /**
     * 记录意外的过期发布。
     * @returns 无返回值。
     */
    publish() {
      published = true;
    },
    /**
     * 模拟会话结束。
     * @returns 已完成的清理。
     */
    async endAsync() {},
  });
  const pending = runDirectMqtt(
    args,
    env,
    async () => client as unknown as MqttClient,
  );
  await Promise.resolve();
  assert.ok(grant);
  t.mock.timers.tick(120_001);
  await assert.rejects(pending, { message: "Direct MQTT result unconfirmed" });
  grant();
  assert.equal(published, false);
});
