import {
  ALLOWED_MOBILE_OPS_OPERATIONS,
  AUTOJS6_OPS_SUBPROTOCOL,
  OPS_MAX_ARTIFACT_BYTES,
  OPS_MAX_ARTIFACT_HEADER_BYTES,
  OPS_MAX_JSON_FRAME_BYTES,
  OPS_PROTOCOL_VERSION,
  decodeAndVerifyMobileOpsArtifactFrame,
  encodeMobileOpsArtifactFrame,
  hasPngSignature,
  isAllowedMobileOpsOperation,
  isPlainObject,
  isValidProtocolId,
  parseMobileOpsArtifactFrameHeader,
  parseMobileOpsOpenSessionCommand,
  parseMobileOpsRequestFrame,
  type MobileOpsArtifactHeader,
  type MobileOpsOpenSessionCommand,
  type MobileOpsResponseStatus,
} from "@this-time-tech/rpa-mobile-protocol";

import { isRecord } from "./protocol.js";

export {
  ALLOWED_MOBILE_OPS_OPERATIONS,
  AUTOJS6_OPS_SUBPROTOCOL,
  OPS_MAX_ARTIFACT_BYTES,
  OPS_MAX_ARTIFACT_HEADER_BYTES,
  OPS_PROTOCOL_VERSION,
  decodeAndVerifyMobileOpsArtifactFrame,
  encodeMobileOpsArtifactFrame,
  hasPngSignature,
  parseMobileOpsArtifactFrameHeader,
};

/** Maximum accepted application frame size (delegated to `@this-time-tech/rpa-mobile-protocol`). */
export const OPS_MAX_FRAME_BYTES: number = OPS_MAX_JSON_FRAME_BYTES;

/** Operations exposed by the short-lived maintenance channel (core protocol whitelist + Android local extensions). */
export const DEVICE_OPS = [
  ...ALLOWED_MOBILE_OPS_OPERATIONS,
  "device.screen.brightness.get",
  "device.screen.brightness.set",
  "device.ui.target-at",
  "device.telephony.get",
  "device.alert.find",
] as const;

/** A supported maintenance operation. */
export type DeviceOpsOperation = (typeof DEVICE_OPS)[number];

/** MQTT command asking a device to establish a temporary WSS session. */
export type DeviceOpsOpenSessionCommand = MobileOpsOpenSessionCommand;

/** Structured request received through the WSS session. */
export interface DeviceOpsRequest {
  protocolVersion: 1;
  type: "request";
  sessionId: string;
  requestId: string;
  operation: DeviceOpsOperation;
  params: Record<string, unknown>;
  createdAt: number;
  expiresAt: number;
}

/** Terminal operation status. */
export type DeviceOpsResponseStatus = MobileOpsResponseStatus;

/** Structured operation result sent through WSS. */
export interface DeviceOpsResponse {
  protocolVersion: 1;
  type: "response";
  sessionId: string;
  requestId: string;
  operation: DeviceOpsOperation;
  status: DeviceOpsResponseStatus;
  code: string;
  message: string;
  data: unknown;
  startedAt: number;
  finishedAt: number;
  durationMs: number;
}

/** Metadata prepended to a binary artifact frame. */
export type DeviceOpsArtifactHeader = MobileOpsArtifactHeader;

/** Ephemeral screenshot returned by the trusted operation executor. */
export interface DeviceOpsArtifact {
  kind: "artifact";
  artifactId: string;
  operation: "device.screen.capture";
  mimeType: "image/png";
  content: Buffer;
  sizeBytes: number;
  sha256: string;
  width: number;
  height: number;
  capturedAt: number;
}

/** Return true when an executor result contains a binary artifact. */
export function isDeviceOpsArtifact(
  value: unknown,
): value is DeviceOpsArtifact {
  if (!isRecord(value)) return false;
  return (
    value.kind === "artifact" &&
    value.operation === "device.screen.capture" &&
    value.mimeType === "image/png" &&
    Buffer.isBuffer(value.content) &&
    typeof value.artifactId === "string" &&
    typeof value.sizeBytes === "number" &&
    typeof value.sha256 === "string" &&
    typeof value.width === "number" &&
    typeof value.height === "number" &&
    typeof value.capturedAt === "number"
  );
}

/** Encode one artifact as a bounded `uint32be | JSON | PNG` binary WSS frame verified against `@this-time-tech/rpa-mobile-protocol`. */
export function encodeDeviceOpsArtifactFrame(
  request: Pick<DeviceOpsRequest, "sessionId" | "requestId">,
  artifact: DeviceOpsArtifact,
): Buffer {
  if (
    artifact.content.byteLength !== artifact.sizeBytes ||
    artifact.sizeBytes <= 0 ||
    artifact.sizeBytes > OPS_MAX_ARTIFACT_BYTES
  ) {
    throw new DeviceOpsFailure(
      "SCREENSHOT_TOO_LARGE",
      "Screenshot exceeded the operations artifact limit",
    );
  }
  if (!hasPngSignature(artifact.content)) {
    throw new DeviceOpsFailure(
      "SCREENSHOT_FORMAT_INVALID",
      "Screenshot payload is missing a valid PNG signature",
    );
  }
  const header: DeviceOpsArtifactHeader = {
    protocolVersion: OPS_PROTOCOL_VERSION,
    type: "artifact",
    sessionId: request.sessionId,
    requestId: request.requestId,
    operation: artifact.operation,
    artifactId: artifact.artifactId,
    mimeType: artifact.mimeType,
    sizeBytes: artifact.sizeBytes,
    sha256: artifact.sha256,
    width: artifact.width,
    height: artifact.height,
    capturedAt: artifact.capturedAt,
  };
  const headerBytes = Buffer.from(JSON.stringify(header), "utf8");
  if (headerBytes.byteLength > OPS_MAX_ARTIFACT_HEADER_BYTES) {
    throw new DeviceOpsFailure(
      "SCREENSHOT_FORMAT_INVALID",
      "Screenshot artifact header exceeded the operations limit",
    );
  }
  const frame = Buffer.allocUnsafe(
    4 + headerBytes.byteLength + artifact.sizeBytes,
  );
  frame.writeUInt32BE(headerBytes.byteLength, 0);
  headerBytes.copy(frame, 4);
  artifact.content.copy(frame, 4 + headerBytes.byteLength);

  // Self-verify frame layout against @this-time-tech/rpa-mobile-protocol canonical parser
  try {
    parseMobileOpsArtifactFrameHeader(frame, request.sessionId);
  } catch {
    throw new DeviceOpsFailure(
      "SCREENSHOT_FORMAT_INVALID",
      "Screenshot artifact frame failed protocol header verification",
    );
  }

  return frame;
}

/** Stable application failure returned by an operation handler. */
export class DeviceOpsFailure extends Error {
  /** Create a typed operation failure. */
  constructor(
    readonly code: string,
    message: string,
    readonly status: DeviceOpsResponseStatus = "FAILURE",
  ) {
    super(message);
  }
}

/** Parse a server request to open a temporary WSS session (delegates to `@this-time-tech/rpa-mobile-protocol`). */
export function parseDeviceOpsOpenSessionCommand(
  value: unknown,
): DeviceOpsOpenSessionCommand {
  try {
    return parseMobileOpsOpenSessionCommand(value);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (msg.includes("credentials or query")) {
      throw new Error("Ops endpoint must not contain credentials or query data");
    }
    if (msg.includes("wss://")) {
      throw new Error("Ops endpoint must use WSS");
    }
    throw new Error("Invalid ops open-session envelope");
  }
}

/** Parse and validate a WSS operation request (delegates core whitelist frames to `@this-time-tech/rpa-mobile-protocol`). */
export function parseDeviceOpsRequest(
  value: unknown,
  expectedSessionId: string,
): DeviceOpsRequest {
  if (!isPlainObject(value)) throw new Error("Ops frame must be an object");
  if (isAllowedMobileOpsOperation(value.operation)) {
    try {
      const parsed = parseMobileOpsRequestFrame(value, expectedSessionId);
      return {
        ...parsed,
        params: { ...parsed.params },
      };
    } catch {
      throw new Error("Invalid ops request envelope");
    }
  }

  if (
    value.protocolVersion !== OPS_PROTOCOL_VERSION ||
    value.type !== "request" ||
    value.sessionId !== expectedSessionId ||
    !isValidProtocolId(value.requestId) ||
    !DEVICE_OPS.some((operation) => operation === value.operation) ||
    !isPlainObject(value.params) ||
    typeof value.createdAt !== "number" ||
    typeof value.expiresAt !== "number" ||
    !Number.isFinite(value.createdAt) ||
    !Number.isFinite(value.expiresAt)
  ) {
    throw new Error("Invalid ops request envelope");
  }
  if (value.expiresAt <= value.createdAt) {
    throw new Error("Ops request expiry must be later than creation time");
  }
  if (value.expiresAt - value.createdAt > 15_000) {
    throw new Error("Ops request exceeds the 15 second maximum");
  }
  return {
    protocolVersion: OPS_PROTOCOL_VERSION,
    type: "request",
    sessionId: value.sessionId,
    requestId: value.requestId,
    operation: value.operation as DeviceOpsOperation,
    params: { ...value.params },
    createdAt: value.createdAt,
    expiresAt: value.expiresAt,
  };
}
