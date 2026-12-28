# WorldBase 移动端

默认进入本机对话。可以直接开新会话、使用工具、建助手群，也可以从顶部切换到协作。手机使用独立数据目录和设备身份。模型推理使用已配置的供应商，开发测试可以使用 Mock。

## 工具和群聊

- 在「工具库」写下用途，点「发送给 AI」启动单独的本机对话。也可以从助手回复的「… → 做成小工具」带入内容，编辑后再发送。使用支持工具调用的模型，按当前权限设置确认创建。成功后点「打开小工具」，或在「我的小工具」里再次打开。长按可删除。
- 工具库不预装表单。原有清单、记账和分账数据可在「旧版小工具记录」中查看和复制。手动添加的网页单独列出。
- 从「我的对话 → 群聊」或「协作 → 群聊」收发群消息。「任务」查看本机执行记录、定时任务和绘图队列。电脑群聊记录从群聊页查看，需电脑另行授权。
- 在「协作」或「设置 → 账号与主机」点「连接电脑」。浏览器验证后，手机会自动绑定并列出同一账号的电脑。使用「添加账号」管理其他账号的主机和群聊。操作权限由电脑单独批准。
- 电脑在「用户设置 → 设备与授权」开启「共享对话」并确认手机后，点「协作」中的电脑即可浏览授权范围内的普通对话。点顶部名称直接换机。新建时在输入框上方选电脑上的项目、供应商和模型。电脑保存对话与回复，手机只在本次工作台里保留按账号、电脑和授权隔离的草稿。另有「连接项目」入口可继续使用原有的独立项目连接。
- 本机新保存的个人 API Key 会加密存储。旧版数据在重新保存供应商配置时转换。可选的云端备份使用后量子加密，在另一台可信设备上用独立恢复码解锁并导入。详见[用户指南](../../docs/guides/worldbase-connect.md)和[联调与上线](../../docs/development/worldbase-connect.md)。

## 开发原则

优先使用 [Rust Harness](../../HARNESS.md) 的现有能力。新增能力先查 `harness-rs/crates/protocol`、`core` 和对应服务。若缺少移动端入口，在 Rust 端补充受限接口和契约测试。Flutter 负责视图、交互、草稿、系统权限与宿主适配。

- 会话、供应商协议、模型请求、工具、权限、记忆、任务和群成员调度都在 Harness 处理。移动端只接收适用于本机的能力。
- [mobile-ffi](../../harness-rs/crates/mobile-ffi/src/lib.rs) 在应用内启动经过鉴权的回环服务。[HarnessClient](lib/core/harness_client.dart) 管理连接和事件。更改原生代码后必须重建对应平台的库，热重载仅更新 Flutter。
- [协作与连接说明](../../docs/mobile/mobile-workbench-plan.md) 区分双向在线群聊、单独授权的电脑群聊查看、电脑任务控制和桌面项目访问。各自的权限不可互换。

## 运行

以下命令从仓库根目录开始。移动端和 Android CI 使用 Flutter 3.50.1（包含 [iOS ProMotion 启动崩溃修复](https://github.com/flutter/flutter/pull/191641)），并需要 Rust、pnpm 和目标平台工具链。使用 [FVM](https://fvm.app/) 时可在仓库根目录运行 `fvm install`，或将对应 SDK 的 `bin` 放在 `PATH` 首位。

```sh
(cd apps/mobile && flutter pub get)
pnpm dev:ios
# 或使用 Android 设备
pnpm dev:android
```

iOS 最低支持 iOS 15.0，构建需要 Xcode、CocoaPods、Python 3 和对应的 Rust Apple target。项目暂保留 CocoaPods 集成，由 [WorldBaseRust.podspec](ios/WorldBaseRust.podspec) 在构建时编译并链接对应架构的 Rust 库。设置 `IOS_SIMULATOR_UDID` 可以指定模拟器；真机安装需要开发签名。

Android 需要 JDK、SDK、NDK 和对应的 Rust Android target。开发脚本会按 `ANDROID_ABI` 编译并复制原生库，默认使用 `arm64-v8a`。如果仅构建 ARM64 调试包，使用默认 Cargo 目录时运行以下命令。

```sh
bash scripts/build_rust_android.sh --locked
mkdir -p apps/mobile/android/app/src/main/jniLibs/arm64-v8a
cp harness-rs/target/aarch64-linux-android/release/libworldbase_mobile_ffi.so \
   apps/mobile/android/app/src/main/jniLibs/arm64-v8a/
(cd apps/mobile && flutter build apk --debug --target-platform android-arm64)
```

## 验证

```sh
pnpm test:flutter
(cd apps/mobile && dart analyze lib test integration_test)
(cd apps/mobile && flutter devices)
(cd apps/mobile && flutter test integration_test/app_e2e.dart -d "$DEVICE_ID")
```

iOS 发布前，从仓库根目录运行以下命令，检查归档中的可执行文件是否仍然导出启动、停止和读取访问令牌所需的三个原生函数。无签名归档可用于本地检查。要导出可安装的 IPA，还需配置签名证书和描述文件。

```sh
(cd apps/mobile && flutter build ipa --release --no-codesign)
bash scripts/verify-ios-archive.sh
```

`pnpm test:flutter` 会重建开发机的 Rust 动态库。整机测试前把 `DEVICE_ID` 设为专用模拟器或测试设备的标识，Android 先准备匹配 ABI 的原生库。测试使用临时数据目录、真实 FFI 和 Mock 模型，检查本机对话、群聊、工具与设置。整机测试会安装测试入口，交付前须重新构建普通应用。

[双端回环测试](../../harness-rs/crates/mobile-ffi/src/groups/roundtrip.rs) 使用两套独立设备身份和本地转发服务，可以在允许回环通信的环境验证邀请、消息、设备授权与撤销。

```sh
cargo test --manifest-path harness-rs/Cargo.toml -p worldbase-mobile-ffi --lib
```

### Connect 账号与跨设备测试

按[本地验收步骤](../../docs/development/worldbase-connect.md#本地联调)启动临时 Worker 并构建调试版桌面 app-server。普通工作站测试设置 `WORLDBASE_CONNECT_ORIGIN=http://127.0.0.1:18791` 后可运行 `flutter test test/connect_ffi_test.dart`。集成测试需使用专用模拟器和指向回环服务的 Rust 库，客户端启动后会先核对地址。禁止打包测试库用于真实分发。

- iOS 模拟器在运行 Flutter 构建命令前设置 `WORLDBASE_CONNECT_ORIGIN=http://127.0.0.1:18791`，使用 Debug。恢复普通应用时清除变量，重新构建 `lib/main.dart`。
- Android 脚本默认使用 release 配置。仅做本地测试时，在仓库根目录运行下面的命令，为账号模块开启调试检查并复制测试库。请先保存原有的应用库，验证完成后还原，或按本文「运行」部分重新编译并复制正式库。

```sh
WORLDBASE_CONNECT_ORIGIN=http://127.0.0.1:18791 \
  bash scripts/build_rust_android.sh --locked \
  --config 'profile.release.package.worldbase-online-groups.debug-assertions=true'
mkdir -p apps/mobile/android/app/src/main/jniLibs/arm64-v8a
cp harness-rs/target/aarch64-linux-android/release/libworldbase_mobile_ffi.so \
   apps/mobile/android/app/src/main/jniLibs/arm64-v8a/
```

`integration_test/connect_e2e.dart` 覆盖手机 UI、双账号、网站批准、群消息和后量子备份恢复。`integration_test/connect_hosts.dart` 用一次性本机夹具复用工作站端相同的四主机权限和密钥互通断言。运行完请重新构建普通安装包。
