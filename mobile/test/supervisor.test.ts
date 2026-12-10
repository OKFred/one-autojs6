import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";

import {
  createStartupLogger,
  createStartupStderrParser,
  observeClientStartup,
  prepareRuntimeDirectories,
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
} finally {
  fs.rmSync(temporaryRoot, { recursive: true, force: true });
}

console.log("supervisor tests passed");
