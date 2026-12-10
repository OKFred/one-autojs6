import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { IphPreviewError, parseIphPreviewParams, previewIphCheckout } from "./iph-order-preview-flow.js";

const FILES = "/data/data/com.termux/files";
const HOME = `${FILES}/home`;
const PREFIX = `${FILES}/usr`;
const WRAPPER = `${HOME}/.local/bin/iph`;
const PRIVATE_DIR = `${HOME}/.one-autojs6-private`;
const MAGPIE_ORIGIN = "https://apie.this-time.com/v1";
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
export const IPH_PREVIEW_TIMEOUT_MS = 300_000;

/** @param uid Verified Termux owner. @returns Scoped headers for the pinned Magpie endpoint. */
function readMagpieAuth(uid: number): HeadersInit {
  try {
    const dir = fs.lstatSync(PRIVATE_DIR);
    if (!dir.isDirectory() || dir.uid !== uid || (dir.mode & 0o7777) !== 0o700) throw new Error();
    const fd = fs.openSync(`${PRIVATE_DIR}/magpie.json`, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile() || st.uid !== uid || st.nlink !== 1 || (st.mode & 0o7777) !== 0o600 || st.size < 1 || st.size > 16_384) throw new Error();
      const bytes = Buffer.alloc(16_385);
      let length = 0;
      while (length < bytes.length) {
        const n = fs.readSync(fd, bytes, length, bytes.length - length, null);
        if (n === 0) break;
        length += n;
      }
      if (length > 16_384) throw new Error();
      const config = JSON.parse(bytes.subarray(0, length).toString("utf8"));
      bytes.fill(0);
      const header = (x: unknown) => typeof x === "string" && /^[\x21-\x7e]{1,4096}$/.test(x);
      if (!config || Object.keys(config).length !== 4 || config.baseUrl !== MAGPIE_ORIGIN || ![config.gatewayKey, config.accessClientId, config.accessClientSecret].every(header)) throw new Error();
      return { authorization: `Bearer ${config.gatewayKey}`, "CF-Access-Client-Id": config.accessClientId, "CF-Access-Client-Secret": config.accessClientSecret };
    } finally { fs.closeSync(fd); }
  } catch (error) {
    throw new IphPreviewError((error as NodeJS.ErrnoException)?.code === "ENOENT" ? "IPH_PREVIEW_MAGPIE_CONFIG_MISSING" : "IPH_PREVIEW_MAGPIE_CONFIG_UNSAFE");
  }
}

/** @returns Verified owner of the fixed runtime and wrapper, without disclosing paths in a result. */
function verifyTermux() {
  if (!["android", "linux"].includes(process.platform) || process.execPath !== `${PREFIX}/bin/node` || Number(process.versions.node.split(".")[0]) < 22) throw new IphPreviewError("IPH_PREVIEW_HOST_UNSUPPORTED");
  const owner = fs.lstatSync(FILES);
  if (!owner.isDirectory() || owner.uid < 10_000 || owner.gid < 10_000 || (owner.mode & 0o022) !== 0 || ![0, owner.uid].includes(process.getuid?.() ?? -1)) throw new IphPreviewError("IPH_PREVIEW_WRAPPER_UNSAFE");
  for (const directory of [HOME, `${HOME}/.local`, `${HOME}/.local/bin`]) {
    const st = fs.lstatSync(directory);
    if (!st.isDirectory() || ![0, owner.uid].includes(st.uid) || (st.mode & 0o022) !== 0) throw new IphPreviewError("IPH_PREVIEW_WRAPPER_UNSAFE");
  }
  const st = fs.lstatSync(WRAPPER);
  if (!st.isFile() || st.nlink !== 1 || ![0, owner.uid].includes(st.uid) || (st.mode & 0o6022) !== 0 || (st.mode & 0o111) === 0) throw new IphPreviewError("IPH_PREVIEW_WRAPPER_UNSAFE");
  return owner;
}

/**
 * Run one known iph operation unprivileged, without ambient credentials, shell, or raw output logging.
 * @param args Internal argv from the preview state machine.
 * @param timeoutMs Strict remaining budget.
 * @param owner Verified Termux owner.
 * @param signal Operator cancellation.
 * @returns Bounded decoded response for local use only.
 */
function callIph(args: readonly string[], timeoutMs: number, owner: fs.Stats, signal: AbortSignal): Promise<unknown> {
  if (signal.aborted || timeoutMs <= 0) return Promise.reject(new IphPreviewError(signal.aborted ? "IPH_PREVIEW_CANCELLED" : "IPH_PREVIEW_TIMEOUT"));
  return new Promise((resolve, reject) => {
    const child = spawn(WRAPPER, args, { cwd: HOME, uid: owner.uid, gid: owner.gid, shell: false, detached: true,
      env: { HOME, PREFIX, PATH: `${PREFIX}/bin:/system/bin`, TMPDIR: `${PREFIX}/tmp`, LANG: "C.UTF-8" }, stdio: ["ignore", "pipe", "ignore"] });
    let bytes = 0;
    const chunks: Buffer[] = [];
    let reason: string | undefined;
    const stop = (code: string) => {
      reason ??= code;
      chunks.length = 0;
      if (child.pid) {
        try { process.kill(-child.pid, "SIGKILL"); }
        catch { child.kill("SIGKILL"); }
      }
    };
    const onAbort = () => stop("IPH_PREVIEW_CANCELLED");
    const timer = setTimeout(() => stop("IPH_PREVIEW_TIMEOUT"), timeoutMs);
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
    child.on("error", () => stop("IPH_PREVIEW_EXEC_FAILED"));
    child.stdout?.on("error", () => stop("IPH_PREVIEW_EXEC_FAILED"));
    child.stdout?.on("data", (chunk: Buffer) => {
      if (reason) return;
      bytes += chunk.length;
      if (bytes > MAX_RESPONSE_BYTES) stop("IPH_PREVIEW_OUTPUT_LIMIT");
      else chunks.push(chunk);
    });
    child.once("close", (exitCode) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      if (reason || exitCode !== 0) { reject(new IphPreviewError(reason || "IPH_PREVIEW_ACTION_UNCERTAIN")); return; }
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
      catch { reject(new IphPreviewError("IPH_PREVIEW_BAD_REPLY")); }
      finally { chunks.length = 0; }
    });
  });
}

/**
 * Claim a preview before any iPhone actions and never replay it after an uncertain exit.
 * @param stateRoot Supervisor's environment-shared private state directory.
 * @param previewId Canonical UUID v4.
 * @returns Nothing; repeats are rejected.
 */
function claimPreview(stateRoot: string, previewId: string): void {
  const directory = path.join(stateRoot, "iph-order-preview");
  try { fs.mkdirSync(directory, { mode: 0o700 }); }
  catch (error) { if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error; }
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || (stat.mode & 0o7777) !== 0o700 || stat.uid !== process.getuid?.()) throw new IphPreviewError("IPH_PREVIEW_LEDGER_UNSAFE");
  try {
    const fd = fs.openSync(path.join(directory, `${previewId}.json`), "wx", 0o600);
    try { fs.writeFileSync(fd, `${Date.now()}\n`); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "EEXIST") throw new IphPreviewError("IPH_PREVIEW_ALREADY_ATTEMPTED");
    throw error;
  }
}

/**
 * Fixed checkout-only device task. Magpie is checked without sending any iPhone data.
 * @param value Validated task parameters.
 * @param remainingMs Deadline budget from the trusted client queue.
 * @param stateRoot Private shared state.
 * @param signal Cancellation when explicitly stopped.
 * @returns Correlation-safe result with no account, address, screenshot, or raw error.
 */
export async function runIphOrderPreview(value: unknown, remainingMs: number, stateRoot: string, signal: AbortSignal) {
  const endAt = Date.now() + Math.min(IPH_PREVIEW_TIMEOUT_MS, remainingMs);
  const limit = () => {
    if (signal.aborted) throw new IphPreviewError("IPH_PREVIEW_CANCELLED");
    const left = endAt - Date.now();
    if (!Number.isFinite(left) || left <= 0) throw new IphPreviewError("IPH_PREVIEW_TIMEOUT");
    return left;
  };
  let mayHaveChangedCart = false;
  try {
    limit();
    const params = parseIphPreviewParams(value);
    if (!params) throw new IphPreviewError("IPH_PREVIEW_INVALID_PARAMS");
    const owner = verifyTermux();
    const headers = readMagpieAuth(owner.uid);
    try {
      const response = await fetch(`${MAGPIE_ORIGIN}/models`, { headers, redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(Math.min(10_000, limit()))]) });
      await response.body?.cancel().catch(() => {});
      if (!response.ok) throw new IphPreviewError([401,403].includes(response.status) ? "IPH_PREVIEW_MAGPIE_AUTH_REJECTED" : "IPH_PREVIEW_MAGPIE_UNAVAILABLE");
    } catch (error) {
      limit();
      throw error instanceof IphPreviewError ? error : new IphPreviewError("IPH_PREVIEW_MAGPIE_UNAVAILABLE");
    }
    limit();
    claimPreview(stateRoot, params.previewId);
    const result = await previewIphCheckout(params, (args, cap) => {
      const timeout = Math.min(cap, limit());
      if (args[2] === "tap") mayHaveChangedCart = true;
      return callIph(args, timeout, owner, signal);
    }, ms => delay(Math.min(ms, limit()), undefined, { signal }));
    return { status: "SUCCESS" as const, code: "IPH_PREVIEW_CHECKOUT_READY", message: "Checkout verified; no order submitted or paid", data: result };
  } catch (error) {
    const code = signal.aborted ? "IPH_PREVIEW_CANCELLED" : error instanceof IphPreviewError ? error.code : "IPH_PREVIEW_FAILED";
    return { status: code === "IPH_PREVIEW_CANCELLED" ? "CANCELLED" as const : code === "IPH_PREVIEW_TIMEOUT" ? "TIMEOUT" as const : "FAILURE" as const, code, message: "Checkout preview stopped; do not retry automatically", data: { submitted: false, paid: false, mayHaveChangedCart } };
  }
}
