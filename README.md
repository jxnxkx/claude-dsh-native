# claude-dsh-native

[English](README.en.md) | 中文

> 在 Claude Code 或 Codex 中，让本机 DeepSeek Harness 执行任务，按目录、对话标题或 ID 接续，汇总工具调用、Token 用量和费用估算。

这是一个非官方项目。Windows 上优先使用 [DeepSeek Harness Desktop](https://github.com/deepseek-ai/deepseek-harness) 随附的命令行程序。普通派发走 `headless`，已有桌面预设的对话走 `sdk-preset`。两者各自启动进程，使用相同的 DSH 用户数据目录。

安装后可以直接说「让 DeepSeek 接着桌面端的『数据清洗方案』继续，按上次讨论的步骤检查测试结果」。标题重名时，先用工作目录或 ID 确认具体对话。

```
=== DeepSeek 任务结果 ===
状态：完成（exit 0，用时 11s）— completed
会话：session-…（接续）
本次用量：1 次请求，输入 9571 tokens（缓存命中 9344，98%），输出 5；当前上下文约 9571 tokens
费用估算：约 ¥0.0004（闲时价，北京时间 10-24 17:57；命中 ¥0.0002 + 未命中 ¥0.0002 + 输出 ¥0.0000；单价核对于 2026-10-24，以账单为准）
目录：…（权限 workspace-write）
日志：~/.dsh/dispatch-logs/20261024-175737-d78c38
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
- DSH 0.3 的 `headless` 无法直接恢复带 Agent 预设的会话。这时脚本通过 `sdk-preset` 的 `session/resume` 恢复原 ID，核对目录后才发送任务。需要配置 `agent.provider` 和 `agent.model`。DSH 会记录模型选择，显式 `--mode` 也可能持久改变会话权限。默认保留指定会话既有权限，若发现权限超出派发配置则要求显式选择。新建任务和按项目自动接续按派发配置运行。
- `maxToolLines: 40` 只截短屏幕上的工具清单，日志仍保留。工具数量、接续次数和 20 万 Token 这三个数值都不会触发脚本切换会话。模型窗口、原生压缩和实际费用仍受 DSH 与模型限制。

### Skills 和 Bili Context

两个执行 Profile 都能发现 `~/.dsh/skills/` 中的技能。插件按 Profile 登记。桌面插件是否已经注册，可对照 `--dry-run` 中的 `billionContext`。其中 `listed` 只表示已登记并找到包，`desktop-overlay` 表示本次计划使用桌面插件。

```bash
node skill/dsh-native/ds-task.mjs --runtime desktop --with-bili --workdir ./my-project --dry-run
node skill/dsh-native/ds-task.mjs --runtime desktop --with-bili --session-title "数据清洗方案" --task "继续核对上次的异常记录"
```

`--with-bili` 是按次启用的实验功能。请只使用可信的 [billion-context](https://github.com/ranxianglei/billion-context) 安装包。已在目标 Profile 登记时直接使用，否则从 Desktop 已登记的本地包引用原生插件入口及压缩策略。只生成本次的 `--patch`，不复制整份桌面配置，不改现有的 `cordis.patch.yml`。目前支持 DSH `0.3.0-rc.2` 的标准 Profile 布局，缺包、禁用、版本或配置冲突时拒绝注入。要持续使用可在派发配置中设 `"withBili": true`。临时跳过派发器注入用 `--no-bili-overlay`，它不会停用 Profile 本身已有的插件。

插件可能启动本地代理、写入会话缓存并检查更新。临时接入时默认指定 `~/.dsh/dispatch-bili/<profile>/sessions` 作为插件存储目录，尊重已有 `BILI_SESSIONS_DIR`。接入会调整 DSH 原生压缩策略。请先用独立的测试会话验证，勿将插件登记或补丁生成视为已完成折叠。

### macOS

实测环境：macOS 26（Apple Silicon，APFS 默认不区分大小写）。

```bash
brew install node@24                      # keg-only，不会自动加进 PATH
export PATH="/opt/homebrew/opt/node@24/bin:$PATH"   # 想让终端默认用它，可写进 ~/.zprofile
npm install -g @deepseek-ai/dsh
git clone https://github.com/jxnxkx/claude-dsh-native.git
cd claude-dsh-native
node scripts/install.mjs
node ~/.claude/skills/dsh-native/open-desktop.mjs --create-shortcut
```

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
| `permissionMode` | `workspace-write` | 默认权限，`--mode` 可临时覆盖 |
| `agent` | `{"provider":"deepseek-official","model":"deepseek-flash","reasoningEffort":"max"}` | 写进每次运行的 `--patch`，**整体替换** headless profile 里 `agent-default-model` 的配置；思考强度可选 `off / low / high / max`。设为 `null` 时 headless 沿用 Profile，sdk-preset 需显式指定 provider 和 model |
| `reuseSavedCredentials` | `false` | 见上一节 |
| `maxToolLines` | `40` | 汇总里列出的工具调用条数 |
| `withBili` | `false` | 为每次派发启用与 `--with-bili` 相同的插件检查和补丁。 |
| `runtime` | `auto` | 桌面优先，也可指定 `desktop` 或 `npm` |
| `contextWarnTokens` | `0` | 正数开启提醒，不换会话。原配置保留 |
| `attachToWorkspaces` | `true` | 把派发的会话记进待登记队列，供 `open-desktop.mjs` 挂到 Desktop 的工作区 |
| `nodePath` | `null` | 用来跑 dsh 的 Node（需 22.19+）。`null` 时：运行脚本的 Node 够新就用它，否则从 PATH 和常见安装位置找。环境变量 `DSH_NODE` 优先 |
| `desktop` | 见下文 | `path`（Desktop 程序位置）、`processName`（用来判断它是否在运行；macOS 上默认留空，按 .app 包路径判断）、`webPort`（`dsh web` 的端口，默认 3080）。值为 `null` 时用平台默认 |
| `pricing` | 见样例 | 单价（人民币/百万 tokens，分 `peak` / `offPeak`，各含 `cacheHit` / `cacheMiss` / `output`）、`timeZone`、`peakDays`、`peakHours`、`holidays`、`checked`（核对日期） |

默认单价按 2026-10-24 的[官方价格页](https://api-docs.deepseek.com/zh-cn/quick_start/pricing)：闲时 命中 0.02、未命中 1、输出 4；高峰（北京时间工作日 9–12 点、14–18 点）翻倍。价格变了只改配置文件。

## 权限：workspace-write 还是 danger-full-access

| | `workspace-write`（默认） | `danger-full-access` |
| --- | --- | --- |
| 能写哪里 | 只有工作目录 | 整台机器（以你的用户身份） |
| 命令 | 在沙箱里跑 | 不受限 |
| 问题 | 沙箱会拦截部分子进程。实测在 Windows 上 `node --test` 报 `EPERM`；DeepSeek 碰到这种情况会申请提权，被拒后可能换个方式绕过去 | 没有兜底，误操作的后果和你自己敲命令一样 |
| 适合 | 默认情况；验收命令由 Claude 在外面跑 | 确实需要跑测试、装依赖，且工作区已提交、任务书写清了范围 |

只读调研类任务可以用 `--mode read-only`。

## 会话锁和 GUI（0.2.1 历史实测）

下面记录旧版行为。新版锁释放情况需单独验证。显式按标题或 ID 接续失败后会停止，以下自动新开说明只适用于按项目自动接续。

- 每个会话同一时间只能有一个写入方。**Desktop 或网页版只要点开过某个会话，就一直占着它的写入锁**：切到别的会话、关掉网页标签页都不释放，只有完全退出 Desktop（包括托盘图标）或停掉 `dsh web` 服务才释放。这时派发会自动新开会话（任务照样完成，只是这次没有接续）。
- macOS 实测：只是点开会话不一定马上占锁，在会话里发过消息后就一直占着（持有者是 Desktop 内置的 dsh 后端进程），⌘Q 后释放。锁用的是 `flock(2)`，dsh 自带 darwin-arm64 的原生插件，不用另外装。
- **Desktop 不会实时刷新**别的进程写进同一会话的内容，要退出重开才看得到；网页版刷新页面就能看到。
- 建议：让 Claude 连续派发时，不要在 GUI 里点开那个项目的当前会话；想看过程，等一批任务做完再打开，看完后退出，下次派发前再接续。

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
- 整次运行按**开始时刻**所在时段计价，跨越高峰/闲时边界的长任务会有偏差。
- 只统计 dsh 会话日志里记录的模型请求；dsh 生成会话标题等辅助请求不计入。
- 如果另一个进程正在往同一会话写入（例如排队等锁），本次的差值可能混进它的请求。

## 已测试的版本

- Windows，Desktop 内置 dsh 0.3.0-rc.2，系统 Node 24.15。使用临时目录和本机模拟模型验证普通会话、带标准预设会话、中文标题、ID、历史内容、技能发现和 max 请求参数。测试使用模拟回复，不产生模型调用费用。
- 可选的 `--with-bili` 测试会运行已安装插件的临时副本。用 billion-context 0.1.219 在两种 Profile 里检查工具注册，在 headless 中由模拟模型调用 `compress`，断言后续请求保留摘要和近期消息，旧原文消失。未测真实模型何时主动折叠或能节省多少费用。

较早版本的实测记录如下。

- `@deepseek-ai/dsh` 0.2.1-rc.3（命令行版与 Desktop 同版本），模型 `deepseek-flash`（DeepSeek-V4.1-Flash-1017）
- Node 24.15，Windows 10（PowerShell 5.1 与 Git Bash）
- Node 24.22.1（Homebrew `node@24`）和 22.16（只运行脚本，dsh 自动改用 24），macOS 26.5（Apple Silicon，APFS 不区分大小写），Desktop 0.2.1-rc.3（`com.deepseek.dsh`），账号登录（`deepseek-account`）
  - 实测：新开、接续（`--workdir` 大小写不同）、两个进程抢同一会话、Desktop 占用会话时自动新开；退出 Desktop 后用启动入口登记并打开，会话出现在对应工作区下

dsh 是开发者预览版，事件格式、profile 插件 id、会话日志格式都可能在后续版本变化。会话日志是 zstd 压缩的，读取需要 Node 22.15+ / 23.8+ 自带的 zstd 支持。

## 开发

```bash
node --test
# 已安装 Desktop 时，可执行隔离的本机集成测试
node scripts/smoke-desktop.mjs
# 需要本机 Desktop 安装了可信的 billion-context
node scripts/smoke-desktop.mjs --with-bili
```

## 许可证

[MIT](LICENSE)。本项目与 DeepSeek、Anthropic 无关。
