# iPhone 视频发布端（本机与受控局域网联调）

该命令只接收上游已审核的 H.264 视频帧。它不访问手机、采集原始画面、发起业务任务或接收远程操作。仅在独立的受控测试环境运行，不加入现有设备启动或部署流程。

## 构建和测试

在 `mobile/rtc-sidecar` 下执行以下命令。

```powershell
go test -mod=readonly -count=1 ./cmd/iphone-publish
go vet -mod=readonly ./cmd/iphone-publish
go build -mod=readonly -trimpath -o "$env:TEMP/iphone-publish.exe" ./cmd/iphone-publish
```

Android arm64 与本仓库现有发布脚本使用相同的链接参数，以兼容当前 Pion 依赖中的 anet。交叉编译不代表真机验收。

```sh
GOOS=android GOARCH=arm64 CGO_ENABLED=0 go build -mod=readonly -buildvcs=false -trimpath -ldflags='-checklinkname=0 -s -w' -o /tmp/iphone-publish ./cmd/iphone-publish
```

Termux 的动态链接器有时会在首个参数重复传入可执行文件的绝对路径。仅 Android 构建识别与当前启动路径完全一致的副本，其余多余参数均拒绝。

### 合成图回环验收

使用 `mobile/iphone-media` 生成并校验的四秒灰阶测试图转码结果，命名为 `encoded.bin`。禁止使用真实屏幕素材。在开发机上将 `IPHONE_MEDIA_DIR` 指向合成样例的绝对目录，再运行上面的 Go 测试。交叉编译测试程序时使用以下命令。

```sh
GOOS=android GOARCH=arm64 CGO_ENABLED=0 go test -mod=readonly -c -trimpath -ldflags='-checklinkname=0 -s -w' -o /tmp/iphone-publish.test ./cmd/iphone-publish
```

在专用 Android 上，将测试程序与合成样例放入 Termux 本人的 0700 目录，程序权限 0700，样例 0600。在该目录单次执行以下命令。

```sh
env -i HOME="$HOME" PREFIX="$PREFIX" PATH="$PREFIX/bin:/system/bin" TMPDIR="$PREFIX/tmp" \
  /system/bin/sh -c 'IPHONE_MEDIA_DIR="$PWD" ./iphone-publish.test -test.v -test.run "^TestMediaBridgeLoopback$" -test.timeout 30s'
```

测试在设备本机建立临时 WSS 与 WebRTC 会话，逐帧检查 RTP 时间戳和内容，检查无音轨和数据通道，收到全部 60 帧后才关闭测试输入。实际使用时 EOF 会直接结束，不能保证最后一个 UDP 包已到达对端。直播结束与业务回执分开判断。

## 宿主约定

- 由宿主以 `iphone-publish <私有配置文件路径>` 启动一次进程，并用二进制管道提供标准输入。禁止将凭据放在命令行、URL、日志或版本库中。
- 临时 JSON 文件含 `port`（端口号）、`ticket`（32 字节随机数的无填充 base64url 编码）、`caPem`（本次 TLS 信任证书），以及可选的 `host`。POSIX 文件权限为 0600，Windows 需由宿主使用当前用户专属目录和 ACL。宿主负责及时移除该文件。
- 省略 `host` 时连接 `wss://127.0.0.1:<port>/publish`。本机 `ready` 允许 `relay=false` 配空 `iceServers` 或 `relay=true` 配一个本地 TCP TURN 服务。
- 局域网模式须显式填写 one-gate 所在 PC 的 RFC1918 IPv4 地址。拒绝域名、IPv6、空值及显式回环地址。仅连接 `wss://<host>:<port>/publish`，`caPem` 须为当前会话的单张服务器证书，IP SAN 匹配 `host`。两种模式均使用同地址同端口 HTTPS Origin 和 `ticket.<ticket>` 子协议。
- 局域网仅接受 `relay=true`，TURN 地址必须为 `turn:<同一 host>:<TURN 端口>?transport=tcp`，用户名和凭据由网关为本次会话独立随机生成，各至少 20 字节。禁用 mDNS。中继两端的候选地址只能为 PC 的 `127.0.0.1` UDP 分配，SDP 不转发设备的相关地址。中继端口隔离由网关执行。仅在受控网络使用，TURN/TCP 信令本身没有额外的 TLS，视频仍由 WebRTC 的 DTLS-SRTP 保护。
- 服务端每秒发送 `lease`。只接收一次完整 `offer`（单路 recvonly 视频），发布端收集完 ICE 候选后发送完整 `answer`。单条 JSON 不超过 64 KiB，拒绝额外操作和二进制消息。收到 `stop` 或失联即停止，租约 5 秒，进程上限 90 秒。恢复需新票和独立进程，不补发业务任务。
- 仅局域网模式在 WSS、ICE 和 DTLS 连接成功后、读取首帧前，向标准错误流单次写入 ASCII `ready\n`（6 字节）。通知失败即退出。宿主应单独读取该管道，未收到完整信号时不要启动采集。此信号仅表示传输就绪，不代替业务授权或隐私检查。
- 仅在 RTC 连接后读取标准输入。每帧依次为 4 字节大端无符号载荷长度、8 字节大端无符号相对时间戳（微秒）及单个 H.264 Annex-B 访问单元。首帧须以 SPS、PPS 引导 IDR。上游需输出无 B 帧、带周期性 IDR 的 Constrained Baseline 码流，也支持每帧均携带 SPS、PPS 和 IDR 的独立编码。时间戳须小于 90 秒，转换到 90 kHz 后严格递增，发布端不要求固定帧率。单帧限 1 MiB 和 128 个 NAL 单元，总量限 96 MiB、5400 帧。
- 上游须在设备本地完成逐帧隐私审查、遮罩及重新编码，失权或审核失败时立即停采。发布端只检查压缩数据格式，无法判断画面是否已遮罩。
- 正常输入结束发送 `ended`。标准输出仅给出完整输入的帧数和字节数，收到提前停止时统计归零。非零退出表示未正常结束，不能作为业务任务的成功或失败依据。
