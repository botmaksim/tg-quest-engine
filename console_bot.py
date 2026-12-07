"""Interactive CLI runner powered by QuestEngine with persistence and rollbacks."""

from __future__ import annotations

import os
from quest_engine import QuestEngine, SceneView

CONSOLE_USER_ID = "console_local"


def _print_scene(view: SceneView, engine: QuestEngine) -> None:
    print("\n" + "=" * 52)
    print(f"[{view.chapter_title}] (сцена: {view.scene_id})")
    print(view.text)
    print("-" * 52)
    for disp_idx, (_, btn_text) in enumerate(view.options, 1):
        print(f"[{disp_idx}] {btn_text}")
    print("\nКоманды: [b] назад | [c] главы | [e] концовки | [s] статус/флаги | [r] заново | [q] выход")

    if view.is_ending_scene and view.total_endings > 0:
        print(f"🏆 Концовки: {view.unlocked_count}/{view.total_endings} ({view.ending_title})")


def _handle_chapters_cli(engine: QuestEngine, quest_id: str) -> None:
    chapters = engine.get_chapters_overview(CONSOLE_USER_ID, quest_id)
    print("\n📚 Доступные главы:")
    unlocked = [ch for ch in chapters if ch["unlocked"]]
    for idx, ch in enumerate(chapters, 1):
        if ch["unlocked"]:
            cur = " <- текущая" if ch["is_current"] else ""
            print(f"[{idx}] ✅ {ch['title']} (вход: {ch['entry_scene']} | флаги: {ch['flags_summary']}){cur}")
        else:
            print(f"[{idx}] 🔒 {ch['title']} (ещё не открыта)")
    if not unlocked:
        return
    raw = input("Введи номер главы для отката (или Enter чтобы отменить): ").strip()
    if not raw:
        return
    try:
        num = int(raw) - 1
        if 0 <= num < len(chapters) and chapters[num]["unlocked"]:
            res = engine.rollback_to_chapter(CONSOLE_USER_ID, chapters[num]["id"], quest_id)
            print(f"\n{res.message}\nФлаги: {res.restored_flags_summary}")
        else:
            print("Глава недоступна.")
    except ValueError:
        print("Неверный ввод.")


def _handle_death_menu_cli(engine: QuestEngine, quest_id: str, can_step_back: bool) -> bool:
    """Returns True to continue playing, False to quit."""
    while True:
        print("\nДействия после гибели:")
        if can_step_back:
            print("[1] 🔙 На место смерти (шаг назад)")
        print("[2] 📖 В начало текущей главы")
        print("[3] 📚 Выбрать главу")
        print("[4] 🏆 Посмотреть концовки")
        print("[5] 🔄 Начать сначала")
        print("[0] Выход")
        ans = input("Выбор: ").strip()
        if ans == "1" and can_step_back:
            res = engine.rollback_to_death(CONSOLE_USER_ID, quest_id)
            print(f"\n{res.message} | Флаги: {res.restored_flags_summary}")
            return True
        if ans == "2":
            res = engine.rollback_to_current_chapter(CONSOLE_USER_ID, quest_id)
            print(f"\n{res.message} | Флаги: {res.restored_flags_summary}")
            return True
        if ans == "3":
            _handle_chapters_cli(engine, quest_id)
            view = engine.get_current_view(CONSOLE_USER_ID, quest_id)
            if view and not view.is_finished:
                return True
        elif ans == "4":
            info = engine.get_endings_overview(CONSOLE_USER_ID, quest_id)
            if info:
                print(f"\n🏆 Концовки: {info['unlocked_count']}/{info['total_endings']} ({info['percent']}%)")
                for item in info["unlocked_items"]:
                    print(f"  ✅ {item['title']}")
        elif ans == "5":
            engine.restart_quest(CONSOLE_USER_ID, quest_id, keep_chapters=True)
            return True
        elif ans == "0":
            return False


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
                engine.restart_quest(CONSOLE_USER_ID, quest_id, keep_chapters=True)
        else:
            engine.start_quest(CONSOLE_USER_ID, quest_id, preserve_progress=False)

        qdef = engine.quests[quest_id]
        print("\n" + "=" * 52)
        print(qdef.data.get("initial_message", "Welcome to the game!"))
        print("=" * 52)

        while True:
            view = engine.get_current_view(CONSOLE_USER_ID, quest_id)
            if not view:
                break
            if view.is_finished:
                if not _handle_death_menu_cli(engine, quest_id, view.can_step_back):
                    break
                continue

            _print_scene(view, engine)
            if not view.options and not view.missing_scene:
                print("\nНет вариантов ответа. Игра окончена.")
                break

            cmd = input("\nТвой выбор: ").strip()
            low = cmd.lower()
            if low == "q":
                break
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
                    print(f"\n🏆 Концовки: {info['unlocked_count']}/{info['total_endings']} ({info['percent']}%)")
                    for item in info["unlocked_items"]:
                        print(f"  ✅ {item['title']}")
                continue
            if low == "s":
                st = engine.get_status_summary(CONSOLE_USER_ID, quest_id)
                if st:
                    print(f"\nГлава: {st['chapter_title']} | Сцена: {st['scene_id']}")
                    print(f"Флаги: {st['flags_summary']}")
                    for item in st["recent_choices"]:
                        print(f"  • [{item['scene']}] {item['choice']}")
                continue
            if low == "r":
                engine.restart_quest(CONSOLE_USER_ID, quest_id, keep_chapters=True)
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
                print(f"\n📖 Новая глава: {res.new_chapter_title}")
            if res.ending_triggered:
                print(f"\n💀 {res.ending_text}")
                if res.sticker:
                    print(f"[Sticker: {res.sticker}]")
                print(f"🏆 Концовки: {res.unlocked_count}/{res.total_endings}")
                if not _handle_death_menu_cli(engine, quest_id, res.can_step_back):
                    break
    finally:
        engine.close()


if __name__ == "__main__":
    play_console()
