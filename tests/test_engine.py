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
        self.engine.set_fail_mode(uid, "auto")
        self.engine.start_quest(uid, "quest", preserve_progress=False)

        for _ in range(4):
            res = self.engine.choose_option(uid, "scene_1", 0, "quest")
            self.assertFalse(res.ending_triggered)

        res5 = self.engine.choose_option(uid, "scene_1", 0, "quest")
        self.assertTrue(res5.ending_triggered)
        self.assertTrue(res5.auto_rolled_back_to_chapter)
        self.assertEqual(res5.ending_id, "end_01")
        self.assertEqual(res5.unlocked_count, 1)
        # Immediately auto-rolled back to chapter 1 start with snooze_count reset to 0, while fail return is offered
        self.assertEqual(res5.scene_view.scene_id, "scene_1")
        self.assertTrue(res5.scene_view.can_return_to_fail)
        self.assertEqual(self.engine.get_status_summary(uid, "quest")["flags_summary"], "initial")

        rb = self.engine.rollback_to_fail(uid, "quest")
        self.assertTrue(rb.success)
        self.assertEqual(rb.scene_view.scene_id, "scene_1")
        st = self.engine.get_status_summary(uid, "quest")
        self.assertIn("snooze_count=4", st["flags_summary"])
        self.assertEqual(st["unlocked_endings"], 1)

    def test_full_run_auto_chapter_rollback_no_forward_jump_and_restart_persistence(self) -> None:
        uid = 4242
        self.engine.set_fail_mode(uid, "auto")
        self.engine.start_quest(uid, "quest", preserve_progress=False)

        # Ch1 -> Toilet -> Water -> Eat wallpaper -> Choice
        self.assertEqual(self.engine.choose_option(uid, "scene_1", 2).scene_view.scene_id, "scene_2")
        self.assertEqual(self.engine.choose_option(uid, "scene_2", 1).scene_view.scene_id, "scene_3_1")
        self.assertEqual(self.engine.choose_option(uid, "scene_3_1", 2).scene_view.scene_id, "scene_3_2")
        r_eat = self.engine.choose_option(uid, "scene_3_2", 2)
        self.assertTrue(r_eat.chapter_changed)
        self.assertEqual(r_eat.scene_view.scene_id, "scene_4_choice")
        self.assertEqual(r_eat.scene_view.chapter_id, "ch2")
        self.assertEqual(len(r_eat.messages), 1)
        self.assertIn("Ленинградских обоев", r_eat.messages[0])

        # Stay in Ch2 on mic path
        r_mic = self.engine.choose_option(uid, "scene_4_choice", 1)
        self.assertFalse(r_mic.chapter_changed)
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
        self.assertTrue(r_dead.auto_rolled_back_to_chapter)
        self.assertEqual(r_dead.ending_id, "end_29")
        self.assertEqual(r_dead.unlocked_count, 1)
        # Auto-rolled back directly to start of Ch3 (dress_code) while keeping path='mic'!
        self.assertEqual(r_dead.scene_view.scene_id, "dress_code")
        self.assertTrue(r_dead.scene_view.can_return_to_fail)
        self.assertIn("path=mic", self.engine.get_status_summary(uid, "quest")["flags_summary"])

        # Simulate full process restart before clicking "Вернуться к провалу"
        self.engine.close()
        self.engine = QuestEngine(quests_dir=self.quests_dir, db_path=self.db_path)

        # Clicking stale old exam button while back at dress_code must be rejected cleanly
        stale = self.engine.choose_option(uid, "exam", 1)
        self.assertTrue(stale.stale)

        # Verify user CAN return to fail spot (exam with casual outfit) via rollback_to_fail
        rb_fail = self.engine.rollback_to_fail(uid, "quest")
        self.assertTrue(rb_fail.success)
        self.assertEqual(rb_fail.scene_view.scene_id, "exam")
        self.assertIn("outfit=casual", rb_fail.restored_flags_summary)

        # Rollback to current chapter (Ch3 -> dress_code) clears fail checkpoint and resets outfit
        rb_ch3 = self.engine.rollback_to_current_chapter(uid, "quest")
        self.assertTrue(rb_ch3.success)
        self.assertEqual(rb_ch3.scene_view.scene_id, "dress_code")
        self.assertFalse(rb_ch3.scene_view.can_return_to_fail)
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

        # Jump back to Chapter 1 via Chapter Manager; all previously unlocked chapters remain accessible!
        rb_ch1 = self.engine.rollback_to_chapter(uid, "ch1", "quest")
        self.assertTrue(rb_ch1.success)
        self.assertEqual(rb_ch1.scene_view.scene_id, "scene_1")
        self.assertEqual(self.engine.get_status_summary(uid)["flags_summary"], "initial")
        chs = self.engine.get_chapters_overview(uid, "quest")
        self.assertEqual([c["can_rollback"] for c in chs], [True, True, True])
        fwd_jump = self.engine.rollback_to_chapter(uid, "ch3", "quest")
        self.assertTrue(fwd_jump.success)
        self.assertEqual(fwd_jump.scene_view.scene_id, "dress_code")

        # Verify endings count remains 2 after restart and numbered endings sort numerically
        self.engine.restart_quest(uid, "quest", keep_chapters=False)
        endings_info = self.engine.get_endings_overview(uid, "quest")
        self.assertEqual(endings_info["unlocked_count"], 2)
        self.assertEqual(endings_info["total_endings"], 36)
        ch3_titles = [it["title"] for it in endings_info["chapters"][2]["unlocked_items"]]
        self.assertEqual(ch3_titles, ["ФИНАЛ 29: Железный человек", "АБСОЛЮТНАЯ ПОБЕДА: Выживший"])

        # Unlock more ch3 endings out of numeric order (32, 31, 28) -> still displayed 28, 29, 31, 32, АБСОЛЮТНАЯ ПОБЕДА
        _, rec_sort = self.engine._ensure_record(uid, "quest")
        for eid in ("end_32", "end_31", "end_28"):
            meta = self.engine.quests["quest"].endings_catalog[eid]
            rec_sort["unlocked_endings"][eid] = {"id": eid, "title": meta["title"], "is_victory": False}
        self.engine._save_record(uid, "quest", rec_sort)
        sorted_ch3 = [it["title"] for it in self.engine.get_endings_overview(uid, "quest")["chapters"][2]["unlocked_items"]]
        self.assertEqual(
            sorted_ch3,
            [
                "ФИНАЛ 28: Расплавленный сырок",
                "ФИНАЛ 29: Железный человек",
                "ФИНАЛ 31: Альфа-самец",
                "ФИНАЛ 32: Здравствуй, небо в облаках",
                "АБСОЛЮТНАЯ ПОБЕДА: Выживший",
            ],
        )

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

        # 1. Verify console_bot.py end-to-end via stdin script (default prompt mode -> switch to auto -> [f] return -> status -> endings -> quit)
        import shutil
        smoke_quests_dir = os.path.join(self.tmpdir.name, "smoke_quests")
        os.makedirs(smoke_quests_dir, exist_ok=True)
        shutil.copy2(os.path.join(self.quests_dir, "quest.json"), os.path.join(smoke_quests_dir, "quest.json"))
        env = os.environ.copy()
        env["QUESTS_DIR"] = smoke_quests_dir
        env["QUEST_DB_PATH"] = os.path.join(self.tmpdir.name, "cli_test.db")
        cli_input = "3\n1\n2\no\n1\n1\nf\ns\ne\n0\n\nq\n"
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
        self.assertIn("Auto-rollback to chapter start", proc.stdout)
        self.assertIn("Returned to fail spot", proc.stdout)
        self.assertIn("Endings: 1/36", proc.stdout)

        # 2. Verify telegram_bot.py handlers with lightweight TeleBot stub
        sent_messages: list[tuple[str, str | None, object]] = []
        edited_messages: list[tuple[str, str | None]] = []
        edited_markups: list[object] = []
        sticker_markups: list[object] = []

        fake_telebot = types.ModuleType("telebot")
        fake_types = types.ModuleType("telebot.types")

        class DummyButton:
            def __init__(self, text, callback_data=None):
                self.text = text
                self.callback_data = callback_data

        class DummyKeyboardButton:
            def __init__(self, text):
                self.text = text

        class DummyMarkup:
            def __init__(self, row_width=1):
                self.buttons = []
            def add(self, *btns):
                self.buttons.extend(btns)
                return self
            def row(self, *btns):
                self.buttons.extend(btns)
                return self

        class DummyReplyMarkup:
            def __init__(self, resize_keyboard=True, one_time_keyboard=False, selective=False, **_kw):
                self.buttons = []
            def row(self, *btns):
                self.buttons.extend(btns)
                return self
            def add(self, *btns):
                self.buttons.extend(btns)
                return self

        class DummyReplyRemove:
            def __init__(self, selective=False):
                self.buttons = []

        class DummyBotCommand:
            def __init__(self, command, description):
                self.command = command
                self.description = description

        class DummyApiException(Exception):
            pass

        registered_commands: list[object] = []
        sent_stickers: list[str] = []
        sent_photos: list[object] = []
        deleted_msg_ids: list[int] = []
        msg_seq = [100]

        class DummyTeleBot:
            def __init__(self, token):
                self.token = token
            def set_my_commands(self, cmds):
                registered_commands.extend(cmds)
            def message_handler(self, **_kw):
                return lambda fn: fn
            def callback_query_handler(self, **_kw):
                return lambda fn: fn
            def answer_callback_query(self, *_a, **_kw):
                pass
            def send_message(self, _cid, text, reply_markup=None, parse_mode=None):
                msg_seq[0] += 1
                sent_messages.append((text, parse_mode, reply_markup))
                return types.SimpleNamespace(message_id=msg_seq[0])
            def edit_message_text(self, text, **_kw):
                edited_messages.append((text, _kw.get("parse_mode")))
                edited_markups.append(_kw.get("reply_markup"))
            def edit_message_reply_markup(self, *_a, **_kw):
                pass
            def send_sticker(self, _cid, sticker, **_kw):
                msg_seq[0] += 1
                sent_stickers.append(sticker)
                sticker_markups.append(_kw.get("reply_markup"))
                return types.SimpleNamespace(message_id=msg_seq[0])
            def send_photo(self, _cid, photo, **_kw):
                msg_seq[0] += 1
                sent_photos.append(photo)
                return types.SimpleNamespace(message_id=msg_seq[0])
            def delete_message(self, _cid, mid):
                deleted_msg_ids.append(mid)

        fake_types.InlineKeyboardButton = DummyButton
        fake_types.InlineKeyboardMarkup = DummyMarkup
        fake_types.KeyboardButton = DummyKeyboardButton
        fake_types.ReplyKeyboardMarkup = DummyReplyMarkup
        fake_types.ReplyKeyboardRemove = DummyReplyRemove
        fake_types.BotCommand = DummyBotCommand
        fake_telebot.types = fake_types
        fake_telebot.TeleBot = DummyTeleBot
        fake_telebot.apihelper = types.SimpleNamespace(ApiTelegramException=DummyApiException)

        fake_dotenv = types.ModuleType("dotenv")
        fake_dotenv.load_dotenv = lambda: None

        saved_env = {k: os.environ.get(k) for k in ("BOT_TOKEN", "QUESTS_DIR", "QUEST_DB_PATH", "QUEST_SYNC_DELETE")}
        os.environ["BOT_TOKEN"] = "123:TEST"
        os.environ["QUESTS_DIR"] = smoke_quests_dir
        os.environ["QUEST_DB_PATH"] = os.path.join(self.tmpdir.name, "tg_test.db")
        os.environ["QUEST_SYNC_DELETE"] = "1"
        orig_telebot = sys.modules.get("telebot")
        orig_types = sys.modules.get("telebot.types")
        orig_dotenv = sys.modules.get("dotenv")
        try:
            sys.modules["telebot"] = fake_telebot
            sys.modules["telebot.types"] = fake_types
            sys.modules["dotenv"] = fake_dotenv
            sys.modules.pop("telegram_bot", None)
            tg_mod = importlib.import_module("telegram_bot")

            # Commands: no /status, no parenthetical explanations
            self.assertFalse(hasattr(tg_mod, "cmd_status"))
            cmd_names = [c.command for c in registered_commands]
            self.assertNotIn("status", cmd_names)
            for c in registered_commands:
                self.assertNotIn("(", c.description)

            msg = types.SimpleNamespace(chat=types.SimpleNamespace(id=555), message_id=10, text="")
            tg_mod.cmd_start(msg)
            # First message is chapter splash, second is scene without repeated chapter header
            self.assertTrue(any("📖 <b>Глава 1: Утро в общаге</b>" == m[0] for m in sent_messages))
            scene_msgs = [m for m in sent_messages if "Глаза открываются" in m[0] or "Будильник" in m[0] or "проснулись" in m[0].lower() or (m[2] and isinstance(m[2], DummyReplyMarkup))]
            self.assertTrue(scene_msgs)
            self.assertNotIn("Глава 1:", scene_msgs[-1][0])

            # Default fail_mode is "prompt": fail does NOT immediately start new chapter attempt,
            # instead bottom ReplyKeyboard has only [From start, Back] and NO Return to fail spot button
            self.assertEqual(tg_mod.engine.get_fail_mode(555), "prompt")
            sent_messages.clear()
            sticker_markups.clear()
            msg_die = types.SimpleNamespace(chat=types.SimpleNamespace(id=555), message_id=11, text="Выключить будильник")
            tg_mod.handle_text_choice(msg_die)
            joined_sent = "\n".join(m[0] for m in sent_messages)
            self.assertIn("Восстание машин", joined_sent)
            self.assertNotIn("КОНЕЦ ВЕТКИ", joined_sent)
            self.assertNotIn("Эта концовка уже была открыта", joined_sent)
            self.assertNotIn("Автооткат к началу главы", joined_sent)
            self.assertNotIn("Флаги:", joined_sent)
            self.assertFalse(any("📖 <b>Глава 1: Утро в общаге</b>" == m[0] for m in sent_messages))
            last_markup = sent_messages[-1][2]
            self.assertIsInstance(last_markup, DummyReplyMarkup)
            self.assertEqual([b.text for b in last_markup.buttons], [tg_mod.FAIL_RESTART_CHAPTER_LABEL, tg_mod.FAIL_BACK_LABEL])
            self.assertFalse(any(b.text == tg_mod.RETURN_TO_FAIL_LABEL for b in last_markup.buttons))
            self.assertTrue(any(isinstance(sm, DummyReplyMarkup) for sm in sticker_markups))

            # /continue while on pending fail re-shows the [From start, Back] panel cleanly
            sent_messages.clear()
            tg_mod.cmd_continue(msg)
            self.assertEqual(
                [b.text for b in sent_messages[-1][2].buttons],
                [tg_mod.FAIL_RESTART_CHAPTER_LABEL, tg_mod.FAIL_BACK_LABEL],
            )

            # Click "Back" -> returns right before fail spot without "Return to fail spot" button
            sent_messages.clear()
            msg_back = types.SimpleNamespace(chat=types.SimpleNamespace(id=555), message_id=12, text=tg_mod.FAIL_BACK_LABEL)
            tg_mod.handle_text_choice(msg_back)
            joined_rb = "\n".join(m[0] for m in sent_messages)
            self.assertNotIn("Returned to fail spot", joined_rb)
            self.assertNotIn("Flags:", joined_rb)
            self.assertTrue(any(m[2] and isinstance(m[2], DummyReplyMarkup) for m in sent_messages))
            self.assertFalse(any(b.text == tg_mod.RETURN_TO_FAIL_LABEL for m in sent_messages if m[2] for b in m[2].buttons))

            # Fail again, then click "From start" -> jumps to chapter start without "Return to fail spot"
            tg_mod.handle_text_choice(msg_die)
            sent_messages.clear()
            msg_restart_ch = types.SimpleNamespace(chat=types.SimpleNamespace(id=555), message_id=13, text=tg_mod.FAIL_RESTART_CHAPTER_LABEL)
            tg_mod.handle_text_choice(msg_restart_ch)
            self.assertTrue(any(m[2] and isinstance(m[2], DummyReplyMarkup) for m in sent_messages))
            self.assertFalse(any(b.text == tg_mod.RETURN_TO_FAIL_LABEL for m in sent_messages if m[2] for b in m[2].buttons))

            # Open /menu, /save, /load, /chapters, and chapter-grouped /endings
            tg_mod.register_bot_commands()
            sent_messages.clear()
            tg_mod.cmd_menu(msg)
            self.assertTrue(any(isinstance(m[2], DummyReplyRemove) for m in sent_messages))
            self.assertTrue(any(m[2] and any(getattr(b, "callback_data", "") == "show|settings" for b in m[2].buttons) for m in sent_messages))
            self.assertTrue(any(m[2] and any(getattr(b, "callback_data", "") == "slot|menu|save" for b in m[2].buttons) for m in sent_messages))
            self.assertTrue(any(m[2] and any(getattr(b, "callback_data", "") == "slot|menu|load" for b in m[2].buttons) for m in sent_messages))
            self.assertFalse(hasattr(tg_mod, "cmd_clear"))
            cmd_names = {c.command for c in registered_commands}
            self.assertIn("/save", cmd_names)
            self.assertIn("/load", cmd_names)
            for c in registered_commands:
                self.assertNotIn("(", c.description)

            # Save slots menu: all 3 slots selectable in save mode, only non-empty selectable in load mode
            sent_messages.clear()
            tg_mod.cmd_save(msg)
            self.assertIn("Save slots", sent_messages[-1][0])
            self.assertIn("Slot 1", sent_messages[-1][0])
            self.assertIn("Empty", sent_messages[-1][0])
            self.assertIn("────", sent_messages[-1][0])
            self.assertEqual(
                [b.callback_data for b in sent_messages[-1][2].buttons if b.callback_data.startswith("slot|save|")],
                ["slot|save|1", "slot|save|2", "slot|save|3"],
            )
            edited_messages.clear()
            tg_mod.handle_callback(types.SimpleNamespace(id="sv1", message=msg, data="slot|save|1"))
            self.assertIn("...", edited_messages[-1][0])
            self.assertIn("Chapter 1", edited_messages[-1][0])

            edited_markups.clear()
            tg_mod.handle_callback(types.SimpleNamespace(id="ldm", message=msg, data="slot|menu|load"))
            self.assertEqual(
                [b.callback_data for b in edited_markups[-1].buttons if b.callback_data.startswith("slot|load|")],
                ["slot|load|1"],
            )
            sent_messages.clear()
            tg_mod.handle_callback(types.SimpleNamespace(id="ld1", message=msg, data="slot|load|1"))
            self.assertTrue(any(m[2] and isinstance(m[2], DummyReplyMarkup) for m in sent_messages))

            sent_messages.clear()
            tg_mod.cmd_chapters(msg)
            self.assertTrue(any("Chapters" in m[0] for m in sent_messages))
            self.assertTrue(any("last time you reached it" in m[0] for m in sent_messages))

            sent_messages.clear()
            tg_mod.cmd_endings(msg)
            self.assertTrue(any(isinstance(m[2], DummyReplyRemove) for m in sent_messages))
            self.assertTrue(any("end_ch|ch1|0" == getattr(b, "callback_data", "") for m in sent_messages if m[2] for b in m[2].buttons))
            self.assertTrue(any("resume_quest" == getattr(b, "callback_data", "") for m in sent_messages if m[2] for b in m[2].buttons))

            # Open Chapter 1 endings and click unlocked ending -> sends text first, then sticker WITH nav buttons, cleaning old list
            edited_messages.clear()
            sent_messages.clear()
            sent_stickers.clear()
            sticker_markups.clear()
            deleted_msg_ids.clear()
            tg_mod.handle_callback(types.SimpleNamespace(id="c_ch1", message=msg, data="end_ch|ch1|0"))
            self.assertTrue(any("Восстание машин" in em[0] for em in edited_messages))
            tg_mod.handle_callback(types.SimpleNamespace(id="ce1", message=msg, data="end_view|end_02|ch1|0"))
            self.assertIn(msg.message_id, deleted_msg_ids)
            end_view_msgs = [m[0] for m in sent_messages if "Восстание машин" in m[0] and m[2] is None]
            self.assertTrue(end_view_msgs)
            self.assertTrue(end_view_msgs[0].startswith("💀 "))
            self.assertEqual(end_view_msgs[0].count("Восстание машин"), 1)
            self.assertGreaterEqual(len(sent_stickers), 1)
            self.assertEqual(tg_mod._format_fail_outcome_body("", "Ебать ты скучный"), "💀 <b>Ебать ты скучный</b>")
            self.assertEqual(tg_mod._format_fail_outcome_body("Текст провала", "Заголовок"), "💀 Текст провала")
            self.assertIsNotNone(sticker_markups[-1])
            self.assertTrue(any(b.callback_data == "end_ch|ch1|0" for b in sticker_markups[-1].buttons))

            # Click "Back to endings" -> deletes previous ending text+sticker and shows list cleanly at bottom
            sent_messages.clear()
            deleted_msg_ids.clear()
            tg_mod.handle_callback(types.SimpleNamespace(id="c_back_end", message=msg, data="end_ch|ch1|0"))
            self.assertGreaterEqual(len(deleted_msg_ids), 2)
            self.assertTrue(any("Восстание машин" in m[0] for m in sent_messages))

            # Settings: switch-only dynamic buttons + detailed option descriptions + fail_mode & chat history modes
            sent_messages.clear()
            tg_mod.cmd_settings(msg)
            self.assertTrue(any("Settings" in m[0] for m in sent_messages))
            settings_markup = sent_messages[-1][2]
            settings_cbs = [b.callback_data for b in settings_markup.buttons]
            self.assertEqual([cb for cb in settings_cbs if cb.startswith("set_save|")], ["set_save|endings_only", "set_save|none"])
            self.assertEqual([cb for cb in settings_cbs if cb.startswith("set_fail|")], ["set_fail|auto"])
            self.assertEqual([cb for cb in settings_cbs if cb.startswith("set_cont|")], ["set_cont|0"])
            self.assertIn("Keep full history", sent_messages[-1][0])
            self.assertIn("Auto-restart", sent_messages[-1][0])

            edited_messages.clear()
            edited_markups.clear()
            tg_mod.handle_callback(types.SimpleNamespace(id="cf1", message=msg, data="set_fail|auto"))
            self.assertEqual(tg_mod.engine.get_fail_mode(555), "auto")
            self.assertEqual([b.callback_data for b in edited_markups[-1].buttons if b.callback_data.startswith("set_fail|")], ["set_fail|prompt"])

            tg_mod.handle_callback(types.SimpleNamespace(id="cs1", message=msg, data="show|settings"))
            tg_mod.handle_callback(types.SimpleNamespace(id="cs2", message=msg, data="set_save|endings_only"))
            self.assertEqual(tg_mod.engine.get_save_mode(555), "endings_only")

            # In auto fail_mode + endings_only -> immediately rolls back with Return to fail spot, keeping ending in chat
            sent_messages.clear()
            tg_mod.handle_text_choice(types.SimpleNamespace(chat=types.SimpleNamespace(id=555), message_id=201, text="Выключить будильник"))
            self.assertTrue(any(m[2] and any(b.text == tg_mod.RETURN_TO_FAIL_LABEL for b in m[2].buttons) for m in sent_messages))
            tg_mod.handle_text_choice(types.SimpleNamespace(chat=types.SimpleNamespace(id=555), message_id=2011, text=tg_mod.RETURN_TO_FAIL_LABEL))
            self.assertGreaterEqual(len(tg_mod.ENDING_MSG_IDS.get(555, [])), 1)
            kept_ending_ids = list(tg_mod.ENDING_MSG_IDS[555])
            deleted_msg_ids.clear()
            tg_mod.handle_text_choice(types.SimpleNamespace(chat=types.SimpleNamespace(id=555), message_id=202, text="Паломничество в туалет"))
            self.assertIn(202, deleted_msg_ids)
            for eid_msg in kept_ending_ids:
                self.assertNotIn(eid_msg, deleted_msg_ids)

            # Switch to none mode -> next ending is deleted on subsequent choice
            tg_mod.handle_callback(types.SimpleNamespace(id="cs3", message=msg, data="set_save|none"))
            tg_mod.handle_callback(types.SimpleNamespace(id="cr1", message=msg, data="restart"))
            tg_mod.handle_text_choice(types.SimpleNamespace(chat=types.SimpleNamespace(id=555), message_id=203, text="Выключить будильник"))
            end_ids_in_none = list(tg_mod.ENDING_MSG_IDS.get(555, []))
            self.assertGreaterEqual(len(end_ids_in_none), 1)
            deleted_msg_ids.clear()
            tg_mod.handle_text_choice(types.SimpleNamespace(chat=types.SimpleNamespace(id=555), message_id=204, text="Паломничество в туалет"))
            for eid_msg in end_ids_in_none:
                self.assertIn(eid_msg, deleted_msg_ids)

            tg_mod.handle_callback(types.SimpleNamespace(id="cs4", message=msg, data="set_save|full"))
            tg_mod.handle_callback(types.SimpleNamespace(id="cf2", message=msg, data="set_fail|prompt"))
            self.assertEqual(tg_mod.engine.get_save_mode(555), "full")
            self.assertEqual(tg_mod.engine.get_fail_mode(555), "prompt")

            # Toggle Continue button off -> omitted from /menu, /chapters, /endings; single toggle flips cleanly
            edited_markups.clear()
            tg_mod.handle_callback(types.SimpleNamespace(id="sc_off", message=msg, data="set_cont|0"))
            self.assertFalse(tg_mod.engine.get_show_continue(555))
            self.assertEqual([b.callback_data for b in edited_markups[-1].buttons if b.callback_data.startswith("set_cont|")], ["set_cont|1"])
            sent_messages.clear()
            tg_mod.cmd_menu(msg)
            self.assertFalse(any("resume_quest" == getattr(b, "callback_data", "") for m in sent_messages if m[2] for b in m[2].buttons))
            tg_mod.handle_callback(types.SimpleNamespace(id="sc_on", message=msg, data="set_cont|1"))
            self.assertTrue(tg_mod.engine.get_show_continue(555))

            # Test balanced ReplyKeyboard wrapping with wider line budget (2 lines instead of clipped 3)
            wrapped = tg_mod.wrap_reply_button("Искать мудреца, который умнее тебя (у него памяти 16 мегабайт)")
            self.assertIn("\n", wrapped)
            lines = wrapped.split("\n")
            self.assertEqual(len(lines), 2)
            self.assertTrue(all(0 < len(line) <= 38 for line in lines))

            # Test image sending (local file & URL)
            tg_mod._send_image(555, "assets/bot_avatar.png")
            tg_mod._send_image(555, "https://example.com/scene.png")
            self.assertEqual(len(sent_photos), 2)

            # Test preserve_progress=False preserves unlocked_endings
            tg_mod.engine.start_quest(555, "quest", preserve_progress=False)
            ov = tg_mod.engine.get_endings_overview(555, "quest")
            self.assertGreaterEqual(ov["unlocked_count"], 1)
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

    def test_initial_state_migration_preserves_saved_progress(self) -> None:
        self.engine.start_quest(888, "quest", preserve_progress=False)
        self.engine.choose_option(888, "scene_1", 0, "quest")  # snooze_count = 1
        # Simulate new variable added to quest.json later while reloading same DB
        self.engine.quests["quest"].data["initial_state"]["new_patch_flag"] = "ready"
        _, rec = self.engine._ensure_record(888, "quest")
        self.assertEqual(rec["state"]["snooze_count"], 1)
        self.assertEqual(rec["state"]["new_patch_flag"], "ready")

    def test_default_prompt_fail_mode_and_sqlite_migration(self) -> None:
        import sqlite3

        # 1. Verify legacy user_sessions table without fail_mode column migrates with default 'prompt'
        legacy_db = os.path.join(self.tmpdir.name, "legacy.db")
        conn = sqlite3.connect(legacy_db)
        conn.execute(
            "CREATE TABLE user_sessions (user_id TEXT PRIMARY KEY, active_quest TEXT, save_mode TEXT NOT NULL DEFAULT 'full', show_continue INTEGER NOT NULL DEFAULT 1, updated_at REAL NOT NULL)"
        )
        conn.execute("INSERT INTO user_sessions VALUES ('777', 'quest', 'full', 1, 1.0)")
        conn.commit()
        conn.close()

        eng = QuestEngine(quests_dir=self.quests_dir, db_path=legacy_db)
        try:
            self.assertEqual(eng.get_fail_mode(777), "prompt")
            eng.start_quest(777, "quest", preserve_progress=False)
            eng.choose_option(777, "scene_1", 2, "quest")  # scene_2
            eng.choose_option(777, "scene_2", 1, "quest")  # scene_3_1
            fail_res = eng.choose_option(777, "scene_3_1", 0, "quest")  # end_05

            self.assertTrue(fail_res.ending_triggered)
            self.assertEqual(fail_res.ending_id, "end_05")
            self.assertFalse(fail_res.auto_rolled_back_to_chapter)
            self.assertTrue(fail_res.pending_fail_choice)
            self.assertFalse(fail_res.can_return_to_fail)
            self.assertTrue(fail_res.scene_view.pending_fail_choice)
            self.assertEqual(fail_res.scene_view.options, [])

            # Stale scene choice while waiting on fail choice is rejected cleanly
            stale = eng.choose_option(777, "scene_3_1", 2, "quest")
            self.assertFalse(stale.valid)
            self.assertTrue(stale.stale)
            self.assertTrue(stale.scene_view.pending_fail_choice)

            # Restart engine from disk: pending fail choice persists cleanly
            eng.close()
            eng = QuestEngine(quests_dir=self.quests_dir, db_path=legacy_db)
            resumed = eng.get_current_view(777, "quest")
            self.assertTrue(resumed.pending_fail_choice)
            self.assertFalse(resumed.can_return_to_fail)

            # Back -> exact pre-fail scene with NO Return-to-fail button
            rb_back = eng.rollback_to_fail(777, "quest")
            self.assertTrue(rb_back.success)
            self.assertEqual(rb_back.scene_view.scene_id, "scene_3_1")
            self.assertFalse(rb_back.scene_view.pending_fail_choice)
            self.assertFalse(rb_back.scene_view.can_return_to_fail)

            # Fail again -> From start -> chapter start (scene_1) with clean flags & NO Return-to-fail
            eng.choose_option(777, "scene_3_1", 0, "quest")
            rb_ch = eng.rollback_to_current_chapter(777, "quest")
            self.assertTrue(rb_ch.success)
            self.assertEqual(rb_ch.scene_view.scene_id, "scene_1")
            self.assertFalse(rb_ch.scene_view.pending_fail_choice)
            self.assertFalse(rb_ch.scene_view.can_return_to_fail)
            self.assertEqual(eng.get_status_summary(777, "quest")["flags_summary"], "initial")
        finally:
            eng.close()

    def test_latest_entry_chapter_jumps_and_three_save_slots(self) -> None:
        from quest_engine import extract_slot_preview

        self.assertEqual(extract_slot_preview("Привет, друг! Как дела?"), "Привет...")
        self.assertEqual(extract_slot_preview("В 19:30 будильник зазвенел."), "В 19:30 будильник зазвенел...")

        uid = 9991
        self.engine.start_quest(uid, "quest", preserve_progress=False)
        # Route 1: snooze_count=1 -> Ch2 (scene_4_choice -> mic_1..mic_4) -> Ch3 (dress_code)
        self.engine.choose_option(uid, "scene_1", 0, "quest")  # snooze_count=1, stays scene_1
        self.engine.choose_option(uid, "scene_1", 2, "quest")  # scene_2
        self.engine.choose_option(uid, "scene_2", 1, "quest")  # scene_3_1
        self.engine.choose_option(uid, "scene_3_1", 2, "quest")  # scene_3_2
        self.engine.choose_option(uid, "scene_3_2", 2, "quest")  # scene_4_choice (ch2)
        self.engine.choose_option(uid, "scene_4_choice", 1, "quest")  # mic_1
        self.engine.choose_option(uid, "mic_1", 2, "quest")  # mic_2
        self.engine.choose_option(uid, "mic_2", 2, "quest")  # mic_2_maps
        self.engine.choose_option(uid, "mic_2_maps", 1, "quest")  # mic_3
        self.engine.choose_option(uid, "mic_3", 1, "quest")  # mic_4
        self.assertEqual(self.engine.choose_option(uid, "mic_4", 2, "quest").scene_view.scene_id, "dress_code")

        # Save Route 1 ch3 snapshot in Slot 1 BEFORE switching route
        slot1 = self.engine.save_to_slot(uid, 1, "quest")
        self.assertIsNotNone(slot1)
        self.assertEqual(slot1["chapter_num"], 3)
        self.assertEqual(slot1["scene_id"], "dress_code")
        self.assertTrue(slot1["preview_text"].endswith("..."))

        # Jump back to ch1 and play Route 2 (no snooze) into ch2
        self.assertTrue(self.engine.rollback_to_chapter(uid, "ch1", "quest").success)
        self.engine.choose_option(uid, "scene_1", 2, "quest")  # scene_2 (snooze_count=0)
        self.engine.choose_option(uid, "scene_2", 1, "quest")  # scene_3_1
        self.engine.choose_option(uid, "scene_3_1", 2, "quest")  # scene_3_2
        self.assertEqual(self.engine.choose_option(uid, "scene_3_2", 2, "quest").scene_view.scene_id, "scene_4_choice")

        # Advance to mic_1 in Ch2 Route 2 and save mid-Ch2 into Slot 2
        self.assertEqual(self.engine.choose_option(uid, "scene_4_choice", 1, "quest").scene_view.scene_id, "mic_1")
        self.assertIsNotNone(self.engine.save_to_slot(uid, 2, "quest"))

        # Jump back to Ch1 and trigger end_05 (does not re-enter Ch2, so Ch2 snapshot stays Route 2)
        self.assertTrue(self.engine.rollback_to_chapter(uid, "ch1", "quest").success)
        self.engine.choose_option(uid, "scene_1", 2, "quest")
        self.engine.choose_option(uid, "scene_2", 1, "quest")
        self.assertTrue(self.engine.choose_option(uid, "scene_3_1", 0, "quest").ending_triggered)  # end_05

        # Jump to ch3 (Route 1 unlocked), then jump to ch2 -> lands on Route 2 (latest entry into ch2!)
        self.assertTrue(self.engine.rollback_to_chapter(uid, "ch3", "quest").success)
        rb_ch2 = self.engine.rollback_to_chapter(uid, "ch2", "quest")
        self.assertTrue(rb_ch2.success)
        self.assertEqual(rb_ch2.scene_view.scene_id, "scene_4_choice")
        _, rec_after = self.engine._ensure_record(uid, "quest")
        self.assertEqual(rec_after["state"]["snooze_count"], 0)

        # Loading empty Slot 3 fails cleanly; loading Slot 1 restores snooze_count=1 & ch3 while keeping unlocked_endings
        self.assertFalse(self.engine.load_from_slot(uid, 3, "quest").success)
        loaded_1 = self.engine.load_from_slot(uid, 1, "quest")
        self.assertTrue(loaded_1.success)
        self.assertEqual(loaded_1.scene_view.scene_id, "dress_code")
        _, rec_loaded = self.engine._ensure_record(uid, "quest")
        self.assertEqual(rec_loaded["state"]["snooze_count"], 1)
        self.assertIn("end_05", rec_loaded["unlocked_endings"])

        # Slots persist across QuestEngine restarts
        self.engine.close()
        self.engine = QuestEngine(quests_dir=self.quests_dir, db_path=self.db_path)
        slots = self.engine.list_save_slots(uid, "quest")
        self.assertEqual([s["empty"] for s in slots], [False, False, True])

    def test_meta_flags_secret_word_puzzle_and_live_fail_edit(self) -> None:
        sec_qdir = os.path.join(self.tmpdir.name, "sec_quests")
        os.makedirs(sec_qdir, exist_ok=True)
        quest_payload = {
            "name": "Matrix Test",
            "initial_message": "Start",
            "initial_state": {"scene": "s1"},
            "chapters": [{"id": "c1", "title": "Ch 1", "start_scene": "s1", "scenes": ["s1", "s_win"]}],
            "scenes": {
                "s1": {
                    "text": [{"default": True, "value": "Pick"}],
                    "options": [
                        {
                            "text": [{"default": True, "value": "Fail glitch"}],
                            "logic": [
                                {
                                    "default": True,
                                    "ending": "FAIL: TEXT\n\nSaw *перезагрузка* and к о н с о л ь here.",
                                    "ending_id": "e_glitch",
                                    "ending_title": "Glitch Fail",
                                    "secret": {
                                        "words": ["перезагрузка", "к о н с о л ь"],
                                        "flag": "mx_reboot",
                                        "resolved_text": "FAIL: TEXT\n\nGlitch cleared cleanly.",
                                    },
                                }
                            ],
                        },
                        {
                            "text": [{"condition": "meta.get('mx_reboot')", "value": "Secret Door"}],
                            "logic": [{"default": True, "next": "s_win"}],
                        },
                    ],
                },
                "s_win": {
                    "is_ending": True,
                    "is_victory": True,
                    "ending_id": "e_win",
                    "ending_title": "Secret Win",
                    "text": [{"default": True, "value": "Unlocked via meta!"}],
                    "options": [],
                },
            },
        }
        with open(os.path.join(sec_qdir, "mquest.json"), "w", encoding="utf-8") as fh:
            json.dump(quest_payload, fh, ensure_ascii=False)

        eng = QuestEngine(quests_dir=sec_qdir, db_path=os.path.join(self.tmpdir.name, "sec.db"))
        try:
            uid = 101
            v0 = eng.start_quest(uid, "mquest", preserve_progress=False)
            self.assertEqual([lbl for _, lbl in v0.options], ["Fail glitch"])

            # Wrong word on active fail is ignored
            fail = eng.choose_option(uid, "s1", 0, "mquest")
            self.assertTrue(fail.ending_triggered)
            self.assertIsNone(eng.submit_secret_word(uid, "nonsense", "mquest", ending_id="e_glitch"))

            # Spaced/case-insensitive secret word solves and unlocks meta flag
            hit = eng.submit_secret_word(uid, "  КОНСОЛЬ ", "mquest", ending_id="e_glitch")
            self.assertIsNotNone(hit)
            self.assertEqual(hit["flag"], "mx_reboot")
            self.assertIn("Glitch cleared cleanly.", hit["resolved_text"])
            self.assertEqual(eng.get_ending_detail(uid, "e_glitch", "mquest")["text"], "FAIL: TEXT\n\nGlitch cleared cleanly.")

            # Meta flag survives rollback, chapter jump, restart, preserve_progress=False, and engine reload
            eng.rollback_to_fail(uid, "mquest")
            eng.restart_quest(uid, "mquest", keep_chapters=False)
            eng.start_quest(uid, "mquest", preserve_progress=False)
            eng.close()
            eng = QuestEngine(quests_dir=sec_qdir, db_path=os.path.join(self.tmpdir.name, "sec.db"))
            v_unlocked = eng.get_current_view(uid, "mquest")
            self.assertEqual([lbl for _, lbl in v_unlocked.options], ["Fail glitch", "Secret Door"])
            res_win = eng.choose_option(uid, "s1", 1, "mquest")
            self.assertEqual(res_win.scene_view.scene_id, "s_win")
            self.assertTrue(res_win.scene_view.is_ending_scene)
        finally:
            eng.close()

        # Verify telegram_bot HTML formatting + live fail edit when player types secret word in chat
        import importlib
        import types

        fake_telebot = types.ModuleType("telebot")
        fake_types = types.ModuleType("telebot.types")
        sent_msgs, edited_msgs, deleted_ids = [], [], []
        seq = [500]

        class _Btn:
            def __init__(self, text="", callback_data=None):
                self.text, self.callback_data = text, callback_data

        class _Markup:
            def __init__(self, **_kw):
                self.buttons = []
            def add(self, *b):
                self.buttons.extend(b)
            def row(self, *b):
                self.buttons.extend(b)

        class _Bot:
            def __init__(self, _t):
                pass
            def message_handler(self, **_kw):
                return lambda fn: fn
            def callback_query_handler(self, **_kw):
                return lambda fn: fn
            def answer_callback_query(self, *_a, **_kw):
                pass
            def send_message(self, _cid, text, reply_markup=None, parse_mode=None):
                seq[0] += 1
                sent_msgs.append((seq[0], text, parse_mode))
                return types.SimpleNamespace(message_id=seq[0])
            def edit_message_text(self, text, **kw):
                edited_msgs.append((kw.get("message_id"), text, kw.get("parse_mode")))
            def edit_message_reply_markup(self, *_a, **_kw):
                pass
            def delete_message(self, _cid, mid):
                deleted_ids.append(mid)

        fake_types.InlineKeyboardButton = _Btn
        fake_types.InlineKeyboardMarkup = _Markup
        fake_types.KeyboardButton = _Btn
        fake_types.ReplyKeyboardMarkup = _Markup
        fake_types.ReplyKeyboardRemove = _Markup
        fake_types.BotCommand = _Btn
        fake_telebot.types = fake_types
        fake_telebot.TeleBot = _Bot
        fake_telebot.apihelper = types.SimpleNamespace(ApiTelegramException=Exception)
        fake_dotenv = types.ModuleType("dotenv")
        fake_dotenv.load_dotenv = lambda: None

        saved_env = {k: os.environ.get(k) for k in ("BOT_TOKEN", "QUESTS_DIR", "QUEST_DB_PATH", "QUEST_SYNC_DELETE")}
        os.environ["BOT_TOKEN"] = "123:TEST"
        os.environ["QUESTS_DIR"] = sec_qdir
        os.environ["QUEST_DB_PATH"] = os.path.join(self.tmpdir.name, "sec_bot.db")
        os.environ["QUEST_SYNC_DELETE"] = "1"
        orig = {m: sys.modules.get(m) for m in ("telebot", "telebot.types", "dotenv")}
        try:
            sys.modules["telebot"] = fake_telebot
            sys.modules["telebot.types"] = fake_types
            sys.modules["dotenv"] = fake_dotenv
            sys.modules.pop("telegram_bot", None)
            tg = importlib.import_module("telegram_bot")

            self.assertEqual(tg._format_quest_html("*a* ~~b~~ <c>"), "<i>a</i> <s>b</s> &lt;c&gt;")
            tg.cmd_start(types.SimpleNamespace(chat=types.SimpleNamespace(id=303), message_id=1, text="/start"))
            tg.handle_text_choice(types.SimpleNamespace(chat=types.SimpleNamespace(id=303), message_id=2, text="Fail glitch"))
            self.assertTrue(any("<i>перезагрузка</i>" in txt for _, txt, _ in sent_msgs))

            edited_msgs.clear()
            deleted_ids.clear()
            tg.handle_text_choice(types.SimpleNamespace(chat=types.SimpleNamespace(id=303), message_id=99, text="Перезагрузка"))
            self.assertIn(99, deleted_ids)
            self.assertTrue(any("Glitch cleared cleanly." in txt for _, txt, _ in edited_msgs))
            tg.engine.close()
        finally:
            sys.modules.pop("telegram_bot", None)
            for k, mod in orig.items():
                if mod is not None:
                    sys.modules[k] = mod
                else:
                    sys.modules.pop(k, None)
            for k, v in saved_env.items():
                if v is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = v

    def test_console_bot_parity_slots_chapters_settings_and_secret_puzzle(self) -> None:
        import io
        from unittest import mock
        import console_bot

        cli_qdir = os.path.join(self.tmpdir.name, "cli_quests")
        os.makedirs(cli_qdir, exist_ok=True)
        payload = {
            "name": "CLI Quest",
            "initial_message": "Welcome CLI",
            "initial_state": {"scene": "s1"},
            "chapters": [
                {"id": "c1", "title": "Ch 1", "start_scene": "s1", "scenes": ["s1"]},
                {"id": "c2", "title": "Ch 2", "start_scene": "s2", "scenes": ["s2", "s_win"]},
            ],
            "scenes": {
                "s1": {
                    "text": [{"default": True, "value": "Part 1\n---\nPart 2"}],
                    "options": [{"text": [{"default": True, "value": "Go Ch2"}], "logic": [{"default": True, "next": "s2"}]}],
                },
                "s2": {
                    "text": [{"default": True, "value": "In Ch2"}],
                    "options": [
                        {
                            "text": [{"default": True, "value": "Fail glitch"}],
                            "logic": [{
                                "default": True,
                                "ending": "Boom *code*",
                                "ending_id": "e1",
                                "ending_title": "Fail 1",
                                "secret": {"words": ["code"], "flag": "mx_cli", "resolved_text": "Boom fixed!"},
                            }],
                        },
                        {
                            "text": [{"condition": "meta.get('mx_cli')", "value": "Secret Win"}],
                            "logic": [{"default": True, "next": "s_win"}],
                        },
                    ],
                },
                "s_win": {
                    "is_ending": True,
                    "is_victory": True,
                    "ending_id": "e_win",
                    "ending_title": "Win CLI",
                    "text": [{"default": True, "value": "Victory!"}],
                    "options": [],
                },
            },
        }
        with open(os.path.join(cli_qdir, "cliq.json"), "w", encoding="utf-8") as fh:
            json.dump(payload, fh, ensure_ascii=False)

        cli_db = os.path.join(self.tmpdir.name, "cli.db")
        # Sequence: Go Ch2 (1) -> Save slot 1 (v, 1) -> Fail glitch (1) -> type secret ("code")
        # -> Back from fail (2) -> Chapter jump to Ch1 (c, 1) -> Load slot 1 (l, 1) -> Toggle fail_mode (o, 1)
        # -> View endings Ch2 detail (e, 2, 1) -> Secret Win (2) -> quit (q)
        inputs = iter(["1", "v", "1", "1", "code", "2", "c", "1", "l", "1", "o", "1", "e", "2", "1", "2", "q"])
        saved_env = {k: os.environ.get(k) for k in ("QUESTS_DIR", "QUEST_DB_PATH")}
        os.environ["QUESTS_DIR"] = cli_qdir
        os.environ["QUEST_DB_PATH"] = cli_db
        out_buf = io.StringIO()
        try:
            with mock.patch("builtins.input", side_effect=lambda _p="": next(inputs)), mock.patch("sys.stdout", out_buf):
                console_bot.play_console()
        finally:
            for k, v in saved_env.items():
                if v is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = v

        out = out_buf.getvalue()
        self.assertIn("Part 1", out)
        self.assertIn("Part 2", out)
        self.assertIn("Saved to slot 1", out)
        self.assertIn("END OF BRANCH (UPDATED)", out)
        self.assertIn("Boom fixed!", out)
        self.assertIn("Switched to chapter", out)
        self.assertIn("Loaded save slot 1", out)
        self.assertIn("Fail mode set to: auto", out)
        self.assertIn("Victory!", out)

        from quest_engine import strip_ending_title_prefix
        self.assertEqual(
            strip_ending_title_prefix("ФИНАЛ 1: Тест", "ФИНАЛ 1: Тест\n\nОсновной текст."),
            "Основной текст.",
        )
        self.assertEqual(
            strip_ending_title_prefix("Заголовок", "Другой текст"),
            "Другой текст",
        )


if __name__ == "__main__":
    unittest.main(verbosity=2)
