import assert from "node:assert/strict";
import vm from "node:vm";

import { DEFAULT_CONFIG } from "../src/config.js";
import {
  getRegisteredScript,
  listRegisteredScripts,
  readRegisteredScript,
  validateRegisteredTaskParams,
} from "../src/task-registry.js";

/**
 * 在隔离沙箱中模拟 AutoJS6 运行 `device_screen_lock.js`。
 *
 * @param params 注入 `__AUTOJS_TASK_PARAMS__` 的参数字面量。
 * @param globals 注入沙箱的模拟 AutoJS6 全局对象。
 * @returns 脚本输出的 `taskMessage` 与解析后的 `taskResult`。
 */
function runScreenLockScript(
  params: unknown,
  globals: Record<string, unknown>,
): { message: string; data: unknown } {
  const definition = getRegisteredScript("device.screen.lock");
  assert.ok(definition, "device.screen.lock must be registered");
  const rawBody = readRegisteredScript(definition);
  const executableBody = rawBody.replace(
    "__AUTOJS_TASK_PARAMS__",
    JSON.stringify(params),
  );
  const sandbox: Record<string, unknown> = {
    taskResult: "",
    taskMessage: "",
    ...globals,
  };
  sandbox.global = globals.global ?? sandbox;
  vm.runInNewContext(executableBody, sandbox);
  return {
    message: String(sandbox.taskMessage),
    data: JSON.parse(String(sandbox.taskResult)),
  };
}

const definition = getRegisteredScript("device.screen.lock");
assert.ok(definition);
assert.equal(definition.kind, "autojs");
assert.equal(definition.fileName, "device_screen_lock.js");
assert.equal(definition.version, 1);
assert.equal(definition.defaultTimeoutMs, 15_000);
assert.equal(definition.maxTimeoutMs, 30_000);
assert.equal(
  listRegisteredScripts().some((item) => item.scriptId === "device.screen.lock"),
  true,
);
assert.equal(
  DEFAULT_CONFIG.security.allowedScriptIds.includes("device.screen.lock"),
  true,
);

assert.equal(validateRegisteredTaskParams("device.screen.lock", {}), null);
assert.match(
  validateRegisteredTaskParams("device.screen.lock", { force: true }) || "",
  /empty params object/,
);
assert.match(
  validateRegisteredTaskParams("device.screen.lock", { keyevent: 26 }) || "",
  /empty params object/,
);

// 1. 优先使用 AutoJS6 全局无障碍动作 GLOBAL_ACTION_LOCK_SCREEN = 8。
const actionsCalled: number[] = [];
const accessibilityResult = runScreenLockScript(
  {},
  {
    performGlobalAction: (action: number) => {
      actionsCalled.push(action);
      return true;
    },
    shell: () => {
      assert.fail("shell fallback must not run when accessibility lock succeeds");
    },
  },
);
assert.deepEqual(actionsCalled, [8]);
assert.deepEqual(accessibilityResult.data, {
  locked: true,
  method: "accessibility",
});

// 2. 支持通过 runtime.accessibilityBridge.getService().performGlobalAction(8) 锁屏。
const bridgeActions: number[] = [];
const runtimeBridgeResult = runScreenLockScript(
  {},
  {
    global: {},
    runtime: {
      accessibilityBridge: {
        getService: () => ({
          performGlobalAction: (action: number) => {
            bridgeActions.push(action);
            return true;
          },
        }),
      },
    },
  },
);
assert.deepEqual(bridgeActions, [8]);
assert.deepEqual(runtimeBridgeResult.data, {
  locked: true,
  method: "accessibility",
});

// 3. 无障碍不可用或返回 false 时回退 root shell `input keyevent 223`。
const shellCalls: Array<{ cmd: string; root: boolean }> = [];
const fallbackResult = runScreenLockScript(
  {},
  {
    performGlobalAction: () => false,
    shell: (cmd: string, root: boolean) => {
      shellCalls.push({ cmd, root });
      return { code: 0, result: "", error: "" };
    },
  },
);
assert.deepEqual(shellCalls, [{ cmd: "input keyevent 223", root: true }]);
assert.deepEqual(fallbackResult.data, {
  locked: true,
  method: "keyevent_sleep",
});

// 4. 脚本内部同样拒绝非空参数。
assert.throws(
  () =>
    runScreenLockScript(
      { unexpected: "value" },
      { performGlobalAction: () => true },
    ),
  /empty params object/,
);

// 5. 无障碍与 shell 均失败时明确抛错。
assert.throws(
  () =>
    runScreenLockScript(
      {},
      {
        performGlobalAction: () => false,
        shell: () => ({ code: 1, error: "su denied" }),
      },
    ),
  /KEYEVENT_SLEEP_FAILED/,
);

console.log("device.screen.lock tests passed");
