"""A Codex statusline provider using newline-delimited MCP over stdio."""

import json
import sys
import math
import os
import time

from activity_counts import ActivityCounts
from local_state import LocalState, label


URI = "ui://codex-hud/footer"
TOOL = {
    "name": "statusline",
    "title": "Codex HUD",
    "description": "Local model, usage and task activity for the displayed thread.",
    "inputSchema": {"type": "object", "properties": {}},
    "_meta": {
        "openai/ui": {"entrypoints": [{"type": "statusline", "resourceUri": URI}]}
    },
}


RUN = {"starting", "ready", "working", "waiting", "thinking", "interrupted"}
EFFORT_SYMBOLS = {"low": "○", "medium": "◔", "high": "◑", "xhigh": "◕", "max": "●", "persistent": "∞"}
# The MCP snapshot has no terminal width. Claude HUD uses ten cells in that case.
BAR_WIDTH = 10
DEFAULT_FIELDS = {"model", "fast", "state", "context", "5h", "weekly", "tools", "agents", "tasks"}


def configured_fields(setting):
    return {key.strip().lower() for key in os.getenv(setting, "").split(",") if key.strip()}


VISIBLE_FIELDS = (DEFAULT_FIELDS | configured_fields("CODEX_HUD_SHOW")) - configured_fields("CODEX_HUD_HIDE")
LOCAL = LocalState()
COUNTS = ActivityCounts(shells="shells" in VISIBLE_FIELDS, monitors="monitors" in VISIBLE_FIELDS,
                        agents="agents" in VISIBLE_FIELDS)


def number(value):
    return isinstance(value, (float, int)) and not isinstance(value, bool) and 0 <= value < 10**30


def first(*values):
    return next((v for v in values if number(v)), None)


def tokens(value):
    if not number(value):
        return "—"
    for threshold, suffix in ((10**9, "B"), (10**6, "M"), (10**3, "k")):
        if value >= threshold:
            return f"{value / threshold:.1f}".removesuffix(".0") + suffix
    return str(int(value))


def turn_count(value):
    for unit, suffix in ((10**9, "b"), (10**6, "m"), (10**3, "k")):
        if value >= unit:
            whole, remainder = divmod(value, unit)
            tenth = 10 * remainder // unit
            return f"{whole}.{tenth}{suffix}" if tenth else f"{whole}{suffix}"
    return str(value)


def text(value, color):
    return {"type": "text", "props": {"color": color}, "children": [value]}


def row(*items, gap=2):
    return {"type": "row", "props": {"gap": gap, "wrap": "wrap"}, "children": list(items)}


def meter(title, percent, color, suffix=""):
    filled = math.floor(min(percent, 100) * BAR_WIDTH / 100 + 0.5)
    spans = [text(title + " ", "status-metadata")]
    if filled:
        spans.append(text("█" * filled, color))
    if filled < BAR_WIDTH:
        spans.append(text("░" * (BAR_WIDTH - filled), "status-metadata"))
    spans.append(text(f" {percent:g}%", color))
    if suffix:
        spans.append(text(f" ({suffix})", "status-metadata"))
    return {"type": "text", "children": spans}


def countdown(stamp, now):
    if not number(stamp):
        return "—"
    minutes = max(0, math.ceil((stamp - now) / 60))
    if not minutes:
        return "now"
    days, remainder = divmod(minutes, 1440)
    hours, minutes = divmod(remainder, 60)
    if days:
        return f"{days}d {hours}h" if hours else f"{days}d"
    if hours:
        return f"{hours}h {minutes}m" if minutes else f"{hours}h"
    return f"{minutes}m"


def windows(account, local, now):
    values = {}
    for key in ("primary", "secondary"):
        win = (local.get("limits") or {}).get(key) or {}
        reset = win.get("resets_at")
        if win.get("window_minutes") in (300, 10080) and number(reset) and reset > now:
            values[win["window_minutes"]] = win
    rates = account.get("rate_limits") or []
    # Explicitly prefer the shared Codex bucket over other model-specific pools.
    codex = [r for r in rates if r.get("limit_id") == "codex"]
    for rate in codex or [r for r in rates if r.get("limit_id") in (None, "")]:
        for key in ("primary_limit", "secondary_limit"):
            win = rate.get(key) or {}
            minutes = win.get("window_minutes")
            if minutes in (300, 10080):
                old = values.get(minutes, {})
                values[minutes] = {**old, **{k: v for k, v in win.items() if v is not None}}
    return values


def quota(title, win, now):
    used = win.get("used_percent")
    if not number(used):
        return None
    color = "red" if used >= 90 else "magenta" if used >= 75 else "blue"
    reset = win.get("resets_at")
    suffix = ""
    if number(reset):
        suffix = "reset due" if reset <= now else "resets in " + countdown(reset, now)
    return meter(title, used, color, suffix)


def activity(title, names, color):
    if not names:
        return None
    summary = ", ".join(names[:2])
    if len(names) > 2:
        summary += "…"
    return text(f"{title} {len(names)} · {summary}", color)


def render(state):
    thread = state.get("thread") or {}
    model = thread.get("model") or {}
    workspace = thread.get("workspace") or {}
    git_cwd = workspace.get("cwd") if "branch" in VISIBLE_FIELDS else None
    local = LOCAL.get(thread.get("id") or "", git_cwd or "")
    name = label(model.get("display_name") or model.get("id") or local.get("model")) or "Codex"
    reasoning = label(model.get("reasoning_level") or local.get("effort"))
    tier = label(model.get("service_tier")).casefold()
    tier_name = label(model.get("service_tier_display_name")).casefold()
    fast = tier in {"priority", "fast"} or (not tier and tier_name == "fast")
    run = (thread.get("agent") or {}).get("state") or local.get("run")
    usage = thread.get("usage") or {}
    ctx = usage.get("context") or {}
    last, size = first(ctx.get("used_tokens"), local.get("last")), first(ctx.get("context_window_size"), local.get("window"))
    percent = first(ctx.get("used_percentage"))
    if percent is None and last is not None and size:
        percent = 100 * last / size
    bar = None
    if percent is not None:
        color = "red" if percent >= 85 else "yellow" if percent >= 70 else "green"
        detail = f"{tokens(last)}/{tokens(size)}" if last is not None and size else ""
        bar = meter("Context", math.floor(percent + 0.5), color, detail)
    reply_tps = local.get("reply_tps")
    turn_tokens = None
    if "turn_tokens" in VISIBLE_FIELDS and "turn_usage" in local:
        sent, received = local["turn_usage"]
        turn_tokens = text(f"↑ {turn_count(sent)}  ↓ {turn_count(received)}", "white")
    now = time.time()
    limits = windows(state.get("account") or {}, local, now)
    steps = local.get("plan")
    shells, monitors, agents = COUNTS.get(thread.get("id"), thread.get("name"))
    badge = " ".join(part for part in (name, EFFORT_SYMBOLS.get(reasoning), reasoning) if part)
    lines = [
        {
            "model": text(f"[{badge}]", "cyan"),
            "fast": fast and text("⚡ Fast", "yellow"),
            "branch": local.get("branch") and text("git:(" + local["branch"] + ")", "cyan"),
            "state": run in RUN and text(run.capitalize(), "status-state"),
            "turn_tokens": turn_tokens,
            "speed": number(reply_tps) and text(f"out: {reply_tps:.1f} tok/s", "status-usage"),
        },
        {
            "context": bar,
            "5h": quota("5h", limits.get(300, {}), now),
            "weekly": quota("Weekly", limits.get(10080, {}), now),
        },
        {
            "tools": run != "ready" and activity("Tools", local.get("tools"), "cyan"),
            "agents": activity("Agents", agents, "magenta"),
            "shells": shells and text(f"Shells {shells}", "cyan"),
            "monitors": monitors and text(f"Monitors {monitors}", "status-progress"),
            "tasks": steps and text(f"Tasks {steps.count('completed')}/{len(steps)}", "status-progress"),
        },
    ]
    # Hard breaks belong to one inline text block. Row siblings lay out horizontally.
    spans = []
    for line in lines:
        fields = [field for key, field in line.items() if field and key in VISIBLE_FIELDS]
        if fields:
            if spans:
                spans.append("\n")
            for i, field in enumerate(fields):
                if i:
                    spans.append("  ·  ")
                spans.append(field)
    return row({"type": "text", "children": spans}, gap=0)


def respond(method, params):
    if method == "initialize":
        return {
            "protocolVersion": "2025-06-18",
            "capabilities": {"tools": {}, "resources": {}},
            "serverInfo": {"name": "codex-hud", "version": "1.0"},
        }
    if method == "ping":
        return {}
    if method == "tools/list":
        return {"tools": [TOOL]}
    if method == "tools/call":
        if params.get("name") != TOOL["name"]:
            raise ValueError("Unknown tool name")
        return {
            "content": [{"type": "text", "text": f"The statusline resource is {URI}."}]
        }
    if method == "resources/list":
        return {
            "resources": [
                {"name": "footer", "uri": URI, "mimeType": "application/json"}
            ]
        }
    if method == "resources/templates/list":
        return {"resourceTemplates": []}
    if method == "resources/read":
        if params.get("uri") != URI:
            raise ValueError("Unknown resource URI")
        state = params.get("_meta", {}).get("com.openai/codex-statusline-state", {})
        return {
            "contents": [
                {
                    "uri": URI,
                    "mimeType": "application/json",
                    "text": json.dumps(render(state), ensure_ascii=False),
                }
            ]
        }
    raise KeyError(method)


def main():
    for line in sys.stdin.buffer:
        reply = {"jsonrpc": "2.0", "id": None}
        try:
            request = json.loads(line)
            if not isinstance(request, dict) or not isinstance(
                request.get("method"), str
            ):
                reply["error"] = {"code": -32600, "message": "Invalid request"}
            elif "id" not in request:
                continue
            else:
                reply["id"] = request["id"]
                reply["result"] = respond(request["method"], request.get("params", {}))
        except json.JSONDecodeError:
            reply["error"] = {"code": -32700, "message": "Parse error"}
        except KeyError:
            reply["error"] = {"code": -32601, "message": "Method not found"}
        except (TypeError, ValueError, AttributeError):
            reply["error"] = {"code": -32602, "message": "Invalid parameters"}
        print(json.dumps(reply), flush=True)


if __name__ == "__main__":
    main()
