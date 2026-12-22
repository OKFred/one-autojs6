import fs from "node:fs";
import path from "node:path";

import {
  PROTOCOL_VERSION,
  isRecord,
  type DeviceTaskRequest,
  type DeviceTaskResult,
  type TaskStatus,
} from "./protocol.js";
import { deliverPersistedTaskResult } from "./task-result-delivery.js";

/** Outbox 条目默认最大保留时长（24 小时）。 */
export const RESULT_OUTBOX_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** 默认的 Outbox 后台重放间隔（30 秒）。 */
export const RESULT_OUTBOX_RETRY_INTERVAL_MS = 30_000;

/** 持久化在 Outbox 中的单条任务终态记录。 */
export interface TaskResultOutboxEntry {
  result: DeviceTaskResult;
  callbackUrl?: string;
  persistedAt: number;
}

/** Outbox 存储列表中的单条句柄，支持延迟读取与坏文件清理。 */
export interface OutboxStoredItem {
  readonly key: string;
  read(): TaskResultOutboxEntry;
  remove(): void;
}

/** Outbox 持久化端口：隔离磁盘 I/O 与纯内存测试实现。 */
export interface OutboxStoragePort {
  save(entry: TaskResultOutboxEntry): void;
  remove(taskId: string): void;
  list(): readonly OutboxStoredItem[];
}

/** Outbox 网络投递端口：注入 MQTT 发布与 HTTPS 回调能力。 */
export interface OutboxTransportPort {
  isMqttReady?: () => boolean;
  publishMqtt?: (result: DeviceTaskResult) => Promise<void>;
  postHttpCallback?: (entry: TaskResultOutboxEntry) => Promise<void>;
}

/** 录入并异步派发一条任务终态结果的入参。 */
export interface RecordTaskResultInput {
  request: DeviceTaskRequest;
  startedAt: number;
  status: TaskStatus;
  code: string;
  message: string;
  data?: unknown;
}

/**
 * 本地账本与远程发件箱统一在终态产生时计时，查询和重放不重算。
 * @param input 调度器提供的任务终态。
 * @param deviceId 当前客户端绑定的设备。
 * @param finishedAt 执行结束时的 Unix 毫秒。
 * @returns 与网关共享的 v2 终态。
 */
export function createTaskResult(input: RecordTaskResultInput, deviceId: string, finishedAt: number): DeviceTaskResult {
  const { request: { taskId, scriptId, traceId }, startedAt, status, code, message, data } = input;
  return {
    protocolVersion: PROTOCOL_VERSION, taskId, deviceId, scriptId, traceId, status, code, message,
    data: data ?? null, startedAt, finishedAt, durationMs: Math.max(0, finishedAt - startedAt),
  };
}

/** 单次重放扫描的统计摘要。 */
export interface OutboxReplaySummary {
  delivered: number;
  expired: number;
  corrupted: number;
  pending: number;
}

/** Outbox 调度器构造参数。 */
export interface TaskResultOutboxDispatcherOptions {
  deviceId: string;
  storage: OutboxStoragePort;
  transport: OutboxTransportPort;
  maxAgeMs?: number;
  retryIntervalMs?: number;
  now?: () => number;
  onWarning?: (message: string, error?: unknown) => void;
}

/**
 * 校验并解析 JSON 反序列化后的 Outbox 条目。
 *
 * @param parsed 待校验对象。
 * @returns 合法的 `TaskResultOutboxEntry`。
 */
export function parseTaskResultOutboxEntry(
  parsed: unknown,
): TaskResultOutboxEntry {
  if (
    !isRecord(parsed) ||
    !isRecord(parsed.result) ||
    typeof parsed.result.taskId !== "string" ||
    parsed.result.taskId.length === 0 ||
    typeof parsed.persistedAt !== "number" ||
    !Number.isFinite(parsed.persistedAt)
  ) {
    throw new Error("Invalid task result outbox entry");
  }
  return parsed as unknown as TaskResultOutboxEntry;
}

/**
 * 创建基于本地目录原子重命名的生产级 Outbox 存储适配器。
 *
 * @param outboxDirectory Outbox JSON 目录路径。
 * @returns 满足 `OutboxStoragePort` 的文件存储实现。
 */
export function createFileOutboxStorage(
  outboxDirectory: string,
): OutboxStoragePort {
  const entryPath = (taskId: string) =>
    path.join(outboxDirectory, `${taskId}.json`);

  return {
    save(entry) {
      fs.mkdirSync(outboxDirectory, { recursive: true });
      const targetPath = entryPath(entry.result.taskId);
      const temporaryPath = `${targetPath}.${process.pid}.tmp`;
      fs.writeFileSync(temporaryPath, JSON.stringify(entry), "utf8");
      fs.renameSync(temporaryPath, targetPath);
    },
    remove(taskId) {
      fs.rmSync(entryPath(taskId), { force: true });
    },
    list() {
      fs.mkdirSync(outboxDirectory, { recursive: true });
      return fs
        .readdirSync(outboxDirectory)
        .filter((fileName) => fileName.endsWith(".json"))
        .map((fileName) => {
          const filePath = path.join(outboxDirectory, fileName);
          return {
            key: fileName,
            read: () =>
              parseTaskResultOutboxEntry(
                JSON.parse(fs.readFileSync(filePath, "utf8")),
              ),
            remove: () => {
              fs.rmSync(filePath, { force: true });
            },
          };
        });
    },
  };
}

/** 附加测试辅助方法的纯内存 Outbox 存储端口。 */
export interface InMemoryOutboxStorage extends OutboxStoragePort {
  size(): number;
  has(taskId: string): boolean;
  injectRaw(key: string, rawJson: string): void;
}

/**
 * 创建纯内存 Outbox 存储适配器，完整模拟 JSON 序列化与坏条目清理语义。
 *
 * @param initial 初始预置条目列表。
 * @returns 支持内存检查与坏数据注入的存储实例。
 */
export function createInMemoryOutboxStorage(
  initial: readonly TaskResultOutboxEntry[] = [],
): InMemoryOutboxStorage {
  const records = new Map<string, string>();
  for (const entry of initial) {
    records.set(`${entry.result.taskId}.json`, JSON.stringify(entry));
  }
  return {
    save(entry) {
      records.set(`${entry.result.taskId}.json`, JSON.stringify(entry));
    },
    remove(taskId) {
      records.delete(`${taskId}.json`);
    },
    list() {
      return [...records.keys()].map((key) => ({
        key,
        read: () => {
          const raw = records.get(key);
          if (raw === undefined) {
            throw new Error(`Outbox entry disappeared: ${key}`);
          }
          return parseTaskResultOutboxEntry(JSON.parse(raw));
        },
        remove: () => {
          records.delete(key);
        },
      }));
    },
    size: () => records.size,
    has: (taskId) => records.has(`${taskId}.json`),
    injectRaw: (key, rawJson) => {
      records.set(key.endsWith(".json") ? key : `${key}.json`, rawJson);
    },
  };
}

/**
 * 构造带设备令牌与同源 HTTPS 校验的任务结果 HTTP 回调发送函数。
 *
 * @param options 可信上报源、令牌、超时与可选 `fetch` 实现。
 * @returns 可直接注入 `OutboxTransportPort.postHttpCallback` 的发送器。
 */
export function createHttpTaskCallbackPoster(options: {
  trustedHttpBaseUrl?: string;
  reportToken?: string;
  requestTimeoutMs: number;
  fetchImpl?: typeof fetch;
}): (entry: TaskResultOutboxEntry) => Promise<void> {
  const fetchFn = options.fetchImpl ?? fetch;
  return async (entry) => {
    if (
      !entry.callbackUrl ||
      !options.reportToken ||
      !options.trustedHttpBaseUrl
    ) {
      throw new Error("Authenticated HTTP callback is not configured");
    }
    const callbackUrl = new URL(entry.callbackUrl);
    if (callbackUrl.protocol !== "https:") {
      throw new Error("Task callback URL must use HTTPS");
    }
    const trustedReportOrigin = new URL(options.trustedHttpBaseUrl).origin;
    if (callbackUrl.origin !== trustedReportOrigin) {
      throw new Error(
        "Task callback origin does not match the trusted report origin",
      );
    }
    const response = await fetchFn(callbackUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Device-Token": options.reportToken,
      },
      body: JSON.stringify(entry.result),
      signal: AbortSignal.timeout(options.requestTimeoutMs),
    });
    const responseBody: unknown = await response.json().catch(() => null);
    if (!response.ok || !isRecord(responseBody) || responseBody.ok !== true) {
      throw new Error(`HTTP task callback rejected (${response.status})`);
    }
  };
}

/**
 * 管理任务终态结果的本地先落盘、双通道权威确认、并发去重投递与 24h 过期清理。
 */
export class TaskResultOutboxDispatcher {
  private readonly deviceId: string;
  private readonly storage: OutboxStoragePort;
  private readonly transport: OutboxTransportPort;
  private readonly maxAgeMs: number;
  private readonly retryIntervalMs: number;
  private readonly now: () => number;
  private readonly onWarning: (message: string, error?: unknown) => void;
  private readonly deliveringResultIds = new Set<string>();
  private retryTimer: NodeJS.Timeout | null = null;

  constructor(options: TaskResultOutboxDispatcherOptions) {
    this.deviceId = options.deviceId;
    this.storage = options.storage;
    this.transport = options.transport;
    this.maxAgeMs = options.maxAgeMs ?? RESULT_OUTBOX_MAX_AGE_MS;
    this.retryIntervalMs =
      options.retryIntervalMs ?? RESULT_OUTBOX_RETRY_INTERVAL_MS;
    this.now = options.now ?? (() => Date.now());
    this.onWarning =
      options.onWarning ?? ((message, error) => console.warn(message, error));
  }

  /**
   * 构造标准任务结果，先同步写入 Outbox，再异步触发首次投递。
   *
   * @param input 任务终态参数。
   * @returns 已持久化的标准 `DeviceTaskResult`。
   */
  recordAndDispatch(input: RecordTaskResultInput): DeviceTaskResult {
    const finishedAt = this.now();
    const result = createTaskResult(input, this.deviceId, finishedAt);
    const entry: TaskResultOutboxEntry = {
      result,
      callbackUrl: input.request.callbackUrl,
      persistedAt: finishedAt,
    };
    this.storage.save(entry);
    void this.deliverEntry(entry);
    return result;
  }

  /**
   * 投递单条持久化结果；同一 `taskId` 并发调用会被幂等短路。
   *
   * @param entry Outbox 条目。
   * @returns 成功送达并已从 Outbox 移除时返回 true。
   */
  async deliverEntry(entry: TaskResultOutboxEntry): Promise<boolean> {
    const taskId = entry.result.taskId;
    if (this.deliveringResultIds.has(taskId)) return false;
    this.deliveringResultIds.add(taskId);
    try {
      const mqttReady =
        Boolean(this.transport.publishMqtt) &&
        (this.transport.isMqttReady ? this.transport.isMqttReady() : true);
      const publishMqtt = this.transport.publishMqtt;
      const postHttp = this.transport.postHttpCallback;
      const delivered = await deliverPersistedTaskResult({
        callbackRequired: Boolean(entry.callbackUrl),
        mqtt:
          mqttReady && publishMqtt
            ? () => publishMqtt(entry.result)
            : undefined,
        http:
          entry.callbackUrl && postHttp ? () => postHttp(entry) : undefined,
      });
      if (delivered) {
        this.storage.remove(taskId);
        return true;
      }
      return false;
    } catch (error) {
      this.onWarning(`[TASK] Result delivery pending for ${taskId}`, error);
      return false;
    } finally {
      this.deliveringResultIds.delete(taskId);
    }
  }

  /**
   * 扫描 Outbox：清理超过 24h 的陈旧记录与损坏文件，并对未确认条目发起重放。
   *
   * @returns 本轮扫描投递统计。
   */
  async replay(): Promise<OutboxReplaySummary> {
    const currentNow = this.now();
    const summary: OutboxReplaySummary = {
      delivered: 0,
      expired: 0,
      corrupted: 0,
      pending: 0,
    };
    for (const item of this.storage.list()) {
      let entry: TaskResultOutboxEntry;
      try {
        entry = item.read();
      } catch (error) {
        this.onWarning(
          `[TASK] Ignored corrupt result outbox file ${item.key}`,
          error,
        );
        item.remove();
        summary.corrupted += 1;
        continue;
      }
      if (currentNow - entry.persistedAt > this.maxAgeMs) {
        item.remove();
        summary.expired += 1;
        continue;
      }
      if (await this.deliverEntry(entry)) {
        summary.delivered += 1;
      } else {
        summary.pending += 1;
      }
    }
    return summary;
  }

  /** 启动周期性重放定时器并立即触发一次恢复扫描。 */
  startRetryLoop(): void {
    this.stopRetryLoop();
    this.retryTimer = setInterval(() => {
      void this.replay();
    }, this.retryIntervalMs);
    void this.replay();
  }

  /** 停止周期性重放定时器。 */
  stopRetryLoop(): void {
    if (this.retryTimer) {
      clearInterval(this.retryTimer);
      this.retryTimer = null;
    }
  }
}
