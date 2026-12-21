import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";

import {
  createStartupLogger,
  createStartupStderrParser,
  hasValidPendingActivation,
  observeClientStartup,
  prepareRuntimeDirectories,
  pruneReleases,
} from "../bootstrap/supervisor.mjs";

const temporaryRoot = fs.mkdtempSync(
  path.join(os.tmpdir(), "one-autojs6-supervisor-test-"),
);
try {
  const privateMarker = "PRIVATE_TOKEN_123456789012345";
  const log = createStartupLogger(temporaryRoot, {
    releaseVersion: "v2.1.31",
    deploymentId: "11111111-1111-4111-8111-111111111111",
  });
  const releasePath = path.join(temporaryRoot, "release").replaceAll("\\", "/");
  fs.mkdirSync(releasePath);
  fs.writeFileSync(path.join(releasePath, "release-manifest.json"), JSON.stringify({ files: { "dist/client.js": "a".repeat(64) } }));
  const parser = createStartupStderrParser(releasePath, log);
  const failedSpawn = new EventEmitter();
  observeClientStartup(failedSpawn, releasePath, log);
  failedSpawn.emit("error", Object.assign(new Error(privateMarker), { code: "EMFILE" }));
  assert.equal(failedSpawn.listenerCount("error"), 0);
  parser.write("TypeEr");
  parser.write(`ror: ${privateMarker}\n`);
  parser.write(`    at start (file://${releasePath}/dist/client.js:123:4)\n`);
  parser.write(`https://user:${privateMarker}@host/path\n`);
  parser.write(`${"x".repeat(5000)}${privateMarker}\n`);
  parser.write("Error [ENOENT]: private path\n");
  parser.write(`    at ${releasePath}/dist/../secret.js:3:4\n`);
  parser.write(`    at ${releasePath}/dist/${privateMarker}.js:3:4\n`);
  parser.end();
  log("SPAWN", { message: privateMarker, token: privateMarker });
  log(privateMarker, { message: privateMarker });
  const logPath = path.join(temporaryRoot, "logs/supervisor/startup.jsonl");
  const text = fs.readFileSync(logPath, "utf8");
  assert.equal(text.includes(privateMarker), false);
  assert.equal(text.includes("https://"), false);
  assert.equal(text.includes("private path"), false);
  assert.equal(text.includes("secret.js"), false);
  const records = text.trim().split("\n").map((line) => JSON.parse(line));
  assert.ok(records.some((record) => record.errorName === "TypeError"));
  assert.ok(records.some((record) => record.errorCode === "ENOENT"));
  assert.ok(records.some((record) => record.event === "SPAWN_ERROR" && record.errorCode === "EMFILE"));
  assert.ok(records.some((record) => record.file === "dist/client.js" && record.line === 123 && record.column === 4));
  assert.ok(records.some((record) => record.event === "STDERR_SUMMARY" && record.discardedLines === 4));
  fs.writeFileSync(logPath, " ".repeat(1024 * 1024));
  log("READY");
  assert.equal(fs.statSync(`${logPath}.1`).size, 1024 * 1024);
  assert.ok(fs.statSync(logPath).size < 1024);
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(logPath).mode & 0o777, 0o600);
  }
  const directories = prepareRuntimeDirectories(
    {
      environment: "staging",
      deploymentId: "11111111-1111-4111-8111-111111111111",
    },
    temporaryRoot,
  );
  assert.deepEqual(Object.keys(directories).sort(), [
    "logsDirectory",
    "runtimeDirectory",
    "sharedStateDirectory",
    "stateDirectory",
  ]);
  for (const directory of Object.values(directories)) {
    assert.equal(fs.statSync(directory).isDirectory(), true);
  }
  assert.throws(
    () =>
      prepareRuntimeDirectories(
        { environment: "preview", deploymentId: "active" },
        temporaryRoot,
      ),
    /Unsupported deployment environment/,
  );
  assert.throws(
    () =>
      prepareRuntimeDirectories(
        { environment: "production", deploymentId: "../outside" },
        temporaryRoot,
      ),
    /Invalid deployment identifier/,
  );

  // 验证 pruneReleases 在遇到历史 root:root 目录 EACCES 权限错误时绝不抛错退出主循环，且继续清理其他可删旧目录。
  const releasesRoot = path.join(temporaryRoot, "releases");
  const versions = ["v2.1.30", "v2.1.31", "v2.1.32", "v2.1.33", "v2.3.0"];
  versions.forEach((ver, idx) => {
    const dir = path.join(releasesRoot, ver);
    fs.mkdirSync(dir, { recursive: true });
    const ts = new Date(1_700_000_000_000 + idx * 10_000);
    fs.utimesSync(dir, ts, ts);
  });
  const removedTargets: string[] = [];
  assert.doesNotThrow(() => {
    pruneReleases(
      {
        releaseVersion: "v2.3.0",
        releaseDirectory: path.join(releasesRoot, "v2.3.0"),
        deploymentId: "11111111-1111-4111-8111-111111111111",
      },
      {
        releaseVersion: "v2.1.33",
        releaseDirectory: path.join(releasesRoot, "v2.1.33"),
      },
      {
        deploymentRoot: temporaryRoot,
        log,
        removeDirectory: (targetPath: string) => {
          if (targetPath.endsWith("v2.1.31")) {
            throw Object.assign(new Error(privateMarker), { code: "EACCES" });
          }
          removedTargets.push(path.basename(targetPath));
          fs.rmSync(targetPath, { recursive: true, force: true });
        },
      },
    );
  });
  assert.deepEqual(removedTargets, ["v2.1.30"]);
  assert.equal(fs.existsSync(path.join(releasesRoot, "v2.3.0")), true);
  assert.equal(fs.existsSync(path.join(releasesRoot, "v2.1.33")), true);
  assert.equal(fs.existsSync(path.join(releasesRoot, "v2.1.32")), true);
  assert.equal(fs.existsSync(path.join(releasesRoot, "v2.1.30")), false);
  const afterPruneText = fs.readFileSync(logPath, "utf8");
  assert.equal(afterPruneText.includes(privateMarker), false);
  const afterPruneRecords = afterPruneText.trim().split("\n").map((line) => JSON.parse(line));
  assert.ok(
    afterPruneRecords.some(
      (record) =>
        record.event === "PRUNE_WARNING" &&
        record.errorName === "Error" &&
        record.errorCode === "EACCES",
    ),
  );

  // 验证启动恢复对 pending-activation.json 的校验与损坏自愈。
  const pendingTestPath = path.join(temporaryRoot, "run", "pending-activation.json");
  fs.mkdirSync(path.dirname(pendingTestPath), { recursive: true });
  assert.equal(hasValidPendingActivation(pendingTestPath), false);
  fs.writeFileSync(pendingTestPath, "{corrupt-json", "utf8");
  assert.equal(hasValidPendingActivation(pendingTestPath), false);
  assert.equal(fs.existsSync(pendingTestPath), false);
  fs.writeFileSync(
    pendingTestPath,
    JSON.stringify({
      deploymentId: "22222222-2222-4222-8222-222222222222",
      releaseDirectory: path.join(releasesRoot, "v2.3.0"),
      entrypoint: "dist/client.js",
    }),
    "utf8",
  );
  assert.equal(hasValidPendingActivation(pendingTestPath), true);
} finally {
  fs.rmSync(temporaryRoot, { recursive: true, force: true });
}

console.log("supervisor tests passed");
