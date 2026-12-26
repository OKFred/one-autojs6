import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DeviceTaskRequest } from "./protocol.js";

/**
 * Claim a remote request exactly once across restarts. Only the hashed ID and expiry
 * are retained. A broken or full ledger rejects admission rather than retrying work.
 * @param root Process-private shared state retained across deployments.
 * @param request Validated request for an activated script.
 * @param now Device clock in milliseconds.
 * @returns True for a new reservation, false for an already claimed task.
 */
export function claimScenarioTask(root: string, request: DeviceTaskRequest, now = Date.now()): boolean {
  const dir = path.join(root, "scenario-admission");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(dir).isDirectory()) throw new Error("Invalid scenario ledger");
  const key = crypto.createHash("sha256").update(request.deviceId).update("\0").update(request.taskId).digest("hex");
  const files = fs.readdirSync(dir);
  if (files.length >= 256) {
    let retained = files.length;
    for (const name of files) {
      if (!/^[0-9a-f]{64}$/.test(name)) continue;
      const full = path.join(dir, name);
      if (!fs.lstatSync(full).isFile()) throw new Error("Invalid scenario receipt");
      const expires = Number(fs.readFileSync(full, "utf8"));
      if (Number.isSafeInteger(expires) && expires > 0 && expires < now - 86_400_000) {
        fs.unlinkSync(full);
        retained--;
      }
    }
    if (retained >= 4096) throw new Error("Scenario ledger full");
  }
  try {
    fs.writeFileSync(path.join(dir, key), String(request.expiresAt), { flag: "wx", mode: 0o600, flush: true });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
}
