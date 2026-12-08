#!/usr/bin/env python3
"""
Local Quest Studio server for tg-quest-engine.
Serves the dual visual authoring tools (Architect UML Sketcher + Logic Studio JSON Compiler)
and provides live validation, quests/*.json I/O, and QuestEngine playthrough simulation.
"""

from __future__ import annotations

import argparse
import copy
import json
import mimetypes
import os
import re
import tempfile
import threading
import uuid
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, unquote, urlparse

from quest_engine import (
    QuestDefinition,
    QuestEngine,
    build_chapter_index,
    collect_quest_endings,
)

BASE_DIR = Path(__file__).resolve().parent
STUDIO_DIR = BASE_DIR / "studio"
QUESTS_DIR = BASE_DIR / os.getenv("QUESTS_DIR", "quests")

SAFE_ID_RE = re.compile(r"^[a-zA-Z0-9_-]{1,64}$")


def validate_quest_payload(data: dict[str, Any]) -> dict[str, Any]:
    """Validate a quest JSON dict against tg-quest-engine rules and return diagnostics."""
    errors: list[str] = []
    warnings: list[str] = []

    if not isinstance(data, dict):
        return {"ok": False, "errors": ["JSON root must be an object."], "warnings": [], "endings_count": 0, "chapters_count": 0, "scenes_count": 0}

    scenes = data.get("scenes")
    if not isinstance(scenes, dict) or not scenes:
        errors.append("Field 'scenes' must be a non-empty object.")
        scenes = {}

    chapters, scene_to_chapter = build_chapter_index(data)
    if not chapters:
        warnings.append("No chapters defined — the engine will create a default chapter.")
    else:
        for ch in chapters:
            start_sc = ch.get("start_scene")
            if start_sc and start_sc not in scenes:
                errors.append(f"Chapter '{ch.get('id')}': start_scene '{start_sc}' not found in scenes.")

    for sid, sc in scenes.items():
        if not isinstance(sc, dict):
            errors.append(f"Scene '{sid}' must be an object.")
            continue
        if not sc.get("text"):
            warnings.append(f"Scene '{sid}' has empty text.")
        for oi, opt in enumerate(sc.get("options") or []):
            for li, rule in enumerate(opt.get("logic") or []):
                nxt = rule.get("next")
                if nxt and nxt not in scenes:
                    errors.append(f"Scene '{sid}', option {oi + 1}, rule {li + 1}: target scene '{nxt}' does not exist.")
                if not nxt and "ending" not in rule:
                    errors.append(f"Scene '{sid}', option {oi + 1}, rule {li + 1}: missing both 'next' and 'ending'.")
                if "condition" in rule:
                    cond = str(rule["condition"]).strip()
                    if cond:
                        try:
                            compile(cond, "<condition>", "eval")
                        except SyntaxError as exc:
                            errors.append(f"Syntax error in condition ({sid}, option {oi + 1}): {exc.msg}")
            for ai, act in enumerate(opt.get("actions") or []):
                try:
                    compile(str(act), "<action>", "exec")
                except SyntaxError as exc:
                    errors.append(f"Syntax error in action ({sid}, option {oi + 1}, #{ai + 1}): {exc.msg}")
            for li, rule in enumerate(opt.get("logic") or []):
                for ai, act in enumerate(rule.get("actions") or []):
                    try:
                        compile(str(act), "<logic_action>", "exec")
                    except SyntaxError as exc:
                        errors.append(f"Syntax error in logic.actions ({sid}, option {oi + 1}, #{ai + 1}): {exc.msg}")

        if sid not in scene_to_chapter and chapters:
            warnings.append(f"Scene '{sid}' is not assigned to any chapter.")

    catalog = collect_quest_endings(data)
    return {
        "ok": len(errors) == 0,
        "errors": errors,
        "warnings": warnings,
        "endings_count": len(catalog),
        "chapters_count": len(chapters),
        "scenes_count": len(scenes),
        "endings": list(catalog.values()),
    }


class SimSessionManager:
    """In-memory manager of temporary QuestEngine instances for live Studio playtesting."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._sessions: dict[str, dict[str, Any]] = {}

    def create_session(self, quest_data: dict[str, Any], start_scene: str | None = None) -> dict[str, Any]:
        tmpdir = tempfile.TemporaryDirectory(prefix="quest_studio_sim_")
        qdir = Path(tmpdir.name) / "quests"
        qdir.mkdir(parents=True, exist_ok=True)
        clean_data = copy.deepcopy(quest_data)
        qpath = qdir / "sim.json"
        qpath.write_text(json.dumps(clean_data, ensure_ascii=False, indent=2), encoding="utf-8")

        engine = QuestEngine(quests_dir=str(qdir), db_path=str(Path(tmpdir.name) / "sim.db"))
        sid = uuid.uuid4().hex[:12]
        view = engine.start_quest(1, "sim", preserve_progress=False)
        if start_scene and start_scene in clean_data.get("scenes", {}):
            _, rec = engine._ensure_record(1, "sim")
            rec["current_scene"] = start_scene
            qdef = engine.quests["sim"]
            ch_id = qdef.scene_to_chapter.get(start_scene, {}).get("id")
            if ch_id:
                rec["current_chapter_id"] = ch_id
                if ch_id not in rec["unlocked_chapters"]:
                    rec["unlocked_chapters"].append(ch_id)
            engine._save_record(1, "sim", rec)
            view = engine.get_current_view(1, "sim")

        with self._lock:
            if len(self._sessions) > 32:
                oldest = next(iter(self._sessions))
                old = self._sessions.pop(oldest)
                old["engine"].close()
                old["tmpdir"].cleanup()
            self._sessions[sid] = {"engine": engine, "tmpdir": tmpdir}

        return {"session_id": sid, **self._serialize_state(engine, view)}

    def choose(self, session_id: str, scene_id: str, option_index: int) -> dict[str, Any]:
        with self._lock:
            entry = self._sessions.get(session_id)
        if not entry:
            raise KeyError("Simulator session not found. Please restart the test.")
        engine: QuestEngine = entry["engine"]
        res = engine.choose_option(1, scene_id, option_index, "sim")
        payload = self._serialize_state(engine, res.scene_view)
        payload.update(
            {
                "status": "ending" if res.ending_triggered else "scene",
                "ending_text": res.ending_text,
                "ending_id": res.ending_id,
                "image": res.image,
                "is_new_ending": res.ending_is_new,
                "chapter_changed": res.chapter_changed,
                "auto_rolled_back": bool(res.auto_rolled_back_to_chapter),
                "can_return_to_fail": res.can_return_to_fail,
            }
        )
        return payload

    def rollback(self, session_id: str, target: str) -> dict[str, Any]:
        with self._lock:
            entry = self._sessions.get(session_id)
        if not entry:
            raise KeyError("Simulator session not found. Please restart the test.")
        engine: QuestEngine = entry["engine"]
        if target == "fail":
            res = engine.rollback_to_fail(1, "sim")
        else:
            res = engine.rollback_to_chapter(1, target, "sim")
        if not res.success:
            raise ValueError(res.message)
        payload = self._serialize_state(engine, res.scene_view)
        payload["message"] = res.message
        return payload

    def _serialize_state(self, engine: QuestEngine, view: Any) -> dict[str, Any]:
        _, rec = engine._ensure_record(1, "sim")
        return {
            "view": {
                "scene_id": view.scene_id,
                "text": view.text,
                "options": [{"index": i, "label": lbl} for i, lbl in view.options],
                "chapter_id": view.chapter_id,
                "chapter_title": view.chapter_title,
                "can_return_to_fail": view.can_return_to_fail,
                "unlocked_endings": len(rec.get("unlocked_endings", [])),
                "total_endings": view.total_endings,
                "image": getattr(view, "image", None),
            },
            "state": rec.get("state", {}),
            "chapters": engine.get_chapters_overview(1, "sim"),
            "endings_overview": engine.get_endings_overview(1, "sim"),
        }


SIM_MANAGER = SimSessionManager()


class StudioHandler(BaseHTTPRequestHandler):
    server_version = "QuestStudio/1.0"

    def log_message(self, format: str, *args: Any) -> None:
        pass

    def _send_json(self, status: int, payload: Any) -> None:
        raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(raw)

    def _read_json(self) -> dict[str, Any]:
        length = int(self.headers.get("Content-Length", "0"))
        if length <= 0:
            return {}
        raw = self.rfile.read(length)
        return json.loads(raw.decode("utf-8"))

    def do_GET(self) -> None:
        parsed = urlparse(self.path)
        path = parsed.path

        if path == "/api/quests":
            QUESTS_DIR.mkdir(parents=True, exist_ok=True)
            items = []
            for p in sorted(QUESTS_DIR.glob("*.json")):
                try:
                    data = json.loads(p.read_text(encoding="utf-8"))
                    chapters, _ = build_chapter_index(data)
                    catalog = collect_quest_endings(data)
                    items.append(
                        {
                            "id": p.stem,
                            "name": str(data.get("name") or p.stem),
                            "chapters_count": len(chapters),
                            "scenes_count": len(data.get("scenes") or {}),
                            "endings_count": len(catalog),
                        }
                    )
                except Exception as exc:
                    items.append({"id": p.stem, "name": p.stem, "error": str(exc)})
            example_path = QUESTS_DIR / "example_quest.json.example"
            if example_path.exists():
                items.append({"id": "__example__", "name": "Example Quest (template)", "is_example": True})
            self._send_json(HTTPStatus.OK, {"quests": items})
            return

        if path.startswith("/api/quest/"):
            qid = unquote(path[len("/api/quest/") :])
            if qid == "__example__":
                target = QUESTS_DIR / "example_quest.json.example"
            elif SAFE_ID_RE.match(qid):
                target = QUESTS_DIR / f"{qid}.json"
            else:
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Invalid quest ID."})
                return
            if not target.exists():
                self._send_json(HTTPStatus.NOT_FOUND, {"error": f"File {target.name} not found."})
                return
            data = json.loads(target.read_text(encoding="utf-8"))
            self._send_json(HTTPStatus.OK, {"id": qid, "data": data})
            return

        if path == "/api/media":
            qs = parse_qs(parsed.query)
            rel_img = (qs.get("path") or [""])[0].lstrip("/")
            if not rel_img:
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Missing path"})
                return
            candidates = [(BASE_DIR / rel_img).resolve(), (QUESTS_DIR / rel_img).resolve()]
            allowed_roots = [str((BASE_DIR / "assets").resolve()), str(QUESTS_DIR.resolve())]
            target = next(
                (p for p in candidates if p.is_file() and any(str(p).startswith(r + os.sep) for r in allowed_roots)),
                None,
            )
            if not target:
                self._send_json(HTTPStatus.NOT_FOUND, {"error": "Image not found"})
                return
            ctype, _ = mimetypes.guess_type(str(target))
            content = target.read_bytes()
            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", ctype or "application/octet-stream")
            self.send_header("Content-Length", str(len(content)))
            self.end_headers()
            self.wfile.write(content)
            return

        # Serve static files from studio/
        rel = "index.html" if path in ("/", "/index.html") else path.lstrip("/")
        file_path = (STUDIO_DIR / rel).resolve()
        if not str(file_path).startswith(str(STUDIO_DIR.resolve())) or not file_path.is_file():
            self._send_json(HTTPStatus.NOT_FOUND, {"error": "Not found"})
            return
        ctype, _ = mimetypes.guess_type(str(file_path))
        content = file_path.read_bytes()
        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", f"{ctype or 'application/octet-stream'}; charset=utf-8")
        self.send_header("Content-Length", str(len(content)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(content)

    def do_POST(self) -> None:
        parsed = urlparse(self.path)
        path = parsed.path
        try:
            body = self._read_json()
        except Exception as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": f"JSON error: {exc}"})
            return

        if path == "/api/validate":
            res = validate_quest_payload(body.get("data", body))
            self._send_json(HTTPStatus.OK, res)
            return

        if path.startswith("/api/quest/"):
            qid = unquote(path[len("/api/quest/") :])
            if not SAFE_ID_RE.match(qid):
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Quest ID may contain only letters, digits, _ and -."})
                return
            data = body.get("data", body)
            diag = validate_quest_payload(data)
            QUESTS_DIR.mkdir(parents=True, exist_ok=True)
            target = QUESTS_DIR / f"{qid}.json"
            target.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
            self._send_json(HTTPStatus.OK, {"saved": str(target.relative_to(BASE_DIR)), "validation": diag})
            return

        if path == "/api/sim/start":
            try:
                res = SIM_MANAGER.create_session(body.get("data", {}), body.get("start_scene"))
                self._send_json(HTTPStatus.OK, res)
            except Exception as exc:
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
            return

        if path == "/api/sim/choose":
            try:
                res = SIM_MANAGER.choose(str(body.get("session_id", "")), str(body.get("scene_id", "")), int(body.get("option_index", 0)))
                self._send_json(HTTPStatus.OK, res)
            except Exception as exc:
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
            return

        if path == "/api/sim/rollback":
            try:
                res = SIM_MANAGER.rollback(str(body.get("session_id", "")), str(body.get("target", "fail")))
                self._send_json(HTTPStatus.OK, res)
            except Exception as exc:
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
            return

        self._send_json(HTTPStatus.NOT_FOUND, {"error": "Unknown endpoint"})


def main() -> None:
    parser = argparse.ArgumentParser(description="Run tg-quest-engine Visual Quest Studio")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8765)
    args = parser.parse_args()

    server = ThreadingHTTPServer((args.host, args.port), StudioHandler)
    print(f"Quest Studio running at http://{args.host}:{args.port}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
