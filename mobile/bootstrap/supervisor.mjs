import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const SUPERVISOR_VERSION = "1.0.3";
const HEALTH_TIMEOUT_MS = 90_000;
const RESTART_DELAY_MS = 5_000;
const rootDirectory = path.resolve(
  process.env.AUTOJS6_DEPLOYMENT_ROOT ||
    path.join(process.env.HOME || ".", ".local", "share", "one-autojs6"),
);
const runDirectory = path.join(rootDirectory, "run");
const activePath = path.join(rootDirectory, "active.json");
const previousPath = path.join(rootDirectory, "previous-healthy.json");
const pendingPath = path.join(runDirectory, "pending-activation.json");
const currentLink = path.join(rootDirectory, "current");
const configuredNodeExecutable = process.env.PREFIX
  ? path.join(process.env.PREFIX, "bin", "node")
  : "";
const nodeExecutable =
  configuredNodeExecutable && fs.existsSync(configuredNodeExecutable)
    ? configuredNodeExecutable
    : process.execPath;

const STARTUP_LOG_LIMIT = 1024 * 1024;
const SAFE_ERROR_NAMES = new Set([
  "Error", "TypeError", "ReferenceError", "SyntaxError", "RangeError",
  "URIError", "EvalError", "AggregateError",
]);
const SAFE_ERROR_CODES = new Set([
  "EACCES", "EPERM", "ENOENT", "ENOSPC", "ENOMEM", "EADDRINUSE",
  "ECONNREFUSED", "ETIMEDOUT", "EMFILE", "ENFILE", "ERR_MODULE_NOT_FOUND",
  "ERR_REQUIRE_ESM", "ERR_INVALID_ARG_TYPE", "ERR_INVALID_URL",
]);

/**
 * Store bounded diagnostic metadata; never accept an arbitrary message/body.
 * @param {string} deploymentRoot Private deployment directory.
 * @param {object} descriptor Trusted deployment metadata.
 * @returns {(event: string, details?: object) => void} Best-effort private logger.
 */
export function createStartupLogger(deploymentRoot, descriptor = {}) {
  const directory = path.join(deploymentRoot, "logs", "supervisor");
  const filePath = path.join(directory, "startup.jsonl");
  const events = new Set([
    "SPAWN", "SPAWNED", "SPAWN_ERROR", "EXIT", "STDERR_ERROR", "STDERR_FRAME",
    "STDERR_SUMMARY", "READY", "READY_TIMEOUT", "EXIT_BEFORE_READY",
    "ROLLBACK", "PRUNE_WARNING", "SUPERVISOR_FATAL",
  ]);
  return (event, details = {}) => {
    if (!events.has(event)) return;
    const record = { timestamp: new Date().toISOString(), event };
    if (/^v\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(descriptor.releaseVersion || ""))
      record.releaseVersion = descriptor.releaseVersion;
    if (/^[0-9a-f-]{36}$/i.test(descriptor.deploymentId || ""))
      record.deploymentId = descriptor.deploymentId;
    if (Number.isInteger(details.exitCode)) record.exitCode = details.exitCode;
    if (["SIGTERM", "SIGKILL", "SIGABRT", "SIGSEGV", "SIGINT"].includes(details.signal))
      record.signal = details.signal;
    if (SAFE_ERROR_NAMES.has(details.errorName)) record.errorName = details.errorName;
    if (SAFE_ERROR_CODES.has(details.errorCode)) record.errorCode = details.errorCode;
    if (Number.isSafeInteger(details.discardedLines) && details.discardedLines >= 0)
      record.discardedLines = details.discardedLines;
    if (/^(?:dist|bootstrap)\/[a-zA-Z0-9_./-]+\.(?:mjs|js)$/.test(details.file || "") &&
        !details.file.split("/").includes("..") &&
        Number.isSafeInteger(details.line) && details.line > 0 &&
        Number.isSafeInteger(details.column) && details.column >= 0) {
      record.file = details.file;
      record.line = details.line;
      record.column = details.column;
    }
    try {
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
      if (fs.lstatSync(directory).isSymbolicLink()) return;
      if (fs.existsSync(filePath)) {
        const stat = fs.lstatSync(filePath);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) return;
        if (stat.size >= STARTUP_LOG_LIMIT) fs.renameSync(filePath, `${filePath}.1`);
      }
      const fd = fs.openSync(filePath,
        fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT |
          (fs.constants.O_NOFOLLOW || 0), 0o600);
      try {
        fs.fchmodSync(fd, 0o600);
        fs.writeSync(fd, `${JSON.stringify(record)}\n`);
      } finally { fs.closeSync(fd); }
    } catch {
      // Logging must not disable startup or rollback; never print the raw error.
    }
  };
}

/**
 * Consume stderr without persisting its text, source excerpts, URLs or secrets.
 * @param {string} releaseDirectory Immutable release directory.
 * @param {(event: string, details?: object) => void} log Structured logger.
 * @returns {{write: (chunk: Buffer|string) => void, end: () => void}} Bounded parser.
 */
export function createStartupStderrParser(releaseDirectory, log) {
  let buffer = "";
  let dropping = false;
  let discardedLines = 0;
  let frameCount = 0;
  const prefix = path.resolve(releaseDirectory).replaceAll("\\", "/") + "/";
  let sourceFiles = new Set();
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(releaseDirectory, "release-manifest.json"), "utf8"));
    sourceFiles = new Set(Object.keys(manifest.files || {}).filter((file) =>
      /^dist\/[a-zA-Z0-9_./-]+\.js$/.test(file) && !file.split("/").includes("..")));
  } catch {
    // Without a trusted manifest retain error types only, never arbitrary paths.
  }
  /** @param {string} line One bounded stderr line. @returns {void} */
  function consume(line) {
    const error = /^(Error|TypeError|ReferenceError|SyntaxError|RangeError|URIError|EvalError|AggregateError)(?: \[([A-Z_]+)\])?:/.exec(line);
    if (error) {
      log("STDERR_ERROR", { errorName: error[1], errorCode: error[2] });
      frameCount = 0;
      return;
    }
    const normalized = line.replaceAll("\\", "/");
    const start = normalized.indexOf(prefix);
    if (start >= 0 && frameCount < 16) {
      const match = /^(dist\/[a-zA-Z0-9_./-]+\.js):(\d+)(?::(\d+))?\)?$/.exec(normalized.slice(start + prefix.length));
      if (match && sourceFiles.has(match[1])) {
        log("STDERR_FRAME", { file: match[1], line: Number(match[2]), column: Number(match[3] || 0) });
        frameCount += 1;
        return;
      }
    }
    discardedLines += 1;
  }
  return {
    /** @param {Buffer|string} chunk Untrusted stderr bytes. @returns {void} */
    write(chunk) {
      for (const part of String(chunk).split(/(?<=\n)/)) {
        const complete = part.endsWith("\n");
        if (!dropping && buffer.length + part.length <= 4096) buffer += part;
        else { buffer = ""; dropping = true; }
        if (complete) {
          if (dropping) discardedLines += 1;
          else consume(buffer.trimEnd());
          buffer = "";
          dropping = false;
        }
      }
    },
    /** @returns {void} Flush only structural metadata at stream close. */
    end() {
      if (dropping) discardedLines += 1;
      else if (buffer) consume(buffer);
      buffer = "";
      log("STDERR_SUMMARY", { discardedLines });
    },
  };
}

/** 等待固定时长。 */
function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

/** 原子写入 JSON 文件。 */
function writeJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temporaryPath = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  fs.renameSync(temporaryPath, filePath);
}

/** 读取并校验对象 JSON。 */
function readJson(filePath) {
  const value = JSON.parse(fs.readFileSync(filePath, "utf8"));
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`Invalid supervisor JSON: ${filePath}`);
  }
  return value;
}

/** 读取受限 KEY=VALUE 文件。 */
function readEnvFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return {};
  const result = {};
  for (const line of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const matched = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(trimmed);
    if (!matched) throw new Error(`Invalid environment line in ${filePath}`);
    let value = matched[2];
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    result[matched[1]] = value;
  }
  return result;
}

/** 为目标环境创建互相隔离的持久化和运行目录。 */
export function prepareRuntimeDirectories(
  descriptor,
  deploymentRoot = rootDirectory,
) {
  if (
    descriptor.environment !== "development" &&
    descriptor.environment !== "staging" &&
    descriptor.environment !== "production"
  ) {
    throw new Error("Unsupported deployment environment");
  }
  const deploymentId = descriptor.deploymentId || "active";
  if (deploymentId !== "active" && !/^[0-9a-fA-F-]{36}$/.test(deploymentId)) {
    throw new Error("Invalid deployment identifier");
  }
  const directories = {
    stateDirectory: path.join(deploymentRoot, "state", descriptor.environment),
    sharedStateDirectory: path.join(deploymentRoot, "state", "shared"),
    logsDirectory: path.join(deploymentRoot, "logs", descriptor.environment),
    runtimeDirectory: path.join(deploymentRoot, "run", deploymentId),
  };
  for (const directory of Object.values(directories)) {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  }
  return directories;
}

/** 安全替换当前发布目录软链。 */
function switchCurrentLink(releaseDirectory) {
  const releasesRoot = path.resolve(rootDirectory, "releases");
  const resolvedRelease = path.resolve(releaseDirectory);
  if (!resolvedRelease.startsWith(`${releasesRoot}${path.sep}`)) {
    throw new Error("Release directory escapes supervisor release root");
  }
  if (!fs.statSync(resolvedRelease).isDirectory()) {
    throw new Error("Release directory is unavailable");
  }
  const temporaryLink = `${currentLink}.${process.pid}.tmp`;
  fs.rmSync(temporaryLink, { force: true });
  fs.symlinkSync(resolvedRelease, temporaryLink, "dir");
  fs.renameSync(temporaryLink, currentLink);
}

/** 构造客户端子进程环境，管理通道优先且不可被环境密钥覆盖。 */
function childEnvironment(descriptor, readyFile) {
  const runtimeDirectories = prepareRuntimeDirectories(descriptor);
  const management = readEnvFile(
    path.join(rootDirectory, "device", "management.env"),
  );
  const environmentSecrets = readEnvFile(descriptor.secretPath);
  const protectedManagementKeys = new Set([
    "EMQX_PROTOCOL",
    "EMQX_USERNAME",
    "EMQX_PASSWORD",
    "EMQX_HOST",
    "EMQX_PORT",
    "AUTOJS6_REPORT_URL",
    "AUTOJS6_REPORT_TOKEN",
    "AUTOJS6_GATE_VISITOR_PORT",
    "AUTOJS6_GATE_VISITOR_CA_FILE",
    "AUTOJS6_TASK_MEDIA",
    "AUTOJS6_MEDIA_TURN_HOST",
    "AUTOJS6_MEDIA_LAN_CIDR",
  ]);
  for (const key of protectedManagementKeys) {
    if (Object.hasOwn(environmentSecrets, key)) {
      throw new Error(
        `Environment secret cannot override management key ${key}`,
      );
    }
  }
  return {
    ...process.env,
    ...management,
    ...environmentSecrets,
    AUTOJS6_DEPLOYMENT_ROOT: rootDirectory,
    AUTOJS6_RELEASE_MANIFEST_PATH: path.join(
      descriptor.releaseDirectory,
      "release-manifest.json",
    ),
    AUTOJS6_CONFIG_PATH: descriptor.environmentConfigPath,
    AUTOJS6_STATE_DIR: runtimeDirectories.stateDirectory,
    AUTOJS6_SHARED_STATE_DIR: runtimeDirectories.sharedStateDirectory,
    AUTOJS6_LOG_DIR: runtimeDirectories.logsDirectory,
    AUTOJS6_RUNTIME_DIR: runtimeDirectories.runtimeDirectory,
    AUTOJS6_ENVIRONMENT: descriptor.environment,
    AUTOJS6_ENVIRONMENT_REVISION: String(descriptor.environmentRevision),
    AUTOJS6_RELEASE_DIGEST: descriptor.releaseDigest,
    AUTOJS6_DEPLOYMENT_ID: descriptor.deploymentId || "",
    AUTOJS6_SUPERVISOR_VERSION: SUPERVISOR_VERSION,
    AUTOJS6_DEPLOYMENT_READY_FILE: readyFile || "",
  };
}

/** 启动当前描述指定的客户端进程。 */
function spawnClient(descriptor, readyFile = "") {
  const entrypoint = path.resolve(
    descriptor.releaseDirectory,
    descriptor.entrypoint,
  );
  if (
    !entrypoint.startsWith(
      `${path.resolve(descriptor.releaseDirectory)}${path.sep}`,
    )
  ) {
    throw new Error("Release entrypoint escapes release directory");
  }
  const log = createStartupLogger(rootDirectory, descriptor);
  log("SPAWN");
  const child = spawn(nodeExecutable, [entrypoint], {
    cwd: descriptor.releaseDirectory,
    env: childEnvironment(descriptor, readyFile),
    stdio: ["ignore", "ignore", "pipe"],
  });
  observeClientStartup(child, descriptor.releaseDirectory, log);
  return child;
}

/**
 * Attach failure handlers before touching pipes that may be absent after spawn failure.
 * @param {import('node:child_process').ChildProcess} child Spawn result.
 * @param {string} releaseDirectory Immutable source root.
 * @param {(event: string, details?: object) => void} log Structured logger.
 * @returns {void} Records metadata only.
 */
export function observeClientStartup(child, releaseDirectory, log) {
  child.once("spawn", () => log("SPAWNED"));
  child.once("error", (error) => {
    child.startupError = true;
    log("SPAWN_ERROR", { errorName: error.name, errorCode: error.code });
  });
  child.once("exit", (exitCode, signal) => log("EXIT", { exitCode, signal }));
  const parser = createStartupStderrParser(releaseDirectory, log);
  child.stderr?.on("data", parser.write);
  child.stderr?.once("end", parser.end);
}

/** 等待子进程退出。 */
function waitForExit(child) {
  if (child.startupError) return Promise.resolve({ code: 1, signal: null });
  if (child.exitCode !== null || child.signalCode !== null)
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
  return new Promise((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
    child.once("error", () => resolve({ code: 1, signal: null }));
  });
}

/** 等待新客户端写入健康标记或提前退出。 */
async function verifyClient(child, readyFile) {
  const deadline = Date.now() + HEALTH_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (child.startupError || child.exitCode !== null || child.signalCode !== null) return false;
    if (fs.existsSync(readyFile)) return true;
    await delay(250);
  }
  return false;
}

/**
 * Never restore the previous client while the candidate is still running.
 * @param {import('node:child_process').ChildProcess|undefined} child Candidate process.
 * @returns {Promise<void>} Resolves only after confirmed exit or failed spawn.
 */
export async function stopCandidate(child) {
  if (!child || child.startupError || child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  await Promise.race([waitForExit(child), delay(5_000)]);
  if (child.exitCode === null && child.signalCode === null) {
    child.kill("SIGKILL");
    await Promise.race([waitForExit(child), delay(5_000)]);
  }
  if (child.exitCode === null && child.signalCode === null)
    throw new Error("Candidate did not stop; refusing concurrent clients");
}

/** 保存供恢复后客户端上报的 supervisor 结果。 */
function writeOutcome(descriptor, phase, code, message) {
  const outcomePath = path.join(
    runDirectory,
    "deployment-outcomes",
    `${descriptor.deploymentId}.json`,
  );
  writeJson(outcomePath, {
    protocolVersion: 1,
    deploymentId: descriptor.deploymentId,
    phase,
    code,
    message,
    releaseVersion: descriptor.releaseVersion,
    environment: descriptor.environment,
    environmentRevision: descriptor.environmentRevision,
    timestamp: Date.now(),
  });
}

/**
 * 清理发布目录，仅保留当前和两个历史版本；清理或状态读取权限异常仅记非致命告警，绝不中断主循环。
 * @param {object} active 当前活动发布描述。
 * @param {object|null|undefined} previous 上一健康发布描述。
 * @param {{ deploymentRoot?: string, log?: (event: string, details?: object) => void, removeDirectory?: (targetPath: string) => void }} [options] 可注入测试选项。
 */
export function pruneReleases(active, previous, options = {}) {
  const deploymentRoot = options.deploymentRoot || rootDirectory;
  const log = options.log || createStartupLogger(deploymentRoot, active);
  const removeDirectory =
    options.removeDirectory ||
    ((targetPath) => fs.rmSync(targetPath, { recursive: true, force: true }));
  try {
    const releasesRoot = path.join(deploymentRoot, "releases");
    if (!fs.existsSync(releasesRoot)) return;
    const pinned = new Set([
      path.resolve(active.releaseDirectory),
      previous?.releaseDirectory ? path.resolve(previous.releaseDirectory) : "",
    ]);
    const directories = [];
    for (const entry of fs.readdirSync(releasesRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const fullPath = path.join(releasesRoot, entry.name);
      try {
        directories.push({ fullPath, mtimeMs: fs.statSync(fullPath).mtimeMs });
      } catch (error) {
        log("PRUNE_WARNING", { errorName: error?.name, errorCode: error?.code });
      }
    }
    directories.sort((left, right) => right.mtimeMs - left.mtimeMs);
    const keep = new Set([...pinned].filter(Boolean));
    for (const item of directories) {
      if (keep.size >= 3) break;
      keep.add(path.resolve(item.fullPath));
    }
    for (const item of directories) {
      if (!keep.has(path.resolve(item.fullPath))) {
        try {
          removeDirectory(item.fullPath);
        } catch (error) {
          log("PRUNE_WARNING", { errorName: error?.name, errorCode: error?.code });
        }
      }
    }
  } catch (error) {
    log("PRUNE_WARNING", { errorName: error?.name, errorCode: error?.code });
  }
}

/** 激活待部署版本并执行 90 秒健康门禁。 */
async function activatePending(previous) {
  const pending = readJson(pendingPath);
  const readyFile = path.join(
    runDirectory,
    "ready",
    `${pending.deploymentId}.ready`,
  );
  fs.rmSync(readyFile, { force: true });
  writeJson(previousPath, previous);
  switchCurrentLink(pending.releaseDirectory);
  writeJson(activePath, pending);
  const log = createStartupLogger(rootDirectory, pending);
  let child;
  let healthy = false;
  try {
    child = spawnClient(pending, readyFile);
    healthy = await verifyClient(child, readyFile);
  } catch (error) {
    log("SPAWN_ERROR", { errorName: error.name, errorCode: error.code });
  }
  if (healthy) {
    log("READY");
    fs.rmSync(pendingPath, { force: true });
    pruneReleases(pending, previous, { deploymentRoot: rootDirectory, log });
    return { descriptor: pending, child, healthy: true };
  }
  log(!child || child.startupError || child.exitCode !== null || child.signalCode !== null
    ? "EXIT_BEFORE_READY" : "READY_TIMEOUT");
  await stopCandidate(child);
  switchCurrentLink(previous.releaseDirectory);
  writeJson(activePath, previous);
  fs.rmSync(pendingPath, { force: true });
  writeOutcome(
    pending,
    "ROLLED_BACK",
    "HEALTH_CHECK_FAILED",
    "New client did not become ready within 90 seconds; previous deployment restored",
  );
  log("ROLLBACK");
  return { descriptor: previous, child: spawnClient(previous), healthy: false };
}

/**
 * 检查是否存在结构完整的待激活描述；若文件损坏则安全清理，防止阻塞常规启动。
 * @param {string} [candidatePath] 待激活描述文件路径。
 * @returns {boolean} 存在且结构合法时返回 true。
 */
export function hasValidPendingActivation(candidatePath = pendingPath) {
  if (!fs.existsSync(candidatePath)) return false;
  try {
    const candidate = readJson(candidatePath);
    if (
      typeof candidate.releaseDirectory === "string" &&
      candidate.releaseDirectory.length > 0 &&
      typeof candidate.entrypoint === "string" &&
      candidate.entrypoint.length > 0 &&
      typeof candidate.deploymentId === "string" &&
      candidate.deploymentId.length > 0
    ) {
      return true;
    }
  } catch {
    // 清理崩溃中断遗留的半包或损坏 JSON。
  }
  fs.rmSync(candidatePath, { force: true });
  return false;
}

/** supervisor 主循环。 */
async function main() {
  fs.mkdirSync(runDirectory, { recursive: true });
  if (!fs.existsSync(activePath)) {
    throw new Error(`Active deployment descriptor is missing: ${activePath}`);
  }
  let descriptor = readJson(activePath);
  switchCurrentLink(descriptor.releaseDirectory);
  let child;
  if (hasValidPendingActivation(pendingPath)) {
    const activated = await activatePending(descriptor);
    descriptor = activated.descriptor;
    child = activated.child;
  } else {
    child = spawnClient(descriptor);
  }
  while (true) {
    const result = await waitForExit(child);
    if (result.code === 98 && fs.existsSync(pendingPath)) {
      const activated = await activatePending(descriptor);
      descriptor = activated.descriptor;
      child = activated.child;
      continue;
    }
    if (result.code === 0) return;
    await delay(RESTART_DELAY_MS);
    descriptor = readJson(activePath);
    child = spawnClient(descriptor);
  }
}

const entrypoint = process.argv[1]
  ? pathToFileURL(path.resolve(process.argv[1])).href
  : "";
if (entrypoint === import.meta.url) {
  main().catch((error) => {
    createStartupLogger(rootDirectory)("SUPERVISOR_FATAL", {
      errorName: error.name, errorCode: error.code,
    });
    process.exitCode = 1;
  });
}
