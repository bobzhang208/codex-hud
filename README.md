# Codex HUD

Codex HUD uses the **native Codex CLI status line** to show model, usage, and activity information below the prompt. Codex starts a local Python process through MCP over stdio, reads the status for the current session, and renders it in the same terminal. The HUD runs without tmux or a second terminal.

The default layout for a session with one active subagent might look like this.

```text
[gpt-6.2 ◑ high] · ⚡ Fast · Working
Context ██░░░░░░░░ 20% (40k/200k) · 5h █░░░░░░░░░ 10% · Weekly ███░░░░░░░ 30%
Agents 1 · reviewer
```

## Installation

Run `codex features list` and check that your version lists `tui_extensions_statusline`, the experimental feature that enables custom status line providers. The background terminal query has been tested on Linux with Python 3.10 and websockets 12.0, 15.0.1, and 16.0.

### 1. Install the provider

Run these commands from the repository root. If the repository is already at `~/.local/share/codex-hud`, skip the `cp` command. You can also use an existing Python environment with websockets installed.

```sh
hud_dir="$HOME/.local/share/codex-hud"
mkdir -p "$hud_dir"
cp statusline.py local_state.py activity_counts.py "$hud_dir/"
python3 -m venv "$hud_dir/.venv"
"$hud_dir/.venv/bin/python" -m pip install 'websockets==16.0'
printf 'command = "%s"\nargs = ["-B", "-u", "%s"]\n' "$hud_dir/.venv/bin/python" "$hud_dir/statusline.py"
```

### 2. Register the HUD with Codex

Open `~/.codex/config.toml`, or `$CODEX_HOME/config.toml` if you set `CODEX_HOME`. Add the settings below. If a table already exists, add its keys under the existing header. Replace the sample `command` and `args` with the two lines printed in step 1 so both paths point to your installation.

```toml
[features]
tui_extensions_statusline = true

[mcp_servers.codex-hud]
command = "/home/alice/.local/share/codex-hud/.venv/bin/python"
args = ["-B", "-u", "/home/alice/.local/share/codex-hud/statusline.py"]

[tui.status_line_provider]
server = "codex-hud"
tool = "statusline"
```

### 3. Verify the installation

Run `codex mcp get codex-hud` to check the registered command, then reopen Codex. Look for the model name in square brackets below the prompt. Quota and activity fields appear when the session has data to show.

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
| Activity | `tools` | Pending tool calls in the session log. For example, `Tools 1 · exec` means one call named `exec` is awaiting a result. |
| Activity | `agents` | Number of active direct subagents in this session, with up to two task names |
| Activity | `shells` | Background terminals listed by `/ps` for this session |
| Activity | `monitors` | Event monitors currently watching on behalf of this session |
| Activity | `tasks` | Completed steps out of the total in the current plan |

The **monitor skill is optional**. The HUD works without it and omits the Monitors field when no watcher is active.

Tool calls and background terminals are counted independently. A short call can finish between HUD refreshes. The HUD hides `Shells` when the count is zero or the local Codex app server is unavailable. If `/ps` lists a running terminal but the count stays hidden, check that the Python interpreter in your HUD configuration has websockets installed. After updating the provider, reopen Codex to load the new code.

In a narrow terminal, the usage bars can wrap and push the activity row out of view. Hide `5h` or `weekly` to make room.
