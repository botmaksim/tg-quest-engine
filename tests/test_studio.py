import json
import os
import sys
import threading
import unittest
from http.server import ThreadingHTTPServer
from pathlib import Path
from urllib.request import ProxyHandler, Request, build_opener

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import studio  # noqa: E402

_OPENER = build_opener(ProxyHandler({}))


class StudioTestSuite(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), studio.StudioHandler)
        cls.port = cls.server.server_address[1]
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls) -> None:
        cls.server.shutdown()
        cls.server.server_close()

    def _get(self, path: str):
        with _OPENER.open(f"http://127.0.0.1:{self.port}{path}") as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))

    def _post(self, path: str, body: dict):
        req = Request(
            f"http://127.0.0.1:{self.port}{path}",
            data=json.dumps(body).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with _OPENER.open(req) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))

    def test_validate_quest_json_and_api_roundtrip(self) -> None:
        st, qlist = self._get("/api/quests")
        self.assertEqual(st, 200)
        for q in qlist["quests"]:
            self.assertNotIn("error", q)
        ids = {q["id"] for q in qlist["quests"]}
        self.assertIn("__example__", ids)

        st2, ex = self._get("/api/quest/__example__")
        self.assertEqual(st2, 200)
        st3, diag = self._post("/api/validate", {"data": ex["data"]})
        self.assertEqual(st3, 200)
        self.assertTrue(diag["ok"])
        self.assertGreaterEqual(diag["endings_count"], 1)

    def test_validate_catches_bad_python_and_missing_target(self) -> None:
        bad = {
            "name": "Bad",
            "scenes": {
                "s1": {
                    "text": [{"default": True, "value": "hi"}],
                    "options": [
                        {
                            "text": [{"default": True, "value": "go"}],
                            "actions": ["state['x' = 1"],
                            "logic": [{"condition": "state['x' == 1", "next": "missing_scene"}],
                        }
                    ],
                }
            },
        }
        diag = studio.validate_quest_payload(bad)
        self.assertFalse(diag["ok"])
        self.assertGreaterEqual(len(diag["errors"]), 3)

    def test_live_simulator_flow(self) -> None:
        _, ex = self._get("/api/quest/__example__")
        st, sim = self._post("/api/sim/start", {"data": ex["data"]})
        self.assertEqual(st, 200)
        sid = sim["session_id"]
        self.assertIn("view", sim)
        first_scene = sim["view"]["scene_id"]
        st2, step = self._post("/api/sim/choose", {"session_id": sid, "scene_id": first_scene, "option_index": 0})
        self.assertEqual(st2, 200)
        self.assertIn("state", step)

        with _OPENER.open(f"http://127.0.0.1:{self.port}/api/media?path=assets/bot_avatar.png") as resp:
            self.assertEqual(resp.status, 200)
            self.assertTrue(len(resp.read()) > 1000)


if __name__ == "__main__":
    unittest.main(verbosity=2)
