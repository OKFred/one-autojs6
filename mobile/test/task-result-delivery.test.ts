import assert from "node:assert/strict";
import { deliverMqttFirst } from "../src/task-result-delivery.js";

let mqttCalls = 0;
let httpCalls = 0;
assert.equal(
  await deliverMqttFirst({
    mqtt: async () => {
      mqttCalls += 1;
    },
    http: async () => {
      httpCalls += 1;
      throw new Error("synthetic HTTP failure");
    },
  }), true,
);
assert.equal(mqttCalls, 1);
assert.equal(httpCalls, 0);

assert.equal(
  await deliverMqttFirst({
    mqtt: async () => {
      mqttCalls += 1;
      throw new Error("synthetic MQTT failure");
    },
    http: async () => {
      httpCalls += 1;
    },
  }),
  true,
);
assert.equal(httpCalls, 1);
assert.equal(await deliverMqttFirst({}), false);
assert.equal(
  await deliverMqttFirst({
    mqtt: async () => {
      mqttCalls += 1;
    },
  }),
  true,
);

await assert.rejects(deliverMqttFirst({
  mqtt: async () => { throw new Error("MQTT unavailable"); },
}), /MQTT unavailable/);
await assert.rejects(deliverMqttFirst({
  mqtt: async () => { throw new Error("MQTT unavailable"); },
  http: async () => { throw new Error("HTTP unavailable"); },
}), /HTTP unavailable/);
console.log("MQTT primary delivery tests passed");
