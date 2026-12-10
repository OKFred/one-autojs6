import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { PassThrough } from "node:stream";
import { mock } from "node:test";
import vm from "node:vm";
import ts from "typescript";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import {
  isIphOrderPreflightParams,
  parseIphReadyCount,
  runIphOrderPreflight,
} from "../src/iph-order-preflight.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { getRegisteredScript, validateRegisteredTaskParams } from "../src/task-registry.js";

const TERMUX_FILES = "/data/data/com.termux/files";
const WRAPPER = `${TERMUX_FILES}/home/.local/bin/iph`;
const PRIVATE = "private-device-address-and-secret-must-not-escape";
type Dependencies = NonNullable<Parameters<typeof runIphOrderPreflight>[1]>;

/**
 * Construct a fake filesystem stat without touching phone files.
 * @param directory Whether this is a directory.
 * @returns A safe Termux-owned file or directory stat.
 */
function stat(directory: boolean): fs.Stats {
  return { uid: 10234, gid: 10234, mode: 0o755,
    isDirectory: () => directory, isFile: () => !directory,
    isSymbolicLink: () => false } as fs.Stats;
}

/**
 * Simulate a wrapper process without invoking a shell, MQTT or an iPhone.
 * @param mode Process outcome to simulate.
 * @param stdout Synthetic output, allowed to contain redaction test markers.
 * @returns Local dependency seams and observations for assertions.
 */
function fixture(mode = "ok", stdout = '{"ok":true,"devices":[{"ready":true},{"ready":false}]}') {
  const calls: Array<{ file: string; argv: readonly string[]; options: SpawnOptions }> = [];
  const kills: Array<{ pid: number; signal: unknown }> = [];
  const child = Object.assign(new EventEmitter(), {
    pid: 12345,
    stdout: new PassThrough(),
    kill: () => { queueMicrotask(() => child.emit("close", null)); return true; },
  });
  const dependencies: Dependencies = {
    platform: "android", nodeVersion: "v22.12.0",
    execPath: `${TERMUX_FILES}/usr/bin/node`, uid: 0,
    lstat: (filePath) => stat(filePath !== WRAPPER),
    spawn: ((file: string, argv: string[], options: SpawnOptions) => {
      calls.push({ file, argv, options });
      if (mode === "throw") throw new Error(PRIVATE);
      queueMicrotask(() => {
        if (mode === "error") {
          child.emit("error", new Error(PRIVATE));
          child.emit("close", -1);
          return;
        }
        child.emit("spawn");
        if (mode === "timeout") return;
        child.stdout.write(stdout);
        if (mode !== "overflow") child.emit("close", mode === "exit" ? 1 : 0);
      });
      return child as unknown as ChildProcess;
    }) as Dependencies["spawn"],
    kill: (pid, signal) => {
      kills.push({ pid, signal });
      setTimeout(() => child.emit("close", null), 5);
      return true;
    },
  };
  return { dependencies, calls, kills };
}

assert.equal(isIphOrderPreflightParams({}), true);
for (const params of [null, [], "devices", false, { command: "id" },
  { path: "/system/bin/sh" }, { url: "https://example.test" },
  { env: { HOME: "/" } }, { timeoutMs: 1 }, Object.create({ inherited: true })]) {
  assert.equal(isIphOrderPreflightParams(params), false);
}
assert.equal(validateRegisteredTaskParams("iph-order.preflight", {}), null);
assert.match(validateRegisteredTaskParams("iph-order.preflight", { argv: ["tap"] })!, /empty params/);
assert.deepEqual(getRegisteredScript("iph-order.preflight"), {
  scriptId: "iph-order.preflight", kind: "client", version: 1,
  defaultTimeoutMs: 30_000, maxTimeoutMs: 30_000,
});
assert.equal(DEFAULT_CONFIG.security.allowedScriptIds.includes("iph-order.preflight"), false);

assert.equal(parseIphReadyCount('{"ok":true,"devices":[]}'), 0);
assert.equal(parseIphReadyCount('{"ok":true,"devices":[{"ready":false}]}'), 0);
for (const output of ["not json", "null", "[]", '{"devices":[]}',
  '{"ok":false,"devices":[{"ready":true}]}', '{"ok":true,"devices":[{}]}',
  '{"ok":true,"devices":[{"ready":"true"}]}',
  '{"ok":true,"devices":[],"discovery_error":"offline"}',
  JSON.stringify({ ok: true, devices: Array(129).fill({ ready: true }) }),
  " ".repeat(256 * 1024 + 1)]) {
  assert.equal(parseIphReadyCount(output), null);
}

const success = fixture("ok", JSON.stringify({ ok: true, devices: [
  { ready: true, udid: PRIVATE, address: PRIVATE }, { ready: false, name: PRIVATE },
] }));
const successResult = await runIphOrderPreflight(30_000, success.dependencies);
assert.deepEqual(successResult, {
  status: "SUCCESS", code: "OK", message: "iPhone preflight: OK",
  data: { nodeVersion: "v22.12.0", nodeSupported: true, wrapperStatus: "executable", readyCount: 1 },
});
assert.equal(JSON.stringify(successResult).includes(PRIVATE), false);
assert.equal(success.calls.length, 1);
assert.deepEqual(success.calls[0], {
  file: WRAPPER, argv: ["devices"], options: {
    shell: false, detached: true, cwd: `${TERMUX_FILES}/home`, uid: 10234, gid: 10234,
    stdio: ["ignore", "pipe", "ignore"], env: {
      HOME: `${TERMUX_FILES}/home`, PREFIX: `${TERMUX_FILES}/usr`,
      PATH: `${TERMUX_FILES}/usr/bin:/system/bin`, TMPDIR: `${TERMUX_FILES}/usr/tmp`, LANG: "C.UTF-8",
    },
  },
});

for (const mode of ["throw", "error", "exit"]) {
  const probe = fixture(mode);
  const result = await runIphOrderPreflight(30_000, probe.dependencies);
  assert.equal(result.code, "IPH_EXEC_FAILED");
  assert.equal(result.data.readyCount, null);
  assert.equal(JSON.stringify(result).includes(PRIVATE), false);
}
for (const [stdout, code, count] of [
  ['{"ok":true,"devices":[]}', "IPH_NO_READY_DEVICE", 0],
  [PRIVATE, "IPH_INVALID_OUTPUT", null],
] as const) {
  const result = await runIphOrderPreflight(30_000, fixture("ok", stdout).dependencies);
  assert.equal(result.status, "FAILURE");
  assert.equal(result.code, code);
  assert.equal(result.data.readyCount, count);
}

const overflow = fixture("overflow", PRIVATE.repeat(6000));
assert.equal((await runIphOrderPreflight(30_000, overflow.dependencies)).code, "IPH_OUTPUT_TOO_LARGE");
assert.deepEqual(overflow.kills, [{ pid: -12345, signal: "SIGKILL" }]);
const timeout = fixture("timeout");
const timeoutResult = await runIphOrderPreflight(20, timeout.dependencies);
assert.equal(timeoutResult.status, "TIMEOUT");
assert.equal(timeoutResult.code, "IPH_PREFLIGHT_TIMEOUT");
assert.deepEqual(timeout.kills, [{ pid: -12345, signal: "SIGKILL" }]);

const realSetTimeout = globalThis.setTimeout;
const scheduledDelays: number[] = [];
const timerMock = mock.method(globalThis, "setTimeout", ((callback: (...args: unknown[]) => void, delay: number, ...args: unknown[]) => {
  scheduledDelays.push(delay);
  return realSetTimeout(callback, Math.min(delay, 5), ...args);
}) as typeof setTimeout);
try {
  const longBudget = fixture("timeout");
  assert.equal((await runIphOrderPreflight(900_000, longBudget.dependencies)).status, "TIMEOUT");
  assert.ok(scheduledDelays[0] > 0 && scheduledDelays[0] <= 10_000);
  assert.deepEqual(longBudget.kills, [{ pid: -12345, signal: "SIGKILL" }]);
} finally {
  timerMock.mock.restore();
}

for (const budget of [0, -1, NaN, Infinity]) {
  const probe = fixture();
  assert.equal((await runIphOrderPreflight(budget, probe.dependencies)).status, "TIMEOUT");
  assert.equal(probe.calls.length, 0);
}
for (const [patch, code] of [
  [{ platform: "win32" }, "IPH_UNSUPPORTED_HOST"],
  [{ execPath: "/usr/bin/node" }, "IPH_UNSUPPORTED_HOST"],
  [{ nodeVersion: "v20.19.0" }, "IPH_NODE_VERSION_UNSUPPORTED"],
  [{ nodeVersion: PRIVATE }, "IPH_NODE_VERSION_UNSUPPORTED"],
  [{ uid: 9999 }, "IPH_UNSAFE_INSTALLATION"],
] as const) {
  const probe = fixture();
  Object.assign(probe.dependencies, patch);
  const result = await runIphOrderPreflight(30_000, probe.dependencies);
  assert.equal(result.code, code);
  assert.equal(probe.calls.length, 0);
  assert.equal(JSON.stringify(result).includes(PRIVATE), false);
}
for (const [filePath, patch] of [
  [WRAPPER, { mode: 0o777 }], [WRAPPER, { uid: 9999 }],
  [WRAPPER, { mode: 0o4755 }], [WRAPPER, { isSymbolicLink: () => true }],
  [`${TERMUX_FILES}/home/.local/bin`, { mode: 0o777 }],
  [TERMUX_FILES, { uid: 0 }],
] as const) {
  const probe = fixture();
  probe.dependencies.lstat = (file) => Object.assign(stat(file !== WRAPPER), file === filePath ? patch : {});
  assert.equal((await runIphOrderPreflight(30_000, probe.dependencies)).code, "IPH_UNSAFE_INSTALLATION");
  assert.equal(probe.calls.length, 0);
}
const notExecutable = fixture();
notExecutable.dependencies.lstat = (file) => Object.assign(stat(file !== WRAPPER), file === WRAPPER ? { mode: 0o644 } : {});
assert.equal((await runIphOrderPreflight(30_000, notExecutable.dependencies)).code, "IPH_NOT_EXECUTABLE");
const missing = fixture();
missing.dependencies.lstat = () => { throw Object.assign(new Error(PRIVATE), { code: "ENOENT" }); };
const missingResult = await runIphOrderPreflight(30_000, missing.dependencies);
assert.equal(missingResult.code, "IPH_NOT_INSTALLED");
assert.equal(missingResult.data.wrapperStatus, "missing");
assert.equal(JSON.stringify(missingResult).includes(PRIVATE), false);

// Exercise the real dispatch branch without starting the client or its connections.
const source = fs.readFileSync(new URL("../src/client.ts", import.meta.url), "utf8");
const executeStart = source.indexOf("async function executeTask(");
const executeEnd = source.indexOf("/** 串行执行队列中的下一项任务。 */", executeStart);
assert.ok(executeStart >= 0 && executeEnd > executeStart);
const executeCode = ts.transpileModule(source.slice(executeStart, executeEnd), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
}).outputText;
for (const scenario of ["success", "exception", "disabled", "invalid"]) {
  const request = { taskId: "test_preflight", scriptId: "iph-order.preflight", scriptVersion: 1,
    params: scenario === "invalid" ? { path: "/system/bin/sh" } : {},
    timeoutMs: 30_000, expiresAt: Date.now() + 30_000 };
  const queuedTaskIds = new Set([request.taskId]);
  const results: unknown[][] = [];
  const rejections: unknown[][] = [];
  let called = 0;
  let cleared = 0;
  let scheduled = 0;
  const context = vm.createContext({
    Date, Buffer, getRegisteredScript, validateRegisteredTaskParams, queuedTaskIds,
    config: { security: { allowedScriptIds: scenario === "disabled" ? [] : [request.scriptId], maxParamsBytes: 32768 }, tasks: { maxTimeoutMs: 900000 } },
    runIphOrderPreflight: async (budget: number) => {
      called += 1;
      assert.ok(budget > 0 && budget <= 30000);
      if (scenario === "exception") throw new Error(PRIVATE);
      return successResult;
    },
    networkRoutingManager: { disable: () => { throw new Error("must not route preflight to network disable"); } },
    publishTaskResult: (...args: unknown[]) => results.push(args),
    rejectQueuedTask: (...args: unknown[]) => rejections.push(args),
    clearTaskStarting: (taskId: string) => { assert.equal(taskId, request.taskId); cleared += 1; },
    processNextTask: () => undefined,
    setTimeout: () => { scheduled += 1; },
  });
  vm.runInContext(executeCode, context);
  await context.executeTask(request, Date.now());
  if (scenario === "disabled" || scenario === "invalid") {
    assert.equal(called, 0);
    assert.equal(rejections.length, 1);
    assert.equal(rejections[0][1], scenario === "disabled" ? "SCRIPT_NOT_ALLOWED" : "INVALID_PARAMS");
  } else {
    assert.equal(called, 1);
    assert.equal(results.length, 1);
    assert.equal(results[0][2], scenario === "success" ? "SUCCESS" : "FAILURE");
    assert.equal(results[0][3], scenario === "success" ? "OK" : "IPH_PREFLIGHT_FAILED");
    assert.equal(JSON.stringify(results).includes(PRIVATE), false);
    assert.equal(queuedTaskIds.size, 0);
    assert.equal(cleared, 1);
    assert.equal(scheduled, 1);
  }
}

console.log("iph-order preflight tests passed (mock runtime only)");
