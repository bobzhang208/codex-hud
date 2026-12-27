"""Exercise the installed websockets client against a temporary local server."""

import json
from pathlib import Path
import tempfile
import threading
import unittest

from websockets.sync.server import unix_serve

from activity_counts import ActivityClient


class ActivityClientTest(unittest.TestCase):
    def test_shell_count_refreshes_on_one_connection(self):
        def serve(ws):
            terminals = iter(([{"id": "shell"}], []))
            for message in ws:
                request = json.loads(message)
                if request["method"] == "initialize":
                    result = {}
                elif request["method"] == "initialized":
                    continue
                elif request["method"] == "thread/backgroundTerminals/list":
                    result = {"data": next(terminals)}
                else:
                    return
                ws.send(json.dumps({"id": request["id"], "result": result}))

        client = ActivityClient()
        with tempfile.TemporaryDirectory() as tmp:
            client.socket = Path(tmp) / "test.sock"
            with unix_serve(serve, str(client.socket)) as server:
                thread = threading.Thread(target=server.serve_forever, daemon=True)
                thread.start()
                try:
                    self.assertEqual(client.shells("test"), 1)
                    self.assertEqual(client.shells("test"), 0)
                finally:
                    if client.ws is not None:
                        client.ws.close()
                    server.shutdown()
                    thread.join(timeout=2)
