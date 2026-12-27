"""Read-only activity counts for the displayed Codex thread."""

import fcntl
import inspect
import json
import os
from pathlib import Path
import threading
import time

from local_state import label


class ActivityClient:
    def __init__(self):
        home = Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex")
        self.socket = home / "app-server-control/app-server-control.sock"
        self.ws = None
        self.sequence = 0
        self.retry_at = 0

    def request(self, method, params, deadline):
        self.sequence += 1
        self.ws.send(json.dumps({"id": self.sequence, "method": method, "params": params}))
        while time.monotonic() < deadline:
            message = json.loads(self.ws.recv(timeout=max(0, deadline - time.monotonic())))
            if message.get("id") == self.sequence:
                return message.get("result")
        raise TimeoutError(method)

    def records(self, method, params):
        if time.monotonic() < self.retry_at:
            return None
        try:
            if self.ws is None:
                from websockets.sync.client import connect, unix_connect
                # unix_connect forwards its kwargs to connect. Older sync clients
                # have no automatic pings and reject the ping_interval option.
                options = {"open_timeout": 0.5, "close_timeout": 0.1}
                if "ping_interval" in inspect.signature(connect).parameters:
                    options["ping_interval"] = None
                self.ws = unix_connect(str(self.socket), **options)
                hello = self.request("initialize", {
                    "clientInfo": {"name": "codex-hud", "version": "1"},
                    "capabilities": {"experimentalApi": True},
                }, time.monotonic() + 0.5)
                if hello is None:
                    raise ValueError("App Server refused initialization")
                self.ws.send(json.dumps({"method": "initialized"}))
            records = []
            params = {**params, "limit": 100}
            deadline = time.monotonic() + 0.8
            while True:
                page = self.request(method, params, deadline)
                if page is None:
                    return None
                records.extend(page["data"])
                cursor = page.get("nextCursor")
                if not cursor:
                    return records
                params["cursor"] = cursor
        except Exception:
            # An unavailable daemon or unsupported transport must not break the footer.
            self.retry_at = time.monotonic() + 5
            if self.ws is not None:
                self.ws.close()
                self.ws = None
            return None

    def shells(self, thread_id):
        records = self.records("thread/backgroundTerminals/list", {"threadId": thread_id})
        return len(records) if records is not None else None

    def agents(self, thread_id):
        children = self.records("thread/list", {
            "parentThreadId": thread_id,
            "sourceKinds": ["subAgentThreadSpawn"],
            "modelProviders": [],
            "useStateDbOnly": True,
        })
        names = []
        for child in children or ():
            if child["status"]["type"] != "active":
                continue
            source = child.get("source")
            subagent = source.get("subAgent") if isinstance(source, dict) else None
            spawn = subagent.get("thread_spawn") or {} if isinstance(subagent, dict) else {}
            path = spawn.get("agent_path") or ""
            name = path.rsplit("/", 1)[-1] or child.get("agentNickname")
            names.append(label(name) or "agent")
        return tuple(names)


class ActivityCounts:
    def __init__(self, *, shells=False, monitors=False, agents=True):
        self.show_shells = shells
        self.show_monitors = monitors
        self.show_agents = agents
        self.client = ActivityClient()
        self.root = Path(os.environ.get("XDG_STATE_HOME") or Path.home() / ".local/state") / "codex-monitor"
        self.finished = set()
        self.condition = threading.Condition()
        self.worker = None
        self.target = self.pending = None
        self.value = (None, None, ())

    def monitors(self, thread_id, thread_name):
        count = 0
        directories = set(self.root.glob("*/state.json"))
        self.finished.intersection_update(directories)
        for path in directories - self.finished:
            try:
                state = json.loads(path.read_bytes())
                if state["status"] == "starting":
                    continue
                if state["status"] != "watching":
                    self.finished.add(path)
                    continue
                if state["thread"] not in (thread_id, thread_name):
                    continue
                # The worker holds the exclusive lock for the lifetime of the monitor.
                with (path.parent / "lock").open("rb") as lock:
                    try:
                        fcntl.flock(lock, fcntl.LOCK_SH | fcntl.LOCK_NB)
                    except BlockingIOError:
                        count += 1
            except (OSError, ValueError, KeyError, TypeError):
                continue
        return count

    def get(self, thread_id, thread_name=None):
        if not thread_id or not (self.show_shells or self.show_monitors or self.show_agents):
            return None, None, ()
        key = thread_id, thread_name
        with self.condition:
            if self.target != key:
                self.value = (None, None, ())
            self.target = self.pending = key
            if self.worker is None:
                self.worker = threading.Thread(target=self.refresh, daemon=True)
                self.worker.start()
            self.condition.notify()
            return self.value

    def refresh(self):
        while True:
            with self.condition:
                self.condition.wait_for(lambda: self.pending is not None)
                key = self.pending
                self.pending = None
            shells = self.client.shells(key[0]) if self.show_shells else None
            agents = self.client.agents(key[0]) if self.show_agents else ()
            try:
                monitors = self.monitors(*key) if self.show_monitors else None
            except OSError:
                monitors = None
            with self.condition:
                if self.target == key:
                    self.value = shells, monitors, agents
