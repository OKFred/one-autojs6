# iPhone 媒体桥

`MediaBridge` 是单次运行的 Android 硬件编解码进程，仅接收标准输入并输出有长度和时间戳的 H.264。没有相机、屏幕采集、网络、后台服务、任务执行或任意路径参数。原有 `--transcode` 只接收 HEVC 合成测试图，在 Pixel 上用 MediaCodec 解码，校验每个可见 Y、U、V 样本后重新绘制灰阶图。独立的 `--calculator` 仅用于专用测试机计算器画面的受控验收。

## 连续画面管道

`--live` 是独立的 HEVC 转 AVC 管道。它只能读取宿主传入的二进制数据。它不识别画面内容，不提供观看授权，也不持有任何设备凭据。只有受信宿主确认设备、任务、观看权限和发送端都已就绪后才可连接输入。撤权、任务终止、重新连接或设备交接时，宿主须立即停止采集并终止桥进程与发布端，丢弃未发送的缓冲区。实验入口与设备常驻服务保持分离。

- 输入与输出均按大端 u32 字节长度、u64 相对微秒及一幅 Annex B 图像划分。首帧的时戳为零，含 VPS、SPS、PPS 和 HEVC IDR，后续严格递增。重新加入时使用新的独立源。参数变化、图像乱序或输入损坏时整条管道结束。
- 只支持 8 位 4:2:0 竖屏，显示宽度 480 至 1440，高度不超过 3200，宽高均为偶数，最高 2.5 倍纵横比。解码前从 SPS 核对尺寸。保留颜色和可见裁剪区域，按比例缩至宽 480，不转发输入的 SEI 元数据。
- 一次进程限制 90 秒、96 MiB 输入、单帧 4 MiB。输入只保留 4 个缓冲，积压超过 250 毫秒即中止。输出阻塞超过 1 秒由看门狗终止。静止画面允许没有新输入，编解码循环仍可排空已有图像。只在解码之后合并过密的视频帧，目标约 15 帧/秒，约每秒请求独立刷新帧。
- 输出适配 `mobile/rtc-sidecar/cmd/iphone-publish` 的标准输入。首个 AVC 帧及后续 IDR 均携带 SPS、PPS。发布端的 5 秒信令租约独立运行。视频失败只中断观看。

### 本机动态样本

在本目录运行 `node dynamic.mjs` 再运行 `node build.mjs --dynamic`。FFmpeg 以软件编码生成 60 帧、每秒 15 帧的滚动样本，输出到忽略目录 `dist/dynamic`。上方 16 格黑白方块按高位在左记录帧号，下方两个数字分别为帧号和累计毫秒。原始 HEVC 样本 `source.bin` 只有首帧为 IDR。软件解码、缩放并重编码的 `encoded.bin` 可从第 0、15、30、45 帧开始逐帧核对。构建还检查两份文件的协议、队列阻塞和静止输入。此测试不运行 Android 硬件。

## 受控任务接入

移动端发布包同时携带 `bin/task-media.jar` 和 `bin/task-video-android-arm64`。启动前校验清单摘要。构建依赖 JDK 17+、Android SDK 33 和 Build Tools。浏览器只能观看，不能利用媒体通道操作设备。

- 设备管理环境设置 `AUTOJS6_TASK_MEDIA=1`。设备固有 `AUTOJS6_REPORT_URL` 必须与当前环境的 HTTPS 上报地址完全一致，路径为 `/api/v1/admin/mobile/device`。控制端以设备身份连接同源 WSS，复用既有 visitor 配置和设备凭据。初次握手可等待任务快照入库，已升级通道失联后不重连，不重新下发任务。
- 生产中继仅支持 `turns` 经 TCP，默认与上报主机同名。需要单独中继时，在设备管理环境设置 `AUTOJS6_MEDIA_TURN_HOST` 为受信任的主机名。中继候选须属于该主机的公网 IPv4 地址。仅在隔离验收时可用 `AUTOJS6_MEDIA_LAN_CIDR` 指定设备与观看端共同所在的 /24 至 /30 私网段，并在 Gate 明确启用内网模式。信令需提供同网段的 IPv4 host 候选。缺少可用视频路径时独立关键帧通道仍可使用。
- 设备适配器在独占会话内调用 `ctx.media?.register({ start, stop, snapshot })`。只有视频通道建立成功后才会收到 `start(onFrame)`。按上述大端格式传入 HEVC，回调返回 false 或收到 `stop()` 时立即关闭视频源。静止时等待真实输入，无需重复推帧。上游失败时让 start 的 Promise 拒绝，stop 必须幂等。
- `snapshot()` 从该会话返回一张内存 PNG，最多 8 MiB。框架使用 `--snapshot` 对独立管道中的大端 u32 长度和 PNG 进行校验，缩放为宽度不超过 480 的 JPEG，最多 256 KiB。普通截图需要正在观看的租约，每任务最多 180 张，间隔至少 2.5 秒。步骤只传固定状态码，禁止加入用户输入或凭据。
- 独占会话释放前调用 `await ctx.media?.finish(failed)`，随后注销来源。异常时即使无人观看，只要设备授权仍有效也会自动尝试一次现场截图。上传失败、超时或设备已经交接都不补拍。异常证据不改变业务状态。正常和异常截图都可能包含屏幕上可见的个人信息。
- 回滚前停止新任务和媒体接入，核对执行位、队列和待回传消息，保留现有设备配置及已确认的健康版本。客户端启动或健康检查失败时，原有 supervisor 负责恢复上一个健康版本和环境。需要手工退回时使用已验证的旧客户端、匹配的环境模板与场景引用，禁用媒体及不支持严格绑定的远程任务。复核设备心跳与队列，禁止重新执行已派发请求。

## 本地构建与样例

从 `mobile/iphone-media/` 运行。准备支持 `javac --release 17` 的 JDK、Android SDK platform 33、包含 D8 的 Build Tools、Node.js，设置 `ANDROID_SDK_ROOT` 或 `ANDROID_HOME`。生成和检查样例另需带 libx265 和 H.264 解码器的 FFmpeg。下列重定向使用支持二进制的 POSIX shell。

```sh
node build.mjs
node fixture.mjs generate > dist/pattern.bin
node fixture.mjs deny > dist/reject.bin
```

构建先执行纯 JVM 断言测试，覆盖协议、尺寸、时间戳、色度交错、填充步长、单样本污染、计算器明暗布局、遮挡拒绝、裁剪边界和 AVC 同步帧，再输出 `dist/iphone-media.jar`，不含测试类。最低 Android API 29。构建不会安装或启动设备进程。JVM 测试不模拟 Android Bitmap 解码和硬件编码器。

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

## 计算器专用截图编码

仅限已授权、无私人信息且已关闭通知预览的专用设备。调用者必须在每张截图前后获取新鲜 AX 观察，确认前台始终为同一 PID 的 `com.apple.calculator`、基本数字键与运算键均符合预期、没有通知或其他遮挡。任何异常都要丢弃当前截图并终止管道。图片本身不带可信身份，本地布局检查只能作为补充，不能保证所有系统浮层都能被识别。

- 显式调用 `com.okfred.iphone.MediaBridge --calculator`，无其他参数。每张图片从 stdin 单独传入，依次为 4 字节大端 PNG/JPEG 长度、8 字节大端相对 PTS 微秒、图片字节。仅支持固定的 430×932、860×1864 或 1290×2796 竖屏，途中不可变更尺寸。
- 首张 PTS 为 0，相邻帧间隔 250,000 至 12,000,000 微秒。每张最多 4 MiB，总计最多 96 MiB 和 36 张。进程 65 秒到期，连续 14 秒无进展退出，不补帧、不重试。
- 按 AX 坐标核对背景、结果区、九个数字位置的字形对比度、四列五行布局和右侧橙色运算键。只保留 y=288 至 875 的真实画面，裁去顶部和底部，输出 480×656。每张用全新 AVC 硬件编码器，立即提交该帧并结束本次编码，在读取下一张前写出并刷新 stdout。
- stdout 每条为 4 字节大端 payload 长度、8 字节原始相对 PTS 微秒、一个以 SPS/PPS 开头的独立 Annex B IDR，最大 1 MiB。中途非零退出时停止下游发布，不把已有输出视为任务成功。此入口不处理商店、购物车、登录或支付页面。

## 合成图固定协议与边界

- stdin 和 stdout 均为连续二进制记录，每条是 4 字节大端 payload 长度、8 字节大端相对 PTS 微秒、一个 Annex B 视频访问单元。长度不包含前面的 12 字节。首个 HEVC 访问单元有 VPS/SPS/PPS 和 IDR，之后禁止换配置。每个 AVC IDR 均补齐 SPS/PPS。输入 SEI 不转发。
- 仅接受无重排序的 15 fps 流，首帧从 0 开始，PTS 偏差最多 1 微秒。竖屏宽 480 至 1440、高不超过 3200，宽高为 4 的倍数，高宽比不超过 2.5。输出宽 480，高度按比例取最近偶数。
- 以左上、右上、左下、右下编号 q=0 至 3。第 n 帧亮度为 `16 + 64 × ((q + floor(n / 15)) mod 4)`，U/V 均为 128，允许每个样本最多 9 级压缩误差。只接受 YUV420Flexible。编码输入由上述公式独立生成，避免把原始像素或叠加层带入结果。
- 每个输入包最多 2 MiB，整个输入 payload 最多 24 MiB，最多 225 帧。连续 7 秒无进展或总时间超过 35 秒以 124 退出。异常、未完整结束、计数不符或未知图案均失败。发生中途失败时调用者须丢弃已写入的部分结果，不能以文件存在判定成功。
- 该白名单只用于专用合成图测试。不能用它推断个人内容已脱敏，亦不能以此替代真实场景的页面归属校验、授权与停采规则。
