# claude-dsh-native

English | [中文](README.md) · [Session statistics in the local release candidate](#session-statistics)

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

To upgrade, run the same installation commands from the new checkout. The installer checks both destinations before updating either. If `DS_DISPATCH_CONFIG` points at a skill file being replaced, save your config outside the skill directory and change the variable first. Existing pricing, context warnings and credential preferences stay in effect.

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
- **Review permissions before resuming.** On DSH 0.3, omitting `--mode` for a pinned conversation preserves its saved permissions. The dispatcher checks the log, then the local index if the log lacks a mode. If the saved mode exceeds your configured permissions, or a restricted configuration cannot verify it, a dry run reports `requiresExplicitMode: true`. Dispatch stops until you specify a mode. **An explicit `--mode` may persist in the conversation**, including when you reopen it in Desktop.

### Ordinary project sessions

Without an ID or title, `--workdir` selects the current session recorded in `~/.dsh/dispatch-sessions.json`. Use `--new-session` to replace that pointer or `--one-off` to run a separate task without changing it. These flags, `--session-id` and `--session-title` are mutually exclusive.

Only an implicit resume can fall back to a new session after a recognized lock or missing-session error before the turn starts. A lock leaves the current pointer unchanged. A missing session lets the new one become current. If the history matters, pin the ID or title.

The dispatcher keeps the same session when it reaches 40 tool calls or 200,000 tokens. The first value controls the number of tool calls displayed. A positive context threshold produces an informational message. The default is now zero. DSH and the model still enforce their own context limits.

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

DSH registers plugins by profile. Installing [Bili Context](https://github.com/ranxianglei/billion-context) in `desktop` alone leaves `headless` and `sdk-preset` unchanged. Use `--with-bili` to request Bili for a conversation. After the first successful dispatch you can omit the flag.

```bash
# Preview the choice, then save it with a successful dispatch.
node skill/dsh-native/ds-task.mjs --runtime desktop --with-bili --workdir ./my-project --new-session --dry-run
node skill/dsh-native/ds-task.mjs --runtime desktop --with-bili --workdir ./my-project --new-session --task "Review the proposed changes"

# Check the inherited choice. Use the actual ID from the previous summary.
node skill/dsh-native/ds-task.mjs --session-id session-EXAMPLE --dry-run
node skill/dsh-native/ds-task.mjs --session-id session-EXAMPLE --task "Summarize the remaining work"
```

**How the dispatcher chooses**

1. `--bili-preset 400k` enables Bili and selects that preset. Passing `--with-bili` alone enables Bili and reapplies `biliPreset` from the dispatch config. Its default, `null`, keeps the plugin's own settings. `--no-bili-overlay` clears the preset and skips injection. It conflicts with both flags. Registered plugins can still run.
2. Without those flags, the dispatcher reuses the last successful choice and preset from `$DSH_HOME/dispatch-bili/choices/`. Records follow the DSH session ID through title changes. Older on/off records keep their original choice with no preset.
3. Without a saved choice, set `"withBili": true` to enable Bili by default and apply `biliPreset`. This applies to new sessions, `--one-off` runs, temporary sessions created after a lock and older sessions without records.

**Check before switching.** The `--dry-run` JSON shows the effective choice in `withBili` and its source in `biliSource` (`flag`, `session` or `config`). The boolean `biliChange` is true only when the choice differs from an existing saved value. A preview sends no model request and starts no plugin. Previews and failed dispatches leave saved choices unchanged.

In one live test, enabling Bili mid-conversation increased context by about 5,700 tokens and the cache hit rate fell from 98% to 51% for one turn. Results vary. Avoid frequent switches when cache reuse matters.

**What gets loaded.** The overlay supports **DSH 0.3.0-rc.2** with standard `headless` and `sdk-preset` bundle lists. Use a trusted, enabled `billion-context` installation. Conflicting settings, disabled plugins and unsupported layouts can stop the run before dispatch.

- `listed` indicates a registered bundle. A compatible bundle in the target profile loads normally. `--no-bili-overlay` leaves registered plugins enabled.
- `desktop-overlay` indicates a per-run patch referencing Desktop's installed native plugin and compaction gate. The dispatcher leaves `cordis.patch.yml` unchanged and keeps other Desktop plugins and preferences separate.
- The overlay stores plugin session data in `$DSH_HOME/dispatch-bili/<profile>/sessions` unless `BILI_SESSIONS_DIR` is set. Check the plugin diagnostics to verify compression for a particular request.

## Verify the Bili settings in a dispatch

The **local v0.3.0-rc.2 release candidate** accepts three values for `--bili-preset`. The `256k`, `400k` and `500k` presets correspond to 256,000, 400,000 and 500,000 tokens. They override only the global `compress.nudgeGrowthTokens` setting. This controls how much the context can grow before Bili may remind the model to compress. Reaching the interval does not guarantee compression.

```bash
node skill/dsh-native/ds-task.mjs --workdir ./my-project --new-session --bili-preset 400k --dry-run
node skill/dsh-native/ds-task.mjs --workdir ./my-project --new-session --bili-preset 400k --task "Review the proposed changes"
```

- Check `biliPreset` and `biliNudgeGrowthTokens` in `--dry-run`. Both are `null` without a preset. `biliConfigSource` identifies the base configuration. The dispatcher checks the `BILI_CONFIG_FILE` environment variable first, then `biliConfigFile`, then the plugin defaults.
- Presets require a local proxy. Any existing base file must contain a standard JSON object. The dispatcher creates a snapshot in a private temporary directory, isolates `XDG_STATE_HOME` for the run and leaves the original file unchanged. The snapshot may contain sensitive information. The dispatcher removes it on completion, but an abrupt exit may leave it behind.
- After dispatch, inspect `monitor.latest` in `--session-stats`. Compare the selected `biliPreset` with `nudgeIntervalTokens`, the last interval the plugin reported for that turn. If the interval is unknown, its value is `null` and `warnings` includes `bili-preset-unverified`. If you see `bili-preset-mismatch`, check for model or route overrides.

For a custom interval, save `{"compress":{"nudgeGrowthTokens":25000}}` in a separate UTF-8 JSON file, set `biliConfigFile` to its absolute path and leave `biliPreset` at `null`. Without a preset, a running proxy can keep its earlier settings. Plugin 0.1.219 reported a default interval of 50,000 tokens in our tests. Earlier reminders may increase cache rebuild costs.

## Session statistics

The local release candidate can query an existing session without launching DSH or calling a model. Run one of these commands from the candidate's source directory. Use `--workdir` to narrow an ID or exact-title lookup to one project. With just `--workdir`, the dispatcher looks up the project's current dispatch session.

```bash
node skill/dsh-native/ds-task.mjs --session-stats --session-id session-EXAMPLE
node skill/dsh-native/ds-task.mjs --session-stats --session-title "Cache cost review" --workdir ./my-project
node skill/dsh-native/ds-task.mjs --session-stats --workdir ./my-project
```

The JSON contains `sessionId` and three other fields.

- `usage` summarizes the local DSH history. The hit rate is total cached input divided by total input. Current and peak input refer to the last and largest requests. Estimated cost uses each record's timestamp and the currently configured rates. Missing timestamps produce a range in `costRangeCNY`. Incomplete history sets `complete` to `false`.
- `monitor` covers only dispatches monitored by the new version. It counts injected reminders (`nudges`) and `compress` calls (`compressAttempts`) separately. **Only an `applied` receipt counts toward `confirmedFolds`.** A `reason=noop` receipt creates no new block and is excluded. Missing diagnostics leave reminders and confirmations unknown. Tool output can also affect the difference between the first and last input sizes in a turn.
- `warnings` flags repeated reminders without confirmed compression (`nudges-without-fold`) and sharp drops in cache hit rate (`cache-drop`). Warnings never switch sessions. See [configuration](#configuration) for the thresholds.

The dispatcher reads only diagnostic entries appended by `billion-context` 0.1.219 during the turn. An absolute local path in `ACP_LOG_FILE` takes precedence. When unset, the dispatcher checks `$XDG_STATE_HOME/billion-context/bili.log` (default `~/.local/state/billion-context/bili.log`) and `~/.pi/acp.log`.

The new `~/.dsh/dispatch-stats/<sha256>.jsonl` files store only numbers, enumerated values and status flags. Completed dispatches save a `session-stats.json` snapshot in their log directory. The existing `~/.dsh/dispatch-logs/` files still include tasks and replies. Review them before sharing.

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
| `withBili` | `false` | Default Bili overlay preference for sessions without a saved choice or explicit flag |
| `biliPreset` | `null` | Reminder interval when Bili is enabled. Choose `256k`, `400k` or `500k`. Use `null` to keep the plugin settings. |
| `runtime` | `auto` | Runtime selection as described above |
| `permissionMode` | `workspace-write` | Default for project dispatches. Review the saved mode for pinned conversations. |
| `agent` | `{"provider":"deepseek-official","model":"deepseek-flash","reasoningEffort":"max"}` | A supplied object replaces the default. `null` leaves the headless model alone. The SDK path needs a provider and model. |
| `reuseSavedCredentials` | `false` | Request the saved-credential plugins for the dispatch |
| `maxToolLines` | `40` | Tool calls displayed in the summary. Also available as `--max-tool-lines`. |
| `biliConfigFile` | `null` | Optional absolute path to a separate plugin JSON config. The environment takes precedence. |
| `contextWarnTokens` | `0` | Optional informational threshold. Zero disables the hint. |
| `biliNudgeWarnTurns` | `2` | Warn after this many consecutive dispatch turns with Bili reminders but no confirmed compression. Zero disables the warning. |
| `cacheDropWarnPoints` | `20` | Warn when the hit rate drops by at least this many percentage points from the previous turn and uncached input tokens increase. Zero disables the warning. |
| `attachToWorkspaces` | `true` | Queue project dispatches for Desktop grouping. Pinned sessions skip this queue. |
| `nodePath` | `null` | Node executable for npm DSH. `DSH_NODE` takes precedence. |
| `desktop` | See example | Executable or app bundle path, process name and `dsh web` port (3080) |
| `pricing` | See example | CNY per million tokens, peak and off-peak schedules, holidays and price check date |

Use `read-only` for inspection, `workspace-write` for edits inside the work directory and `danger-full-access` only when the task requires unrestricted access as your user. Review the actual changes and run acceptance tests independently.

## Logs and estimates

A dispatch writes the task, events, response, stderr and any generated patch to `~/.dsh/dispatch-logs/<timestamp>/`. These files may contain private project data. Headless logs the DSH JSON stream. The SDK path records corresponding session, status, tool, error and final events.

The dispatch summary estimates the task's cost using the rate at its start time. A task that crosses a rate boundary can yield a different estimate in `--session-stats`, which prices each recorded request separately. Changing the configured rates also changes historical estimates.

The session log may omit auxiliary requests such as title generation. If incomplete history or concurrent writes prevent attribution to a single turn, the dispatcher omits the task's usage and estimate. The sample rates were unchanged when checked against [DeepSeek's pricing page](https://api-docs.deepseek.com/zh-cn/quick_start/pricing) on 2026-12-15. Adjust them for your account and add holidays manually. Make-up workdays follow the configured weekday schedule.

## Desktop session locks and workspace grouping

DSH allows one writer per session. **On Windows, quit Desktop from the system tray** before resuming an open conversation by title or ID. If another task owns the lock, wait for it to finish. On macOS use ⌘Q to quit Desktop.

In a Windows test with Claude Code on 2026-12-15 (commit `2bd1991`, Desktop 0.3.0-rc.2), opening a conversation acquired the lock before anyone sent a message. The lock remained after switching away for about 30 seconds and after closing the window to the tray. Quitting from the tray released it within two seconds.

While the lock was held, pinned dispatches through `headless` and `sdk-preset` stopped without calling the model, creating a session or appending to the DSH session log. The dispatcher still wrote the local task and diagnostics. An ordinary project resume used a temporary session and kept the original pointer. Once the lock cleared, both profiles could resume the original conversation.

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
# Verify the archived 177 turns and their costs offline
node scripts/lab/check-results.mjs
# Optional offline integration test with DSH Desktop installed
node scripts/smoke-desktop.mjs
```

**Windows, DSH Desktop 0.3.0-rc.2.** Live model tests covered creating and resuming headless sessions and using Bili. In two separate `sdk-preset` trials the installed Claude Code and Codex skill scripts resumed a read-only `standard` conversation and recalled the expected codes. The trials covered ID and exact-title selection. Natural-language triggering in the host applications, macOS 0.3 and Desktop refresh after external writes remain unverified.

The [Windows long-session experiment](scripts/lab/README.md) recorded 15 T1 reminders, eight compression calls and eight confirmed compressions across 177 turns in nine sessions. It used synthetic tasks. Compression frequency and cost can vary on real projects.

The offline smoke test runs the bundled CLI in a temporary home against a mock model on `127.0.0.1`. It creates a `standard` session via the SDK, resumes by ID, then creates a separate headless conversation and resumes it by ID and by generated title. For each profile, a second process attempts to resume a locked conversation. The test checks that it reports the lock and sends no extra prompt. It also checks the history and reply on the wire, a synthetic DSH skill in both profiles and `deepseek-flash` with `max` effort.

Run `node scripts/smoke-desktop.mjs --with-bili` to include a temporary copy of your trusted Desktop plugin. With `billion-context` 0.1.219, the test checks for compression tools in both profiles. It enables the overlay explicitly on the first headless dispatch, then checks that later processes inherit the choice by ID and title. A scripted `compress` call replaces older text with a summary. Subsequent requests must retain the summary and recent messages while omitting the original text.

Replace `--with-bili` in the smoke test with `--custom-bili` to check a 25,000-token interval in both profiles or with `--bili-preset 400k` to check the 400,000-token preset.

**Historical tests, DSH 0.2.1-rc.3.** Earlier Windows 10 and macOS 26.5 runs covered npm dispatch, session continuation, lock fallback and Desktop grouping. These results predate the Desktop runtime selector, SDK preset support and Bili overlay. Treat DSH profile IDs and log formats as version-dependent.

## License

[MIT](LICENSE).
