(function () {
  try {
    var packageAllowList = __PACKAGE_ALLOW_LIST__;
    var packageDenyList = __PACKAGE_DENY_LIST__;
    var smsEnabled = __SMS_ENABLED__;
    var messagingPackages = [
      "com.google.android.apps.messaging",
      "com.android.messaging",
      "com.android.mms",
      "com.samsung.android.messaging",
    ];

    /**
     * 在读取标题和正文前过滤通知来源，兼容运行期间切换默认应用。
     * @param {string} packageName 通知来源包名。
     * @returns {boolean} 是否允许采集该通知。
     */
    function shouldPublish(packageName) {
      if (!packageName || packageDenyList.indexOf(packageName) >= 0) return false;
      if (packageAllowList.length && packageAllowList.indexOf(packageName) < 0)
        return false;
      if (!smsEnabled) {
        if (messagingPackages.indexOf(packageName) >= 0) return false;
        var defaultApp = android.provider.Telephony.Sms.getDefaultSmsPackage(context);
        if (defaultApp && packageName === String(defaultApp)) return false;
      }
      return true;
    }

    events.observeNotification();
    events.onNotification(function (notification) {
      try {
        var packageName = String(notification.getPackageName() || "");
        if (!shouldPublish(packageName)) return;
        appendEvent("notification", {
          packageName: packageName,
          title: String(notification.getTitle() || ""),
          text: String(notification.getText() || ""),
          when: Number(notification.when || Date.now()),
        });
      } catch (error) {
        console.error("Notification handler error: " + error);
      }
    });
  } catch (error) {
    console.error("Notification observer setup error: " + error);
  }
})();
