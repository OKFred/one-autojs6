import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** 日志落盘所需的最小文件系统与时钟端口，便于内存级测试替换。 */
export interface RuntimeLoggerPort {
  mkdirSync(directoryPath: string): void;
  appendFileSync(filePath: string, line: string): void;
  now(): Date;
}

/** 控制台输出端口定义。 */
export interface ConsoleOutputPort {
  log: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
}

const DEFAULT_LOGGER_PORT: RuntimeLoggerPort = {
  mkdirSync: (directoryPath) => {
    fs.mkdirSync(directoryPath, { recursive: true });
  },
  appendFileSync: (filePath, line) => {
    fs.appendFileSync(filePath, line, "utf8");
  },
  now: () => new Date(),
};

let loggingInitialized = false;

/**
 * 格式化本地日期字符串。
 *
 * @param date 待格式化的日期实例。
 * @param withTime 是否附带时分秒与毫秒。
 * @returns 格式化后的本地时间字符串。
 */
export function formatLocalDate(date: Date, withTime = false): string {
  const pad = (value: number, length = 2) =>
    String(value).padStart(length, "0");
  const datePart = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  if (!withTime) return datePart;
  return `${datePart} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`;
}

/**
 * 生成用于连接与诊断日志的设备脱敏短哈希，避免明文设备标识大面积暴露。
 *
 * @param deviceId 原始设备标识。
 * @returns 12 位十六进制 SHA-256 前缀。
 */
export function createDeviceLogId(deviceId: string): string {
  return crypto.createHash("sha256").update(deviceId).digest("hex").slice(0, 12);
}

/**
 * 隐去连接 URL 中的用户名和密码信息，避免凭据进入控制台与本地日志文件。
 *
 * @param value 原始 Broker 或服务连接地址。
 * @returns 脱敏后的地址字符串。
 */
export function redactBrokerUrl(value: string): string {
  try {
    const parsed = new URL(value);
    if (parsed.username) parsed.username = "***";
    if (parsed.password) parsed.password = "***";
    return parsed.toString();
  } catch {
    return value.replace(/\/\/[^@/]+@/, "//***:***@");
  }
}

/**
 * 创建按天切分的同步日志追加函数；底层 I/O 异常静默忽略以保障守护进程存活。
 *
 * @param logsDirectory 日志根目录。
 * @param port 可注入的文件与时钟端口。
 * @returns 按日志级别同步写入的处理器。
 */
export function createDailyLogWriter(
  logsDirectory: string,
  port: RuntimeLoggerPort = DEFAULT_LOGGER_PORT,
): (level: "log" | "warn" | "error", args: readonly unknown[]) => void {
  port.mkdirSync(logsDirectory);
  return (level, args) => {
    try {
      const current = port.now();
      const filePath = path.join(
        logsDirectory,
        `${formatLocalDate(current)}.log`,
      );
      const line = `[${formatLocalDate(current, true)}] [${level.toUpperCase()}] ${args.map(String).join(" ")}\n`;
      port.appendFileSync(filePath, line);
    } catch {
      // 日志写入失败不能影响守护进程主循环。
    }
  };
}

/**
 * 初始化全局或指定控制台对象的按天文件镜像写入（幂等保护全局 console 不被重复包裹）。
 *
 * @param logsDirectory 日志根目录。
 * @param options 可选的文件端口与目标 console 实例。
 */
export function initializeRuntimeLogging(
  logsDirectory: string,
  options: {
    port?: RuntimeLoggerPort;
    targetConsole?: ConsoleOutputPort;
  } = {},
): void {
  const target = options.targetConsole ?? console;
  if (target === console) {
    if (loggingInitialized) return;
    loggingInitialized = true;
  }
  const writeDaily = createDailyLogWriter(logsDirectory, options.port);
  const methods = {
    log: target.log.bind(target),
    error: target.error.bind(target),
    warn: target.warn.bind(target),
  };
  for (const level of Object.keys(methods) as Array<keyof typeof methods>) {
    target[level] = (...args: unknown[]) => {
      methods[level](...args);
      writeDaily(level, args);
    };
  }
}
