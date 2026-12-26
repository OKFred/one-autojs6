import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  isCoreGenericMobileScriptId,
  isPlainObject,
  isSafeBundleRelativePath,
  isValidScenarioBundleId,
  isValidScenarioBundleVersion,
  parseScenarioBundleManifest,
  parseScenarioBundleReference,
  validateScenarioParamsAgainstSchema,
  type ScenarioBinding,
  type ScenarioBundleManifest,
  type ScenarioBundleReference,
  type ScenarioScriptDefinition,
} from "@this-time-tech/rpa-mobile-protocol";
import type { TaskStatus } from "./protocol.js";
import type { TaskMedia } from "./task-media.js";

/** AutoJS6 或客户端场景脚本的标准化执行结果。 */
export interface ScenarioScriptExecutionResult {
  status: TaskStatus;
  code: string;
  message: string;
  data: unknown;
}

/** 场景 `kind: "client"` 脚本触发内部 AutoJS6 子脚本的调用参数。 */
export interface ScenarioAutoJsRunOptions {
  readonly entryFile?: string;
  readonly scriptBody?: string;
  readonly params?: Readonly<Record<string, unknown>>;
  readonly timeoutMs?: number;
  readonly onCheckpoint?: (
    checkpoint: Readonly<Record<string, unknown>>,
  ) => Promise<boolean | void> | boolean | void;
}

/** 传递给场景 `kind: "client"` ESM 模块 `executeTask(ctx)` 的运行上下文。 */
export interface ScenarioClientTaskContext {
  readonly media?: TaskMedia;
  readonly taskId: string;
  readonly deviceId: string;
  readonly scriptId: string;
  readonly traceId: string;
  readonly params: Readonly<Record<string, unknown>>;
  readonly timeoutMs: number;
  readonly stateDirectory: string;
  readonly sharedStateDirectory: string;
  readonly bundleDirectory: string;
  readonly config: Readonly<Record<string, unknown>>;
  readonly signal?: AbortSignal;
  reportCheckpoint: (
    checkpoint: Readonly<Record<string, unknown>>,
  ) => Promise<void> | void;
  runAutoJsScript: (
    options: ScenarioAutoJsRunOptions | string,
  ) => Promise<ScenarioScriptExecutionResult>;
}

/** 场景 `kind: "client"` ESM 模块契约。 */
export interface ScenarioClientModule {
  executeTask: (ctx: ScenarioClientTaskContext) => Promise<unknown> | unknown;
  validateParams?: (
    scriptId: string,
    params: Record<string, unknown>,
    timeoutMs?: number,
  ) => string | null | undefined;
}

/**
 * 将安装时核验过的清单摘要保存在包外，旧版客户端仍能按原文件列表回滚。
 * @param directory 安装目录。
 * @param sha256 已验证的归档摘要。
 * @returns 只对应此版本与摘要的本地收据路径。
 */
export function scenarioManifestReceipt(directory: string, sha256: string): string {
  if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error("Invalid scenario digest");
  return path.join(path.dirname(directory), ".receipts", sha256);
}

/** 已加载并完成完整性校验的单个场景脚本条目。 */
export interface LoadedScenarioScript {
  readonly binding?: ScenarioBinding;
  readonly bundleId: string;
  readonly bundleVersion: string;
  readonly bundleDirectory: string;
  readonly manifest: ScenarioBundleManifest;
  readonly definition: ScenarioScriptDefinition;
  readonly entryPath: string;
  readonly clientModule?: ScenarioClientModule;
}

/** 已加载并完成完整性校验的场景包实例。 */
export interface LoadedScenarioBundle {
  readonly bundleId: string;
  readonly bundleVersion: string;
  readonly bundleDirectory: string;
  readonly artifactSha256?: string;
  readonly manifest: ScenarioBundleManifest;
  readonly scripts: readonly LoadedScenarioScript[];
}

/** 动态加载并激活场景包的选项。 */
export interface ActivateScenarioBundlesOptions {
  readonly deploymentRoot: string;
  readonly references: readonly ScenarioBundleReference[];
  readonly verifyFileDigests?: boolean;
}

/** 场景包加载或校验失败的带码异常。 */
export class ScenarioBundleError extends Error {
  readonly code: string;

  /**
   * 构造带稳定协议错误码的场景包异常。
   *
   * @param code 稳定错误码。
   * @param message 错误说明。
   */
  constructor(code: string, message: string) {
    super(message);
    this.name = "ScenarioBundleError";
    this.code = code;
  }
}

const ALLOWED_TASK_STATUSES: ReadonlySet<TaskStatus> = new Set<TaskStatus>([
  "SUCCESS",
  "FAILURE",
  "TIMEOUT",
  "REJECTED",
  "CANCELLED",
]);

let activeBundles: readonly LoadedScenarioBundle[] = [];
let activeScriptsById = new Map<string, LoadedScenarioScript>();

/**
 * 计算本地文件的 SHA-256 十六进制摘要。
 *
 * @param filePath 待校验文件的绝对路径。
 * @returns 小写十六进制 SHA-256 摘要。
 */
export async function sha256ScenarioFile(filePath: string): Promise<string> {
  const hash = crypto.createHash("sha256");
  await new Promise<void>((resolve, reject) => {
    const stream = fs.createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", resolve);
  });
  return hash.digest("hex");
}

/**
 * 解析并校验 `<deploymentRoot>/scenarios/<bundleId>/<bundleVersion>` 路径边界。
 *
 * @param deploymentRoot 客户端部署根目录。
 * @param bundleId 场景包标识。
 * @param bundleVersion 场景包版本标签。
 * @returns 严格位于 `scenarios/` 目录下的绝对路径。
 */
export function resolveScenarioBundleDirectory(
  deploymentRoot: string,
  bundleId: string,
  bundleVersion: string,
): string {
  if (!isValidScenarioBundleId(bundleId)) {
    throw new ScenarioBundleError(
      "SCENARIO_REF_INVALID",
      `Invalid scenario bundleId: ${String(bundleId)}`,
    );
  }
  if (!isValidScenarioBundleVersion(bundleVersion)) {
    throw new ScenarioBundleError(
      "SCENARIO_REF_INVALID",
      `Invalid scenario bundleVersion: ${String(bundleVersion)}`,
    );
  }
  const scenariosRoot = path.resolve(deploymentRoot, "scenarios");
  const bundleDirectory = path.resolve(scenariosRoot, bundleId, bundleVersion);
  if (!bundleDirectory.startsWith(`${scenariosRoot}${path.sep}`)) {
    throw new ScenarioBundleError(
      "SCENARIO_PATH_UNSAFE",
      "Scenario bundle path escapes scenarios root",
    );
  }
  return bundleDirectory;
}

/**
 * 解析并校验场景包内部相对文件路径，阻止路径穿越与未声明文件访问。
 *
 * @param bundleDirectory 已安装场景包根目录。
 * @param relativePath 场景包内 POSIX 相对路径。
 * @param manifest 可选场景清单；提供时额外要求文件存在于 `manifest.files`。
 * @returns 场景包内目标文件的绝对路径。
 */
export function resolveScenarioEntryPath(
  bundleDirectory: string,
  relativePath: string,
  manifest?: ScenarioBundleManifest,
): string {
  if (!isSafeBundleRelativePath(relativePath)) {
    throw new ScenarioBundleError(
      "SCENARIO_PATH_UNSAFE",
      `Unsafe scenario relative path: ${String(relativePath)}`,
    );
  }
  if (manifest && !Object.hasOwn(manifest.files, relativePath)) {
    throw new ScenarioBundleError(
      "SCENARIO_ENTRY_UNDECLARED",
      `Scenario file is not declared in manifest: ${relativePath}`,
    );
  }
  const resolvedRoot = path.resolve(bundleDirectory);
  const resolvedTarget = path.resolve(
    resolvedRoot,
    ...relativePath.split("/"),
  );
  if (!resolvedTarget.startsWith(`${resolvedRoot}${path.sep}`)) {
    throw new ScenarioBundleError(
      "SCENARIO_PATH_UNSAFE",
      `Scenario path escapes bundle directory: ${relativePath}`,
    );
  }
  return resolvedTarget;
}

/**
 * 递归列出场景包目录中的普通文件相对路径（排除 `scenario-manifest.json` 与 `.artifact-sha256`）。
 *
 * @param directory 当前扫描目录。
 * @param prefix POSIX 相对前缀。
 * @returns 排序后的 POSIX 相对路径数组。
 */
export function listScenarioBundleFiles(
  directory: string,
  prefix = "",
): string[] {
  const result: string[] = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const relativePath = path.posix.join(prefix, entry.name);
    const absolutePath = path.join(directory, entry.name);
    const stat = fs.lstatSync(absolutePath);
    if (stat.isSymbolicLink()) {
      throw new ScenarioBundleError(
        "SCENARIO_LINK_UNSAFE",
        `Scenario bundle must not contain symbolic links: ${relativePath}`,
      );
    }
    if (stat.isDirectory()) {
      result.push(...listScenarioBundleFiles(absolutePath, relativePath));
    } else if (
      stat.isFile() &&
      relativePath !== "scenario-manifest.json" &&
      relativePath !== ".artifact-sha256"
    ) {
      result.push(relativePath);
    }
  }
  return result.sort();
}

/**
 * 校验已解压的场景包目录清单、版本一致性、文件集合与逐文件 SHA-256。
 *
 * @param bundleDirectory 场景包所在目录。
 * @param expected 可选的期望标识、版本、归档摘要和是否逐文件哈希校验。
 * @returns 通过完整校验的 `ScenarioBundleManifest`。
 */
export async function verifyScenarioBundleDirectory(
  bundleDirectory: string,
  expected: {
    bundleId?: string;
    bundleVersion?: string;
    artifactSha256?: string;
    verifyFileDigests?: boolean;
  } = {},
): Promise<ScenarioBundleManifest> {
  if (!fs.existsSync(bundleDirectory)) {
    throw new ScenarioBundleError(
      "SCENARIO_BUNDLE_MISSING",
      `Scenario bundle directory does not exist: ${bundleDirectory}`,
    );
  }
  const rootStat = fs.lstatSync(bundleDirectory);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw new ScenarioBundleError(
      "SCENARIO_BUNDLE_INVALID",
      "Scenario bundle root must be a regular directory",
    );
  }
  const artifactDigestPath = path.join(bundleDirectory, ".artifact-sha256");
  if (expected.artifactSha256 && fs.existsSync(artifactDigestPath)) {
    if (!fs.lstatSync(artifactDigestPath).isFile()) {
      throw new ScenarioBundleError("SCENARIO_IMMUTABILITY_VIOLATION", "Invalid artifact receipt");
    }
    const installedDigest = fs.readFileSync(artifactDigestPath, "utf8").trim();
    if (installedDigest && installedDigest !== expected.artifactSha256) {
      throw new ScenarioBundleError(
        "SCENARIO_IMMUTABILITY_VIOLATION",
        "Installed scenario bundle digest does not match expected artifactSha256",
      );
    }
  }
  const manifestPath = path.join(bundleDirectory, "scenario-manifest.json");
  if (
    !fs.existsSync(manifestPath) ||
    !fs.lstatSync(manifestPath).isFile() ||
    fs.lstatSync(manifestPath).isSymbolicLink()
  ) {
    throw new ScenarioBundleError(
      "SCENARIO_MANIFEST_MISSING",
      "scenario-manifest.json is missing",
    );
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  } catch {
    throw new ScenarioBundleError(
      "SCENARIO_MANIFEST_INVALID",
      "scenario-manifest.json is not valid JSON",
    );
  }
  const manifest = parseScenarioBundleManifest(parsedJson);
  if (expected.bundleId && manifest.bundleId !== expected.bundleId) {
    throw new ScenarioBundleError(
      "SCENARIO_IDENTITY_MISMATCH",
      `Scenario bundleId mismatch: expected ${expected.bundleId}, got ${manifest.bundleId}`,
    );
  }
  if (
    expected.bundleVersion &&
    manifest.bundleVersion !== expected.bundleVersion
  ) {
    throw new ScenarioBundleError(
      "SCENARIO_VERSION_MISMATCH",
      `Scenario bundleVersion mismatch: expected ${expected.bundleVersion}, got ${manifest.bundleVersion}`,
    );
  }
  if (expected.artifactSha256 && manifest.scripts.some(script => script.control?.mode === "remote")) {
    const receipt = scenarioManifestReceipt(bundleDirectory, expected.artifactSha256);
    if (!fs.existsSync(artifactDigestPath)
        || fs.readFileSync(artifactDigestPath, "utf8").trim() !== expected.artifactSha256
        || !fs.existsSync(receipt) || !fs.lstatSync(receipt).isFile()
        || fs.readFileSync(receipt, "utf8").trim() !== await sha256ScenarioFile(manifestPath)) {
      throw new ScenarioBundleError("SCENARIO_IMMUTABILITY_VIOLATION", "Unverified remote scenario manifest");
    }
  }
  const actualFiles = listScenarioBundleFiles(bundleDirectory);
  const declaredFiles = Object.keys(manifest.files).sort();
  if (
    actualFiles.length !== declaredFiles.length ||
    actualFiles.some((filePath, index) => filePath !== declaredFiles[index])
  ) {
    throw new ScenarioBundleError(
      "SCENARIO_FILE_SET_MISMATCH",
      "Scenario manifest does not cover every regular file in bundle directory",
    );
  }
  if (expected.verifyFileDigests !== false) {
    for (const [relativePath, expectedDigest] of Object.entries(
      manifest.files,
    )) {
      const absolutePath = resolveScenarioEntryPath(
        bundleDirectory,
        relativePath,
        manifest,
      );
      const fileStat = fs.lstatSync(absolutePath);
      if (!fileStat.isFile() || fileStat.isSymbolicLink()) {
        throw new ScenarioBundleError(
          "SCENARIO_FILE_INVALID",
          `Scenario file is not a regular file: ${relativePath}`,
        );
      }
      const actualDigest = await sha256ScenarioFile(absolutePath);
      if (actualDigest !== expectedDigest) {
        throw new ScenarioBundleError(
          "SCENARIO_FILE_DIGEST_MISMATCH",
          `Scenario file SHA-256 mismatch: ${relativePath}`,
        );
      }
    }
  }
  return manifest;
}

/**
 * 动态导入并校验 `kind: "client"` 场景脚本模块。
 *
 * @param entryPath 经过完整性校验的模块绝对路径。
 * @param scriptId 场景脚本标识。
 * @returns 符合契约的客户端场景模块。
 */
async function importScenarioClientModule(
  entryPath: string,
  scriptId: string,
): Promise<ScenarioClientModule> {
  const imported = (await import(pathToFileURL(entryPath).href)) as Record<
    string,
    unknown
  >;
  const defaultExport = isPlainObject(imported.default)
    ? imported.default
    : null;
  const executeCandidate =
    typeof imported.executeTask === "function"
      ? imported.executeTask
      : defaultExport && typeof defaultExport.executeTask === "function"
        ? defaultExport.executeTask
        : null;
  if (!executeCandidate) {
    throw new ScenarioBundleError(
      "SCENARIO_CLIENT_MODULE_INVALID",
      `Scenario client module for ${scriptId} must export executeTask(ctx)`,
    );
  }
  const validateCandidate =
    imported.validateParams !== undefined
      ? imported.validateParams
      : defaultExport?.validateParams;
  if (
    validateCandidate !== undefined &&
    typeof validateCandidate !== "function"
  ) {
    throw new ScenarioBundleError(
      "SCENARIO_CLIENT_MODULE_INVALID",
      `Scenario client module validateParams for ${scriptId} must be a function`,
    );
  }
  return {
    executeTask: executeCandidate as ScenarioClientModule["executeTask"],
    ...(typeof validateCandidate === "function"
      ? {
          validateParams:
            validateCandidate as ScenarioClientModule["validateParams"],
        }
      : {}),
  };
}

/**
 * 从部署根目录加载、校验并激活一组 `ScenarioBundle`，使其脚本动态合并进任务注册表。
 *
 * @param options 部署根目录与待激活的场景包引用列表。
 * @returns 已激活的场景包元数据列表。
 */
export async function activateScenarioBundles(
  options: ActivateScenarioBundlesOptions,
): Promise<readonly LoadedScenarioBundle[]> {
  if (options.references.length === 0) {
    clearActiveScenarioBundles();
    return [];
  }
  const seenBundleIds = new Set<string>();
  const nextScriptsById = new Map<string, LoadedScenarioScript>();
  const loadedBundles: LoadedScenarioBundle[] = [];

  for (const rawRef of options.references) {
    const ref = parseScenarioBundleReference(rawRef);
    if (seenBundleIds.has(ref.bundleId)) {
      throw new ScenarioBundleError(
        "SCENARIO_DUPLICATE_BUNDLE",
        `Duplicate scenario bundleId in active configuration: ${ref.bundleId}`,
      );
    }
    seenBundleIds.add(ref.bundleId);

    const bundleDirectory = resolveScenarioBundleDirectory(
      options.deploymentRoot,
      ref.bundleId,
      ref.bundleVersion,
    );
    const manifest = await verifyScenarioBundleDirectory(bundleDirectory, {
      bundleId: ref.bundleId,
      bundleVersion: ref.bundleVersion,
      artifactSha256: ref.artifactSha256,
      verifyFileDigests: options.verifyFileDigests !== false,
    });

    const loadedScripts: LoadedScenarioScript[] = [];
    for (const script of manifest.scripts) {
      if (isCoreGenericMobileScriptId(script.scriptId)) {
        throw new ScenarioBundleError(
          "SCENARIO_SCRIPT_ID_INVALID",
          `Scenario script cannot override core scriptId: ${script.scriptId}`,
        );
      }
      if (nextScriptsById.has(script.scriptId)) {
        throw new ScenarioBundleError(
          "SCENARIO_SCRIPT_ID_CONFLICT",
          `Conflicting scenario scriptId across bundles: ${script.scriptId}`,
        );
      }
      const entryPath = resolveScenarioEntryPath(
        bundleDirectory,
        script.entryFile,
        manifest,
      );
      const clientModule =
        script.kind === "client"
          ? await importScenarioClientModule(entryPath, script.scriptId)
          : undefined;
      const loadedScript: LoadedScenarioScript = {
        ...(script.control?.mode === "remote" && options.verifyFileDigests !== false ? {
          binding: { bundleId: ref.bundleId, bundleVersion: ref.bundleVersion, artifactSha256: ref.artifactSha256 },
        } : {}),
        bundleId: manifest.bundleId,
        bundleVersion: manifest.bundleVersion,
        bundleDirectory,
        manifest,
        definition: script,
        entryPath,
        ...(clientModule ? { clientModule } : {}),
      };
      nextScriptsById.set(script.scriptId, loadedScript);
      loadedScripts.push(loadedScript);
    }

    loadedBundles.push({
      bundleId: manifest.bundleId,
      bundleVersion: manifest.bundleVersion,
      bundleDirectory,
      artifactSha256: ref.artifactSha256,
      manifest,
      scripts: loadedScripts,
    });
  }

  activeBundles = loadedBundles;
  activeScriptsById = nextScriptsById;
  return activeBundles;
}

/**
 * 清空当前进程已激活的动态场景包注册状态。
 */
export function clearActiveScenarioBundles(): void {
  activeBundles = [];
  activeScriptsById = new Map<string, LoadedScenarioScript>();
}

/**
 * 返回当前已激活的全部场景包列表。
 *
 * @returns 已激活场景包的只读列表。
 */
export function listActiveScenarioBundles(): readonly LoadedScenarioBundle[] {
  return activeBundles;
}

/**
 * 返回当前已激活的全部场景脚本条目。
 *
 * @returns 已激活场景脚本只读数组。
 */
export function listActiveScenarioScripts(): readonly LoadedScenarioScript[] {
  return [...activeScriptsById.values()];
}

/**
 * 按脚本标识查找已激活的场景脚本。
 *
 * @param scriptId 任务脚本标识。
 * @returns 匹配的场景脚本或 undefined。
 */
export function getActiveScenarioScript(
  scriptId: string,
): LoadedScenarioScript | undefined {
  return activeScriptsById.get(scriptId);
}

/**
 * 对已激活场景脚本执行 JSON Schema 校验及可选的 `validateParams` 钩子校验。
 *
 * @param scriptId 场景脚本标识。
 * @param params 待校验任务参数。
 * @param taskTimeoutMs 当前任务有效超时毫秒数。
 * @returns 合法时返回 null，否则返回错误说明。
 */
export function validateActiveScenarioTaskParams(
  scriptId: string,
  params: Record<string, unknown>,
  taskTimeoutMs?: number,
): string | null {
  const loaded = activeScriptsById.get(scriptId);
  if (!loaded) return null;
  const schemaError = validateScenarioParamsAgainstSchema(
    loaded.definition.paramsSchema,
    params,
  );
  if (schemaError) return schemaError;
  if (loaded.clientModule?.validateParams) {
    try {
      const customError = loaded.clientModule.validateParams(
        scriptId,
        params,
        taskTimeoutMs,
      );
      if (typeof customError === "string" && customError.trim().length > 0) {
        return customError;
      }
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }
  return null;
}

/**
 * 安全读取场景包内声明过的文本文件内容（供 `kind: "autojs"` 或 `ctx.runAutoJsScript` 使用）。
 *
 * @param bundleDirectory 场景包根目录。
 * @param relativePath 场景包内相对路径。
 * @param manifest 可选场景清单；提供时验证该文件已在 `manifest.files` 中声明。
 * @returns UTF-8 脚本源码。
 */
export function readScenarioBundleTextFile(
  bundleDirectory: string,
  relativePath: string,
  manifest?: ScenarioBundleManifest,
): string {
  const targetPath = resolveScenarioEntryPath(
    bundleDirectory,
    relativePath,
    manifest,
  );
  if (!fs.existsSync(targetPath) || !fs.lstatSync(targetPath).isFile()) {
    throw new ScenarioBundleError(
      "SCENARIO_ENTRY_MISSING",
      `Scenario script file is missing: ${relativePath}`,
    );
  }
  return fs.readFileSync(targetPath, "utf8");
}

/**
 * 将场景客户端模块 `executeTask(ctx)` 的返回值归一化为统一任务结果结构。
 *
 * @param value 模块原始返回值。
 * @returns 标准化的任务执行结果。
 */
export function normalizeScenarioExecutionResult(
  value: unknown,
): ScenarioScriptExecutionResult {
  if (
    isPlainObject(value) &&
    typeof value.status === "string" &&
    ALLOWED_TASK_STATUSES.has(value.status as TaskStatus)
  ) {
    const status = value.status as TaskStatus;
    return {
      status,
      code:
        typeof value.code === "string" && value.code.trim().length > 0
          ? value.code
          : status === "SUCCESS"
            ? "OK"
            : "SCENARIO_TASK_FAILED",
      message:
        typeof value.message === "string" && value.message.trim().length > 0
          ? value.message
          : "Scenario task finished",
      data: value.data ?? null,
    };
  }
  return {
    status: "SUCCESS",
    code: "OK",
    message: "Scenario task succeeded",
    data: value ?? null,
  };
}

/**
 * 执行已激活的 `kind: "client"` 场景脚本任务。
 *
 * @param scriptId 场景脚本标识。
 * @param ctx 注入了状态目录、配置与 AutoJS 执行桥的上下文。
 * @returns 标准化的任务终态结果。
 */
export async function executeActiveScenarioClientTask(
  scriptId: string,
  ctx: ScenarioClientTaskContext,
): Promise<ScenarioScriptExecutionResult> {
  const loaded = activeScriptsById.get(scriptId);
  if (!loaded || loaded.definition.kind !== "client" || !loaded.clientModule) {
    throw new ScenarioBundleError(
      "SCENARIO_CLIENT_SCRIPT_NOT_LOADED",
      `Scenario client script is not active: ${scriptId}`,
    );
  }
  const output = await loaded.clientModule.executeTask(ctx);
  return normalizeScenarioExecutionResult(output);
}
