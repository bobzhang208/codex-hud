"""Read display metadata only, in the background, for the selected Codex thread."""
import json
import os
from pathlib import Path
import re
import sqlite3
import subprocess
import threading
import time

HOME_DIR = Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex").resolve()
UUID = re.compile(r"[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}")
MAX_LINE = 2 * 1024 * 1024


def label(value, limit=32):
    return "".join(c for c in value if c.isprintable()).strip()[:limit] if isinstance(value, str) else ""


def usage_pair(usage):
    if isinstance(usage, dict):
        pair = usage.get("input_tokens"), usage.get("output_tokens")
        if all(type(n) is int and n >= 0 for n in pair):
            return pair
    return None


def find_log(thread_id):
    roots = [HOME_DIR / "sessions", HOME_DIR / "archived_sessions"]
    db = HOME_DIR / "state_5.sqlite"
    if db.is_file():
        try:
            conn = sqlite3.connect(db.as_uri() + "?mode=ro", uri=True, timeout=0.05)
            try:
                hit = conn.execute("SELECT rollout_path FROM threads WHERE id=?", (thread_id,)).fetchone()
            finally:
                conn.close()
            if hit and hit[0]:
                path = Path(hit[0]).resolve()
                if any(path.is_relative_to(root.resolve()) for root in roots) and path.is_file():
                    return path
        except (OSError, sqlite3.Error):
            pass
    pattern = f"rollout-*-{thread_id}.jsonl"
    for path in (*roots[0].glob("*/*/*/" + pattern), *roots[1].glob(pattern)):
        if not path.is_symlink() and path.is_file():
            return path
    return None


def branch_at(cwd):
    if not cwd or not os.path.isabs(cwd):
        return ""
    try:
        for args in (["symbolic-ref", "--quiet", "--short", "HEAD"], ["rev-parse", "--short", "--verify", "HEAD"]):
            result = subprocess.run(["git", "-C", cwd, *args], capture_output=True,
                                    timeout=0.35, env={**os.environ, "GIT_OPTIONAL_LOCKS": "0",
                                                      "GIT_NO_LAZY_FETCH": "1"})
            if not result.returncode:
                return label(result.stdout.decode(errors="replace"))
    except (OSError, subprocess.TimeoutExpired):
        pass
    return ""


class Session:
    def __init__(self, thread_id):
        self.id = thread_id
        self.path = None
        self.retry = 0
        self.identity = None
        self.offset = 0
        self.skipping = False
        self.verified = False
        self.calls = {}
        self.plan = ()
        self.data = {}
        self.reported_usage = None

    def set_plan(self, steps):
        if isinstance(steps, list):
            self.plan = tuple(s["status"] for s in steps if isinstance(s, dict) and isinstance(s.get("status"), str))

    def apply(self, record):
        kind, p = record.get("type"), record.get("payload")
        if not isinstance(p, dict):
            return
        event = p.get("type")
        if kind == "turn_context":
            self.data.update(model=p.get("model"), effort=p.get("effort"))
        elif kind == "response_item":
            call = p.get("call_id")
            if event in ("function_call", "custom_tool_call") and call:
                name = label(p.get("name"))
                self.calls[call] = name or "tool"
                if name.split(".")[-1] == "update_plan":
                    try:
                        args = json.loads(p.get("arguments") or "{}")
                        if isinstance(args, dict):
                            self.set_plan(args.get("plan"))
                    except (TypeError, ValueError):
                        pass
            elif event in ("function_call_output", "custom_tool_call_output"):
                self.calls.pop(call, None)
        elif kind == "event_msg" and p.get("thread_id") in (None, self.id):
            if event in ("task_started", "task_complete", "turn_aborted"):
                self.calls.clear()
                self.data["run"] = {"task_started": "working", "task_complete": "ready",
                                    "turn_aborted": "interrupted"}[event]
                if event == "task_started":
                    self.plan = ()
                    self.data["turn_usage"] = (0, 0)
            elif event in ("plan_update", "plan_updated"):
                self.set_plan(p.get("plan"))
            elif event == "token_count":
                info = p.get("info") or {}
                if info:
                    total = usage_pair(info.get("total_token_usage"))
                    if total is not None:
                        previous = self.reported_usage
                        self.reported_usage = total
                        if self.data.get("run") == "working":
                            if previous is not None and all(a >= b for a, b in zip(total, previous)):
                                delta = tuple(a - b for a, b in zip(total, previous))
                            else:
                                # A resumed log may start with pre-existing thread usage.
                                delta = usage_pair(info.get("last_token_usage"))
                            if delta is not None:
                                self.data["turn_usage"] = tuple(
                                    a + b for a, b in zip(self.data["turn_usage"], delta)
                                )
                    self.data.update(
                        last=(info.get("last_token_usage") or {}).get("total_tokens"),
                        window=info.get("model_context_window"),
                    )
                limits = p.get("rate_limits") or {}
                if limits.get("limit_id") in (None, "codex") and limits:
                    self.data["limits"] = limits
            elif event in ("item_started", "item_completed"):
                item = p.get("item") or {}
                if (event == "item_completed" and item.get("type") == "AgentMessage"
                        and item.get("phase") in (None, "final_answer")):
                    self.data.pop("reply_tps", None)
                    count = p.get("content_token_count")
                    start = p.get("started_at_ms")
                    end = p.get("completed_at_ms")
                    if (
                        all(type(value) is int for value in (count, start, end))
                        and count > 0 and end > start
                    ):
                        self.data["reply_tps"] = count * 1000 / (end - start)

    def refresh(self):
        if not self.path and time.monotonic() >= self.retry:
            self.retry = time.monotonic() + 10
            self.path = find_log(self.id)
        if not self.path:
            return {}
        try:
            stream = self.path.open("rb")
        except FileNotFoundError:
            self.__init__(self.id)
            return {}
        with stream:
            stat = os.fstat(stream.fileno())
            identity = (stat.st_dev, stat.st_ino)
            if self.identity and (identity != self.identity or stat.st_size < self.offset):
                self.__init__(self.id)
                return {}
            self.identity = identity
            stream.seek(self.offset)
            deadline = time.monotonic() + 0.18
            while time.monotonic() < deadline:
                start = stream.tell()
                raw = stream.readline(MAX_LINE)
                if not raw:
                    break
                if not raw.endswith(b"\n"):
                    if len(raw) < MAX_LINE:
                        break  # Writer has not finished this event. Retry from its start.
                    self.skipping = True
                elif self.skipping:
                    self.skipping = False
                else:
                    try:
                        item = json.loads(raw)
                        if start == 0 and item.get("type") == "session_meta":
                            self.verified = item["payload"].get("id") == self.id
                        if self.verified:
                            self.apply(item)
                    except (ValueError, KeyError, AttributeError, TypeError, RecursionError):
                        pass
                self.offset = stream.tell()
            if not self.verified or self.offset < stat.st_size:
                return {}
        return dict(self.data, tools=tuple(self.calls.values()), plan=self.plan)


class LocalState:
    """Reads never wait on Git, disk I/O or a busy log database."""
    def __init__(self):
        self.condition = threading.Condition()
        self.target = None
        self.value = {}
        self.worker = None

    def get(self, thread_id, cwd):
        key = (thread_id, cwd)
        with self.condition:
            if self.target != key:
                self.target = key
                self.value = {}
                self.condition.notify()
            if self.worker is None:
                self.worker = threading.Thread(target=self.run, daemon=True)
                self.worker.start()
            return self.value

    def run(self):
        previous = None
        while True:
            with self.condition:
                key = self.target
            if previous != key:
                thread_id, cwd = key
                session = Session(thread_id) if UUID.fullmatch(thread_id) else None
                branch, next_git = "", 0
                previous = key
            try:
                if time.monotonic() >= next_git:
                    branch = branch_at(cwd)
                    next_git = time.monotonic() + 3
                value = session.refresh() if session else {}
            except (OSError, RuntimeError, ValueError):
                value = {}
            with self.condition:
                if self.target == key:
                    self.value = dict(value, branch=branch)
                    self.condition.wait(timeout=0.75)
