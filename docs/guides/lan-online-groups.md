# 在线群组

在线群组把同一局域网内的 WorldBase 实例连接成一个去中心化的协作空间。它复用桌面端群组入口，但和本地 Agent 群组是两套数据：

- 本地 Agent 群组：由 `agentGroup.*` / `group.*` 管理，执行多 Agent 讨论。
- 在线群组：人类成员加群、群聊（真人之间可以互相 @）、文件传输、成员加入自己的 Agent，以及对 Agent 的跨用户委派。

## 分层

局域网相关的功能都在 Rust harness 进程里：发现、实例之间的加密通道、在线群组的业务和存盘、`19527` 接口。Electron 这边不开任何端口：主进程把窗口的调用转成 RPC，替 harness 做只有宿主能做的事，界面画在窗口里。

| 层 | 位置 | 职责 |
| --- | --- | --- |
| 发现 | `harness-rs/crates/lan/src/lib.rs` | UDP 组播通告与探测、对等方快照、过期清理 |
| 加密通道 | `harness-rs/crates/lan/src/channel/` | 证书和记录、`19529` 上的双向 TLS 服务端与客户端、对每台设备的判定（能不能连、是不是新设备） |
| 宿主桥接 | `harness-rs/crates/lan/src/bridge.rs` | harness 里的局域网服务向宿主提请求、发通知的约定 |
| 在线群组 | `harness-rs/crates/online-groups` | 群组持久化、邀请/申请、消息与附件、成员同步、委派状态机 |
| LAN API | `harness-rs/crates/lan-api` | `19527` 上的项目、AI、系统、IM 接口，资源代理和子项目的反向代理 |
| 接线与派发 | `harness-rs/crates/core/src/lan.rs` | 持有上面三个服务；按方法名派发 `lan.channel.*`、`lan.api.*`、`onlineGroups.*`；决定什么时候通告 |
| Electron 主进程 | `apps/electron/electron/main-process/lan-bridge.ts`、`apps/electron/electron/main-process/ipc.ts`、`apps/electron/electron/main-process/services.ts`、`apps/electron/electron/main-process/rust-harness-client.ts`、`apps/electron/electron/main.ts` | 把 25 个 `onlineGroups:*` IPC 通道转成 RPC；启动和停止；回答 harness 的宿主请求，并把 `onlineGroups.changed` 转给窗口 |
| 只有宿主能做的事 | `apps/electron/src/main/local-agents/online-group-runtime.ts`、`apps/electron/src/main/im/im-gateway-service.ts` | 跑本机的命令行 Agent；IM 入站消息的连接器解析和回复生成 |
| 管理弹窗 | `apps/electron/src/renderer/components/chat/layout/OnlineGroupsDialog.vue` | 发现、建群、邀请、待处理；不承载聊天 |
| 群聊面板 | `apps/electron/src/renderer/components/chat/panel/ChatPanelContainer.vue` | 复用主消息流、输入框和附件；本地群与在线群共用 |
| 成员栏 | `apps/electron/src/renderer/components/chat/layout/GroupMembersPanel.vue` | 常驻群成员列表、标题右侧的“添加 Agent”入口、成员下方的“审批”与“入群申请”；内容放不下时整栏滚动 |
| 添加 Agent | `apps/electron/src/renderer/components/chat/layout/OnlineGroupAddAgentDialog.vue` | 成员栏里点“添加 Agent”打开的弹窗：自己的 Agent 和本机命令行平台，可搜索，逐个加入 |
| 命令行 Agent 的群内名字与角色说明 | `apps/electron/src/renderer/components/chat/layout/OnlineGroupCliAgentDialog.vue` | 在“添加 Agent”里选中一个本机命令行平台后打开：起一个群里没人在用的名字、写明它在群里是什么角色，确认后才入群 |
| 群名片与管理员 | `apps/electron/src/renderer/components/chat/layout/OnlineGroupProfileDialog.vue` | 成员栏里自己卡片上的铅笔：编辑名片，群主在这里设置管理员 |
| 群聊设置 | `apps/electron/src/renderer/components/chat/layout/OnlineGroupSettingsDialog.vue` | 群名称/图标/说明、加群方式、退出或解散群组 |
| 身份名片 | `apps/electron/src/renderer/components/chat/layout/OnlineIdentityCard.vue`、`apps/electron/src/renderer/components/chat/layout/OnlineIdentityFields.vue` | 名片的展示与四个字段的编辑，上面几处复用 |
| 身份标记 | `apps/electron/src/renderer/components/chat/layout/OnlineGroupTrustMark.vue`、`apps/electron/src/renderer/components/chat/layout/online-group-trust.ts` | 设备卡片和入群申请上的“新设备”“身份已变更”标记与安全码；点「信任新身份」之后的三种提示 |
| 点名 | `apps/electron/src/shared/online-group-mentions.ts` | 一条消息 @ 到了哪些真人、是否 @ 到本人；主进程和渲染层共用同一套写法 |

“加入群组”和“我的群名片”是两个独立的对话框：前者管局域网发现和找群，后者只在某个群里面打开，只管这张名片和管理员。

窗口到 harness 只有转发，没有业务。主进程按 `lan-bridge.ts` 里的一张表把 25 个 `onlineGroups:*` IPC 通道逐个注册，窗口传来的参数原样按位置排成数组，先确保 harness 在线、在线群组已经启动，再调用 RPC `onlineGroups.<action>`；返回值和错误文案原样交回窗口。通道名和 RPC 名只有一处写法不同：`onlineGroups:acknowledge-peer` 对应 `onlineGroups.acknowledgePeer`。只有两处不是原样：`sendMessage` 的第三个参数（附件）没传时补成空数组，`setViewedGroup` 不带回返回值（RPC 答的是 `null`）。反方向有两样：

- harness 里的群组有变化时发一帧 `host_event`（事件 `onlineGroups.changed`，载荷 `{ action, groupId? }`；100 毫秒内的变化合并着发，同一个群只发一次），主进程把它原样转成 `onlineGroups:changed` 广播给窗口。`action` 是 `group-left` 或 `group-deleted` 时，主进程同时删掉那个群的命令行 Agent 的临时目录。
- harness 需要只有宿主才有的东西时发宿主请求（跑一个 Agent、读 AI 设置、处理一条 IM 消息），主进程答了它才继续，见[宿主请求](#宿主请求)。

三个服务都跟着 harness 进程走，每个 harness 进程只启动一次：应用启动时 harness 就绪后主进程就调 `onlineGroups.start`，不管用不用在线群组；harness 崩溃或者原地重启，新进程就绪时再调一次。窗口的每次调用都先确认 harness 在线、在线群组已经启动，所以 harness 被杀之后，窗口的一次调用把它拉起来，新进程就绪时主进程再启动一次在线群组：端口换成新的，上一个进程写到盘上的身份还在。退出应用时调 `onlineGroups.stop`，用的是 `callRunning`，不会为了它把已经退出的 harness 拉起来。第一次启动之前，harness 不监听任何局域网端口。

端口被占不算启动失败。`19529` 或 `19527` 没绑上时，`onlineGroups.start` 照常答完，那一项是 `listening: false` 加上原因，其余照常启动；应用启动时主进程为没绑上的那一个打一行警告（`The online-group channel is not listening:` 或 `The LAN API is not listening:`），在 harness 重启之前不会再试。启动时主进程还打一行两个端口的日志（`LAN API is on port …; the online-group channel is on port …`），令牌不写进日志。主进程里和局域网有关的只剩拼 `19527` 的访问地址（二维码用的项目链接）。

首次使用时需要允许系统防火墙放行三个端口，并确保设备处于同一子网。TCP `19529` 是实例之间的加密通道，在线群组必需；TCP `19527` 是其它局域网接口（项目、AI、系统等），在线群组不使用它；UDP `19528` 是发现组播。macOS 还需要允许世界访问“本地网络”，见[发现不到其他设备](#发现不到其他设备)。三个端口各管什么、哪些是明文，见[传输加密](#传输加密)。

## 发现协议

发现只在 harness 里做，窗口不单独查它：对等方列表在 `onlineGroups.state` 返回的 `discovery` 里，随状态一起更新。

- 组播地址：`239.255.76.87:19528`。
- 报文：JSON，当前 `version = 1`，`kind = announce | probe`，一个数据报最多 16 KiB。
- 节奏：启动时广播 probe + announce，之后每 3 秒 announce；收到 probe 立即回复 announce。
- 过期：12 秒未收到广播的对端从快照移除；最多记 256 个对等方。
- 线程：发现跑在自己的线程 `worldbase-lan-discovery` 上，阻塞收包，读超时 400 ms。每次超时醒来检查一遍是不是该发通告了，所以空闲时每秒醒两三次、各读一次；这些不占 Tokio 的运行时。发现线程自己费多少 CPU 没有实测过，见[空闲开销](#空闲开销)。
- 网卡：启动时列出本机的私有 IPv4 地址（macOS/Linux 用 `getifaddrs`，Windows 用 `GetAdaptersAddresses`），在每张网卡上加入组播，并从对应网卡发通告，最多 8 张；没有私有地址时退回系统默认网卡。Windows 上 Hyper-V / WSL、Tailscale / OpenVPN 等虚拟网卡排在 Wi-Fi / 以太网之后，避免默认路由把组播送进虚拟网卡。
- 广播内容：实例 ID、显示名、头像、身份卡背景、标签、基地址（`https://<局域网 IP>:19529`）、版本、主机名、能力标签（含 `worldbase.tls/v1`）和实例证书（公钥）。通告带证书，不带群：`groups` 字段恒为空数组，公开群组摘要不再广播。
- 广播绝不包含私钥、群组访问令牌、邀请令牌、消息、文件或 Agent 私有人设。
- 广播本身是明文的。证书是公钥，用来在之后的加密连接里核对对方的身份，见[传输加密](#传输加密)。

通告不归窗口管，由 `harness-rs/crates/core/src/lan.rs` 统一发布：第一次启动在线群组之后开始；用户点「停止发现」、或者加密通道没在听时停止（否则别的设备看得到它却连不上）。之后每次 `onlineGroups.*` 和 `lan.channel.*` 调用、每次 `onlineGroups.changed` 事件、以及每 30 秒，核对一遍要通告的内容，变了才更新。发现开着、通道也在听，而发现服务停了时，同一次核对把它启动起来。所以启动过在线群组之后，发现服务停了会被 harness 再启动；要让它停，只能点「停止发现」。

发现服务自己有一组 RPC（`lan.discovery.start`、`lan.discovery.update`、`lan.discovery.stop`、`lan.discovery.status`、`lan.discovery.refresh`），还在 harness 里，属于 `desktop` 域，但 Electron 已经不调它们。

发现可以“在运行”却收发不通，所以 `discovery` 用两个字段报告失败：`error` 是原始的系统错误文本，`errorKind` 说明卡在哪一侧，界面据此给出可操作的解释而不是把系统错误直接甩给用户。

| `errorKind` | 含义 | 何时清除 |
| --- | --- | --- |
| `send-failed` | 广播发不出去，其他设备看不到这台机器 | 某一次广播发送成功 |
| `receive-failed` | 读不到对方发来的数据报 | 成功收到一个数据报 |
| `channel-failed` | 加密通道没在听（比如 `19529` 被别的程序占着），别的设备发现了本机也连不上 | 加密通道启动成功 |

前两种互不影响：收到对方广播不代表自己的广播发得出去，所以不会因为收到数据报就清掉 `send-failed`。收发出错和通道没起来同时存在时，`error` 里两行都有，`errorKind` 先说收发的那一侧。

### 发现不到其他设备

先看「群组 → 加入群组」里的状态行，它会直接说明是哪一种情况：

- **系统拦截了广播**（macOS 最常见）。被拦时 `sendto` 直接失败，典型错误是 `No route to host (os error 65)`，harness 一个字节都收发不到。macOS 判断“是谁在访问本地网络”看的不是应用名，而是**实际发起网络访问的那个进程的可执行文件**，所以要在「系统设置 → 隐私与安全性 → 本地网络」里放行的是正在运行 WorldBase 的那个应用：
  - 安装版是 `WorldBase.app`。它目前是 ad-hoc 签名，主程序和原版 Electron 共用同一个可执行文件 UUID，所以系统列表里对应它的条目很可能显示为“Electron”；只允许 WorldBase 一项可能仍然不通，把“Electron”那一项也允许（或用「−」删掉后让它重新请求）再试。这一条来自对可执行文件和授权记录的比对，还没有在装好应用的机器上验证过。
  - 开发模式（`pnpm electron:dev`）下是**启动它的编辑器或终端**：从编辑器的集成终端启动时，系统把 Electron 归在编辑器名下（比如 Zed、VS Code），授权列表里应该允许的是那个编辑器。
  - 应用或编辑器在运行期间自动更新过，磁盘上的可执行文件就换了，而系统缓存的还是旧的那一个，于是“已经允许”也对不上。这种情况下把该应用彻底退出再重新打开，再点「刷新」。
  - 由 launchd 直接拉起的非应用进程不在这项策略的管辖范围内，所以用脚本或定时任务做的探测“能通”，不能说明应用自己能通。
- 应用是 ad-hoc 签名的，macOS 靠代码签名识别应用身份，所以**每次替换 `.app`（升级、重装）后权限都可能失效**，需要重新允许。macOS 27.2 起可以在同一页面用「−」删掉旧条目再重新添加。
- 「刷新」在发现出错时会关掉再重新打开发现套接字，权限和防火墙规则对新建的套接字生效；发现正常时只读状态，不丢已发现的设备。
- 状态行的第二段是“未检测到局域网地址”：通道报不出本机地址。加密通道没在听时是这样；这台机器没有私有 IPv4 地址（比如网络只分了 IPv6 地址）时也是这样，这时本机不通告，harness 也不启动发现，谁都看不到。
- **Windows 上仍然看不到其他设备**：确认当前网络被 Windows 识别为“专用网络”，并在「Windows 安全中心 → 防火墙和网络保护 → 允许应用通过防火墙」里允许 `worldbase-app-server.exe`（安装目录的 `resources\harness\` 下）通过专用网络。真正收发局域网报文的是这个 harness 子进程，只放行 `WorldBase.exe` 不够；它需要 UDP `19528` 和 TCP `19529`。如果装了 Hyper-V / WSL、VPN 或代理软件，还要确认它们的虚拟网卡没有接管实际使用的局域网。
- 两台设备都开启了发现仍然互相看不到：检查是否在同一子网、系统防火墙是否放行专用网络上的 WorldBase，以及 VPN / 代理软件的 TUN 模式有没有接管组播路由（`route get 239.255.76.87` 应指向局域网网卡）。
- 设备出现在列表里，下面却没有群：群列表不是广播来的，是发现之后经加密连接读的，会比设备晚一小会儿；对方没有群，或者关着「向局域网展示我的群组」时，列表也是空的，卡片下方没有提示。卡片下方写着“群列表读取失败”时，发现是通的，但到对方 `19529` 的加密连接没有成功：先检查对方防火墙是否放行 TCP `19529`，放行后本机会自动重读；仍然不行时，按冒号后面的原因对照[卡片下方的提示](#卡片下方的提示)。

## 传输加密

实例之间只走双向 TLS：连接的两端都出示证书，请求方是谁由证书决定。发现广播仍然是明文，里面只有设备，没有群；对方的群列表在发现设备之后经加密连接读取。

| 端口 | 用途 | 加密 |
| --- | --- | --- |
| TCP `19529` | 实例之间唯一的通道：邀请、申请、消息、附件、成员同步和读取对方的群列表 | 双向 TLS，TLS 1.2 及以上 |
| UDP `19528` | 发现组播 `239.255.76.87:19528` | 明文 JSON |
| TCP `19527` | 其它局域网接口：项目、AI、系统、IM、资源代理和子项目的反向代理，浏览器也会读 | 明文 HTTP |

`19527` 上不提供 `/api/online-groups`。发给其它实例的地址只接受 `https:` 和本机或私有网段的地址，`http://` 的地址直接拒绝；没有回退到明文的路径。

### 身份与信任

- 每个实例有一张自签证书，`CN` 是实例 ID。密钥是 ECDSA P-256，签名算法 SHA-256，证书有效期 10 年，由 harness 在第一次启动时生成，不经过证书颁发机构。
- 证书和私钥存在 `<userData>/online-groups/tls-identity.json`，是一份 JSON，四个键：`instanceId`、`certificate`（PEM）、`privateKey`（PKCS#8，PEM）、`fingerprint`（证书 DER 的 SHA-256，小写十六进制）。只有生成新身份时才写这个文件；以后每次启动都读回它，读不出来、私钥和证书对不上、记的实例 ID 和现在不一样、或者已经过期超过 30 天，才生成一张新的。
- 被接受的证书要同时满足：能解析；主题只有 `CN` 一个字段；`subject` 和 `issuer` 相同，签名能用它自己的公钥验证；`CN` 符合 `^[A-Za-z0-9_-]{1,64}$`；在有效期内。不走证书链，由别的 CA 签发的证书不算身份。
- 一张证书两头通用：连对方时出示，对方连进来时也必须出示。私钥不出本机，证书随通告发出。
- 请求方是谁只取自证书的 `CN`。请求体里写的发送方 ID 和它对不上时，整个请求被拒绝。
- 第一次见面就信任，不问用户：本机按实例 ID 记下第一次见到的证书指纹，之后和它正常互通。这是有意的取舍，原因和代价见[新设备标记和安全码](#新设备标记和安全码)。
- 之后同一个 ID 带来另一张证书，连接就被拒绝，直到用户在「群组 → 加入群组」里对这台设备点「信任新身份」。
- 连接的两个方向用的是同一份记录。本机连对方时先核对对方的证书，通过之前不发出任何请求内容；对方连进来时同样核对它出示的证书，每个请求都核对一次。
- 本实例自己的证书在启动时就已经记下，别人拿另一张证书冒用本实例的 ID 会被拒绝。
- 发给其它实例的地址只接受 `https:` 和 `localhost`、回环地址、私有网段（`10/8`、`172.16/12`、`192.168/16`）、`::1`、`fc00::/7`；链路本地地址、公网地址和其它域名一律拒绝。

### 新设备标记和安全码

局域网里每来一台新设备都先弹框确认，多数人就干脆不开这个功能了。所以第一次见面没有确认框：谁先出现就记谁，直接能互通。代价是第一次见面分不出真假，所以本机不把这次信任当成“已经核实”，而是把它做成看得见的标记，让人自己决定什么时候核对。

| 标记 | 什么时候出现 | 什么时候消失 |
| --- | --- | --- |
| 新设备 | 第一次记下这台设备之后的 7 天内 | 过了 7 天，或者点了「认识了」 |
| 身份已变更 | 点「信任新身份」之后，确实换成了一张新证书 | 点了「认识了」，没有时间限制 |

标记只是标记：带标记的设备照样可以互通，不因为“新”被拒绝任何事。它出现在三处：发现页的设备卡片上；「待处理」里它发来的邀请和入群申请上；群成员栏“入群申请”的那一行上。

安全码用来分清真假：

- 怎么算：对证书的指纹再做一次 SHA-256，取前 6 字节，写成 12 个大写十六进制数字，四位一组，例如 `7F3A 91C2 05BD`。证书换了，安全码就换。名字可以随便起，安全码凑不成指定的那一个：要让一张证书的安全码恰好等于另一张的，平均要试 2^48 次。
- 在哪显示：发现页的状态卡片上是本机的「本机安全码」；设备卡片上，只要通告里的证书核对得出来，就显示它的「安全码」；邀请和入群申请上显示对方发出时用的那个。
- 怎么核对：当面或者另找渠道，让对方看自己屏幕上的「本机安全码」，和这边它那张卡片上的「安全码」比对。一致，说明这边记下的证书就是那台电脑正在用的。
- 「认识了」：在带标记的设备卡片上点它，本机记下时间，标记去掉，这台设备不再被标；直到它的证书又变了，才出现“身份已变更”。它不改变任何权限，点不点，这台设备都一样能互通。

该警惕的情况：

- 一台并不认识的“新设备”，尤其是名字看着眼熟。重装系统会换实例 ID，所以同事重装之后也会显示为新设备，这一点和冒充分不开，只能靠安全码。
- 卡片写着证书和之前的记录不一致。可能是对方真的换了证书（证书文件丢了或者坏了），也可能是有人在网络上伪造通告。先核对，再点「信任新身份」。
- 邀请或入群申请上的安全码，和对方屏幕上的对不上：不要接受。
- 点「信任新身份」之后出现一条不消失的警告：新证书不是在它原来的地址上拿到的，见[换证书之后](#换证书之后)。

### 换证书之后

实例 ID 没变、证书变了（`tls-identity.json` 丢了或者坏了，或者有人拿它的实例 ID 另做了一张证书在通告），这台设备就不能互通了：本机不连它，也不接受它连进来。发现页上它的卡片下方写着“对方的身份证书和之前记录的不一致，已拒绝连接”，下面有「信任新身份」。

点下去的时候，证书不从通告里取，只从设备本身取。通告谁都能发，发通告的人不一定拿得出对应的私钥；能在 TLS 握手里证明持有私钥的才算。本机按顺序找三个地方：

1. 记录里它上一次证明自己的地址。
2. 本机持有的群里，它作为真人成员的那几行里最近写入的一行所写的地址。
3. 它现在通告的地址。

每一处只做握手，不发任何请求；握手里出示的证书要能读、在有效期内、名字就是这台设备的实例 ID，才算找到。第一个有应答的地方定结果，每处最多等 5 秒。只有第一处算“已知”：群成员行的地址别的成员也写得进去，和通告一样不能作数。

| `trustOutcome` | 意味着 | 界面 |
| --- | --- | --- |
| `replaced` | 在记录里的地址上拿到了新证书，已经记下代替旧的 | 一条会消失的提示：“已记下「…」的新身份（在它原来的地址上核对的）。” |
| `kept` | 对方仍然用原来那张证书应答，没有换证书；是网络上那份通告用了别的证书。记录没换，只把应答的地址记下 | 一条会消失的提示：“「…」仍然用原来的证书应答，没有换成新身份。……它仍然不可信，稍后再试。” |
| `replaced-elsewhere` | 换了证书并已记下，但它不是在记录里的地址上出现的，而是在群成员行的地址或通告的地址上 | 常驻的警告，带上新的安全码，直到下一次操作：“……无法排除是别人冒充。请当面或另找渠道核对安全码 ……；对不上就不要相信它发来的内容。” |

三种之外是失败，失败时记录一点没动：

- 三个地址上都没有能证明是它的应答（通常是设备离线）：提示“没有找到这台设备，没有改动：它原来的地址和现在通告的地址上，都没有能证明是它的应答。”
- 应答出示的证书不在有效期内或者无法核对：提示“这台设备的证书不在有效期内或无法核对，没有改动。”

换成功之后，这台设备标“身份已变更”，直到点「认识了」；本机立刻重读它的群列表，并把所有群同步一遍，补上证书存疑期间落下的消息；原来那张证书从此被拒绝。

### 群列表

- 广播里只有设备。`groups` 字段恒为空数组；旧版本的通告里即使带着群，也会被丢掉。
- 设备的证书核对通过（`link` 为 `secure`）之后，本机经加密连接 `GET /api/online-groups/profile` 读它的群列表，所以设备下面的群会比设备晚一小会儿出现。
- 读到什么由对方的「向局域网展示我的群组」开关决定，这个开关默认开着：开着时返回它所在的所有群组（最多 30 个）的摘要，关着时返回空列表。
- 读到的列表缓存 8 秒；读失败后 15 秒内不再重试。失败的原因显示在对方卡片下方。
- 设备变成不能连的状态（下表里 `secure` 之外的任意一种）时，本机不再向它发任何请求，之前读到的群列表也不再显示。

### 卡片下方的提示

在「群组 → 加入群组」的发现页里，本机按每台设备的通告和自己的记录，把它记成四种状态之一（`link`）。`secure` 表示可以互通：证书有效，名字和通告的实例 ID 对得上，指纹和本机记录的一致。其余三种状态下不能勾选邀请，也不能申请加入，本机也不向它读取群列表。卡片下方会出现的话只有下面四种：

| 状态 | 卡片下方的话 | 意思 | 该做什么 |
| --- | --- | --- | --- |
| `outdated` | 对方的 WorldBase 版本过旧，不支持加密通信，无法互通。请让对方升级。 | 通告里既没有证书，也没有 `https` 地址，是不支持加密的旧版本。 | 让对方升级，见[与旧版本互通](#与旧版本互通)。 |
| `invalid` | 对方的身份证书无效，已拒绝连接。 | 证书读不出来或者过期；证书上的名字和通告的实例 ID 对不上；有 `https` 地址却没有证书；有证书却没有 `https` 地址。 | 没有可点的操作。 |
| `untrusted` | 对方的身份证书和之前记录的不一致，已拒绝连接。确认对方确实重装或更换了设备，再信任它。 | 这个实例 ID 这次带来的证书，和本机之前为它记下的不一样。 | 通过别的途径向对方确认，确实重装或更换了设备，再点「信任新身份」；证书只从对方设备本身取，结果有三种，见[换证书之后](#换证书之后)。确认不了就不要点。 |
| `secure`，群列表没读到 | 群列表读取失败：{error} | 设备能发现，证书也核对通过，但读群列表的请求失败了；冒号后面是原因。 | 这台设备仍然可以勾选邀请。原因是超时或连不上时，检查对方防火墙是否放行 TCP `19529`；原因里有 `HTTP 401` 时，是对方记下的本机证书和本机现在这张不一致，要对方在本机的卡片上点「信任新身份」。 |

### 与旧版本互通

v1.7.6 及更早的版本不支持加密，和当前版本无法互通，两边都要升级。本机按通告里的证书和地址，把每台设备判成四种 `link`：

| `link` | 通告长什么样 | 能不能互通 | 本机怎么做 |
| --- | --- | --- | --- |
| `secure` | 有证书，也有 `https` 地址；证书有效，名字就是通告的实例 ID；指纹和记录的一致，或者是第一次见到 | 能 | 读它的群列表，可以邀请，也可以申请加入 |
| `untrusted` | 同上，但指纹和记录的不一致 | 不能 | 拒绝连接，也不向它发任何请求；卡片下方有「信任新身份」 |
| `invalid` | 带了证书或 `https` 地址，但证书读不出来、过期，或者名字和通告的实例 ID 对不上；两者只有其一 | 不能 | 拒绝连接；没有可点的操作 |
| `outdated` | 既没有证书，也没有 `https` 地址 | 不能 | 不邀请它，也不申请加入；它通告里带的群列表被丢掉 |

- 旧版本在这边显示为 `outdated`。
- 本实例在旧版本那边能被发现，但谈不到一起：通告里 `groups` 是空的，旧版本读不到本机的群；它发出的邀请和申请走明文 HTTP，发到 `19527` 上的 `/api/online-groups`，本机已经不提供这组接口。
- 判断是不是旧版本，看的是通告里有没有证书和 `https` 地址，不看版本号。

### 本地文件

数据目录是 `<userData>/online-groups/`。

| 文件 | 内容 | 权限 |
| --- | --- | --- |
| `identity.json` | 本实例的名片：实例 ID、显示名、头像、背景、标签，以及“是否发现”“是否展示群组”两个开关 | 进程默认 |
| `tls-identity.json` | 本实例的证书、私钥和指纹 | `0600` |
| `peer-certificates.json` | 认识的设备，每台一条：指纹、第一次见到的时间、最近一次证明自己的地址、重新信任的时间、点“认识了”的时间。只有指纹，没有对方的证书，也没有私钥 | `0600` |
| `groups/<groupId>.json` | 每个群一份：成员、设置、消息、委派和访问令牌。群主的记录里有邀请凭证，管理员领到之后也存一份 | 进程默认 |
| `inbox.json` | 待处理的邀请和入群申请 | 进程默认 |
| `files/<groupId>/<attachmentId>` | 附件内容，Base64 放在 JSON 的 `dataBase64` 字段里 | 进程默认 |
| `cli-workspace/<groupId>/<agentId>/` | 本机命令行 Agent 的工作目录，由 Electron 主进程建和管理 | 进程默认 |

- 都是明文。本地数据不加密是定下的规则：只在实例之间的传输层加密。能读到这个目录的人或程序，读得到私钥、消息、附件和令牌。
- 两个通道文件的权限是 `0600`，只有本用户能读写；其余文件是进程的默认权限，没有额外收紧。
- 写法是先写临时文件再改名，不会读到写了一半的文件。群组那边的 JSON 是两空格缩进，末尾没有换行，不写值为 `null` 的键。
- 和 TS 版兼容：同一个目录升级后原样读写。Rust 版写回的记录和 TS 版逐字段一致，键的顺序不保证相同，也没有读者按顺序读。有意多出来的只有几个可选键，有值才写：收件箱里本机发出的入群申请多 `toPeerId`、`answerableBy`，收到的邀请和直接来自申请人的入群申请多 `fromSafetyCode`；`peer-certificates.json` 的每条记录多 `acknowledgedAt`。
- `peer-certificates.json` 最多记 2000 台设备，改动后最多每 500 ms 写一次，通道停止时写全。文件读不出来时，原文件改名放到一边保留，记录从空表开始，之前认识的设备要重新确认；写不进去时自动重试，写成功之前新认识的设备重启以后要重新确认。这两种情况和记录写满时，通道状态 `lan.channel.status` 里都带一条 `recordWarning`。
- 某个群组文件损坏时跳过这个群，不影响其它文件。

### 局域网上仍然看得到的

抓包看不到的：群、消息、附件、邀请凭证和群访问令牌。它们不在通告里，只走 `19529` 的加密连接，或者只留在各自的机器上。仍然看得到的有：

| 仍然看得到的 | 说明 |
| --- | --- |
| 设备和实例名 | 发现通告是明文广播的。实例 ID、显示名、头像、身份卡背景、标签、基地址、版本、主机名、能力标签和证书，局域网上都看得到。通告里没有群，所以被动抓包看不到有哪些群、谁在哪个群里。 |
| 伪造的通告 | 通告没有签名，谁都可以用别人的实例 ID 和名字发一份。第一次见到的 ID 谁先出现就记谁；已经认识的设备可以被标成 `untrusted`，让对方拒绝连接。分不清的办法是安全码，见[新设备标记和安全码](#新设备标记和安全码)。 |
| 群列表 | 对主动来问的局域网程序仍然可读：`/profile` 只要求一张核对得上的自签证书，第一次见到的 ID 直接被信任，所以任何拿得出证书的程序都能冒充一台“新设备”来问。想完全不露，关掉「向局域网展示我的群组」。 |
| `19527` 的全部流量和令牌 | `19527` 是明文 HTTP：项目列表、AI 请求和回复、IM 消息都在上面走。带令牌的请求被抓包，就等于交出了令牌。子项目预览（`http://<IP>:<子项目端口>`）也是明文。 |
| 群内容 | 不是端到端加密。每台成员设备上，消息、附件和访问令牌都是明文保存，群成员和成员设备上的程序都读得到。 |
| 流量元数据 | 哪些 IP 在互相通信、时间、包大小。 |

所以仍然只适用于可信局域网，不应把 `19527` 和 `19529` 暴露到公网。

`19527` 的令牌是 harness 启动时生成的 48 位十六进制串，只放在内存里，harness 进程重启就换，界面上不显示。harness 只在几处把它交出去：RPC `lan.api.status` 和 `onlineGroups.start` 的返回值，以及打开一个运行中的子项目页面（`/tool/<projectId>/…`）时，响应用 Cookie `the_world_lan_auth` 把它写给浏览器。所以任何能打开这个页面的程序都拿得到令牌，带着它就能调 `/api/projects`、`/api/ai`、`/api/system`，其中 `GET /api/ai/settings` 会返回 API key。

## 成员模型

在线群组不再要求用户填写“我的群内角色”。成员只分为两类：

- 真人成员（`human`）：每个 WorldBase 实例对应一名真人。
- 真人所属 Agent（`agent`）：Agent 必须挂在某位真人之下，展示为“所属真人 → Agent”。

群内权限只保留内部 `accessRole`（`owner | admin | member | observer`）用于控制邀请、审批和解散，不作为业务角色展示。创建者成为 `owner`，被邀请或申请入群后默认是 `member`；群主可以把成员设为 `admin`。

每位真人使用同一张身份卡展示头像、显示名、背景和最多 6 个标签。身份卡在发现列表、邀请、入群申请、群组列表和成员栏中复用。在在线群组的成员栏里点自己卡片上的铅笔，打开的是「我的群名片」对话框：上面是跟着编辑实时变化的卡片和四个字段，下面是管理员。名片是实例级的，在所有在线群组里通用（目前不支持按群设置昵称），保存后同步给已有群组的成员。本地群组里点铅笔仍然打开「加入群组」里的身份编辑。

左侧群组列表的每一项会标记“在线群聊”或“本地群组”；在线群聊标题也带有独立标签。成员栏根据 harness 发现快照显示真人成员的在线/离线状态，成员所属 Agent 跟随其真人状态展示；管理员的卡片带“管理员”标记。有人在群里 @ 了自己、而自己还没打开过这个群时，列表里这一项显示红色的“有人@我”，见[艾特](#艾特)。

### 加群方式

群主在建群时或之后的「群聊设置 → 加群方式」里选择，只有群主能改；选中即生效并广播给在线成员。旧版本存下来的 `request` 等同于 `approval`，无法识别的值也按 `approval` 处理，所以新版本不会在旧版本上放宽入群。

| `joinPolicy` | 发现页上的入口 | 入群过程 |
| --- | --- | --- |
| `open` 允许任何人加入 | 「加入」 | 点一下就入群，群聊直接打开 |
| `approval` 申请后需批准（默认） | 「申请加入」 | 群主或任一管理员点「同意」，对方立即入群，不需要再接受一次 |
| `invite-only` 仅限邀请 | 只显示“仅限邀请” | 不接受申请，收到邀请并接受后才入群 |

`open` 群组的成员广播和周期快照都按“任何成员都可以放人进来”处理：普通成员可以直接把新人的成员行告诉其他人，其他成员从它的副本同步时也接受这条新成员行。`approval` 和 `invite-only` 没有放宽，仍只认群主或管理员的写法和副本。

邀请入群的过程：

1. 群主或管理员在发现页勾选在线 WorldBase，发出邀请。
2. 对方在“待处理”中接受邀请，向发出邀请的实例确认邀请令牌。
3. 对方被写入群组并拿到共享访问令牌。
4. 其他成员通过成员广播或周期同步获知新成员。

成员广播没能送到的人会随入群或“添加 Agent”的结果返回在 `deliveryErrors` 里，界面提示还有几位成员没收到；这些成员由下一次周期同步补齐，不会静默显示为已经送达。

申请入群的过程（本版本广播能力标签 `worldbase.join-approval/v2`；握手本身以请求里的 `directJoin` 为准）：

1. 申请方发出 `POST /join-requests`，带上 `directJoin: true`。`open` 群组在这一步就返回群组和访问令牌，申请方直接入群。
2. 每个成员的公开群列表里都有这个群组，所以申请可能落到没有决定权的成员实例上；该实例把请求转给群主（`forwardedBy`）。群主和每位管理员各留一份待处理的申请，谁先处理，其余副本通过 `POST /:groupId/join-requests/decided` 关闭。
3. 同意时，群主或管理员先把新成员广播给在线成员（有超时），再向申请方 `POST /join-responses` 送回群组和访问令牌，申请方直接入群。
4. 应答送不到（申请方已经离线）时退回到邀请：发一封邀请，申请方收到后自动接受，并把它那条待处理的申请标记为已接受。请求里没有 `directJoin` 时同样走邀请。
5. 没有任何一端能收到时，申请保持待处理，群组成员不变。

入群申请出现在两处：「群组 → 加入群组 → 待处理」，以及该群成员栏下方的“入群申请”一节。成员栏标题和标题行的成员开关都把待处理的申请计入提醒数。

### 管理员

- 只有群主能设置或取消管理员（`POST /:groupId/members/access-role`）。`roleUpdatedAt` 记录任命的时间：成员改自己的名字或头像时会重写自己那一行，合并时不会把还没同步到的任命冲掉。
- 管理员可以处理入群申请、邀请成员、修改群名称/图标/说明；不能改加群方式、设置管理员或解散群组。
- 管理员的群组记录里没有邀请凭证，第一次要发邀请时向群主领取（`GET /:groupId/invite-token`），被取消后交回。

## 群聊与文件

- 在线群聊复用主聊天面板的消息时间线、输入框和附件选择，不再在管理弹窗里实现第二套聊天窗口。
- 右侧成员栏默认常驻，按“真人 → 所属 Agent”分组。成员标题旁的“添加 Agent”打开一个独立的弹窗，成员栏本身只留这一个按钮；成员放不下时整栏滚动。跨用户 Agent 授权不再插进聊天消息流，而是在成员列表下方作为独立“审批”分类显示。
- 新消息先写入本地群组，再并行 POST 给其他成员的 LAN 地址。
- 在线时每 20 秒从其他成员读一次 `snapshot`，合并进去；离线成员恢复后也是这样补上，消息去重合并，上限 2000 条。
- 附件随消息一起分发，各成员本地缓存；缺失时可按来源成员回源读取。
- 限制：单文件 6MB，单条消息附件合计 7MB，每条消息最多 5 个附件。
- 实例之间走 TLS，但不是端到端加密：每台成员设备上，消息和附件都以明文保存，群成员和成员设备上的程序都读得到。所以仍然只适用于可信局域网，不应把 `19527` 和 `19529` 暴露到公网。见[传输加密](#传输加密)。

### 艾特

在线群聊里真人和 Agent 用同一套 `@`，真人之间可以直接互相点名。

输入 `@` 会弹出列表（输入框工具栏上的 `@` 按钮也能打开），依次是：群里的其他真人（带“群主 / 管理员 / 成员”标注）、「所有人」、群里的 Agent。自己不在列表里。

群里有几个同名的 Agent 时，这个名字在列表里出现一次（标注“同名 Agent · 会一起点名”），另外每个各出现一次，写成 `@名字（所有者）`。

| 写法 | 点名哪些真人 | 对 Agent 的作用 |
| --- | --- | --- |
| `@姓名` | 这位真人；群里有两位同名的真人时两位都算 | 无 |
| `@所有人`、`@大家`、`@allpeople` | 除发送者外的全部真人 | 无 |
| `@全员`、`@全组`、`@all`、`@everyone` | 除发送者外的全部真人 | 叫上全部 Agent（原有行为），所以这组词不在列表里 |
| `@所有agent`、`@全部agent` | 无 | 叫上全部 Agent |
| `@Agent名称` | 无 | 交给这个 Agent；群里有几个 Agent 都叫这个名字时一起交给它们。跨所有者仍要它们的主人批准 |
| `@Agent名称（所有者）` | 无 | 只交给这一个 Agent，括号里是把它加进群的那位真人的名字。写在一个名字后面的右括号跟着名字一起被认掉，不会留在交给它的任务里 |

真人和 Agent 同名时（比如自己的助手和自己是同一个名字），`@` 这个名字两边都会解析到。

同名的 Agent 多半是命令行平台：它们本来就都叫自己的平台名（`Codex CLI`、`Claude Code CLI`）。现在命令行平台入群必须起一个群内名字，群里不允许重名，见[本机命令行 Agent](#本机命令行-agent)；在这之前加入的同名 Agent 仍然分不开，`@名字` 会把它们一起点到，只交给其中一个要写 `@名字（所有者）`。括号里写的是别人的名字时，括号连同后面的文字都留给任务，点到的还是全部同名的 Agent。

一条消息点到谁，由发送方按自己手里的成员表解析，结果作为 `mentionPeerIds` 随消息发出（最多 64 个，不含发送者）。接收方只保留其中还在群里的成员，再按本地的成员表把文本重读一遍，两边任一命中自己就算被 @ 到。所以旧版本发来的消息（没有名单）也能提醒，名单里漏掉、但文本里写明了的人也不会被静默。

被 @ 到的实例把这个群记进状态里的 `mentionGroupIds`，harness 发出 `onlineGroups.changed`（`action: 'mentioned'`），主进程把它转成 `onlineGroups:changed` 广播给窗口，左侧群列表在这一项上显示“有人@我”。打开这个群后标记清除（`action: 'mention-seen'`）。“正在看这个群”指窗口有焦点、聊天面板可见、并且这个群是当前会话，渲染层通过 `onlineGroups:setViewedGroup` 告诉 harness；正在看的时候再被 @ 不记。离线期间错过的，下次同步群组时补记。

Agent 也被告知这套写法：需要某位真人回应时用 `@姓名`，要全组真人看到时用 `@所有人`。Agent 的回复里 @ 到真人，同样会提醒。

目前的限制：

- 标记只在内存里，应用重启后清空。
- 文本分不出两位同名的真人，`@姓名` 会把两位一起点到。同名的 Agent 用 `@Agent名称（所有者）` 分开。
- 提醒只出现在群列表上，消息流里没有“@ 到我”的高亮。

## Agent 加入与委派

每个成员只能把**自己的**本地 Agent 加入群组。群内 Agent 记录包含所有者实例 ID、名称、图标和说明；不能让其他成员代挂 Agent。入口位于成员栏标题右侧：点击“添加 Agent”打开一个独立的弹窗，成员栏本身只留这一个按钮。

### 添加 Agent 弹窗

弹窗分两部分：“我的 Agent”（WorldBase 里自己的 Agent，带图标和描述，两行以内）和“本机命令行 Agent”。它和“加入群组”“我的群名片”一样是独立的对话框，不复用别的弹窗。

- 只列这个群还没有的自己的 Agent，已经在群里的不列。没有可列的内容时说明原因：还没有 Agent、都已经在群里、没装命令行、还在检查。
- 每行一个“添加”。WorldBase 的 Agent 点了就入群，这一行原地变成“已加入”，弹窗不关，可以接着加下一个；列表不会因为某一行加入而上移。失败的原因显示在弹窗里搜索框的下方，下一次操作时清掉。
- 搜索框按名称和描述过滤，打开时就在里面；匹配不到的那部分不显示，全都不匹配时说明没找到。
- 键盘：`↑` `↓` 在还能添加的行之间移动，`Enter` 作用于高亮的行，`Esc` 关闭。输入法组字时的按键不响应。高亮随按键移动时才把那一行滚进视野，鼠标操作不会让列表自己动。
- 只有一份在添加；添加过程中其他行的“添加”禁用。切换会话时弹窗关闭。
- 点命令行平台的“添加”不是入群，而是进入「添加命令行 Agent」起名字、写角色说明。这期间列表弹窗让位，屏幕上只有一个弹窗；写完或取消后回到原来的列表，搜索内容保留，已加入的平台显示“已加入”。
- 弹窗里只有列表滚动，搜索框、提示和底部的“完成”不动。

### 本机命令行 Agent

“添加 Agent”弹窗里还有一部分“本机命令行 Agent”，列出这台电脑上装好的 Codex CLI、Claude Code、OpenCode，不用先登记成 Agent。

点一个平台的“添加”不会立刻入群，而是打开「添加命令行 Agent」：

- “群内名字”必填，最多 80 字，是群成员 `@` 它时写的名字。命令行平台本来就都叫自己的平台名（`Codex CLI`、`Claude Code CLI`），两位成员把同一个平台加进一个群就会有两个同名的 Agent，`@` 起来分不清，所以群里不能有两个成员同名：真人和 Agent 已经在用的名字都不能再用，输入时当场提示。开头多写的 `@` 会去掉；全是括号和符号、没有能用来点名的字的名字也不能用。
- “角色说明”必填，最多 500 字，写它在这个群里负责什么、不做什么。
- 名字下面跟着显示群里点名它的写法（`@名字`）。两样都写好之前不会入群：点了“添加到群”或在任一栏按 Enter，会跳到还差的那一栏并说明缺什么。Enter 添加，Shift+Enter 换行，Esc 或点外面关闭。输入法正在组字时按 Esc 只是结束组字，弹窗不会关、写好的内容不会丢。
- 只有正文滚动，标题和按钮不动；“它会知道”那一段排在最后，窗口不够高时先滚出视野的是它。
- 加入后，成员栏里这个 Agent 显示群内名字，行上的 `CLI` 标记悬停能看到是哪个平台；角色说明的单行摘要放不下的部分省略，鼠标悬停看全文，群里其他成员也看得到。

同一个平台在一个群里只有一个名字。要换名字，先在成员栏把它“移出”，再加回来：加回来时名字和角色说明都是空的，不会带着上一次的。

每次运行前，群里会告诉这个 Agent 以下内容，不靠它自己猜：

| 告诉它的 | 内容 |
| --- | --- |
| 所在的群 | 群名称 |
| 它是谁 | 它在群里的名字和 `agentMemberId` |
| 主人 | 把它加进群的那位真人的名字；说明它在这里只代表主人，不代表其他成员，别的 Agent 各有各的主人 |
| 角色说明 | 主人写下的那段（WorldBase 的 Agent 是它自己的描述）；没有时告诉它“按点名你的消息去做” |
| 怎么运行（仅命令行平台） | 在临时目录里只读运行，直接写出要发回群里的回复 |
| 怎么点名 | 点名真人用 `@姓名`、全组真人用 `@所有人`，点名 Agent 用 `@Agent名称`；群里有同名的 Agent 而只要交给其中一个时写 `@Agent名称（所有者）` |
| 群里都有谁 | 真人名单（标出群主和管理员）和 Agent 名单（带所有者与角色说明）；和别的 Agent 同名的，那一行写明单独点名它的写法 |
| 最近的消息 | 最近 16 条群聊 |

WorldBase 自带的 Agent 加入群组时还是点一下就入群，不起名字：名字和角色说明都取它自己的。所以两位成员把同名的 WorldBase Agent 放进一个群时，仍然只能靠 `@Agent名称（所有者）` 分开。加入后名字和角色说明都不能修改。

其余行为：

- 加入时按平台登记一个 `providerId = 'local-cli'` 的 Agent 定义；群内成员记录带 `agentRuntime: 'local-cli'`，成员栏据此显示 `CLI` 标记，对端即使没装这个平台也能认出它。
- 群内成员记录里，`agentName` 是群内名字，`role` 是平台名，`agentDescription` 是角色说明。名字由 harness 把关：`onlineGroups.addAgent` 的参数是 `[groupId, agentId, role?, description?, name?]`，第 5 个不带时还是按 Agent 自己的名字入群（WorldBase 的 Agent 走的就是这条，也不查重名）；带了名字而它没有能用来点名的字、或群里已经有成员在用，就拒绝（`invalid_argument`），弹窗显示原因，写好的内容留着。
- 已经在群里、或者已经登记为自己的 Agent 的平台不会重复出现；一个都没装时弹窗直接说明没装，全都已经在群里时这一部分不显示。每次打开弹窗都会重新检查一遍，装了新的不用重启。
- 在线群组里，命令行 Agent 只在它所有者的电脑上运行：工作目录是 `<userData>/online-groups/cli-workspace/<groupId>/<agentId>` 下的临时目录，以只读方式运行（不允许写文件），一次最多跑 20 分钟，同一群里同一个 Agent 一次只处理一条消息。执行中再次 `@` 它的消息会排队，当前回合结束后继续，而不是打断正在运行的进程。超过时限会以这个 Agent 的超时错误回到群里，而不是留下底层中止文案。群组被删除或退出时清掉会话和临时目录。
- 其他成员 @ 它，仍然要经过它所有者的批准（`pending_owner_approval`）。

### 委派

委派状态机：

```text
pending_owner_approval -> approved -> queued -> running -> completed
                       -> rejected
approved/queued/running -> failed
```

- 目标是自己的 Agent：直接进入 `approved` 并异步执行。
- 目标是其他用户的 Agent：始终进入 `pending_owner_approval`，对端所有者批准后才执行。
- 同一个 Agent 已有回合在执行时，新 `@` 产生的委派进入 `queued`，不打断当前 CLI 进程；当前回合结束后按到达顺序继续，并在开始新一轮时读取最新的群聊上下文。队列最多 25 条，超过会明确失败。
- 委派由群聊中的 `@Agent名称` 自动创建，不提供单独的手动发起任务表单；人类消息和 Agent 消息走同一套 @ 解析。`@` 到真人不产生委派，见[艾特](#艾特)。
- 待授权请求显示在目标 Agent 所有者的成员栏“审批”分类；成员栏标题会显示红色提醒。
- 远端传入的委派即使声称 `approved` 也会被强制重置为 `pending_owner_approval`。
- 决策接口校验 `decidedByPeerId === toOwnerPeerId`，其他成员不能代批。
- 执行中的 Agent 会拿到群名、自己的主人和角色说明、成员名单和最近群聊（见[本机命令行 Agent](#本机命令行-agent) 里的表）。可通过 `delegate_group_agent` 向其他用户的 Agent 发起新的待审批委派，但不能向同一所有者的 Agent 递归调用该工具。
- 获批后由所有者实例用对应本地 Agent 运行，主进程最多让它跑 20 分钟；批准同时表示允许该 Agent 按其自身工具权限执行任务，不开放 `ask_user`。后台运行不开放交互式追问，遇到非阻塞信息缺失时应说明假设继续，真正阻塞时返回具体原因。超过时限会以该 Agent 的超时错误回到群里。
- 结果回写为群内 `agent` 消息并广播委派完成状态。

委派任务、结果和状态对群组成员可见。不要把不应让群成员看到的秘密放进委派上下文。

## 群聊设置

群聊标题行最右的「···」在右侧打开“群聊设置”抽屉，抽屉在标题行下面，不盖住标题行。群主或管理员可以修改群名称、图标和说明；修改会广播给在线成员，并通过 `settingsUpdatedAt` 在后续同步中合并。“加群方式”是单独的一节，只有群主能改，选中即生效，不用点“保存修改”；保存失败时回到原来的选择并显示原因，管理员和其他成员只看到当前的方式。退出群组和解散群组也集中在设置弹窗的群组管理区域，不再放在成员列表底部。

成员栏由标题行上的成员开关折叠和展开：鼠标移到成员栏上时，标题行右端显示这个开关。折叠只是隐藏，面板保持挂载。

## 主要 HTTP 接口

### 19529 上的对等接口

所有接口前缀为 `/api/online-groups`，只在 TCP `19529` 上提供，每个连接都是双向 TLS。每个请求都必须带一张有效的实例证书，不带或带错了都返回 `401`。表里的“鉴权”说的是证书之外的条件；表里的“peer ID”指的是证书证明的实例，请求体里的发送方 ID 必须和它一致，`x-worldbase-peer-id` 这种自报身份的请求头不被读取。

| 方法 | 路径 | 鉴权 |
| --- | --- | --- |
| GET | `/profile` | 无；返回公开实例与群组摘要 |
| POST | `/invitations` | 无；用户仍需手动接受 |
| POST | `/join-requests` | 无；`open` 群直接入群，其余待群主或管理员批准。转发的请求带 `forwardedBy`，且发送者必须是群成员 |
| POST | `/join-responses` | 申请方接收；批准时带上群组和访问令牌 |
| POST | `/:groupId/join-requests/decided` | 群组访问令牌 + 群主/管理员 peer ID；关闭其他决定者手里的副本 |
| POST | `/:groupId/accept-invite` | 邀请令牌 |
| GET | `/:groupId/snapshot` | 群组访问令牌 |
| GET | `/:groupId/invite-token` | 群组访问令牌 + 群主/管理员 peer ID |
| POST | `/:groupId/members/access-role` | 群组访问令牌 + 仅群主 |
| POST | `/:groupId/settings` | 群组访问令牌 + 群主/管理员 peer ID；`joinPolicy` 只有群主的修改生效 |
| POST | `/:groupId/messages` | 群组访问令牌；消息可带 `mentionPeerIds`，接收方只留下群内成员的 ID |
| POST | `/:groupId/members` | 群组访问令牌 + 发送者 peer ID；已有的成员只能改自己那一行，群主和管理员可以写入一位新真人的那一行 |
| POST | `/:groupId/members/remove` | 群组访问令牌 + 只能移除自己加入的行；群主还能移除别的行，但群主自己那一行谁都不能移除 |
| POST | `/:groupId/delete` | 群组访问令牌 + 仅群主 |
| POST | `/:groupId/delegations` | 群组访问令牌 + 发送者 peer ID |
| POST | `/:groupId/delegations/:delegationId/decision` | 群组访问令牌 + Agent 所有者 peer ID |
| GET | `/:groupId/files/:attachmentId` | 群组访问令牌 |

群组访问令牌放在 `Authorization: Bearer` 里，别处不认。它只通过接受邀请的应答，或者入群（`open` 群的入群应答、批准申请的 `/join-responses`）返回，不出现在发现通告和公开摘要中。邀请令牌只有群主和管理员的实例持有。

服务端只接受 `GET` 和 `POST`，请求体最多 10 MiB；一次握手最多 10 秒，请求头 20 秒，一次请求 60 秒；同时最多 64 个连接。

### 19527 上的接口

`19527` 是给浏览器和局域网里其它程序用的明文 HTTP 接口，在线群组不使用它。它原来在 Electron 主进程里，现在在 harness 里（`harness-rs/crates/lan-api`），路由和对客户端的行为逐条照旧。

| 接口 | 谁来答 | 鉴权 |
| --- | --- | --- |
| `GET /api/health` | harness | 无 |
| `GET /api/projects`；以及 `/api/projects/:projectId` 下的 `GET`（空、`files`、`status`、`logs`、`data/summary`、`data/schema`、`data/tables`、`analyze`）、`GET` 和 `PUT`（`files/*`）、`POST`（`start`、`stop`、`data/query`、`data/records/query`、`data/records/save`） | harness 在进程内调 `project.*`（一般等 15 秒，启动项目等 300 秒） | 下文的令牌规则 |
| `POST /api/ai/chat`、`GET /api/ai/tools`、`POST /api/ai/configure`、`GET /api/ai/settings`、`POST /api/ai/settings` | 宿主请求 `lanApi.ai.*` | 令牌规则 |
| `GET /api/system/status` | 宿主请求 `lanApi.system.status` | 令牌规则 |
| `GET /api/im/health`；`GET` 和 `POST /api/im/webhook/:connectorType`（后面可以再带 `/:bindingId`）；`POST /api/im/openclaw`（后面可以再带 `/:bindingId`） | 宿主请求 `lanApi.im.handle` | 无 |
| `GET /api/resource-proxy`（查询串 `?url=` 的写法和路径写法；`HEAD` 按同样的规则处理） | harness 直接请求目标 | 无；目标地址先过名单 |
| `/tool/:projectId/*` | harness 反向代理到子项目的端口 | 无；响应用 Cookie 下发令牌 |

令牌规则（`/api/projects`、`/api/ai`、`/api/system` 共用一条）：请求来自本机回环地址，并且 `Origin` 和 `Referer` 要么没带、要么主机也是本机（`localhost`、`127.0.0.1`、`0.0.0.0`、`::1`）的，直接放行；其余请求要带令牌，可以放在请求头 `x-the-world-lan-token`、`Authorization: Bearer`、查询参数 `the_world_lan_token` 或 Cookie `the_world_lan_auth` 里。没带令牌又带着别处主机的 `Origin`（比如用局域网 IP 而不是 `localhost` 打开的网页发来的）时回 `403`，应答体是 `{"error":"LAN API access denied. Use a trusted local origin or a valid LAN auth token."}`。`::1` 写在地址里带着方括号，和名单对不上，所以从 `http://[::1]` 打开的网页也要带令牌。`OPTIONS` 一律返回 200，带 `Access-Control-Allow-Origin: *`。

`/api/im` 分两半。HTTP 这一半在 harness 里：认路由、解码路径、解析查询串和请求体、把应答写回去。认出是哪个连接器、校验签名、生成回复在 Electron 主进程（`apps/electron/src/main/im/im-gateway-service.ts`），harness 经宿主请求 `lanApi.im.handle` 把整个请求交过去，`GET /api/im/health` 也走这条路。交过去的 `body` 是解析出来的值：`application/json`、`application/x-www-form-urlencoded`、`application/xml`、`text/xml`、`text/plain` 各按各的解析，其余类型（比如 `application/octet-stream`）是 `{}`。`rawBody` 是请求体原始字节的 base64，签名校验用的是它（没有它时才退回用解析出来的 `body` 拼一个串）；请求体为空，或者类型不在前面几种里时，没有这个键。

资源代理是给浏览器取跨域资源用的：

- 名单：不请求 `localhost`（结尾带几个点都算）、回环地址、`0.0.0.0`、`::`、私有网段（`10/8`、`172.16/12`、`192.168/16`）、链路本地地址（`169.254/16`、`fe80::/10`）、`fc00::/7`，以及回环、私有和链路本地这几段的 IPv4 映射 IPv6 写法；带用户名或密码的地址也不请求。名单只按地址字面量判断：`127.1` 这样的写法由 URL 解析器先规范成 `127.0.0.1`，所以也拦；域名解析到私有地址的不拦，`*.localhost` 也不拦，见[已知限制](#已知限制)。
- 重定向：跟随 `301`、`302`、`303`、`307`、`308`，最多 10 跳，每一跳都先过名单再发请求。
- 转发：只带 `accept`、`accept-language`、`user-agent` 和 `range` 四个请求头。每一跳连接最多 10 秒、读最多 300 秒，整条链没有总时长上限，见[已知限制](#已知限制)。

`/tool/:projectId/*` 把请求转给子项目的端口，项目没在运行时返回 `404`；响应里用 Cookie `the_world_lan_auth` 把令牌写给浏览器，页面里再调 `/api/*` 就不用另外带令牌。

### RPC

窗口和主进程都只经 harness 的 RPC 碰到局域网服务。三个前缀在 harness 里都算 `desktop` 域，前缀下不认识的方法名回 `-32601`。

| 方法 | 谁调 | 什么时候 | 返回 |
| --- | --- | --- | --- |
| `onlineGroups.start` | Electron 主进程 | 应用启动时 harness 就绪后，不管用不用在线群组；harness 重启后新进程就绪时 | `{ instanceId, channel, lanApi }` |
| `onlineGroups.stop` | Electron 主进程 | 应用退出 | `{ channel, lanApi }` |
| `onlineGroups.<action>` | Electron 主进程，转窗口的 IPC | 窗口每一次调用 | 和原来的 IPC 载荷一样；没启动过时回 `-32000`，`data.code` 是 `not-started`（“在线群组还没有启动。”）；查不到群时 `data.code` 是 `not-found`（“在线群组不存在。”） |
| `lan.channel.start`、`lan.channel.stop`、`lan.channel.status` | Electron 不调；`onlineGroups.start` 在 harness 内部直接起通道 | 单独控制或查看 `19529`：调试、测试 | `{ listening, port, error?, recordWarning?, identity }` |
| `lan.api.start`、`lan.api.stop`、`lan.api.status` | 同上 | 单独控制或查看 `19527` | `{ listening, port, authToken, error? }` |

- `onlineGroups.start` 的参数是 `{ dataDir, hostname?, appVersion?, channelPort?, channelBind?, lanApiPort?, lanApiBind?, lanApiAuthToken? }`；多出的键、类型不对的值都按字段名拒绝（`-32602`）。顺序是：打开群组（同一个 `dataDir` 复用，换了目录就停掉旧的再开）→ 起宿主给了的 `hostname`、`appVersion` → 起 `19527` → 起 `19529` → 启动群组服务。端口被占不算失败，写在返回的状态里，其余照常启动。
- `onlineGroups.<action>` 共 25 个：`state`、`getGroup`、`saveIdentity`、`refresh`、`trustPeer`、`acknowledgePeer`、`create`、`update`、`invite`、`requestJoin`、`setMemberAccessRole`、`acceptInvitation`、`decideInvitation`、`decideJoinRequest`、`addAgent`、`setViewedGroup`、`removeAgent`、`sendMessage`、`sync`、`decideDelegation`、`runAgentMessage`、`readAttachment`、`readFile`、`leave`、`delete`。参数是 IPC 位置参数排成的数组。另有 `onlineGroups.createDelegation`，主进程在 Agent 调用 `delegate_group_agent` 工具时调，不经过窗口。
- 错误码：群组服务的 `invalid-argument` 回 `-32602`，`unknown-method` 回 `-32601`，`io` 和 `internal` 回 `-32603`，其余回 `-32000`，原来的字符串码都放在 `data.code` 里；通道的错误把整个 fault 放进 `data`。
- Electron 这边的超时：`onlineGroups.start`、`onlineGroups.stop` 30 秒，其余 `onlineGroups.*` 22 分钟。22 分钟是给 `runAgentMessage` 的：这个调用在 harness 里等主进程把 Agent 跑完才答，最多等 21 分钟。批准委派的 `decideDelegation` 不等，Agent 在后台跑。

### 宿主请求

harness 里的局域网服务缺什么，就向 Electron 主进程发一个宿主请求，主进程答了它才继续。在 stdio 上它是一帧 `host_request`，流名是 `lan.request:<种类>:<uuid>`，主进程用 `host.respond` 应答。

| 种类 | 谁发、什么时候 | 入 | 出 | 主进程里交给谁 | harness 最多等 |
| --- | --- | --- | --- | --- | --- |
| `onlineGroups.runAgent` | 群组服务：一条消息 @ 到了这台机器上的 Agent，不需要主人批准（主人自己 @ 的，或者已经批准的委派），要跑它 | `{ agentId, task, context, groupName, groupId }` | `{ text }` 或 `{ error }` | `runOnlineGroupAgent`：命令行平台在本机只读运行，其余交给执行引擎；最多跑 20 分钟 | 21 分钟 |
| `onlineGroups.resolveAgent` | 群组服务：把这台机器的一个 Agent 加进群时，问它叫什么 | `{ agentId }` | `{ agent: { id, name, icon?, description?, providerId? } }`、`{ agent: null }` 或 `{ error }` | Agent 库；没有时按命令行平台找，找到就登记 | 30 秒 |
| `lanApi.ai.chat` | `POST /api/ai/chat` | `{ messages }` | `engine.chat` 的结果，原样作为响应体 | 当前选中的执行引擎的 `chat` | 21 分钟 |
| `lanApi.ai.tools` | `GET /api/ai/tools` | `{}` | 工具列表 | 同一个引擎的 `getAvailableTools` | 30 秒 |
| `lanApi.ai.configure` | `POST /api/ai/configure` | `{ apiKey?, baseUrl?, model? }` | `{ success: true }`；路由不看内容 | Rust 引擎的 `configure` | 30 秒 |
| `lanApi.ai.settings.get` | `GET /api/ai/settings` | `{}` | `{ apiKey, baseUrl, model }` | `settingsStore.getAISettings()`；设置库还没建时答三个空串 | 30 秒 |
| `lanApi.ai.settings.save` | `POST /api/ai/settings` | `{ apiKey?, baseUrl?, model? }` | `{ success: true }`；路由不看内容。保存失败时回 `{ error }` | 先存设置，存下了再让 Rust 引擎 `configure` | 30 秒 |
| `lanApi.system.status` | `GET /api/system/status` | `{}` | 系统状态，原样作为响应体 | `systemService.getStatus()` | 30 秒 |
| `lanApi.im.handle` | `/api/im/*`：HTTP 那一半做完之后 | `{ route, method, connectorType?, bindingId?, query, search, headers, body, rawBody? }` | `{ status, body, contentType? }` | `imGatewayService.handleInbound` | 21 分钟 |

“主进程里交给谁”一列是 `services.ts` 的 `lanHostOperations`：`lan-bridge.ts` 按种类挑出这一项，调用它，把它答的东西整理成表里的“出”。跑 Agent 的 20 分钟是主进程自己定的（`online-group-timeout.ts`），命令行平台和执行引擎一样到点中止；它比 harness 的 21 分钟早 1 分钟，让超时作为 Agent 的错误回到群里，而不是等到 harness 放弃后丢失原因。

主进程的处理函数抛了异常，或者请求的种类不是上面这几种，主进程都答 `{ error }`：操作自己失败，到 `19527` 的客户端是 `500`，应答体是 `{"error":"<原因>"}`；对群组服务来说，就是这次 Agent 没跑成。宿主不在或者超时，客户端收到 `502`；宿主答的东西不是路由能用的形状（比如工具列表答的不是数组）也是 `502`。反过来只有一种通知：`onlineGroups.changed`，不需要应答。

## 验证

```bash
# Rust：在 harness-rs/ 下跑
env -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN -u OPENAI_API_KEY -u ANTHROPIC_BASE_URL -u OPENAI_BASE_URL \
  cargo test --offline -p worldbase-lan -- --skip a_refused_send --skip two_services --test-threads=4
env -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN -u OPENAI_API_KEY -u ANTHROPIC_BASE_URL -u OPENAI_BASE_URL \
  cargo test --offline -p worldbase-online-groups -- --test-threads=4
env -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN -u OPENAI_API_KEY -u ANTHROPIC_BASE_URL -u OPENAI_BASE_URL \
  cargo test --offline -p worldbase-lan-api -- --test-threads=4
WORLDBASE_HOME="$(mktemp -d)" \
  env -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN -u OPENAI_API_KEY -u ANTHROPIC_BASE_URL -u OPENAI_BASE_URL \
  cargo test --offline -p worldbase-core lan:: -- --test-threads=4

# Electron：在 apps/electron/ 下跑
node --experimental-strip-types --import ./tests/register-ts-hooks.mjs --test --test-timeout=60000 tests/lan-bridge.test.mjs tests/im-gateway-inbound.test.mjs tests/rust-harness-host-callbacks.test.mjs
node --experimental-strip-types --import ./tests/register-ts-hooks.mjs --test --test-timeout=60000 tests/online-groups.test.mjs tests/online-group-trust.test.mjs
node scripts/im-gateway-smoke.mjs
pnpm test:group-chat-layout
pnpm test:locale-messages
pnpm typecheck
```

- `env -u …` 去掉 provider 的环境变量：带着它们，别的测试会去连真实的模型服务。
- `--test-threads=4`：测试默认按 CPU 核数并发，开发时本机往往还跑着应用，占满会拖慢整台机器。
- `--skip a_refused_send --skip two_services`：跳过 `worldbase-lan` 里两个会启动真实发现服务的测试，`a_refused_send_reaches_the_status_until_a_send_succeeds`（发送被拒时 `send-failed` 留在状态里，直到一次发送成功）和 `two_services_discover_each_other_over_multicast`（两个发现服务经真实组播互相发现）。
- `WORLDBASE_HOME`：`worldbase-core` 建 hub 时会清理数据目录下的 `tool-results`，不指到临时目录，清的就是真实的 `~/.the-world`。

为什么不在测试里发组播：开发时应用就跑在同一台机器上，占着 UDP `19528` 和 TCP `19527`。测试往同一个组播组发通告，会被正在运行的实例当成局域网上的一台设备。所以上面两个测试跳过不跑；`worldbase-core` 在测试构建里把真实的发现服务 `start` 换成了 panic，任何测试路径都起不了真的组播套接字；其余测试只监听 `127.0.0.1` 上的临时端口，不用 `19527`、`19528`、`19529`。

群组业务另有一组测试走真实的通道，实例由 `harness-rs/crates/online-groups/src/testing/real.rs` 搭起来：两三个实例在同一个进程里，各有一条自己的通道，只监听 `127.0.0.1` 上的空闲端口，每个请求都是真的双向 TLS。通告由测试手工放进对方的发现快照，每半秒放一次；发现服务从没启动，所以不发组播，也不占 `19528`。这组测试要求这台机器有自己的私有 IPv4 地址（连着 Wi-Fi 或有线网就行）：群成员行和每个请求里写的都是通道报出来的本机地址，没有这样的地址时实例起不来，测试会失败并说明原因。

各部分测什么：

| 测试 | 覆盖 |
| --- | --- |
| `worldbase-lan` | 通道：证书的生成与读回、记录文件、`link` 的四种判定、安全码、“信任新身份”的每种结果和失败、入站出站的握手与核对、地址规则。发现：通告带证书时证书原样进入对端快照，不带证书的旧通告也读得懂；对等方 12 秒过期；一侧的收发失败只在那一侧恢复时清除 |
| `worldbase-online-groups` | 对等接口：每条路由都拒绝请求体里冒名的发送方；读整个群或一个文件要在群里，只拿到令牌不够；路径匹配和原来一致。业务（用记录调用的假通道，不开端口）：邀请、群聊、附件、跨用户 Agent 委派审批，三种加群方式、批准即入群、不带 `directJoin` 时退回到邀请、批准送不到时的回退、群主设置管理员、只有群主或管理员能发邀请和写入新成员、真人互相 @ 后群列表的标记何时出现和清除；命令行 Agent 以主人起的名字入群、群里不重名，同名的 Agent 一起点名和按所有者单独点名。真实通道（见上文，`harness-rs/crates/online-groups/src/acceptance/real/`）：第一次见面两边都算可互通，带“新设备”标记和对方证书的安全码；群列表经通道读，对方关掉展示后为空；申请经通道送达，群主或管理员一点同意就入群，降回成员后再同意无效；带安全码的邀请经通道送达，接受后成为成员，被取消的管理员之前签发的邀请作废；@ 经通道送达并标“有人@我”；给另一台实例的命令行 Agent 的委派经通道往返；换了证书的实例显示为不可信并带新的安全码，它发来的在对端被拒，“信任新身份”在原地址上、在别的地址上、被人冒名通告、设备找不到这四种情况各是什么结果；不带证书的旧版本实例和明文请求不被应答。旧版本留下的数据目录逐字段读写兼容 |
| `worldbase-lan-api` | 鉴权、请求体上限、CORS、重定向和名单、各路由、宿主答得慢时的超时 |
| `worldbase-core lan::` | 接线：启动顺序、派发、错误码、通告什么时候发、什么时候停、宿主请求的超时 |
| `apps/electron/tests/lan-bridge.test.mjs` | IPC 通道和 RPC 的对应表、按 harness 进程代数启动的启动器、宿主请求的应答、`host_event` 的分发、RPC 错误的 `code` 和 `data`、harness 进程代数的计数 |
| `apps/electron/tests/im-gateway-inbound.test.mjs` | IM 入站消息的解析和回复，不发任何请求 |
| `apps/electron/tests/rust-harness-host-callbacks.test.mjs` | harness 客户端原有的宿主请求应答。客户端为了局域网改过，这一条是回归 |
| `apps/electron/tests/online-groups.test.mjs`、`apps/electron/tests/online-group-trust.test.mjs` | 渲染层：“发现被拦截时界面给出解释”；邀请参数和名片必须是能结构化克隆的普通数据；发现页每个群组旁的入口跟着加群方式走；群名片对话框；加群方式只有群主能改；成员栏和“添加 Agent”弹窗；命令行 Agent 的群内名字与角色说明弹窗（重名和不能点名的名字、两样都写好才入群、名字作为第 5 个参数发出）；`@` 列表和“有人@我”；信任标记、安全码、“信任新身份”的三种提示 |

`group-chat-layout` 里的布局测试读的是源码里的 CSS 规则，例如成员栏必须是纵向的 flex 容器、滚动区域有 `overflow-y: auto`，才能保证列表放不下时在栏内滚动。

界面布局本身不在这些测试的范围内，改动后仍然要在应用里看一眼。

### 空闲开销

应用常开一天，后台什么都不发生时费多少 CPU，有两样依据，要分清哪个是量出来的、哪个是读出来的：

| 量的对象 | 结果 | 怎么得到的 |
| --- | --- | --- |
| 通道、`19527` 和群组服务，什么都没发生 | 每空闲一秒约 0.7 毫秒 CPU，约单核的 0.07% | 实测，用下面的探针（2026-12-01，debug 构建）。几乎全部来自证书记录每 100 毫秒一次的落盘检查，就是 `harness-rs/crates/lan/src/channel/service.rs` 里的 `keep_record` |
| 发现线程 | 每秒醒两三次（读超时 400 毫秒，每 3 秒一次通告） | 读代码。没有在开着组播的实例上实测 |
| 一个空闲的应用实例（Electron 主进程、harness、渲染层、GPU 四个进程合计） | 约单核的 1.8% | 实测，两分钟采样。那个实例里发现没在跑，这个数不含发现 |

怎么量：`harness-rs/crates/core/src/lan.rs` 里有一个标了 `#[ignore]` 的测试 `what_the_services_cost_while_nothing_happens`，它把通道、`19527` 和群组服务起来（不起发现），然后睡 `WORLDBASE_LAN_IDLE_SECS` 秒。跑两次，一次 5 秒一次 35 秒，外面套 `/usr/bin/time -l`；两次的 user + sys 之差除以 30 秒，就是每空闲一秒的 CPU。在 `harness-rs/` 下，`WORLDBASE_HOME` 和 `env -u …` 的理由同上：

```bash
env -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN -u OPENAI_API_KEY -u ANTHROPIC_BASE_URL -u OPENAI_BASE_URL \
  cargo test --offline -p worldbase-core --no-run    # 输出里 unittests src/lib.rs 那一行写着测试程序在哪
for secs in 5 35; do
  WORLDBASE_LAN_IDLE_SECS=$secs WORLDBASE_HOME="$(mktemp -d)" \
    env -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN -u OPENAI_API_KEY -u ANTHROPIC_BASE_URL -u OPENAI_BASE_URL \
    /usr/bin/time -l target/debug/deps/worldbase_core-<hash> what_the_services_cost --ignored --nocapture
done
```

这个探针量不到发现线程：测试构建里起不了真实的发现服务。

## 已知限制

- **离线的管理员在同步之前还握着旧的邀请凭证。** 取消一位管理员（降为成员）时，群主换一个新的邀请凭证并通知在线的成员，离线的那位收不到。在他重新上线并同步到新名单之前，他那一份记录里还是管理员、还留着旧凭证，他发出的邀请在他自己的实例上照样有效，撤权不是立即生效的。另外，换凭证会连带作废之前发出去、还没被接受的邀请：邀请是在发出它的实例上接受的，群主的记录换了凭证，在线的管理员也交回了旧凭证，所以他们之前发出去的邀请，对方去接受时都看到“邀请码无效。”，要重新邀请。只有离线的那位发出去的还认。
- **被移出群的管理员不会被告知。** 经 `POST /:groupId/members/remove` 移除一行时，处理这个请求的实例只改自己那一份记录，谁也不通知；同步也不会删掉任何一行。所以被移除的那位一直认为自己还在群里、还是管理员，他发出的邀请在他自己的实例上仍然有效，接受的人进的是别人都不知道的那一份群。今天界面上没有移出真人的入口，这只对直接调这条接口发起的移除成立，所以是潜伏的。
- **同步合并按 `roleUpdatedAt` 后写为准。** 合并成员行时 `accessRole` 跟着这个时间戳走，时间戳新的算数，而时间戳由发出那一行的实例自己填。一个被改过的成员实例可以用一个很大的时间戳把自己写成管理员，并经同步扩散到全群。
- **落到通告地址的“信任新身份”分不清是它还是别人冒充。** 新证书是在通告的地址上拿到时（`replaced-elsewhere`），本机没法区分是那台设备换了 IP，还是别人拿它的实例 ID 另做了一张证书、放在通告的地址上应答。界面给的是常驻警告和新的安全码，核对仍然要靠人。
- **设备离线时没法重新信任，还要等上一阵。** 重新信任只认设备本人的应答：记录里的地址、群成员行的地址、通告的地址依次各试一次，每次握手最多等 5 秒。对方关机或者不在局域网里时，三个地址都不应答，点「信任新身份」要等将近 15 秒才回失败，记录不变，只能等它在线。
- **记录满 2000 条后没有腾位置的办法。** `peer-certificates.json` 满了之后新见到的设备不再记下，它们不带“新设备”标记（安全码照常显示），重启以后仍然算没记过；已有的记录只能等那台设备换证书时被替换，没有“忘掉这台设备”的操作。一般的局域网到不了这个数。
- **`lan.discovery.*` 五个 RPC 还在，但已经不管通告。** Electron 不调它们，对等方列表只从 `onlineGroups.state` 的 `discovery` 里读。在线群组启动之后通告由 harness 自己管，`lan.discovery.stop` 停掉的发现服务最晚 30 秒后被再启动；`lan.discovery.status` 列出的对等方不带 `link`、标记和安全码。
- **`onlineGroups.stop` 之后群组还开着。** 它只停通告、通道、`19527` 和后台的同步，群组和它们的文件不动：之后 `onlineGroups.*` 的调用照样被应答，改动照样存盘，只是发不出去（通道没在听时报“加密通道尚未启动。”）。应用里它只在退出时调，平时碰不到。
- **重定向链没有总时长上限。** 资源代理每一跳最多等 10 秒连接、300 秒读，一条链最多 10 跳，一个请求最长可以占住将近一个小时。
- **资源代理不挡解析到内网地址的域名，也不挡 `*.localhost`。** 名单只看地址字面量。这是有意的，和原来的实现一致，代理的用途之一就是从内网取资源。代价是能请求到 `19527` 的网页可以借它去探这台机器所在的内网。
- **转交来的入群申请不带申请人的安全码。** 申请落到没有决定权的成员实例上再转给群主和管理员时，决定者看到的那份没有 `fromSafetyCode`，没法用安全码核对申请人。
