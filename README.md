# Codex HUD

Codex HUD adds model, usage and activity details to the **native Codex CLI status line**. Codex starts a local Node.js process over MCP stdio and renders its output below your prompt.

```text
[gpt-6.2 ◑ high] · ⚡ Fast · Working
Context ██░░░░░░░░ 20% (40k/200k) · 5h █░░░░░░░░░ 10% · Weekly ███░░░░░░░ 30%
Agents 1 [reviewer]
```

## Install on Linux

Use **Node.js 22.18.0 or later** with npm and Git. Check `node --version` and run `codex features list` to confirm that your CLI includes the experimental `tui_extensions_statusline` feature. The optional monitor count uses the Linux `flock` utility from util-linux.

### 1. Clone and build

```sh
git clone https://github.com/bobzhang208/codex-hud.git "$HOME/.local/share/codex-hud"
cd "$HOME/.local/share/codex-hud"
npm ci
npm run build
printf 'command = "%s"\nargs = ["%s/dist/index.js"]\n' "$(node -p process.execPath)" "$PWD"
```

The last command prints the two paths to use below. If you use nvm, select a supported Node version before building. A checkout contains TypeScript source. The build produces a JavaScript entry point that runs with Node and the installed `ws` package.

### 2. Register the provider

Open `~/.codex/config.toml` (or `$CODEX_HOME/config.toml`). Merge keys into existing tables and use the two lines printed above in place of the example paths.

```toml
[features]
tui_extensions_statusline = true

[mcp_servers.codex-hud]
command = "/usr/bin/node"
args = ["/home/alice/.local/share/codex-hud/dist/index.js"]

[tui.status_line_provider]
server = "codex-hud"
tool = "statusline"
```

Launch Node directly so stdout contains only MCP messages. Run `codex mcp get codex-hud`, then reopen Codex and look for the model name in brackets. Usage and activity details appear as the session provides data.

### Upgrade an existing checkout

Run `git pull --ff-only`, `npm ci` and `npm run build` in the repository, then reopen Codex. Check your Node path after changing versions with nvm.

**Moving from Python** — Back up your Codex config before upgrading. Replace only `command` and `args` under `[mcp_servers.codex-hud]` with the values from step 1. Keep your field settings. The TypeScript version requires no Python environment. The last Python implementation is available at [472a2b8](https://github.com/bobzhang208/codex-hud/tree/472a2b8). To roll back, restore that revision in a separate checkout and point your saved Python command and arguments at its `statusline.py`.

## Choose which fields to display

Turn token counts (`turn_tokens`), output speed (`speed`), Git branch (`branch`), background shells (`shells`), and monitors (`monitors`) are **off by default**. To add any of them, set `CODEX_HUD_SHOW` under the HUD server’s environment in `config.toml`. For example, this adds just the shell and monitor counts to the default layout:

```toml
[mcp_servers.codex-hud.env]
CODEX_HUD_SHOW = "shells,monitors"
```

To enable all five, use `CODEX_HUD_SHOW = "speed,branch,shells,monitors,turn_tokens"`. Each field appears when the session has data for it. To turn an extra off, remove its name from the list. An empty or unset `CODEX_HUD_SHOW` restores the default selection of extras.

You can also hide default fields. For example, add `CODEX_HUD_HIDE = "weekly,tools"` under the same table to hide weekly quota usage and tool names. If a field appears in both lists, `CODEX_HUD_HIDE` takes precedence. Reopen Codex after editing the settings. A row collapses when all its fields are hidden or empty.

| Row | Field | What it shows |
| --- | --- | --- |
| Session | `model` | Model name and reasoning effort |
| Session | `fast` | Fast mode indicator |
| Session | `branch` | Current Git branch |
| Session | `state` | Session state, such as Working or Ready |
| Session | `turn_tokens` | Input (↑, including cached input) and output (↓) tokens for this turn, e.g. `↑ 54.6k  ↓ 378`. Counts reset each turn. Each refresh displays the latest confirmed totals. Thousands, millions, and billions use `k`, `m`, and `b` with up to one decimal place. |
| Session | `speed` | Output tokens per second for the most recent reply |
| Usage | `context` | Context window usage |
| Usage | `5h` | Percentage of the five-hour quota used |
| Usage | `weekly` | Percentage of the weekly quota used |
| Activity | `tools` | Pending tool calls in the session log. For example, `Tools 1 [exec]` means one call named `exec` is awaiting a result. |
| Activity | `agents` | Number of active direct subagents in this session, with up to two task names |
| Activity | `shells` | Background terminals listed by `/ps` for this session |
| Activity | `monitors` | Event monitors currently watching on behalf of this session |
| Activity | `tasks` | Completed steps out of the total in the current plan |

The **monitor skill is optional**. The HUD works without it and omits the Monitors field when no watcher is active.

The HUD groups names in brackets, for example `Tools 1 [exec]  ·  Agents 1 [reviewer]  ·  Shells 1`. Each group shows up to two names. An ellipsis indicates more entries.

## Troubleshooting

- **Tools and Shells differ.** The HUD tracks pending tool calls in the session log and background terminals in the local Codex app server separately. A short command may finish between refreshes. Zero counts and unavailable fields are hidden.
- **Missing activity.** Check `CODEX_HUD_SHOW`, `CODEX_HUD_HIDE` and `/ps`. Shells and Agents need access to the current Codex home's app-server control socket. Monitors need a matching watcher with an active lock. For diagnostics set `CODEX_HUD_DEBUG = "1"` under `[mcp_servers.codex-hud.env]` and reopen Codex. The provider writes diagnostic messages to stderr without thread IDs, paths or log contents.
- **Missing status line.** Check the paths with `codex mcp get codex-hud`, verify the configured Node version and rebuild after updates. If wrapping pushes the last row out of view, hide `5h` or `weekly`.

## Development

Run `npm run typecheck` for strict source and test checks, `npm test` for a build and the Node test suite, or `npm start` for an interactive stdio server. CI tests Linux on Node 22.18.0 and 24. The package includes a `codex-hud` executable entry for local packaging. Installation currently uses the GitHub checkout.

The provider combines the Codex status snapshot with a cached, read-only view of the session log. A worker looks up the log in SQLite, falls back to the session directories and reads new bytes incrementally. The app-server client uses a local Unix socket. Neither source blocks a status request. Tests use synthetic sessions, temporary sockets, real file locks and render outputs captured from the Python version.
