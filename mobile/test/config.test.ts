import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";

import {
  DEFAULT_CONFIG,
  loadConfig,
  resolveReportChannels,
} from "../src/config.js";
import {
  ManagementReporter,
  type ManagementReporterOptions,
} from "../src/management-reporter.js";
import { buildObserverScript } from "../src/scripts/index.js";

assert.deepEqual(resolveReportChannels("mqtt"), {
  mqtt: true,
  http: false,
});
assert.deepEqual(
  resolveReportChannels("mqtt", "https://hodor.example.test/report"),
  {
    mqtt: true,
    http: true,
  },
);
assert.deepEqual(resolveReportChannels("http"), {
  mqtt: false,
  http: true,
});
assert.deepEqual(resolveReportChannels("both"), {
  mqtt: true,
  http: true,
});

assert.equal(DEFAULT_CONFIG.phoneHealthTelemetry.enabled, false);
assert.equal(DEFAULT_CONFIG.events.sms.enabled, false);
assert.equal(
  DEFAULT_CONFIG.security.allowedScriptIds.includes("device.screen.lock"),
  true,
);
assert.deepEqual(DEFAULT_CONFIG.inputMethod.adbKeyboard, {
  enabled: false,
  apkSha256: "",
});
assert.deepEqual(DEFAULT_CONFIG.scenarioBundles, []);

const temporaryRoot = fs.mkdtempSync(
  path.join(os.tmpdir(), "autojs6-config-test-"),
);
const configPath = path.join(temporaryRoot, "config.json");
const previousConfigPath = process.env.AUTOJS6_CONFIG_PATH;
try {
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      security: { allowedScriptIds: ["device.apps.list"] },
      remoteControl: {
        enabled: true,
        allowedRelayOrigins: [
          "wss://relay.example.test",
          "ws://127.0.0.1:39001",
          "ws://localhost:39001",
          "wss://relay.example.test/path",
        ],
        localScrcpyUrl: "ws://192.0.2.10:8886/",
      },
      phoneHealthTelemetry: {
        enabled: true,
        siteId: "home_site",
        gatewayId: "mobile",
        deviceId: "pixel_health",
        intervalSeconds: 1,
        outboxLimit: 5000,
      },
      inputMethod: {
        adbKeyboard: {
          enabled: true,
          apkSha256: "A".repeat(64),
        },
      },
      tasks: { queueLimit: 999 },
      events: { sms: { enabled: true } },
    }),
  );
  process.env.AUTOJS6_CONFIG_PATH = configPath;
  const loadedResult = loadConfig();
  const loaded = loadedResult.config;
  assert.deepEqual(loadedResult.rawConfig.events, { sms: { enabled: true } });
  assert.equal(loaded.events.sms.enabled, false);
  const observer = buildObserverScript("events", loaded.events, "control", "id");
  assert.doesNotMatch(observer, /SMS_RECEIVED|createFromPdu/);
  assert.match(observer, /ACTION_BATTERY_CHANGED/);
  assert.match(observer, /CONNECTIVITY_CHANGE/);

  const notifications: string[] = [];
  let defaultApp = "example.inbox";
  let notify!: (notification: object) => void;
  const script = buildObserverScript("events", {
    ...loaded.events,
    battery: { ...loaded.events.battery, enabled: false },
    network: { ...loaded.events.network, enabled: false },
  }, "control", "id");
  vm.runInNewContext(script, {
    android: { provider: { Telephony: { Sms: { getDefaultSmsPackage: () => defaultApp } } } },
    context: {},
    events: {
      observeNotification() {},
      onNotification: (cb: typeof notify) => { notify = cb; },
    },
    files: {
      createWithDirs() {},
      append: (_path: string, line: string) => notifications.push(JSON.parse(line).data.packageName),
    },
    setInterval() {},
  });
  let reads = 0;
  for (const name of ["example.inbox", "example.other", "com.android.mms", "example.calendar"]) {
    notify({
      getPackageName: () => name,
      getTitle: () => ++reads,
      getText: () => ++reads,
    });
    defaultApp = "example.other";
  }
  assert.equal(reads, 2);
  assert.deepEqual(notifications, ["example.calendar"]);

  const reporter = new ManagementReporter({
    mqttClient: new EventEmitter(),
    eventsConfig: loaded.events,
    topics: { events: "test/events" },
  } as ManagementReporterOptions);
  const published: string[] = [];
  reporter.publishReport = (_kind, _topic, payload) => {
    if ("type" in payload) published.push(payload.type);
  };
  for (const type of ["sms", "battery", "network", "notification"]) {
    reporter.publishObserverEvent({ type, data: {} });
  }
  assert.deepEqual(published, ["battery", "network", "notification"]);

  const allowed = loaded.security.allowedScriptIds;
  assert.equal(allowed.includes("device.network.routing.apply"), true);
  assert.equal(allowed.includes("device.network.routing.disable"), true);
  assert.equal(loaded.remoteControl.enabled, true);
  assert.deepEqual(loaded.remoteControl.allowedRelayOrigins, [
    "wss://relay.example.test",
    "ws://127.0.0.1:39001",
  ]);
  assert.equal(loaded.remoteControl.localScrcpyUrl, "ws://127.0.0.1:8886/");
  assert.deepEqual(loaded.phoneHealthTelemetry, {
    enabled: true,
    siteId: "home_site",
    gatewayId: "mobile",
    deviceId: "pixel_health",
    intervalSeconds: 60,
    outboxLimit: 1440,
  });
  assert.deepEqual(loaded.inputMethod.adbKeyboard, {
    enabled: true,
    apkSha256: "a".repeat(64),
  });
  assert.equal(loaded.tasks.queueLimit, 256);

  // 向后兼容旧手机 environment.json 中的未知历史业务字段与嵌套 adbKeyboard。
  const legacyHash = "b".repeat(64);
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      security: { allowedScriptIds: ["device.apps.list", "demo.flow.run"] },
      legacyBusinessProfile: {
        expectedAccount: "demo_account",
        maxRunsPerDay: 3,
        adbKeyboard: {
          enabled: true,
          apkSha256: legacyHash.toUpperCase(),
        },
      },
    }),
  );
  const legacyLoaded = loadConfig();
  assert.deepEqual(legacyLoaded.config.inputMethod.adbKeyboard, {
    enabled: true,
    apkSha256: legacyHash,
  });
  assert.deepEqual(legacyLoaded.config.scenarioBundles, []);
  assert.deepEqual(
    (legacyLoaded.rawConfig.legacyBusinessProfile as Record<string, unknown>)
      .expectedAccount,
    "demo_account",
  );
} finally {
  if (previousConfigPath === undefined) delete process.env.AUTOJS6_CONFIG_PATH;
  else process.env.AUTOJS6_CONFIG_PATH = previousConfigPath;
  fs.rmSync(temporaryRoot, { recursive: true, force: true });
}

console.log("config reporting channel tests passed");
