import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import WebSocket, { WebSocketServer } from "ws";
import { createGateVisitor } from "../src/gate-visitor.js";
import { openTaskMedia, MEDIA_JAR } from "../src/task-media-host.js";
import { DeviceOpsExecutor } from "../src/ops-executor.js";
import { DeviceOpsSessionManager } from "../src/ops-session.js";

const origin = "https://gate.example";
const mobilePath = "/api/v1/admin/mobile";
const base = origin + mobilePath + "/device";
const report = base + "/report/presence";
const callback = origin + mobilePath + "/async-task/callback";
const sessionId = "ops_visitor12345678";
const wsPath = mobilePath + "/device-ops/ws/" + sessionId;
const wsUrl = "wss://gate.example" + wsPath;
const payload = JSON.stringify({ status: "ONLINE" });
const post = {
  method: "POST",
  headers: { "x-device-token": "fixture", host: "other.example" },
  body: payload,
};

assert.equal(createGateVisitor(undefined, undefined, undefined), undefined);
for (const port of ["", "0", "-1", "443", "65536", "1e4", "18443.1"]) {
  assert.throws(() => createGateVisitor(port, base, base), /port/);
}
for (const invalid of [
  base.replace("https:", "http:"),
  base.replace("gate.example", "127.0.0.1"),
  base.replace("gate.example", "user@gate.example"),
  base + "?token=bad",
  origin,
]) {
  assert.throws(() => createGateVisitor("18443", invalid, invalid), /endpoint/);
}
assert.throws(() => createGateVisitor("18443", base, base + "/other"), /endpoint/);

/** Create a one-use certificate, keeping the private key only in test process memory. */
function certificate(isCA = true) {
  const gitOpenSSL = path.join(process.env.ProgramFiles || "", "Git", "usr", "bin", "openssl.exe");
  const openssl = process.platform === "win32" && fs.existsSync(gitOpenSSL) ? gitOpenSSL : "openssl";
  const pem = execFileSync(openssl, [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
    "-subj", "/CN=gate.example", "-addext", "subjectAltName=DNS:gate.example",
    "-addext", "basicConstraints=critical,CA:" + (isCA ? "TRUE" : "FALSE"),
    "-keyout", "-", "-out", "-",
  ], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const cert = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/)?.[0];
  const key = pem.match(/-----BEGIN PRIVATE KEY-----[\s\S]+?-----END PRIVATE KEY-----/)?.[0];
  if (!cert || !key) throw new Error("Failed to generate visitor test certificate");
  return { key, cert };
}

const keys = certificate();
const previous = tls.getCACertificates();
const received: string[] = [];
const server = https.createServer(keys, async (req, res) => {
  received.push(req.url!);
  assert.equal(req.headers.host, "gate.example");
  assert.equal((req.socket as tls.TLSSocket).servername, "gate.example");
  if (req.method === "GET") {
    assert.equal(req.headers["x-device-token"], undefined);
    res.write("signed");
    res.end("-archive");
    return;
  }
  assert.equal(req.headers["x-device-token"], "fixture");
  let body = "";
  for await (const part of req) body += part;
  assert.equal(body, payload);
  if (req.url?.endsWith("/event")) {
    res.writeHead(307, { location: callback });
  }
  res.end(JSON.stringify({ ok: true }));
});
const ws = new WebSocketServer({ server });
const socketSignal = AbortSignal.timeout(5_000);
const state = fs.mkdtempSync(path.join(os.tmpdir(), "visitor-test-"));
let manager: DeviceOpsSessionManager | undefined;
try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const port = String(address.port);
  const platform = createGateVisitor(port, base, base)!;
  await assert.rejects(platform.fetch(report, post), /self.signed|certificate/i);
  const ca = path.join(state, "visitor-ca.pem");
  for (const invalid of ["", "relative.pem", state, ca]) {
    assert.throws(() => createGateVisitor(port, base, base, invalid), /CA file/);
  }
  for (const invalid of ["invalid", certificate(false).cert, keys.cert + "\n" + keys.cert]) {
    fs.writeFileSync(ca, invalid, { mode: 0o600 });
    assert.throws(() => createGateVisitor(port, base, base, ca), /CA file/);
  }
  fs.writeFileSync(ca, certificate().cert);
  const untrusted = createGateVisitor(port, base, base, ca)!;
  await assert.rejects(untrusted.fetch(report, post), /self.signed|certificate/i);
  await assert.rejects(
    once(new WebSocket(wsUrl, { createConnection: untrusted.connect }), "open"),
    /self.signed|certificate/i,
  );
  fs.writeFileSync(ca, keys.cert);
  if (process.getuid) {
    fs.chmodSync(ca, 0o666);
    assert.throws(() => createGateVisitor(port, base, base, ca), /CA file/);
    fs.chmodSync(ca, 0o600);
    const link = path.join(state, "symlink.pem");
    fs.symlinkSync(ca, link);
    assert.throws(() => createGateVisitor(port, base, base, link), /CA file/);
  }
  const visitor = createGateVisitor(port, base, base, ca)!;
  const wrong = base.replace("gate.example", "wrong.example");
  const mismatch = createGateVisitor(port, wrong, wrong, ca)!;
  await assert.rejects(
    mismatch.fetch(wrong + "/report/presence", post),
    { code: "ERR_TLS_CERT_ALTNAME_INVALID" },
  );
  await assert.rejects(
    once(new WebSocket(wsUrl.replace("gate.example", "wrong.example"), { createConnection: mismatch.connect }), "open"),
    { code: "ERR_TLS_CERT_ALTNAME_INVALID" },
  );
  assert.equal(received.length, 0);
  for (const target of [report, callback]) {
    const response = await visitor.fetch(target, post);
    assert.deepEqual(await response.json(), { ok: true });
  }
  await assert.rejects(visitor.fetch(base + "/report/event", post), /redirects/);
  const signature = "?X-Amz-Credential=fixture%2Fregion&X-Amz-Signature=abc%2Bdef&part=2&part=1";
  for (const prefix of ["releases", "scenarios/sample"]) {
    const signed = "/archives/mobile-client/" + prefix + "/v1.0.0/" + "a".repeat(64) + ".tar.gz" + signature;
    const response = await visitor.fetch(origin + signed, { headers: post.headers });
    assert.equal(await response.text(), "signed-archive");
    assert.equal(received.at(-1), signed);
  }
  for (const target of [
    report.replace("gate.example", "other.example"),
    report.replace("gate.example", "gate.example:8443"),
    report.replace("https:", "http:"),
    report.replace("gate.example", "user@gate.example"),
    origin + "/api/v1/admin/system/user/list",
    report + "?token=bad",
  ]) {
    await assert.rejects(visitor.fetch(target, post), /visitor/);
  }
  await assert.rejects(visitor.fetch(origin + "/admin" + signature), /not allowed/);
  await assert.rejects(visitor.fetch(report, { ...post, signal: AbortSignal.abort() }), { name: "AbortError" });
  assert.equal(received.length, 5);
  assert.ok(visitor.acceptsSession(wsUrl, sessionId));
  assert.equal(visitor.acceptsSession(wsUrl, "ops_other12345678"), false);
  assert.equal(visitor.acceptsSession(wsUrl + "?ticket=bad", sessionId), false);
  const events: string[] = [];
  manager = new DeviceOpsSessionManager({
    deviceId: "test-device",
    reportToken: "fixture",
    allowedWsOrigins: ["wss://gate.example", "wss://other.example"],
    gateVisitor: visitor,
    executor: new DeviceOpsExecutor({ fileRoots: [], sharedStateDirectory: state }),
    isDeploymentBlocked: () => false,
    publishEvent: async (event) => { events.push(event.code); },
  });
  const command = {
    protocolVersion: 1,
    type: "OPEN_SESSION",
    sessionId,
    deviceId: "test-device",
    wsUrl,
    nonce: "nonce_visitor123456",
    issuedAt: Date.now(),
    expiresAt: Date.now() + 60_000,
  };
  await manager.handleOpenCommand({ ...command, wsUrl: wsUrl.replace("gate.example", "other.example") });
  assert.ok(events.includes("OPS_ORIGIN_NOT_ALLOWED"));
  const accepted = once(ws, "connection", { signal: socketSignal });
  await manager.handleOpenCommand(command);
  const [socket, upgrade] = await accepted;
  assert.equal(upgrade.url, wsPath);
  assert.equal(upgrade.socket.servername, "gate.example");
  assert.equal(upgrade.headers.host, "gate.example");
  assert.equal(upgrade.headers.authorization, "Device fixture");
  const [hello] = await once(socket, "message", { signal: socketSignal });
  assert.equal(JSON.parse(hello.toString()).type, "hello");
  const mediaConnection = once(ws, "connection", { signal: socketSignal });
  const media = openTaskMedia({
    reportUrl: base, managementUrl: base, reportToken: "fixture", visitor, root: state, files: { [MEDIA_JAR]: "a".repeat(64) },
  }, {
    protocolVersion: 2, taskId: "sc_00000001", traceId: "trace_123456", deviceId: "phone-001",
    scriptId: "demo.unit", scriptVersion: 1, params: {}, timeoutMs: 1000,
    createdAt: 1000, expiresAt: 2000, priority: "LOW", preemptRunning: false,
    scenario: { bundleId: "demo-unit", bundleVersion: "v1.0.1", artifactSha256: "a".repeat(64) },
  }, "scheduler_01", new AbortController().signal);
  assert.ok(media);
  const [control, request] = await mediaConnection;
  assert.equal(request.url, "/api/v1/mobile-media/control/sc_00000001");
  assert.equal(request.headers.origin, undefined);
  assert.equal(request.headers.authorization, "Device fixture");
  assert.equal(request.headers["sec-websocket-protocol"], "gate.media.v1");
  assert.equal(request.headers["x-session-id"], "scheduler_01");
  assert.equal(request.headers["x-trace-id"], "trace_123456");
  assert.equal(request.headers["x-device-id"], "phone-001");
  control.send(JSON.stringify({ type: "lease", live: false }));
  const [first] = await once(control, "message", { signal: socketSignal });
  assert.equal(JSON.parse(first.toString()).type, "step");
  const pending = media.finish(true);
  const [miss] = await once(control, "message", { signal: socketSignal });
  assert.equal(JSON.parse(miss.toString()).type, "missed");
  control.send(JSON.stringify({ type: "ack", seq: 2 }));
  await pending;
  await assert.rejects(platform.fetch(report, post), /self.signed|certificate/i);
  assert.deepEqual(tls.getCACertificates(), previous);
  console.log("Gate visitor HTTPS, signed download and WSS checks passed");
} finally {
  await manager?.close("TEST_COMPLETE", "Test complete");
  for (const peer of ws.clients) peer.terminate();
  ws.close();
  server.close();
  fs.rmSync(state, { recursive: true, force: true });
}
