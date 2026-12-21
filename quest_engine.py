"""Core quest engine with SQLite persistence, chapter checkpoints, and ending tracking."""

from __future__ import annotations

import copy
import glob
import hashlib
import json
import os
import random
import re
import sqlite3
import threading
import time
from collections import deque
from dataclasses import dataclass, field
from typing import Any

MAX_STEP_HISTORY = 100
MAX_CHOICE_LOG = 100
INTERNAL_STATE_KEYS = frozenset({"scene", "unlocked_endings"})


def encode_state(value: Any) -> Any:
    """Recursively converts Python state values into JSON-safe structures."""
    if isinstance(value, dict):
        return {str(k): encode_state(v) for k, v in value.items()}
    if isinstance(value, list):
        return [encode_state(v) for v in value]
    if isinstance(value, tuple):
        return {"__py_tuple__": [encode_state(v) for v in value]}
    if isinstance(value, set):
        return {"__py_set__": sorted([encode_state(v) for v in value], key=repr)}
    return value


def decode_state(value: Any) -> Any:
    """Recursively restores Python state structures from JSON-safe data."""
    if isinstance(value, dict):
        if "__py_set__" in value and len(value) == 1:
            return set(decode_state(v) for v in value["__py_set__"])
        if "__py_tuple__" in value and len(value) == 1:
            return tuple(decode_state(v) for v in value["__py_tuple__"])
        return {k: decode_state(v) for k, v in value.items()}
    if isinstance(value, list):
        return [decode_state(v) for v in value]
    return value


def eval_condition(
    condition: str,
    state: dict[str, Any],
    quest_data: dict[str, Any] | None = None,
    meta: dict[str, Any] | None = None,
) -> bool:
    """Evaluates a JSON condition string against current player state and global meta flags."""
    if not condition:
        return True
    try:
        return bool(
            eval(
                condition,
                {
                    "state": state,
                    "quest_data": quest_data or {},
                    "meta": meta if meta is not None else {},
                    "random": random,
                },
            )
        )
    except Exception as exc:
        print(f"Error evaluating condition '{condition}': {exc}")
        return False


def split_text_messages(raw_value: Any) -> list[str]:
    """Splits a text value (list of parts or '---'-delimited string) into sequential messages."""
    if isinstance(raw_value, list):
        return [str(p).strip() for p in raw_value if str(p).strip()]
    txt = str(raw_value or "")
    if "\n---\n" in txt:
        return [part.strip() for part in txt.split("\n---\n") if part.strip()]
    return [txt] if txt else []


def eval_text_match(
    text_block: Any,
    state: dict[str, Any],
    quest_data: dict[str, Any] | None = None,
    meta: dict[str, Any] | None = None,
) -> tuple[str, dict[str, Any] | None]:
    """Returns evaluated text and the matched rule dict (if text_block is conditional)."""
    if isinstance(text_block, str):
        return text_block, None
    if isinstance(text_block, list):
        if text_block and all(isinstance(x, str) for x in text_block):
            return "\n\n".join(x for x in text_block if x.strip()), {
                "value": text_block
            }
        for item in text_block:
            if not isinstance(item, dict):
                continue
            condition = item.get("condition")
            if condition:
                if eval_condition(condition, state, quest_data, meta=meta):
                    raw_val = item.get("value", "")
                    joined = (
                        "\n\n".join(split_text_messages(raw_val))
                        if isinstance(raw_val, list)
                        else str(raw_val)
                    )
                    return joined, item
                continue
            if item.get("default"):
                raw_val = item.get("value", "")
                joined = (
                    "\n\n".join(split_text_messages(raw_val))
                    if isinstance(raw_val, list)
                    else str(raw_val)
                )
                return joined, item
    return "", None


def eval_text(
    text_block: Any,
    state: dict[str, Any],
    quest_data: dict[str, Any] | None = None,
    meta: dict[str, Any] | None = None,
) -> str:
    """Evaluates a static or conditional text block against current state."""
    text, _ = eval_text_match(text_block, state, quest_data, meta=meta)
    return text


def exec_actions(
    actions: list[str] | None,
    state: dict[str, Any],
    quest_data: dict[str, Any],
    meta: dict[str, Any] | None = None,
) -> None:
    """Executes action snippets sequentially with a shared local scope per option."""
    if not actions:
        return
    scope: dict[str, Any] = {
        "state": state,
        "quest_data": quest_data,
        "meta": meta if meta is not None else {},
        "random": random,
    }
    for action in actions:
        try:
            exec(action, scope)
        except Exception as exc:
            print(f"Error executing action '{action}': {exc}")


def extract_ending_title(ending_text: str) -> str:
    """Extracts a concise readable title from multi-line ending text."""
    lines = [
        line.strip() for line in str(ending_text or "").splitlines() if line.strip()
    ]
    if not lines:
        return "Untitled"
    for line in lines:
        plain = re.sub(r"~~([^~\n]+?)~~", r"\1", line)
        plain = re.sub(r"\*([^*\n]+?)\*", r"\1", plain)
        cleaned = re.sub(r"^[💀🏆\s]+", "", plain).strip("[] ")
        if cleaned:
            return cleaned[:100] + ("…" if len(cleaned) > 100 else "")
    return lines[0][:100]


def strip_ending_title_prefix(title: str, text: str) -> str:
    """Removes a leading line from ending text if it duplicates the ending title."""
    raw = str(text or "").strip()
    if not raw or not title:
        return raw
    norm_title = re.sub(r"^[💀🏆\s]+", "", str(title)).strip("[] ").casefold()
    lines = raw.splitlines()
    first = re.sub(r"~~([^~\n]+?)~~", r"\1", lines[0])
    first = re.sub(r"\*([^*\n]+?)\*", r"\1", first)
    first_clean = re.sub(r"^[💀🏆\s]+", "", first).strip("[] ").casefold()
    if norm_title and first_clean == norm_title:
        return "\n".join(lines[1:]).lstrip()
    return raw


def extract_slot_preview(raw_text: str, max_len: int = 68) -> str:
    """Extracts the first clause/sentence of a scene up to punctuation followed by '...'."""
    cleaned = re.sub(r"\s+", " ", str(raw_text or "")).strip()
    if not cleaned:
        return "..."
    match = re.search(r"[.!?,;:\u2014](?!\d)", cleaned)
    clause = cleaned[: match.start()].strip() if match else cleaned
    if not clause:
        clause = cleaned
    if len(clause) > max_len:
        cut = clause[:max_len].rsplit(" ", 1)[0].strip()
        clause = cut or clause[:max_len].strip()
    trimmed = clause.rstrip(".!?,;:\u2014… ")
    return f"{trimmed}..."


def _ending_sort_key(item: dict[str, Any], fallback_idx: int) -> tuple[int, int, int]:
    """Sort key putting numbered endings (e.g. 'ФИНАЛ 29: ...') in numeric order."""
    clean = re.sub(r"^[💀🏆\s]+", "", str(item.get("title") or "")).strip()
    match = re.match(r"^(?:[A-Za-zА-Яа-яЁё#]+\s+)?(\d+)(?:\s*[:.\-\u2014)]|$)", clean)
    if match:
        return (0, int(match.group(1)), fallback_idx)
    return (1, 0, fallback_idx)


def resolve_ending_identity(
    ending_text: str,
    explicit_id: str | None = None,
    explicit_title: str | None = None,
    prefix: str = "end",
) -> tuple[str, str]:
    """Produces a deterministic (ending_id, title) pair safe across restarts."""
    title = (explicit_title or "").strip() or extract_ending_title(ending_text)
    if explicit_id:
        return str(explicit_id), title

    lines = [
        line.strip() for line in str(ending_text or "").splitlines() if line.strip()
    ]
    if len(lines) > 1:
        canonical_key = re.sub(r"\s+", " ", lines[0]).strip()
    else:
        canonical_key = re.sub(r"\s+", " ", str(ending_text or "")).strip()
    digest = hashlib.sha256(f"{prefix}:{canonical_key}".encode()).hexdigest()[:12]
    return f"{prefix}_{digest}", title


def _eval_default_scene_text(scene_info: dict[str, Any]) -> str:
    """Extracts fallback/default text for cataloging scene-based endings."""
    text_block = scene_info.get("text", "")
    if isinstance(text_block, str):
        return text_block
    if isinstance(text_block, list):
        for item in text_block:
            if isinstance(item, dict) and item.get("default"):
                return str(item.get("value", ""))
        for item in text_block:
            if isinstance(item, dict) and item.get("value"):
                return str(item.get("value", ""))
    return ""


def build_chapter_index(
    quest_data: dict[str, Any],
) -> tuple[list[dict[str, Any]], dict[str, dict[str, Any]]]:
    """Builds ordered chapter metadata and scene->chapter lookup from quest JSON."""
    scenes = quest_data.get("scenes", {})
    default_start = quest_data.get("initial_state", {}).get("scene", "scene_1")

    chapters: list[dict[str, Any]] = []
    scene_to_chapter: dict[str, dict[str, Any]] = {}

    raw_chapters = quest_data.get("chapters")
    if isinstance(raw_chapters, list) and raw_chapters:
        for order_idx, ch in enumerate(raw_chapters):
            if not isinstance(ch, dict):
                continue
            ch_id = str(ch.get("id") or f"ch_{order_idx + 1}")
            title = str(ch.get("title") or ch_id)
            ch_scenes = [str(s) for s in ch.get("scenes", []) if str(s) in scenes]
            start_scene = ch.get("start_scene") or (
                ch_scenes[0] if ch_scenes else default_start
            )
            entry = {
                "id": ch_id,
                "order": order_idx,
                "title": title,
                "start_scene": start_scene,
                "scenes": ch_scenes,
            }
            chapters.append(entry)
            for sid in ch_scenes:
                scene_to_chapter[sid] = entry

    # Also support per-scene chapter declarations if not already mapped
    discovered_order: dict[str, dict[str, Any]] = {ch["id"]: ch for ch in chapters}
    for sid, sdata in scenes.items():
        if sid in scene_to_chapter:
            continue
        raw_scene_ch = sdata.get("chapter") if isinstance(sdata, dict) else None
        if isinstance(raw_scene_ch, dict):
            ch_id = str(raw_scene_ch.get("id") or "default")
            ch_title = str(raw_scene_ch.get("title") or ch_id)
        elif isinstance(raw_scene_ch, str) and raw_scene_ch.strip():
            ch_id = raw_scene_ch.strip()
            ch_title = ch_id
        else:
            continue

        if ch_id not in discovered_order:
            entry = {
                "id": ch_id,
                "order": len(chapters),
                "title": ch_title,
                "start_scene": sid,
                "scenes": [sid],
            }
            chapters.append(entry)
            discovered_order[ch_id] = entry
        else:
            discovered_order[ch_id]["scenes"].append(sid)
        scene_to_chapter[sid] = discovered_order[ch_id]

    if not chapters:
        fallback = {
            "id": "ch_1",
            "order": 0,
            "title": str(quest_data.get("title") or "Chapter 1"),
            "start_scene": default_start,
            "scenes": list(scenes.keys()),
        }
        chapters.append(fallback)
        for sid in scenes:
            scene_to_chapter[sid] = fallback
    else:
        # Map any remaining unmapped scene to the first chapter or start scene's chapter
        unmapped_target = scene_to_chapter.get(default_start, chapters[0])
        for sid in scenes:
            if sid not in scene_to_chapter:
                scene_to_chapter[sid] = unmapped_target

    return chapters, scene_to_chapter


def collect_quest_endings(quest_data: dict[str, Any]) -> dict[str, dict[str, Any]]:
    """Collects every unique reachable ending in a quest graph using deterministic IDs."""
    scenes = quest_data.get("scenes", {})
    chapters, scene_to_chapter = build_chapter_index(quest_data)
    default_ch = chapters[0] if chapters else {"id": "ch1", "title": "Chapter 1"}
    start_scene = quest_data.get("initial_state", {}).get("scene", "scene_1")
    catalog: dict[str, dict[str, Any]] = {}

    if start_scene not in scenes:
        return catalog

    visited: set[str] = set()
    queue: deque[str] = deque([start_scene])

    while queue:
        sid = queue.popleft()
        if sid in visited or sid not in scenes:
            continue
        visited.add(sid)

        sdata = scenes[sid]
        ch_info = scene_to_chapter.get(sid, default_ch)
        is_ending_scene = bool(sdata.get("is_ending")) or sid == "epilogue"
        if is_ending_scene and sdata.get("countable", True) is not False:
            text_block = sdata.get("text", "")
            registered_variants = False
            if isinstance(text_block, list):
                for item in text_block:
                    if (
                        isinstance(item, dict)
                        and item.get("ending_id")
                        and item.get("countable", True) is not False
                    ):
                        item_text = str(item.get("value", ""))
                        eid, etitle = resolve_ending_identity(
                            item_text,
                            explicit_id=item.get("ending_id"),
                            explicit_title=item.get("ending_title"),
                            prefix=f"scene_{sid}",
                        )
                        catalog.setdefault(
                            eid,
                            {
                                "id": eid,
                                "title": etitle,
                                "text": item_text,
                                "sticker": item.get("sticker", ""),
                                "image": item.get("image", ""),
                                "is_victory": bool(item.get("is_victory", True)),
                                "chapter_id": ch_info["id"],
                                "chapter_title": ch_info["title"],
                                **(
                                    {"secret": copy.deepcopy(item["secret"])}
                                    if isinstance(item.get("secret"), dict)
                                    else {}
                                ),
                            },
                        )
                        registered_variants = True
            if not registered_variants:
                default_text = _eval_default_scene_text(sdata)
                eid, etitle = resolve_ending_identity(
                    default_text,
                    explicit_id=sdata.get("ending_id")
                    or (sid if sid == "epilogue" else None),
                    explicit_title=sdata.get("ending_title"),
                    prefix=f"scene_{sid}",
                )
                catalog.setdefault(
                    eid,
                    {
                        "id": eid,
                        "title": etitle,
                        "text": default_text,
                        "sticker": sdata.get("sticker", ""),
                        "image": sdata.get("image", ""),
                        "is_victory": bool(sdata.get("is_victory", True)),
                        "chapter_id": ch_info["id"],
                        "chapter_title": ch_info["title"],
                        **(
                            {"secret": copy.deepcopy(sdata["secret"])}
                            if isinstance(sdata.get("secret"), dict)
                            else {}
                        ),
                    },
                )

        for opt in sdata.get("options", []):
            for lb in opt.get("logic", []):
                if "ending" in lb and lb.get("countable", True) is not False:
                    end_txt = str(lb["ending"])
                    eid, etitle = resolve_ending_identity(
                        end_txt,
                        explicit_id=lb.get("ending_id"),
                        explicit_title=lb.get("ending_title"),
                    )
                    catalog.setdefault(
                        eid,
                        {
                            "id": eid,
                            "title": etitle,
                            "text": end_txt,
                            "sticker": lb.get("sticker", ""),
                            "image": lb.get("image", ""),
                            "is_victory": bool(lb.get("is_victory", False)),
                            "chapter_id": ch_info["id"],
                            "chapter_title": ch_info["title"],
                            **(
                                {"secret": copy.deepcopy(lb["secret"])}
                                if isinstance(lb.get("secret"), dict)
                                else {}
                            ),
                        },
                    )
                nxt = lb.get("next")
                if nxt and nxt in scenes and nxt not in visited:
                    queue.append(nxt)

    return catalog


@dataclass
class QuestDefinition:
    """Prepared quest schema with precomputed chapter map and ending catalog."""

    quest_id: str
    data: dict[str, Any]
    chapters: list[dict[str, Any]]
    scene_to_chapter: dict[str, dict[str, Any]]
    endings_catalog: dict[str, dict[str, Any]]

    @property
    def title(self) -> str:
        return str(self.data.get("title") or self.quest_id)

    @property
    def total_endings(self) -> int:
        if self.endings_catalog:
            return len(self.endings_catalog)
        return int(self.data.get("total_endings", 0))

    def chapter_for_scene(self, scene_id: str) -> dict[str, Any]:
        if scene_id in self.scene_to_chapter:
            return self.scene_to_chapter[scene_id]
        return self.chapters[0]


def load_quests(quests_dir: str = "quests") -> dict[str, QuestDefinition]:
    """Loads all quest JSON files from quests_dir, skipping .example files."""
    quests: dict[str, QuestDefinition] = {}
    pattern = os.path.join(quests_dir, "*.json")
    for file_path in sorted(glob.glob(pattern)):
        if file_path.endswith(".example"):
            continue
        quest_id = os.path.splitext(os.path.basename(file_path))[0]
        with open(file_path, "r", encoding="utf-8") as fh:
            data = json.load(fh)
        chapters, scene_to_ch = build_chapter_index(data)
        catalog = collect_quest_endings(data)
        quests[quest_id] = QuestDefinition(
            quest_id=quest_id,
            data=data,
            chapters=chapters,
            scene_to_chapter=scene_to_ch,
            endings_catalog=catalog,
        )
    return quests


class ProgressStore:
    """Thread-safe SQLite store persisting player states, checkpoints, and endings."""

    def __init__(self, db_path: str):
        self.db_path = db_path
        parent = os.path.dirname(os.path.abspath(db_path))
        if parent:
            os.makedirs(parent, exist_ok=True)
        self._lock = threading.RLock()
        self._conn = sqlite3.connect(db_path, check_same_thread=False)
        self._conn.row_factory = sqlite3.Row
        self._init_schema()

    def _init_schema(self) -> None:
        with self._lock:
            self._conn.execute("PRAGMA journal_mode=WAL")
            self._conn.execute("PRAGMA synchronous=NORMAL")
            self._conn.execute(
                """
                CREATE TABLE IF NOT EXISTS user_sessions (
                    user_id TEXT PRIMARY KEY,
                    active_quest TEXT,
                    save_mode TEXT NOT NULL DEFAULT 'full',
                    show_continue INTEGER NOT NULL DEFAULT 1,
                    fail_mode TEXT NOT NULL DEFAULT 'prompt',
                    updated_at REAL NOT NULL
                )
                """
            )
            for alter_sql in (
                "ALTER TABLE user_sessions ADD COLUMN save_mode TEXT NOT NULL DEFAULT 'full'",
                "ALTER TABLE user_sessions ADD COLUMN show_continue INTEGER NOT NULL DEFAULT 1",
                "ALTER TABLE user_sessions ADD COLUMN fail_mode TEXT NOT NULL DEFAULT 'prompt'",
            ):
                try:
                    self._conn.execute(alter_sql)
                except sqlite3.OperationalError:
                    pass
            self._conn.execute(
                """
                CREATE TABLE IF NOT EXISTS quest_progress (
                    user_id TEXT NOT NULL,
                    quest_id TEXT NOT NULL,
                    state_json TEXT NOT NULL,
                    step_history_json TEXT NOT NULL,
                    chapter_snapshots_json TEXT NOT NULL,
                    unlocked_endings_json TEXT NOT NULL,
                    choice_history_json TEXT NOT NULL,
                    is_finished INTEGER NOT NULL DEFAULT 0,
                    last_ending_json TEXT,
                    updated_at REAL NOT NULL,
                    PRIMARY KEY (user_id, quest_id)
                )
                """
            )
            self._conn.execute(
                """
                CREATE TABLE IF NOT EXISTS save_slots (
                    user_id TEXT NOT NULL,
                    quest_id TEXT NOT NULL,
                    slot_index INTEGER NOT NULL,
                    scene_id TEXT NOT NULL,
                    chapter_id TEXT NOT NULL,
                    chapter_num INTEGER NOT NULL,
                    chapter_title TEXT NOT NULL,
                    preview_text TEXT NOT NULL,
                    state_json TEXT NOT NULL,
                    step_history_json TEXT NOT NULL,
                    chapter_snapshots_json TEXT NOT NULL,
                    choice_history_json TEXT NOT NULL,
                    last_ending_json TEXT,
                    saved_at REAL NOT NULL,
                    PRIMARY KEY (user_id, quest_id, slot_index)
                )
                """
            )
            self._conn.execute(
                """
                CREATE TABLE IF NOT EXISTS meta_state (
                    user_id TEXT NOT NULL,
                    quest_id TEXT NOT NULL,
                    flags_json TEXT NOT NULL,
                    updated_at REAL NOT NULL,
                    PRIMARY KEY (user_id, quest_id)
                )
                """
            )
            self._conn.commit()

    def get_save_mode(self, user_id: str) -> str:
        with self._lock:
            row = self._conn.execute(
                "SELECT save_mode FROM user_sessions WHERE user_id = ?",
                (str(user_id),),
            ).fetchone()
            mode = (
                row["save_mode"]
                if row and row["save_mode"] in {"full", "endings_only", "none"}
                else "full"
            )
            return mode

    def set_save_mode(self, user_id: str, mode: str) -> None:
        clean = mode if mode in {"full", "endings_only", "none"} else "full"
        with self._lock:
            self._conn.execute(
                """
                INSERT INTO user_sessions (user_id, active_quest, save_mode, updated_at)
                VALUES (?, NULL, ?, ?)
                ON CONFLICT(user_id) DO UPDATE SET
                    save_mode = excluded.save_mode,
                    updated_at = excluded.updated_at
                """,
                (str(user_id), clean, time.time()),
            )
            self._conn.commit()

    def get_show_continue(self, user_id: str) -> bool:
        with self._lock:
            row = self._conn.execute(
                "SELECT show_continue FROM user_sessions WHERE user_id = ?",
                (str(user_id),),
            ).fetchone()
            return (
                True
                if row is None or row["show_continue"] is None
                else bool(row["show_continue"])
            )

    def set_show_continue(self, user_id: str, show: bool) -> None:
        with self._lock:
            self._conn.execute(
                """
                INSERT INTO user_sessions (user_id, active_quest, show_continue, updated_at)
                VALUES (?, NULL, ?, ?)
                ON CONFLICT(user_id) DO UPDATE SET
                    show_continue = excluded.show_continue,
                    updated_at = excluded.updated_at
                """,
                (str(user_id), 1 if show else 0, time.time()),
            )
            self._conn.commit()

    def get_fail_mode(self, user_id: str) -> str:
        with self._lock:
            row = self._conn.execute(
                "SELECT fail_mode FROM user_sessions WHERE user_id = ?",
                (str(user_id),),
            ).fetchone()
            return (
                row["fail_mode"]
                if row and row["fail_mode"] in {"prompt", "auto"}
                else "prompt"
            )

    def set_fail_mode(self, user_id: str, mode: str) -> None:
        clean = mode if mode in {"prompt", "auto"} else "prompt"
        with self._lock:
            self._conn.execute(
                """
                INSERT INTO user_sessions (user_id, active_quest, fail_mode, updated_at)
                VALUES (?, NULL, ?, ?)
                ON CONFLICT(user_id) DO UPDATE SET
                    fail_mode = excluded.fail_mode,
                    updated_at = excluded.updated_at
                """,
                (str(user_id), clean, time.time()),
            )
            self._conn.commit()

    def get_active_quest(self, user_id: str) -> str | None:
        with self._lock:
            row = self._conn.execute(
                "SELECT active_quest FROM user_sessions WHERE user_id = ?",
                (str(user_id),),
            ).fetchone()
            return row["active_quest"] if row else None

    def set_active_quest(self, user_id: str, quest_id: str | None) -> None:
        with self._lock:
            self._conn.execute(
                """
                INSERT INTO user_sessions (user_id, active_quest, updated_at)
                VALUES (?, ?, ?)
                ON CONFLICT(user_id) DO UPDATE SET
                    active_quest = excluded.active_quest,
                    updated_at = excluded.updated_at
                """,
                (str(user_id), quest_id, time.time()),
            )
            self._conn.commit()

    def load_progress(self, user_id: str, quest_id: str) -> dict[str, Any] | None:
        with self._lock:
            row = self._conn.execute(
                "SELECT * FROM quest_progress WHERE user_id = ? AND quest_id = ?",
                (str(user_id), quest_id),
            ).fetchone()
            if not row:
                return None
            return {
                "state": decode_state(json.loads(row["state_json"])),
                "step_history": json.loads(row["step_history_json"]),
                "chapter_snapshots": json.loads(row["chapter_snapshots_json"]),
                "unlocked_endings": json.loads(row["unlocked_endings_json"]),
                "choice_history": json.loads(row["choice_history_json"]),
                "is_finished": bool(row["is_finished"]),
                "last_ending": json.loads(row["last_ending_json"])
                if row["last_ending_json"]
                else None,
            }

    def save_progress(
        self, user_id: str, quest_id: str, record: dict[str, Any]
    ) -> None:
        with self._lock:
            self._conn.execute(
                """
                INSERT INTO quest_progress (
                    user_id, quest_id, state_json, step_history_json,
                    chapter_snapshots_json, unlocked_endings_json, choice_history_json,
                    is_finished, last_ending_json, updated_at
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(user_id, quest_id) DO UPDATE SET
                    state_json = excluded.state_json,
                    step_history_json = excluded.step_history_json,
                    chapter_snapshots_json = excluded.chapter_snapshots_json,
                    unlocked_endings_json = excluded.unlocked_endings_json,
                    choice_history_json = excluded.choice_history_json,
                    is_finished = excluded.is_finished,
                    last_ending_json = excluded.last_ending_json,
                    updated_at = excluded.updated_at
                """,
                (
                    str(user_id),
                    quest_id,
                    json.dumps(encode_state(record["state"]), ensure_ascii=False),
                    json.dumps(record["step_history"], ensure_ascii=False),
                    json.dumps(record["chapter_snapshots"], ensure_ascii=False),
                    json.dumps(record["unlocked_endings"], ensure_ascii=False),
                    json.dumps(record["choice_history"], ensure_ascii=False),
                    1 if record.get("is_finished") else 0,
                    json.dumps(record["last_ending"], ensure_ascii=False)
                    if record.get("last_ending")
                    else None,
                    time.time(),
                ),
            )
            self._conn.commit()

    def list_save_slots(self, user_id: str, quest_id: str) -> dict[int, dict[str, Any]]:
        with self._lock:
            rows = self._conn.execute(
                "SELECT slot_index, scene_id, chapter_id, chapter_num, chapter_title, preview_text, saved_at FROM save_slots WHERE user_id = ? AND quest_id = ?",
                (str(user_id), quest_id),
            ).fetchall()
            return {
                int(r["slot_index"]): {
                    "slot_index": int(r["slot_index"]),
                    "scene_id": r["scene_id"],
                    "chapter_id": r["chapter_id"],
                    "chapter_num": int(r["chapter_num"]),
                    "chapter_title": r["chapter_title"],
                    "preview_text": r["preview_text"],
                    "saved_at": float(r["saved_at"]),
                }
                for r in rows
            }

    def save_slot(
        self,
        user_id: str,
        quest_id: str,
        slot_index: int,
        *,
        scene_id: str,
        chapter_id: str,
        chapter_num: int,
        chapter_title: str,
        preview_text: str,
        record: dict[str, Any],
    ) -> dict[str, Any]:
        now = time.time()
        with self._lock:
            self._conn.execute(
                """
                INSERT INTO save_slots (
                    user_id, quest_id, slot_index, scene_id, chapter_id,
                    chapter_num, chapter_title, preview_text, state_json,
                    step_history_json, chapter_snapshots_json, choice_history_json,
                    last_ending_json, saved_at
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(user_id, quest_id, slot_index) DO UPDATE SET
                    scene_id = excluded.scene_id,
                    chapter_id = excluded.chapter_id,
                    chapter_num = excluded.chapter_num,
                    chapter_title = excluded.chapter_title,
                    preview_text = excluded.preview_text,
                    state_json = excluded.state_json,
                    step_history_json = excluded.step_history_json,
                    chapter_snapshots_json = excluded.chapter_snapshots_json,
                    choice_history_json = excluded.choice_history_json,
                    last_ending_json = excluded.last_ending_json,
                    saved_at = excluded.saved_at
                """,
                (
                    str(user_id),
                    quest_id,
                    int(slot_index),
                    scene_id,
                    chapter_id,
                    int(chapter_num),
                    chapter_title,
                    preview_text,
                    json.dumps(encode_state(record["state"]), ensure_ascii=False),
                    json.dumps(record["step_history"], ensure_ascii=False),
                    json.dumps(record["chapter_snapshots"], ensure_ascii=False),
                    json.dumps(record["choice_history"], ensure_ascii=False),
                    json.dumps(record["last_ending"], ensure_ascii=False)
                    if record.get("last_ending")
                    else None,
                    now,
                ),
            )
            self._conn.commit()
        return {
            "slot_index": int(slot_index),
            "scene_id": scene_id,
            "chapter_id": chapter_id,
            "chapter_num": int(chapter_num),
            "chapter_title": chapter_title,
            "preview_text": preview_text,
            "saved_at": now,
        }

    def load_slot(
        self, user_id: str, quest_id: str, slot_index: int
    ) -> dict[str, Any] | None:
        with self._lock:
            row = self._conn.execute(
                "SELECT * FROM save_slots WHERE user_id = ? AND quest_id = ? AND slot_index = ?",
                (str(user_id), quest_id, int(slot_index)),
            ).fetchone()
            if not row:
                return None
            return {
                "slot_index": int(row["slot_index"]),
                "scene_id": row["scene_id"],
                "chapter_id": row["chapter_id"],
                "chapter_num": int(row["chapter_num"]),
                "chapter_title": row["chapter_title"],
                "preview_text": row["preview_text"],
                "state": decode_state(json.loads(row["state_json"])),
                "step_history": json.loads(row["step_history_json"]),
                "chapter_snapshots": json.loads(row["chapter_snapshots_json"]),
                "choice_history": json.loads(row["choice_history_json"]),
                "last_ending": json.loads(row["last_ending_json"])
                if row["last_ending_json"]
                else None,
                "saved_at": float(row["saved_at"]),
            }

    def get_meta_flags(self, user_id: str, quest_id: str) -> dict[str, Any]:
        with self._lock:
            row = self._conn.execute(
                "SELECT flags_json FROM meta_state WHERE user_id = ? AND quest_id = ?",
                (str(user_id), quest_id),
            ).fetchone()
            if not row or not row["flags_json"]:
                return {}
            raw = json.loads(row["flags_json"])
            return decode_state(raw) if isinstance(raw, dict) else {}

    def save_meta_flags(
        self, user_id: str, quest_id: str, flags: dict[str, Any]
    ) -> None:
        with self._lock:
            self._conn.execute(
                """
                INSERT INTO meta_state (user_id, quest_id, flags_json, updated_at)
                VALUES (?, ?, ?, ?)
                ON CONFLICT(user_id, quest_id) DO UPDATE SET
                    flags_json = excluded.flags_json,
                    updated_at = excluded.updated_at
                """,
                (
                    str(user_id),
                    quest_id,
                    json.dumps(encode_state(flags), ensure_ascii=False),
                    time.time(),
                ),
            )
            self._conn.commit()

    def set_meta_flag(
        self, user_id: str, quest_id: str, key: str, value: Any = True
    ) -> dict[str, Any]:
        with self._lock:
            flags = self.get_meta_flags(str(user_id), quest_id)
            flags[str(key)] = value
            self.save_meta_flags(str(user_id), quest_id, flags)
            return flags

    def checkpoint(self) -> None:
        """Flushes SQLite WAL changes safely to the main database file."""
        with self._lock:
            try:
                self._conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
                self._conn.commit()
            except sqlite3.Error as exc:
                print(f"SQLite checkpoint warning: {exc}")

    def close(self) -> None:
        with self._lock:
            self.checkpoint()
            self._conn.close()


@dataclass
class SceneView:
    quest_id: str
    quest_title: str
    scene_id: str
    chapter_id: str
    chapter_title: str
    text: str
    options: list[tuple[int, str]]
    is_ending_scene: bool = False
    ending_unlocked_now: bool = False
    ending_title: str = ""
    unlocked_count: int = 0
    total_endings: int = 0
    is_finished: bool = False
    can_step_back: bool = False
    can_return_to_fail: bool = False
    fail_scene_id: str = ""
    pending_fail_choice: bool = False
    fail_ending_text: str = ""
    fail_ending_title: str = ""
    missing_scene: bool = False
    messages: list[str] = field(default_factory=list)
    image: str | None = None


@dataclass
class ChoiceResult:
    valid: bool
    stale: bool = False
    error: str = ""
    messages: list[str] = field(default_factory=list)
    sticker: str | None = None
    image: str | None = None
    ending_triggered: bool = False
    ending_text: str = ""
    ending_id: str = ""
    ending_title: str = ""
    ending_is_new: bool = False
    unlocked_count: int = 0
    total_endings: int = 0
    chapter_changed: bool = False
    new_chapter_title: str = ""
    died_in_chapter_id: str = ""
    died_in_chapter_title: str = ""
    auto_rolled_back_to_chapter: bool = False
    pending_fail_choice: bool = False
    can_step_back: bool = False
    can_return_to_fail: bool = False
    fail_scene_id: str = ""
    scene_view: SceneView | None = None


@dataclass
class RollbackResult:
    success: bool
    message: str
    restored_flags_summary: str = ""
    scene_view: SceneView | None = None


def summarize_flags(
    state: dict[str, Any], initial_state: dict[str, Any] | None = None
) -> str:
    """Formats non-trivial changed or active flags/variables for display."""
    base = initial_state or {}
    parts: list[str] = []
    for k, v in state.items():
        if k in INTERNAL_STATE_KEYS:
            continue
        if v is None:
            continue
        if k in base and v == base[k]:
            continue
        parts.append(f"{k}={v}")
    return ", ".join(parts) if parts else "initial"


class QuestEngine:
    """Shared stateful engine powering both Telegram and Console frontends."""

    def __init__(self, quests_dir: str = "quests", db_path: str | None = None):
        self.quests_dir = quests_dir
        if not db_path:
            data_dir = os.getenv("QUEST_DATA_DIR", "data")
            db_path = os.path.join(data_dir, "progress.db")
        self.quests = load_quests(quests_dir)
        self.store = ProgressStore(db_path)
        self._ephemeral_records: dict[tuple[str, str], dict[str, Any]] = {}

    def close(self) -> None:
        self.store.close()

    def get_save_mode(self, user_id: str | int) -> str:
        return self.store.get_save_mode(str(user_id))

    def set_save_mode(self, user_id: str | int, mode: str) -> str:
        uid = str(user_id)
        clean = mode if mode in {"full", "endings_only", "none"} else "full"
        self.store.set_save_mode(uid, clean)
        return clean

    def get_show_continue(self, user_id: str | int) -> bool:
        return self.store.get_show_continue(str(user_id))

    def set_show_continue(self, user_id: str | int, show: bool) -> bool:
        self.store.set_show_continue(str(user_id), bool(show))
        return bool(show)

    def get_fail_mode(self, user_id: str | int) -> str:
        return self.store.get_fail_mode(str(user_id))

    def set_fail_mode(self, user_id: str | int, mode: str) -> str:
        uid = str(user_id)
        clean = mode if mode in {"prompt", "auto"} else "prompt"
        self.store.set_fail_mode(uid, clean)
        return clean

    def _load_record(self, uid: str, quest_id: str) -> dict[str, Any] | None:
        return self.store.load_progress(uid, quest_id)

    def _save_record(self, uid: str, quest_id: str, rec: dict[str, Any]) -> None:
        self.store.save_progress(uid, quest_id, rec)

    def get_active_quest_id(self, user_id: str | int) -> str | None:
        qid = self.store.get_active_quest(str(user_id))
        if qid and qid in self.quests:
            return qid
        return None

    def set_active_quest(self, user_id: str | int, quest_id: str) -> None:
        if quest_id in self.quests:
            self.store.set_active_quest(str(user_id), quest_id)

    def _new_record(
        self,
        qdef: QuestDefinition,
        existing_endings: dict | None = None,
        existing_chapters: dict | None = None,
    ) -> dict[str, Any]:
        initial_state = copy.deepcopy(qdef.data.get("initial_state", {}))
        entry_scene = str(initial_state.get("scene", "scene_1"))
        first_ch = qdef.chapter_for_scene(entry_scene)

        chapters = copy.deepcopy(existing_chapters) if existing_chapters else {}
        chapters[first_ch["id"]] = {
            "chapter_id": first_ch["id"],
            "chapter_order": first_ch["order"],
            "title": first_ch["title"],
            "entry_scene": entry_scene,
            "state": encode_state(initial_state),
            "choices": [],
            "step_history": [],
            "updated_at": time.time(),
        }

        return {
            "state": initial_state,
            "step_history": [],
            "chapter_snapshots": chapters,
            "unlocked_endings": copy.deepcopy(existing_endings)
            if existing_endings
            else {},
            "choice_history": [],
            "is_finished": False,
            "last_ending": None,
        }

    @staticmethod
    def _hydrate_state(
        state: dict[str, Any], initial_state: dict[str, Any]
    ) -> dict[str, Any]:
        for key, default_val in initial_state.items():
            if key not in state:
                state[key] = copy.deepcopy(default_val)
        return state

    def _ensure_record(
        self, user_id: str | int, quest_id: str
    ) -> tuple[QuestDefinition, dict[str, Any]]:
        uid = str(user_id)
        qdef = self.quests[quest_id]
        rec = self._load_record(uid, quest_id)
        if not rec:
            rec = self._new_record(qdef)
            self._save_record(uid, quest_id, rec)
        else:
            self._hydrate_state(rec["state"], qdef.data.get("initial_state", {}))
        return qdef, rec

    def _record_ending_in_mem(
        self,
        qdef: QuestDefinition,
        rec: dict[str, Any],
        ending_id: str,
        title: str,
        is_victory: bool = False,
    ) -> bool:
        unlocked = rec["unlocked_endings"]
        is_new = ending_id not in unlocked
        if is_new:
            unlocked[ending_id] = {
                "id": ending_id,
                "title": title,
                "is_victory": is_victory,
                "unlocked_at": time.time(),
            }
        # Re-count any dynamically triggered ending in catalog only if needed
        if ending_id not in qdef.endings_catalog:
            # Do not silently inflate total unless countable; catalog controls canonical total.
            pass
        return is_new

    def has_resume_state(self, user_id: str | int, quest_id: str) -> bool:
        """True if user already progressed beyond initial state or died/unlocked chapters."""
        if quest_id not in self.quests:
            return False
        rec = self._load_record(str(user_id), quest_id)
        if not rec:
            return False
        qdef = self.quests[quest_id]
        init_scene = qdef.data.get("initial_state", {}).get("scene", "scene_1")
        return bool(
            rec["step_history"]
            or rec["choice_history"]
            or rec["is_finished"]
            or rec.get("last_ending")
            or rec["state"].get("scene") != init_scene
            or len(rec["chapter_snapshots"]) > 1
        )

    def start_quest(
        self, user_id: str | int, quest_id: str, preserve_progress: bool = True
    ) -> SceneView | None:
        if quest_id not in self.quests:
            return None
        uid = str(user_id)
        qdef = self.quests[quest_id]
        existing = self._load_record(uid, quest_id)

        self.store.set_active_quest(uid, quest_id)
        if existing and preserve_progress and not existing.get("is_finished"):
            # Do not wipe saved progress if already initialized; caller handles explicit restart separately
            return self.get_current_view(uid, quest_id)

        rec = self._new_record(
            qdef,
            existing_endings=existing["unlocked_endings"] if existing else None,
            existing_chapters=None,
        )
        self._save_record(uid, quest_id, rec)
        return self.get_current_view(uid, quest_id)

    def restart_quest(
        self,
        user_id: str | int,
        quest_id: str | None = None,
        keep_chapters: bool = False,
    ) -> SceneView | None:
        uid = str(user_id)
        qid = quest_id or self.get_active_quest_id(uid)
        if not qid or qid not in self.quests:
            return None
        qdef = self.quests[qid]
        existing = self._load_record(uid, qid)
        rec = self._new_record(
            qdef,
            existing_endings=existing["unlocked_endings"] if existing else None,
            existing_chapters=(
                existing["chapter_snapshots"] if (existing and keep_chapters) else None
            ),
        )
        self.store.set_active_quest(uid, qid)
        self._save_record(uid, qid, rec)
        return self.get_current_view(uid, qid)

    def get_current_view(
        self, user_id: str | int, quest_id: str | None = None
    ) -> SceneView | None:
        uid = str(user_id)
        qid = quest_id or self.get_active_quest_id(uid)
        if not qid or qid not in self.quests:
            return None

        qdef, rec = self._ensure_record(uid, qid)
        state = rec["state"]
        scene_id = str(
            state.get("scene")
            or qdef.data.get("initial_state", {}).get("scene", "scene_1")
        )
        scenes = qdef.data.get("scenes", {})
        ch = qdef.chapter_for_scene(scene_id)
        fail_rec = rec.get("last_ending")
        pending_fail = bool(
            isinstance(fail_rec, dict) and fail_rec.get("pending_choice")
        )
        if pending_fail:
            fail_ch_id = str(fail_rec.get("chapter_id") or ch["id"])
            fail_ch_title = str(fail_rec.get("chapter_title") or ch["title"])
            return SceneView(
                quest_id=qid,
                quest_title=qdef.title,
                scene_id=str(fail_rec.get("scene_id") or scene_id),
                chapter_id=fail_ch_id,
                chapter_title=fail_ch_title,
                text="",
                options=[],
                unlocked_count=len(rec["unlocked_endings"]),
                total_endings=qdef.total_endings,
                is_finished=False,
                can_step_back=bool(fail_rec.get("step_history")),
                can_return_to_fail=False,
                fail_scene_id=str(fail_rec.get("scene_id") or ""),
                pending_fail_choice=True,
                fail_ending_text=str(fail_rec.get("text") or ""),
                fail_ending_title=str(fail_rec.get("ending_title") or ""),
            )

        can_fail_return = bool(
            isinstance(fail_rec, dict)
            and fail_rec.get("scene_id")
            and fail_rec.get("chapter_id") == ch["id"]
        )
        fail_scene_id = str(fail_rec.get("scene_id", "")) if can_fail_return else ""

        if scene_id not in scenes:
            return SceneView(
                quest_id=qid,
                quest_title=qdef.title,
                scene_id=scene_id,
                chapter_id=ch["id"],
                chapter_title=ch["title"],
                text="Error: scene not found!",
                options=[],
                missing_scene=True,
                can_step_back=bool(rec["step_history"]),
                can_return_to_fail=can_fail_return,
                fail_scene_id=fail_scene_id,
                unlocked_count=len(rec["unlocked_endings"]),
                total_endings=qdef.total_endings,
                is_finished=rec["is_finished"],
            )

        scene_info = scenes[scene_id]
        meta = self.get_meta_flags(uid, qid)
        text, matched_item = eval_text_match(
            scene_info.get("text", ""), state, qdef.data, meta=meta
        )
        raw_val = (
            matched_item.get("value", text) if isinstance(matched_item, dict) else text
        )
        scene_messages = split_text_messages(raw_val)
        if not scene_messages and text:
            scene_messages = [text]
        scene_image = (
            eval_text(scene_info.get("image", ""), state, qdef.data, meta=meta).strip()
            or None
        )

        options_out: list[tuple[int, str]] = []
        for idx, opt in enumerate(scene_info.get("options", [])):
            btn_text = eval_text(opt.get("text", ""), state, qdef.data, meta=meta)
            if btn_text:
                options_out.append((idx, btn_text))

        is_ending_scene = bool(scene_info.get("is_ending")) or scene_id == "epilogue"
        ending_unlocked_now = False
        ending_title = ""
        if is_ending_scene and scene_info.get("countable", True) is not False:
            exp_id = (
                (matched_item.get("ending_id") if matched_item else None)
                or scene_info.get("ending_id")
                or (scene_id if scene_id == "epilogue" else None)
            )
            exp_title = (
                matched_item.get("ending_title") if matched_item else None
            ) or scene_info.get("ending_title")
            eid, etitle = resolve_ending_identity(
                text,
                explicit_id=exp_id,
                explicit_title=exp_title,
                prefix=f"scene_{scene_id}",
            )
            ending_title = etitle
            ending_unlocked_now = self._record_ending_in_mem(
                qdef,
                rec,
                eid,
                etitle,
                is_victory=bool(
                    (matched_item or {}).get(
                        "is_victory", scene_info.get("is_victory", True)
                    )
                ),
            )
            self._save_record(uid, qid, rec)

        return SceneView(
            quest_id=qid,
            quest_title=qdef.title,
            scene_id=scene_id,
            chapter_id=ch["id"],
            chapter_title=ch["title"],
            text=text,
            options=options_out,
            is_ending_scene=is_ending_scene,
            ending_unlocked_now=ending_unlocked_now,
            ending_title=ending_title,
            unlocked_count=len(rec["unlocked_endings"]),
            total_endings=qdef.total_endings,
            is_finished=rec["is_finished"],
            can_step_back=bool(rec["step_history"]),
            can_return_to_fail=can_fail_return,
            fail_scene_id=fail_scene_id,
            messages=scene_messages,
            image=scene_image,
        )

    def choose_option(
        self,
        user_id: str | int,
        scene_id: str,
        opt_idx: int,
        quest_id: str | None = None,
    ) -> ChoiceResult:
        uid = str(user_id)
        qid = quest_id or self.get_active_quest_id(uid)
        if not qid or qid not in self.quests:
            return ChoiceResult(valid=False, error="No quest selected. Use /start")

        qdef, rec = self._ensure_record(uid, qid)
        state = rec["state"]
        current_scene = str(
            state.get("scene")
            or qdef.data.get("initial_state", {}).get("scene", "scene_1")
        )

        fail_rec = rec.get("last_ending")
        if (
            rec.get("is_finished")
            or (isinstance(fail_rec, dict) and fail_rec.get("pending_choice"))
            or current_scene != scene_id
        ):
            return ChoiceResult(
                valid=False,
                stale=True,
                scene_view=self.get_current_view(uid, qid),
            )

        scenes = qdef.data.get("scenes", {})
        if scene_id not in scenes:
            return ChoiceResult(valid=False, error="Scene not found")

        options = scenes[scene_id].get("options", [])
        if opt_idx < 0 or opt_idx >= len(options):
            return ChoiceResult(valid=False, error="Invalid option index")

        option = options[opt_idx]
        meta = self.get_meta_flags(uid, qid)
        meta_before = copy.deepcopy(meta)
        btn_label = (
            eval_text(option.get("text", ""), state, qdef.data, meta=meta)
            or f"Option {opt_idx + 1}"
        )
        prev_ch = qdef.chapter_for_scene(scene_id)

        # Save pre-choice snapshot BEFORE mutating state so death/step rollback restores cleanly
        pre_state_encoded = encode_state(copy.deepcopy(state))
        pre_choices = list(rec["choice_history"])
        rec["step_history"].append(
            {
                "scene_id": scene_id,
                "chapter_id": prev_ch["id"],
                "option_idx": opt_idx,
                "option_text": btn_label,
                "state": pre_state_encoded,
                "choices": pre_choices,
            }
        )
        if len(rec["step_history"]) > MAX_STEP_HISTORY:
            rec["step_history"] = rec["step_history"][-MAX_STEP_HISTORY:]

        # Execute option-level actions
        exec_actions(option.get("actions"), state, qdef.data, meta=meta)
        if meta != meta_before:
            self.store.save_meta_flags(uid, qid, meta)
            meta_before = copy.deepcopy(meta)

        # Record player choice cleanly
        rec["choice_history"].append(
            {
                "scene": scene_id,
                "chapter": prev_ch["title"],
                "choice": btn_label,
            }
        )
        if len(rec["choice_history"]) > MAX_CHOICE_LOG:
            rec["choice_history"] = rec["choice_history"][-MAX_CHOICE_LOG:]

        matched_block = None
        for lb in option.get("logic", []):
            if "condition" in lb:
                if eval_condition(lb["condition"], state, qdef.data, meta=meta):
                    matched_block = lb
                    break
            elif "chance" in lb:
                if random.random() <= float(lb["chance"]):
                    matched_block = lb
                    break
            elif lb.get("default"):
                matched_block = lb
                break

        if not matched_block:
            # No branch matched; keep state consistent and return current scene
            self._save_record(uid, qid, rec)
            return ChoiceResult(
                valid=True,
                scene_view=self.get_current_view(uid, qid),
                can_step_back=bool(rec["step_history"]),
            )

        # Execute logic-block actions (previously ignored by legacy bots!)
        exec_actions(matched_block.get("actions"), state, qdef.data, meta=meta)
        if meta != meta_before:
            self.store.save_meta_flags(uid, qid, meta)

        messages: list[str] = []
        for msg_key in ("message", "transition_text"):
            if matched_block.get(msg_key):
                messages.extend(
                    split_text_messages(
                        eval_text(matched_block[msg_key], state, qdef.data, meta=meta)
                    )
                )
        if isinstance(matched_block.get("messages"), list):
            for m in matched_block["messages"]:
                txt_m = eval_text(m, state, qdef.data, meta=meta)
                if txt_m:
                    messages.extend(split_text_messages(txt_m))

        sticker = matched_block.get("sticker")
        logic_image = (
            eval_text(
                matched_block.get("image", ""), state, qdef.data, meta=meta
            ).strip()
            or None
        )

        if "ending" in matched_block:
            ending_text = eval_text(
                matched_block["ending"], state, qdef.data, meta=meta
            )
            countable = matched_block.get("countable", True) is not False
            eid, etitle = resolve_ending_identity(
                ending_text,
                explicit_id=matched_block.get("ending_id"),
                explicit_title=matched_block.get("ending_title"),
            )
            sec_cfg = matched_block.get("secret")
            if isinstance(sec_cfg, dict):
                sec_flag = str(sec_cfg.get("flag") or "").strip()
                if sec_flag and meta.get(sec_flag) and sec_cfg.get("resolved_text"):
                    ending_text = eval_text(
                        sec_cfg["resolved_text"], state, qdef.data, meta=meta
                    )
            is_new = False
            if countable:
                is_new = self._record_ending_in_mem(
                    qdef,
                    rec,
                    eid,
                    etitle,
                    is_victory=bool(matched_block.get("is_victory", False)),
                )

            # Save exact pre-death checkpoint so user can return to the fail scene
            pre_fail_steps = list(rec["step_history"])
            if pre_fail_steps:
                pre_fail_steps.pop()
            fail_mode = self.get_fail_mode(uid)
            is_prompt_mode = fail_mode == "prompt"
            fail_record = {
                "scene_id": scene_id,
                "chapter_id": prev_ch["id"],
                "chapter_title": prev_ch["title"],
                "state": pre_state_encoded,
                "choices": pre_choices,
                "step_history": pre_fail_steps,
                "ending_id": eid,
                "ending_title": etitle,
                "text": ending_text,
                "sticker": sticker,
                "pending_choice": is_prompt_mode,
            }

            auto_rolled = False
            if is_prompt_mode:
                rec["state"]["scene"] = scene_id
                rec["is_finished"] = False
                rec["last_ending"] = fail_record
            else:
                # Automatically roll back to the start of the chapter where the player failed
                ch_snap = rec["chapter_snapshots"].get(prev_ch["id"])
                if ch_snap:
                    rec["state"] = self._hydrate_state(
                        decode_state(copy.deepcopy(ch_snap["state"])),
                        qdef.data.get("initial_state", {}),
                    )
                    rec["state"]["scene"] = ch_snap["entry_scene"]
                    rec["choice_history"] = list(ch_snap.get("choices", []))
                    rec["step_history"] = list(ch_snap.get("step_history", []))
                    rec["is_finished"] = False
                    rec["last_ending"] = fail_record
                    auto_rolled = True
                else:
                    rec["is_finished"] = True
                    rec["last_ending"] = fail_record

            self._save_record(uid, qid, rec)
            view = self.get_current_view(uid, qid)
            return ChoiceResult(
                valid=True,
                messages=messages,
                sticker=sticker,
                image=logic_image,
                ending_triggered=True,
                ending_text=ending_text,
                ending_id=eid,
                ending_title=etitle,
                ending_is_new=is_new,
                unlocked_count=len(rec["unlocked_endings"]),
                total_endings=qdef.total_endings,
                died_in_chapter_id=prev_ch["id"],
                died_in_chapter_title=prev_ch["title"],
                auto_rolled_back_to_chapter=auto_rolled,
                pending_fail_choice=is_prompt_mode,
                can_step_back=bool(rec["step_history"]),
                can_return_to_fail=not is_prompt_mode,
                fail_scene_id=scene_id,
                scene_view=view,
            )

        if "next" in matched_block:
            next_scene = str(matched_block["next"])
            state["scene"] = next_scene
            init_scene = qdef.data.get("initial_state", {}).get("scene", "scene_1")
            if scene_id == "epilogue" and next_scene == init_scene:
                rec["choice_history"] = []
                rec["step_history"] = []
                rec["chapter_snapshots"] = {}
            rec["is_finished"] = False
            rec["last_ending"] = None

            next_ch = qdef.chapter_for_scene(next_scene)
            chapter_changed = next_ch["id"] != prev_ch["id"]
            if chapter_changed or next_ch["id"] not in rec["chapter_snapshots"]:
                rec["chapter_snapshots"][next_ch["id"]] = {
                    "chapter_id": next_ch["id"],
                    "chapter_order": next_ch["order"],
                    "title": next_ch["title"],
                    "entry_scene": next_scene,
                    "state": encode_state(copy.deepcopy(state)),
                    "choices": list(rec["choice_history"]),
                    "step_history": list(rec["step_history"][-15:]),
                    "updated_at": time.time(),
                }

            self._save_record(uid, qid, rec)
            view = self.get_current_view(uid, qid)
            target_scene = scenes.get(next_scene, {})
            is_end_target = next_scene == "epilogue" or (view and view.is_ending_scene)
            target_sticker = sticker or (
                target_scene.get("sticker") if isinstance(target_scene, dict) else None
            )
            return ChoiceResult(
                valid=True,
                messages=messages,
                sticker=target_sticker if is_end_target else None,
                image=logic_image,
                chapter_changed=chapter_changed,
                new_chapter_title=next_ch["title"] if chapter_changed else "",
                can_step_back=bool(rec["step_history"]),
                scene_view=view,
            )

        rec["last_ending"] = None
        self._save_record(uid, qid, rec)
        return ChoiceResult(
            valid=True,
            messages=messages,
            scene_view=self.get_current_view(uid, qid),
            can_step_back=bool(rec["step_history"]),
        )

    def rollback_to_fail(
        self, user_id: str | int, quest_id: str | None = None
    ) -> RollbackResult:
        """Restores exact scene and state right before the last fail choice."""
        uid = str(user_id)
        qid = quest_id or self.get_active_quest_id(uid)
        if not qid or qid not in self.quests:
            return RollbackResult(success=False, message="Quest not found.")

        qdef, rec = self._ensure_record(uid, qid)
        fail_rec = rec.get("last_ending")
        if not isinstance(fail_rec, dict) or not fail_rec.get("scene_id"):
            return RollbackResult(
                success=False, message="No saved fail spot available."
            )

        cur_scene = str(
            rec["state"].get("scene")
            or qdef.data.get("initial_state", {}).get("scene", "scene_1")
        )
        cur_ch = qdef.chapter_for_scene(cur_scene)
        if fail_rec.get("chapter_id") != cur_ch["id"]:
            return RollbackResult(
                success=False,
                message="Cannot return to a fail spot from another chapter.",
            )

        rec["state"] = self._hydrate_state(
            decode_state(copy.deepcopy(fail_rec["state"])),
            qdef.data.get("initial_state", {}),
        )
        rec["state"]["scene"] = fail_rec["scene_id"]
        rec["choice_history"] = list(fail_rec.get("choices", []))
        rec["step_history"] = list(fail_rec.get("step_history", []))
        rec["is_finished"] = False
        rec["last_ending"] = None
        self._save_record(uid, qid, rec)

        view = self.get_current_view(uid, qid)
        flags_txt = summarize_flags(rec["state"], qdef.data.get("initial_state"))
        return RollbackResult(
            success=True,
            message=f"Returned to fail spot (scene: {fail_rec['scene_id']}).",
            restored_flags_summary=flags_txt,
            scene_view=view,
        )

    def rollback_to_death(
        self, user_id: str | int, quest_id: str | None = None
    ) -> RollbackResult:
        """Rolls back one step right before the last choice (or fail checkpoint if active)."""
        uid = str(user_id)
        qid = quest_id or self.get_active_quest_id(uid)
        if not qid or qid not in self.quests:
            return RollbackResult(success=False, message="Quest not found.")

        qdef, rec = self._ensure_record(uid, qid)
        if rec.get("last_ending"):
            return self.rollback_to_fail(uid, qid)
        if not rec["step_history"]:
            return RollbackResult(
                success=False,
                message="No saved step to roll back — use the chapter manager or /start.",
            )

        snap = rec["step_history"].pop()
        rec["state"] = self._hydrate_state(
            decode_state(snap["state"]), qdef.data.get("initial_state", {})
        )
        rec["choice_history"] = list(snap.get("choices", []))
        rec["is_finished"] = False
        rec["last_ending"] = None
        self._save_record(uid, qid, rec)

        view = self.get_current_view(uid, qid)
        flags_txt = summarize_flags(rec["state"], qdef.data.get("initial_state"))
        return RollbackResult(
            success=True,
            message=f"Rolled back one step (scene: {snap['scene_id']}).",
            restored_flags_summary=flags_txt,
            scene_view=view,
        )

    def rollback_to_chapter(
        self, user_id: str | int, chapter_id: str, quest_id: str | None = None
    ) -> RollbackResult:
        """Restores state, choices, and flags from the latest entry snapshot of any unlocked chapter."""
        uid = str(user_id)
        qid = quest_id or self.get_active_quest_id(uid)
        if not qid or qid not in self.quests:
            return RollbackResult(success=False, message="Quest not found.")

        qdef, rec = self._ensure_record(uid, qid)
        target_ch = next((c for c in qdef.chapters if c["id"] == chapter_id), None)
        snap = rec["chapter_snapshots"].get(chapter_id)
        if not target_ch or not snap:
            return RollbackResult(
                success=False, message="This chapter is not unlocked in your saves yet."
            )

        rec["state"] = self._hydrate_state(
            decode_state(copy.deepcopy(snap["state"])),
            qdef.data.get("initial_state", {}),
        )
        rec["state"]["scene"] = snap["entry_scene"]
        rec["choice_history"] = list(snap.get("choices", []))
        rec["step_history"] = list(snap.get("step_history", []))
        rec["is_finished"] = False
        rec["last_ending"] = None
        self._save_record(uid, qid, rec)

        view = self.get_current_view(uid, qid)
        flags_txt = summarize_flags(rec["state"], qdef.data.get("initial_state"))
        return RollbackResult(
            success=True,
            message=f"Switched to chapter «{snap['title']}» (entry: {snap['entry_scene']}).",
            restored_flags_summary=flags_txt,
            scene_view=view,
        )

    def rollback_to_current_chapter(
        self, user_id: str | int, quest_id: str | None = None
    ) -> RollbackResult:
        """Rolls back to the start of the chapter where the player is currently playing."""
        uid = str(user_id)
        qid = quest_id or self.get_active_quest_id(uid)
        if not qid or qid not in self.quests:
            return RollbackResult(success=False, message="Quest not found.")

        qdef, rec = self._ensure_record(uid, qid)
        fail_rec = rec.get("last_ending")
        if (
            isinstance(fail_rec, dict)
            and fail_rec.get("chapter_id")
            and fail_rec["chapter_id"] in rec.get("chapter_snapshots", {})
        ):
            ch_id = str(fail_rec["chapter_id"])
        else:
            scene_id = str(
                rec["state"].get("scene")
                or qdef.data.get("initial_state", {}).get("scene", "scene_1")
            )
            ch_id = qdef.chapter_for_scene(scene_id)["id"]
        return self.rollback_to_chapter(uid, ch_id, qid)

    def get_chapters_overview(
        self, user_id: str | int, quest_id: str | None = None
    ) -> list[dict[str, Any]]:
        """Returns chronological chapters; any previously unlocked chapter allows jumping to its latest-entry snapshot."""
        uid = str(user_id)
        qid = quest_id or self.get_active_quest_id(uid)
        if not qid or qid not in self.quests:
            return []

        qdef, rec = self._ensure_record(uid, qid)
        cur_scene = str(
            rec["state"].get("scene")
            or qdef.data.get("initial_state", {}).get("scene", "scene_1")
        )
        cur_ch = qdef.chapter_for_scene(cur_scene)

        items: list[dict[str, Any]] = []
        for ch in qdef.chapters:
            snap = rec["chapter_snapshots"].get(ch["id"])
            flags_summary = ""
            if snap:
                snap_state = decode_state(snap["state"])
                flags_summary = summarize_flags(
                    snap_state, qdef.data.get("initial_state")
                )
            can_rollback = snap is not None
            items.append(
                {
                    "id": ch["id"],
                    "title": ch["title"],
                    "unlocked": snap is not None,
                    "can_rollback": can_rollback,
                    "is_current": ch["id"] == cur_ch["id"],
                    "entry_scene": snap["entry_scene"] if snap else ch["start_scene"],
                    "flags_summary": flags_summary,
                    "choices_count": len(snap.get("choices", [])) if snap else 0,
                }
            )
        return items

    def list_save_slots(
        self, user_id: str | int, quest_id: str | None = None
    ) -> list[dict[str, Any]]:
        """Returns slots 1..3 metadata for the active/specified quest."""
        uid = str(user_id)
        qid = quest_id or self.get_active_quest_id(uid)
        if not qid or qid not in self.quests:
            return []
        saved = self.store.list_save_slots(uid, qid)
        out: list[dict[str, Any]] = []
        for idx in (1, 2, 3):
            entry = saved.get(idx)
            out.append(
                {
                    "slot_index": idx,
                    "empty": entry is None,
                    **(entry or {}),
                }
            )
        return out

    def save_to_slot(
        self, user_id: str | int, slot_index: int, quest_id: str | None = None
    ) -> dict[str, Any] | None:
        """Saves current quest state into slot 1..3 for this user+quest."""
        if slot_index not in (1, 2, 3):
            return None
        uid = str(user_id)
        qid = quest_id or self.get_active_quest_id(uid)
        if not qid or qid not in self.quests:
            return None

        qdef, rec = self._ensure_record(uid, qid)
        view = self.get_current_view(uid, qid)
        scene_id = (
            view.scene_id if view else str(rec["state"].get("scene") or "scene_1")
        )
        ch = qdef.chapter_for_scene(scene_id)
        raw_text = (
            view.fail_ending_text
            if (view and view.pending_fail_choice and view.fail_ending_text)
            else (view.text if view else "")
        )
        preview = extract_slot_preview(raw_text)
        return self.store.save_slot(
            uid,
            qid,
            slot_index,
            scene_id=scene_id,
            chapter_id=ch["id"],
            chapter_num=int(ch["order"]) + 1,
            chapter_title=ch["title"],
            preview_text=preview,
            record=rec,
        )

    def load_from_slot(
        self, user_id: str | int, slot_index: int, quest_id: str | None = None
    ) -> RollbackResult:
        """Loads saved progress from slot 1..3 while preserving unlocked endings."""
        if slot_index not in (1, 2, 3):
            return RollbackResult(success=False, message="Invalid slot.")
        uid = str(user_id)
        qid = quest_id or self.get_active_quest_id(uid)
        if not qid or qid not in self.quests:
            return RollbackResult(success=False, message="Quest not found.")

        qdef, rec = self._ensure_record(uid, qid)
        slot = self.store.load_slot(uid, qid, slot_index)
        if not slot:
            return RollbackResult(success=False, message="This save slot is empty.")

        rec["state"] = self._hydrate_state(
            copy.deepcopy(slot["state"]), qdef.data.get("initial_state", {})
        )
        rec["step_history"] = list(slot.get("step_history", []))
        rec["chapter_snapshots"] = copy.deepcopy(slot.get("chapter_snapshots", {}))
        rec["choice_history"] = list(slot.get("choice_history", []))
        rec["last_ending"] = copy.deepcopy(slot.get("last_ending"))
        rec["is_finished"] = False
        self._save_record(uid, qid, rec)

        view = self.get_current_view(uid, qid)
        flags_txt = summarize_flags(rec["state"], qdef.data.get("initial_state"))
        return RollbackResult(
            success=True,
            message=f"Loaded save slot {slot_index} (chapter {slot['chapter_num']}).",
            restored_flags_summary=flags_txt,
            scene_view=view,
        )

    def get_endings_overview(
        self, user_id: str | int, quest_id: str | None = None
    ) -> dict[str, Any] | None:
        uid = str(user_id)
        qid = quest_id or self.get_active_quest_id(uid)
        if not qid or qid not in self.quests:
            return None

        qdef, rec = self._ensure_record(uid, qid)
        unlocked = rec["unlocked_endings"]
        catalog = qdef.endings_catalog
        unlocked_items: list[dict[str, Any]] = []
        by_ch: dict[str, dict[str, Any]] = {
            ch["id"]: {
                "id": ch["id"],
                "title": ch["title"],
                "total_count": 0,
                "unlocked_count": 0,
                "unlocked_items": [],
            }
            for ch in qdef.chapters
        }
        default_ch_id = qdef.chapters[0]["id"] if qdef.chapters else "ch1"
        for eid, meta in catalog.items():
            ch_id = meta.get("chapter_id") or default_ch_id
            ch_title = meta.get("chapter_title") or ch_id
            if ch_id not in by_ch:
                by_ch[ch_id] = {
                    "id": ch_id,
                    "title": ch_title,
                    "total_count": 0,
                    "unlocked_count": 0,
                    "unlocked_items": [],
                }
            by_ch[ch_id]["total_count"] += 1
            if eid in unlocked:
                item = {
                    "id": eid,
                    "title": meta["title"],
                    "text": meta.get("text", ""),
                    "is_victory": meta.get("is_victory", False),
                    "chapter_id": ch_id,
                    "chapter_title": ch_title,
                }
                unlocked_items.append(item)
                by_ch[ch_id]["unlocked_count"] += 1
                by_ch[ch_id]["unlocked_items"].append(item)
        # Include any non-catalog dynamic endings if ever triggered
        for eid, umeta in unlocked.items():
            if eid not in catalog:
                item = {
                    "id": eid,
                    "title": umeta.get("title", eid),
                    "text": umeta.get("text", ""),
                    "is_victory": umeta.get("is_victory", False),
                    "chapter_id": default_ch_id,
                    "chapter_title": by_ch.get(default_ch_id, {}).get(
                        "title", default_ch_id
                    ),
                }
                unlocked_items.append(item)
                if default_ch_id in by_ch:
                    by_ch[default_ch_id]["unlocked_count"] += 1
                    by_ch[default_ch_id]["unlocked_items"].append(item)

        unlocked_items = [
            it
            for _, it in sorted(
                enumerate(unlocked_items),
                key=lambda pair: _ending_sort_key(pair[1], pair[0]),
            )
        ]
        for ch_entry in by_ch.values():
            ch_entry["unlocked_items"] = [
                it
                for _, it in sorted(
                    enumerate(ch_entry["unlocked_items"]),
                    key=lambda pair: _ending_sort_key(pair[1], pair[0]),
                )
            ]

        total = qdef.total_endings
        unlocked_count = len(unlocked)
        pct = int(round((unlocked_count / total) * 100)) if total > 0 else 0
        return {
            "quest_id": qid,
            "quest_title": qdef.title,
            "unlocked_count": unlocked_count,
            "total_endings": total,
            "locked_count": max(0, total - unlocked_count),
            "percent": pct,
            "unlocked_items": unlocked_items,
            "chapters": list(by_ch.values()),
        }

    def get_ending_detail(
        self, user_id: str | int, ending_id: str, quest_id: str | None = None
    ) -> dict[str, Any] | None:
        uid = str(user_id)
        qid = quest_id or self.get_active_quest_id(uid)
        if not qid or qid not in self.quests:
            return None
        qdef, rec = self._ensure_record(uid, qid)
        if ending_id not in rec["unlocked_endings"]:
            return None
        meta_entry = (
            qdef.endings_catalog.get(ending_id) or rec["unlocked_endings"][ending_id]
        )
        meta_flags = self.get_meta_flags(uid, qid)
        text = meta_entry.get("text", "")
        sec = meta_entry.get("secret")
        if isinstance(sec, dict):
            sec_flag = str(sec.get("flag") or "").strip()
            if sec_flag and meta_flags.get(sec_flag) and sec.get("resolved_text"):
                text = eval_text(
                    sec["resolved_text"], rec["state"], qdef.data, meta=meta_flags
                )
        return {
            "id": ending_id,
            "title": meta_entry.get("title", ending_id),
            "text": text,
            "sticker": meta_entry.get("sticker", ""),
            "image": meta_entry.get("image", ""),
            "is_victory": meta_entry.get("is_victory", False),
        }

    def get_meta_flags(
        self, user_id: str | int, quest_id: str | None = None
    ) -> dict[str, Any]:
        uid = str(user_id)
        qid = quest_id or self.get_active_quest_id(uid)
        if not qid:
            return {}
        return self.store.get_meta_flags(uid, qid)

    def set_meta_flag(
        self,
        user_id: str | int,
        key: str,
        value: Any = True,
        quest_id: str | None = None,
    ) -> dict[str, Any]:
        uid = str(user_id)
        qid = quest_id or self.get_active_quest_id(uid)
        if not qid:
            return {}
        return self.store.set_meta_flag(uid, qid, key, value)

    def get_last_fail_ending_id(
        self, user_id: str | int, quest_id: str | None = None
    ) -> str | None:
        uid = str(user_id)
        qid = quest_id or self.get_active_quest_id(uid)
        if not qid or qid not in self.quests:
            return None
        _, rec = self._ensure_record(uid, qid)
        fail_rec = rec.get("last_ending")
        if isinstance(fail_rec, dict) and fail_rec.get("ending_id"):
            return str(fail_rec["ending_id"])
        return None

    def submit_secret_word(
        self,
        user_id: str | int,
        raw_text: str,
        quest_id: str | None = None,
        ending_id: str | None = None,
    ) -> dict[str, Any] | None:
        """Checks if player typed a secret anomaly word for the active/last fail ending."""
        uid = str(user_id)
        qid = quest_id or self.get_active_quest_id(uid)
        if not qid or qid not in self.quests:
            return None
        qdef, rec = self._ensure_record(uid, qid)
        eid = ending_id or self.get_last_fail_ending_id(uid, qid)
        if not eid:
            return None
        meta_entry = qdef.endings_catalog.get(eid)
        if not meta_entry:
            return None
        sec = meta_entry.get("secret")
        if not isinstance(sec, dict):
            return None

        def _norm_tok(val: str) -> tuple[str, str]:
            cleaned = (
                re.sub(r"\s+", " ", str(val or "")).strip().lower().strip(".,!?:;\"'«»")
            )
            compact = re.sub(r"[\s_\-]+", "", cleaned)
            return cleaned, compact

        in_clean, in_compact = _norm_tok(raw_text)
        if not in_compact:
            return None

        raw_words = sec.get("words")
        if isinstance(raw_words, str):
            candidates = [w.strip() for w in raw_words.split(",") if w.strip()]
        elif isinstance(raw_words, list):
            candidates = [str(w).strip() for w in raw_words if str(w).strip()]
        else:
            candidates = []
        if sec.get("word"):
            candidates.append(str(sec["word"]).strip())

        matched = False
        for cand in candidates:
            c_clean, c_compact = _norm_tok(cand)
            if c_compact and (in_clean == c_clean or in_compact == c_compact):
                matched = True
                break
        if not matched:
            return None

        flag_name = str(sec.get("flag") or "").strip()
        meta_flags = self.get_meta_flags(uid, qid)
        already_solved = bool(flag_name and meta_flags.get(flag_name))
        if flag_name:
            meta_flags = self.store.set_meta_flag(uid, qid, flag_name, True)
        resolved = eval_text(
            sec.get("resolved_text") or meta_entry.get("text", ""),
            rec["state"],
            qdef.data,
            meta=meta_flags,
        )
        return {
            "matched": True,
            "already_solved": already_solved,
            "ending_id": eid,
            "flag": flag_name,
            "resolved_text": resolved,
            "sticker": sec.get("sticker") or meta_entry.get("sticker", ""),
            "meta": meta_flags,
        }

    def get_status_summary(
        self, user_id: str | int, quest_id: str | None = None
    ) -> dict[str, Any] | None:
        uid = str(user_id)
        qid = quest_id or self.get_active_quest_id(uid)
        if not qid or qid not in self.quests:
            return None

        qdef, rec = self._ensure_record(uid, qid)
        cur_scene = str(rec["state"].get("scene") or "")
        ch = qdef.chapter_for_scene(cur_scene)
        return {
            "quest_id": qid,
            "quest_title": qdef.title,
            "scene_id": cur_scene,
            "chapter_id": ch["id"],
            "chapter_title": ch["title"],
            "is_finished": rec["is_finished"],
            "flags_summary": summarize_flags(
                rec["state"], qdef.data.get("initial_state")
            ),
            "recent_choices": rec["choice_history"][-10:],
            "total_choices": len(rec["choice_history"]),
            "unlocked_chapters": len(rec["chapter_snapshots"]),
            "total_chapters": len(qdef.chapters),
            "unlocked_endings": len(rec["unlocked_endings"]),
            "total_endings": qdef.total_endings,
            "can_step_back": bool(rec["step_history"]),
        }
