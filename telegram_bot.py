"""Telegram bot client powered by QuestEngine with ReplyKeyboard 2-line wrapping, immersive UI, and interactive endings."""

from __future__ import annotations

import html
import os
import re
import signal
import sys
import textwrap
import threading
from datetime import datetime
import telebot
from dotenv import load_dotenv
from telebot.types import (
    BotCommand,
    InlineKeyboardButton,
    InlineKeyboardMarkup,
    KeyboardButton,
    ReplyKeyboardMarkup,
    ReplyKeyboardRemove,
)

from quest_engine import ChoiceResult, QuestEngine, SceneView, strip_ending_title_prefix

load_dotenv()

TOKEN = os.getenv("BOT_TOKEN")
if not TOKEN:
    raise ValueError("Make sure the token is set in the .env file (BOT_TOKEN=your_token)")

bot = telebot.TeleBot(TOKEN)
engine = QuestEngine(
    quests_dir=os.getenv("QUESTS_DIR", "quests"),
    db_path=os.getenv("QUEST_DB_PATH") or os.path.join(os.getenv("QUEST_DATA_DIR", "data"), "progress.db"),
)

RETURN_TO_FAIL_LABEL = "↩️ Вернуться к провалу"
FAIL_RESTART_CHAPTER_LABEL = "🔄 С начала"
FAIL_BACK_LABEL = "↩️ Назад"
ENDINGS_PER_PAGE = 8
SCENE_MSG_IDS: dict[int, list[int]] = {}
ENDING_MSG_IDS: dict[int, list[int]] = {}
END_VIEWER_MSG_IDS: dict[int, list[int]] = {}
LAST_FAIL_MSG: dict[int, dict[str, object]] = {}


def _track_msg_id(chat_id: int, message_id: int | None, kind: str = "scene") -> None:
    if not message_id:
        return
    store = ENDING_MSG_IDS if kind == "ending" else SCENE_MSG_IDS
    bucket = store.setdefault(chat_id, [])
    if message_id not in bucket:
        bucket.append(message_id)
        if len(bucket) > 150:
            del bucket[: len(bucket) - 150]


def _track_incoming(message) -> None:
    if message and getattr(message, "chat", None):
        _track_msg_id(message.chat.id, getattr(message, "message_id", None), kind="scene")


def _pop_cleanup_ids(chat_id: int, include_endings: bool = False) -> list[int]:
    mode = engine.get_save_mode(chat_id)
    if mode == "full" and not include_endings:
        return []
    mids: list[int] = []
    if mode in {"endings_only", "none"}:
        mids.extend(SCENE_MSG_IDS.pop(chat_id, []))
    if mode == "none" or include_endings:
        mids.extend(ENDING_MSG_IDS.pop(chat_id, []))
    return mids


def _delete_msg_ids_async(chat_id: int, mids: list[int]) -> None:
    if not mids:
        return

    def _run() -> None:
        if hasattr(bot, "delete_messages"):
            try:
                bot.delete_messages(chat_id, mids)
                return
            except Exception:
                pass
        for mid in mids:
            try:
                bot.delete_message(chat_id, mid)
            except Exception:
                pass

    if os.getenv("QUEST_SYNC_DELETE") == "1":
        _run()
    else:
        threading.Thread(target=_run, daemon=True).start()


def _hide_reply_keyboard(chat_id: int) -> None:
    try:
        tmp = bot.send_message(chat_id, "⏳", reply_markup=ReplyKeyboardRemove())
        if tmp and getattr(tmp, "message_id", None):
            try:
                bot.delete_message(chat_id, tmp.message_id)
            except Exception:
                pass
    except Exception:
        pass


def _short_btn(text: str, limit: int = 34) -> str:
    clean = _norm(text)
    return clean if len(clean) <= limit else clean[: limit - 1] + "…"

print(f"Quests loaded: {len(engine.quests)}")
for qid, qdef in engine.quests.items():
    print(f"  - {qid}: '{qdef.title}' ({len(qdef.chapters)} chapters, {qdef.total_endings} endings)")


def _esc(val: object) -> str:
    return html.escape(str(val or ""), quote=False)


def _format_quest_html(val: object) -> str:
    """Escapes HTML safely, then enables subtle quest markers: *italic* and ~~strike~~."""
    escaped = _esc(val)
    escaped = re.sub(r"~~([^~\n]+?)~~", r"<s>\1</s>", escaped)
    escaped = re.sub(r"\*([^*\n]+?)\*", r"<i>\1</i>", escaped)
    return escaped


def _norm(text: str | None) -> str:
    return " ".join(str(text or "").split())


def wrap_reply_button(text: str, width: int = 38) -> str:
    """Formats button labels into wide balanced lines so Telegram never double-wraps unevenly."""
    clean = _norm(text)
    if len(clean) <= width:
        return clean
    words = clean.split(" ")
    if len(words) <= 1:
        return clean

    num_lines = max(2, (len(clean) + width - 1) // width)
    num_lines = min(num_lines, len(words))

    lines: list[str] = []
    idx = 0
    remaining_chars = len(clean)
    for line_no in range(num_lines):
        lines_left = num_lines - line_no
        if lines_left == 1:
            lines.append(" ".join(words[idx:]))
            break
        target = remaining_chars / lines_left
        cur = words[idx]
        idx += 1
        while idx < len(words) and (len(words) - idx) >= lines_left:
            cand = f"{cur} {words[idx]}"
            if abs(len(cand) - target) <= abs(len(cur) - target):
                cur = cand
                idx += 1
            else:
                break
        lines.append(cur)
        remaining_chars -= len(cur) + 1
    return "\n".join(lines)


def _safe_answer(call_id: str, text: str | None = None) -> None:
    try:
        bot.answer_callback_query(call_id, text=text)
    except Exception as exc:
        print(f"Failed to answer callback query: {exc}")


def _send_html(chat_id: int, text: str, reply_markup=None, track_kind: str = "scene") -> int | None:
    try:
        sent = bot.send_message(chat_id, text, reply_markup=reply_markup, parse_mode="HTML")
    except TypeError:
        sent = bot.send_message(chat_id, text, reply_markup=reply_markup)
    mid = getattr(sent, "message_id", None)
    _track_msg_id(chat_id, mid, kind=track_kind)
    return mid


def _edit_html(chat_id: int, message_id: int, text: str, reply_markup=None) -> None:
    try:
        bot.edit_message_text(text, chat_id=chat_id, message_id=message_id, reply_markup=reply_markup, parse_mode="HTML")
    except TypeError:
        bot.edit_message_text(text, chat_id=chat_id, message_id=message_id, reply_markup=reply_markup)


def _send_chunked(chat_id: int, text: str, reply_markup=None, track_kind: str = "scene") -> int | None:
    limit = 3900
    if len(text) <= limit:
        return _send_html(chat_id, text, reply_markup=reply_markup, track_kind=track_kind)
    chunks: list[str] = []
    current = ""
    for line in text.splitlines(keepends=True):
        if len(current) + len(line) > limit and current:
            chunks.append(current)
            current = line
        else:
            current += line
    if current:
        chunks.append(current)
    last_mid: int | None = None
    for idx, chunk in enumerate(chunks):
        markup = reply_markup if idx == len(chunks) - 1 else None
        last_mid = _send_html(chat_id, chunk, reply_markup=markup, track_kind=track_kind)
    return last_mid


def _clear_markup(chat_id: int, message_id: int | None) -> None:
    if not message_id:
        return
    try:
        bot.edit_message_reply_markup(chat_id, message_id, reply_markup=None)
    except telebot.apihelper.ApiTelegramException:
        pass


def _ensure_active_quest(chat_id: int) -> str | None:
    qid = engine.get_active_quest_id(chat_id)
    if qid:
        return qid
    if len(engine.quests) == 1:
        only_qid = next(iter(engine.quests))
        engine.set_active_quest(chat_id, only_qid)
        return only_qid
    return None


def _build_fail_prompt_reply_keyboard() -> ReplyKeyboardMarkup:
    kb = ReplyKeyboardMarkup(resize_keyboard=True, row_width=2)
    kb.row(KeyboardButton(FAIL_RESTART_CHAPTER_LABEL), KeyboardButton(FAIL_BACK_LABEL))
    return kb


def _build_scene_reply_keyboard(view: SceneView) -> ReplyKeyboardMarkup:
    if getattr(view, "pending_fail_choice", False):
        return _build_fail_prompt_reply_keyboard()
    wrapped = [wrap_reply_button(btn_text) for _, btn_text in view.options]
    if view.can_return_to_fail:
        wrapped.append(RETURN_TO_FAIL_LABEL)
    need_tall = any(lbl.count("\n") >= 2 for lbl in wrapped) or (len(wrapped) >= 4 and any("\n" in lbl for lbl in wrapped))
    kb = ReplyKeyboardMarkup(resize_keyboard=not need_tall, row_width=1)
    for lbl in wrapped:
        kb.add(KeyboardButton(lbl))
    return kb


def _send_media(
    chat_id: int,
    media_ref: str | None,
    *,
    media_type: str = "photo",
    track_kind: str | None = "scene",
    show_placeholder: bool = False,
    reply_markup=None,
) -> int | None:
    """Send a Telegram photo or sticker from a URL, local file path, or Telegram file_id."""
    ref = str(media_ref or "").strip()
    if not ref:
        return None
    sender = bot.send_sticker if media_type == "sticker" else bot.send_photo
    extra_kwargs = {"reply_markup": reply_markup} if reply_markup is not None else {}
    try:
        if ref.startswith("http://") or ref.startswith("https://"):
            sent = sender(chat_id, ref, **extra_kwargs)
        else:
            candidates = [
                os.path.abspath(ref),
                os.path.join(os.path.dirname(os.path.abspath(__file__)), ref),
                os.path.join(engine.quests_dir, ref),
            ]
            local_file = next((p for p in candidates if os.path.isfile(p)), None)
            if local_file:
                with open(local_file, "rb") as fh:
                    sent = sender(chat_id, fh, **extra_kwargs)
            else:
                sent = sender(chat_id, ref, **extra_kwargs)
        mid = getattr(sent, "message_id", None)
        if track_kind:
            _track_msg_id(chat_id, mid, kind=track_kind)
        return mid
    except Exception as exc:
        if show_placeholder:
            return _send_html(
                chat_id,
                f"[Sticker placeholder: {_esc(ref)}]",
                reply_markup=reply_markup,
                track_kind=track_kind or "scene",
            )
        else:
            print(f"Failed to send {media_type} '{ref}': {exc}")
        return None


def _send_image(chat_id: int, image_ref: str | None, track_kind: str = "scene", reply_markup=None) -> int | None:
    return _send_media(chat_id, image_ref, media_type="photo", track_kind=track_kind, show_placeholder=False, reply_markup=reply_markup)


def _send_sticker(
    chat_id: int,
    sticker_ref: str | None,
    track_kind: str | None = "scene",
    show_placeholder: bool = True,
    reply_markup=None,
) -> int | None:
    return _send_media(
        chat_id,
        sticker_ref,
        media_type="sticker",
        track_kind=track_kind,
        show_placeholder=show_placeholder,
        reply_markup=reply_markup,
    )


def send_chapter_splash(chat_id: int, chapter_title: str) -> None:
    if chapter_title:
        _send_html(chat_id, f"📖 <b>{_esc(chapter_title)}</b>")


def _format_fail_outcome_body(text: str, title: str = "") -> str:
    clean_text = str(text or "").strip()
    if clean_text:
        return f"💀 {_format_quest_html(clean_text)}"
    clean_title = str(title or "").strip()
    if clean_title:
        return f"💀 <b>{_esc(clean_title)}</b>"
    return ""


def send_scene_view(chat_id: int, view: SceneView | None, show_chapter_splash: bool = False) -> None:
    if not view:
        _send_html(chat_id, "Выбери квест через /start или /choose.")
        return

    if view.missing_scene:
        kb = ReplyKeyboardRemove()
        _send_html(chat_id, "Сцена не найдена.", reply_markup=kb)
        return

    if getattr(view, "pending_fail_choice", False):
        kb = _build_fail_prompt_reply_keyboard()
        prompt = _format_fail_outcome_body(
            getattr(view, "fail_ending_text", ""),
            getattr(view, "fail_ending_title", ""),
        ) or "Выбери действие:"
        mid = _send_chunked(chat_id, prompt, reply_markup=kb, track_kind="ending")
        fail_eid = engine.get_last_fail_ending_id(chat_id, view.quest_id)
        if mid and fail_eid:
            LAST_FAIL_MSG[chat_id] = {"msg_id": mid, "ending_id": fail_eid, "quest_id": view.quest_id}
        return

    if show_chapter_splash:
        send_chapter_splash(chat_id, view.chapter_title)

    if getattr(view, "image", None):
        _send_image(chat_id, view.image)

    kb = _build_scene_reply_keyboard(view)
    msgs = [m for m in (getattr(view, "messages", None) or [view.text]) if str(m).strip()]
    if not msgs:
        msgs = [view.text]
    for part in msgs[:-1]:
        _send_chunked(chat_id, _format_quest_html(part))
    _send_chunked(chat_id, _format_quest_html(msgs[-1]), reply_markup=kb)


def send_ending_outcome(chat_id: int, res: ChoiceResult, quest_id: str | None = None) -> None:
    fail_kb = _build_fail_prompt_reply_keyboard() if getattr(res, "pending_fail_choice", False) else None
    if getattr(res, "image", None):
        _send_image(chat_id, res.image, track_kind="ending")

    outcome_body = _format_fail_outcome_body(res.ending_text, getattr(res, "ending_title", ""))
    sent_mid = None
    if outcome_body:
        sent_mid = _send_chunked(
            chat_id,
            outcome_body,
            reply_markup=fail_kb,
            track_kind="ending",
        )
    qid = quest_id or engine.get_active_quest_id(chat_id)
    if sent_mid and res.ending_id and qid:
        LAST_FAIL_MSG[chat_id] = {"msg_id": sent_mid, "ending_id": res.ending_id, "quest_id": qid}

    if res.sticker:
        _send_sticker(
            chat_id,
            res.sticker,
            track_kind="ending",
            show_placeholder=True,
            reply_markup=fail_kb,
        )

    if res.auto_rolled_back_to_chapter and res.scene_view:
        send_scene_view(chat_id, res.scene_view, show_chapter_splash=False)


def send_main_menu(chat_id: int, quest_id: str | None = None, edit_message_id: int | None = None) -> None:
    if not edit_message_id:
        _hide_reply_keyboard(chat_id)
    qid = quest_id or _ensure_active_quest(chat_id)
    if not qid:
        send_quest_picker(chat_id)
        return
    qdef = engine.quests[qid]
    markup = InlineKeyboardMarkup(row_width=1)
    if engine.get_show_continue(chat_id):
        markup.add(InlineKeyboardButton("▶️ Продолжить", callback_data="resume_quest"))
    markup.add(
        InlineKeyboardButton("📖 Главы", callback_data="rb|ch_menu"),
        InlineKeyboardButton("🏆 Концовки", callback_data="end_menu"),
    )
    markup.row(
        InlineKeyboardButton("💾 Сохранить", callback_data="slot|menu|save"),
        InlineKeyboardButton("📂 Загрузить", callback_data="slot|menu|load"),
    )
    markup.add(
        InlineKeyboardButton("⚙️ Настройки", callback_data="show|settings"),
        InlineKeyboardButton("🔄 Начать заново", callback_data="restart"),
    )
    if len(engine.quests) > 1:
        markup.add(InlineKeyboardButton("Выбрать другой квест", callback_data="show|choose"))

    body = f"🎭 <b>{_esc(qdef.title)}</b>"
    if edit_message_id:
        try:
            _edit_html(chat_id, edit_message_id, body, reply_markup=markup)
            return
        except telebot.apihelper.ApiTelegramException:
            pass
    _send_html(chat_id, body, reply_markup=markup)


def send_settings_menu(chat_id: int, edit_message_id: int | None = None) -> None:
    if not edit_message_id:
        _hide_reply_keyboard(chat_id)
    mode = engine.get_save_mode(chat_id)
    fail_mode = engine.get_fail_mode(chat_id)
    show_cont = engine.get_show_continue(chat_id)
    mode_headers = {
        "full": "💬 Сохранять всю историю",
        "endings_only": "🏆 Сохранять только концовки",
        "none": "🧹 Не сохранять историю",
    }
    mode_buttons = [
        ("full", "💬 Вся история"),
        ("endings_only", "🏆 Только концовки"),
        ("none", "🧹 Не сохранять"),
    ]
    markup = InlineKeyboardMarkup(row_width=1)
    for key, btn_label in mode_buttons:
        if key != mode:
            markup.add(InlineKeyboardButton(btn_label, callback_data=f"set_save|{key}"))
    if fail_mode == "prompt":
        markup.add(InlineKeyboardButton("Автооткат после провала", callback_data="set_fail|auto"))
    else:
        markup.add(InlineKeyboardButton("Кнопки после провала", callback_data="set_fail|prompt"))
    if show_cont:
        markup.add(InlineKeyboardButton("Скрыть «Продолжить»", callback_data="set_cont|0"))
    else:
        markup.add(InlineKeyboardButton("Показать «Продолжить»", callback_data="set_cont|1"))
    markup.add(InlineKeyboardButton("↩️ Меню", callback_data="show|menu"))
    if show_cont:
        markup.add(InlineKeyboardButton("▶️ Продолжить", callback_data="resume_quest"))

    fail_header = (
        "💀 После провала: кнопки «С начала» и «Назад»"
        if fail_mode == "prompt"
        else "⚡ После провала: автооткат в начало главы"
    )
    cont_header = "▶️ Кнопка «Продолжить»: включена" if show_cont else "🚫 Кнопка «Продолжить»: скрыта"
    body = (
        f"⚙️ <b>Настройки</b>\n\n"
        f"<b>{_esc(mode_headers.get(mode, mode))}</b>\n"
        f"• <i>Вся история</i> — сцены, выборы и концовки остаются в переписке.\n"
        f"• <i>Только концовки</i> — старые сцены удаляются на каждом шаге, в чате остаются только финалы.\n"
        f"• <i>Не сохранять</i> — очищает сцены и концовки на следующем шаге (прогресс сохраняется).\n\n"
        f"<b>{_esc(fail_header)}</b>\n"
        f"• <i>С кнопками</i> — после фейла даёт «С начала» (в начало главы) или «Назад» (перед фейлом).\n"
        f"• <i>Автооткат</i> — сразу кидает в начало главы и добавляет кнопку возврата к провалу.\n\n"
        f"<b>{_esc(cont_header)}</b>\n"
        f"Быстрый возврат в игру из меню, глав, концовок и настроек."
    )
    if edit_message_id:
        try:
            _edit_html(chat_id, edit_message_id, body, reply_markup=markup)
            return
        except telebot.apihelper.ApiTelegramException:
            pass
    _send_html(chat_id, body, reply_markup=markup)


def send_chapters_menu(chat_id: int, quest_id: str | None = None, edit_message_id: int | None = None) -> None:
    if not edit_message_id:
        _hide_reply_keyboard(chat_id)
    qid = quest_id or _ensure_active_quest(chat_id)
    if not qid:
        _send_html(chat_id, "Сначала выбери квест через /choose или /start.")
        return

    chapters = engine.get_chapters_overview(chat_id, qid)
    if not chapters:
        _send_html(chat_id, "Главы не найдены.")
        return

    markup = InlineKeyboardMarkup(row_width=1)
    lines = [
        "📖 <b>Главы</b>",
        "",
        "<i>Можно перейти в любую уже открытую главу. В ней сохраняются выборы и состояние с того момента, как ты зашёл в неё в последний раз.</i>",
        "",
    ]
    for ch in chapters:
        if ch["can_rollback"]:
            label = f"• {ch['title']}" if ch["is_current"] else ch["title"]
            markup.add(InlineKeyboardButton(label, callback_data=f"rb|ch|{ch['id']}"))
        else:
            lines.append(f"🔒 {_esc(ch['title'])}")
    if engine.get_show_continue(chat_id):
        markup.add(InlineKeyboardButton("▶️ Продолжить", callback_data="resume_quest"))

    text = "\n".join(lines).strip()
    if edit_message_id:
        try:
            _edit_html(chat_id, edit_message_id, text, reply_markup=markup)
            return
        except telebot.apihelper.ApiTelegramException:
            pass
    _send_html(chat_id, text, reply_markup=markup)


def send_slots_menu(
    chat_id: int,
    mode: str = "save",
    quest_id: str | None = None,
    edit_message_id: int | None = None,
    notice: str | None = None,
) -> None:
    if not edit_message_id:
        _hide_reply_keyboard(chat_id)
    qid = quest_id or _ensure_active_quest(chat_id)
    if not qid:
        _send_html(chat_id, "Сначала выбери квест через /choose или /start.")
        return

    clean_mode = "load" if mode == "load" else "save"
    slots = engine.list_save_slots(chat_id, qid)
    divider = "────────────────────"
    lines = ["💾 <b>Слоты сохранений</b>"]
    if notice:
        lines.append(f"<i>{_esc(notice)}</i>")
    lines.append(divider)

    slot_buttons: list[InlineKeyboardButton] = []
    for s in slots:
        idx = int(s["slot_index"])
        lines.append(f"<b>Слот {idx}</b>")
        if s["empty"]:
            lines.append("<i>Пусто</i>")
        else:
            ts = datetime.fromtimestamp(float(s["saved_at"])).strftime("%H:%M %d.%m.%Y")
            lines.append(f"<i>{_esc(s['preview_text'])}</i>")
            lines.append(f"Глава {int(s['chapter_num'])} · {ts}")
        lines.append(divider)

        if clean_mode == "save":
            slot_buttons.append(InlineKeyboardButton(f"💾 Слот {idx}", callback_data=f"slot|save|{idx}"))
        elif not s["empty"]:
            slot_buttons.append(InlineKeyboardButton(f"📂 Слот {idx}", callback_data=f"slot|load|{idx}"))

    if clean_mode == "save":
        lines.append("Выбери слот для сохранения текущей сцены:")
    elif slot_buttons:
        lines.append("Выбери слот для загрузки:")
    else:
        lines.append("<i>Пока нет сохранённых слотов.</i>")

    markup = InlineKeyboardMarkup(row_width=1)
    if slot_buttons:
        markup.row(*slot_buttons)
    markup.add(InlineKeyboardButton("↩️ Меню", callback_data="show|menu"))
    if engine.get_show_continue(chat_id):
        markup.add(InlineKeyboardButton("▶️ Продолжить", callback_data="resume_quest"))

    body = "\n".join(lines).strip()
    if edit_message_id:
        try:
            _edit_html(chat_id, edit_message_id, body, reply_markup=markup)
            return
        except telebot.apihelper.ApiTelegramException:
            pass
    _send_html(chat_id, body, reply_markup=markup)


def _clear_ending_viewer(chat_id: int) -> bool:
    old_ids = END_VIEWER_MSG_IDS.pop(chat_id, [])
    if old_ids:
        _delete_msg_ids_async(chat_id, old_ids)
        return True
    return False


def send_endings_summary(
    chat_id: int,
    quest_id: str | None = None,
    chapter_id: str | None = None,
    page: int = 0,
    edit_message_id: int | None = None,
    hide_kb: bool = True,
) -> None:
    if not edit_message_id and hide_kb:
        _hide_reply_keyboard(chat_id)
    qid = quest_id or _ensure_active_quest(chat_id)
    if not qid:
        _send_html(chat_id, "Сначала выбери квест через /choose или /start.")
        return

    info = engine.get_endings_overview(chat_id, qid)
    if not info:
        _send_html(chat_id, "Данные о концовках недоступны.")
        return

    header = f"🏆 <b>Концовки: {info['unlocked_count']}/{info['total_endings']}</b>"
    chapters = info.get("chapters") or []

    # Chapter selector view when multiple chapters exist and no chapter filter is selected
    if chapter_id is None and len(chapters) > 1:
        markup = InlineKeyboardMarkup(row_width=1)
        for ch in chapters:
            markup.add(
                InlineKeyboardButton(
                    _short_btn(f"📖 {ch['title']} ({ch['unlocked_count']}/{ch['total_count']})", 40),
                    callback_data=f"end_ch|{ch['id']}|0",
                )
            )
        if info["unlocked_items"]:
            markup.add(InlineKeyboardButton("🏆 Все открытые", callback_data="end_ch|all|0"))
        if engine.get_show_continue(chat_id):
            markup.add(InlineKeyboardButton("▶️ Продолжить", callback_data="resume_quest"))
        body = f"{header}\n\nВыбери главу:"
        if edit_message_id:
            try:
                _edit_html(chat_id, edit_message_id, body, reply_markup=markup)
                return
            except telebot.apihelper.ApiTelegramException:
                pass
        _send_html(chat_id, body, reply_markup=markup)
        return

    ch_title = ""
    if chapter_id and chapter_id != "all":
        ch_match = next((c for c in chapters if c["id"] == chapter_id), None)
        items = ch_match["unlocked_items"] if ch_match else []
        ch_title = ch_match["title"] if ch_match else chapter_id
    else:
        chapter_id = "all"
        items = info["unlocked_items"]

    if not items:
        markup = InlineKeyboardMarkup(row_width=1)
        if len(chapters) > 1:
            markup.add(InlineKeyboardButton("↩️ К главам", callback_data="end_menu"))
        if engine.get_show_continue(chat_id):
            markup.add(InlineKeyboardButton("▶️ Продолжить", callback_data="resume_quest"))
        sub = f"📖 <b>{_esc(ch_title)}</b>\n\n" if ch_title else ""
        text = f"{header}\n{sub}В этой главе пока нет открытых концовок."
        if edit_message_id:
            try:
                _edit_html(chat_id, edit_message_id, text, reply_markup=markup)
                return
            except telebot.apihelper.ApiTelegramException:
                pass
        _send_html(chat_id, text, reply_markup=markup)
        return

    total_pages = max(1, (len(items) + ENDINGS_PER_PAGE - 1) // ENDINGS_PER_PAGE)
    page = max(0, min(page, total_pages - 1))
    start_idx = page * ENDINGS_PER_PAGE
    slice_items = items[start_idx : start_idx + ENDINGS_PER_PAGE]

    lines = [header]
    if ch_title:
        lines.append(f"📖 <b>{_esc(ch_title)}</b>")
    lines.append("")

    markup = InlineKeyboardMarkup(row_width=1)
    for offset, item in enumerate(slice_items, start=1):
        num = start_idx + offset
        prefix = "🏆 " if item.get("is_victory") else ""
        lines.append(f"{num}. {prefix}{_esc(item['title'])}")
        markup.add(
            InlineKeyboardButton(
                _short_btn(f"{num}. {prefix}{item['title']}", 36),
                callback_data=f"end_view|{item['id']}|{chapter_id}|{page}",
            )
        )

    if total_pages > 1:
        nav: list[InlineKeyboardButton] = []
        if page > 0:
            nav.append(InlineKeyboardButton("⬅️ Назад", callback_data=f"end_ch|{chapter_id}|{page - 1}"))
        if page + 1 < total_pages:
            nav.append(InlineKeyboardButton("Дальше ➡️", callback_data=f"end_ch|{chapter_id}|{page + 1}"))
        if nav:
            markup.row(*nav)

    if len(chapters) > 1:
        markup.add(InlineKeyboardButton("↩️ К главам", callback_data="end_menu"))
    if engine.get_show_continue(chat_id):
        markup.add(InlineKeyboardButton("▶️ Продолжить", callback_data="resume_quest"))

    body = "\n".join(lines)
    if edit_message_id:
        try:
            _edit_html(chat_id, edit_message_id, body, reply_markup=markup)
            return
        except telebot.apihelper.ApiTelegramException:
            pass
    _send_html(chat_id, body, reply_markup=markup)


def send_quest_picker(chat_id: int) -> None:
    _hide_reply_keyboard(chat_id)
    markup = InlineKeyboardMarkup(row_width=1)
    for q_id, q_def in engine.quests.items():
        markup.add(InlineKeyboardButton(q_def.title, callback_data=f"start_quest|{q_id}"))
    markup.add(InlineKeyboardButton("⚙️ Настройки", callback_data="show|settings"))
    _send_html(chat_id, "🎭 <b>Выбери квест</b>", reply_markup=markup)


def begin_or_prompt_quest(chat_id: int, quest_id: str) -> None:
    if quest_id not in engine.quests:
        return
    qdef = engine.quests[quest_id]
    engine.set_active_quest(chat_id, quest_id)

    if engine.has_resume_state(chat_id, quest_id):
        view = engine.get_current_view(chat_id, quest_id)
        markup = InlineKeyboardMarkup(row_width=1)
        markup.add(InlineKeyboardButton("▶️ Продолжить", callback_data="resume_quest"))
        if view and view.can_return_to_fail:
            markup.add(InlineKeyboardButton(RETURN_TO_FAIL_LABEL, callback_data="rb|fail"))
        markup.add(
            InlineKeyboardButton("📖 Главы", callback_data="rb|ch_menu"),
            InlineKeyboardButton("🔄 Начать заново", callback_data="restart"),
        )
        _send_html(chat_id, f"🎭 <b>{_esc(qdef.title)}</b>", reply_markup=markup)
        return

    view = engine.start_quest(chat_id, quest_id, preserve_progress=False)
    _send_html(chat_id, _esc(qdef.data.get("initial_message", "Добро пожаловать в игру!")))
    send_scene_view(chat_id, view, show_chapter_splash=True)


def _process_option_choice(chat_id: int, scene_id: str, opt_idx: int, qid: str) -> None:
    res = engine.choose_option(chat_id, scene_id, opt_idx, quest_id=qid)
    if res.stale:
        send_scene_view(chat_id, res.scene_view, show_chapter_splash=False)
        return
    if not res.valid:
        return

    old_ids = _pop_cleanup_ids(chat_id)

    for note in res.messages:
        _send_html(chat_id, _format_quest_html(note))

    if res.ending_triggered:
        send_ending_outcome(chat_id, res, quest_id=qid)
        _delete_msg_ids_async(chat_id, old_ids)
        return
    LAST_FAIL_MSG.pop(chat_id, None)

    if getattr(res, "image", None):
        _send_image(chat_id, res.image)

    if res.sticker:
        _send_sticker(chat_id, res.sticker, track_kind="scene", show_placeholder=True)

    send_scene_view(chat_id, res.scene_view, show_chapter_splash=res.chapter_changed)
    _delete_msg_ids_async(chat_id, old_ids)


@bot.message_handler(commands=["start"])
def cmd_start(message):
    _track_incoming(message)
    chat_id = message.chat.id
    if not engine.quests:
        _send_html(chat_id, "Квесты не загружены.")
        return
    if len(engine.quests) == 1:
        begin_or_prompt_quest(chat_id, next(iter(engine.quests)))
    else:
        send_quest_picker(chat_id)


@bot.message_handler(commands=["menu"])
def cmd_menu(message):
    _track_incoming(message)
    send_main_menu(message.chat.id)


@bot.message_handler(commands=["settings"])
def cmd_settings(message):
    _track_incoming(message)
    send_settings_menu(message.chat.id)


@bot.message_handler(commands=["choose"])
def cmd_choose(message):
    _track_incoming(message)
    chat_id = message.chat.id
    if not engine.quests:
        _send_html(chat_id, "Квесты не загружены.")
        return
    send_quest_picker(chat_id)


@bot.message_handler(commands=["continue"])
def cmd_continue(message):
    _track_incoming(message)
    chat_id = message.chat.id
    qid = _ensure_active_quest(chat_id)
    if not qid:
        _send_html(chat_id, "Сначала выбери квест через /choose или /start.")
        return
    send_scene_view(chat_id, engine.get_current_view(chat_id, qid), show_chapter_splash=False)


@bot.message_handler(commands=["chapters"])
def cmd_chapters(message):
    _track_incoming(message)
    send_chapters_menu(message.chat.id)


@bot.message_handler(commands=["endings"])
def cmd_endings(message):
    _track_incoming(message)
    _clear_ending_viewer(message.chat.id)
    send_endings_summary(message.chat.id, chapter_id=None, page=0)


@bot.message_handler(commands=["save"])
def cmd_save(message):
    _track_incoming(message)
    send_slots_menu(message.chat.id, mode="save")


@bot.message_handler(commands=["load"])
def cmd_load(message):
    _track_incoming(message)
    send_slots_menu(message.chat.id, mode="load")


@bot.callback_query_handler(
    func=lambda call: (
        call.data.startswith("start_quest|")
        or call.data.startswith("opt|")
        or call.data.startswith("rb|")
        or call.data.startswith("slot|")
        or call.data.startswith("end_page|")
        or call.data.startswith("end_ch|")
        or call.data.startswith("end_view|")
        or call.data.startswith("set_save|")
        or call.data.startswith("set_fail|")
        or call.data.startswith("set_cont|")
        or call.data in {"restart", "resume_quest", "show|choose", "show|menu", "show|settings", "end_menu"}
    )
)
def handle_callback(call):
    chat_id = call.message.chat.id
    msg_id = call.message.message_id
    data = call.data

    if data == "end_menu":
        _safe_answer(call.id)
        was_viewer = _clear_ending_viewer(chat_id)
        send_endings_summary(chat_id, chapter_id=None, page=0, edit_message_id=(None if was_viewer else msg_id), hide_kb=not was_viewer)
        return

    if data.startswith("end_ch|"):
        _safe_answer(call.id)
        parts = data.split("|")
        ch_id = parts[1] if len(parts) > 1 else "all"
        page = int(parts[2]) if len(parts) > 2 and parts[2].isdigit() else 0
        was_viewer = _clear_ending_viewer(chat_id)
        send_endings_summary(chat_id, chapter_id=ch_id, page=page, edit_message_id=(None if was_viewer else msg_id), hide_kb=not was_viewer)
        return

    if data.startswith("end_page|"):
        _safe_answer(call.id)
        try:
            page = int(data.split("|", 1)[1])
        except ValueError:
            page = 0
        was_viewer = _clear_ending_viewer(chat_id)
        send_endings_summary(chat_id, chapter_id="all", page=page, edit_message_id=(None if was_viewer else msg_id), hide_kb=not was_viewer)
        return

    if data.startswith("end_view|"):
        _safe_answer(call.id)
        parts = data.split("|")
        eid = parts[1] if len(parts) > 1 else ""
        if len(parts) >= 4:
            ch_id = parts[2]
            page = int(parts[3]) if parts[3].isdigit() else 0
            back_cb = f"end_ch|{ch_id}|{page}"
        else:
            page = int(parts[2]) if len(parts) > 2 and parts[2].isdigit() else 0
            back_cb = f"end_page|{page}"
        qid = _ensure_active_quest(chat_id)
        detail = engine.get_ending_detail(chat_id, eid, qid) if qid else None
        if not detail:
            return
        icon = "🏆" if detail.get("is_victory") else "💀"
        clean_detail_text = strip_ending_title_prefix(detail["title"], detail.get("text", ""))
        body = (
            f"{icon} <b>{_esc(detail['title'])}</b>\n\n{_format_quest_html(clean_detail_text)}"
            if clean_detail_text
            else f"{icon} <b>{_esc(detail['title'])}</b>"
        )
        markup = InlineKeyboardMarkup(row_width=1)
        markup.add(InlineKeyboardButton("↩️ К списку концовок", callback_data=back_cb))
        if engine.get_show_continue(chat_id):
            markup.add(InlineKeyboardButton("▶️ Продолжить", callback_data="resume_quest"))

        old_viewer_ids = END_VIEWER_MSG_IDS.pop(chat_id, [])
        has_media = bool(detail.get("image") or detail.get("sticker"))
        if not has_media and len(body) <= 3900:
            try:
                _edit_html(chat_id, msg_id, body, reply_markup=markup)
                _delete_msg_ids_async(chat_id, old_viewer_ids)
                return
            except telebot.apihelper.ApiTelegramException:
                pass

        to_delete = list(dict.fromkeys([*old_viewer_ids, msg_id]))
        new_viewer_ids: list[int] = []
        if detail.get("image"):
            img_mid = _send_image(chat_id, detail["image"], track_kind="scene")
            if img_mid:
                new_viewer_ids.append(img_mid)
        if detail.get("sticker"):
            txt_mid = _send_chunked(chat_id, body, reply_markup=None, track_kind="scene")
            if txt_mid:
                new_viewer_ids.append(txt_mid)
            st_mid = _send_sticker(chat_id, detail["sticker"], track_kind="scene", show_placeholder=False, reply_markup=markup)
            if st_mid:
                new_viewer_ids.append(st_mid)
            else:
                if txt_mid:
                    try:
                        _edit_html(chat_id, txt_mid, body, reply_markup=markup)
                    except telebot.apihelper.ApiTelegramException:
                        pass
                else:
                    nav_mid = _send_html(chat_id, "↩️", reply_markup=markup)
                    if nav_mid:
                        new_viewer_ids.append(nav_mid)
        else:
            txt_mid = _send_chunked(chat_id, body, reply_markup=markup, track_kind="scene")
            if txt_mid:
                new_viewer_ids.append(txt_mid)

        END_VIEWER_MSG_IDS[chat_id] = new_viewer_ids
        _delete_msg_ids_async(chat_id, to_delete)
        return

    if data == "show|menu":
        _safe_answer(call.id)
        send_main_menu(chat_id, edit_message_id=msg_id)
        return

    if data == "show|settings":
        _safe_answer(call.id)
        send_settings_menu(chat_id, edit_message_id=msg_id)
        return

    if data.startswith("set_save|"):
        _safe_answer(call.id)
        mode = data.split("|", 1)[1]
        engine.set_save_mode(chat_id, mode)
        send_settings_menu(chat_id, edit_message_id=msg_id)
        return

    if data.startswith("set_fail|"):
        _safe_answer(call.id)
        mode = data.split("|", 1)[1]
        engine.set_fail_mode(chat_id, mode)
        send_settings_menu(chat_id, edit_message_id=msg_id)
        return

    if data.startswith("set_cont|"):
        _safe_answer(call.id)
        show = data.split("|", 1)[1] == "1"
        engine.set_show_continue(chat_id, show)
        send_settings_menu(chat_id, edit_message_id=msg_id)
        return

    if data == "show|choose":
        _safe_answer(call.id)
        _clear_markup(chat_id, msg_id)
        send_quest_picker(chat_id)
        return

    if data.startswith("start_quest|"):
        _safe_answer(call.id)
        _clear_markup(chat_id, msg_id)
        _, quest_id = data.split("|", 1)
        begin_or_prompt_quest(chat_id, quest_id)
        return

    if data == "resume_quest":
        _safe_answer(call.id)
        if not _clear_ending_viewer(chat_id):
            _clear_markup(chat_id, msg_id)
        qid = _ensure_active_quest(chat_id)
        send_scene_view(chat_id, engine.get_current_view(chat_id, qid), show_chapter_splash=False)
        return

    if data == "restart":
        _safe_answer(call.id)
        _clear_markup(chat_id, msg_id)
        old_ids = _pop_cleanup_ids(chat_id, include_endings=(engine.get_save_mode(chat_id) == "none"))
        qid = _ensure_active_quest(chat_id)
        if qid:
            qdef = engine.quests[qid]
            _send_html(chat_id, _esc(qdef.data.get("initial_message", "Добро пожаловать в игру!")))
            send_scene_view(chat_id, engine.restart_quest(chat_id, qid, keep_chapters=False), show_chapter_splash=True)
        _delete_msg_ids_async(chat_id, old_ids)
        return

    if data.startswith("rb|"):
        _safe_answer(call.id)
        qid = _ensure_active_quest(chat_id)
        if not qid:
            _send_html(chat_id, "Сначала выбери квест через /start.")
            return

        if data == "rb|ch_menu":
            send_chapters_menu(chat_id, qid)
            return

        _clear_markup(chat_id, msg_id)
        if data == "rb|fail":
            res = engine.rollback_to_fail(chat_id, qid)
            if res.success:
                send_scene_view(chat_id, res.scene_view, show_chapter_splash=False)
            return
        if data == "rb|cur_ch":
            res = engine.rollback_to_current_chapter(chat_id, qid)
        elif data.startswith("rb|ch|"):
            ch_id = data.split("|", 2)[2]
            res = engine.rollback_to_chapter(chat_id, ch_id, qid)
        else:
            return

        if res.success:
            send_scene_view(chat_id, res.scene_view, show_chapter_splash=True)
        else:
            _send_html(chat_id, _esc(res.message))
        return

    if data.startswith("slot|"):
        parts = data.split("|")
        action = parts[1] if len(parts) > 1 else ""
        arg = parts[2] if len(parts) > 2 else ""
        qid = _ensure_active_quest(chat_id)
        if not qid:
            _safe_answer(call.id, "Сначала выбери квест.")
            return

        if action == "menu":
            _safe_answer(call.id)
            send_slots_menu(chat_id, mode=arg, quest_id=qid, edit_message_id=msg_id)
            return

        try:
            slot_idx = int(arg)
        except ValueError:
            _safe_answer(call.id)
            return

        if action == "save":
            saved_slot = engine.save_to_slot(chat_id, slot_idx, qid)
            if saved_slot:
                _safe_answer(call.id, f"Сохранено в слот {slot_idx}")
                send_slots_menu(
                    chat_id,
                    mode="save",
                    quest_id=qid,
                    edit_message_id=msg_id,
                    notice=f"✅ Сохранено в слот {slot_idx}.",
                )
            else:
                _safe_answer(call.id, "Не удалось сохранить слот.")
            return

        if action == "load":
            res = engine.load_from_slot(chat_id, slot_idx, qid)
            if not res.success:
                _safe_answer(call.id, res.message)
                send_slots_menu(chat_id, mode="load", quest_id=qid, edit_message_id=msg_id)
                return
            _safe_answer(call.id, f"Загружен слот {slot_idx}")
            _clear_markup(chat_id, msg_id)
            send_scene_view(chat_id, res.scene_view, show_chapter_splash=True)
            return

        _safe_answer(call.id)
        return

    # Legacy inline option support if ever triggered
    parts = data.split("|")
    if len(parts) != 3:
        _safe_answer(call.id)
        return
    _, scene_id, idx_raw = parts
    try:
        opt_idx = int(idx_raw)
    except ValueError:
        _safe_answer(call.id)
        return
    qid = _ensure_active_quest(chat_id)
    if not qid:
        _safe_answer(call.id, "Нажми /start")
        return
    _safe_answer(call.id)
    _clear_markup(chat_id, msg_id)
    _process_option_choice(chat_id, scene_id, opt_idx, qid)


def _try_handle_secret_word(chat_id: int, incoming: str, qid: str, message, view: SceneView) -> bool:
    last_fail = LAST_FAIL_MSG.get(chat_id)
    target_eid = None
    fail_msg_id = None
    if isinstance(last_fail, dict) and last_fail.get("quest_id") == qid:
        target_eid = str(last_fail.get("ending_id") or "")
        fail_msg_id = last_fail.get("msg_id")
    elif getattr(view, "pending_fail_choice", False):
        target_eid = engine.get_last_fail_ending_id(chat_id, qid)

    if not target_eid:
        return False

    secret_hit = engine.submit_secret_word(chat_id, incoming, qid, ending_id=target_eid)
    if not secret_hit:
        return False

    mid = getattr(message, "message_id", None)
    if mid:
        if chat_id in SCENE_MSG_IDS and mid in SCENE_MSG_IDS[chat_id]:
            SCENE_MSG_IDS[chat_id].remove(mid)
        try:
            bot.delete_message(chat_id, mid)
        except Exception:
            pass

    updated_body = f"💀 {_format_quest_html(secret_hit['resolved_text'])}"
    if fail_msg_id:
        try:
            _edit_html(chat_id, int(fail_msg_id), updated_body)
            return True
        except Exception:
            pass
    kb = _build_fail_prompt_reply_keyboard() if getattr(view, "pending_fail_choice", False) else None
    new_mid = _send_chunked(chat_id, updated_body, reply_markup=kb, track_kind="ending")
    if new_mid and isinstance(last_fail, dict):
        last_fail["msg_id"] = new_mid
    return True


@bot.message_handler(content_types=["text"])
def handle_text_choice(message):
    _track_incoming(message)
    chat_id = message.chat.id
    incoming = _norm(message.text)
    if not incoming or incoming.startswith("/"):
        return

    qid = _ensure_active_quest(chat_id)
    if not qid:
        return

    view = engine.get_current_view(chat_id, qid)
    if not view:
        return

    if getattr(view, "pending_fail_choice", False):
        if incoming in {_norm(FAIL_RESTART_CHAPTER_LABEL), "From start", "С начала"}:
            LAST_FAIL_MSG.pop(chat_id, None)
            old_ids = _pop_cleanup_ids(chat_id)
            res = engine.rollback_to_current_chapter(chat_id, qid)
            if res.success:
                send_scene_view(chat_id, res.scene_view, show_chapter_splash=False)
            _delete_msg_ids_async(chat_id, old_ids)
            return
        if incoming in {_norm(FAIL_BACK_LABEL), "Back", "Назад"}:
            LAST_FAIL_MSG.pop(chat_id, None)
            old_ids = _pop_cleanup_ids(chat_id)
            res = engine.rollback_to_fail(chat_id, qid)
            if res.success:
                send_scene_view(chat_id, res.scene_view, show_chapter_splash=False)
            _delete_msg_ids_async(chat_id, old_ids)
            return
        _try_handle_secret_word(chat_id, incoming, qid, message, view)
        return

    if view.can_return_to_fail and incoming in {_norm(RETURN_TO_FAIL_LABEL), "Return to fail spot", "Вернуться к провалу"}:
        LAST_FAIL_MSG.pop(chat_id, None)
        old_ids = _pop_cleanup_ids(chat_id)
        res = engine.rollback_to_fail(chat_id, qid)
        if res.success:
            send_scene_view(chat_id, res.scene_view, show_chapter_splash=False)
        _delete_msg_ids_async(chat_id, old_ids)
        return

    for real_idx, btn_text in view.options:
        if _norm(btn_text) == incoming:
            _process_option_choice(chat_id, view.scene_id, real_idx, qid)
            return

    _try_handle_secret_word(chat_id, incoming, qid, message, view)


def _shutdown_handler(signum, _frame):
    print(f"\nReceived signal {signum}, saving SQLite progress and shutting down cleanly...")
    try:
        bot.stop_polling()
    except Exception:
        pass
    engine.close()
    sys.exit(0)


def register_bot_commands() -> None:
    try:
        bot.set_my_commands(
            [
                BotCommand("/start", "Начать"),
                BotCommand("/menu", "Меню"),
                BotCommand("/save", "Сохранить"),
                BotCommand("/load", "Загрузить"),
                BotCommand("/chapters", "Главы"),
                BotCommand("/endings", "Концовки"),
                BotCommand("/continue", "Продолжить"),
                BotCommand("/choose", "Выбрать квест"),
                BotCommand("/settings", "Настройки"),
            ]
        )
        print("Bot commands updated.", flush=True)
    except Exception as exc:
        print(f"Warning: failed to set bot commands: {exc}", flush=True)


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, _shutdown_handler)
    signal.signal(signal.SIGINT, _shutdown_handler)

    print("Setting up bot commands...", flush=True)
    threading.Thread(target=register_bot_commands, daemon=True).start()
    print("Engine is running and ready...", flush=True)
    try:
        bot.infinity_polling(timeout=20, long_polling_timeout=20)
    finally:
        engine.close()
