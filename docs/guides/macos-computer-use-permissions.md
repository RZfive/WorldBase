# macOS 安装版电脑使用权限

## 如何开启

1. 在聊天输入框中点击「操作电脑 · 需授权」。也可以从「设置 → 通用设置 → 通知与权限」或 Bot 的权限设置进入同一个面板。
2. 点击「辅助功能」和「屏幕录制」各自的「去授权」，在系统设置里打开当前应用的开关。辅助功能用于鼠标与键盘输入。屏幕录制用于将主屏幕截图发给当前模型，建议使用支持图像输入的模型。
3. 若权限列表里找不到应用，把面板中的应用图标拖入对应列表并开启开关。也可以选择「在访达中显示」，再用系统设置的添加按钮选择同一份应用。
4. 返回面板后自动复查，也可点「重新检测」。若显示「待生效」或系统要求重新启动，按 **⌘Q** 退出后重新打开应用。
5. 在聊天中点击「开启电脑使用」。输入框显示「已授权」时，电脑操作仍处于关闭状态。点击切换成「已开启」才会让后续消息获得这项能力。聊天的开关不会传给其他对话。切换到其他聊天时，可以返回正在使用电脑的对话或停止该任务。Bot 仍使用各自的设置。

## 权限检查与恢复

- 启动时，Electron 主进程通过 `systemPreferences.getMediaAccessStatus('screen')` 与 `isTrustedAccessibilityClient(false)` 读取当前应用的状态并缓存。切换聊天、浏览设置、普通窗口聚焦均不会轮询权限。打开授权面板、面板重新获得焦点、点击重新检测、开启电脑使用和发送已开启的请求时会复查。若两项系统权限都已授予，且实际执行操作的 Rust 服务已运行，还会通过 `permissions.computerUse` 核对服务是否已能使用这两项权限。
- 只有点击对应授权按钮才会从面板请求该项权限。录屏登记使用 `desktopCapturer.getSources`，缩略图尺寸为零且不获取窗口图标，不保留返回内容。设置页打开、拖动和列出来源都不能证明授权成功。
- 拖放和访达入口都由主进程从自身可执行文件确定应用路径。开发版对应 `Electron.app`，安装版有自己的 `com.theworld.app` 身份，两者需要分别授权。无法拖入时展开面板下方的帮助，核对正在运行的应用路径。
- 仍未生效时，请确认从「应用程序」目录里的 WorldBase 启动，避免从 DMG 或同名副本启动。完全退出后，在「系统设置 → 隐私与安全性」中只移除对应权限列表里旧的 WorldBase 条目，重新添加当前的安装版。Apple Silicon 本地临时签名包可能绑定构建的 cdhash，覆盖安装后旧条目可能失效。无需全盘访问、重置 TCC 或关闭 hardened runtime。
- macOS 仅操作主屏幕。执行层用原生辅助功能和 CoreGraphics 确认前台应用、窗口和主屏幕，无需通过 System Events 读取焦点。切换窗口后需要重新观察才能继续输入。

## 打包与签名

已有命令仍支持无证书的本地调试包：

```sh
pnpm electron:build:mac:arm64
```

`afterSign` 钩子使用 `/usr/bin/codesign -d --verbose=4 -r-` 检查**产物本身**。缺少 team-backed 签名时会打印授权失效与恢复说明，不会替用户关闭系统安全检查。

正式发布需要在构建环境配置同一团队的 **Developer ID Application** 签名证书及私钥，再使用严格入口：

```sh
# 先检查可用身份（不输出私钥）
security find-identity -v -p codesigning

# 可由 electron-builder 自动选择有效证书，也可用 CSC_NAME / CSC_LINK 配置
pnpm electron:build:mac:arm64:signed
```

该入口设置 `mac.forceCodeSigning=true`、`mac.type=distribution`，找不到有效证书会失败。签名后检查也会拒绝 ad-hoc 或无团队身份的产物。对外分发还需要完成下面的公证流程。

### GitHub Actions 发布

如需签名和公证，在仓库的 **Settings → Secrets and variables → Actions → Repository secrets** 中配置以下五项。请勿将证书、私钥或密码写进仓库、命令行历史或工作流日志。

| Secret | 用途 |
| --- | --- |
| `MAC_CSC_LINK` | 包含私钥的 Developer ID Application 证书（.p12 文件的 Base64） |
| `MAC_CSC_KEY_PASSWORD` | 导出 .p12 时设置的密码 |
| `APPLE_ID` | 有权为该开发者团队公证的 Apple 账户邮箱 |
| `APPLE_APP_SPECIFIC_PASSWORD` | 该账户生成的 [App 专用密码](https://support.apple.com/zh-cn/102654)，请勿填写 Apple 账户登录密码 |
| `APPLE_TEAM_ID` | 证书所属开发者团队的 Team ID，可从已签名应用的 `codesign -dv --verbose=2` 输出中核对 `TeamIdentifier` |

推送版本号匹配的 `v*` 标签后，Release 会自动选择打包方式，并在 Actions 摘要中记录模式。旧标签重跑仍使用旧的工作流。

- **缺少任意一项（`unsigned`）** 时，工作流提示缺少的名称，继续生成普通包。即使已上传证书，也不使用 Developer ID，不提交公证。Apple Silicon 应用保留本地临时签名，下载后仍可能被 Gatekeeper 拦截。
- **五项齐全（`signed`）** 时，工作流签名应用和 DMG，再按 [Apple 的分发指引](https://developer.apple.com/documentation/xcode/packaging-mac-software-for-distribution) 将最终 DMG 提交公证，附加并验证票据，检查镜像和应用能否通过 Gatekeeper。签名、公证或验票失败仍会终止发布。

两种模式都会验证 DMG 完整性、应用和 ARM64 内置服务，生成最终 blockmap 和 SHA-256，并照常上传安装包与热更新包。热更新包仍需 `HOT_PAYLOAD_PRIVATE_KEY` 签名。

若公证被拒，请查看 `Notarize and staple macOS disk image` 步骤中 Apple 返回的日志，定位具体二进制文件。发布前可在另一台 Mac 上检出对应版本，从仓库根目录执行以下只读检查。签名包先导出 `APPLE_TEAM_ID` 环境变量，再对照构建摘要里的 SHA-256。普通包跳过 `stapler`，使用 `bash scripts/verify-macos-dmg.sh "$dmg" unsigned` 验证。

```sh
version=$(node -p "require('./apps/electron/package.json').version")
dmg="$HOME/Downloads/WorldBase-$version-arm64.dmg"
shasum -a 256 "$dmg"
xcrun stapler validate "$dmg"
bash scripts/verify-macos-dmg.sh "$dmg"
```

### 诊断已安装的应用

只读检查当前安装：

```sh
codesign -d --verbose=4 -r- /Applications/WorldBase.app
codesign --verify --deep --strict /Applications/WorldBase.app
spctl --assess --type execute --verbose=2 /Applications/WorldBase.app
/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' /Applications/WorldBase.app/Contents/Info.plist
```

关注 `Signature=adhoc`、`TeamIdentifier=not set`、`designated => cdhash ...`，以及路径是否确实指向用户授权的那份应用。`spctl` 返回 `source=Unnotarized Developer ID` 说明系统没有认可该包的公证状态。请检查发布流程，保留系统隔离保护。有效的文件签名验证与 TCC 授权是两件事，验证通过不代表已得到用户许可。

## 回归验证

```sh
node --test scripts/notarize-macos-dmg.test.mjs apps/electron/tests/macos-packaging.test.mjs
pnpm --dir apps/electron test:computer-use-permissions
pnpm --dir apps/electron test:ui
pnpm electron:typecheck
pnpm --dir apps/electron build
pnpm --dir apps/electron build:electron:bytecode
```

自动化测试覆盖启动只读一次、显式复查、进程授权差异、聊天切换和停止、每项检查独立失败、开发/安装/DMG/转移路径、明确授权请求、拒绝后的设置入口、并发点击合并、独立权限入口、非 macOS 分支与打包签名检查。单元测试使用模拟权限宿主，**不能代替安装到 `/Applications` 后的真人授权与重启复测**。
