#!/usr/bin/env python3
"""
Local Quest Studio server for tg-quest-engine.
Serves the Interactive UML Quest Studio IDE and provides live validation,
quests/*.json I/O, visual-only studio_meta/*.json sidecars, sticker catalog APIs,
and QuestEngine playthrough simulation.
"""

from __future__ import annotations

import argparse
import copy
import hashlib
import json
import mimetypes
import os
import re
import tempfile
import threading
import time
import urllib.error
import urllib.request
import uuid
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, quote, unquote, urlencode, urlparse

from quest_engine import (
    QuestDefinition,
    QuestEngine,
    build_chapter_index,
    collect_quest_endings,
    encode_state,
)

BASE_DIR = Path(__file__).resolve().parent
STUDIO_DIR = BASE_DIR / "studio"
QUESTS_DIR = BASE_DIR / os.getenv("QUESTS_DIR", "quests")
STUDIO_META_DIR = BASE_DIR / os.getenv("STUDIO_META_DIR", "studio_meta")
ASSETS_DIR = BASE_DIR / "assets"
LOCAL_STICKERS_DIR = ASSETS_DIR / "stickers"
STICKER_CACHE_DIR = BASE_DIR / ".sticker_cache"
STICKER_CATALOG_PATH = STICKER_CACHE_DIR / "catalog.json"

SAFE_ID_RE = re.compile(r"^[a-zA-Z0-9_-]{1,64}$")
PACK_SLUG_RE = re.compile(r"^[a-zA-Z0-9_]{1,64}$")
STICKER_MEDIA_EXTS = {".webp", ".png", ".jpg", ".jpeg", ".gif", ".webm"}
TG_API_TIMEOUT = 15


def _load_bot_token() -> str:
    """Return BOT_TOKEN from process env or local .env without ever logging or returning it."""
    env_val = os.getenv("BOT_TOKEN", "").strip()
    if env_val:
        return env_val
    env_file = BASE_DIR / ".env"
    if not env_file.is_file():
        return ""
    try:
        for raw_line in env_file.read_text(encoding="utf-8").splitlines():
            line = raw_line.strip()
            if not line or line.startswith("#"):
                continue
            if line.startswith("export "):
                line = line[7:].strip()
            if "=" not in line:
                continue
            key, val = line.split("=", 1)
            if key.strip() == "BOT_TOKEN":
                return val.strip().strip('"').strip("'").strip()
    except OSError:
        return ""
    return ""


def _resolve_safe_file(rel_ref: str, allowed_roots: list[Path]) -> Path | None:
    """Resolve a relative path safely inside one of allowed_roots."""
    rel = rel_ref.strip().lstrip("/")
    if not rel:
        return None
    candidates = [(BASE_DIR / rel).resolve(), (QUESTS_DIR / rel).resolve()]
    resolved_roots = [str(r.resolve()) for r in allowed_roots]
    return next(
        (p for p in candidates if p.is_file() and any(str(p).startswith(r + os.sep) for r in resolved_roots)),
        None,
    )


def _guess_mime(path: Path) -> str:
    if path.suffix.lower() == ".webp":
        return "image/webp"
    if path.suffix.lower() == ".webm":
        return "video/webm"
    if path.suffix.lower() == ".tgs":
        return "application/x-tgsticker"
    ctype, _ = mimetypes.guess_type(str(path))
    return ctype or "application/octet-stream"


def _extract_pack_slug(raw: str) -> str:
    """Extract a Telegram sticker pack short name from a URL, tg:// URI, or bare name."""
    s = str(raw or "").strip()
    if not s:
        return ""
    if s.startswith("tg://"):
        qs = parse_qs(urlparse(s).query)
        s = (qs.get("set") or [""])[0]
    elif "t.me/" in s or "telegram.me/" in s:
        parsed = urlparse(s if "://" in s else f"https://{s}")
        parts = [p for p in parsed.path.split("/") if p]
        if len(parts) >= 2 and parts[0].lower() == "addstickers":
            s = parts[1]
        elif parts:
            s = parts[-1]
    s = s.split("?")[0].split("#")[0].strip("/").strip()
    return s if PACK_SLUG_RE.match(s) else ""


def _tg_api_json(method: str, params: dict[str, Any], token: str) -> Any:
    """Invoke a Telegram Bot API GET/query method and return its 'result'."""
    url = f"https://api.telegram.org/bot{token}/{method}"
    if params:
        url = f"{url}?{urlencode(params)}"
    try:
        with urllib.request.urlopen(url, timeout=TG_API_TIMEOUT) as resp:
            payload = json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8", errors="ignore")
        try:
            err_json = json.loads(body)
            desc = err_json.get("description") or body
        except Exception:
            desc = body or str(exc)
        raise ValueError(f"Telegram API error ({exc.code}): {desc}") from exc
    except Exception as exc:
        raise ValueError(f"Telegram request failed: {exc}") from exc

    if not payload.get("ok"):
        raise ValueError(str(payload.get("description") or "Telegram API returned ok=false"))
    return payload.get("result")


def _tg_download_file(file_id: str, token: str, out_dir: Path, base_name: str | None = None) -> Path:
    """Download a Telegram file_id via getFile into out_dir and return the saved Path."""
    info = _tg_api_json("getFile", {"file_id": file_id}, token)
    file_path = str(info.get("file_path") or "")
    if not file_path:
        raise ValueError("Telegram getFile returned empty file_path.")
    ext = Path(file_path).suffix.lower() or ".webp"
    stem = base_name or hashlib.sha1(file_id.encode("utf-8")).hexdigest()[:16]
    out_dir.mkdir(parents=True, exist_ok=True)
    target = out_dir / f"{stem}{ext}"
    if target.is_file() and target.stat().st_size > 0:
        return target
    file_url = f"https://api.telegram.org/file/bot{token}/{quote(file_path)}"
    with urllib.request.urlopen(file_url, timeout=TG_API_TIMEOUT) as resp:
        raw = resp.read()
    target.write_bytes(raw)
    return target


def _load_sticker_catalog() -> dict[str, Any]:
    if not STICKER_CATALOG_PATH.is_file():
        return {"packs": {}, "by_id": {}}
    try:
        data = json.loads(STICKER_CATALOG_PATH.read_text(encoding="utf-8"))
        if isinstance(data, dict):
            data.setdefault("packs", {})
            data.setdefault("by_id", {})
            return data
    except Exception:
        pass
    return {"packs": {}, "by_id": {}}


def _save_sticker_catalog(cat: dict[str, Any]) -> None:
    STICKER_CACHE_DIR.mkdir(parents=True, exist_ok=True)
    STICKER_CATALOG_PATH.write_text(json.dumps(cat, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def _sticker_preview_url(ref: str) -> str:
    s = str(ref or "").strip()
    if not s:
        return ""
    if s.startswith("http://") or s.startswith("https://"):
        return s
    return f"/api/sticker-preview?ref={quote(s, safe='')}"


def _scan_local_sticker_packs() -> list[dict[str, Any]]:
    """Discover local image/video stickers placed in assets/stickers/."""
    if not LOCAL_STICKERS_DIR.is_dir():
        return []
    packs: list[dict[str, Any]] = []
    buckets: dict[str, list[Path]] = {}
    for p in sorted(LOCAL_STICKERS_DIR.rglob("*")):
        if not p.is_file() or p.suffix.lower() not in STICKER_MEDIA_EXTS:
            continue
        rel_dir = p.parent.relative_to(LOCAL_STICKERS_DIR)
        key = "assets/stickers" if str(rel_dir) == "." else str(rel_dir)
        buckets.setdefault(key, []).append(p)
    for key, files in buckets.items():
        pid = "local_root" if key == "assets/stickers" else f"local:{key}"
        title = f"Local: {key}"
        items = []
        for f in files:
            rel_ref = str(f.relative_to(BASE_DIR)).replace(os.sep, "/")
            is_video = f.suffix.lower() == ".webm"
            items.append(
                {
                    "ref": rel_ref,
                    "emoji": "",
                    "label": f.stem,
                    "is_video": is_video,
                    "is_animated": False,
                    "preview_url": _sticker_preview_url(rel_ref),
                }
            )
        packs.append({"id": pid, "title": title, "source": "local", "stickers": items})
    return packs


def _collect_quest_sticker_refs(
    by_id: dict[str, Any] | None = None, exclude_refs: set[str] | None = None
) -> list[dict[str, Any]]:
    """Collect unique sticker references already embedded in quests/*.json."""
    if not QUESTS_DIR.is_dir():
        return []
    by_id = by_id or {}
    exclude = exclude_refs or set()
    found: dict[str, dict[str, Any]] = {}
    for qpath in sorted(QUESTS_DIR.glob("*.json")):
        try:
            data = json.loads(qpath.read_text(encoding="utf-8"))
        except Exception:
            continue
        for item in collect_quest_endings(data).values():
            ref = str(item.get("sticker") or "").strip()
            if ref and ref not in found and ref not in exclude:
                meta = by_id.get(ref) or {}
                found[ref] = {
                    "ref": ref,
                    "emoji": str(meta.get("emoji") or ""),
                    "label": f"{qpath.stem}: {item.get('title') or item.get('id')}",
                    "is_video": meta.get("kind") == "video" or ref.lower().endswith(".webm"),
                    "is_animated": meta.get("kind") == "tgs",
                    "preview_url": _sticker_preview_url(ref),
                }
    return list(found.values())


def _import_telegram_pack(slug: str, token: str, cat: dict[str, Any]) -> dict[str, Any]:
    """Fetch a Telegram sticker set via Bot API, cache previews locally, and update catalog."""
    sset = _tg_api_json("getStickerSet", {"name": slug}, token)
    pack_dir = STICKER_CACHE_DIR / "packs" / slug
    items: list[dict[str, Any]] = []
    for idx, st in enumerate(sset.get("stickers") or []):
        fid = str(st.get("file_id") or "")
        uid = str(st.get("file_unique_id") or f"{idx}_{hashlib.sha1(fid.encode('utf-8')).hexdigest()[:8]}")
        emoji = str(st.get("emoji") or "")
        is_anim = bool(st.get("is_animated"))
        is_vid = bool(st.get("is_video"))
        thumb = st.get("thumbnail") or st.get("thumb") or {}
        dl_id = str(thumb.get("file_id") or "") if (is_anim and thumb.get("file_id")) else fid
        cache_rel = ""
        kind = "image"
        try:
            saved = _tg_download_file(dl_id, token, pack_dir, base_name=uid)
            cache_rel = str(saved.relative_to(BASE_DIR)).replace(os.sep, "/")
            if saved.suffix.lower() == ".webm":
                kind = "video"
            elif saved.suffix.lower() == ".tgs":
                kind = "tgs"
        except Exception:
            cache_rel = ""
        if cache_rel:
            cat["by_id"][fid] = {"cache_rel": cache_rel, "emoji": emoji, "pack_id": slug, "kind": kind}
        items.append(
            {
                "ref": fid,
                "file_id": fid,
                "file_unique_id": uid,
                "emoji": emoji,
                "label": f"{emoji} #{idx + 1}".strip(),
                "is_animated": is_anim,
                "is_video": kind == "video" or is_vid,
                "preview_url": _sticker_preview_url(fid),
            }
        )
    pack_obj = {
        "id": slug,
        "title": str(sset.get("title") or slug),
        "source": "telegram",
        "url": f"https://t.me/addstickers/{slug}",
        "stickers": items,
    }
    cat["packs"][slug] = pack_obj
    return pack_obj


def _sticker_preview_status(ref: str, by_id: dict[str, Any], has_token: bool) -> tuple[bool, str]:
    """Determine whether a sticker ref can currently render a visual preview without triggering 404s."""
    s = str(ref or "").strip()
    if not s:
        return False, "empty"
    if s.startswith("http://") or s.startswith("https://"):
        return True, "url"
    if _resolve_safe_file(s, [ASSETS_DIR, QUESTS_DIR, STICKER_CACHE_DIR]):
        return (s.lower().endswith(".tgs") is False), ("tgs_only" if s.lower().endswith(".tgs") else "local")
    meta = by_id.get(s) or {}
    cache_rel = str(meta.get("cache_rel") or "")
    if cache_rel:
        cached = _resolve_safe_file(cache_rel, [STICKER_CACHE_DIR])
        if cached:
            if cached.suffix.lower() == ".tgs":
                return False, "tgs_only"
            return True, "cached"
    by_id_dir = STICKER_CACHE_DIR / "by_id"
    stem = hashlib.sha1(s.encode("utf-8")).hexdigest()[:16]
    if by_id_dir.is_dir():
        existing = next((p for p in by_id_dir.glob(f"{stem}.*") if p.is_file()), None)
        if existing:
            return (existing.suffix.lower() != ".tgs"), ("tgs_only" if existing.suffix.lower() == ".tgs" else "cached")
    if has_token and len(s) >= 16 and "/" not in s and "\\" not in s:
        return True, "remote"
    return False, "no_token"


def _build_stickers_catalog_response() -> dict[str, Any]:
    cat = _load_sticker_catalog()
    by_id = cat.get("by_id") or {}
    has_token = bool(_load_bot_token())
    packs: list[dict[str, Any]] = []
    for pdata in (cat.get("packs") or {}).values():
        enriched = []
        for st in pdata.get("stickers") or []:
            ref = str(st.get("ref") or st.get("file_id") or "")
            meta = by_id.get(ref) or {}
            can_prev, prev_reason = _sticker_preview_status(ref, by_id, has_token)
            enriched.append(
                {
                    **st,
                    "ref": ref,
                    "is_video": meta.get("kind") == "video" or bool(st.get("is_video")),
                    "has_preview": can_prev,
                    "preview_reason": prev_reason,
                    "preview_url": _sticker_preview_url(ref),
                }
            )
        packs.append({**pdata, "stickers": enriched})
    for lpack in _scan_local_sticker_packs():
        for st in lpack["stickers"]:
            st["has_preview"] = True
            st["preview_reason"] = "local"
        packs.append(lpack)
    seen_refs = {st["ref"] for pk in packs for st in pk.get("stickers") or [] if st.get("ref")}
    quest_refs = _collect_quest_sticker_refs(by_id=by_id, exclude_refs=seen_refs)
    if quest_refs:
        for st in quest_refs:
            can_prev, prev_reason = _sticker_preview_status(st["ref"], by_id, has_token)
            st["has_preview"] = can_prev
            st["preview_reason"] = prev_reason
        packs.append({"id": "__from_quests__", "title": "Already in quests/*.json", "source": "quest", "stickers": quest_refs})
    return {"ok": True, "bot_configured": has_token, "packs": packs}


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
                if "secret" in rule and rule["secret"] is not None:
                    sec = rule["secret"]
                    if not isinstance(sec, dict):
                        errors.append(f"Scene '{sid}', option {oi + 1}, rule {li + 1}: 'secret' must be an object.")
                    else:
                        has_words = bool(sec.get("words") or sec.get("word"))
                        if not has_words or not str(sec.get("flag") or "").strip():
                            warnings.append(f"Scene '{sid}', option {oi + 1}, rule {li + 1}: 'secret' should define both 'words' and 'flag'.")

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
        engine.set_fail_mode(1, "auto")
        sid = uuid.uuid4().hex[:12]
        view = engine.start_quest(1, "sim", preserve_progress=False)
        if start_scene and start_scene in clean_data.get("scenes", {}):
            qdef, rec = engine._ensure_record(1, "sim")
            rec["state"]["scene"] = start_scene
            ch = qdef.chapter_for_scene(start_scene)
            if ch["id"] not in rec["chapter_snapshots"]:
                rec["chapter_snapshots"][ch["id"]] = {
                    "chapter_id": ch["id"],
                    "chapter_order": ch["order"],
                    "title": ch["title"],
                    "entry_scene": start_scene,
                    "state": encode_state(rec["state"]),
                    "choices": [],
                    "step_history": [],
                    "updated_at": time.time(),
                }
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
                "sticker": res.sticker,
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

    def submit_secret(self, session_id: str, raw_text: str, ending_id: str | None = None) -> dict[str, Any]:
        with self._lock:
            entry = self._sessions.get(session_id)
        if not entry:
            raise KeyError("Simulator session not found. Please restart the test.")
        engine: QuestEngine = entry["engine"]
        hit = engine.submit_secret_word(1, raw_text, "sim", ending_id=ending_id)
        view = engine.get_current_view(1, "sim")
        payload = self._serialize_state(engine, view)
        if hit:
            payload.update(
                {
                    "secret_matched": True,
                    "status": "ending",
                    "ending_id": hit["ending_id"],
                    "ending_text": hit["resolved_text"],
                    "sticker": hit.get("sticker", ""),
                    "flag": hit.get("flag", ""),
                }
            )
        else:
            payload["secret_matched"] = False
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
            "meta": engine.get_meta_flags(1, "sim"),
            "chapters": engine.get_chapters_overview(1, "sim"),
            "endings_overview": engine.get_endings_overview(1, "sim"),
        }


SIM_MANAGER = SimSessionManager()


def _sanitize_studio_meta(raw: dict[str, Any]) -> dict[str, Any]:
    """Keep only visual-only Quest Studio fields (never mixed into compiled quest JSON)."""
    out: dict[str, Any] = {"subgroups": [], "hiddenInfluenceFrom": {}}
    seen_sg: set[str] = set()
    for sg in raw.get("subgroups") or []:
        if not isinstance(sg, dict):
            continue
        sg_id = str(sg.get("id") or "").strip()
        ch_id = str(sg.get("chapterId") or "").strip()
        title = str(sg.get("title") or "").strip() or sg_id or "Subgroup"
        if not sg_id or not ch_id or sg_id in seen_sg:
            continue
        seen_sg.add(sg_id)
        scenes = []
        seen_sc: set[str] = set()
        for sid in sg.get("scenes") or []:
            s = str(sid or "").strip()
            if s and s not in seen_sc:
                seen_sc.add(s)
                scenes.append(s)
        out["subgroups"].append({"id": sg_id, "chapterId": ch_id, "title": title, "scenes": scenes})

    hidden_raw = raw.get("hiddenInfluenceFrom")
    if isinstance(hidden_raw, dict):
        out["hiddenInfluenceFrom"] = {str(k).strip(): True for k, v in hidden_raw.items() if v and str(k).strip()}

    layout_raw = raw.get("layout")
    if isinstance(layout_raw, dict):
        clean_layout: dict[str, dict[str, int]] = {}
        for nid, pos in layout_raw.items():
            if isinstance(pos, dict) and isinstance(pos.get("x"), (int, float)) and isinstance(pos.get("y"), (int, float)):
                clean_layout[str(nid)] = {"x": int(round(pos["x"])), "y": int(round(pos["y"]))}
        if clean_layout:
            out["layout"] = clean_layout
    return out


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

    def _send_file(self, target: Path, *, utf8_text: bool = False, cache_control: str = "no-store") -> None:
        ctype = _guess_mime(target)
        if utf8_text:
            ctype = f"{ctype}; charset=utf-8"
        content = target.read_bytes()
        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(content)))
        self.send_header("Cache-Control", cache_control)
        self.end_headers()
        self.wfile.write(content)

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

        if path.startswith("/api/quest-meta/"):
            qid = unquote(path[len("/api/quest-meta/") :])
            if not SAFE_ID_RE.match(qid):
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Invalid quest ID."})
                return
            target = STUDIO_META_DIR / f"{qid}.json"
            if not target.is_file():
                self._send_json(HTTPStatus.OK, {"ok": True, "id": qid, "exists": False, "meta": {}})
                return
            try:
                meta = json.loads(target.read_text(encoding="utf-8"))
                if not isinstance(meta, dict):
                    meta = {}
            except Exception:
                meta = {}
            self._send_json(HTTPStatus.OK, {"ok": True, "id": qid, "exists": True, "meta": meta})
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
            rel_img = (qs.get("path") or [""])[0]
            if not rel_img.strip():
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Missing path"})
                return
            target = _resolve_safe_file(rel_img, [ASSETS_DIR, QUESTS_DIR])
            if not target:
                self._send_json(HTTPStatus.NOT_FOUND, {"error": "Image not found"})
                return
            self._send_file(target)
            return

        if path == "/api/stickers/catalog":
            self._send_json(HTTPStatus.OK, _build_stickers_catalog_response())
            return

        if path == "/api/sticker-preview":
            qs = parse_qs(parsed.query)
            ref = (qs.get("ref") or [""])[0].strip()
            if not ref:
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Missing ref"})
                return
            if ref.startswith("http://") or ref.startswith("https://"):
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": "External URLs should be loaded directly"})
                return

            local_target = _resolve_safe_file(ref, [ASSETS_DIR, QUESTS_DIR, STICKER_CACHE_DIR])
            if local_target:
                self._send_file(local_target, cache_control="public, max-age=300")
                return

            cat = _load_sticker_catalog()
            meta = (cat.get("by_id") or {}).get(ref) or {}
            cache_rel = str(meta.get("cache_rel") or "")
            if cache_rel:
                cached = _resolve_safe_file(cache_rel, [STICKER_CACHE_DIR])
                if cached:
                    if cached.suffix.lower() == ".tgs":
                        self._send_json(HTTPStatus.UNSUPPORTED_MEDIA_TYPE, {"error": "Animated .tgs without thumbnail", "code": "tgs_only"})
                        return
                    self._send_file(cached, cache_control="public, max-age=300")
                    return

            by_id_dir = STICKER_CACHE_DIR / "by_id"
            stem = hashlib.sha1(ref.encode("utf-8")).hexdigest()[:16]
            existing = next((p for p in by_id_dir.glob(f"{stem}.*") if p.is_file()), None) if by_id_dir.is_dir() else None
            if existing:
                if existing.suffix.lower() == ".tgs":
                    self._send_json(HTTPStatus.UNSUPPORTED_MEDIA_TYPE, {"error": "Animated .tgs without thumbnail", "code": "tgs_only"})
                    return
                self._send_file(existing, cache_control="public, max-age=300")
                return

            token = _load_bot_token()
            if not token:
                self._send_json(HTTPStatus.NOT_FOUND, {"error": "Нет кэша и BOT_TOKEN не задан в .env", "code": "no_token"})
                return
            if len(ref) < 16 or "/" in ref or "\\" in ref:
                self._send_json(HTTPStatus.NOT_FOUND, {"error": "Sticker not found"})
                return
            try:
                saved = _tg_download_file(ref, token, by_id_dir, base_name=stem)
                cat["by_id"][ref] = {
                    **meta,
                    "cache_rel": str(saved.relative_to(BASE_DIR)).replace(os.sep, "/"),
                    "kind": "video" if saved.suffix.lower() == ".webm" else ("tgs" if saved.suffix.lower() == ".tgs" else "image"),
                }
                _save_sticker_catalog(cat)
                if saved.suffix.lower() == ".tgs":
                    self._send_json(HTTPStatus.UNSUPPORTED_MEDIA_TYPE, {"error": "Animated .tgs without thumbnail", "code": "tgs_only"})
                    return
                self._send_file(saved, cache_control="public, max-age=300")
            except Exception as exc:
                self._send_json(HTTPStatus.NOT_FOUND, {"error": str(exc), "code": "tg_unreachable"})
            return

        # Serve static files from studio/
        rel = "index.html" if path in ("/", "/index.html") else path.lstrip("/")
        file_path = (STUDIO_DIR / rel).resolve()
        if not str(file_path).startswith(str(STUDIO_DIR.resolve())) or not file_path.is_file():
            self._send_json(HTTPStatus.NOT_FOUND, {"error": "Not found"})
            return
        self._send_file(file_path, utf8_text=True, cache_control="no-store")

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

        if path.startswith("/api/quest-meta/"):
            qid = unquote(path[len("/api/quest-meta/") :])
            if not SAFE_ID_RE.match(qid):
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Quest ID may contain only letters, digits, _ and -."})
                return
            raw_meta = body.get("meta", body)
            if not isinstance(raw_meta, dict):
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Metadata payload must be an object."})
                return
            clean_meta = _sanitize_studio_meta(raw_meta)
            STUDIO_META_DIR.mkdir(parents=True, exist_ok=True)
            target = STUDIO_META_DIR / f"{qid}.json"
            target.write_text(json.dumps(clean_meta, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
            try:
                saved_rel = str(target.relative_to(BASE_DIR))
            except ValueError:
                saved_rel = str(target)
            self._send_json(HTTPStatus.OK, {"ok": True, "saved": saved_rel, "meta": clean_meta})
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
            try:
                saved_rel = str(target.relative_to(BASE_DIR))
            except ValueError:
                saved_rel = str(target)
            self._send_json(HTTPStatus.OK, {"saved": saved_rel, "validation": diag})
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

        if path == "/api/sim/secret":
            try:
                res = SIM_MANAGER.submit_secret(
                    str(body.get("session_id", "")),
                    str(body.get("text", "")),
                    ending_id=(str(body.get("ending_id")) if body.get("ending_id") else None),
                )
                self._send_json(HTTPStatus.OK, res)
            except Exception as exc:
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
            return

        if path == "/api/stickers/import-pack":
            token = _load_bot_token()
            if not token:
                self._send_json(
                    HTTPStatus.BAD_REQUEST,
                    {"error": "BOT_TOKEN не задан. Добавьте BOT_TOKEN=... в .env рядом со studio.py (он в .gitignore) или положите .webp/.png/.webm в assets/stickers/<pack>/."},
                )
                return
            raw_list = body.get("packs") if isinstance(body.get("packs"), list) else re.split(r"[\s,;]+", str(body.get("pack") or ""))
            slugs = []
            for raw_item in raw_list:
                slug = _extract_pack_slug(str(raw_item))
                if slug and slug not in slugs:
                    slugs.append(slug)
            if not slugs:
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Укажите ссылку вида https://t.me/addstickers/<имя_пака> или короткое имя пака."})
                return
            cat = _load_sticker_catalog()
            imported = []
            errors = []
            for slug in slugs:
                try:
                    imported.append(_import_telegram_pack(slug, token, cat))
                except Exception as exc:
                    errors.append({"pack": slug, "error": str(exc)})
            _save_sticker_catalog(cat)
            if not imported and errors:
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": errors[0]["error"], "errors": errors})
                return
            self._send_json(HTTPStatus.OK, {"ok": True, "imported": imported, "errors": errors, "catalog": _build_stickers_catalog_response()})
            return

        if path == "/api/stickers/import-ids":
            title = str(body.get("title") or "Custom Stickers").strip() or "Custom Stickers"
            raw_txt = str(body.get("raw") or "").strip()
            items_in = body.get("items") if isinstance(body.get("items"), list) else []
            parsed_items: list[dict[str, str]] = []
            if raw_txt:
                try:
                    maybe_json = json.loads(raw_txt)
                    if isinstance(maybe_json, list):
                        items_in = maybe_json
                except Exception:
                    for line in raw_txt.splitlines():
                        line = line.strip()
                        if not line:
                            continue
                        parts = line.split()
                        if len(parts) >= 2 and len(parts[-1]) >= 12:
                            parsed_items.append({"emoji": " ".join(parts[:-1]), "file_id": parts[-1]})
                        elif len(parts[0]) >= 12:
                            parsed_items.append({"emoji": "", "file_id": parts[0]})
            for it in items_in:
                if isinstance(it, str) and len(it.strip()) >= 12:
                    parsed_items.append({"emoji": "", "file_id": it.strip()})
                elif isinstance(it, dict) and str(it.get("file_id") or it.get("ref") or "").strip():
                    parsed_items.append({"emoji": str(it.get("emoji") or ""), "file_id": str(it.get("file_id") or it.get("ref")).strip()})
            if not parsed_items:
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Не найдено ни одного file_id."})
                return
            cat = _load_sticker_catalog()
            slug = "manual_" + hashlib.sha1(title.encode("utf-8")).hexdigest()[:8]
            token = _load_bot_token()
            pack_dir = STICKER_CACHE_DIR / "packs" / slug
            pack_stickers = []
            for idx, it in enumerate(parsed_items):
                fid = it["file_id"]
                emoji = it["emoji"]
                kind = "image"
                if token and len(fid) >= 16 and "/" not in fid:
                    try:
                        saved = _tg_download_file(fid, token, pack_dir)
                        kind = "video" if saved.suffix.lower() == ".webm" else ("tgs" if saved.suffix.lower() == ".tgs" else "image")
                        cat["by_id"][fid] = {"cache_rel": str(saved.relative_to(BASE_DIR)).replace(os.sep, "/"), "emoji": emoji, "pack_id": slug, "kind": kind}
                    except Exception:
                        pass
                pack_stickers.append(
                    {
                        "ref": fid,
                        "file_id": fid,
                        "emoji": emoji,
                        "label": f"{emoji} #{idx + 1}".strip(),
                        "is_video": kind == "video",
                        "is_animated": kind == "tgs",
                        "preview_url": _sticker_preview_url(fid),
                    }
                )
            cat["packs"][slug] = {"id": slug, "title": title, "source": "manual", "stickers": pack_stickers}
            _save_sticker_catalog(cat)
            self._send_json(HTTPStatus.OK, {"ok": True, "catalog": _build_stickers_catalog_response()})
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
