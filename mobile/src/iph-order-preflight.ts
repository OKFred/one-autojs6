import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";

const TERMUX_FILES = "/data/data/com.termux/files";
const TERMUX_HOME = `${TERMUX_FILES}/home`;
const TERMUX_PREFIX = `${TERMUX_FILES}/usr`;
const IPH_PATH = `${TERMUX_HOME}/.local/bin/iph`;
const COMMAND_TIMEOUT_MS = 10_000;
const MAX_OUTPUT_BYTES = 256 * 1024;

/** Dependencies are local test seams, never task or deployment parameters. */
interface PreflightDependencies {
  platform: NodeJS.Platform;
  nodeVersion: string;
  execPath: string;
  uid: number | undefined;
  lstat: (filePath: string) => fs.Stats;
  spawn: typeof spawn;
  kill: typeof process.kill;
}

/** Only these non-identifying fields may leave the phone. */
export interface IphOrderPreflightResult {
  status: "SUCCESS" | "FAILURE" | "TIMEOUT";
  code: string;
  message: string;
  data: {
    nodeVersion: string | null;
    nodeSupported: boolean;
    wrapperStatus: "not_checked" | "missing" | "unsafe" | "unusable" | "executable";
    readyCount: number | null;
  };
}

/**
 * Accept only an empty parameter object; paths, argv, URLs and env are not input.
 * @param params Untrusted task parameters.
 * @returns Whether the parameters match the fixed preflight contract.
 */
export function isIphOrderPreflightParams(params: unknown): boolean {
  return (
    params !== null && typeof params === "object" && !Array.isArray(params) &&
    Object.getPrototypeOf(params) === Object.prototype &&
    Reflect.ownKeys(params).length === 0
  );
}

/**
 * Parse only readiness flags, never identifiers, addresses or other device fields.
 * @param stdout Bounded local command output; never logged or returned.
 * @returns Ready count, or null when enumeration did not reliably finish.
 */
export function parseIphReadyCount(stdout: string): number | null {
  if (Buffer.byteLength(stdout, "utf8") > MAX_OUTPUT_BYTES) return null;
  try {
    const result: unknown = JSON.parse(stdout);
    if (!result || typeof result !== "object" || Array.isArray(result)) return null;
    const envelope = result as Record<string, unknown>;
    if (envelope.ok !== true || !Array.isArray(envelope.devices) ||
        envelope.devices.length > 128 || envelope.discovery_error) return null;
    let readyCount = 0;
    for (const device of envelope.devices) {
      if (!device || typeof device !== "object" || Array.isArray(device) ||
          typeof device.ready !== "boolean") return null;
      if (device.ready === true) readyCount += 1;
    }
    return readyCount;
  } catch {
    return null;
  }
}

/**
 * Run the existing, fixed Termux wrapper without shell interpolation or secrets.
 * @param remainingMs Time left in the task; the child is capped at ten seconds.
 * @param dependencies Local host operations, injectable only by unit tests.
 * @returns Sanitized runtime/readiness result, including stable failure codes.
 */
export async function runIphOrderPreflight(
  remainingMs: number,
  dependencies: PreflightDependencies = {
    platform: process.platform,
    nodeVersion: process.version,
    execPath: process.execPath,
    uid: process.getuid?.(),
    lstat: (filePath) => fs.lstatSync(filePath),
    spawn,
    kill: (pid, signal) => process.kill(pid, signal),
  },
): Promise<IphOrderPreflightResult> {
  const version = /^v(\d+)\.\d+\.\d+$/.exec(dependencies.nodeVersion);
  const data: IphOrderPreflightResult["data"] = {
    nodeVersion: version ? dependencies.nodeVersion : null,
    nodeSupported: version !== null && Number(version[1]) >= 22,
    wrapperStatus: "not_checked",
    readyCount: null,
  };
  /**
   * Build a privacy-safe result; raw errors must not reach the outbox.
   * @param code Stable internal result code.
   * @param status Terminal task status.
   * @returns Only the explicitly allowlisted diagnostic fields.
   */
  function result(
    code: string,
    status: IphOrderPreflightResult["status"] = "FAILURE",
  ): IphOrderPreflightResult {
    return { status, code, message: `iPhone preflight: ${code}`, data };
  }
  const deadline = Date.now() + Math.min(COMMAND_TIMEOUT_MS, remainingMs);
  if (!Number.isFinite(remainingMs) || remainingMs <= 0) {
    return result("IPH_PREFLIGHT_TIMEOUT", "TIMEOUT");
  }
  if (!["android", "linux"].includes(dependencies.platform) ||
      dependencies.execPath !== `${TERMUX_PREFIX}/bin/node`) {
    return result("IPH_UNSUPPORTED_HOST");
  }
  if (!data.nodeSupported) return result("IPH_NODE_VERSION_UNSUPPORTED");

  try {
    const owner = dependencies.lstat(TERMUX_FILES);
    if (!owner.isDirectory() || owner.isSymbolicLink() || owner.uid < 10_000 ||
        owner.gid < 10_000 || (owner.mode & 0o022) !== 0 ||
        (dependencies.uid !== 0 && dependencies.uid !== owner.uid)) {
      data.wrapperStatus = "unsafe";
      return result("IPH_UNSAFE_INSTALLATION");
    }
    for (const directory of [TERMUX_HOME, `${TERMUX_HOME}/.local`, `${TERMUX_HOME}/.local/bin`]) {
      const stat = dependencies.lstat(directory);
      if (!stat.isDirectory() || stat.isSymbolicLink() ||
          ![0, owner.uid].includes(stat.uid) || (stat.mode & 0o022) !== 0) {
        data.wrapperStatus = "unsafe";
        return result("IPH_UNSAFE_INSTALLATION");
      }
    }
    const wrapper = dependencies.lstat(IPH_PATH);
    if (!wrapper.isFile() || wrapper.isSymbolicLink() ||
        ![0, owner.uid].includes(wrapper.uid) || (wrapper.mode & 0o022) !== 0 ||
        (wrapper.mode & 0o6000) !== 0) {
      data.wrapperStatus = "unsafe";
      return result("IPH_UNSAFE_INSTALLATION");
    }
    if ((wrapper.mode & 0o111) === 0) {
      data.wrapperStatus = "unusable";
      return result("IPH_NOT_EXECUTABLE");
    }
    const timeoutMs = deadline - Date.now();
    if (timeoutMs <= 0) return result("IPH_PREFLIGHT_TIMEOUT", "TIMEOUT");

    return await new Promise<IphOrderPreflightResult>((resolve) => {
      let child: ChildProcess;
      let outputBytes = 0;
      const output: Buffer[] = [];
      let failureCode: string | null = null;
      let timer: NodeJS.Timeout | undefined;
      /**
       * Kill the wrapper process group, including children holding output pipes.
       * @returns Nothing; completion waits for the process close event.
       */
      function stop(): void {
        if (!child.pid) return;
        try { dependencies.kill(-child.pid, "SIGKILL"); }
        catch { child.kill("SIGKILL"); }
      }
      try {
        child = dependencies.spawn(IPH_PATH, ["devices"], {
          shell: false,
          detached: true,
          cwd: TERMUX_HOME,
          uid: owner.uid,
          gid: owner.gid,
          stdio: ["ignore", "pipe", "ignore"],
          env: {
            HOME: TERMUX_HOME,
            PREFIX: TERMUX_PREFIX,
            PATH: `${TERMUX_PREFIX}/bin:/system/bin`,
            TMPDIR: `${TERMUX_PREFIX}/tmp`,
            LANG: "C.UTF-8",
          },
        });
        child.once("spawn", () => { data.wrapperStatus = "executable"; });
        child.once("error", () => {
          failureCode ??= "IPH_EXEC_FAILED";
          data.wrapperStatus = "unusable";
        });
        child.stdout?.on("error", () => {
          failureCode ??= "IPH_EXEC_FAILED";
          stop();
        });
        child.stdout?.on("data", (chunk: Buffer) => {
          if (failureCode) return;
          outputBytes += chunk.length;
          if (outputBytes > MAX_OUTPUT_BYTES) {
            failureCode = "IPH_OUTPUT_TOO_LARGE";
            output.length = 0;
            stop();
          } else output.push(chunk);
        });
        child.once("close", (exitCode) => {
          clearTimeout(timer);
          if (failureCode) {
            resolve(result(failureCode, failureCode === "IPH_PREFLIGHT_TIMEOUT" ? "TIMEOUT" : "FAILURE"));
          } else if (exitCode !== 0) {
            resolve(result("IPH_EXEC_FAILED"));
          } else {
            data.readyCount = parseIphReadyCount(Buffer.concat(output).toString("utf8"));
            resolve(data.readyCount === null ? result("IPH_INVALID_OUTPUT") :
              data.readyCount === 0 ? result("IPH_NO_READY_DEVICE") : result("OK", "SUCCESS"));
          }
          output.length = 0;
        });
        timer = setTimeout(() => {
          failureCode ??= "IPH_PREFLIGHT_TIMEOUT";
          output.length = 0;
          stop();
        }, timeoutMs);
      } catch {
        clearTimeout(timer);
        data.wrapperStatus = "unusable";
        resolve(result("IPH_EXEC_FAILED"));
      }
    });
  } catch (error) {
    const missing = error instanceof Error && "code" in error && error.code === "ENOENT";
    data.wrapperStatus = missing ? "missing" : "unusable";
    return result(missing ? "IPH_NOT_INSTALLED" : "IPH_EXEC_FAILED");
  }
}
