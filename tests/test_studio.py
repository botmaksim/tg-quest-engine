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

    def test_js_roundtrip_quest_json_and_html_uml(self) -> None:
        import shutil
        import subprocess

        if not shutil.which("node"):
            self.skipTest("node is not installed")

        qfile = ROOT / "quests" / "quest.json"
        if not qfile.exists():
            qfile = ROOT / "quests" / "example_quest.json.example"
        raw_data = json.loads(qfile.read_text(encoding="utf-8"))

        node_script = r"""
const fs = require('fs');
const vm = require('vm');
const appCode = fs.readFileSync(process.argv[1], 'utf8');
const questRaw = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));

const noop = () => {};
const makeEl = (depth = 0) => ({
  style: {}, classList: { toggle: noop, add: noop, remove: noop, contains: () => false },
  dataset: {},
  children: depth < 1 ? [0, 1, 2, 3, 4].map(() => makeEl(depth + 1)) : [],
  addEventListener: noop, appendChild: noop, click: noop,
  querySelector: () => makeEl(depth + 1), querySelectorAll: () => depth < 1 ? [0, 1, 2, 3].map(() => makeEl(depth + 1)) : [],
  setAttribute: noop,
});
let exportedHtml = '';
const ctx = {
  console, Math, JSON, Number, String, Boolean, Array, Object, Set, Map, RegExp, Date, Error, parseInt, parseFloat, encodeURIComponent,
  URL: { createObjectURL: (b) => { exportedHtml = b._content || ''; return 'blob:1'; }, revokeObjectURL: noop },
  Blob: class { constructor(parts) { this._content = parts.join(''); } },
  CSS: { escape: (s) => s },
  localStorage: { getItem: () => null, setItem: noop },
  fetch: async () => ({ ok: true, json: async () => ({ quests: [] }) }),
  DOMParser: class {
    parseFromString(html) {
      const m = html.match(/<script id="quest-uml-data" type="application\/json">([\s\S]*?)<\/script>/i);
      return {
        getElementById: (id) => (id === 'quest-uml-data' && m ? { textContent: m[1].replace(/<\\\/script/gi, '</script') } : null),
        querySelectorAll: () => [],
      };
    }
  },
  document: {
    getElementById: () => makeEl(),
    createElement: () => makeEl(),
    createElementNS: () => makeEl(),
    querySelector: () => makeEl(),
    activeElement: { tagName: '' },
  },
  addEventListener: noop,
  setTimeout: noop,
};
ctx.window = ctx;
vm.runInNewContext(appCode, ctx);

const api = ctx.__QUEST_STUDIO_TEST__;
const proj = api.importQuestJson('quest', questRaw);
const compiled = api.compileToEngineJson(proj);

api.state.project = proj;
api.exportUmlHtml();
const reimported = api.importUmlHtml(exportedHtml, 'quest_uml');
const recompiled = api.compileToEngineJson(reimported);

process.stdout.write(JSON.stringify({
  compiled,
  recompiled,
  origLayoutCount: Object.keys(proj.layout).length,
  reLayoutCount: Object.keys(reimported.layout).length,
}));
"""
        proc = subprocess.run(
            ["node", "-e", node_script, str(ROOT / "studio" / "app.js"), str(qfile)],
            capture_output=True,
            text=True,
            timeout=10,
        )
        if proc.returncode != 0:
            self.fail(f"Node error:\n{proc.stderr}")
        out = json.loads(proc.stdout)
        diag1 = studio.validate_quest_payload(out["compiled"])
        diag2 = studio.validate_quest_payload(out["recompiled"])
        self.assertTrue(diag1["ok"], msg=diag1)
        self.assertTrue(diag2["ok"], msg=diag2)
        self.assertEqual(diag1["endings_count"], diag2["endings_count"])
        self.assertEqual(out["origLayoutCount"], out["reLayoutCount"])

        if qfile.name == "quest.json":
            self.assertEqual(diag1["scenes_count"], 20)
            self.assertEqual(diag1["endings_count"], 36)
            self.assertEqual(diag1["chapters_count"], 3)
            self.assertIn("transition_text", out["compiled"]["scenes"]["scene_3_2"]["options"][2]["logic"][0])
            self.assertTrue(out["compiled"]["scenes"]["epilogue"]["is_ending"])
            self.assertTrue(out["compiled"]["scenes"]["epilogue"]["is_victory"])
            self.assertEqual(out["compiled"]["chapters"][1]["start_scene"], "scene_4_choice")

    def test_stickers_catalog_preview_and_sim_sticker(self) -> None:
        from urllib.error import HTTPError

        st, cat = self._get("/api/stickers/catalog")
        self.assertEqual(st, 200)
        self.assertTrue(cat["ok"])
        self.assertIsInstance(cat["packs"], list)

        with _OPENER.open(f"http://127.0.0.1:{self.port}/api/sticker-preview?ref=assets/bot_avatar.png") as resp:
            self.assertEqual(resp.status, 200)
            self.assertTrue(len(resp.read()) > 1000)

        with self.assertRaises(HTTPError) as err_ctx:
            _OPENER.open(f"http://127.0.0.1:{self.port}/api/sticker-preview?ref=../README.md")
        self.assertIn(err_ctx.exception.code, (400, 404))

        mini = {
            "name": "Sticker Sim",
            "initial_state": {"scene": "s1"},
            "scenes": {
                "s1": {
                    "text": [{"default": True, "value": "Pick"}],
                    "options": [{"text": [{"default": True, "value": "Fail"}], "logic": [{"default": True, "ending": "Boom", "ending_id": "e1", "sticker": "assets/bot_avatar.png"}]}],
                }
            },
        }
        _, sim = self._post("/api/sim/start", {"data": mini})
        _, step = self._post("/api/sim/choose", {"session_id": sim["session_id"], "scene_id": "s1", "option_index": 0})
        self.assertEqual(step["sticker"], "assets/bot_avatar.png")


if __name__ == "__main__":
    unittest.main(verbosity=2)
