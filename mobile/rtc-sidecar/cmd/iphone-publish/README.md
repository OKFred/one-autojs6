# iPhone 视频发布端（仅本机联调）

该命令只接收上游已审核的 H.264 视频帧。它不访问手机、采集原始画面、发起业务任务或接收远程操作。仅在独立的本机测试环境运行，不加入现有设备启动或部署流程。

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

## 宿主约定

- 由宿主以 `iphone-publish <私有配置文件路径>` 启动一次进程，并用二进制管道提供标准输入。禁止将凭据放在命令行、URL、日志或版本库中。
- 临时 JSON 文件仅含 `port`（端口号）、`ticket`（32 字节随机数的无填充 base64url 编码）及 `caPem`（本次本地 TLS 根证书）。POSIX 文件权限为 0600，Windows 需由宿主使用当前用户专属目录和 ACL。宿主负责及时移除该文件。
- 仅连接 `wss://127.0.0.1:<port>/publish`，校验证书及 IP，Origin 为同端口 HTTPS，子协议为 `ticket.<ticket>`。连接后先接收 `ready`，允许 `relay=false` 配空 `iceServers` 或 `relay=true` 配一个含临时用户名和凭据的本地 TCP TURN 服务，URL 数组仅含 `turn:127.0.0.1:<port>?transport=tcp`。两端 ICE 候选地址限制为回环地址。
- 服务端每秒发送 `lease`。只接收一次完整 `offer`（单路 recvonly 视频），发布端收集完 ICE 候选后发送完整 `answer`。单条 JSON 不超过 64 KiB，拒绝额外操作和二进制消息。收到 `stop` 或失联即停止，租约 5 秒，进程上限 90 秒。恢复需新票和独立进程，不补发业务任务。
- 仅在 RTC 连接后读取标准输入。每帧依次为 4 字节大端无符号载荷长度、8 字节大端无符号相对时间戳（微秒）及单个 H.264 Annex-B 访问单元。首帧须以 SPS、PPS 引导 IDR。上游需输出无 B 帧、带周期性 IDR 的 Constrained Baseline 码流，时间戳转换到 90 kHz 后须严格递增。上游承担逐帧隐私检查和停采职责。单帧限 1 MiB，总量限 96 MiB。
- 正常输入结束发送 `ended`。标准输出仅给出完整输入的帧数和字节数，收到提前停止时统计归零。非零退出表示未正常结束，不能作为业务任务的成功或失败依据。
