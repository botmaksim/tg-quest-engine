"""Interactive CLI runner powered by QuestEngine with auto-chapter rollback on fail and wrapped options."""

from __future__ import annotations

import os
import textwrap
from quest_engine import QuestEngine, SceneView

CONSOLE_USER_ID = "console_local"


def _print_scene(view: SceneView) -> None:
    print("\n" + "=" * 56)
    print(f"ГЛАВА: {view.chapter_title}  |  СЦЕНА: {view.scene_id}")
    print("-" * 56)
    print(view.text)
    print("-" * 56)
    for disp_idx, (_, btn_text) in enumerate(view.options, 1):
        wrapped = textwrap.fill(btn_text, width=50, subsequent_indent="      ")
        print(f"  [{disp_idx}] {wrapped}")
    if view.can_return_to_fail:
        print(f"  [f] Вернуться к месту провала ({view.fail_scene_id})")
    print("-" * 56)
    print("Команды: [b] шаг назад | [c] менеджер глав | [e] концовки | [s] статус | [r] заново | [q] выход")

    if view.is_ending_scene and view.total_endings > 0:
        print(f"Концовки: {view.unlocked_count}/{view.total_endings} ({view.ending_title})")


def _handle_chapters_cli(engine: QuestEngine, quest_id: str) -> None:
    chapters = engine.get_chapters_overview(CONSOLE_USER_ID, quest_id)
    print("\n" + "-" * 56)
    print("МЕНЕДЖЕР ГЛАВ (доступен только откат назад)")
    print("-" * 56)
    available = [ch for ch in chapters if ch["can_rollback"]]
    for idx, ch in enumerate(chapters, 1):
        if ch["can_rollback"]:
            cur = " [ТЕКУЩАЯ]" if ch["is_current"] else ""
            print(f"[{idx}] {ch['title']}{cur}")
            print(f"    вход: {ch['entry_scene']} | выборов: {ch['choices_count']} | флаги: {ch['flags_summary']}")
        else:
            print(f"[{idx}] {ch['title']} (недоступна)")
    if not available:
        return
    raw = input("Введи номер главы для отката (или Enter чтобы отменить): ").strip()
    if not raw:
        return
    try:
        num = int(raw) - 1
        if 0 <= num < len(chapters):
            res = engine.rollback_to_chapter(CONSOLE_USER_ID, chapters[num]["id"], quest_id)
            print(f"\n{res.message}")
            if res.success:
                print(f"Флаги: {res.restored_flags_summary}")
        else:
            print("Глава не найдена.")
    except ValueError:
        print("Неверный ввод.")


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
            ans = input("Найден сохранённый прогресс. Продолжить? (y/n): ").strip().lower()
            if ans in {"y", "yes", "д", "да", ""}:
                engine.start_quest(CONSOLE_USER_ID, quest_id, preserve_progress=True)
            else:
                engine.restart_quest(CONSOLE_USER_ID, quest_id, keep_chapters=False)
        else:
            engine.start_quest(CONSOLE_USER_ID, quest_id, preserve_progress=False)

        qdef = engine.quests[quest_id]
        print("\n" + "=" * 56)
        print(qdef.data.get("initial_message", "Welcome to the game!"))
        print("=" * 56)

        while True:
            view = engine.get_current_view(CONSOLE_USER_ID, quest_id)
            if not view:
                break

            _print_scene(view)
            if not view.options and not view.missing_scene:
                print("\nНет вариантов ответа. Игра окончена.")
                break

            cmd = input("\nТвой выбор: ").strip()
            low = cmd.lower()
            if low == "q":
                break
            if low == "f":
                res = engine.rollback_to_fail(CONSOLE_USER_ID, quest_id)
                print(f"\n{res.message}" + (f" | Флаги: {res.restored_flags_summary}" if res.success else ""))
                continue
            if low == "b":
                res = engine.rollback_to_death(CONSOLE_USER_ID, quest_id)
                print(f"\n{res.message}" + (f" | Флаги: {res.restored_flags_summary}" if res.success else ""))
                continue
            if low == "c":
                _handle_chapters_cli(engine, quest_id)
                continue
            if low == "e":
                info = engine.get_endings_overview(CONSOLE_USER_ID, quest_id)
                if info:
                    print(f"\nКонцовки: {info['unlocked_count']}/{info['total_endings']} ({info['percent']}%)")
                    for idx, item in enumerate(info["unlocked_items"], 1):
                        tag = "[Победа] " if item.get("is_victory") else ""
                        print(f"  {idx}. {tag}{item['title']}")
                continue
            if low == "s":
                st = engine.get_status_summary(CONSOLE_USER_ID, quest_id)
                if st:
                    print("\n" + "-" * 56)
                    print(f"Глава: {st['chapter_title']} | Сцена: {st['scene_id']}")
                    print(f"Флаги: {st['flags_summary']}")
                    for item in st["recent_choices"]:
                        print(f"  • [{item['scene']}] {item['choice']}")
                    print("-" * 56)
                continue
            if low == "r":
                engine.restart_quest(CONSOLE_USER_ID, quest_id, keep_chapters=False)
                continue

            try:
                num = int(cmd) - 1
                if num < 0 or num >= len(view.options):
                    print("Неверный выбор!")
                    continue
            except ValueError:
                print("Введи номер варианта или букву команды.")
                continue

            real_idx = view.options[num][0]
            res = engine.choose_option(CONSOLE_USER_ID, view.scene_id, real_idx, quest_id)
            for msg in res.messages:
                print(f"\n>>> {msg}")
            if res.chapter_changed and res.new_chapter_title:
                print("\n" + "-" * 56)
                print(f"НОВАЯ ГЛАВА: {res.new_chapter_title}")
                print("-" * 56)
            if res.ending_triggered:
                print("\n" + "=" * 56)
                print("КОНЕЦ ВЕТКИ")
                print("-" * 56)
                print(res.ending_text)
                if res.sticker:
                    print(f"[Sticker: {res.sticker}]")
                print(f"Концовки: {res.unlocked_count}/{res.total_endings}")
                if res.auto_rolled_back_to_chapter:
                    print(f"Автооткат в начало главы: {res.died_in_chapter_title} (нажми [f], чтобы вернуться к провалу)")
                print("=" * 56)
    finally:
        engine.close()


if __name__ == "__main__":
    play_console()
