# DSH Antigravity Standby

[简体中文](README.md) · Current source `0.2.1` · [Changelog](CHANGELOG.md) · Part of the DSH Standby family

**Compatibility**　Use DSH `0.3.0-rc.2` or `0.3.0-rc.3` and the official local `agy >= 1.5.30`. On `rc.2`, Codex Standby `0.2.0` can share the same Web profile. For DSH `0.2.3-alpha.2`, keep [Antigravity Standby 0.1.3](https://github.com/americano-h/dsh-antigravity-standby/tree/v0.1.3). The screenshots show `0.1.0` and some controls have changed.

DSH Antigravity Standby connects DeepSeek Harness delegation to the local official Antigravity CLI (`agy`). You keep planning in the main conversation; Antigravity executes the task, and the result returns to a native resumable child conversation. When you reopen that child, it continues the same `conversationId`.

> - Family: DSH Standby — one interface and one tool set for multiple local coding-agent backends.
> - Backend: Antigravity CLI (`agy`), reached through the official ACP protocol.
> - Runtime shape: each native DSH child is paired with one Antigravity `conversationId`.
> - Environment: DSH Web on macOS, with a local, signed-in `agy`.

## Why this exists

### The same problem

- DSH already has native subagents, but some users prefer Antigravity's models, tooling, and reasoning levels.
- Copying context between a terminal and DSH is expensive, and state ends up in two places.
- A one-shot CLI call cannot be followed up, looked up, or stopped from the DSH conversation. Collaboration becomes "send a command, then carry the result back by hand".

### What the Standby family does

- Treat a local coding agent as an external backend of DSH, carried by a native resumable child conversation.
- DSH owns the conversation, context, permissions, visibility, and interface. The CLI executes the task and persists its own session record.
- One product, multiple backends: Codex and Antigravity share the interaction contract, while an adapter absorbs backend differences. Users do not need to learn two workflows.

### Where this plugin fits

- Good for work where the discussion lives in DSH and execution belongs to Antigravity, especially when review, follow-up, and resumption span several rounds.
- Good for rounds that need code review and follow-up questions.
- Not for one-off shell commands, or machines without a usable `agy` login.

## Shared family behaviour

The following behaviour is defined by the DSH Standby family. Codex and Antigravity share the entry point, cards, queue, and settings structure; this plugin only substitutes the backend protocol and backend-specific options.

### 1. Delegate from the `@` menu

Type `@` in the main conversation. The menu lists one item per available provider above "Files and folders". Selecting **Antigravity standby** only writes a draft; the task runs after you send it. The message begins with the fixed prefix `[Delegate to Antigravity Standby]`, followed by your task. The native child inherits completed conversation turns, and the parent agent additionally passes this round's goal, constraints, references, and paths.

![Antigravity standby entry in the main @ menu](https://raw.githubusercontent.com/americano-h/dsh-antigravity-standby/main/docs/screenshots/antigravity/01-delegate-menu.png)

### 2. A native, resumable child conversation

The child uses DSH's native card, sidebar, and status bar. One child is bound to one Antigravity `conversationId`: the first run creates the session, and later rounds resume it. Refreshing the page, restarting DSH, or returning the next day still resumes the same session. A resumable card shows "Completed · Resumable" in its footer.

![Completed Antigravity standby child conversation](https://raw.githubusercontent.com/americano-h/dsh-antigravity-standby/main/docs/screenshots/antigravity/02-child-result.png)

### 3. One automatic report to the parent

When a parent-initiated round finishes, the result returns to the parent conversation once, with no "receive" or "hand off" click. The report is usually kept to about 1–2k tokens and retains the conclusion, changes, file locations, verification, and open issues. Long output stays in the child for on-demand reading.

![Automatic report from Antigravity standby in the parent conversation](https://raw.githubusercontent.com/americano-h/dsh-antigravity-standby/main/docs/screenshots/antigravity/03-parent-report.png)

### 4. Follow up in the child, locally

A follow-up typed in the child resumes the same `conversationId`. The answer, file locations, and errors stay in the child; they do not notify, wake, or silently write to the parent. While the child is busy, input uses the native queue. Stopping affects only the current round; completed work and the queue remain for you to continue or withdraw.

Starting in `0.1.2`, Standby records individual tool failures in the turn history. The turn can still complete if Antigravity goes on to deliver an answer. When agy returns only the known upstream 404 warning, the turn fails with `AGY_UPSTREAM_NOT_FOUND`. Any partial answer and reported usage stay available in the original conversation. Standby does not automatically resend the request.

### 5. Read-only lookup from the parent with `@`

Type `@` in the parent and select an existing child from the top of the "Conversations" group. You may add a lookup scope before sending. The parent then reads the child's existing answers and evidence without starting `agy` or adding a turn. The result enters the parent context only at that point.

![Read-only lookup of an Antigravity standby child from the parent](https://raw.githubusercontent.com/americano-h/dsh-antigravity-standby/main/docs/screenshots/antigravity/04-mention-lookup.png)

### 6. Native interaction: cards, sidebar, queue, stop, call tree

Delegation cards, the side child conversation, input, message queue, stop, and resumption all use DSH's own controls, theme, states, and sizing. With Better Sidebar enabled, only child cards bound to this plugin show the separate transparent icon in the call tree. Node details offer "View transcript" and "Open in main window / Open in sidebar". Ordinary subagents and workflow nodes are left unchanged.

![Antigravity standby call tree in Better Sidebar](https://raw.githubusercontent.com/americano-h/dsh-antigravity-standby/main/docs/screenshots/antigravity/05-call-tree.png)

### 7. Permissions and workspace

Child sessions inherit the main conversation’s DSH permission preset. Use the bottom-left selector in a child composer to choose Read only, Workspace write, Full access, or Auto review, or switch back to inheritance. The choice persists for that native child. Auto review requires the corresponding DSH preset to be available.

Delegation can narrow permission for one turn. Both conversations share each approval the CLI forwards. The card shows the operation, review details and the original choices. Only one-time decisions are enabled. The first valid answer wins. Read-only turns require Plan mode and reject requests other than reads and searches.

When a refused permission ends the agy turn with no answer, Standby asks once in the same session for a Plan-mode summary. If that still produces no text, the turn reports `AGY_PERMISSION_DENIED`. Other empty turns continue to report `EMPTY_FINAL_OUTPUT`.

### 8. Models and settings

Under **Settings → Antigravity Standby**, manage the enable switch, model catalog, default model, default reasoning effort, `agy` executable path, maximum concurrent processes, and automatic wake budget. A catalog entry needs a unique model ID and a display name; entries can be edited, deleted, reordered by drag, or moved with the keyboard.

Models resolve as "child override → plugin default → local CLI configuration". When the catalog is empty, both the default-model dropdown and the child picker show only **Use CLI configuration**. A queued message fixes its choice when it enters the queue, so later settings changes do not affect it.

![Model catalog in Antigravity Standby settings](https://raw.githubusercontent.com/americano-h/dsh-antigravity-standby/main/docs/screenshots/antigravity/06-settings-models.png)

The child composer places permissions on the left and the Antigravity model picker on the right. **Antigravity CLI execution mode** for subsequent turns offers Default, Accept Edits (the initial setting), Auto, and Plan. Auto lets agy decide some approvals and depends on CLI session availability. The verified ACP mode list excludes Turbo. Standby launches agy with its terminal sandbox and applies the DSH child’s preset to approval requests that reach the host. [Google CLI modes](https://antigravity.google/docs/cli/modes)

### 9. Eight interface languages

The interface follows DSH's language setting and supports Chinese, English, German, Spanish, French, Japanese, Portuguese, and Russian. Model display names and the fixed delegation prefix keep their original text. Disabling the plugin pauses new deliveries; history remains readable.

## Antigravity-specific behaviour

### 1. The official ACP channel, not headless print mode

The plugin calls the local unmodified official `agy acp --sandbox` over JSON-RPC 2.0 on stdio. M0 testing showed that `agy --print --input-format stream-json` has several headless-mode defects: `--mode plan` is ignored, gated tools are auto-denied with an empty response, `--model` and `--effort` combinations conflict, and missing conversations are silently created as new sessions. ACP directly provides `session/new`, `session/resume`, `session/set_model`, `session/set_config_option`, `session/set_mode`, `session/request_permission`, `session/cancel`, and real `usage`.

### 2. One child, one `conversationId`

The first round creates a session and persists its `conversationId`; later rounds and restart recovery resume the same ID. Model and reasoning changes take effect between turns within the existing ACP session. If delivery cannot be confirmed, the session is missing, or permissions change, the plugin says so and lets you decide instead of resending on its own.

### 3. Read-only turns

**Permission limits**　The CLI can act without asking Standby. In a test, Default on `1.5.31` wrote to a sibling temporary directory without an approval. Plan and request checks provide limited protection. Use a separately restricted environment for filesystem isolation. Workspace write limits Auto to Accept Edits. After a model change Standby sends only advertised reasoning levels.

- Explicitly read-only tasks use ACP Plan mode and a second check in Standby’s approval handling.
- Requests that need a user decision appear in both the main and child conversations.

### 4. Reasoning levels and concurrency

- Reasoning effort follows `agy`: `low`, `medium`, `high`, `xhigh`, and `max`, or "Use CLI configuration".
- Maximum concurrent processes is configurable from 1 to 5, default 3. The automatic wake budget ranges from 0 to 100, default 5.
- The model catalog supports multiple entries; the display name is used in the picker, while the model ID is sent to the CLI.

### 5. Process-tree cleanup

Cleanup closes `stdin` before waiting for the process tree to exit.

### 6. Side by side with other family backends

One profile may host both Codex and Antigravity. They use separate configuration (`antigravity-standby.config.json`), storage (`plugin-data/antigravity-standby/`), tool prefix (`outsiders_standby_antigravity_`), Remote namespace (`antigravityStandby`), child UUID prefix, and icon. Each has one item in the `@` menu, and the gray backend label plus call-tree icon stay distinct.

### 7. When to use it

- For multi-round work that needs code review and managed process cleanup.
- For users already using `agy` who want its models and reasoning levels inside DSH's delegation flow.
- Not as a stateless command runner.
- Not for background work that must continue after DSH exits.

## Install

### Requirements

- macOS.
- DSH `0.3.0-rc.2` or `0.3.0-rc.3`.
- The local official `agy` CLI, version `1.5.30` or newer, signed in:

```sh
agy --version
agy acp --login
```

- For source builds, the Node.js version declared in [package.json](package.json).

### Install from npm

Check that `dsh --version` returns `0.3.0-rc.2` or `0.3.0-rc.3`. Install [version 0.2.1 from npm](https://www.npmjs.com/package/dsh-antigravity-standby/v/0.2.1) into the Web profile, then start DSH Web.

```sh
dsh plugin --profile web add dsh-antigravity-standby@0.2.1 --registry=https://registry.npmjs.org
dsh web
```

### Install a prebuilt bundle

Download the [v0.2.1 bundle](https://raw.githubusercontent.com/americano-h/dsh-antigravity-standby/v0.2.1/deploy/dsh-antigravity-standby-0.2.1.tgz) to a permanent directory. Run the command from that directory, or from `deploy/` in a checkout of the tag. Keep the archive in place and restart DSH Web after upgrading.

```sh
dsh plugin --profile web add "$PWD/dsh-antigravity-standby-0.2.1.tgz"
```

### Build from source

Run the following commands from the repository root. The installer creates the archive in `release/` and checks the installed host and client files in the Web profile.

```sh
pnpm install --frozen-lockfile
npm run check
npm run install:web
```

### Verify the install

On DSH `0.3.0-rc.3`, start a **Standard** session for delegation. The [built-in Chat preset](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.3/packages/bundle/web-app/presets/chat.patch.yml#L23-L26) allows only web search and fetch.

1. Open **Settings → Antigravity Standby** and confirm the plugin is enabled. If DSH cannot find the CLI, set the absolute path to `agy`.
2. In the main conversation, select **@Antigravity standby** and send "Calculate 19 + 22 without changing any files." The parent should receive **41**.
3. Open the child, ask it to add 9, and expect **50**. Back in the parent, reference the child with `@` to look up the existing result read-only.
4. Add a model ID and display name under **Model catalog** and save. Select it as the plugin default, or in a child's model picker.

### Upgrade and uninstall

Install a newer bundle into the same profile. To uninstall:

```sh
dsh plugin --profile web remove dsh-antigravity-standby
```

Keep your existing profile and local CLI conversation data when upgrading.

## DSH compatibility

| Item | Requirement |
| --- | --- |
| DSH | `0.3.0-rc.2` / `0.3.0-rc.3` |
| Node.js | `^24.22.3` or `>=26.13.1` (source build and checks) |
| Antigravity CLI | Local official `agy >= 1.5.30`, signed in; an absolute path can be set in settings |
| Platform | macOS; verified in DSH Web |
| Plugin version | `0.2.1` |

The bundle supports these two DSH versions. Other versions are unverified. After upgrading DSH, rerun delegation, follow-up, and `@` lookup from "Verify the install" before using the plugin for real work.

## Known limitations

- The local `agy` must stay available and signed in. Authentication, quota, and model availability are controlled by Antigravity.
- Automated checks cover selected DSH Web flows on macOS. Human acceptance is pending.
- CLI rounds do not continue after DSH exits. There is no hosted service, multi-machine sync, or takeover of Antigravity sessions outside DSH.
- `agy` owns its conversation history. Clearing local CLI data prevents old children from resuming.
- Validation covers the isolated Web profile. Desktop compatibility remains unverified.

## Links

- [GitHub repository](https://github.com/americano-h/dsh-antigravity-standby)
- [Issue tracker](https://github.com/americano-h/dsh-antigravity-standby/issues)
- Source, build scripts, host configuration, translations, and the dependency lockfile live in the repository.
