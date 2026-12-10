# Pixel iPhone 只读预检与发布门禁

## 当前交付边界

新增 `iph-order.preflight` v1。它由 Termux Node 执行，不启动 AutoJS UI 脚本，
不读取截图、不点击 iPhone、不调用外卖包、不下单，也不读取 Magpie/Cloudflare 配置。
默认 `allowedScriptIds` **不包含**此能力；只有目标 Pixel 的独立环境配置显式加入后才可执行。
能力上报仅列出本机启用的脚本，不能把代码已注册误认为已启用。

发布版本为 `v2.1.31`。部署、目标设备启用和真机验收须分别确认；代码提交或制品上传
不代表手机已经升级。本改动不修改 `node_server`，也不包含外卖业务执行入口。

## 固定协议

- `scriptId`: `iph-order.preflight`，`scriptVersion`: `1`。
- `params`: 只能是 `{}`；不接受路径、命令、argv、URL、环境变量或凭据。
- 默认任务超时 30 秒；实际命令硬上限 10 秒，任务剩余时间更短时服从剩余时间。
- 只运行 `/data/data/com.termux/files/home/.local/bin/iph`，固定 argv 为 `["devices"]`。
- 使用本机已经安装的 Termux 移植包装器；不下发或执行 Mac 的 Darwin 二进制。
- 先检查 Termux Node 路径、Node >=22、包装器及其父目录的归属/权限。
  拒绝符号链接、非可信所有者、组/其他用户可写路径、setuid/setgid 包装器。
- 以 Termux 应用 UID/GID 执行，不以共享客户端的 root 身份执行。
  不继承客户端环境变量；只提供固定 HOME/PREFIX/PATH/TMPDIR/LANG。
- 禁用 shell 命令拼接；stderr 丢弃，stdout 只在内存暂存且最多 256 KiB。
  超时/输出超限终止独立进程组，等待进程关闭后才释放队列。
- 只读取输出的顶层 `ok`、`discovery_error`、`devices[*].ready`。
  原始输出/异常消息、设备序列号、地址、设备名和配置正文不得写入结果、日志或制品。
- 结果沿用 v2 结果 outbox、HTTP/MQTT 可信通道及现有 taskId 幂等逻辑。

合成成功结果中的 `data`：

```json
{
  "nodeVersion": "v22.12.0",
  "nodeSupported": true,
  "wrapperStatus": "executable",
  "readyCount": 1
}
```

`readyCount=null` 表示未可靠完成探测，不能当作 0；0 表示可靠枚举但没有 ready 设备。
`ready` 是既有 `iph devices` 的连接/配对检查结果，不代表 UI 自动化、模型鉴权或下单可用。
此任务使用现有 client-kind 的 STARTING 状态，执行期间不可人工取消/抢占；最多等待命令的
10 秒上限及进程关闭，排队时仍可取消。不要误显示为可取消的 AutoJS engine。

| 结果码 | 含义 |
| --- | --- |
| `OK` | Node 满足要求，命令成功且至少一台 ready |
| `IPH_UNSUPPORTED_HOST` | 非固定 Termux Node 运行环境 |
| `IPH_NODE_VERSION_UNSUPPORTED` | Node 未达到 22，或版本无法确认 |
| `IPH_NOT_INSTALLED` | 固定安装路径不存在 |
| `IPH_UNSAFE_INSTALLATION` | 路径归属、链接或权限不符合要求 |
| `IPH_NOT_EXECUTABLE` / `IPH_EXEC_FAILED` | 包装器无法执行、解释器/依赖缺失或进程失败 |
| `IPH_INVALID_OUTPUT` | JSON、ready 字段或发现结果不可确认 |
| `IPH_NO_READY_DEVICE` | 枚举成功，但 readyCount 为 0 |
| `IPH_OUTPUT_TOO_LARGE` | 输出超过上限，已停止进程组 |
| `IPH_PREFLIGHT_TIMEOUT` | 命令达到 10 秒或任务剩余时间耗尽 |

## 目标 Pixel 的最小发布顺序

1. 用设备精确 Topic 的新鲜非 retained task-state + presence 再检查在线、空闲。
   不能用旧 retained 快照断言当前空闲；若有运行/排队任务、运维或远控会话，先协调窗口。
2. 经代码审阅后使用新 `vX.Y.Z`，不能覆盖既有 v2.1.30。
   沿用 `scripts/build-mobile-release.mjs` / `scripts/publish-mobile-release.mjs` 的
   HTTPS 制品、归档摘要、manifest 和逐文件摘要校验。手机无需访问 GitHub 或 npm。
3. 只为该 Pixel 创建独立环境 revision，在**完整保留已有白名单**的基础上加入
   `iph-order.preflight`。配置是覆盖语义，不能仅写一个新脚本导致旧功能失效；不把此能力加入默认配置。
4. 若通过 One Gate/Node Server 作为任务中心，需要其可信脚本目录先接受这个固定 ID/空参数契约。
   本补丁只更新 PC 兼容入口和 Mobile；没有修改服务器目录。配置了 `NODE_SERVER_BASE_URL` 时
   不可为了绕过目录而偷偷改用直连 MQTT。独立模式仍只能经既有认证控制入口/精确设备 Topic。
5. 通过现有管理部署接口创建有台账的 `GRACEFUL` 部署。
   部署会暂停任务接收、取消等待队列、关闭运维/远控会话；等待当前运行任务后才激活。
   激活会重启**共享 Node 客户端**，短暂中断 MQTT、心跳和事件监听，不能声称无影响。
   保留上一健康 release/revision；supervisor 约 90 秒内未就绪会自动回滚。
6. 部署前确认部署事件 HTTPS 回调健康；历史部署事件曾有 422，MQTT PUBACK 不等于后台落库。
   若回调仍失败，先修复/协调控制面，不能伪造部署记录或只凭 PUBACK 宣称生产成功。
7. 等待新版 info、当前 ONLINE/空队列，然后以显式目标、`LOW`、`preemptRunning=false`、
   空参数、30 秒任务期限下发一次预检，核对 taskId/traceId/设备一致的终态。
8. readyCount>0 后，再由负责业务聊天处理鉴权和外卖包接入；本预检不解锁任何支付或下单动作。

## 后续无依赖 iph-order 包（只有方案，不新增执行入口）

协作聊天交付的候选包（2026-12-10 最新修订）：`iph-order-termux.tar.gz`，20,092 字节，SHA-256：
`4e2588688c2192a162ad97e05652461499a0e323e149f51cdd1e1aa3fe0b33d5`。
此包不包含在 v2.1.31 预检版本中；此前记录的候选包摘要不再用于后续业务发布。
本地核对摘要及归档路径；包内入口为 `iph-order/app/shangou-order.js`，
Termux shell 启动器为 `iph-order/iph-order`。尚未在 Pixel 运行，也未验收其业务安全性。

以后把审核通过的纯 JS 包纳入一个**新的完整 Mobile release**，置于 release 内固定
`iph-order/` 子目录，在构建脚本显式复制并纳入同一 manifest 的逐文件哈希。
不要直接把这个独立 tar 当作 Mobile release：它没有客户端 manifest/激活结构，当前部署器不会接受。
手机无需 git pull、npm install 或任意 URL 脚本下载；升级客户端和业务代码都由受控制品完成。
此复制步骤和业务任务注册要等包定稿及后续授权再实现。

业务包之后以固定 Node 路径 + release 内固定 JS 入口调用，另定义严格业务参数白名单；
不得暴露 launcher 的任意 argv、`IPH_BIN`、PATH、URL 或可执行文件覆写。
本次不会运行包内 `--dry-run`，因为业务 dry-run 也可能读取/操作界面，不能冒充纯设备预检。

鉴权配置由业务聊天单独在手机私有目录准备：
`/data/data/com.termux/files/home/.config/one-iphone-ts/magpie.json`。
权限 `0600`、Termux 用户所有，父目录私有。字段名为
`baseUrl`、`gatewayKey`、`accessClientId`、`accessClientSecret`；不传正文、不输出值。
配置不得进入仓库、构建产物、MQTT 任务参数、共享环境 JSON 或线上日志；预检根本不读取它。

## 可能仍需手机本地处理的情况

- 若 Node <22：需受控升级 Termux Node；本任务不运行 pkg/npm/更新命令。
- 若包装器缺失/权限错误：需恢复此前审核过的 Termux 构建及固定包装器，不能复制 macOS 二进制。
- 若 readyCount=0：检查 iPhone 与 Pixel 的实际可达性和既有配对；首次信任/解锁/配对确认
  仍需人在 iPhone 上完成。仅 Pixel MQTT 在线无法证明 Apple 服务可达。
- SSH/ADB 都不可用且上述本地条件不满足时，现有白名单不能凭空获得远程 shell。
  不绕过白名单；由现场协助或恢复已有受控连接后处理。

## 首次发布与门禁检查：2026-12-10

- 代码提交 `155b97c` 已推送 `master`，不可变标签 `v2.1.31` 指向此提交。
- [发布流水线](https://github.com/OKFred/one-autojs6/actions/runs/48518689795) 成功：
  Linux Mobile 类型检查/测试、两次可重现构建和服务端发布步骤均通过。
  本地 PC 114 项测试及 Mobile/PC 类型检查通过。
- 管理后台发布接口只读复核：`v2.1.31 / PUBLISHED`，5,186,662 字节，SHA-256
  `db1f84dbf0ed816544616676bce70cf67dabfed9857b2b7f0a6bce94f892b260`。
- 已收到目标 Pixel 新鲜、非 retained 的空任务快照，心跳也恢复到在线窗口；
  静态信息仍报告 `v2.1.30 / development / r14`。
- **手机部署和重启未执行**。管理后台部署台账仍为 `v2.1.22 / development / r2`，
  没有保存手机当前 r14 的完整配置。旧发布曾由本地 ADB 预分发；临时 r14 备份已清理。
  当前管理部署会写入整份环境 JSON，因此直接套用 r2 会丢失手机现有设置。
- ADB 当前没有已连接设备；现有手机任务/运维白名单没有读取配置正文的能力。
  需恢复已有受控 ADB/Termux SSH 连接或取得可信的当前 r14 配置，完成管理台账对齐后，
  再继续 GRACEFUL 激活和真机预检。不开放任意 shell、不猜测旧配置、不伪造部署成功记录。
- 还需在受控任务入口确认新脚本 ID 的支持；本轮没有修改 `node_server`，
  没有传递业务凭据、执行外卖包或操作 iPhone。

## 后续浏览器部署与自动回滚：2026-12-10

- 找回历史配置归档，按当时导出格式计算的摘要与 r14 导出记录一致。
  用户明确允许以该完整历史配置覆盖；这不等于已重新读取手机当前配置正文。
- 在完整保留历史配置字段、原有 10 项脚本和 TikTok 发布确认门禁的基础上，
  仅新增 `iph-order.preflight` 白名单。通过浏览器保存为 `development / r3`，
  对后台返回的完整配置逐字段校验一致；设备本地密钥和状态目录未覆盖。
- 部署前收到目标手机实时、非 retained 的空队列快照，并确认在线。
  通过管理后台创建 GRACEFUL 部署
  `831a19d1-6e91-41e7-9e30-0116bcbd2a57`，目标为 `v2.1.31 / development / r3`。
- 手机依次回传 STAGING、DRAINING、ACTIVATING；新版未通过启动健康门禁，
  supervisor 自动回滚。MQTT 与迁移后的生产后台均确认
  `ROLLED_BACK / HEALTH_CHECK_FAILED`，不能将这次升级标记为成功。
- 回滚后实时 info 确认为 `v2.1.30 / development / r14`，原发布摘要仍为
  `9e141cdc742a73f9fe20e6f916f38570a20523aa87d09e0fcbf4a8671931687f`，
  原 10 项可信脚本完整，客户端会话已更新并恢复心跳。
- 经现有 PC 独立兼容接口执行只读 `app.version.check`：任务
  `46d85ab2-9fda-478e-85ec-78d885661873` 得到 `SUCCESS / OK`，AutoJS6 为 `6.7.0`。
  此次检查核验了 MQTT 下发、AutoJS 执行和结果匹配；未创建 One Gate 任务记录，
  不把独立模式结果误称为生产任务表落库。
- 新版失败根因尚未确定。回滚后管理连接也出现短暂重连，现有固定运维白名单
  没有读取 supervisor 启动日志的能力，ADB 当前也没有已连接设备。
  在取得受控启动日志或恢复既有设备维护连接前，不盲目重试、不放宽健康门禁，
  不新增任意 shell。`iph-order.preflight` 尚未真机执行；没有运行外卖包或操作 iPhone。

## ADB 恢复、脱敏日志与部署验收：2026-12-10 至 2026-12-11

- ADB 重新连接后读取了手机当前 r14：完整文件 SHA-256 为
  `d45f34fb45259702d4d436ad617d1b68ed10cbeb6f943b07b68c0d1649f26dd0`，
  与历史恢复配置一致；r3 保留其全部字段，仅新增包含原 10 项能力的 11 项白名单。
- 修改前在手机部署根目录的 `recovery-startup-*` 私有目录备份 bootstrap、设备配置、
  环境修订、本地密钥、持久状态、active 和 previous-healthy。备份目录为 `0700`，
  不把密钥或完整设备标识导出到仓库、MQTT 或浏览器。
- 升级独立 supervisor 为 `1.0.2`，没有覆盖不可变 v2.1.31 制品，也没有修改 node_server。
  最终部署文件 SHA-256：
  `23f0c062c32e2acd8a1c9a29165c9aa5498f06ddf45b1e2ca5d4a273021f2aeb`。
  `logs/supervisor/startup.jsonl` 只记录生命周期、白名单错误类型/代码、清单内源码位置、
  退出码和信号；不保存原始 stderr、环境值、命令输出或源码片段。文件 `0600`，
  约 1 MiB 轮转并只保留一份历史；单行输入和堆栈数量有界。
- 同时处理 spawn error、已退出进程的等待，以及 ready 文件与进程退出之间的竞争。
  环境构造同步失败也进入回滚；回滚在 SIGTERM 后继续确认退出，必要时 SIGKILL，
  不能在候选进程仍存活时启动上一版本。未放宽 90 秒健康门禁。
- 通过原管理后台创建第二次 GRACEFUL 部署
  `d6b0c3c0-55fe-4add-b75b-eabaad8be62e`。23:47:30 启动 v2.1.31，
  23:47:48 写入 READY（约 18.5 秒）；后台显示 `SUCCEEDED / DEPLOYMENT_READY`。
  当前为 `v2.1.31 / development / r3`，回滚组合仍为 `v2.1.30 / development / r14`。
- **此前健康失败未复现，历史根因仍不能确定。** 原 stdout/stderr 被丢弃，不能把本次成功
  归因于某个未经证实的业务修复；本次已确认并修复的是可观测性和上述回滚边界。
- 最终 ADB 校验：仅一个客户端进程；1,285 个 manifest 文件全部匹配；原 r14 文件、
  两个本地私有配置文件、TikTok 发布幂等账本均与备份逐字节一致；结果 outbox 为空。
- 现有 PC 独立认证控制器仅绑定本机的临时验收入口：无令牌/错误令牌均返回 401。
  `app.version.check` 任务 `2754823c-a9cf-4680-b82d-a78f41303f9e`
  返回 `SUCCESS / OK`，AutoJS6 `6.7.0`；设备、脚本、taskId 和 traceId 匹配。
  最终 supervisor 补丁重启后再验任务 `c36714f4-bd0b-4810-8a52-341eef765b87` 同样通过，
  最新任务快照为空队列，心跳在在线窗口内。
- `iph-order.preflight` 任务 `043191f6-28e8-4f49-937c-a8a75504667d`
  正确回传 `FAILURE / IPH_UNSAFE_INSTALLATION`：Termux Node `v24.18.0` 满足版本要求，
  但 Termux `files` 与 `home/.local` 目录实际为 `0777`，被既有安全校验拒绝。
  没有修改这些共享目录权限、放宽安全校验或执行 `iph devices`；readyCount 尚未确认。
  此结果不能称为 iPhone 业务接入成功。
- PC 114 项测试、Mobile 测试及两端类型检查通过；手机隔离测试验证异常退出回滚、
  环境构造失败回滚及忽略 SIGTERM 后的强制终止。Windows 跳过的 Linux 集成测试
  已另外在手机隔离临时目录执行。验收入口已关闭，未发布 TikTok、切换网络或操作 iPhone。
- 本轮未声称覆盖 supervisor 自身或系统在激活事务中途崩溃的恢复；残留 pending 的
  启动恢复仍是独立待办。本次验证的是 supervisor 存活时的候选启动失败/超时回滚。

## 结算预览任务 `iph-order.preview`（v2.1.32）

目标 Pixel 环境需显式启用此 ID；默认配置不启用，不新增 `node_server` 能力。
使用现有认证 PC 兼容入口，通过 MQTT 下发。例如：

```json
{
  "scriptId": "iph-order.preview",
  "params": {
    "previewId": "11111111-1111-4111-8111-111111111111",
    "shop": "示例店",
    "items": ["示例商品"],
    "pref": "不辣",
    "budgetFen": 3450
  },
  "priority": "LOW",
  "preemptRunning": false,
  "timeout": 300
}
```

- `previewId` 用唯一 UUID v4，同一个 ID 在设备私有记录中仅尝试一次。超时、失败或动作不确定时，
  先人工核对购物车；不能自动重试，不把不确定动作当作未发送。
- 复用交付包的 iPhone 发现、目标应用/闪购阶段识别和结算核对方式，将生产路径限定为规则动作。
  只有唯一 ready iPhone、唯一目标和可核实空购物车才继续。不启用交付包的任意 CLI 参数、
  自动清空、截图、模型点击、选址、提交或支付分支。
- 对潜在点击在最新树里核对前台 App、页面、目标 ID、文字和位置；到达结算即停止操作。
  商品数量、所需口味与含费总价均可核实才报告成功。只回传结算是否已验证、总价分、件数及
  永不提交/支付标志；不返回读屏、设备序列号、地址、截图或 stderr。
- 在确认的目标应用首页等候闪购入口；入口仍不可确认时只重启目标应用一次并重新读取。
  重启后仍找不到入口返回 `IPH_PREVIEW_ENTRY_NOT_FOUND`；如果已经在闪购首页就直接继续。
  店铺页、结算页、读屏失败或动作结果未知不触发该重试。
- Magpie 仅做启动前可用性检查（固定 HTTPS `/v1/models`），不接收读屏或商品数据。
  Pixel 的 `.config` 父目录原权限较宽，生产配置固定放在 `~/.one-autojs6-private/magpie.json`，
  目录 `0700`、文件 `0600`、Termux 用户所有。不得通过任务、模板或制品传递或覆盖。
- 不改变已有预检的 10 秒窗口或 supervisor 90 秒健康门禁。通过 GRACEFUL 部署，保留上一健康组合。

### Pixel 真机验收（2026-12-11）

- 不可变发布 `v2.1.32`（`d49e3dd`）通过[发布流水线](https://github.com/OKFred/one-autojs6/actions/runs/48599195946)。
  `d0735898-2573-4748-a092-a474a264949e` 经 GRACEFUL 部署，约 2.5 秒通过启动健康门禁，
  后台记录 `SUCCEEDED / DEPLOYMENT_READY`。当前是 `v2.1.32 / development / r4`，
  上一健康组合 `v2.1.31 / development / r3` 可回滚；ADB 逐字段核对原配置无需迁移，
  原 11 个脚本完整，r4 只新增 `iph-order.preview`。
- Pixel 私有文件载入原有设备专用 Access 与 Magpie 凭据；从 Pixel 请求 `/v1/models` 返回 `200`，
  日志和任务均未携带凭据或 iPhone 界面数据。旧 `app.version.check` 回传成功，原预检 `readyCount=1`。
- MQTT 真机预览 `e73cd7be-d38e-4584-976d-145395f81133` 回传
  `FAILURE / IPH_PREVIEW_STAGE_UNCONFIRMED`。未到结算，未发送点击、未改购物车、未提交或支付。
  之后只读核对确认前台目标应用，但没有在当前无障碍树检出支持的闪购极速版入口或闪购页面标志。
  该版本需要人工打开目标应用闪购首页后再尝试，并按需核对购物车；不自动重放第一次预览。

部署前的 Mac 有线验证：`iph 0.1.10` 报告 1 台 USB ready。真机的目标应用首页
使用「首頁 / 我的 / 消息」导航组合，原先严格的搜索标记不能识别；补充该组合后，入口首次
未出现，执行一次 `launch --restart` 后读到入口。诊断在发送点击前结束，未进入闪购、修改购物车、
提交或付款。此结果只验证启动恢复分支，不代表结算通过。

入口恢复修复发布 `v2.1.33`（`85b3a53`，[发布流水线](https://github.com/OKFred/one-autojs6/actions/runs/48601738231)）
已于 2026-12-11 通过 GRACEFUL 部署 `e49b70ff-f288-455e-a670-1af074c7721a`，
后台记录 `SUCCEEDED / DEPLOYMENT_READY`。当前 `v2.1.33 / development / r4`，自动回滚组合
`v2.1.32 / development / r4`。ADB 验证 r4 摘要不变、12 项能力保留、只运行一个客户端、
私有鉴权文件权限未变，手机上的入口恢复代码与发布清单一致。
MQTT `app.version.check` 回传 `SUCCESS / OK`，临时验收入口已关闭；未运行外卖预览或操作 iPhone。
