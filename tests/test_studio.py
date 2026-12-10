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

        # Also test direct start_scene ("Test Here") jump
        scenes_keys = list((ex["data"].get("scenes") or {}).keys())
        if len(scenes_keys) >= 2:
            st_j, sim_j = self._post("/api/sim/start", {"data": ex["data"], "start_scene": scenes_keys[1]})
            self.assertEqual(st_j, 200)
            self.assertEqual(sim_j["view"]["scene_id"], scenes_keys[1])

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
                    "options": [{
                        "text": [{"default": True, "value": "Fail"}],
                        "logic": [{
                            "default": True,
                            "ending": "Boom *word*",
                            "ending_id": "e1",
                            "sticker": "assets/bot_avatar.png",
                            "secret": {"words": ["word"], "flag": "mx_test", "resolved_text": "Boom fixed."},
                        }],
                    }],
                }
            },
        }
        _, sim = self._post("/api/sim/start", {"data": mini})
        _, step = self._post("/api/sim/choose", {"session_id": sim["session_id"], "scene_id": "s1", "option_index": 0})
        self.assertEqual(step["sticker"], "assets/bot_avatar.png")
        _, sec_hit = self._post("/api/sim/secret", {"session_id": sim["session_id"], "text": "WORD", "ending_id": "e1"})
        self.assertTrue(sec_hit["secret_matched"])
        self.assertEqual(sec_hit["ending_text"], "Boom fixed.")
        self.assertTrue(sec_hit["meta"]["mx_test"])

    def test_studio_meta_subgroups_layout_and_flag_hiding(self) -> None:
        import shutil
        import subprocess
        import tempfile
        from unittest.mock import patch

        st_missing, missing_meta = self._get("/api/quest-meta/__nonexistent_test__")
        self.assertEqual(st_missing, 200)
        self.assertFalse(missing_meta["exists"])
        self.assertEqual(missing_meta["meta"], {})

        with tempfile.TemporaryDirectory() as tmpdir:
            tmp_meta_dir = Path(tmpdir) / "studio_meta"
            with patch.object(studio, "STUDIO_META_DIR", tmp_meta_dir):
                sample_meta = {
                    "subgroups": [
                        {"id": "sg_1", "chapterId": "ch1", "title": "Route A", "scenes": ["start", "hallway"]},
                    ],
                    "hiddenInfluenceFrom": {"start": True},
                    "unknown_junk": "ignored",
                }
                st_post, post_res = self._post("/api/quest-meta/tmp_quest", {"meta": sample_meta})
                self.assertEqual(st_post, 200)
                self.assertTrue(post_res["ok"])
                self.assertNotIn("unknown_junk", post_res["meta"])

                st_get, get_res = self._get("/api/quest-meta/tmp_quest")
                self.assertEqual(st_get, 200)
                self.assertTrue(get_res["exists"])
                self.assertEqual(get_res["meta"]["subgroups"][0]["title"], "Route A")
                self.assertEqual(get_res["meta"]["hiddenInfluenceFrom"], {"start": True})

        if not shutil.which("node"):
            self.skipTest("node is not installed")

        fpmi_path = ROOT / "quests" / "fpmi_stipendia.json"
        meta_path = ROOT / "studio_meta" / "fpmi_stipendia.json"
        target_quest = fpmi_path if fpmi_path.exists() else (ROOT / "quests" / "example_quest.json.example")
        target_meta = meta_path if (fpmi_path.exists() and meta_path.exists()) else None

        node_script = r"""
const fs = require('fs');
const vm = require('vm');
const appCode = fs.readFileSync(process.argv[1], 'utf8');
const questRaw = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const metaRaw = process.argv[3] ? JSON.parse(fs.readFileSync(process.argv[3], 'utf8')) : null;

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
const proj = api.importQuestJson('testq', questRaw);
const defaultHiddenKeys = Object.keys(proj.hiddenInfluenceFrom || {});

if (metaRaw) {
  proj.subgroups = metaRaw.subgroups || [];
  proj.hiddenInfluenceFrom = metaRaw.hiddenInfluenceFrom || {};
  proj.layout = {};
  api.autoLayoutProject(proj);
}

api.state.project = proj;
const infAll = api.getFlagInfluenceEdges();
const compiled = api.compileToEngineJson(proj);

// Assert zero node bounding-box overlaps
const allIds = [...Object.keys(proj.scenes), ...Object.keys(proj.endings)];
const boxes = allIds.map((id) => {
  const pos = proj.layout[id];
  const h = api.estimateNodeHeight(proj, id);
  return { id, x1: pos.x, y1: pos.y, x2: pos.x + 245, y2: pos.y + h };
});
let nodeOverlaps = [];
for (let i = 0; i < boxes.length; i++) {
  for (let j = i + 1; j < boxes.length; j++) {
    const a = boxes[i], b = boxes[j];
    if (a.x1 < b.x2 && a.x2 > b.x1 && a.y1 < b.y2 && a.y2 > b.y1) {
      nodeOverlaps.push([a.id, b.id]);
    }
  }
}

// Assert zero subgroup bounding-box overlaps
const sgBoxes = [];
(proj.chapters || []).forEach((ch) => {
  const chSgs = (proj.subgroups || []).filter((sg) => sg.chapterId === ch.id);
  const chScenes = (ch.scenes || []).filter((s) => proj.scenes[s]);
  const chEndings = Object.keys(proj.endings).filter((e) => proj.endings[e].chapterId === ch.id);
  const { endingsBySg } = api.partitionChapterEndingsBySubgroup(proj, ch, chSgs, chScenes, chEndings);
  chSgs.forEach((sg) => {
    const ids = [...(sg.scenes || []), ...(endingsBySg[sg.id] || [])].filter((id) => proj.layout[id]);
    if (!ids.length) return;
    let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
    ids.forEach((id) => {
      const p = proj.layout[id];
      x1 = Math.min(x1, p.x); y1 = Math.min(y1, p.y);
      x2 = Math.max(x2, p.x + 245); y2 = Math.max(y2, p.y + api.estimateNodeHeight(proj, id));
    });
    sgBoxes.push({ id: sg.id, x1: x1 - 16, y1: y1 - 32, x2: x2 + 16, y2: y2 + 16 });
  });
});
let sgOverlaps = [];
for (let i = 0; i < sgBoxes.length; i++) {
  for (let j = i + 1; j < sgBoxes.length; j++) {
    const a = sgBoxes[i], b = sgBoxes[j];
    if (a.x1 < b.x2 && a.x2 > b.x1 && a.y1 < b.y2 && a.y2 > b.y1) {
      sgOverlaps.push([a.id, b.id]);
    }
  }
}

// Check HTML export/import preserves subgroups & hiddenInfluenceFrom
api.exportUmlHtml();
const reimp = api.importUmlHtml(exportedHtml, 'reimp');

process.stdout.write(JSON.stringify({
  defaultHiddenKeys,
  compiledKeys: Object.keys(compiled).sort(),
  nodeCount: allIds.length,
  nodeOverlaps,
  sgCount: sgBoxes.length,
  sgOverlaps,
  infCount: infAll.length,
  hiddenInfCount: infAll.filter((e) => e.hidden).length,
  maxVarsInBundle: Math.max(0, ...infAll.map((e) => (e.vars || []).length)),
  reimpSubgroups: (reimp.subgroups || []).length,
  reimpHiddenKeys: Object.keys(reimp.hiddenInfluenceFrom || {}),
  p0SecretFlag: compiled.scenes && compiled.scenes.P0_1c && compiled.scenes.P0_1c.options[2].logic[0].secret && compiled.scenes.P0_1c.options[2].logic[0].secret.flag,
  hasMatrixInf: infAll.some((e) => e.to === 'P6_1' && (e.vars || []).includes('mx_reboot')),
}));
"""
        proc = subprocess.run(
            ["node", "-e", node_script, str(ROOT / "studio" / "app.js"), str(target_quest), str(target_meta or "")],
            capture_output=True,
            text=True,
            timeout=15,
        )
        if proc.returncode != 0:
            self.fail(f"Node error:\n{proc.stderr}")
        out = json.loads(proc.stdout)
        self.assertGreaterEqual(len(out["defaultHiddenKeys"]), 1)
        self.assertEqual(out["compiledKeys"], ["chapters", "initial_message", "initial_state", "name", "scenes"])
        self.assertEqual(out["nodeOverlaps"], [], msg=f"Overlapping nodes: {out['nodeOverlaps'][:5]}")
        self.assertEqual(out["sgOverlaps"], [], msg=f"Overlapping subgroups: {out['sgOverlaps'][:5]}")
        if target_meta:
            self.assertEqual(out["defaultHiddenKeys"], ["P0_0"])
            self.assertEqual(out["sgCount"], 23)
            self.assertEqual(out["reimpSubgroups"], 23)
            self.assertEqual(out["reimpHiddenKeys"], ["P0_0"])
            self.assertGreater(out["hiddenInfCount"], 0)
            self.assertGreaterEqual(out["maxVarsInBundle"], 2)
            self.assertEqual(out["p0SecretFlag"], "mx_reboot")
            self.assertTrue(out["hasMatrixInf"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
