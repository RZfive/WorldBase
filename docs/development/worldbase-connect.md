# WorldBase Connect 联调与发布检查

用户操作见[连接电脑和手机](../guides/worldbase-connect.md)。正式入口优先使用邮箱验证码，可选通行密钥。应用发起、官网验证、原设备签名完成后自动绑定。设备可见、手机操作权限、网页控制和群成员资格分别验证。

## 代码与服务边界

| 位置 | 联调重点 |
| --- | --- |
| [桌面账号状态](../../apps/electron/src/renderer/utils/connect-account.ts)与[主进程](../../apps/electron/electron/main-process/connect.ts) | 左下角头像 → 用户设置 → 通过浏览器继续。在线群组里的「官方在线群」复用同一入口。桌面同时连接一个账号，敏感操作由主进程核对调用窗口和授权内容 |
| [手机登录](../../apps/mobile/lib/features/connect/sign_in.dart)、[协作页](../../apps/mobile/lib/features/connect/dashboard.dart)与[FFI 入口](../../apps/mobile/lib/core/connect.dart) | 对话 → 协作，或设置 → 账号与主机。连接电脑或添加账号后通过系统浏览器验证。按账号和目标主机隔离状态、主机列表和操作回执 |
| [Rust 账号与通道](../../harness-rs/crates/online-groups/src/connect/mod.rs) | 同一服务源内按 `spaceId` 管理设备身份、本机群记录、短期会话和在线通道。设备私钥留在原生端。区域提示由客户端根据本地时区等信息生成，无需用户选区 |
| `worldbase/app/account`、`app/en/account`、`components/account`、`lib/connect-account.ts` | 官网中英文用户中心。浏览器带限时 HttpOnly Cookie 调用 `/web/*`。受保护写操作还要核对当前网页会话 |
| `worldbase-admin/apps/connect` | 独立 Worker、账号 D1 与按需启动的 `RelayShard`。通过私有邮件服务发送验证码，验证设备签名，维护账号、会话、在线关系、组成员、授权与同步数据 |
| `worldbase-admin/apps/api` 和 `apps/web` | 管理员经 Cloudflare Access 和私有 `CONNECT_ADMIN` 绑定管理服务。管理员身份、下载和启动统计标识均不能替代用户登录或主机授权 |

账号库不保存聊天正文、任务内容、项目路径、附件或明文模型密钥。连接服务可见设备名称、路由、账号和群关系、在线与流量元数据。任务由目标电脑执行，模型请求沿用其本机配置。

## 登录、找回与自动绑定

1. 客户端先读 `accounts`。只有用户点击继续才发起 `login`。原生端用 `/v1/bindings/challenge` 和 `/v1/bindings/confirm` 发起设备签名流程，返回待处理的 `spaceId`、安全码、有效期与授权地址。桌面从受信主窗口主框架打开 `https://connect.worldbase.world/oauth/authorize`，仅允许合法的 `state` 参数。手机核对服务源与路径。不要在日志、分析或截图中保留完整授权地址。
2. 浏览器进入官网用户中心并核对设备及安全码。官网带精确的 `Origin`、`X-WB-Web` 和 Cookie 发送 JSON POST。`/web/session` 提供当前会话与邮箱入口状态。官网直接登录没有设备申请，不能据此把当前设备加入账号。
3. 已直接登录官网且 `canApproveApp` 为真时，由用户核对账号与安全码，点击确认后用 `/web/app/approve` 提交 `state` 和 `safetyCode`。不会再发验证码或创建新浏览器会话。未登录时 `/web/email/start` 可携带设备申请的 `state`。`/web/email/finish` 只提交 `requestId` 和六位字符串 `code`，须保留前导零。通行密钥经 `/web/passkey/start` 与 `/web/passkey/finish` 完成验证。原生端继续签名取回结果。
4. 分开判断 `signedIn` 和 `approved`。网页登录成功但申请取消或过期时，设备仍未绑定。桌面可切回聊天等待完成，手机返回前台后检查结果。应用用原 `spaceId` 执行 `finish`，由原生端签名完成 `completeLogin`，再刷新账号、设备与主机列表。取消、过期或切换账号后不得将旧结果写入新账号。

| 邮箱模式 | 应验证的行为 |
| --- | --- |
| `access` | 进入已绑定账号。首次验证未绑定邮箱会创建账号。昵称、设备名相同不会合并账号 |
| `recover` | 「找回账号」只查找已绑定账号。验证后无匹配时不创建账号 |
| `link` | 旧通行密钥用户先用原凭证进入原账号，再到「账号与安全 → 绑定邮箱」。要求近期通行密钥或已配置的统一身份验证，开始和完成时都核对 `X-WB-Session`。绑定冲突保留原绑定，这一步不批准设备 |

**旧客户端兼容。** 原生 `register`、`pair`、`link` 的 `device` 用途和网页 `/web/pair`、`/web/finish`、`/web/cancel` 仍可见于兼容代码或隔离测试。普通用户入口不再展示设备自注册、配对码、扫码配对或手动选区。旧设备会话不能仅凭配对或昵称绑定邮箱。仍需保留跨账号共享主机与邀请入群的 `host`、`group` 流程，以及独立的自建服务入口。密钥同步里的扫码仅用于恢复备份。

## 授权与撤销验收

| 场景 | 操作与预期 |
| --- | --- |
| 同账号手机 | 绑定后看得到在线电脑。电脑「用户设置 → 设备与授权」核对手机安全码，选择项目或本机全部任务，再明确授予查看或操作权限。项目范围不能批准蜂群请求或读取本机助手群。整机授权下，两项能力也要分别选择 |
| [信任手机](../../harness-rs/crates/online-groups/src/connect/phone.rs) | 仅同账号可在电脑原生确认后持久化信任。电脑本地记录双方完整证书指纹、账号、范围和信任版本。手机点开目标电脑才申请 15 分钟会话。首次读取列表时，电脑复核本地记录、双向认证和服务端权限，不恢复旧票据。后台和启动时均不续期 |
| 权限变化 | 一台电脑可记住多部手机，同时只允许一部操作。按版本断开保留信任，取消信任、解绑或更换证书后必须重新确认。跨账号仅允许临时授权。手机可分别获得多台电脑授权。主机核对设备、授权代次、项目和任务票据。写操作结果不明时先查原任务与回执，禁止自动重发。撤权不会撤回已接受的任务 |
| [网页控制](../../harness-rs/crates/online-groups/src/connect/browser.rs) | 官网「我的设备」向同账号在线电脑申请控制，目标电脑在「网页控制」核对安全码后批准。按 `/web/control/start`、`state`、`send`、`end` 检查授权、标签页续期、切换栏目、主动结束、关闭网页、撤销与过期。仅转发加密请求，无离线命令队列，不能复用手机授权 |
| 跨账号共享 | 主机所有者按接收账号生成邀请码，对方用对应账号的手机提交申请。所有者批准共享后仍须为手机选择项目和操作权限。验证错误账号、过期邀请、未授权访问及其他主机不可见 |
| [官方在线群](../../harness-rs/crates/online-groups/src/connect/account_groups.rs) | 群主和成员属于账号，设备通过独立证书建立连接。验收群主离线时直接入群或排队审核、定向邀请、撤销、跨设备恢复及成员移除。退出登录或解绑不会解散群。群聊权限不授予任务访问。历史和附件由仍保存内容的授权设备同步 |

### 官方在线群协议

- 新版原生端使用 `/v1/me?groupTokens=1&compact=1&paged=1` 取得账号的 `officialGroups`、`groupWaitlist`、`groupInvites` 和 `groupQuota`。超过 40 个群时，Rust 按 `groupPage.cursor` 读取后续页，复核设备、账号、目录版本和顺序。完整目录校验通过后才更新群关系，部分结果不可替换本机列表。群凭据仅在原生端用于群内请求，不能传入网页、渲染层或 Dart。成员退出、被移除和设备解绑后需同步新凭据。
- [群列表、快捷切换和通知中心](../../apps/electron/src/renderer/components/chat/layout/sidebar-groups.ts)共用账号目录。消息事件只经 `groups.sidebar` 读取本机的群名称、未读数和最近提及摘要。注销和更换账号清除缓存，过期或跨账号的异步结果会被丢弃。
- 邀请链接使用 `https://worldbase.world/account#group=<code>`。二维码与链接内容一致。扫码只填表，用户确认后只向 `/v1/links/claim` 提交邀请码和 `purpose=group`。审核按申请 ID 处理，撤销按邀请 ID 处理。链接首次生成后只在发起端显示。这两个 ID 不能替代邀请码。
- 免费账号默认可创建 3 个官方在线群，额度取服务端返回值。加入别人的群、局域网、自建服务器及本地 AI 群独立计算。单群最多 512 台设备，额外设备排队期间保留历史并暂停同步。新版连接发送 `X-WorldBase-Group-Roster: 2`，仅官方账号的首次名单与增量更新后的完整名单可达 5 MiB，数据帧和其他控制消息仍限制在 65,572 字节。
- 迁移时保留旧群 ID 和本机历史，群主首次读取可补全旧群名称。完成迁移后，参与群聊的设备应一并升级，以便按账号恢复成员和轮换凭据。手机原有的免账号连接只允许受信任的 HTTPS 邀请和 WSS 自建服务器地址，不主动启动局域网广播。

### 手机与网页共用电脑对话

电脑通过[对话授权处理器](../../harness-rs/crates/lan/src/channel/task_link/device_chats.rs)提供目录、历史、可选项目、模型和发送能力。手机和网页分别取得授权，不能互用标识或凭据。Connect 沿用现有加密通道，无需增加云端对话库或迁移 D1。

- 手机通过任务列表里的 `shareChats` 判断是否能发送 `phoneChat`。电脑本地保存的信任记录默认按无对话权限解析，用户需要重新确认才开放。临时授权只在本次连接有效。整机可浏览全部普通对话，限定项目时同时检查分组、执行目标和工作目录。只读授权不提供模型选项和写票据。
- 只有可续期的网页控制选择「对话与控制」后，标签页才能通过加密 `/web/control/send` 发送 `workspace`。官网先检查 `list` 中的 `workspace` 标记。旧版网页协议的 `conversations`、`messages` 和 `prompt` 继续由[兼容处理器](../../harness-rs/crates/lan/src/channel/task_link/web_chats.rs)接收，只列最近 40 条。仅授权任务的连接仍只能操作任务。

- [电脑选择项](../../apps/electron/electron/main-process/device-chat-options.ts)用临时标识映射本机项目、历史文件夹和已启用的语言模型。项目路径、供应商密钥和原始 ID 不作为选项传输。目录按标题搜索和项目筛选，每页最多 30 条，运行中的优先。正文按可见消息分页，长消息用 UTF-16 偏移拆分，合并时检查相邻片段或重叠内容。不同设备或同名对话不能共用草稿。
- 手机或网页只在前台跟进回复，空闲时降低读取频率。列表翻页不轮换正在编辑的消息票据。网页收起时暂停读取，手机切到后台会隐藏正文，回到前台重新校验。
- [桌面会话服务](../../apps/electron/electron/main-process/web-conversations.ts)读取普通会话中的用户显示文字和助手回答。用户模型输入可能拼接了附件正文，优先使用显示块。群聊、外部渠道、临时窗口、工具调用和内部推理不在投影中。消息本身仍可能包含敏感文字，授权前需核对目标浏览器。
- 每次新建或追问需要一次性许可。已有对话还要核对用户最近读取的版本。网页发起的消息使用隔离文字模式。手机只有在目标明确绑定到选中的应用项目时，才允许列出、读取该项目文件。普通文件夹和仅用于分组的项目不授予文件权限。向正在执行的任务补充要求沿用原任务授权。历史工作线程校验版本后追加，遇到本机修改或删除放弃覆盖。未确认的写操作不能自动重试。
- 在本地联合验收中使用隔离账号、实际历史工作线程和回环模型，分别覆盖两种批准范围、电脑发起的活跃对话、查看历史、新建、继续、停止、重连，以及手机窄屏。不得用生产会话运行此用例。

## 设置同步与密钥备份

- **外观设置。** [桌面](../../apps/electron/src/renderer/components/chat/layout/ConnectPreferences.vue)和[手机](../../apps/mobile/lib/features/connect/preferences.dart)用 `preferences`、`savePreferences` 读写 `/v1/preferences`。官网从 `/web/session` 读取，用 `/web/preferences` 保存。只写 `revision`、`theme`、`chatFontSize`。初始 `revision=0` 表示未上传，主题限 `system`、`light`、`dark`，字号为 12 至 24 的整数，`updatedAt` 由服务端返回。用户确认上传或应用后才改对应一端。遇到冲突应刷新并重新核对。切换账号时丢弃旧请求结果。验证本地界面及时生效且不覆盖其他配置，手机外观由本机所有账号共用。
- **个人 API Key。** [备份协议](../../harness-rs/crates/online-groups/src/connect/vault.rs)与[加密实现](../../harness-rs/crates/online-groups/src/connect/vault/crypto.rs)由原生端共用。默认关闭。仅备份用户选定的供应商名称、HTTPS 地址、协议、模型和 API Key。恢复码由可信设备生成，客户端在本地加密后上传。服务端保留当前密文、修订号、更新时间与写入凭证校验值。官网只展示备份状态，不接收恢复码、明文或导入请求。
- **恢复与冲突。** 邮箱找回、通行密钥和设备安全码均不能解锁备份。验证错误恢复码、旧修订冲突后重新解锁、核对完整 HTTPS 地址、导入不替换默认供应商。清空云端、解绑或退出账号不会删除已导入的本机副本。泄露时应到原供应商轮换密钥。日志、截图和测试报告不得包含恢复码、二维码、明文凭据、验证码或会话标识。

- **手机本机存储。** [供应商配置](../../harness-rs/crates/memory/src/mobile_providers.rs)在保存时使用 AES-256-GCM 加密个人 API Key。Android 和 iOS 将随机生成的本机密钥放在排除备份的应用私有目录中，未使用硬件密钥库。读取旧数据不会触发迁移，重新保存配置时才会转换。验收应检查新写入的 SQLite 和 WAL，并验证换机后缺少本机密钥时不会带出原有凭据。

本次部署的版本、平台、测试方法及剩余限制见 [P1 正式环境验收记录](worldbase-connect-production.md)。

## 暂未开放的能力

桌面 `showAccountModels`、手机 `connectPlansEnabled` 和服务端 `PUBLIC_SUBSCRIPTIONS` 默认关闭。官网根据 `entitlements.publicSubscriptions` 隐藏套餐、体验申请和账号云模型入口。本机供应商配置和加密备份仍可用。官网「用量」为开发中提示，`/v1/usage` 未启用，不能用本机统计推算账号扣费。管理端的 `tokenBalance` 是账户余额，`dailyTokens` 是每日上限。配置权益不会启用模型网关、支付或结算。

## 本地联调

将 `the-world`、`worldbase-admin` 和 `worldbase` 放在同一父目录，按各仓库说明安装依赖。以下命令从 `the-world` 根目录运行。使用临时目录和隔离测试数据，不读写日常使用的应用资料。

### 不依赖线上账号的检查

```sh
(cd ../worldbase-admin && pnpm typecheck && pnpm test && pnpm build)
cargo build --manifest-path harness-rs/Cargo.toml --locked --no-default-features -p worldbase-app-server -p worldbase-mobile-ffi
cargo test --manifest-path harness-rs/Cargo.toml --locked -p worldbase-online-groups -p worldbase-lan -p worldbase-mobile-ffi -p worldbase-core -p worldbase-providers --lib
pnpm --dir apps/electron typecheck
pnpm --dir apps/electron test:online-groups
pnpm --dir apps/electron test:lan-bridge
pnpm --dir apps/electron test:renderer-navigation
pnpm --dir apps/electron test:locale-messages
pnpm --dir apps/electron test:ui --connect --screenshots
pnpm --dir apps/electron test:ui --sidebar --screenshots
pnpm --dir apps/electron build:electron
pnpm --dir apps/electron build
(cd apps/mobile && dart analyze lib test integration_test && flutter test test/connect_test.dart test/computer_workspace_test.dart test/official_groups_test.dart)
```

桌面 UI 测试使用模拟 IPC，检查用户菜单、浏览器继续、自动绑定回显、折叠详情、跨账号邀请、同步与退出。真实浏览器跳转、邮件投递和设备签名要另行核验。

侧栏升级应复用 `conversation-sidebar-{layout,grouping,sections,project-groups,workspace-folders}` 五项旧数据。新视图和固定的跨类型快捷方式单独写入 `conversation-sidebar-views-v1`。最近访问只保留 32 个带类型的 ID，写入 `conversation-sidebar-visits-v1`。用 `--sidebar` 验证旧分组、拖动、切换、搜索、草稿、重载和通知定位。点击通知不应触发授权、答复或入群审批。

### 临时 Worker 和原生通道

在单独终端从 `the-world` 启动 `(cd ../worldbase-admin && node scripts/connect-fixture.mjs 18791)`。确认调试构建使用 `http://127.0.0.1:18791` 后再运行以下用例。

```sh
cargo test --manifest-path harness-rs/Cargo.toml --locked -p worldbase-online-groups --lib connect::tests:: -- --ignored --test-threads=1
(cd apps/mobile && WORLDBASE_CONNECT_ORIGIN=http://127.0.0.1:18791 flutter test test/connect_ffi_test.dart)
```

[手机 FFI 用例](../../apps/mobile/test/connect_ffi_test.dart)启动隔离的桌面进程，覆盖多账号、自有与共享主机、项目隔离、信任手机、断开重连、任务回执、撤权、群聊与密钥恢复。[原生信任测试](../../harness-rs/crates/online-groups/src/connect/tests/phone_consent.rs)还会冷启动两端并模拟本地授权文件损坏。手机 FFI 测试未设置服务源时会跳过。部分测试用兼容接口准备身份，不覆盖正式邮件验证。仅在专门验证隐藏能力时给本地临时 Worker 设置 `WB_FIXTURE_PUBLIC_SUBSCRIPTIONS=1`。

### 官网与桌面联合验证

先停止手动启动的临时 Worker，释放端口 `18791`。在单独终端运行 `(cd ../worldbase && pnpm dev --hostname 127.0.0.1 --port 18889)`。官网仅在开发模式且来源精确为 `http://127.0.0.1:18889` 时使用本机服务。不要改用 `localhost` 或其他端口，否则可能访问正式服务。

运行 `pnpm --dir apps/electron test:connect-site`。[联合测试](../../apps/electron/tests/connect-site.cjs)自行启动临时 Worker 与隔离收件箱，验证邮件验证码、找回、官网导航登录态、第二台电脑免重复发码、设置同步、网页收发和默认隐藏项。测试通过本机模拟模型保持真实桌面会话，检查网页消息按序各写入一次。另用同一账号下没有普通对话和任务的第二台电脑，检查新对话入口、重新展开后的草稿、首条回复和两台主机的历史隔离。测试不投递真实邮件，系统通行密钥与真实浏览器切回应用仍需单独验收。

设置 `WB_SITE_CONTROL_SOAK_MS=965000` 可以在两次发送之间保持原标签页超过 15 分钟。检查授权 ID 不变，原生控制仍有效，第二条消息只写入一次。开启自动续期需同时满足原生端批准时支持 `renewable`、官网持有原标签页随机凭据、直接网页登录会话仍有效。控制采用 300 秒滚动授权，网页约每分钟发起一次状态检查，电脑在即将到期和每次调度前复查。新版加密包包含单调递增的 `sequence`。同一授权下 `threadId` 只关联任务与草稿，命令仍须使用每次刷新的单次 `ticket`。未协商续期的旧版仍按原时限执行。

### 手机模拟器

1. 重新启动临时 Worker。编译调试版 Rust 库时设置 `WORLDBASE_CONNECT_ORIGIN=http://127.0.0.1:18791`，按[移动端说明](../../apps/mobile/README.md)准备对应平台的原生库。先确认应用连接回环地址。
2. Android 用 `adb -s "$DEVICE_ID" reverse tcp:18791 tcp:18791`，多主机测试另转发端口 `18792`。iOS 模拟器直接使用回环地址。
3. 在 `apps/mobile` 运行 `flutter test integration_test/connect_e2e.dart -d "$DEVICE_ID"`。该用例包含旧设备流程、群消息、备份恢复与撤销，不能替代正式登录验收。
4. 多主机用例先在 `the-world` 根目录另开终端运行 `node scripts/connect-phone-fixture.mjs`。再在 `apps/mobile` 运行 `flutter test integration_test/connect_hosts.dart -d "$DEVICE_ID" --dart-define-from-file=.dart_tool/worldbase-connect-e2e.json`。临时文件仅供当次测试，禁止提交。该用例实际打开两台同名电脑，查阅历史后切换目标，在手机选择项目和模型发消息，最后从电脑的历史文件核对回复。Android 测试数据放在应用支持目录下的独立临时子目录，避免继承缓存组的权限。
5. 验收后停止临时服务、撤销测试端口转发，清除测试参数并恢复正式原生库。发布构建使用 `lib/main.dart`，核查产物不含测试地址、临时凭据或测试入口。

## 成本观察与发布

- **本地负载。** 在客户端仓库运行 `node scripts/check-connect-load.mjs`，需要观察长连接恢复时追加 `--soak`。设备通过 WebSocket 接入按区域和账号分片的 Durable Objects，空闲时可休眠。群消息走推送，重连或权限变化后补同步。观察集中重连、跨分片流量、活跃群与附件的影响。区域提示不承诺数据驻留，空闲应用帧少也不代表零费用。
- **发布前。** 依照 `worldbase-admin/docs/connect.md` 核对独立 D1 的待应用迁移、精确 HTTPS 服务源与官网来源、私有邮件绑定和发件域、现有邮件密钥绑定、管理权限及费用告警。保留既有邮件密钥与校验记录，勿复制或重置。确认订阅默认关闭。
- **发布顺序。** 先验证兼容现有客户端的 Connect、在线通道和管理绑定，再发布官网及包含新原生库的完整客户端。检查服务健康、邮件投递、原通行密钥用户绑定邮箱、取消及过期申请、跨设备自动连接和权限撤销。用真实浏览器和手机核对锁屏、前后台切换、断网重连、网络切换及不同账号隔离。
- **观测与回退。** 分开观察发信限额、登录错误、限流响应、连接与授权失败、WebSocket 消息量、对象活跃时长和 D1 行读写。费用以平台实际计量为准。异常时先暂停受影响入口，再按需回退至兼容当前数据库的组件。保留邮箱绑定、撤销记录与最新密文，避免整体恢复旧快照使过期授权或旧备份重新生效。
