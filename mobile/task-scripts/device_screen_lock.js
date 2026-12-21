var request = __AUTOJS_TASK_PARAMS__;
if (
  typeof request !== "object" ||
  request === null ||
  Array.isArray(request) ||
  Object.keys(request).length !== 0
) {
  throw new Error("device.screen.lock accepts only an empty params object");
}

var GLOBAL_ACTION_LOCK_SCREEN = 8;
var locked = false;
var method = "";

if (
  typeof global !== "undefined" &&
  global !== null &&
  typeof global.performGlobalAction === "function"
) {
  locked = Boolean(global.performGlobalAction(GLOBAL_ACTION_LOCK_SCREEN));
} else if (typeof performGlobalAction === "function") {
  locked = Boolean(performGlobalAction(GLOBAL_ACTION_LOCK_SCREEN));
} else if (
  typeof auto !== "undefined" &&
  auto !== null &&
  auto.service &&
  typeof auto.service.performGlobalAction === "function"
) {
  locked = Boolean(auto.service.performGlobalAction(GLOBAL_ACTION_LOCK_SCREEN));
} else if (
  typeof runtime !== "undefined" &&
  runtime !== null &&
  runtime.accessibilityBridge &&
  typeof runtime.accessibilityBridge.getService === "function"
) {
  var service = runtime.accessibilityBridge.getService();
  if (service && typeof service.performGlobalAction === "function") {
    locked = Boolean(service.performGlobalAction(GLOBAL_ACTION_LOCK_SCREEN));
  }
}

if (locked) {
  method = "accessibility";
} else {
  if (typeof shell !== "function") {
    throw new Error("SCREEN_LOCK_UNAVAILABLE");
  }
  var shellResult = shell("input keyevent 223", true);
  if (
    shellResult &&
    typeof shellResult.code === "number" &&
    shellResult.code !== 0
  ) {
    throw new Error(
      "KEYEVENT_SLEEP_FAILED:" +
        String(shellResult.error || shellResult.code),
    );
  }
  locked = true;
  method = "keyevent_sleep";
}

taskMessage = "Device screen locked";
taskResult = JSON.stringify({
  locked: true,
  method: method,
});
