import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import {
  AUTOJS_ACCESSIBILITY_SERVICE,
  AUTOJS_PACKAGE_NAME,
  buildAutoJsEngineStopScript,
  buildWrappedAutoJsScript,
  isCommittedCheckpoint,
  parseAutoJsEngineStopResult,
  parseAutoJsResultFile,
  shellQuote,
  type AutoJsPrepareTaskOptions,
  type AutoJsRunnerPort,
  type AutoJsSubScriptInvokeOptions,
  type AutoJsTaskHandle,
  type ImeRecoveryPort,
  type RootCommandPort,
} from "./autojs-engine.js";
import { isRecord } from "./protocol.js";
import {
  readScenarioBundleTextFile,
  type ScenarioAutoJsRunOptions,
  type ScenarioScriptExecutionResult,
} from "./scenario-bundle-loader.js";
import { canUsePackageFallback } from "./task-state.js";

export {
  AUTOJS_ACCESSIBILITY_SERVICE,
  AUTOJS_PACKAGE_NAME,
  buildWrappedAutoJsScript,
  parseAutoJsResultFile,
  shellQuote,
  type AutoJsPrepareTaskOptions,
  type AutoJsRunnerPort,
  type AutoJsSubScriptInvokeOptions,
  type AutoJsTaskHandle,
  type ImeRecoveryPort,
  type RootCommandPort,
};

/** `AutoJsRunner` 构造配置。 */
export interface AutoJsRunnerOptions {
  stagingDirectory: string;
  tempScriptDirectory: string;
  resultPollIntervalMs: number;
  rootPort?: RootCommandPort;
  imePort: ImeRecoveryPort;
  onForceTerminated?: () => void;
  onFatalImeError?: (error: unknown) => void;
}

interface RunFilePaths {
  localPath: string;
  targetPath: string;
  resultPath: string;
  checkpointPath: string;
  checkpointAckPath: string;
  engineStopScriptPath: string;
  engineStopResultPath: string;
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** 创建基于 Android `su -c` 的生产级 Root 命令端口。 */
export function createSuRootCommandPort(): RootCommandPort {
  return {
    runRoot: (command) =>
      new Promise((resolve, reject) => {
        execFile("su", ["-c", command], (error) => (error ? reject(error) : resolve()));
      }),
    readRoot: (command) =>
      new Promise((resolve, reject) => {
        execFile("su", ["-c", command], { encoding: "utf8", maxBuffer: 1024 * 1024 }, (error, stdout) =>
          error ? reject(error) : resolve(String(stdout)),
        );
      }),
  };
}

/** AutoJS6 脚本拉起、超时守护、定向引擎停止、无障碍恢复与输入法恢复管理器。 */
export class AutoJsRunner implements AutoJsRunnerPort {
  private readonly stagingDirectory: string;
  private readonly tempScriptDirectory: string;
  private readonly resultPollIntervalMs: number;
  private readonly rootPort: RootCommandPort;
  private readonly imePort: ImeRecoveryPort;
  private readonly forceTerminatedHook?: () => void;
  private readonly onFatalImeError: (error: unknown) => void;
  private subScriptSequence = 0;

  constructor(options: AutoJsRunnerOptions) {
    this.stagingDirectory = options.stagingDirectory;
    this.tempScriptDirectory = options.tempScriptDirectory;
    this.resultPollIntervalMs = options.resultPollIntervalMs;
    this.rootPort = options.rootPort ?? createSuRootCommandPort();
    this.imePort = options.imePort;
    this.forceTerminatedHook = options.onForceTerminated;
    this.onFatalImeError =
      options.onFatalImeError ??
      ((error) => {
        console.error("[IME] Input method restore failed; restarting client before another task", error);
        setTimeout(() => process.exit(1), 250);
      });
  }

  onForceTerminated(): void {
    this.forceTerminatedHook?.();
  }

  /** 确保 AutoJS6 无障碍服务组件已写入系统设置且处于启用状态。 */
  async ensureAccessibilityService(): Promise<void> {
    const raw = (await this.rootPort.readRoot("settings get secure enabled_accessibility_services")).trim();
    const current = raw && raw !== "null" ? raw : "";
    const components = current ? current.split(":").filter(Boolean) : [];
    if (components.some((c) => !/^[A-Za-z0-9._]+\/[A-Za-z0-9._]+$/.test(c))) {
      throw new Error("AUTOJS_ACCESSIBILITY_SETTINGS_INVALID");
    }
    if (!components.includes(AUTOJS_ACCESSIBILITY_SERVICE)) {
      const next = [...components, AUTOJS_ACCESSIBILITY_SERVICE].join(":");
      await this.rootPort.runRoot(`settings put secure enabled_accessibility_services ${shellQuote(next)}`);
    }
    const enabled = (await this.rootPort.readRoot("settings get secure accessibility_enabled")).trim();
    if (enabled !== "1") {
      await this.rootPort.runRoot("settings put secure accessibility_enabled 1");
    }
  }

  /** 通过独立控制脚本精确定位并停止目标脚本路径对应的单个引擎。 */
  async stopEngineByPath(
    targetScriptPath: string,
    engineStopScriptPath: string,
    engineStopResultPath: string,
    runId: string,
  ): Promise<boolean> {
    const localStopPath = path.join(this.stagingDirectory, `local_autojs_stop_${runId}.js`);
    fs.writeFileSync(localStopPath, buildAutoJsEngineStopScript(targetScriptPath, engineStopResultPath), "utf8");
    try {
      await this.ensureAccessibilityService();
      await this.rootPort.runRoot(
        `rm -f ${shellQuote(engineStopResultPath)} && cp ${shellQuote(localStopPath)} ${shellQuote(engineStopScriptPath)} && chmod 600 ${shellQuote(engineStopScriptPath)} && rm -f ${shellQuote(localStopPath)} && am start -n ${AUTOJS_PACKAGE_NAME}/org.autojs.autojs.external.open.RunIntentActivity -d file://${engineStopScriptPath} -t text/javascript`,
      );
      for (let attempt = 0; attempt < 25; attempt += 1) {
        if (fs.existsSync(engineStopResultPath)) {
          const result = parseAutoJsEngineStopResult(fs.readFileSync(engineStopResultPath, "utf8"));
          return result.stopped && result.matchedEngines === 1;
        }
        await delay(200);
      }
      return false;
    } finally {
      fs.rmSync(localStopPath, { force: true });
    }
  }

  private buildRunPaths(runId: string): RunFilePaths {
    return {
      localPath: path.join(this.stagingDirectory, `local_autojs_task_${runId}.js`),
      targetPath: path.join(this.tempScriptDirectory, `autojs_task_${runId}.js`),
      resultPath: path.join(this.tempScriptDirectory, `autojs_res_${runId}.json`),
      checkpointPath: path.join(this.tempScriptDirectory, `autojs_checkpoint_${runId}.json`),
      checkpointAckPath: path.join(this.tempScriptDirectory, `autojs_checkpoint_${runId}.ack`),
      engineStopScriptPath: path.join(this.tempScriptDirectory, `autojs_stop_${runId}.js`),
      engineStopResultPath: path.join(this.tempScriptDirectory, `autojs_stop_${runId}.json`),
    };
  }

  private async stageWrappedScript(
    paths: RunFilePaths,
    taskId: string,
    scriptId: string,
    params: Readonly<Record<string, unknown>>,
    scriptBody: string,
    deadlineAt: number,
  ): Promise<void> {
    await this.ensureAccessibilityService();
    const wrapped = buildWrappedAutoJsScript(
      taskId, scriptId, params, scriptBody, paths.resultPath, paths.checkpointPath, paths.checkpointAckPath, deadlineAt,
    );
    fs.writeFileSync(paths.localPath, wrapped, "utf8");
    await this.rootPort.runRoot(
      `rm -f ${shellQuote(paths.resultPath)} ${shellQuote(paths.checkpointPath)} ${shellQuote(paths.checkpointAckPath)} && cp ${shellQuote(paths.localPath)} ${shellQuote(paths.targetPath)} && chmod 600 ${shellQuote(paths.targetPath)} && rm -f ${shellQuote(paths.localPath)}`,
    );
  }

  /** 准备包装脚本、结果轮询与超时定时器，返回待拉起的任务句柄。 */
  async prepareTask(options: AutoJsPrepareTaskOptions): Promise<AutoJsTaskHandle> {
    const paths = this.buildRunPaths(options.request.taskId);
    await this.stageWrappedScript(
      paths, options.request.taskId, options.request.scriptId, options.request.params, options.scriptBody, options.deadlineAt,
    );

    let launched = false;
    let settled = false;
    let sideEffectCommitted = false;
    let checkpointPhase = "";
    let checkpointPolling = false;
    let firstResultSeenAt = 0;
    let timeoutTimer: NodeJS.Timeout | null = null;
    let cleanupPromise: Promise<void> | null = null;

    const pollInterval = setInterval(async () => {
      if (options.getActiveTaskId() === options.request.taskId && fs.existsSync(paths.checkpointPath) && !checkpointPolling) {
        checkpointPolling = true;
        try {
          const cp: unknown = JSON.parse(fs.readFileSync(paths.checkpointPath, "utf8"));
          if (isRecord(cp) && typeof cp.phase === "string") {
            if (isCommittedCheckpoint(cp)) sideEffectCommitted = true;
            if (checkpointPhase !== cp.phase) {
              fs.writeFileSync(paths.checkpointAckPath, cp.phase, "utf8");
              checkpointPhase = cp.phase;
            }
          }
        } catch (error) {
          console.warn("[TASK] Ignored malformed task checkpoint", error);
        } finally {
          checkpointPolling = false;
        }
      }
      if (settled || cleanupPromise || !fs.existsSync(paths.resultPath)) return;
      if (!firstResultSeenAt) firstResultSeenAt = Date.now();
      try {
        const result = parseAutoJsResultFile(fs.readFileSync(paths.resultPath, "utf8"));
        settled = true;
        await options.onResult(result);
      } catch (error) {
        if (Date.now() - firstResultSeenAt < 3000) return;
        settled = true;
        await options.onResult({
          status: "FAILURE",
          code: "RESULT_PARSE_FAILED",
          message: error instanceof Error ? error.message : String(error),
          data: null,
        });
      }
    }, this.resultPollIntervalMs);

    const handle: AutoJsTaskHandle = {
      request: options.request,
      enqueuedAt: options.enqueuedAt,
      startedAt: options.startedAt,
      deadlineAt: options.deadlineAt,
      get launched() { return launched; },
      get sideEffectCommitted() { return sideEffectCommitted; },
      get checkpointPhase() { return checkpointPhase; },
      get isCleaningUp() { return cleanupPromise !== null; },
      pauseTimeout: () => {
        if (timeoutTimer) clearTimeout(timeoutTimer);
        timeoutTimer = null;
      },
      resumeTimeout: () => {
        if (timeoutTimer) clearTimeout(timeoutTimer);
        const scheduleAttempt = (waitMs: number) => {
          timeoutTimer = setTimeout(async () => {
            if (settled || options.getActiveTaskId() !== options.request.taskId) return;
            if (!(await handle.terminate(true, options.getActiveTaskId()))) {
              scheduleAttempt(1000);
              return;
            }
            if (settled || options.getActiveTaskId() !== options.request.taskId) return;
            settled = true;
            await options.onTimedOut(handle);
          }, waitMs);
        };
        scheduleAttempt(Math.max(1, options.deadlineAt - Date.now()));
      },
      launch: async () => {
        await this.rootPort.runRoot(
          `am start -n ${AUTOJS_PACKAGE_NAME}/org.autojs.autojs.external.open.RunIntentActivity -d file://${paths.targetPath} -t text/javascript`,
        );
        if (cleanupPromise) return false;
        launched = true;
        return true;
      },
      terminate: async (allowPackageFallback = true, currentActiveTaskId = options.getActiveTaskId()) => {
        try {
          if (await this.stopEngineByPath(paths.targetPath, paths.engineStopScriptPath, paths.engineStopResultPath, options.request.taskId)) {
            console.log(`[TASK] Stopped task engine ${options.request.taskId}`);
            return true;
          }
          console.warn(`[TASK] Target engine was not stopped ${options.request.taskId}`);
        } catch (error) {
          console.warn(`[TASK] Target engine stop failed ${options.request.taskId}`, error);
        }
        if (!canUsePackageFallback(allowPackageFallback, options.request.taskId, currentActiveTaskId, cleanupPromise !== null)) {
          console.warn(`[TASK] Refused package fallback without a current exact task binding ${options.request.taskId}`);
          return false;
        }
        try {
          await this.rootPort.runRoot(`am force-stop ${AUTOJS_PACKAGE_NAME}`);
          await delay(500);
          await this.ensureAccessibilityService();
          console.warn(`[TASK] AutoJS6 package fallback was required for ${options.request.taskId}`);
          return true;
        } catch (error) {
          console.error(`[TASK] Failed to terminate ${options.request.taskId}; queue remains blocked`, error);
          return false;
        }
      },
      cleanup: () => {
        if (cleanupPromise) return cleanupPromise;
        settled = true;
        handle.pauseTimeout();
        clearInterval(pollInterval);
        cleanupPromise = (async () => {
          if (this.imePort.hasPendingRecovery()) await this.imePort.restore();
          for (const filePath of [
            paths.targetPath, paths.resultPath, paths.checkpointPath,
            paths.checkpointAckPath, paths.engineStopScriptPath, paths.engineStopResultPath,
          ]) {
            await this.rootPort.runRoot(`rm -f ${shellQuote(filePath)}`).catch((error) =>
              console.warn(`[TASK] Failed to remove ${filePath}`, error),
            );
          }
        })().catch((error) => this.onFatalImeError(error));
        return cleanupPromise;
      },
    };

    handle.resumeTimeout();
    return handle;
  }

  /** 供 `kind: "client"` 场景任务在受控截止时间与取消信号下运行子 AutoJS6 脚本。 */
  async runSubScript(options: AutoJsSubScriptInvokeOptions): Promise<ScenarioScriptExecutionResult> {
    const normalized: ScenarioAutoJsRunOptions =
      typeof options.runOptions === "string" ? { entryFile: options.runOptions } : options.runOptions;
    const scriptBody =
      typeof normalized.entryFile === "string"
        ? readScenarioBundleTextFile(options.scenario.bundleDirectory, normalized.entryFile, options.scenario.manifest)
        : typeof normalized.scriptBody === "string" ? normalized.scriptBody : "";
    if (!scriptBody.trim()) throw new Error("SCENARIO_AUTOJS_SCRIPT_EMPTY");

    const runId = `${options.request.taskId}_s${++this.subScriptSequence}`;
    const remainingMs = Math.max(1000, options.parentDeadlineAt - Date.now());
    const subTimeoutMs = normalized.timeoutMs ? Math.max(1000, Math.min(normalized.timeoutMs, remainingMs)) : remainingMs;
    const subDeadlineAt = Date.now() + subTimeoutMs;
    const paths = this.buildRunPaths(runId);

    await this.stageWrappedScript(
      paths, options.request.taskId, options.request.scriptId, normalized.params ?? options.request.params, scriptBody, subDeadlineAt,
    );

    try {
      await this.rootPort.runRoot(
        `am start -n ${AUTOJS_PACKAGE_NAME}/org.autojs.autojs.external.open.RunIntentActivity -d file://${paths.targetPath} -t text/javascript`,
      );
      let lastAckedPhase = "";
      let firstResultSeenAt = 0;

      while (true) {
        if (options.signal.aborted || Date.now() >= subDeadlineAt) {
          const stopped = await this.stopEngineByPath(paths.targetPath, paths.engineStopScriptPath, paths.engineStopResultPath, runId).catch(() => false);
          if (!stopped) {
            await this.rootPort.runRoot(`am force-stop ${AUTOJS_PACKAGE_NAME}`).catch(() => undefined);
            await delay(300);
            await this.ensureAccessibilityService().catch(() => undefined);
          }
          return options.signal.aborted
            ? { status: "CANCELLED", code: options.getCancelReason() || "OPERATOR_CANCELLED", message: "Scenario AutoJS script cancelled", data: null }
            : { status: "TIMEOUT", code: "TASK_TIMEOUT", message: "Scenario AutoJS script timed out", data: null };
        }
        if (fs.existsSync(paths.checkpointPath)) {
          try {
            const cp: unknown = JSON.parse(fs.readFileSync(paths.checkpointPath, "utf8"));
            if (isRecord(cp) && typeof cp.phase === "string" && cp.phase !== lastAckedPhase) {
              options.onCheckpointState({ phase: cp.phase, sideEffectCommitted: isCommittedCheckpoint(cp) });
              const allowAck = normalized.onCheckpoint ? (await normalized.onCheckpoint(cp)) !== false : true;
              if (allowAck && !options.signal.aborted) {
                fs.writeFileSync(paths.checkpointAckPath, cp.phase, "utf8");
                lastAckedPhase = cp.phase;
              }
            }
          } catch {
            // 忽略半包写入中的 checkpoint。
          }
        }
        if (fs.existsSync(paths.resultPath)) {
          if (!firstResultSeenAt) firstResultSeenAt = Date.now();
          try {
            return parseAutoJsResultFile(fs.readFileSync(paths.resultPath, "utf8"));
          } catch (error) {
            if (Date.now() - firstResultSeenAt >= 3000) {
              return { status: "FAILURE", code: "RESULT_PARSE_FAILED", message: error instanceof Error ? error.message : String(error), data: null };
            }
          }
        }
        await delay(this.resultPollIntervalMs);
      }
    } finally {
      for (const filePath of Object.values(paths)) {
        await this.rootPort.runRoot(`rm -f ${shellQuote(filePath)}`).catch(() => undefined);
      }
    }
  }

  /** 客户端场景任务结束后兜底恢复挂起的输入法状态。 */
  async restoreImeAfterClientTask(): Promise<void> {
    if (!this.imePort.hasPendingRecovery()) return;
    await this.imePort.restore().catch((error) => this.onFatalImeError(error));
  }

  /** 强制部署切换时清理挂起输入法与临时脚本目录。 */
  async resetForForcedDeployment(): Promise<boolean> {
    try {
      await this.imePort.recoverOnStartup({ attempts: 3, initialDelayMs: 250, maximumDelayMs: 1000 });
      fs.rmSync(this.tempScriptDirectory, { recursive: true, force: true });
      fs.mkdirSync(this.tempScriptDirectory, { recursive: true });
      return !this.imePort.hasPendingRecovery();
    } catch {
      return false;
    }
  }
}
