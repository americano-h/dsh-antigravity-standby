# DSH Antigravity Standby

[简体中文](README.zh.md) · Version `0.1.0-dev.1` (DSH `web` Profile only)

Type `@` in a DSH conversation and select **Antigravity standby** to delegate tasks to your local official Antigravity CLI (`agy`). A native, resumable child conversation carries the task and its context: tasks assigned by the parent report back automatically once, direct follow-ups stay in the child conversation, and the parent can reference the child with `@` for read-only lookup without starting a new CLI turn.

> - Current build: **`0.1.0-dev.1`**, verified with M0 protocol probing, automated unit/integration tests, isolated installation in `~/.dsh/profiles/web/`, and live coexistence/resumption tests against `agy 1.5.18` alongside `dsh-codex-standby`.
> - `-dev` builds are strictly guarded by `scripts/install.mjs` so they **can only be installed into the `web` Profile** and never touch the Desktop Profile.

## Installation

- **Platform & Host**: macOS, DSH `0.2.3-alpha.2` (isolated Web Profile `~/.dsh/profiles/web/`), Node `^24.22.3 || >=25.0.0`.
- **Backend CLI**: Official local `agy` CLI **`>= 1.5.18`**, authenticated locally (run `agy acp --login` if needed).

Install the development package in the isolated Web Profile:

```sh
dsh plugin --profile web add dsh-antigravity-standby@0.1.0-dev.1 --registry=https://registry.npmjs.org
```

To build and install from a source checkout:

```sh
pnpm install --frozen-lockfile
npm run check
npm run install:web
```

`npm run check` generates the Typert bindings, typechecks, builds the host and Web client, and runs the automated suite when the local test files are present.

## Usage and Configuration

- **Delegation & Resumption**:
  - Select **Antigravity standby** from the main `@` menu (serialized on send as `[Delegate to Antigravity Standby]`). A bound native continuable child (`a97164a7-a971-8*` UUID v8 prefix) bridges turns to `agy acp --sandbox` on the same `conversationId`.
  - Direct follow-ups inside the child stay local without waking the parent. Reference the child from the top of the Conversations section in `@` (labeled with gray `Antigravity` text) for zero-turn read-only context lookup.
- **Models & Settings**:
  - Configure under **Settings → Antigravity Standby**: enable toggle, model catalog (unique model ID and display name, reorderable and removable), default model, default reasoning effort (`low`, `medium`, `high`, `xhigh`, `max`), `agy` CLI path, max concurrent processes (1–5), and automatic wake budget.
  - When the catalog is empty, both the default model dropdown and child composer picker show only **Inherit CLI settings**. Per-child model overrides switch dynamically on the same Antigravity session.

## Key Technical Decisions vs. Codex Standby

- **Official `agy acp --sandbox` over `stream-json`**: Live M0 testing on `agy 1.5.18` showed that `--print --input-format stream-json` ignores `--mode plan` when `--disable-slash-commands` is set, auto-denies gated tools with an empty response, errors on suffixed `--model` + `--effort` combinations, and silently creates new sessions for missing conversation IDs. `agy acp --sandbox` (official JSON-RPC 2.0 over stdio) natively supports `session/new`, `session/resume` (explicit `-32603` on missing session), in-process `session/set_model` / `session/set_config_option` / `session/set_mode`, interactive `session/request_permission`, lossless `session/cancel`, and real `usage` token metrics.
- **Sandbox Safety & Process Tree Cleanup**: `--dangerously-skip-permissions` is never enabled by default. Read-only turns combine ACP `plan` mode with unconditional `ApprovalBroker` denial; `dispose()` closes `stdin` first so `agy` cleanly exits its embedded Language Server (`delta = 0` leaked processes).
- **Side-by-Side Coexistence with `dsh-codex-standby`**: Isolated config (`antigravity-standby.config.json`), store (`plugin-data/antigravity-standby/`), tool prefix (`outsiders_standby_antigravity_`), Typert Remote namespace (`antigravityStandby`), provider-scoped `notifySettlement` chaining, and coordinated `@` conversation menu / Better Sidebar graph decoration.

The GitHub repository contains the source, build scripts, and issue tracker. [dsh-antigravity-standby](https://github.com/americano-h/dsh-antigravity-standby)
