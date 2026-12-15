# claude-dsh-native

[English](README.en.md) | 中文

[v0.2.0 更新与升级说明](CHANGELOG.md) · [本地候选版会话统计](#会话统计) · [macOS 0.3 验证步骤](#macos)

> 在 Claude Code 或 Codex 中，让本机 DeepSeek Harness 执行任务，按目录、对话标题或 ID 接续，汇总工具调用、Token 用量和费用估算。

这是一个非官方项目。Windows 上优先使用 [DeepSeek Harness Desktop](https://github.com/deepseek-ai/deepseek-harness) 随附的命令行程序。普通派发走 `headless`，已有桌面预设的对话走 `sdk-preset`。两者各自启动进程，使用相同的 DSH 用户数据目录。

安装后可以直接说「让 DeepSeek 接着桌面端的『数据清洗方案』继续，按上次讨论的步骤检查测试结果」。标题重名时，先用工作目录或 ID 确认具体对话。

```
=== DeepSeek 任务结果 ===
状态：完成（exit 0，用时 11s）— completed
会话：session-…（接续）
本次用量：1 次请求，输入 9571 tokens（缓存命中 9344，98%），输出 5；当前上下文约 9571 tokens
费用估算：约 ¥0.0004（闲时价，北京时间 12-15 18:57，命中 ¥0.0002 + 未命中 ¥0.0002 + 输出 ¥0.0000，单价核对于 2026-12-15，以账单为准）
目录：…（权限 workspace-write）
日志：~/.dsh/dispatch-logs/20261215-185737-d78c38
工具调用：0 次
--- DeepSeek 的回答 ---
…
```

## 和直接调 API 的委派工具有什么不同

[handoff](https://github.com/dazuiba/handoff)、[claude-delegator-deepseek-mcp](https://github.com/fjgbue/claude-delegator-deepseek-mcp) 这类工具把一段提示词发给 DeepSeek API，拿回一段文本，读文件、改文件、跑命令还是 委派方自己来。

这里的执行端是 DeepSeek Harness 本身，是一个完整的 agent：

- 自己读文件、改文件、执行命令、跑测试，Claude Code 或 Codex 检查结果和 diff；
- 有会话：同一个项目的后续任务接续同一个 dsh 会话，DeepSeek 记得已经读过的文件和做过的事，不用重读，历史部分走 DeepSeek 的上下文缓存；
- 有 dsh 自己的权限模式和沙箱（`read-only` / `workspace-write` / `danger-full-access`）；
- 会读取项目里的 `AGENTS.md` / `CLAUDE.md`，项目约定两边共用；
- 会话也能在 DeepSeek Harness Desktop 或网页版里查看。

代价是要在本机装 dsh，而且 dsh 还是开发者预览版，接口可能变化。

## 功能

- **按项目接续会话**：按 `--workdir` 记住每个项目的"当前会话"，默认接续；也支持 `--new-session`（新开并设为当前）、`--one-off`（临时新开，不改当前会话，适合并行任务）、`--session-id`（接续指定会话）。
- **按目录自动接续遇锁时可临时新开**：dsh 每个会话同一时间只允许一个写入方。仅按目录自动接续时，如果报 `already owned by an active write handle`，自动改为新开一次，当前会话保持不变；会话已不存在时新开并设为当前会话。
- **用量和费用估算**：从 dsh 会话日志里读出本次的请求数、输入/缓存命中/输出 tokens，按配置的单价和高峰/闲时段估算人民币费用。
- **编码安全**：任务文本按原始 UTF-8 字节写进 dsh 的 stdin，headless 事件流（`--json`）原样落盘，SDK 模式仅记录本轮摘要事件，不经过 shell 的编码转换。
- **跨平台**。派发工具使用 Node 内置模块。支持 Windows、macOS 和 Linux，具体运行时选择见安装说明。
- **在 Desktop 里按项目显示**：派发的会话会排队登记，用 `open-desktop.mjs` 打开 Desktop 时自动挂到对应文件夹的工作区，不再全部堆在"未分组"里。见下文。
- **日志**：每次运行写到 `~/.dsh/dispatch-logs/<时间戳>/`：`task.md`、`events.jsonl`、`answer.md`、`stderr.log`、`patch.yml`。

## 安装

运行派发脚本需要 Node.js 22.19+，推荐 Node 24。已有 Windows Desktop 并带有 `resources/runtime/cli/bin/dsh.cmd` 时，可以省去全局安装 dsh。也支持单独安装 `npm install -g @deepseek-ai/dsh`。独立 dsh 0.3.0-rc.2 要求 Node `^24.22.3 || >=26.13.1`，Desktop 自带匹配的运行环境。

```bash
git clone https://github.com/jxnxkx/claude-dsh-native.git
cd claude-dsh-native
node scripts/install.mjs --target both --dry-run
node scripts/install.mjs --target both
```

用 `--target claude`（默认）安装到 `~/.claude/skills/dsh-native/`，用 `--target codex` 安装到 `~/.agents/skills/dsh-native/`。也可传单个技能父目录。安装器把将被替换的文件备份到 `~/.dsh-native-backups/`，保留已有 `dispatch-config.json`，只在缺失时创建默认配置。它不会安装 DSH 插件或修改 Profile。

从旧版升级时，在新版源码目录重复运行上面的安装命令即可。双端安装会先检查两个目标。如果 `DS_DISPATCH_CONFIG` 指向即将被替换的技能文件，请先把配置另存到技能目录外并更新该变量。旧配置中的价格、`contextWarnTokens`、凭据复用和权限设置都将保留。

下面的示例从仓库根目录运行。安装后也可换成对应的技能目录。

```bash
node skill/dsh-native/ds-task.mjs --dry-run
node skill/dsh-native/ds-task.mjs --list-sessions --workdir ./my-project
node skill/dsh-native/ds-task.mjs --session-title "数据清洗方案" --dry-run
node skill/dsh-native/ds-task.mjs --session-title "数据清洗方案" --task "沿用之前的数据口径，核对汇总表"
node skill/dsh-native/ds-task.mjs --session-id session-xxx --task "继续检查测试结果"
node skill/dsh-native/ds-task.mjs --runtime desktop --workdir ./my-project --task "运行测试"
```

### 选择运行时和对话

- `--runtime auto` 默认优先探测桌面包里的命令行程序，未找到可用版本时尝试 npm。显式设置的 `DSH_BIN` 在自动模式下仍指向独立 JS 入口。可用 `--runtime desktop` 或 `--runtime npm` 固定来源。选择完成后执行失败不会换另一套程序重跑。
- Windows 直接用 `dsh.cmd` 对应的 Electron 程序、Node 模式和内置 `cli.js` 参数，不经过命令解释器。桌面更新后下次调用会重新探测。macOS 仅在检测到匹配的应用布局时使用内置运行时，Linux 使用独立 CLI。
- `--dry-run` 输出选择的运行时、Profile、工作目录、会话 ID、权限和插件登记状态，不启动任务。`--list-sessions` 只输出本机索引里的会话元数据。可用 `--workdir` 限定项目，避免展示无关项目的标题。
- `--session-title` 精确匹配本地会话索引。标题尚未入索引、改过名或同名时，用 `--session-id`。能确定目录就无需再传 `--workdir`。明确指定标题或 ID 时，写入锁冲突、目录不符、会话不存在、子会话等情况均停止。不会悄悄新开，也不改项目的默认会话。
- DSH 0.3 的 `headless` 无法直接恢复带 Agent 预设的会话。这时脚本通过 `sdk-preset` 的 `session/resume` 恢复原 ID，核对目录后才发送任务。需要配置 `agent.provider` 和 `agent.model`。DSH 会记录模型选择。
- 指定会话默认沿用已保存的权限。预检会先核对会话日志，缺少权限事件时再看本地索引。若权限超过派发配置，或在受限配置下无法核实权限，`requiresExplicitMode` 为 `true`，脚本会在发送任务前停止。确认权限后可显式指定 `--mode read-only` 等选项。**显式选择可能持久改变原会话权限**。新建任务和按目录自动接续使用派发配置。
- `maxToolLines: 40` 只截短屏幕上的工具清单，日志仍保留。工具数量、接续次数和 20 万 Token 这三个数值都不会触发脚本切换会话。模型窗口、原生压缩和实际费用仍受 DSH 与模型限制。

### Skills 和 Bili Context

两个执行 Profile 都能发现 `~/.dsh/skills/` 中的技能。插件按 Profile 登记。在 Desktop 装了 [Bili Context](https://github.com/ranxianglei/billion-context) 后，`headless` 和 `sdk-preset` 不会自动继承它的设置。

**建议从第一轮确定是否使用 Bili，同一会话尽量保持不变。** 一次真实模型测试中，半途启用 Bili 后，该轮缓存命中率从 98% 降到 51%，上下文增加约 5,700 tokens。这是一次观测，实际变化取决于会话内容。

```bash
# 预检和首次派发都带上 --with-bili
node skill/dsh-native/ds-task.mjs --runtime desktop --workdir ./my-project --new-session --with-bili --dry-run
node skill/dsh-native/ds-task.mjs --runtime desktop --workdir ./my-project --new-session --with-bili --task "检查数据清洗方案"

# 之后用上次输出的真实会话 ID，或者按目录、精确标题接续，省略开关
node skill/dsh-native/ds-task.mjs --session-id session-EXAMPLE --dry-run
node skill/dsh-native/ds-task.mjs --session-id session-EXAMPLE --task "继续核对异常记录"
```

选择按以下顺序生效。

1. `--bili-preset 400k` 启用 Bili 并指定档位。单独传 `--with-bili` 会启用 Bili 并重新采用派发配置的 `biliPreset`，默认 `null` 表示沿用插件设置。`--no-bili-overlay` 清除预设、跳过注入，不能与前两项同用。目标 Profile 已登记的插件仍可运行。
2. 省略这些参数时，沿用该会话上次成功派发的开关和预设。记录按真实会话 ID 保存到 `$DSH_HOME/dispatch-bili/choices/`，改名不影响选择。旧记录仅有开关时保留无预设状态。预检和失败的派发不会改写记录。
3. 没有记录时按配置选择。只有设为 `"withBili": true` 才会默认启用 Bili 并应用 `biliPreset`。新建、`--one-off`、遇锁临时新开和无记录的旧会话都适用。

用 `--dry-run` 查看 `withBili`、选择来源 `biliSource`（`flag`、`session` 或 `config`）及 `biliChange`（是否将改变已保存的选择）。同时检查 `billionContext` 中的目标 Profile。`listed` 表示已登记并找到包，`desktop-overlay` 表示本次计划引用桌面插件。

请只使用可信的插件安装包。目标 Profile 已登记时直接使用，否则通过当次的 `--patch` 引用 Desktop 已登记的原生插件入口及压缩策略。派发器不复制整份桌面配置，也不改现有的 `cordis.patch.yml`。目前支持 DSH `0.3.0-rc.2` 的标准 Profile 布局，缺包、禁用、版本或配置冲突时停止，避免静默改变压缩方式。

插件可能启动本地代理、写入会话缓存并检查更新。临时接入时默认指定 `~/.dsh/dispatch-bili/<profile>/sessions` 作为插件存储目录，尊重已有 `BILI_SESSIONS_DIR`。接入会调整 DSH 原生压缩策略。请先用独立的测试会话验证，勿将插件登记或补丁生成视为已完成折叠。

### 验证派发使用的 Bili 参数

**v0.3.0-rc.2 本地候选版**提供三档提醒间隔。`--bili-preset` 可选 `256k`、`400k`、`500k`，分别对应 256,000、400,000、500,000 tokens。预设只覆盖插件全局的 `compress.nudgeGrowthTokens`。它控制上下文增长多少后可以提醒模型折叠，达到间隔也不保证折叠。

```bash
node skill/dsh-native/ds-task.mjs --workdir ./my-project --new-session --bili-preset 400k --dry-run
node skill/dsh-native/ds-task.mjs --workdir ./my-project --new-session --bili-preset 400k --task "检查数据清洗方案"
```

- 预检时看 `biliPreset` 和 `biliNudgeGrowthTokens`，未选预设时两项均为 `null`。`biliConfigSource` 显示基础配置来源，依次优先使用环境变量 `BILI_CONFIG_FILE`、派发配置 `biliConfigFile`、插件默认配置。
- 预设要求使用本地代理，已有基础配置文件须为标准 JSON 对象。派发器在私有临时目录生成快照，隔离本轮的 `XDG_STATE_HOME`，不改原文件。快照可能含敏感信息，运行结束后自动清理，异常终止时可能残留。
- 派发后用 `--session-stats` 查看 `monitor.latest` 里的 `profile`、本轮所选的 `biliPreset` 和插件最后报告的 `nudgeIntervalTokens`。未观测到间隔时，实测值为 `null`，`warnings` 包含 `bili-preset-unverified`。预设与实测不一致时会提示 `bili-preset-mismatch`，可检查模型或路由是否单独配置了间隔。

如需自定义间隔，可把 `{"compress":{"nudgeGrowthTokens":25000}}` 存为独立的 UTF-8 JSON 文件，将绝对路径填入 `biliConfigFile`，并保持 `biliPreset` 为 `null`。不使用预设时，运行中的代理可能沿用旧配置。插件 0.1.219 在测试中的默认间隔为 50,000 tokens，提前提醒可能增加缓存重建成本。

### 会话统计

本地候选版支持只读查询已有会话，无需启动 DSH 或调用模型。在候选版源码根目录任选一条命令。按 ID 或精确标题查询时可加 `--workdir` 限定项目，只传目录则查询该项目的当前派发会话。

```bash
node skill/dsh-native/ds-task.mjs --session-stats --session-id session-EXAMPLE
node skill/dsh-native/ds-task.mjs --session-stats --session-title "数据清洗方案" --workdir ./my-project
node skill/dsh-native/ds-task.mjs --session-stats --workdir ./my-project
```

输出的 JSON 包含 `sessionId` 和以下三项。

- `usage` 汇总 DSH 本地历史。缓存命中率等于累计命中输入量除以累计输入量。当前输入量取最后一次请求，峰值取所有请求中的最大值。费用按每条记录的时间和当前配置的单价累计，缺少时间戳时给出估价区间 `costRangeCNY`。历史不完整时 `complete` 为 `false`。
- `monitor` 只覆盖新版实际监测的派发轮次。插件注入的提醒（`nudges`）和模型调用 `compress` 的次数（`compressAttempts`）分别统计。**只有插件明确返回 `applied` 才计入 `confirmedFolds`**，没有新增折叠块的 `reason=noop` 会被排除。缺少诊断时，提醒和确认次数未知。工具输出也会影响本轮首末请求的输入量差值。
- `warnings` 提示连续收到提醒却没有确认折叠（`nudges-without-fold`）、缓存命中率骤降（`cache-drop`）等情况。提示不会切换会话，阈值见[配置文件](#配置文件)。

派发器只读取 `billion-context` 0.1.219 本轮追加的诊断日志。优先使用 `ACP_LOG_FILE` 指定的本机绝对路径。未设置时检查 `$XDG_STATE_HOME/billion-context/bili.log`（默认 `~/.local/state/billion-context/bili.log`）和 `~/.pi/acp.log`。

新增的 `~/.dsh/dispatch-stats/<sha256>.jsonl` 只保存数值和枚举等状态，不含对话正文。派发完成后，统计快照保存在对应日志目录的 `session-stats.json`。原有 `~/.dsh/dispatch-logs/` 仍保存任务和回复，分享前请检查内容。

### macOS

Desktop 0.3 的 macOS 真机兼容性待验证。默认探测位置是 `/Applications/DeepSeek Harness.app`。在解压后的项目根目录运行以下命令，可单独验证 Desktop 内置入口，避免自动回退到 npm 版影响判断。

```bash
node --version
node --test
node skill/dsh-native/ds-task.mjs --runtime desktop --new-session --dry-run
node scripts/smoke-desktop.mjs
```

预检应显示 `runtime` 为 `desktop` 和对应的内置版本。集成测试会在临时目录安装两份 Skill，使用本机模拟模型核对接续和会话锁。若已安装可信的 Bili Context，可选跑 `node scripts/smoke-desktop.mjs --with-bili`，额外核对折叠摘要和默认提醒间隔。把开关换成 `--custom-bili` 或 `--bili-preset 400k`，可分别验证两个 Profile 收到 25,000 或 400,000 tokens 的提醒间隔。记录操作系统、芯片、Node、DSH 和测试结果即可。

以下为旧版 DSH 0.2.1-rc.3 在 macOS 26（Apple Silicon）上的使用经验。若使用 Homebrew 安装 Node 24，可运行 `brew install node@24`，并把 `$(brew --prefix node@24)/bin` 加入 PATH。安装 Skill 后可运行 `node ~/.claude/skills/dsh-native/open-desktop.mjs --create-shortcut` 创建启动入口。

- **Node 版本**：dsh 在 Node 22.19 以下会**不输出任何内容、直接 exit 0**。如果 PATH 里更早出现的是旧 Node（比如官方安装包放在 `/usr/local/bin` 的 22.16，排在 Homebrew 前面），Claude Code 运行 `node ds-task.mjs` 时用的就是它。脚本会自动换用 `DSH_NODE` 环境变量、配置里的 `nodePath`，或者 PATH / `/opt/homebrew/opt/node@24/bin/node` 等常见位置里 22.19 以上的 Node 去跑 dsh（优先选 Homebrew 的 `opt/` 稳定链接，`brew upgrade` 后不会失效）；都找不到时报错，不会假装成功。
- **启动入口**：`--create-shortcut` 在 `~/Applications` 生成「DeepSeek Harness（含派发会话）.app」（用 `osacompile` 生成的小程序，图标借用 Desktop 的），可以从启动台、Spotlight 打开，或拖进 Dock。`--shortcut-dir ~/Desktop` 可以改放到桌面。它记录的是生成时的 Node 和脚本绝对路径，挪动 skill 目录后重新生成一次即可。
- **完全退出 Desktop**：关窗口（红色按钮）后 Desktop 的所有进程（主进程、内置的 dsh 后端、Electron 辅助进程）都还在，仍然占着会话锁，也会覆盖 `workspace.json`。要用 ⌘Q，或在 Dock 图标上右键选"退出"。实测没有菜单栏图标。启动器把可执行文件位于 `/Applications/DeepSeek Harness.app/Contents/` 下的任何进程都算作"在运行"；Desktop 内置后端监听的是随机端口，不是 `webPort`。
- **提醒**：启动器从 .app 打开时没有终端窗口，提示用 `osascript display dialog` 弹出（20 秒后自动关闭）。
- **路径大小写**：`--workdir` 写成 `~/project/myproj` 还是 `~/Project/MyProj` 都一样。脚本用 `fs.realpathSync.native` 取磁盘上的真实大小写（和 dsh 自己登记工作区用的 `fs.realpath` 一致），接续会话和挂工作区都按它匹配，不会因为大小写不同而重复新建。

## 配置 API Key

**dsh 0.2.1 起，headless 默认不读取 Desktop/网页版保存的凭据**（`~/.dsh/.credentials.yaml`），只读环境变量和 `.env`。三选一：

1. 设置环境变量 `DEEPSEEK_API_KEY`（启动 Claude Code 或 Codex 的环境里）。
2. 写进 `.env`：dsh 会读 `~/.dsh/.env`（推荐，不会跟着仓库走）和工作目录下的 `.env`（放这里的话记得加进 `.gitignore`），内容为 `DEEPSEEK_API_KEY=...`。
3. 复用 Desktop/网页版保存的 Key：在配置里设 `"reuseSavedCredentials": true`，脚本会在每次运行的 patch 里重新启用 `credentials`、`authorization`、`deepseek-account` 三个插件。也可以自己写进 `~/.dsh/profiles/headless/cordis.patch.yml`：

   ```yaml
   - id: credentials
     disabled: false
   - id: authorization
     disabled: false
   - id: deepseek-account
     disabled: false
   ```

**Desktop 用 DeepSeek 账号登录、没有填 API Key 时**（凭据文件里只有账号授权，没有 `DEEPSEEK_API_KEY`），前三种都拿不到 Key。这时把配置里的 `agent.provider` 改成 `deepseek-account`（和 Desktop 自己用的一样），并打开 `reuseSavedCredentials`，headless 就会复用 Desktop 的登录。计费走账号，费用估算仍按配置里的 API 单价，可能和实际扣费不一致。

没配好时，输出里会有一行提示。脚本本身从不读取或打印 Key。

通过 `sdk-preset` 恢复对话时，若没有开启 `reuseSavedCredentials`，本次补丁会显式禁用上述三个凭据插件。脚本不会修改原有认证文件。

## 配置文件

`~/.dsh/dispatch-config.json`（或环境变量 `DS_DISPATCH_CONFIG` 指定的路径），样例见 [`dispatch-config.example.json`](skill/dsh-native/dispatch-config.example.json)。没写的字段用默认值。

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `lang` | `zh` | 输出语言，`zh` 或 `en` |
| `permissionMode` | `workspace-write` | 新任务和按目录派发的默认权限。DSH 0.3 可能在会话中保存显式传入的 `--mode`。 |
| `agent` | `{"provider":"deepseek-official","model":"deepseek-flash","reasoningEffort":"max"}` | 写进每次运行的 `--patch`，**整体替换** headless profile 里 `agent-default-model` 的配置；思考强度可选 `off / low / high / max`。设为 `null` 时 headless 沿用 Profile，sdk-preset 需显式指定 provider 和 model |
| `reuseSavedCredentials` | `false` | 见上一节 |
| `maxToolLines` | `40` | 汇总里列出的工具调用条数 |
| `withBili` | `false` | 没有显式开关和会话记录时使用的默认值。设为 `true` 可让新会话默认请求 Bili。 |
| `biliPreset` | `null` | Bili 启用时的提醒间隔预设。可选 `256k`、`400k`、`500k`，`null` 沿用插件设置。 |
| `runtime` | `auto` | 桌面优先，也可指定 `desktop` 或 `npm` |
| `biliConfigFile` | `null` | 可选的独立插件 JSON 文件绝对路径。已有环境变量优先。 |
| `contextWarnTokens` | `0` | 正数开启提醒，不换会话。原配置保留 |
| `biliNudgeWarnTurns` | `2` | 连续收到 Bili 提醒且没有确认折叠的派发轮数达到阈值时提示。设为 `0` 关闭。 |
| `cacheDropWarnPoints` | `20` | 相邻两轮缓存命中率的降幅达到阈值（百分点），且未命中输入量增加时提示。设为 `0` 关闭。 |
| `attachToWorkspaces` | `true` | 把派发的会话记进待登记队列，供 `open-desktop.mjs` 挂到 Desktop 的工作区 |
| `nodePath` | `null` | 用来跑 dsh 的 Node（需 22.19+）。`null` 时：运行脚本的 Node 够新就用它，否则从 PATH 和常见安装位置找。环境变量 `DSH_NODE` 优先 |
| `desktop` | 见下文 | `path`（Desktop 程序位置）、`processName`（用来判断它是否在运行；macOS 上默认留空，按 .app 包路径判断）、`webPort`（`dsh web` 的端口，默认 3080）。值为 `null` 时用平台默认 |
| `pricing` | 见样例 | 单价（人民币/百万 tokens，分 `peak` / `offPeak`，各含 `cacheHit` / `cacheMiss` / `output`）、`timeZone`、`peakDays`、`peakHours`、`holidays`、`checked`（核对日期） |

2026-12-15 已按[官方价格页](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/) 核对 `deepseek-flash`（DeepSeek-V4.1-Flash-1214）。每百万 tokens 闲时输入缓存命中 0.02 元、未命中 1 元、输出 4 元。北京时间工作日 9–12 点、14–18 点为高峰，单价翻倍。已有配置里的价格和核对日期优先。

## 权限：workspace-write 还是 danger-full-access

| | `workspace-write`（默认） | `danger-full-access` |
| --- | --- | --- |
| 能写哪里 | 只有工作目录 | 整台机器（以你的用户身份） |
| 命令 | 在沙箱里跑 | 不受限 |
| 问题 | 沙箱会拦截部分子进程。实测在 Windows 上 `node --test` 报 `EPERM`；DeepSeek 碰到这种情况会申请提权，被拒后可能换个方式绕过去 | 没有兜底，误操作的后果和你自己敲命令一样 |
| 适合 | 默认情况；验收命令由 Claude 在外面跑 | 确实需要跑测试、装依赖，且工作区已提交、任务书写清了范围 |

只读调研类任务可以用 `--mode read-only`。

## 遇到会话写入锁时

**如果 Windows Desktop 占着会话，请从系统托盘完全退出 Desktop，再按原会话 ID 重试。** 如果是 `dsh web` 或另一个任务在写入，等它释放锁。

Claude Code 在 Windows 上用 Desktop `0.3.0-rc.2` 和提交 `2bd1991` 实测，打开会话就占锁，无需发消息。切换会话后观察约 30 秒，锁仍在。关窗到托盘也没有释放。完全退出后，实测 2 秒内释放。

| 接续方式 | 遇锁时的行为 |
| --- | --- |
| 按标题或 ID 指定会话 | `headless` 和 `sdk-preset` 都停止。没有调用模型、新开会话或追加 DSH 对话记录。释放后两条路径均能接回原会话。 |
| 按工作目录自动接续 | 仅在原任务尚未开始时临时新开一次。项目当前会话和原会话的 Bili 选择保持不变。 |

派发脚本会在 `~/.dsh/dispatch-logs/` 中保留本地任务和诊断信息，包括撞锁失败的尝试。需要原对话历史的任务请指定标题或 ID。

旧版 `0.2.1-rc.3` 在 macOS 上用 ⌘Q 退出后会释放锁，Desktop 需要重开才能看到外部写入。新版 macOS 行为和 Desktop 实时刷新仍待验证。

## 在 Desktop 里按项目显示派发的会话

Desktop 按工作区（文件夹）分组显示会话，名单存在 `~/.dsh/storages/workspace.json`。只有 Desktop 或网页版自己建会话时，才会把会话写进名单；headless 不会，所以派发的会话默认都在"未分组"里。把 dsh 的工作区插件加进 headless profile 也没用（实测：插件只提供接口，不会自动登记）。

本项目的做法：

1. `ds-task.mjs` 处理普通派发时，把 `{sessionId, workDir}` 追加到 `~/.dsh/dispatch-pending-attach.json`。
2. **先完全退出 Desktop（Windows 包括托盘图标；macOS 要 ⌘Q，关窗不算），并停掉 `dsh web`**，然后运行：

   ```bash
   node ~/.claude/skills/dsh-native/open-desktop.mjs
   ```

   它按规范化后的路径找到对应的工作区（两边都取 `realpath`，所以大小写写法不同、经过软链接的路径都能匹配；Windows 上另外不区分大小写），把会话插到最前面；文件夹还没有工作区就新建一个（标题取文件夹名，排在最前）；已经在某个工作区里的会话跳过。写入前先备份为 `workspace.json.bak-attach`，再用临时文件加重命名的方式原子写入，保留原文件的权限（dsh 在 macOS/Linux 上把它设为仅本人可读写）。最后启动 Desktop。

   - `--dry-run`：只报告有几个待登记、Desktop/网页版是否在运行、会启动哪个程序，不做任何改动。
   - `--no-launch`：只登记，不启动。
   - `--create-shortcut`：Windows 在桌面和开始菜单生成"DeepSeek Harness（含派发会话）"快捷方式；macOS 在 `~/Applications` 生成同名 .app（见上文 macOS 一节）。以后从这里打开即可。

为什么必须先退出：Desktop 和 `dsh web` 运行时把名单放在内存里，下次变动时整份写回文件，也不监听外部修改，所以这时改了也会被冲掉。启动器检测到它们在运行时（按进程名或 macOS 的 .app 包路径，以及 `webPort` 端口判断）只提醒，不登记，照常启动 Desktop。日志在 `~/.dsh/dispatch-logs/open-desktop.log`。

也可以只登记、不启动，直接运行 `node ~/.claude/skills/dsh-native/attach-workspaces.mjs`。它做同样的检查：Desktop 或 `dsh web` 在运行时拒绝登记（退出码 3），待登记列表和 `workspace.json` 都不动。

- `-h` / `--help`：只打印用法。不认识的参数会报错退出（退出码 2），不会登记。
- `--dry-run`：输出会登记哪些会话、新建哪些工作区，以及现在被谁挡住（`blockedBy`），不写任何文件。
- `--force`：跳过运行检查，强制登记。**有风险**：如果 Desktop 或 `dsh web` 其实在运行，它下次改动名单时会用内存里的旧名单整份覆盖 `workspace.json`，这次登记就丢了；而待登记列表已经清空，这些会话不会再自动重登记，只能手动把它们加回 `~/.dsh/dispatch-pending-attach.json`。只在确认检测误报时使用，比如改了 `webPort` 而端口被别的程序占用。

Desktop 的位置默认是：Windows `%LOCALAPPDATA%\Programs\DeepSeek Harness\DeepSeek Harness.exe`，macOS `/Applications/DeepSeek Harness.app`；Linux 没有默认值，需要在配置的 `desktop.path` 里填。Windows 和 macOS 上都实测过：退出 Desktop 后用启动器打开，新建的工作区和挂进去的会话都正常显示。Linux 的默认值未经验证，请在配置里填。

## 实测效果

在一个小目录里：第一次新开会话读文件并回答，3 次请求，输入约 2.8 万 tokens（系统提示词本身就能命中缓存，命中 86%）；接着追问时接续同一会话，1 次请求，命中 98%，没有再读文件。

## 费用估算的局限

- 只是估算，以 DeepSeek 开放平台账单为准。
- 法定节假日按闲时价，需要你自己在 `holidays` 里填日期；调休上班日只按星期几判断，不会自动识别。
- 单次派发摘要按**开始时刻**所在时段计价，跨时段任务可能有偏差。`--session-stats` 按记录时间分段估算，修改单价后会按新配置重算历史费用。
- 只统计 dsh 会话日志里记录的模型请求；dsh 生成会话标题等辅助请求不计入。
- 如果历史残缺，或有其他进程在派发期间追加了多轮记录，脚本无法确认哪些请求属于本轮时会省略本轮用量和估价。

## 已测试的版本

- Windows，Desktop 内置 dsh 0.3.0-rc.2，系统 Node 24.15。使用临时目录和本机模拟模型验证普通会话、带标准预设会话、中文标题、ID、历史内容、技能发现和 max 请求参数。两个 Profile 都通过了跨进程写入锁测试，第二个进程提示锁冲突且没有发出额外的模型请求。
- 可选的 `--with-bili` 测试运行已安装的 billion-context 0.1.219 临时副本，在两个 Profile 检查工具注册。headless 只在第一次派发显式开启 Bili，后续按 ID 和中文标题接续。模拟模型调用 `compress` 后，新进程的请求仍保留摘要和近期消息，旧原文消失。
- 2026-12-15，Windows Desktop `0.3.0-rc.2` 真实模型测试覆盖 headless 新开、接续和 Bili。另用 `sdk-preset` 创建两条独立的 `standard` 测试会话，分别从临时安装的 Claude Code 和 Codex Skill 路径按 ID、标题接续。两端均在原 ID 上正确取回校验词，且保留只读权限。测试直接运行已安装的脚本，未覆盖两个客户端界面的自然语言触发。
- [Windows 长会话实验](scripts/lab/README.md)使用合成任务，9 个会话共 177 轮，记录了 15 次 T1 提醒、8 次压缩调用和 8 次确认折叠。实际项目的折叠频率和费用可能不同。

较早版本的实测记录如下。

- `@deepseek-ai/dsh` 0.2.1-rc.3（命令行版与 Desktop 同版本），模型 `deepseek-flash`（DeepSeek-V4.1-Flash-1017）
- Node 24.15，Windows 10（PowerShell 5.1 与 Git Bash）
- Node 24.22.1（Homebrew `node@24`）和 22.16（只运行脚本，dsh 自动改用 24），macOS 26.5（Apple Silicon，APFS 不区分大小写），Desktop 0.2.1-rc.3（`com.deepseek.dsh`），账号登录（`deepseek-account`）
  - 实测：新开、接续（`--workdir` 大小写不同）、两个进程抢同一会话、Desktop 占用会话时自动新开；退出 Desktop 后用启动入口登记并打开，会话出现在对应工作区下

dsh 是开发者预览版，事件格式、profile 插件 id、会话日志格式都可能在后续版本变化。会话日志是 zstd 压缩的，读取需要 Node 22.15+ / 23.8+ 自带的 zstd 支持。

## 开发

```bash
node --test
# 离线核对仓库归档的 177 轮统计和费用，不调用模型
node scripts/lab/check-results.mjs
# 已安装 Desktop 时，可执行隔离的本机集成测试
node scripts/smoke-desktop.mjs
# 需要本机 Desktop 安装了可信的 billion-context
node scripts/smoke-desktop.mjs --with-bili
```

## 许可证

[MIT](LICENSE)。本项目与 DeepSeek、Anthropic、OpenAI 无隶属关系。
