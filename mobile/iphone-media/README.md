# iPhone 媒体桥 P3.3 · 合成图验证

`MediaBridge` 是单次运行的 Android 硬件编解码测试进程。它从标准输入读取 HEVC，在 Pixel 上用 MediaCodec 解码，在本地校验每个可见 Y、U、V 样本，再用**重新绘制的灰阶测试图**编码 H.264。没有相机、屏幕采集、网络、后台服务、任务执行或任意路径参数。它不能发布真实 iPhone 画面。

## 本地构建与样例

从 `mobile/iphone-media/` 运行。准备支持 `javac --release 17` 的 JDK、Android SDK platform 33、包含 D8 的 Build Tools、Node.js，设置 `ANDROID_SDK_ROOT` 或 `ANDROID_HOME`。生成和检查样例另需带 libx265 和 H.264 解码器的 FFmpeg。下列重定向使用支持二进制的 POSIX shell。

```sh
node build.mjs
node fixture.mjs generate > dist/pattern.bin
node fixture.mjs deny > dist/reject.bin
```

构建先执行纯 JVM 断言测试，覆盖协议、尺寸、时间戳、色度交错、填充步长、单样本污染和 AVC 同步帧，再输出 `dist/iphone-media.jar`，不含测试类。最低 Android API 29。构建不会安装或启动设备进程。

## 已授权的专用测试设备

仅使用测试目录中已放好的只读 jar 和合成样例。在该目录中运行以下命令，输出文件使用新的私有路径。探测只列出编解码能力，实际能否成功由转码与解码核验决定。

```sh
umask 077
export CLASSPATH="$PWD/iphone-media.jar"
/system/bin/app_process /system/bin com.okfred.iphone.MediaBridge --probe
/system/bin/app_process /system/bin com.okfred.iphone.MediaBridge --transcode 720 1280 < pattern.bin > output.bin
/system/bin/app_process /system/bin com.okfred.iphone.MediaBridge --transcode 720 1280 < reject.bin > reject-output.bin
```

第二条测试输入为纯灰，预期非零退出且 `reject-output.bin` 为空。正常转码须退出码为零。将成功结果传回本地后在模块目录执行 `node fixture.mjs verify < dist/output.bin`，检查所有帧的时戳、IDR 前的 SPS/PPS、关键帧间距、解码长度和每帧四象限中心亮度。720×1280 样例为 4 秒 60 帧，输出 480×854，目标 IDR 在帧 0、15、30、45 附近。比特数随设备而异。

## 固定协议与边界

- stdin 和 stdout 均为连续二进制记录，每条是 4 字节大端 payload 长度、8 字节大端相对 PTS 微秒、一个 Annex B 视频访问单元。长度不包含前面的 12 字节。首个 HEVC 访问单元有 VPS/SPS/PPS 和 IDR，之后禁止换配置。每个 AVC IDR 均补齐 SPS/PPS。输入 SEI 不转发。
- 仅接受无重排序的 15 fps 流，首帧从 0 开始，PTS 偏差最多 1 微秒。竖屏宽 480 至 1440、高不超过 3200，宽高为 4 的倍数，高宽比不超过 2.5。输出宽 480，高度按比例取最近偶数。
- 以左上、右上、左下、右下编号 q=0 至 3。第 n 帧亮度为 `16 + 64 × ((q + floor(n / 15)) mod 4)`，U/V 均为 128，允许每个样本最多 9 级压缩误差。只接受 YUV420Flexible。编码输入由上述公式独立生成，避免把原始像素或叠加层带入结果。
- 每个输入包最多 2 MiB，整个输入 payload 最多 24 MiB，最多 225 帧。连续 7 秒无进展或总时间超过 35 秒以 124 退出。异常、未完整结束、计数不符或未知图案均失败。发生中途失败时调用者须丢弃已写入的部分结果，不能以文件存在判定成功。
- 该白名单只用于专用合成图测试。不能用它推断个人内容已脱敏，亦不能以此替代真实场景的页面归属校验、授权与停采规则。
