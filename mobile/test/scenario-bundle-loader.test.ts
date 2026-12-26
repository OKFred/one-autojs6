import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

import { loadConfig } from "../src/config.js";
import { claimScenarioTask } from "../src/scenario-admission.js";
import { parseDeviceTaskRequest } from "../src/protocol.js";
import {
  DeploymentManager,
  type PendingActivation,
} from "../src/deployment-manager.js";
import {
  activateScenarioBundles,
  clearActiveScenarioBundles,
  executeActiveScenarioClientTask,
  resolveScenarioBundleDirectory,
  resolveScenarioEntryPath,
  type ScenarioAutoJsRunOptions,
} from "../src/scenario-bundle-loader.js";
import {
  getRegisteredScript,
  listRegisteredScripts,
  readRegisteredScript,
  validateRegisteredTaskParams,
} from "../src/task-registry.js";

/**
 * 计算 Buffer 或 UTF-8 字符串的 SHA-256 摘要。
 *
 * @param value 输入字节或字符串。
 * @returns 十六进制 SHA-256。
 */
function sha256(value: Buffer | string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

/**
 * 创建最小可信客户端发布归档（供部署管理器测试使用）。
 *
 * @param root 临时构建目录。
 * @returns 归档字节与 SHA-256。
 */
function createClientReleaseArtifact(root: string): {
  body: Buffer;
  digest: string;
} {
  const releaseRoot = path.join(root, "client-release-root");
  const entrypoint = path.join(releaseRoot, "dist", "client.js");
  fs.mkdirSync(path.dirname(entrypoint), { recursive: true });
  fs.writeFileSync(entrypoint, "console.log('generic-client-v2.2.0');\n", "utf8");
  const manifest = {
    formatVersion: 1,
    releaseVersion: "v2.2.0",
    packageVersion: "2.2.0",
    gitCommit: "ea2e292",
    createdAt: "2026-12-21T00:00:00.000Z",
    protocolVersion: 2,
    deploymentProtocolVersion: 1,
    minimumSupervisorVersion: "1.0.0",
    entrypoint: "dist/client.js",
    files: { "dist/client.js": sha256(fs.readFileSync(entrypoint)) },
  };
  fs.writeFileSync(
    path.join(releaseRoot, "release-manifest.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
    "utf8",
  );
  const archivePath = path.join(root, "client-v2.2.0.tar.gz");
  execFileSync("tar", ["-czf", archivePath, "-C", releaseRoot, "."]);
  const body = fs.readFileSync(archivePath);
  return { body, digest: sha256(body) };
}

/**
 * 创建包含 `autojs` 与 `client` 两种脚本的测试 `ScenarioBundle` 归档。
 *
 * @param root 临时构建目录。
 * @param options 可选篡改项以测试失败分支。
 * @returns 归档字节与 SHA-256。
 */
function createScenarioBundleArtifact(
  root: string,
  options: { corruptFileDigest?: boolean } = {},
): {
  body: Buffer;
  digest: string;
} {
  const bundleRoot = path.join(
    root,
    options.corruptFileDigest ? "scenario-corrupt-root" : "scenario-root",
  );
  const autojsScriptRel = "scripts/demo_observe.js";
  const subScriptRel = "scripts/sub_step.js";
  const clientEntryRel = "client/workflow.mjs";

  const autojsFile = path.join(bundleRoot, ...autojsScriptRel.split("/"));
  const subScriptFile = path.join(bundleRoot, ...subScriptRel.split("/"));
  const clientFile = path.join(bundleRoot, ...clientEntryRel.split("/"));

  fs.mkdirSync(path.dirname(autojsFile), { recursive: true });
  fs.mkdirSync(path.dirname(clientFile), { recursive: true });

  fs.writeFileSync(
    autojsFile,
    'var params = __AUTOJS_TASK_PARAMS__;\ntaskResult = JSON.stringify({ observed: params.target });\n',
    "utf8",
  );
  fs.writeFileSync(
    subScriptFile,
    'var params = __AUTOJS_TASK_PARAMS__;\ntaskResult = JSON.stringify({ subStep: params.stepName });\n',
    "utf8",
  );
  fs.writeFileSync(
    clientFile,
    `import fs from "node:fs";
import path from "node:path";

export function validateParams(scriptId, params, timeoutMs) {
  if (params.mode === "forbidden") {
    return "mode=forbidden is rejected by custom validateParams";
  }
  if (typeof timeoutMs === "number" && timeoutMs < 5000) {
    return "timeoutMs must be at least 5000ms";
  }
  return null;
}

export async function executeTask(ctx) {
  await ctx.reportCheckpoint({ phase: "PREPARING", sideEffectCommitted: false });
  const subResult = await ctx.runAutoJsScript({
    entryFile: "scripts/sub_step.js",
    params: { stepName: ctx.params.stepName || "default-step" },
    timeoutMs: 10000,
  });
  const markerPath = path.join(ctx.stateDirectory, "scenario-marker.json");
  fs.mkdirSync(ctx.stateDirectory, { recursive: true });
  fs.writeFileSync(markerPath, JSON.stringify({ taskId: ctx.taskId }), "utf8");
  await ctx.reportCheckpoint({ phase: "COMMITTING", sideEffectCommitted: true });
  return {
    status: "SUCCESS",
    code: "WORKFLOW_OK",
    message: "Scenario workflow completed",
    data: {
      taskId: ctx.taskId,
      deviceId: ctx.deviceId,
      scriptId: ctx.scriptId,
      traceId: ctx.traceId,
      timeoutMs: ctx.timeoutMs,
      hasBundleManifest: fs.existsSync(path.join(ctx.bundleDirectory, "scenario-manifest.json")),
      sharedDirExists: Boolean(ctx.sharedStateDirectory),
      legacyTenant: ctx.config.legacyWorkspace?.tenantCode ?? null,
      subData: subResult.data,
    },
  };
}
`,
    "utf8",
  );

  const files: Record<string, string> = {
    [autojsScriptRel]: options.corruptFileDigest
      ? "f".repeat(64)
      : sha256(fs.readFileSync(autojsFile)),
    [subScriptRel]: sha256(fs.readFileSync(subScriptFile)),
    [clientEntryRel]: sha256(fs.readFileSync(clientFile)),
  };

  const manifest = {
    formatVersion: 1,
    bundleId: "demo-automation",
    bundleVersion: "v1.2.0",
    gitCommit: "1234567890abcdef",
    createdAt: "2026-12-21T01:00:00.000Z",
    scripts: [
      {
        scriptId: "demo.ui.observe",
        title: "Demo UI Observe",
        kind: "autojs",
        entryFile: autojsScriptRel,
        version: 2,
        defaultTimeoutMs: 30_000,
        maxTimeoutMs: 60_000,
        paramsSchema: {
          type: "object",
          required: ["target"],
          additionalProperties: false,
          properties: {
            target: { type: "string", minLength: 2, maxLength: 40 },
          },
        },
      },
      {
        scriptId: "demo.workflow.execute",
        title: "Demo Client Workflow",
        control: { mode: "remote" },
        kind: "client",
        entryFile: clientEntryRel,
        version: 1,
        defaultTimeoutMs: 45_000,
        maxTimeoutMs: 120_000,
        cancellable: true,
        paramsSchema: {
          type: "object",
          required: ["mode"],
          additionalProperties: false,
          properties: {
            mode: { type: "string", enum: ["preview", "commit", "forbidden"] },
            stepName: { type: "string", minLength: 1, maxLength: 32 },
          },
        },
      },
    ],
    files,
  };

  fs.writeFileSync(
    path.join(bundleRoot, "scenario-manifest.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
    "utf8",
  );
  const archivePath = path.join(
    root,
    options.corruptFileDigest
      ? "scenario-corrupt.tar.gz"
      : "scenario-v1.2.0.tar.gz",
  );
  execFileSync("tar", ["-czf", archivePath, "-C", bundleRoot, "."]);
  const body = fs.readFileSync(archivePath);
  return { body, digest: sha256(body) };
}

/**
 * 构造一个包含 `../escape.txt` 路径穿越条目的恶意 `.tar.gz` 字节流。
 *
 * @returns 恶意 gzip tar 字节与 SHA-256。
 */
function createPathTraversalTarGz(): { body: Buffer; digest: string } {
  const header = Buffer.alloc(512, 0);
  const payload = Buffer.from("malicious\n", "utf8");
  header.write("../escape.txt", 0, "utf8");
  header.write("0000644\0", 100, "utf8");
  header.write("0000000\0", 108, "utf8");
  header.write("0000000\0", 116, "utf8");
  header.write(`${payload.length.toString(8).padStart(11, "0")}\0`, 124, "utf8");
  header.write("00000000000\0", 136, "utf8");
  header.fill(0x20, 148, 156);
  header.write("0", 156, "utf8");
  header.write("ustar\0", 257, "utf8");
  header.write("00", 263, "utf8");
  let checksum = 0;
  for (let index = 0; index < 512; index += 1) {
    checksum += header[index];
  }
  header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, "utf8");

  const dataBlock = Buffer.alloc(512, 0);
  payload.copy(dataBlock);
  const trailer = Buffer.alloc(1024, 0);
  const tarBuffer = Buffer.concat([header, dataBlock, trailer]);
  const body = zlib.gzipSync(tarBuffer);
  return { body, digest: sha256(body) };
}

const temporaryRoot = fs.mkdtempSync(
  path.join(os.tmpdir(), "autojs6-scenario-bundle-test-"),
);
const previousConfigPath = process.env.AUTOJS6_CONFIG_PATH;

try {
  // 1. 路径穿越防护校验。
  assert.throws(
    () =>
      resolveScenarioBundleDirectory(temporaryRoot, "../evil", "v1.0.0"),
    /SCENARIO_REF_INVALID|Invalid scenario bundleId/,
  );
  assert.throws(
    () =>
      resolveScenarioEntryPath(
        path.join(temporaryRoot, "bundle"),
        "../outside.js",
      ),
    /Unsafe scenario relative path/,
  );
  assert.throws(
    () =>
      resolveScenarioEntryPath(
        path.join(temporaryRoot, "bundle"),
        "scripts\\windows.js",
      ),
    /Unsafe scenario relative path/,
  );

  // 2. 部署管理器下载场景包、校验 SHA-256、安装到 scenarios/<id>/<ver> 并剥离预签名 artifactUrl。
  const clientRelease = createClientReleaseArtifact(temporaryRoot);
  const scenarioArtifact = createScenarioBundleArtifact(temporaryRoot);
  const deploymentRoot = path.join(temporaryRoot, "deployment-root");
  fs.mkdirSync(path.join(deploymentRoot, "secrets"), { recursive: true });
  fs.writeFileSync(
    path.join(deploymentRoot, "secrets", "production.env"),
    "SCENARIO_API_KEY=present\n",
    { mode: 0o600 },
  );

  let scenarioDownloadCount = 0;
  const deploymentEvents: Array<{ phase: string; code: string }> = [];
  let pendingActivation: PendingActivation | null = null;

  const manager = new DeploymentManager({
    deviceId: "phone-001",
    rootDirectory: deploymentRoot,
    now: () => 10_000,
    fetchArtifact: async (input) => {
      const url = String(input);
      if (url.includes("client-v2.2.0.tar.gz")) {
        return new Response(clientRelease.body, { status: 200 });
      }
      if (url.includes("demo-automation-v1.2.0.tar.gz")) {
        scenarioDownloadCount += 1;
        return new Response(scenarioArtifact.body, { status: 200 });
      }
      return new Response("not found", { status: 404 });
    },
    hooks: {
      blockTaskIntake: () => undefined,
      unblockTaskIntake: () => undefined,
      cancelQueuedTasks: () => undefined,
      isTaskExecutorIdle: () => true,
      forceStopActiveTask: async () => true,
      publishEvent: async (event) => {
        deploymentEvents.push({ phase: event.phase, code: event.code });
      },
      activate: async (pending) => {
        pendingActivation = pending;
      },
    },
  });

  const presignedScenarioUrl =
    "https://storage.example.test/scenarios/demo-automation-v1.2.0.tar.gz?X-Amz-Signature=ephemeral123";
  await manager.handle({
    protocolVersion: 1,
    deploymentId: "11111111-2222-4333-8444-555555555555",
    deviceId: "phone-001",
    release: {
      version: "v2.2.0",
      artifactUrl: "https://storage.example.test/releases/client-v2.2.0.tar.gz",
      artifactSha256: clientRelease.digest,
      artifactSize: clientRelease.body.byteLength,
    },
    environment: {
      name: "production",
      revision: 1,
      config: {
        security: {
          allowedScriptIds: [
            "device.apps.list",
            "device.screen.lock",
            "demo.ui.observe",
            "demo.workflow.execute",
          ],
        },
        legacyWorkspace: {
          tenantCode: "tenant-alpha",
        },
        scenarioBundles: [
          {
            bundleId: "demo-automation",
            bundleVersion: "v1.2.0",
            artifactSha256: scenarioArtifact.digest,
            artifactSize: scenarioArtifact.body.byteLength,
            artifactKey: "scenarios/demo-automation/v1.2.0.tar.gz",
            artifactUrl: presignedScenarioUrl,
          },
        ],
      },
      requiredSecretKeys: ["SCENARIO_API_KEY"],
    },
    activationMode: "GRACEFUL",
    drainTimeoutMs: 60_000,
    createdAt: 5_000,
    expiresAt: 600_000,
  });

  assert.ok(pendingActivation, JSON.stringify(deploymentEvents));
  assert.equal(scenarioDownloadCount, 1);
  const installedBundleDir = path.join(
    deploymentRoot,
    "scenarios",
    "demo-automation",
    "v1.2.0",
  );
  assert.equal(
    fs.existsSync(path.join(installedBundleDir, "scenario-manifest.json")),
    true,
  );

  // 验证落盘的环境配置已剥离临时预签名 artifactUrl！
  const persistedEnvText = fs.readFileSync(
    pendingActivation.environmentConfigPath,
    "utf8",
  );
  assert.equal(
    persistedEnvText.includes("ephemeral123"),
    false,
    "ephemeral presigned artifactUrl must never be persisted to disk",
  );
  const persistedEnvJson = JSON.parse(persistedEnvText) as {
    scenarioBundles: Array<Record<string, unknown>>;
  };
  assert.deepEqual(persistedEnvJson.scenarioBundles, [
    {
      bundleId: "demo-automation",
      bundleVersion: "v1.2.0",
      artifactSha256: scenarioArtifact.digest,
      artifactSize: scenarioArtifact.body.byteLength,
      artifactKey: "scenarios/demo-automation/v1.2.0.tar.gz",
    },
  ]);

  // 3. 幂等缓存命中：第二次部署修订不带 scenario artifactUrl，直接复用已校验的缓存目录且零下载。
  let cachedActivation: PendingActivation | null = null;
  const cachedManager = new DeploymentManager({
    deviceId: "phone-001",
    rootDirectory: deploymentRoot,
    now: () => 12_000,
    fetchArtifact: async () => {
      throw new Error("cached release and scenario bundle must not re-download");
    },
    hooks: {
      blockTaskIntake: () => undefined,
      unblockTaskIntake: () => undefined,
      cancelQueuedTasks: () => undefined,
      isTaskExecutorIdle: () => true,
      forceStopActiveTask: async () => true,
      publishEvent: async () => undefined,
      activate: async (pending) => {
        cachedActivation = pending;
      },
    },
  });
  await cachedManager.handle({
    protocolVersion: 1,
    deploymentId: "22222222-3333-4444-8555-666666666666",
    deviceId: "phone-001",
    release: {
      version: "v2.2.0",
      artifactUrl: "https://storage.example.test/releases/client-v2.2.0.tar.gz",
      artifactSha256: clientRelease.digest,
      artifactSize: clientRelease.body.byteLength,
    },
    environment: {
      name: "production",
      revision: 2,
      config: {
        scenarioBundles: [
          {
            bundleId: "demo-automation",
            bundleVersion: "v1.2.0",
            artifactSha256: scenarioArtifact.digest,
            artifactSize: scenarioArtifact.body.byteLength,
          },
        ],
      },
      requiredSecretKeys: [],
    },
    activationMode: "GRACEFUL",
    drainTimeoutMs: 60_000,
    createdAt: 10_000,
    expiresAt: 600_000,
  });
  assert.ok(cachedActivation);
  assert.equal(cachedActivation.environmentRevision, 2);

  // 4. 恶意归档（路径穿越）与内部文件 SHA-256 篡改均必须在 staging 阶段失败阻断。
  const traversalTar = createPathTraversalTarGz();
  const corruptBundle = createScenarioBundleArtifact(temporaryRoot, {
    corruptFileDigest: true,
  });
  for (const [caseName, badArtifact, expectedCode] of [
    ["traversal", traversalTar, "ARCHIVE_PATH_UNSAFE"],
    ["corrupt-file", corruptBundle, "SCENARIO_FILE_DIGEST_MISMATCH"],
  ] as const) {
    const failedEvents: Array<{ phase: string; code: string }> = [];
    const isolatedRoot = path.join(temporaryRoot, `bad-${caseName}`);
    const badManager = new DeploymentManager({
      deviceId: "phone-001",
      rootDirectory: isolatedRoot,
      now: () => 15_000,
      fetchArtifact: async (input) => {
        const url = String(input);
        if (url.includes("client-v2.2.0.tar.gz")) {
          return new Response(clientRelease.body, { status: 200 });
        }
        return new Response(badArtifact.body, { status: 200 });
      },
      hooks: {
        blockTaskIntake: () => undefined,
        unblockTaskIntake: () => undefined,
        cancelQueuedTasks: () => undefined,
        isTaskExecutorIdle: () => true,
        forceStopActiveTask: async () => true,
        publishEvent: async (event) => {
          failedEvents.push({ phase: event.phase, code: event.code });
        },
        activate: async () =>
          assert.fail(`unsafe scenario bundle (${caseName}) must not activate`),
      },
    });
    await badManager.handle({
      protocolVersion: 1,
      deploymentId: "33333333-4444-4555-8666-777777777777",
      deviceId: "phone-001",
      release: {
        version: "v2.2.0",
        artifactUrl:
          "https://storage.example.test/releases/client-v2.2.0.tar.gz",
        artifactSha256: clientRelease.digest,
        artifactSize: clientRelease.body.byteLength,
      },
      environment: {
        name: "staging",
        revision: 1,
        config: {
          scenarioBundles: [
            {
              bundleId: "demo-automation",
              bundleVersion: "v1.2.0",
              artifactSha256: badArtifact.digest,
              artifactSize: badArtifact.body.byteLength,
              artifactUrl:
                "https://storage.example.test/scenarios/bad-bundle.tar.gz",
            },
          ],
        },
        requiredSecretKeys: [],
      },
      activationMode: "GRACEFUL",
      drainTimeoutMs: 60_000,
      createdAt: 10_000,
      expiresAt: 600_000,
    });
    assert.equal(failedEvents.at(-1)?.phase, "FAILED");
    assert.equal(failedEvents.at(-1)?.code, expectedCode);
  }

  // 5. 动态加载已安装的场景包，验证 task-registry 合并、`autojs` 读取、Schema + validateParams 校验及 `client` 执行。
  process.env.AUTOJS6_CONFIG_PATH = pendingActivation.environmentConfigPath;
  const { config, rawConfig } = loadConfig();
  assert.equal(config.scenarioBundles.length, 1);

  const activated = await activateScenarioBundles({
    deploymentRoot,
    references: config.scenarioBundles,
  });
  assert.equal(activated.length, 1);
  assert.equal(getRegisteredScript("demo.ui.observe")?.scenario, undefined);
  const binding = getRegisteredScript("demo.workflow.execute")?.scenario;
  assert.deepEqual(binding, {
    bundleId: "demo-automation", bundleVersion: "v1.2.0", artifactSha256: scenarioArtifact.digest,
  });
  const remote = parseDeviceTaskRequest({
    protocolVersion: 2, taskId: "sc_" + crypto.randomUUID(), traceId: crypto.randomUUID(),
    deviceId: "phone-001", scriptId: "demo.workflow.execute", scriptVersion: 1, scenario: binding,
    params: { mode: "preview" }, timeoutMs: 45_000, createdAt: 1_000, expiresAt: 46_000,
    priority: "LOW", preemptRunning: false,
  });
  assert.equal(claimScenarioTask(deploymentRoot, remote, 2_000), true);
  assert.equal(claimScenarioTask(deploymentRoot, remote, 3_000), false);
  const installedManifest = path.join(installedBundleDir, "scenario-manifest.json");
  const originalManifest = fs.readFileSync(installedManifest);
  fs.appendFileSync(installedManifest, " ");
  await assert.rejects(
    activateScenarioBundles({ deploymentRoot, references: config.scenarioBundles }),
    { code: "SCENARIO_IMMUTABILITY_VIOLATION" },
  );
  fs.writeFileSync(installedManifest, originalManifest);
  assert.deepEqual(getRegisteredScript("demo.workflow.execute")?.scenario, binding);

  const trustedScripts = listRegisteredScripts()
    .filter(({ scriptId }) => config.security.allowedScriptIds.includes(scriptId))
    .map(({ scriptId, version }) => ({ scriptId, version }));
  assert.deepEqual(trustedScripts, [
    { scriptId: "device.apps.list", version: 1 },
    { scriptId: "device.screen.lock", version: 1 },
    { scriptId: "device.network.routing.apply", version: 1 },
    { scriptId: "device.network.routing.disable", version: 1 },
    { scriptId: "demo.ui.observe", version: 2 },
    { scriptId: "demo.workflow.execute", version: 1 },
  ]);

  const observeDef = getRegisteredScript("demo.ui.observe");
  assert.ok(observeDef);
  assert.equal(observeDef.kind, "autojs");
  assert.equal(observeDef.source, "scenario");
  assert.match(readRegisteredScript(observeDef), /observed: params\.target/);

  assert.equal(
    validateRegisteredTaskParams("demo.ui.observe", { target: "home-tab" }),
    null,
  );
  assert.match(
    validateRegisteredTaskParams("demo.ui.observe", {}) || "",
    /params\.target is required/,
  );
  assert.match(
    validateRegisteredTaskParams("demo.ui.observe", {
      target: "ok",
      extra: 1,
    }) || "",
    /params\.extra is not allowed/,
  );

  // `kind: "client"` 同时执行 JSON Schema 与模块自定义 `validateParams`。
  assert.equal(
    validateRegisteredTaskParams(
      "demo.workflow.execute",
      { mode: "preview", stepName: "scan" },
      30_000,
    ),
    null,
  );
  assert.match(
    validateRegisteredTaskParams(
      "demo.workflow.execute",
      { mode: "invalid-enum" },
      30_000,
    ) || "",
    /enum/,
  );
  assert.match(
    validateRegisteredTaskParams(
      "demo.workflow.execute",
      { mode: "forbidden" },
      30_000,
    ) || "",
    /rejected by custom validateParams/,
  );
  assert.match(
    validateRegisteredTaskParams(
      "demo.workflow.execute",
      { mode: "preview" },
      2_000,
    ) || "",
    /at least 5000ms/,
  );

  const checkpoints: Array<Readonly<Record<string, unknown>>> = [];
  const subAutoJsRuns: ScenarioAutoJsRunOptions[] = [];
  const stateDir = path.join(temporaryRoot, "state-prod");
  const sharedStateDir = path.join(temporaryRoot, "state-shared");

  const executionResult = await executeActiveScenarioClientTask(
    "demo.workflow.execute",
    {
      taskId: "task_scenario_0001",
      deviceId: "phone-001",
      scriptId: "demo.workflow.execute",
      traceId: "trace_scenario_0001",
      params: { mode: "commit", stepName: "verify-cart" },
      timeoutMs: 45_000,
      stateDirectory: stateDir,
      sharedStateDirectory: sharedStateDir,
      bundleDirectory: installedBundleDir,
      config: rawConfig,
      reportCheckpoint: (cp) => {
        checkpoints.push(cp);
      },
      runAutoJsScript: async (opts) => {
        const normalized =
          typeof opts === "string" ? { entryFile: opts } : opts;
        subAutoJsRuns.push(normalized);
        return {
          status: "SUCCESS",
          code: "OK",
          message: "sub step done",
          data: { executedEntry: normalized.entryFile, params: normalized.params },
        };
      },
    },
  );

  assert.equal(executionResult.status, "SUCCESS");
  assert.equal(executionResult.code, "WORKFLOW_OK");
  assert.equal(checkpoints.length, 2);
  assert.equal(checkpoints[0]?.phase, "PREPARING");
  assert.equal(checkpoints[1]?.phase, "COMMITTING");
  assert.equal(subAutoJsRuns.length, 1);
  assert.equal(subAutoJsRuns[0]?.entryFile, "scripts/sub_step.js");
  assert.deepEqual(executionResult.data, {
    taskId: "task_scenario_0001",
    deviceId: "phone-001",
    scriptId: "demo.workflow.execute",
    traceId: "trace_scenario_0001",
    timeoutMs: 45_000,
    hasBundleManifest: true,
    sharedDirExists: true,
    legacyTenant: "tenant-alpha",
    subData: {
      executedEntry: "scripts/sub_step.js",
      params: { stepName: "verify-cart" },
    },
  });
  assert.equal(
    fs.existsSync(path.join(stateDir, "scenario-marker.json")),
    true,
  );

  clearActiveScenarioBundles();
  assert.equal(getRegisteredScript("demo.workflow.execute"), undefined);
} finally {
  clearActiveScenarioBundles();
  if (previousConfigPath === undefined) delete process.env.AUTOJS6_CONFIG_PATH;
  else process.env.AUTOJS6_CONFIG_PATH = previousConfigPath;
  fs.rmSync(temporaryRoot, { recursive: true, force: true });
}

console.log("scenario bundle loader and deployment staging tests passed");
