"""Interactive CLI runner powered by QuestEngine with slots, chapters, endings viewer, settings, and secret word input."""

from __future__ import annotations

import os
import re
import sys
import textwrap
from datetime import datetime
from quest_engine import QuestEngine, SceneView, strip_ending_title_prefix

CONSOLE_USER_ID = "console_local"


def _format_console_text(raw: str) -> str:
    """Renders *italic* and ~~strikethrough~~ using ANSI styles on TTYs, preserving markers otherwise."""
    text = str(raw or "")
    if sys.stdout.isatty():
        text = re.sub(r"~~([^~\n]+?)~~", "\033[9m\\1\033[0m", text)
        text = re.sub(r"\*([^*\n]+?)\*", "\033[3m\\1\033[0m", text)
    return text


def _print_scene(view: SceneView) -> None:
    print("\n" + "=" * 56)
    print(f"CHAPTER: {view.chapter_title}  |  SCENE: {view.scene_id}")
    print("-" * 56)
    if getattr(view, "pending_fail_choice", False):
        prompt = view.fail_ending_text or view.fail_ending_title or "Choose an action below:"
        print(_format_console_text(prompt))
        print("-" * 56)
        print("  [1] 🔄 From start (chapter start)")
        print("  [2] ↩️ Back (right before fail)")
        print("-" * 56)
        print("Commands: [c] chapters | [e] endings | [v] save | [l] load | [o] settings | [s] status | [r] restart | [q] quit")
        return

    if view.image:
        print(f"[Image: {view.image}]")
    parts = [m for m in (getattr(view, "messages", None) or [view.text]) if str(m).strip()]
    if not parts:
        parts = [view.text]
    for idx, part in enumerate(parts):
        if idx > 0:
            print("-" * 24)
        print(_format_console_text(part))
    print("-" * 56)
    for disp_idx, (_, btn_text) in enumerate(view.options, 1):
        wrapped = textwrap.fill(btn_text, width=56, subsequent_indent="      ")
        print(f"  [{disp_idx}] {wrapped}")
    if view.can_return_to_fail:
        print(f"  [f] Return to fail spot ({view.fail_scene_id})")
    print("-" * 56)
    print("Commands: [b] back | [c] chapters | [e] endings | [v] save | [l] load | [o] settings | [s] status | [r] restart | [q] quit")

    if view.is_ending_scene and view.total_endings > 0:
        print(f"Endings: {view.unlocked_count}/{view.total_endings} ({view.ending_title})")


def _handle_chapters_cli(engine: QuestEngine, quest_id: str) -> None:
    chapters = engine.get_chapters_overview(CONSOLE_USER_ID, quest_id)
    print("\n" + "-" * 56)
    print("CHAPTERS (jump to any unlocked chapter; state & choices reflect last entry)")
    print("-" * 56)
    available = [ch for ch in chapters if ch["can_rollback"]]
    for idx, ch in enumerate(chapters, 1):
        if ch["can_rollback"]:
            cur = " [CURRENT]" if ch["is_current"] else ""
            print(f"[{idx}] {ch['title']}{cur}")
            print(f"    entry: {ch['entry_scene']} | choices: {ch['choices_count']} | flags: {ch['flags_summary']}")
        else:
            print(f"[{idx}] {ch['title']} (locked)")
    if not available:
        return
    raw = input("Enter unlocked chapter number (or Enter to cancel): ").strip()
    if not raw:
        return
    try:
        num = int(raw) - 1
        if 0 <= num < len(chapters):
            res = engine.rollback_to_chapter(CONSOLE_USER_ID, chapters[num]["id"], quest_id)
            print(f"\n{res.message}")
            if res.success:
                print(f"Flags: {res.restored_flags_summary}")
        else:
            print("Chapter not found.")
    except ValueError:
        print("Invalid input.")


def _handle_slots_cli(engine: QuestEngine, quest_id: str, mode: str = "save") -> None:
    clean_mode = "load" if mode == "load" else "save"
    slots = engine.list_save_slots(CONSOLE_USER_ID, quest_id)
    divider = "────────────────────"
    print("\n" + divider)
    print("💾 SAVE SLOTS")
    print(divider)
    selectable: set[int] = set()
    for s in slots:
        idx = int(s["slot_index"])
        print(f"Slot {idx}")
        if s["empty"]:
            print("  Empty")
            if clean_mode == "save":
                selectable.add(idx)
        else:
            ts = datetime.fromtimestamp(float(s["saved_at"])).strftime("%H:%M %d.%m.%Y")
            print(f"  {s['preview_text']}")
            print(f"  Chapter {int(s['chapter_num'])} · {ts}")
            selectable.add(idx)
        print(divider)

    if clean_mode == "load" and not selectable:
        print("No saved slots yet.")
        return

    prompt = "Choose slot (1-3) to save (or Enter to cancel): " if clean_mode == "save" else f"Choose slot {sorted(selectable)} to load (or Enter to cancel): "
    raw = input(prompt).strip()
    if not raw:
        return
    try:
        slot_idx = int(raw)
    except ValueError:
        print("Invalid slot number.")
        return

    if slot_idx not in selectable:
        print("That slot is not available.")
        return

    if clean_mode == "save":
        saved = engine.save_to_slot(CONSOLE_USER_ID, slot_idx, quest_id)
        if saved:
            print(f"✅ Saved to slot {slot_idx} (Chapter {saved['chapter_num']}).")
        else:
            print("Failed to save slot.")
    else:
        res = engine.load_from_slot(CONSOLE_USER_ID, slot_idx, quest_id)
        print(f"\n{res.message}" + (f" | Flags: {res.restored_flags_summary}" if res.success else ""))


def _handle_endings_cli(engine: QuestEngine, quest_id: str) -> None:
    info = engine.get_endings_overview(CONSOLE_USER_ID, quest_id)
    if not info:
        print("\nEndings data is unavailable.")
        return

    print("\n" + "-" * 56)
    print(f"ENDINGS: {info['unlocked_count']}/{info['total_endings']} ({info['percent']}%)")
    print("-" * 56)
    chapters = info.get("chapters") or []
    items = info["unlocked_items"]
    if len(chapters) > 1:
        for idx, ch in enumerate(chapters, 1):
            print(f"  [{idx}] {ch['title']} ({ch['unlocked_count']}/{ch['total_count']})")
        print("  [0] All unlocked")
        raw_ch = input("Choose chapter number (or Enter to cancel): ").strip()
        if not raw_ch:
            return
        if raw_ch != "0":
            try:
                ch_idx = int(raw_ch) - 1
                if 0 <= ch_idx < len(chapters):
                    items = chapters[ch_idx]["unlocked_items"]
                    print(f"\n📖 {chapters[ch_idx]['title']}")
                else:
                    print("Chapter not found.")
                    return
            except ValueError:
                print("Invalid input.")
                return

    if not items:
        print("No endings unlocked here yet.")
        return

    for idx, item in enumerate(items, 1):
        tag = "[Victory] " if item.get("is_victory") else ""
        print(f"  [{idx}] {tag}{item['title']}")

    raw_end = input("Enter ending number for details (or Enter to go back): ").strip()
    if not raw_end:
        return
    try:
        e_idx = int(raw_end) - 1
        if 0 <= e_idx < len(items):
            detail = engine.get_ending_detail(CONSOLE_USER_ID, items[e_idx]["id"], quest_id)
            if detail:
                print("\n" + "=" * 56)
                print(detail["title"])
                print("-" * 56)
                if detail.get("image"):
                    print(f"[Image: {detail['image']}]")
                clean_detail_text = strip_ending_title_prefix(detail["title"], detail.get("text", ""))
                if clean_detail_text:
                    print(_format_console_text(clean_detail_text))
                if detail.get("sticker"):
                    print(f"[Sticker: {detail['sticker']}]")
                print("=" * 56)
        else:
            print("Ending not found.")
    except ValueError:
        print("Invalid input.")


def _handle_settings_cli(engine: QuestEngine) -> None:
    fail_mode = engine.get_fail_mode(CONSOLE_USER_ID)
    save_mode = engine.get_save_mode(CONSOLE_USER_ID)
    print("\n" + "-" * 56)
    print("⚙️ SETTINGS")
    print(f"  Fail mode: {fail_mode} ('prompt' = From start / Back; 'auto' = auto-restart chapter)")
    print(f"  History mode (TG): {save_mode}")
    print("  [1] Toggle fail mode (prompt <-> auto)")
    print("  [2] Full history  [3] Endings only  [4] No history")
    raw = input("Choose setting (or Enter to cancel): ").strip()
    if raw == "1":
        nxt = "auto" if fail_mode == "prompt" else "prompt"
        engine.set_fail_mode(CONSOLE_USER_ID, nxt)
        print(f"Fail mode set to: {nxt}")
    elif raw == "2":
        engine.set_save_mode(CONSOLE_USER_ID, "full")
        print("History mode set to: full")
    elif raw == "3":
        engine.set_save_mode(CONSOLE_USER_ID, "endings_only")
        print("History mode set to: endings_only")
    elif raw == "4":
        engine.set_save_mode(CONSOLE_USER_ID, "none")
        print("History mode set to: none")


def play_console() -> None:
    db_path = os.getenv("QUEST_DB_PATH") or os.path.join(os.getenv("QUEST_DATA_DIR", "data"), "progress.db")
    engine = QuestEngine(quests_dir=os.getenv("QUESTS_DIR", "quests"), db_path=db_path)

    if not engine.quests:
        print("Error: No quests loaded in quests/ directory")
        engine.close()
        return

    try:
        if len(engine.quests) == 1:
            quest_id = next(iter(engine.quests))
            print(f"Loaded quest: {engine.quests[quest_id].title}")
        else:
            print("\nAvailable quests:")
            quests_list = list(engine.quests.items())
            for idx, (_, qdef) in enumerate(quests_list, 1):
                print(f"[{idx}] {qdef.title} ({qdef.total_endings} endings)")
            while True:
                try:
                    choice = int(input("\nChoose a quest (number): ")) - 1
                    if 0 <= choice < len(quests_list):
                        quest_id = quests_list[choice][0]
                        break
                    print("Quest not found!")
                except ValueError:
                    print("Please enter a number!")

        engine.set_active_quest(CONSOLE_USER_ID, quest_id)
        if engine.has_resume_state(CONSOLE_USER_ID, quest_id):
            ans = input("Saved progress found. Continue? (y/n): ").strip().lower()
            if ans in {"y", "yes", ""}:
                engine.start_quest(CONSOLE_USER_ID, quest_id, preserve_progress=True)
            else:
                engine.restart_quest(CONSOLE_USER_ID, quest_id, keep_chapters=False)
        else:
            engine.start_quest(CONSOLE_USER_ID, quest_id, preserve_progress=False)

        qdef = engine.quests[quest_id]
        print("\n" + "=" * 56)
        print(qdef.data.get("initial_message", "Welcome to the game!"))
        print("=" * 56)

        last_fail_eid: str | None = engine.get_last_fail_ending_id(CONSOLE_USER_ID, quest_id)

        while True:
            view = engine.get_current_view(CONSOLE_USER_ID, quest_id)
            if not view:
                break

            _print_scene(view)
            if not getattr(view, "pending_fail_choice", False) and not view.options and not view.missing_scene:
                print("\nNo options available. Game over.")
                break

            cmd = input("\nYour choice: ").strip()
            low = cmd.lower()
            if low == "q":
                break
            if low == "f":
                res = engine.rollback_to_fail(CONSOLE_USER_ID, quest_id)
                print(f"\n{res.message}" + (f" | Flags: {res.restored_flags_summary}" if res.success else ""))
                last_fail_eid = None
                continue
            if low == "b":
                res = engine.rollback_to_death(CONSOLE_USER_ID, quest_id)
                print(f"\n{res.message}" + (f" | Flags: {res.restored_flags_summary}" if res.success else ""))
                continue
            if low == "c":
                _handle_chapters_cli(engine, quest_id)
                last_fail_eid = None
                continue
            if low == "e":
                _handle_endings_cli(engine, quest_id)
                continue
            if low == "v":
                _handle_slots_cli(engine, quest_id, mode="save")
                continue
            if low == "l":
                _handle_slots_cli(engine, quest_id, mode="load")
                last_fail_eid = engine.get_last_fail_ending_id(CONSOLE_USER_ID, quest_id)
                continue
            if low == "o":
                _handle_settings_cli(engine)
                continue
            if low == "s":
                st = engine.get_status_summary(CONSOLE_USER_ID, quest_id)
                meta_flags = engine.get_meta_flags(CONSOLE_USER_ID, quest_id)
                if st:
                    print("\n" + "-" * 56)
                    print(f"Chapter: {st['chapter_title']} | Scene: {st['scene_id']}")
                    print(f"Flags: {st['flags_summary']}")
                    if meta_flags:
                        print(f"Meta: {meta_flags}")
                    for item in st["recent_choices"]:
                        print(f"  • [{item['scene']}] {item['choice']}")
                    print("-" * 56)
                continue
            if low == "r":
                engine.restart_quest(CONSOLE_USER_ID, quest_id, keep_chapters=False)
                last_fail_eid = None
                continue

            if getattr(view, "pending_fail_choice", False):
                if cmd == "1":
                    res = engine.rollback_to_current_chapter(CONSOLE_USER_ID, quest_id)
                    print(f"\n{res.message}")
                    last_fail_eid = None
                    continue
                if cmd == "2":
                    res = engine.rollback_to_fail(CONSOLE_USER_ID, quest_id)
                    print(f"\n{res.message}")
                    last_fail_eid = None
                    continue

            try:
                num = int(cmd) - 1
                if num < 0 or num >= len(view.options):
                    print("Invalid choice!")
                    continue
            except ValueError:
                target_eid = last_fail_eid or engine.get_last_fail_ending_id(CONSOLE_USER_ID, quest_id)
                hit = engine.submit_secret_word(CONSOLE_USER_ID, cmd, quest_id, ending_id=target_eid) if target_eid else None
                if hit:
                    print("\n" + "=" * 56)
                    print("END OF BRANCH (UPDATED)")
                    print("-" * 56)
                    print(_format_console_text(hit["resolved_text"]))
                    print("=" * 56)
                else:
                    print("Enter an option number or command letter.")
                continue

            last_fail_eid = None
            real_idx = view.options[num][0]
            res = engine.choose_option(CONSOLE_USER_ID, view.scene_id, real_idx, quest_id)
            for msg in res.messages:
                print(f"\n>>> {_format_console_text(msg)}")
            if res.image and not res.ending_triggered:
                print(f"[Image: {res.image}]")
            if res.chapter_changed and res.new_chapter_title:
                print("\n" + "-" * 56)
                print(f"NEW CHAPTER: {res.new_chapter_title}")
                print("-" * 56)
            if res.ending_triggered:
                last_fail_eid = res.ending_id
                print("\n" + "=" * 56)
                print("END OF BRANCH")
                print("-" * 56)
                if res.image:
                    print(f"[Image: {res.image}]")
                print(_format_console_text(res.ending_text))
                if res.sticker:
                    print(f"[Sticker: {res.sticker}]")
                print(f"Endings: {res.unlocked_count}/{res.total_endings}")
                if res.auto_rolled_back_to_chapter:
                    print(f"Auto-rollback to chapter start: {res.died_in_chapter_title} (press [f] to return to fail spot)")
                print("=" * 56)
    finally:
        engine.close()


if __name__ == "__main__":
    play_console()
