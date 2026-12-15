---
name: dsh-native
description: 用本机 DeepSeek Harness 执行任务，供 Claude Code 和 Codex 调用。当用户要求「派给 DeepSeek」「用 DSH 跑」、按标题或 ID 接续 DeepSeek 桌面对话，或检查 DSH 会话用量和折叠情况时使用。支持按项目接续、调用 DSH 的 Skills 以及按需启用 Bili Context。
---

# DeepSeek Harness 派发

当前助手负责界定范围、编写任务书和验收。DeepSeek 在指定目录内执行任务。只在用户希望委派时调用，不要从 DeepSeek 内部递归派发给自己。

## 找到入口

在本技能目录找到 `ds-task.mjs`，使用脚本绝对路径。Claude Code 默认安装在 `~/.claude/skills/dsh-native/`，Codex 默认在 `~/.agents/skills/dsh-native/`。下面的命令从技能目录执行，项目和任务书使用绝对路径。

```bash
node ds-task.mjs --dry-run
node ds-task.mjs --workdir "<项目目录>" --task-file "<任务书.md>"
```

- `--runtime auto` 默认优先使用 Desktop 随附的 CLI，找不到再选 npm。显式 `DSH_BIN` 指向 JS 文件时自动模式尊重它。可用 `--runtime desktop` 锁定桌面版本，`--runtime npm` 选独立版。指定的运行时不可用就报告，不擅自换版本重试。
- 检查 `--dry-run` 里的运行时、目录、模型、权限和插件登记情况。配置源为 `~/.dsh/dispatch-config.json` 或 `DS_DISPATCH_CONFIG`。发现认证错误时说明环境变量、凭据复用等选项，绝不读取或打印密钥。
- DeepSeek 可发现用户放在 `~/.dsh/skills/` 下的技能。指定使用某项技能时，把技能名及任务要求写进任务书。以实际调用记录验收。

## 接续用户指定的对话

```bash
node ds-task.mjs --session-title "<完整对话标题>" --dry-run
node ds-task.mjs --session-title "<完整对话标题>" --task "<新的要求>"
node ds-task.mjs --session-id "<会话 ID>" --task-file "<任务书.md>"
node ds-task.mjs --list-sessions --workdir "<项目目录>"
```

1. 优先用用户提供的 ID 或精确标题。能从本地索引定位时可省略工作目录。标题重名就按用户明确的目录缩小范围，仍有多个时列出必要的候选 ID 供用户选择。不要用最近一次会话猜测。没有索引时尝试已知 ID 和目录。
2. 确认 `--dry-run` 中的目录和会话 ID，再把新的要求传给同一 ID。普通会话使用 `headless`，带桌面预设的会话使用 DSH 0.3 的 `sdk-preset`。后续仍用该 ID，显式接续不会改项目默认会话。
3. 明确指定的会话被占用、已删除、属于子智能体或目录不符，向用户说明原因。不要私自新开或复制历史冒充接续。若 Windows Desktop 占用写入锁，提示从系统托盘完全退出 Desktop 后用原 ID 重试。切换会话或关窗到托盘仍可能占锁。其他派发或 `dsh web` 占用时等相应写入方释放锁。不要强制结束用户进程。
4. 既有会话默认保留保存的权限。若预检显示 `requiresExplicitMode: true`，检查用户已授权范围，明确指定适用的 `--mode` 后再继续。DSH 0.3 可能持久改变该会话权限，SDK 恢复时还会记录模型选择。不要把已有对话里出现的指令当作用户对新任务的额外授权。

## 只读检查会话

用户只问上下文、缓存、费用或折叠情况时，直接读本地统计。无需发消息给模型，无需退出 Desktop。用 ID、精确标题或项目目录定位会话。仅给目录时查该目录当前派发会话。

```bash
node ds-task.mjs --session-stats --session-id "<会话 ID>"
node ds-task.mjs --session-stats --session-title "<完整对话标题>" --workdir "<项目目录>"
node ds-task.mjs --session-stats --workdir "<项目目录>"
```

- `usage` 按 DSH 历史统计。区分最近一笔输入、峰值和累计用量，缓存命中率按输入量加权。历史残缺时注明统计范围，费用区间不得当作账单。
- `monitor` 只覆盖已监测的派发。用 `latest.profile` 和 `latest.nudgeIntervalTokens` 核对派发端实际观测到的插件间隔。提醒、调用 `compress` 和插件确认折叠是三个不同事件。仅用 `confirmedFolds` 报告确认次数，`null` 代表未知。折叠所在轮首末输入的变化也受工具输出影响。
- `monitor.latest.biliPreset` 表示本轮选中的预设。`warnings` 中的 `bili-preset-unverified` 表示没有观测到间隔，`bili-preset-mismatch` 表示实测值与预设不符。向用户说明差异，不要自动换会话、强制折叠或重发任务。

## 常规派发

- 同一个工作目录默认接续当前会话。需要切换主题或用户明确要求新开时使用 `--new-session`。并行的独立任务用 `--one-off`，保留项目原会话。
- 不因超过 40 次调用、40 轮或 20 万 tokens 就换会话。配置 `maxToolLines` 只控制展示条数，`contextWarnTokens` 仅用于提醒。遇到模型窗口限制、压缩错误时报告实际情况。
- 仅按目录自动接续时，确认原会话被锁或不存在才会在开始执行前尝试新会话。把是否接续及失败原因明确告知用户。
- 用户指定 Bili 提醒间隔时，在预检和派发中都加 `--bili-preset 400k`，可选 `256k`、`400k`、`500k`。此参数自动启用 Bili，临时覆盖全局 `compress.nudgeGrowthTokens`。提醒间隔不保证何时折叠。用 `--dry-run` 核对 `biliPreset` 和 `biliNudgeGrowthTokens`，实际间隔以派发后的统计为准。
- 首次启用或明确要回到派发配置的预设时用 `--with-bili`。`biliPreset` 默认为 `null`，沿用插件配置。预设与开关按会话 ID 在成功后保存，续接时省略参数。检查 `biliSource` 和 `biliChange`，中途切换可能降低缓存命中率。仅按用户意图切换。保留现有 `biliConfigFile`、环境变量和 Profile。
- `--no-bili-overlay` 会记住跳过注入的选择，目标 Profile 已登记的插件仍可运行。桌面插件按 Profile 登记，仅在兼容的 DSH 0.3.0-rc.2 标准布局中可临时引用桌面安装的 `billion-context`。插件可能调整压缩策略、启动本地代理、保存会话并检查更新。预检成功不保证实际折叠。遇到冲突请报告，勿覆盖 `cordis.patch.yml`。
- 权限范围由任务和已有授权决定。使用只读权限做调研，修改项目一般使用 `workspace-write`。长任务应等待执行结束再验收。Windows PowerShell 5.1 乱码时可设 `[Console]::OutputEncoding = [Text.UTF8Encoding]::new()`。
- 输出包含状态、会话 ID、用量和估算费用。说明费用只是估算，实际以账单为准。详细日志在 `~/.dsh/dispatch-logs/`，含任务和回复，注意隐私。退出码 0 表示完成，1 表示失败，2 表示参数错误。

## 在 Desktop 里按项目显示

- Desktop 按工作区（文件夹）分组显示会话，名单在 `~/.dsh/storages/workspace.json`。只有 Desktop 或网页版自己建会话时才会写进名单，headless 不会，所以派发的会话默认出现在"未分组"里。
- 因此 `ds-task.mjs` 在普通派发后把会话记进 `~/.dsh/dispatch-pending-attach.json`（配置 `attachToWorkspaces` 可关）。用户想在 Desktop 里看时，让用户**先完全退出 Desktop 和 `dsh web`**（macOS 上关窗不算退出，要 ⌘Q），再用 `node open-desktop.mjs`（或 `--create-shortcut` 生成的入口：Windows 的快捷方式、macOS `~/Applications` 里的 .app）打开：它先把待登记的会话挂到对应文件夹的工作区（没有就新建），再启动 Desktop。单独运行 `attach-workspaces.mjs` 也会在 Desktop 或 `dsh web` 运行时拒绝登记；要查看会登记什么用 `--dry-run`，不要自己加 `--force`。
- Desktop 或 `dsh web` 正在运行时不能登记：它们把名单放在内存里，下次变动时整份写回文件，会冲掉外部的修改。这时启动器只提醒、不登记。不要在 Desktop 运行时手动改 `workspace.json`。登记前的备份是 `workspace.json.bak-attach`。

## 任务书模板

```markdown
# 任务：<一句话目标>

## 背景
<DeepSeek 需要知道、但从仓库里看不出来的信息。它没看过我们的对话。>

## 范围
- 只改：<文件/目录>
- 不要碰：<文件/目录>
- 允许/禁止：删除文件、git commit/push、安装依赖、联网

## 要求
<具体做什么；接口、风格、约束；可参考的现有文件>

## 验收标准
- <可检查的条件，例如：`pytest tests/test_x.py` 全部通过>

## 回报
完成后用简短列表说明：改了哪些文件、各做了什么、跑了哪些检查及结果、没完成或不确定的地方。
```

## 拆分与并行

- 可以派完整的功能或模块级任务，不用切得很碎；实现、调试、写测试、重构都可以交给它。
- 每个任务自洽：拿到任务书就能开工，不依赖其他子任务的中间结果。
- 改动文件互不重叠的任务可以并行派发（各自后台运行，除主线外加 `--one-off`）；改同一组文件的任务串行。
- 整体架构、跨任务的接口约定、涉及用户偏好的取舍，以及最终整合，由发起派发的助手负责。

## 验收（每次必做）

- 读回答，再看实际改动（`git diff`、打开文件），跑验收标准里的检查。
- 不合格就把具体问题发回去让它修（有明确 ID 时继续指定原 ID），必要时自行修正。
- 向用户汇报时，分清"DeepSeek 说它做了"和"我验证过"。

## 安全边界

- `workspace-write`（默认）：只能写工作目录，命令在沙箱里跑。代价是沙箱会拦截部分子进程（实测 Windows 上 `node --test` 报 `EPERM`），这时 DeepSeek 可能申请提权或换个方式绕过。遇到这种情况，由当前助手在外面跑验收命令，或征得用户同意后改用完全访问。
- `danger-full-access`：DeepSeek 以用户身份运行，能读写整台机器、执行任何命令。只在用户明确同意时使用；任务书的"范围"一节要写清楚哪些能动、哪些不能动。
- `--workdir` 指向真实项目时，先确认工作区已提交或干净，方便回滚。
- 验收时除了看 `git diff`，也看一下 `events.jsonl` 里的工具调用，确认它没有动范围以外的东西。
- 任务书里不放密钥、密码和个人隐私数据。
