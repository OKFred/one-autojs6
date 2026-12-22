import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { sanitizeMobileTaskResultSummary } from "@this-time-tech/rpa-mobile-protocol";
import mqtt, { type IClientOptions, type MqttClient } from "mqtt";
import {
  createDirectTask,
  isMatchingTaskResult,
  parseTaskResult,
  resolveTaskSchedule,
  type DeviceTaskResultPayload,
} from "../service/node-server.service.js";

type Task = ReturnType<typeof createDirectTask>;
type Summary = Omit<DeviceTaskResultPayload, "deviceId">;

/**
 * 直发工具仅公开任务标识、计时和明确允许的摘要，不输出业务正文或设备标识。
 * @param result 已校验关联四元组的 v2 终态。
 * @returns 可打印的本地回执。
 */
function publicResult(result: DeviceTaskResultPayload): Summary {
  const {protocolVersion, taskId, traceId, scriptId, status, startedAt, finishedAt, durationMs} = result;
  const code = /^[A-Z0-9_]{1,64}$/.test(result.code) ? result.code : "REDACTED";
  const data: Record<string, unknown> = { ...sanitizeMobileTaskResultSummary(result.data) };
  return {protocolVersion, taskId, traceId, scriptId, status, code, message:code, data, startedAt, finishedAt, durationMs};
}

/** 只保留本地生成的关联 ID，不转发 Broker 错误、业务数据或连接参数。 */
class UnconfirmedTask extends Error {
  /**
   * 记录可能已经送达手机的任务。
   * @param taskId 本地生成的任务 ID。
   */
  constructor(readonly taskId: string) {
    super("Direct MQTT result unconfirmed");
  }
}

/**
 * 只接受单设备、已注册脚本、固定空参数和新调度协议；不支持命令行凭据。
 * @param args 不含 node 和脚本路径的命令行参数。
 * @returns 校验后的直发任务。
 */
export function parseDirectTask(args: string[]): Task {
  const { values, tokens } = parseArgs({
    args,
    strict: true,
    tokens: true,
    options: {
      "client-id": { type: "string" },
      "script-id": { type: "string" },
      mode: { type: "string" },
      "expected-running-task-id": { type: "string" },
      "timeout-ms": { type: "string" },
    },
  });
  const clientId = values["client-id"];
  const scriptId = values["script-id"];
  const timeoutMs = Number(values["timeout-ms"] ?? 120_000);
  if (
    !clientId ||
    !scriptId ||
    !values.mode ||
    tokens.length !== Object.keys(values).length
  ) {
    throw new Error("Specify --client-id, --script-id and --mode exactly once");
  }
  if (
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1000 ||
    timeoutMs > 900_000
  ) {
    throw new Error("Invalid timeout");
  }
  const schedule = resolveTaskSchedule(scriptId, {
    mode: values.mode,
    expectedRunningTaskId: values["expected-running-task-id"],
  });
  return createDirectTask(clientId, scriptId, {}, timeoutMs, schedule);
}

/**
 * 创建独立的短时认证会话，不复用常驻 PC 的 MQTT clientId。
 * @param env 由受信任进程提供的连接环境，不从命令行或任务读取。
 * @returns 仅启用 TLS 的 MQTT 5 连接选项。
 */
function connectionOptions(env: NodeJS.ProcessEnv): IClientOptions {
  const protocol = env.EMQX_PROTOCOL;
  const host = env.EMQX_HOST;
  const port = Number(env.EMQX_PORT);
  const username = env.EMQX_USERNAME;
  const password = env.EMQX_PASSWORD;
  if (
    (protocol !== "mqtts" && protocol !== "wss") ||
    !host ||
    !/^[A-Za-z0-9.-]+$/.test(host) ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535 ||
    !username?.trim() ||
    !password
  ) {
    throw new Error("Authenticated TLS MQTT settings required");
  }
  return {
    protocol,
    host,
    port,
    username,
    password,
    protocolVersion: 5,
    rejectUnauthorized: true,
    clientId: `pc-verify-${crypto.randomUUID()}`,
    connectTimeout: 10_000,
    reconnectPeriod: 0,
    clean: true,
  };
}

/**
 * 先订阅单设备终态，再发布一次；同时收到 PUBACK 和关联终态才报告结果。
 * @param client 临时认证客户端。
 * @param task 校验过的空参数任务。
 * @returns 不含设备信息、原始消息或业务数据的终态摘要。
 */
async function sendAndObserve(
  client: MqttClient,
  task: Task,
): Promise<Summary> {
  const prefix = `autojs6/v2/devices/${task.deviceId}`;
  const results = `${prefix}/results`;
  const pending = { ...task, clientId: task.deviceId, status: "EXECUTING" };
  const remaining = task.expiresAt - Date.now();
  if (remaining <= 0) throw new Error("Task expired before subscription");
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  try {
    return await new Promise<Summary>((resolve, reject) => {
      let acknowledged = false;
      let result: Summary | undefined;
      timer = setTimeout(
        () => reject(new Error("No confirmed result")),
        remaining,
      );
      client.once("close", () => reject(new Error("Disconnected")));
      client.on("error", reject);
      client.subscribe(results, { qos: 1, rh: 2 }, (error, grants) => {
        if (stopped) return;
        const ttl = task.expiresAt - Date.now();
        if (
          error ||
          grants?.[0]?.topic !== results ||
          grants[0].qos !== 1 ||
          ttl <= 0
        ) {
          reject(new Error("Result subscription unavailable"));
          return;
        }
        client.on("message", (topic, bytes, packet) => {
          if (topic !== results || packet.retain || result) return;
          let parsed: DeviceTaskResultPayload | null;
          try {
            parsed = parseTaskResult(JSON.parse(bytes.toString("utf8")));
          } catch {
            return;
          }
          if (!parsed || !isMatchingTaskResult(pending, task.deviceId, parsed))
            return;
          result = publicResult(parsed);
          if (acknowledged) resolve(result);
        });
        client.publish(
          `${prefix}/tasks`,
          JSON.stringify(task),
          {
            qos: 1,
            retain: false,
            properties: { messageExpiryInterval: Math.ceil(ttl / 1000) },
          },
          (publishError) => {
            if (publishError) {
              reject(new Error("Publish not confirmed"));
              return;
            }
            acknowledged = true;
            if (result) resolve(result);
          },
        );
      });
    });
  } finally {
    stopped = true;
    clearTimeout(timer);
  }
}

/**
 * 明确使用认证 MQTT 直发；不加载 HTTP 服务、Node Server 配置或本地 Broker。
 * @param args 仅含调度选项的 CLI 参数。
 * @param env 连接环境。
 * @param connect 认证连接工厂，离线测试替换为内存客户端。
 * @returns 受限终态摘要；发布后断线或超时不等同于任务失败。
 */
export async function runDirectMqtt(
  args: string[],
  env: NodeJS.ProcessEnv,
  connect: (options: IClientOptions) => Promise<MqttClient> = mqtt.connectAsync,
): Promise<Summary> {
  const task = parseDirectTask(args);
  const client = await connect(connectionOptions(env));
  try {
    return await sendAndObserve(client, task);
  } catch {
    throw new UnconfirmedTask(task.taskId);
  } finally {
    await client.endAsync(true);
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    const summary = await runDirectMqtt(process.argv.slice(2), process.env);
    console.log(JSON.stringify(summary));
    if (summary.status !== "SUCCESS") process.exitCode = 1;
  } catch (error) {
    if (error instanceof UnconfirmedTask) {
      console.error(
        JSON.stringify({ taskId: error.taskId, status: "UNCONFIRMED" }),
      );
    } else {
      console.error(
        "Check direct MQTT arguments and TLS authentication. Verify device state before retrying.",
      );
    }
    process.exitCode = 2;
  }
}
