import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { Writable } from "node:stream";
import WebSocket from "ws";
import type { GateVisitor } from "./gate-visitor.js";
import { isRecord, type DeviceTaskRequest } from "./protocol.js";
import { verifyRtcSidecarExecutable } from "./rtc-sidecar-client.js";
import { pumpTaskVideo, type LiveFrame } from "./task-media-demux.js";
import { TaskMediaSession, type TaskPublisher } from "./task-media.js";

export const MEDIA_JAR = "bin/task-media.jar";
export const MEDIA_PUBLISHER = "bin/task-video-android-arm64";

export interface MediaHost {
  managementUrl?: string;
  reportUrl?: string;
  reportToken?: string;
  visitor?: GateVisitor;
  root: string;
  files: Readonly<Record<string, string>>;
  relayHost?: string;
  lan?: string;
}

/**
 * @param host Local deployment and immutable management identity.
 * @param request Device-scoped task, already accepted by the scheduler.
 * @returns Identical HTTPS reporting authority with only the transport and fixed path changed.
 */
export function mediaEndpoints(host: MediaHost, request: DeviceTaskRequest) {
  const base = host.managementUrl?.replace(/\/+$/, "");
  if (!base || !request.scenario || base !== host.reportUrl || !URL.canParse(base) ||
      !/^[A-Za-z0-9_-]{8,100}$/.test(request.taskId)) return;
  const url = new URL(base);
  if (url.protocol !== "https:" || base !== url.origin + "/api/v1/admin/mobile/device") return;
  const prefix = "wss://" + url.host + "/api/v1/mobile-media/";
  return { control: prefix + "control/" + request.taskId, publish: prefix + "publish/" + request.taskId,
    relay: host.relayHost || url.hostname };
}

/**
 * @param host Installed release and independently obtained file digests.
 * @param file Fixed relative media binary path.
 * @returns The private path only after a manifest digest match.
 */
function verified(host: MediaHost, file: string): string {
  const executablePath = path.join(host.root, file);
  if (!fs.lstatSync(executablePath).isFile()) throw new Error("Invalid media runtime");
  verifyRtcSidecarExecutable({ executablePath, expectedSha256: host.files[file] });
  return executablePath;
}

/**
 * Android 13 ART aborts before main when its boot image and DEX class paths are missing.
 * @param jar Manifest-verified release bridge.
 * @param system Android environment inherited from the supervisor.
 * @returns Only fixed runtime fields and system paths. Never pass task or management secrets.
 */
export function codecEnvironment(jar: string, system: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    CLASSPATH: jar, PATH: "/system/bin", ANDROID_ROOT: "/system", ANDROID_DATA: "/data",
  };
  const systemPath = /^\/(?:apex|system|system_ext|product|vendor)\/[a-zA-Z0-9+_./-]+$/;
  for (const key of ["ANDROID_RUNTIME_ROOT", "ANDROID_ART_ROOT", "ANDROID_I18N_ROOT",
    "ANDROID_TZDATA_ROOT", "BOOTCLASSPATH", "DEX2OATBOOTCLASSPATH"]) {
    const value = system[key];
    if (!value) continue;
    const jars = key.endsWith("CLASSPATH");
    for (const entry of jars ? value.split(":") : [value]) {
      if (!systemPath.test(entry) || entry.includes("..") || (jars && !entry.endsWith(".jar"))) {
        throw new Error("Invalid Android runtime path");
      }
    }
    env[key] = value;
  }
  return env;
}

/**
 * @param jar Trusted release bridge.
 * @param mode Fixed internal operation.
 * @returns One private, non-networked codec.
 */
function codec(jar: string, mode: "--snapshot" | "--live-stills") {
  return spawn("/system/bin/app_process", ["/system/bin", "com.okfred.iphone.MediaBridge", mode], {
    stdio: ["pipe", "pipe", "ignore"], env: codecEnvironment(jar, process.env),
  });
}

/**
 * @param jar Trusted codec path.
 * @param png In-memory frame from the active source only.
 * @param signal Stop immediately on revocation or screenshot deadline.
 * @returns A bounded JPEG with no source file or metadata.
 */
function snapshot(jar: string, png: Uint8Array, signal: AbortSignal): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    if (png.byteLength < 24 || png.byteLength > 8 << 20) throw new Error("Invalid snapshot");
    const bridge = codec(jar, "--snapshot");
    const chunks: Buffer[] = [];
    let size = 0;
    let failed = false;
    const fail = () => {
      if (failed) return;
      failed = true;
      for (const chunk of chunks) chunk.fill(0);
      chunks.length = 0;
      bridge.kill("SIGKILL");
      reject(new Error("Snapshot unavailable"));
    };
    const timer = setTimeout(fail, 1500);
    signal.addEventListener("abort", fail, { once: true });
    bridge.on("error", fail);
    bridge.stdin.on("error", fail);
    bridge.stdout.on("error", fail);
    bridge.stdout.on("data", (chunk: Buffer) => {
      if (failed || (size += chunk.length) > 256 * 1024) {
        chunk.fill(0);
        fail();
      } else chunks.push(chunk);
    });
    bridge.once("close", code => {
      signal.removeEventListener("abort", fail);
      clearTimeout(timer);
      if (!failed && code === 0 && size) resolve(Buffer.concat(chunks));
      else reject(new Error("Snapshot failed"));
      for (const chunk of chunks) chunk.fill(0);
    });
    const header = Buffer.alloc(4);
    header.writeUInt32BE(png.byteLength);
    bridge.stdin.write(header);
    bridge.stdin.end(png);
  });
}

/**
 * @param host Local trusted device settings and Gate visitor.
 * @param endpoint Precomputed WSS routes.
 * @param ticket One-use publisher ticket.
 * @param ready Callback after encrypted transport setup.
 * @param lost Notify session that video failed; leave the control channel independent.
 * @param onFrame Current task's authorization and evidence callback.
 * @returns A sink for the current task's Annex B HEVC records.
 */
function publisher(host: MediaHost, endpoint: NonNullable<ReturnType<typeof mediaEndpoints>>,
  ticket: string, ready: () => boolean, lost: () => void, onFrame: LiveFrame): TaskPublisher {
  const binary = verified(host, MEDIA_PUBLISHER);
  const jar = verified(host, MEDIA_JAR);
  const ws = new WebSocket(endpoint.publish, ["ticket." + ticket], {
    createConnection: host.visitor?.connect, followRedirects: false,
    maxPayload: 65536, handshakeTimeout: 5000, perMessageDeflate: false,
  });
  let bridge: ReturnType<typeof codec> | undefined;
  let stopped = false;
  const rtc = spawn(binary, ["--task"], {
    stdio: ["pipe", "pipe", "ignore", "pipe"],
    env: { PATH: "/system/bin", SSL_CERT_DIR: "/system/etc/security/cacerts" },
  });
  const policy = rtc.stdio[3] as Writable;
  const video = rtc.stdin!;
  const events = rtc.stdout!;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    bridge?.stdout.destroy();
    bridge?.stdin.destroy();
    video.destroy();
    bridge?.kill("SIGKILL");
    rtc.kill("SIGKILL");
    ws.terminate();
    lost();
  };
  for (const io of [rtc, video, events, policy, ws]) io.on("error", stop);
  rtc.once("exit", stop);
  rtc.once("close", stop);
  ws.on("close", stop);
  policy.write(JSON.stringify({ host: endpoint.relay, lan: host.lan ?? "" }) + "\n");
  ws.on("message", (data, binary) => {
    try {
      if (binary || policy.writableLength > 65536) return stop();
      const signal: unknown = JSON.parse(data.toString());
      if (!isRecord(signal) || !["ready", "lease", "offer", "stop"].includes(String(signal.type))) return stop();
      if (signal.type === "stop") return stop();
      policy.write(JSON.stringify(signal) + "\n");
    } catch { stop(); }
  });
  let buffer = "";
  events.setEncoding("utf8");
  events.on("data", (chunk: string) => {
    try {
      buffer += chunk;
      while (buffer.includes("\n")) {
        const n = buffer.indexOf("\n");
        if (n > 65536 || stopped || ws.readyState !== WebSocket.OPEN) return stop();
        const signal: unknown = JSON.parse(buffer.slice(0, n));
        buffer = buffer.slice(n + 1);
        if (!isRecord(signal)) return stop();
        if (signal.type === "connected" && !bridge) {
          if (!ready()) return stop();
          bridge = codec(jar, "--live-stills");
          for (const io of [bridge, bridge.stdin, bridge.stdout]) io.on("error", stop);
          bridge.once("exit", stop);
          bridge.once("close", stop);
          void pumpTaskVideo(bridge.stdout, video, (pts, jpeg) =>
            !stopped && ws.readyState === WebSocket.OPEN && onFrame(pts, jpeg),
          ).then(stop, stop);
        } else if (signal.type === "answer" && typeof signal.sdp === "string") {
          ws.send(JSON.stringify({ type: "answer", sdp: signal.sdp }));
        } else return stop();
      }
      if (buffer.length > 65536) stop();
    } catch { stop(); }
  });
  return {
    stop,
    write: chunk => {
      if (!bridge || stopped || !bridge.stdin.writable ||
          bridge.stdin.writableLength + chunk.length > (4 << 20) + 12) return false;
      const input = Buffer.from(chunk);
      try {
        bridge.stdin.write(input, () => input.fill(0));
        return true;
      } catch {
        input.fill(0);
        return false;
      }
    },
  };
}

/**
 * @param host Local management settings.
 * @param request Admitted task with verified active scenario binding.
 * @param sessionId Current scheduler generation.
 * @param signal Original task cancellation.
 * @returns Optional watcher. Any media failure leaves task execution independent.
 */
export function openTaskMedia(host: MediaHost, request: DeviceTaskRequest, sessionId: string,
  signal: AbortSignal): TaskMediaSession | undefined {
  try {
    const endpoint = mediaEndpoints(host, request);
    if (!endpoint || !host.reportToken || !host.files[MEDIA_JAR]) return;
    const token = host.reportToken;
    let socket: WebSocket | undefined;
    let retry: NodeJS.Timeout | undefined;
    let ended = false;
    const session = new TaskMediaSession({
      send: payload => {
        if (socket?.readyState !== WebSocket.OPEN || socket.bufferedAmount > 512 * 1024) return false;
        socket.send(JSON.stringify(payload));
        return true;
      },
      close: () => {
        ended = true;
        clearTimeout(retry);
        socket?.terminate();
      },
      publish: (ticket, ready, lost, onFrame) => publisher(host, endpoint, ticket, ready, lost, onFrame),
      jpeg: (png, cancel) => snapshot(verified(host, MEDIA_JAR), png, cancel),
    }, signal);
    /** @param attempt Startup only. @returns Nothing. Do not rejoin an upgraded session. */
    function connect(attempt: number): void {
      if (!endpoint || ended) return;
      try {
        let upgraded = false;
        const ws = new WebSocket(endpoint.control, ["gate.media.v1"], {
          createConnection: host.visitor?.connect,
          headers: { Authorization: "Device " + token, "X-Device-Id": request.deviceId,
            "X-Trace-Id": request.traceId, "X-Session-Id": sessionId },
          maxPayload: 8192, perMessageDeflate: false, followRedirects: false, handshakeTimeout: 1500,
        });
        socket = ws;
        ws.once("open", () => { upgraded = true; });
        ws.on("error", () => ws.terminate());
        ws.once("close", () => {
          if (ended) return;
          if (upgraded || attempt >= 3 || signal.aborted) session.close();
          else retry = setTimeout(() => connect(attempt + 1), 250 * (attempt + 1));
        });
        ws.on("message", (data, binary) => {
          if (binary) return session.close();
          try { session.receive(JSON.parse(data.toString())); } catch { session.close(); }
        });
      } catch {
        session.close();
      }
    }
    connect(0);
    return session;
  } catch {
    return undefined;
  }
}
