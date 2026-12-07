"""Automated test suite for QuestEngine, persistence, rollbacks, and quest.json."""

from __future__ import annotations

import json
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from quest_engine import QuestEngine, collect_quest_endings, resolve_ending_identity


class QuestEngineTestSuite(unittest.TestCase):
    def setUp(self) -> None:
        self.tmpdir = tempfile.TemporaryDirectory()
        self.db_path = os.path.join(self.tmpdir.name, "progress.db")
        self.quests_dir = str(ROOT / "quests")
        self.engine = QuestEngine(quests_dir=self.quests_dir, db_path=self.db_path)

    def tearDown(self) -> None:
        self.engine.close()
        self.tmpdir.cleanup()

    def test_quest_json_has_36_distinct_reachable_endings(self) -> None:
        self.assertIn("quest", self.engine.quests)
        qdef = self.engine.quests["quest"]
        self.assertEqual(qdef.total_endings, 36)
        self.assertEqual(len(qdef.chapters), 3)
        self.assertEqual([c["id"] for c in qdef.chapters], ["ch1", "ch2", "ch3"])

    def test_deterministic_ending_ids_without_explicit_ids(self) -> None:
        id1, _ = resolve_ending_identity("ФИНАЛ 29: Железный человек\nВариант А")
        id2, _ = resolve_ending_identity("ФИНАЛ 29: Железный человек\nВариант Б")
        id3, _ = resolve_ending_identity("ФИНАЛ 6: Расхихихититель очка\nТекст 1")
        id4, _ = resolve_ending_identity("ФИНАЛ 6: Биологическое оружие\nТекст 2")
        self.assertEqual(id1, id2)
        self.assertNotEqual(id3, id4)

        # Single-line endings with different texts must stay distinct
        s1, _ = resolve_ending_identity("WIN: Escaped")
        s2, _ = resolve_ending_identity("DEATH: Died")
        self.assertNotEqual(s1, s2)

    def test_snooze_death_rollback_to_death_spot_preserves_pre_death_counters(self) -> None:
        uid = 1001
        self.engine.start_quest(uid, "quest", preserve_progress=False)

        for _ in range(4):
            res = self.engine.choose_option(uid, "scene_1", 0, "quest")
            self.assertFalse(res.ending_triggered)

        res5 = self.engine.choose_option(uid, "scene_1", 0, "quest")
        self.assertTrue(res5.ending_triggered)
        self.assertEqual(res5.ending_id, "end_01")
        self.assertEqual(res5.unlocked_count, 1)

        rb = self.engine.rollback_to_death(uid, "quest")
        self.assertTrue(rb.success)
        self.assertEqual(rb.scene_view.scene_id, "scene_1")
        st = self.engine.get_status_summary(uid, "quest")
        self.assertIn("snooze_count=4", st["flags_summary"])
        self.assertEqual(st["unlocked_endings"], 1)

    def test_full_run_rollbacks_chapters_flags_and_restart_persistence(self) -> None:
        uid = 4242
        self.engine.start_quest(uid, "quest", preserve_progress=False)

        # Ch1 -> Toilet -> Water -> Eat wallpaper -> Choice
        self.assertEqual(self.engine.choose_option(uid, "scene_1", 2).scene_view.scene_id, "scene_2")
        self.assertEqual(self.engine.choose_option(uid, "scene_2", 1).scene_view.scene_id, "scene_3_1")
        self.assertEqual(self.engine.choose_option(uid, "scene_3_1", 2).scene_view.scene_id, "scene_3_2")
        self.assertEqual(self.engine.choose_option(uid, "scene_3_2", 2).scene_view.scene_id, "scene_4_choice")

        # Enter Ch2 on mic path
        r_mic = self.engine.choose_option(uid, "scene_4_choice", 1)
        self.assertTrue(r_mic.chapter_changed)
        self.assertEqual(r_mic.scene_view.scene_id, "mic_1")
        self.assertEqual(r_mic.scene_view.chapter_id, "ch2")

        # Finish Ch2 into Ch3 (dress_code)
        self.assertEqual(self.engine.choose_option(uid, "mic_1", 2).scene_view.scene_id, "mic_2")
        # Open maps -> mic_2_maps -> bus #7 -> mic_3 -> pay 50 -> mic_4 -> call grandma -> dress_code
        self.assertEqual(self.engine.choose_option(uid, "mic_2", 2).scene_view.scene_id, "mic_2_maps")
        self.assertEqual(self.engine.choose_option(uid, "mic_2_maps", 1).scene_view.scene_id, "mic_3")
        self.assertEqual(self.engine.choose_option(uid, "mic_3", 1).scene_view.scene_id, "mic_4")
        r_ch3 = self.engine.choose_option(uid, "mic_4", 2)
        self.assertTrue(r_ch3.chapter_changed)
        self.assertEqual(r_ch3.scene_view.chapter_id, "ch3")
        self.assertEqual(r_ch3.scene_view.scene_id, "dress_code")

        # Wear casual outfit -> enter exam -> front desk triggers end_29 (not formal!)
        self.assertEqual(self.engine.choose_option(uid, "dress_code", 1).scene_view.scene_id, "door")
        self.assertEqual(self.engine.choose_option(uid, "door", 0).scene_view.scene_id, "exam")
        r_dead = self.engine.choose_option(uid, "exam", 1)
        self.assertTrue(r_dead.ending_triggered)
        self.assertEqual(r_dead.ending_id, "end_29")
        self.assertEqual(r_dead.unlocked_count, 1)

        # Simulate full process restart before rolling back
        self.engine.close()
        self.engine = QuestEngine(quests_dir=self.quests_dir, db_path=self.db_path)

        # Verify stale button click on exam does not run after death
        stale = self.engine.choose_option(uid, "exam", 1)
        self.assertTrue(stale.stale)

        # Rollback to current chapter (Ch3 -> dress_code) while keeping path='mic'!
        rb_ch3 = self.engine.rollback_to_current_chapter(uid, "quest")
        self.assertTrue(rb_ch3.success)
        self.assertEqual(rb_ch3.scene_view.scene_id, "dress_code")
        self.assertIn("path=mic", rb_ch3.restored_flags_summary)
        self.assertNotIn("outfit=casual", rb_ch3.restored_flags_summary)

        # Now pick formal outfit -> pass exam -> reach epilogue
        self.assertEqual(self.engine.choose_option(uid, "dress_code", 2).scene_view.scene_id, "door")
        self.assertEqual(self.engine.choose_option(uid, "door", 0).scene_view.scene_id, "exam")
        r_win = self.engine.choose_option(uid, "exam", 1)
        self.assertFalse(r_win.ending_triggered)
        self.assertEqual(r_win.scene_view.scene_id, "epilogue")
        self.assertTrue(r_win.scene_view.is_ending_scene)
        self.assertTrue(r_win.scene_view.ending_unlocked_now)
        self.assertEqual(r_win.scene_view.unlocked_count, 2)

        # Roll back directly to Chapter 1 and switch to cheat path
        rb_ch1 = self.engine.rollback_to_chapter(uid, "ch1", "quest")
        self.assertTrue(rb_ch1.success)
        self.assertEqual(rb_ch1.scene_view.scene_id, "scene_1")
        self.assertEqual(self.engine.get_status_summary(uid)["flags_summary"], "стартовые")

        # Verify endings count remains 2 after restart
        self.engine.restart_quest(uid, "quest", keep_chapters=True)
        endings_info = self.engine.get_endings_overview(uid, "quest")
        self.assertEqual(endings_info["unlocked_count"], 2)
        self.assertEqual(endings_info["total_endings"], 36)

    def test_example_quest_logic_block_actions_and_auto_total_endings(self) -> None:
        tmp_qdir = os.path.join(self.tmpdir.name, "ex_quests")
        os.makedirs(tmp_qdir, exist_ok=True)
        shutil.copyfile(ROOT / "quests" / "example_quest.json.example", os.path.join(tmp_qdir, "example.json"))
        eng = QuestEngine(quests_dir=tmp_qdir, db_path=os.path.join(self.tmpdir.name, "ex.db"))
        try:
            qdef = eng.quests["example"]
            self.assertEqual(qdef.total_endings, 2)
            eng.start_quest(7, "example", preserve_progress=False)

            # Pick coin
            eng.choose_option(7, "scene_1", 0, "example")
            # Force random < 0.5 at most a few tries until has_key is set via logic_block actions!
            for _ in range(30):
                res = eng.choose_option(7, "scene_1", 2, "example")
                if any("found a key" in m for m in res.messages):
                    break
            st = eng.get_status_summary(7, "example")
            self.assertIn("has_key=True", st["flags_summary"])
            self.assertEqual(eng.choose_option(7, "scene_1", 1, "example").scene_view.scene_id, "scene_2")
            win = eng.choose_option(7, "scene_2", 0, "example")
            self.assertTrue(win.ending_triggered)
            self.assertEqual(win.unlocked_count, 1)
            self.assertEqual(win.total_endings, 2)
        finally:
            eng.close()

    def test_duplicate_endings_deduplicated(self) -> None:
        # Both scene_3_1 opt 0 and scene_3_2 opt 0 are end_05, while opt 1 are distinct end_06 vs end_35
        uid = 999
        self.engine.start_quest(uid, "quest", preserve_progress=False)
        self.engine.choose_option(uid, "scene_1", 2)  # scene_2
        self.engine.choose_option(uid, "scene_2", 1)  # scene_3_1
        r1 = self.engine.choose_option(uid, "scene_3_1", 0)  # end_05
        self.assertEqual(r1.ending_id, "end_05")
        self.assertEqual(r1.unlocked_count, 1)

        self.engine.rollback_to_death(uid)
        self.engine.choose_option(uid, "scene_3_1", 2)  # scene_3_2
        r2 = self.engine.choose_option(uid, "scene_3_2", 0)  # end_05 again
        self.assertEqual(r2.ending_id, "end_05")
        self.assertFalse(r2.ending_is_new)
        self.assertEqual(r2.unlocked_count, 1)

        self.engine.rollback_to_death(uid)
        r3 = self.engine.choose_option(uid, "scene_3_2", 1)  # end_35 (was misnumbered 6!)
        self.assertEqual(r3.ending_id, "end_35")
        self.assertTrue(r3.ending_is_new)
        self.assertEqual(r3.unlocked_count, 2)

    def test_all_36_endings_unlockable_via_bfs_scripted_paths(self) -> None:
        # Prove all 36 catalog endings in quest.json are reachable via valid sequences of choices
        qdef = self.engine.quests["quest"]
        self.assertEqual(qdef.total_endings, 36)

        found_ids: set[str] = set()
        # Use fresh scripted playthroughs exploring scene graph systematically (handling RNG & loop counters)
        from collections import deque
        from quest_engine import eval_condition, exec_actions
        import copy

        init_state = copy.deepcopy(qdef.data["initial_state"])
        seen_states = set()
        q = deque([(init_state, [])])

        while q and len(found_ids) < 36:
            st, path = q.popleft()
            sig = (st["scene"], st.get("snooze_count", 0), st.get("maps_count", 0), st.get("path"), st.get("outfit"))
            if sig in seen_states:
                continue
            seen_states.add(sig)
            sdata = qdef.data["scenes"][st["scene"]]
            if sdata.get("is_ending"):
                found_ids.add(sdata["ending_id"])
            for oi, opt in enumerate(sdata.get("options", [])):
                nst = copy.deepcopy(st)
                exec_actions(opt.get("actions"), nst, qdef.data)
                for lb in opt.get("logic", []):
                    # Explore every plausible condition/chance/default outcome
                    if "condition" in lb and not eval_condition(lb["condition"], nst, qdef.data):
                        continue
                    lst = copy.deepcopy(nst)
                    exec_actions(lb.get("actions"), lst, qdef.data)
                    if "ending" in lb:
                        if lb.get("countable", True) is not False:
                            found_ids.add(lb["ending_id"])
                        if "condition" in lb or lb.get("default"):
                            break
                    elif "next" in lb:
                        lst["scene"] = lb["next"]
                        q.append((lst, path + [(st["scene"], oi)]))
                        if "condition" in lb or lb.get("default"):
                            break

        self.assertEqual(found_ids, set(qdef.endings_catalog.keys()))

    def test_telegram_bot_handlers_and_console_runner_smoke(self) -> None:
        import importlib
        import subprocess
        import types

        # 1. Verify console_bot.py end-to-end via stdin script (play -> snooze/toilet -> die -> rollback -> endings -> quit)
        env = os.environ.copy()
        env["QUESTS_DIR"] = self.quests_dir
        env["QUEST_DB_PATH"] = os.path.join(self.tmpdir.name, "cli_test.db")
        # 3 (toilet) -> 1 (wash face -> end_03) -> 1 (rollback to death!) -> s (status) -> e (endings) -> q (quit)
        cli_input = "3\n1\n1\ns\ne\nq\n"
        proc = subprocess.run(
            [sys.executable, str(ROOT / "console_bot.py")],
            cwd=str(ROOT),
            input=cli_input,
            text=True,
            capture_output=True,
            env=env,
            timeout=10,
            check=True,
        )
        self.assertIn("ГЛАЗА!!!", proc.stdout)
        self.assertIn("Откат на шаг назад", proc.stdout)
        self.assertIn("Концовки: 1/36", proc.stdout)

        # 2. Verify telegram_bot.py handlers with lightweight TeleBot stub
        sent_messages: list[str] = []
        edited_messages: list[str] = []

        fake_telebot = types.ModuleType("telebot")
        fake_types = types.ModuleType("telebot.types")

        class DummyButton:
            def __init__(self, text, callback_data=None):
                self.text = text
                self.callback_data = callback_data

        class DummyMarkup:
            def __init__(self, row_width=1):
                self.buttons = []
            def add(self, *btns):
                self.buttons.extend(btns)
                return self

        class DummyBotCommand:
            def __init__(self, command, description):
                self.command = command
                self.description = description

        class DummyApiException(Exception):
            pass

        class DummyTeleBot:
            def __init__(self, token):
                self.token = token
            def message_handler(self, **_kw):
                return lambda fn: fn
            def callback_query_handler(self, **_kw):
                return lambda fn: fn
            def answer_callback_query(self, *_a, **_kw):
                pass
            def send_message(self, _cid, text, reply_markup=None):
                sent_messages.append(text)
            def edit_message_text(self, text, **_kw):
                edited_messages.append(text)
            def edit_message_reply_markup(self, *_a, **_kw):
                pass
            def send_sticker(self, *_a, **_kw):
                pass

        fake_types.InlineKeyboardButton = DummyButton
        fake_types.InlineKeyboardMarkup = DummyMarkup
        fake_types.BotCommand = DummyBotCommand
        fake_telebot.types = fake_types
        fake_telebot.TeleBot = DummyTeleBot
        fake_telebot.apihelper = types.SimpleNamespace(ApiTelegramException=DummyApiException)

        fake_dotenv = types.ModuleType("dotenv")
        fake_dotenv.load_dotenv = lambda: None

        saved_env = {k: os.environ.get(k) for k in ("BOT_TOKEN", "QUESTS_DIR", "QUEST_DB_PATH")}
        os.environ["BOT_TOKEN"] = "123:TEST"
        os.environ["QUESTS_DIR"] = self.quests_dir
        os.environ["QUEST_DB_PATH"] = os.path.join(self.tmpdir.name, "tg_test.db")
        orig_telebot = sys.modules.get("telebot")
        orig_types = sys.modules.get("telebot.types")
        orig_dotenv = sys.modules.get("dotenv")
        try:
            sys.modules["telebot"] = fake_telebot
            sys.modules["telebot.types"] = fake_types
            sys.modules["dotenv"] = fake_dotenv
            sys.modules.pop("telegram_bot", None)
            tg_mod = importlib.import_module("telegram_bot")

            msg = types.SimpleNamespace(chat=types.SimpleNamespace(id=555), message_id=10)
            tg_mod.cmd_start(msg)
            self.assertTrue(any("Общага, утро" in m for m in sent_messages))

            # Click option 1 (alarm snooze kill -> end_02)
            call_die = types.SimpleNamespace(id="c1", message=msg, data="opt|scene_1|1")
            tg_mod.handle_callback(call_die)
            self.assertTrue(any("Восстание машин" in m for m in edited_messages))
            self.assertTrue(any("1/36" in m for m in sent_messages))

            # Roll back to death spot via button
            call_rb = types.SimpleNamespace(id="c2", message=msg, data="rb|death")
            tg_mod.handle_callback(call_rb)
            tg_mod.cmd_chapters(msg)
            self.assertTrue(any("Глава 1: Утро в общаге" in m for m in sent_messages))
            tg_mod.cmd_endings(msg)
            self.assertTrue(any("Восстание машин" in m for m in sent_messages))
            tg_mod.engine.close()
        finally:
            sys.modules.pop("telegram_bot", None)
            if orig_telebot is not None:
                sys.modules["telebot"] = orig_telebot
            else:
                sys.modules.pop("telebot", None)
            if orig_types is not None:
                sys.modules["telebot.types"] = orig_types
            else:
                sys.modules.pop("telebot.types", None)
            if orig_dotenv is not None:
                sys.modules["dotenv"] = orig_dotenv
            else:
                sys.modules.pop("dotenv", None)
            for k, v in saved_env.items():
                if v is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = v


if __name__ == "__main__":
    unittest.main(verbosity=2)
