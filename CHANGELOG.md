# 更新记录

## v0.2.0 · Desktop 集成、对话接续和 Bili Context

在 Windows 上，Claude Code 和 Codex 可以调用 DeepSeek Harness Desktop 随附的运行时，继续同一个 DeepSeek 会话。适用于装有 Desktop 0.3.0-rc.2 的环境。运行派发脚本仍需 Node.js 22.19 或更新版本。

### 主要变化

- 一次安装即可同时提供两个客户端的 Skill。默认优先使用 Desktop，仍支持独立 npm CLI。设置了 `DSH_BIN` 的环境会继续使用该入口，可用 `--runtime desktop` 明确选择 Desktop。
- 可按项目、精确标题或会话 ID 接续。普通任务使用 `headless`，带有 Agent 预设的对话使用 `sdk-preset`。指定的会话被锁或无法恢复时停止，并保留项目原来的当前会话。
- 用 `--dry-run` 检查运行时、会话、权限和插件。指定会话的权限超过配置，或在受限配置下无法核实时，派发器会要求明确选择权限。DSH 可能将显式传入的 `--mode` 保存在会话中。
- 可选用 Desktop 已安装的 Bili Context。首次成功派发后按会话 ID 记住是否注入插件。接续时通常可省略开关，避免反复切换影响缓存命中率。插件支持范围和示例见 [Bili 使用说明](README.md#skills-和-bili-context)。
- 新安装默认关闭上下文长度提醒。工具清单只展示前 40 项。工具调用次数、对话轮数和 20 万 tokens 都不会触发派发器主动换会话。
- 默认模型为 `deepseek-flash`，思考强度为 `max`。已核对 1214 版的示例单价，已有定价配置保持原值。

### 从 v0.1.0 升级

在新版项目目录执行以下命令。只使用一个客户端时，把 `both` 换成 `claude` 或 `codex`。

```bash
node scripts/install.mjs --target both --dry-run
node scripts/install.mjs --target both
node skill/dsh-native/ds-task.mjs --runtime desktop --new-session --dry-run
```

安装器会预检两个安装目录，并将被替换的文件备份到 `~/.dsh-native-backups/`。已有派发配置和 Profile 补丁保留。旧配置若包含 `contextWarnTokens: 200000`，仍会显示提醒，设为 `0` 可关闭。启用凭据复用时请沿用自己的认证配置。

### 已知限制

- Windows Desktop 打开对话就可能占用写入锁。关窗到托盘仍会占锁。请从托盘完全退出后按原会话 ID 重试。
- 已在 Windows 验证真实模型的普通派发和预设会话恢复。双端测试直接执行两份已安装的 Skill 脚本，未覆盖客户端自然语言触发。
- Bili Context 0.1.219 的跨进程折叠已用模拟模型验证。真实长任务的主动折叠时机及费用节省尚未量化。
- Desktop 0.3 的 macOS 真机表现和界面对外部写入的实时刷新仍待验证。参见 [macOS 测试步骤](README.md#macos)。
