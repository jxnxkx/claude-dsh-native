# claude-dsh-native

English | [中文](README.md)

Use **Claude Code or Codex** to send a task to a local [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH) agent. You can also give either assistant the title or ID of a conversation you started in DSH Desktop and ask it to continue there.

DSH reads the project, runs tools and returns its answer. The dispatcher reports the session ID, tool calls, token usage, cache hits and estimated cost so you can check the result and review the diff. Output defaults to Chinese. Set `"lang": "en"` in the dispatch config for English.

This is an independent project with no affiliation to DeepSeek, Anthropic or OpenAI.

## Install

You need Node.js 22.19 or newer to run the dispatch scripts, and either a supported DSH Desktop installation or the standalone npm CLI. On Windows with Desktop 0.3.0-rc.2, you can skip installing npm DSH.

```bash
git clone https://github.com/jxnxkx/claude-dsh-native.git
cd claude-dsh-native
node scripts/install.mjs --target both --dry-run
node scripts/install.mjs --target both
```

| Installation command | Skill destination |
| --- | --- |
| `node scripts/install.mjs` or `--target claude` | `~/.claude/skills/dsh-native/` |
| `node scripts/install.mjs --target codex` | `~/.agents/skills/dsh-native/` |
| `node scripts/install.mjs --target both` | Both directories above |
| `node scripts/install.mjs ./my-project/.claude/skills` | `./my-project/.claude/skills/dsh-native/` |

The installer backs up changed skill files under `~/.dsh-native-backups/` before replacing them. It keeps an existing `~/.dsh/dispatch-config.json` and creates one from the [example](skill/dsh-native/dispatch-config.example.json) only when missing. It leaves DSH profile files alone. Use `--dry-run` to preview installation changes.

## First dispatch

Ask Claude Code or Codex to “Use dsh-native to check the tests in this project with DeepSeek.” To continue an existing conversation, try “Use DeepSeek to continue the DSH conversation named Cache cost review. Check whether the benchmark covers a cold cache.”

The following commands run from the repository root. After installation, you can substitute the full path to the installed `ds-task.mjs` in either skill directory.

```bash
# Check the runtime and profile without sending a task.
node skill/dsh-native/ds-task.mjs --workdir ./my-project --dry-run

# Start a task, then follow up in the same project session.
node skill/dsh-native/ds-task.mjs --workdir ./my-project --mode read-only --task "Find the failing test and explain why it fails"
node skill/dsh-native/ds-task.mjs --workdir ./my-project --mode workspace-write --task "Fix the test and run it again"
```

Use `--task-file ./brief.md` for a UTF-8 brief in place of `--task`. A real dispatch can incur model charges and run tools within its permissions. See [credentials](#credentials) before sending your first task.

## Continue a Desktop conversation

```bash
# Inspect the local session index, optionally filtered by project.
node skill/dsh-native/ds-task.mjs --list-sessions --workdir ./my-project

# Check the chosen ID, directory, permissions and profile first.
node skill/dsh-native/ds-task.mjs --session-title "Cache cost review" --dry-run

# Choose one way to resume. Replace the sample title or ID with your own.
node skill/dsh-native/ds-task.mjs --session-title "Cache cost review" --task "Compare the two estimates we discussed"
node skill/dsh-native/ds-task.mjs --session-id session-EXAMPLE --task "Explain the largest cost difference"
```

- **Title matching is exact.** For duplicate titles, narrow the search with `--workdir` or specify the ID. The list uses local workspace and session metadata. A missing or stale title may require the ID. A workspace name alone cannot identify a conversation.
- **Check the directory.** An indexed session can supply its own working directory. If DSH cannot infer it, pass the ID and matching `--workdir`. A conflicting directory or a subagent session stops the dispatch.
- **An explicit ID or title pins the run.** If the session is busy, missing or incompatible, the dispatcher reports the problem and never retries in a different conversation. It leaves the project's current-session pointer unchanged. Use the same ID or title again for the next follow-up.
- **The session determines the DSH profile.** A session with an agent preset such as `standard` resumes through `sdk-preset` using DSH's JSON-RPC interface. Use DSH 0.3 with preset support. A regular session without a preset uses `headless`. The runtime and profile appear in the summary. The SDK path uses the configured model, rejects interactive approval requests and disables scheduled reminders for the dispatch.
- **Review permissions before resuming.** On DSH 0.3, omitting `--mode` for a pinned conversation preserves the saved permission preset. The dispatcher refuses a known saved mode that exceeds the configured mode. **An explicit `--mode` may persist in the conversation**, including when you reopen it in Desktop. Use it only if you want that change. A dry run can report `saved` when the exact mode is unavailable.

### Ordinary project sessions

Without an ID or title, `--workdir` selects the current session recorded in `~/.dsh/dispatch-sessions.json`. Use `--new-session` to replace that pointer or `--one-off` to run a separate task without changing it. These flags, `--session-id` and `--session-title` are mutually exclusive.

Only an implicit resume can fall back to a new session after a recognized lock or missing-session error before the turn starts. A lock leaves the current pointer unchanged. A missing session lets the new one become current. If the history matters, pin the ID or title.

**Neither 40 tool calls nor 200,000 tokens causes a session switch.** The first value controls the number of tool calls displayed. A positive context threshold produces an informational message. The default is now zero. DSH and the model still enforce their own context limits.

## Choose a runtime

Use `--runtime` for one invocation or set `runtime` in the dispatch config.

| Mode | Selection |
| --- | --- |
| `auto` (default) | Honor an explicit `DSH_BIN` first. Otherwise probe Desktop, then use npm if Desktop is unavailable. |
| `desktop` | Require the bundled CLI. A failed probe stops the command. |
| `npm` | Use the standalone JavaScript entry from `DSH_BIN`, `PATH` or `npm root -g`. |

On Windows the dispatcher locates `%LOCALAPPDATA%\Programs\DeepSeek Harness\DeepSeek Harness.exe`. For a custom installation, set `desktop.path` to its absolute executable path. The dispatcher checks for `resources/runtime/cli/bin/dsh.cmd` and `app.asar`, then launches the same Electron CLI entry directly without a shell. It checks `--version` before dispatch. This follows the CLI shipped with Desktop even if a terminal's `dsh` resolves to an older npm package.

The bundled CLI starts its own process. The running GUI, its open sessions and its `desktop` profile remain separate. You can use this runtime with Desktop closed.

The Windows smoke test used Node 24.15.0 for the dispatcher and Desktop 0.3.0-rc.2 with bundled Node 24.22.3 for DSH. The standalone npm package of that DSH release requires Node `^24.22.3 || >=26.13.1`. The dispatcher checks the npm package's Node requirement. Use `DSH_NODE` or `nodePath` for a compatible Node binary, and point `DSH_BIN` only at a JavaScript entry such as `lib/bin.js`.

On macOS the bundled probe looks under `/Applications/DeepSeek Harness.app`. This path for 0.3 is unverified. On Linux use npm. To set up the standalone CLI, install it and check which version DSH resolves.

```bash
npm install -g @deepseek-ai/dsh
node skill/dsh-native/ds-task.mjs --runtime npm --workdir ./my-project --dry-run
```

## DSH skills and Bili Context

DSH can advertise user skills from `$DSH_HOME/skills/<name>/SKILL.md` to both `headless` and `sdk-preset`. The skill installed into Claude Code or Codex handles dispatch. The DSH agent discovers its own skills separately.

DSH registers plugins by profile. Installing [Bili Context](https://github.com/ranxianglei/billion-context) in `desktop` alone leaves `headless` and `sdk-preset` unchanged. To request the native plugin for a single dispatch, first use `--dry-run` to check the selected profile.

```bash
node skill/dsh-native/ds-task.mjs --runtime desktop --with-bili --workdir ./my-project --dry-run
node skill/dsh-native/ds-task.mjs --runtime desktop --with-bili --workdir ./my-project --task "Summarize the remaining work"
```

- `--with-bili` currently requires **DSH 0.3.0-rc.2** with a compatible enabled npm installation of `billion-context`. It supports the standard `headless` and `sdk-preset` bundle lists. Unsupported versions, conflicting compaction settings, disabled plugins and incompatible layouts can stop the run before dispatch.
- When the selected profile already has a compatible Bili bundle, the dispatcher uses it directly. Otherwise it references Desktop's installed native plugin and compaction gate in a per-run patch. This leaves existing `cordis.patch.yml` files in place. It does not copy arbitrary Desktop plugins or folding preferences into the target profile.
- With the Desktop overlay, the default plugin session directory is `$DSH_HOME/dispatch-bili/<profile>/sessions` unless `BILI_SESSIONS_DIR` is set. Include `--with-bili` on each invocation or set `"withBili": true` in the dispatch config. Use `--no-bili-overlay` to skip injection for one task. Skipping injection leaves normal profile plugin behavior in place.
- `listed` describes a profile registration and `desktop-overlay` describes a prepared patch. Neither proves that Bili compressed a particular request. A dry run checks configuration without starting the plugin or sending model traffic.

## Credentials

DSH's stock headless profile reads environment variables and `.env`. Choose the source that matches your account.

1. Set `DEEPSEEK_API_KEY` in the environment that launches Claude Code or Codex.
2. Put `DEEPSEEK_API_KEY=...` in `~/.dsh/.env`. DSH also reads the working directory's `.env`. Keep it out of version control.
3. To reuse a saved Desktop or web API key, set `"reuseSavedCredentials": true` in `dispatch-config.json`. The dispatch patch enables `credentials`, `authorization` and `deepseek-account`. Existing profile settings can stay in place.

For account sign-in without an API key, set `agent.provider` to `deepseek-account` and enable `reuseSavedCredentials`. Keep the model and effort fields in the same `agent` object. The API-based estimate may differ from account billing. The SDK dispatch path explicitly disables these three saved-credential plugins when reuse is off.

## Configuration

The dispatcher reads `$DSH_HOME/dispatch-config.json` with `DSH_HOME` defaulting to `~/.dsh`. You can select another file with `DS_DISPATCH_CONFIG` or `--config`. See the [example config](skill/dsh-native/dispatch-config.example.json). Existing settings remain in effect when you reinstall.

| Field | Default | Meaning |
| --- | --- | --- |
| `lang` | `zh` | Summary language, `zh` or `en` |
| `withBili` | `false` | Request Bili for each dispatch, subject to the same checks as `--with-bili`. |
| `runtime` | `auto` | Runtime selection as described above |
| `permissionMode` | `workspace-write` | Default for project dispatches. Review the saved mode for pinned conversations. |
| `agent` | `{"provider":"deepseek-official","model":"deepseek-flash","reasoningEffort":"max"}` | A supplied object replaces the default. `null` leaves the headless model alone. The SDK path needs a provider and model. |
| `reuseSavedCredentials` | `false` | Request the saved-credential plugins for the dispatch |
| `maxToolLines` | `40` | Tool calls displayed in the summary. Also available as `--max-tool-lines`. |
| `contextWarnTokens` | `0` | Optional informational threshold. Zero disables the hint. |
| `attachToWorkspaces` | `true` | Queue project dispatches for Desktop grouping. Pinned sessions skip this queue. |
| `nodePath` | `null` | Node executable for npm DSH. `DSH_NODE` takes precedence. |
| `desktop` | See example | Executable or app bundle path, process name and `dsh web` port (3080) |
| `pricing` | See example | CNY per million tokens, peak and off-peak schedules, holidays and price check date |

Use `read-only` for inspection, `workspace-write` for edits inside the work directory and `danger-full-access` only when the task requires unrestricted access as your user. Review the actual changes and run acceptance tests independently.

## Logs and estimates

A dispatch writes the task, events, response, stderr and any generated patch to `~/.dsh/dispatch-logs/<timestamp>/`. These files may contain private project data. Headless logs the DSH JSON stream. The SDK path records corresponding session, status, tool, error and final events.

Usage comes from the difference between the session log totals before and after the task. The estimate uses the configured rates at the task's start time. It may miss auxiliary requests such as title generation, include another writer's usage, or differ from the bill when a task crosses a rate boundary. The sample rates were last checked on 2026-10-24. Update them against [DeepSeek's pricing page](https://api-docs.deepseek.com/zh-cn/quick_start/pricing) for your account. Add holidays manually. Make-up workdays follow the configured weekday schedule.

## Desktop session locks and workspace grouping

DSH allows a single writer per session. If a pinned session is busy, finish the other task or fully quit the application holding it, then retry the same ID. On Windows check the tray. On macOS use ⌘Q. The earlier 0.2.1-rc.3 Desktop could hold write locks after switching sessions and needed a restart to show external writes. The offline 0.3 test does not establish how long a live GUI holds a lock.

A dispatched conversation can appear as ungrouped in Desktop. To put queued sessions under their matching workspace, fully quit Desktop and stop `dsh web` before running the launcher.

```bash
node skill/dsh-native/open-desktop.mjs --dry-run
node skill/dsh-native/open-desktop.mjs
```

The launcher matches canonical paths, creates missing workspaces, skips existing memberships and writes a backup at `~/.dsh/storages/workspace.json.bak-attach` before replacing `workspace.json`. Running GUI services can overwrite an external edit, so the launcher skips attachment if it detects them. It records the outcome in `~/.dsh/dispatch-logs/open-desktop.log`.

- `--no-launch` attaches without opening Desktop.
- `--create-shortcut` creates a Windows shortcut or a macOS launcher in `~/Applications`. Recreate it after moving the skill. Choose another destination with `--shortcut-dir`.
- `node skill/dsh-native/attach-workspaces.mjs --dry-run` previews the pending queue and running applications. Direct attachment refuses to run while Desktop or Web is active (exit 3). Only use `--force` for a confirmed false positive. Concurrent GUI writes can discard attached sessions after the queue has been cleared.

## Testing and compatibility

```bash
node --test
# Optional offline integration test with DSH Desktop installed
node scripts/smoke-desktop.mjs
```

**Windows, DSH Desktop 0.3.0-rc.2.** The smoke test runs the actual bundled CLI in a temporary home against a local mock model on `127.0.0.1`. It creates a `standard` session via the SDK, resumes by ID, then creates a separate headless conversation and resumes it by ID and by generated title. It checks the history and reply on the wire, the synthetic DSH skill in both profiles and `deepseek-flash` with `max` effort. It does not exercise a live provider account or a GUI-held conversation.

Run `node scripts/smoke-desktop.mjs --with-bili` to also run a temporary copy of your trusted Desktop plugin. With billion-context 0.1.219, this checks for compression tools in both profiles and sends a scripted `compress` call through headless. Later requests must retain the summary and recent messages without the original text. Real model decisions and savings are unmeasured.

**Historical tests, DSH 0.2.1-rc.3.** Earlier Windows 10 and macOS 26.5 runs covered npm dispatch, session continuation, lock fallback and Desktop grouping. These results predate the Desktop runtime selector, SDK preset support and Bili overlay. Treat DSH profile IDs and log formats as version-dependent.

## License

[MIT](LICENSE).
