import { X509Certificate } from "node:crypto";
import fs from "node:fs";
import https from "node:https";
import { isIP } from "node:net";
import path from "node:path";
import { Readable } from "node:stream";
import tls from "node:tls";

/** Management-only transport. No global DNS, TLS or proxy settings are changed. */
export interface GateVisitor {
  fetch: typeof fetch;
  acceptsSession: (url: string, sessionId: string) => boolean;
  connect: () => tls.TLSSocket;
}

const deviceSuffix = "/admin/mobile/device";
const reports = new Set(["presence", "info", "event", "deployment", "network-routing", "task-state"]);
const archivePath = /^\/[a-z0-9.-]+\/mobile-client\/(?:releases|scenarios\/[\w.-]+)\/[\w.+%-]+\/[a-f0-9]{64}\.tar\.gz$/;

/**
 * Load one dedicated CA at startup without changing trust for other connections.
 * @param file Absolute path managed by the device owner.
 * @returns The validated PEM certificate.
 */
function readVisitorCa(file: string): string {
  const invalid = new Error("Invalid or unprotected gate visitor CA file");
  if (!path.isAbsolute(file)) throw invalid;
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > 64 * 1024) throw invalid;
    if (process.getuid && ((stat.uid !== process.getuid() && stat.uid !== 0) || (stat.mode & 0o022))) {
      throw invalid;
    }
    const pem = fs.readFileSync(fd, "utf8").trim();
    if (!/^-----BEGIN CERTIFICATE-----[\r\nA-Za-z0-9+/=]+-----END CERTIFICATE-----$/.test(pem)) {
      throw invalid;
    }
    const certificate = new X509Certificate(pem);
    if (!certificate.ca) throw invalid;
    return certificate.toString();
  } catch {
    throw invalid;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/**
 * Bind device management to a single local TCP visitor, preserving the remote TLS identity.
 * @param port Device-owned visitor port. Omit to retain the normal transport.
 * @param reportUrl Device-owned HTTPS reporting base, independent of deployment overrides.
 * @param effectiveReportUrl Resolved reporting base used by the running release.
 * @param caFile Optional device-owned private CA for this visitor's HTTPS and WSS sockets.
 * @returns A scoped transport, or undefined when the feature is disabled.
 */
export function createGateVisitor(
  port: string | undefined,
  reportUrl: string | undefined,
  effectiveReportUrl: string | undefined,
  caFile?: string,
): GateVisitor | undefined {
  if (port === undefined) return undefined;
  if (!/^[1-9]\d{0,4}$/.test(port) || Number(port) < 1024 || Number(port) > 65535) {
    throw new Error("Invalid gate visitor port");
  }
  const base = reportUrl?.replace(/\/+$/, "");
  if (!base || base !== effectiveReportUrl || !URL.canParse(base)) {
    throw new Error("Gate visitor requires the device reporting endpoint");
  }
  const target = new URL(base);
  const prefix = target.pathname.slice(0, -deviceSuffix.length);
  if (
    target.protocol !== "https:" ||
    base !== target.origin + target.pathname ||
    isIP(target.hostname.replace(/^\[|\]$/g, "")) ||
    !target.pathname.endsWith(deviceSuffix) ||
    !/^(?:\/[\w-]+)+$/.test(prefix)
  ) {
    throw new Error("Invalid gate visitor HTTPS reporting endpoint");
  }
  const mobile = prefix + "/admin/mobile";
  const wsBase = "wss://" + target.host + mobile + "/device-ops/ws/";
  const ca = caFile === undefined ? undefined : readVisitorCa(caFile);
  const connect = () =>
    tls.connect({
      host: "127.0.0.1",
      port: Number(port),
      servername: target.hostname,
      ca,
      rejectUnauthorized: true,
    });

  /** Only the two device POST routes carry credentials. Signed archives use an anonymous GET. */
  const gateFetch: typeof fetch = async (input, init) => {
    let request: Request;
    try {
      request = new Request(input, init);
    } catch {
      throw new Error("Invalid gate visitor request");
    }
    const url = new URL(request.url);
    const isPost = request.method === "POST";
    const reportPrefix = target.pathname + "/report/";
    const allowedPost =
      !url.search &&
      (url.pathname === mobile + "/async-task/callback" ||
        (url.pathname.startsWith(reportPrefix) && reports.has(url.pathname.slice(reportPrefix.length))));
    const allowedGet =
      request.method === "GET" &&
      archivePath.test(url.pathname) &&
      !/%(?:2f|5c|2e|25)/i.test(url.pathname) &&
      Boolean(url.searchParams.get("X-Amz-Signature"));
    if (url.origin !== target.origin || url.hash || !(isPost ? allowedPost : allowedGet)) {
      throw new Error("Gate visitor target is not allowed");
    }
    const headers: Record<string, string> = { host: target.host };
    let body: Buffer | undefined;
    if (isPost) {
      const token = request.headers.get("x-device-token");
      if (!token) throw new Error("Gate visitor requires device credentials");
      headers["x-device-token"] = token;
      headers["content-type"] = "application/json";
      body = Buffer.from(await request.arrayBuffer());
      headers["content-length"] = String(body.length);
    }
    request.signal.throwIfAborted();
    return new Promise<Response>((resolve, reject) => {
      const outbound = https.request(url, {
        method: request.method,
        headers,
        createConnection: connect,
        signal: request.signal,
      }, (response) => {
        const status = response.statusCode || 502;
        if (status < 200 || status > 599) {
          response.destroy();
          reject(new Error("Invalid gate visitor response"));
          return;
        }
        if (status >= 300 && status < 400) {
          response.destroy();
          reject(new Error("Gate visitor redirects are disabled"));
          return;
        }
        if (status === 204 || status === 205 || (!isPost && status >= 400)) {
          response.destroy();
          resolve(new Response(null, { status }));
          return;
        }
        resolve(new Response(Readable.toWeb(response) as ReadableStream<Uint8Array>, { status }));
      });
      outbound.once("error", reject);
      outbound.end(body);
    });
  };
  return {
    fetch: gateFetch,
    acceptsSession: (url, id) => /^[A-Za-z0-9_-]{1,100}$/.test(id) && url === wsBase + id,
    connect,
  };
}
