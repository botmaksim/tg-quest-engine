"""Telegram bot client powered by QuestEngine with persistence, auto chapter rollback on fail, and wrapped options."""

from __future__ import annotations

import html
import os
import signal
import sys
import textwrap
import telebot
from dotenv import load_dotenv
from telebot.types import BotCommand, InlineKeyboardButton, InlineKeyboardMarkup

from quest_engine import ChoiceResult, QuestEngine, SceneView

load_dotenv()

TOKEN = os.getenv("BOT_TOKEN")
if not TOKEN:
    raise ValueError("Make sure the token is set in the .env file (BOT_TOKEN=your_token)")

bot = telebot.TeleBot(TOKEN)
engine = QuestEngine(
    quests_dir=os.getenv("QUESTS_DIR", "quests"),
    db_path=os.getenv("QUEST_DB_PATH") or os.path.join(os.getenv("QUEST_DATA_DIR", "data"), "progress.db"),
)

SEP = "──────────"
INLINE_BTN_MAX = 32
TEXT_WRAP_WIDTH = 44

print(f"Quests loaded: {len(engine.quests)}")
for qid, qdef in engine.quests.items():
    print(f"  - {qid}: '{qdef.title}' ({len(qdef.chapters)} chapters, {qdef.total_endings} endings)")


def _esc(val: object) -> str:
    return html.escape(str(val or ""), quote=False)


def _shorten_label(text: str, max_len: int = INLINE_BTN_MAX) -> str:
    """Shortens button labels cleanly along word boundaries without mid-word clipping."""
    clean = " ".join(str(text or "").split())
    if len(clean) <= max_len:
        return clean
    first_word = clean.split(" ", 1)[0]
    if len(first_word) >= max_len:
        return clean[: max_len - 1] + "…"
    return textwrap.shorten(clean, width=max_len, placeholder="…")


def _wrap_block(text: str, width: int = TEXT_WRAP_WIDTH) -> str:
    """Wraps long option lines neatly along word boundaries."""
    return "\n".join(textwrap.wrap(" ".join(str(text or "").split()), width=width) or [str(text or "")])


def _safe_answer(call_id: str, text: str | None = None) -> None:
    try:
        bot.answer_callback_query(call_id, text=text)
    except Exception as exc:
        print(f"Failed to answer callback query: {exc}")


def _send_html(chat_id: int, text: str, reply_markup: InlineKeyboardMarkup | None = None) -> None:
    try:
        bot.send_message(chat_id, text, reply_markup=reply_markup, parse_mode="HTML")
    except TypeError:
        bot.send_message(chat_id, text, reply_markup=reply_markup)


def _edit_html(chat_id: int, message_id: int, text: str, reply_markup: InlineKeyboardMarkup | None = None) -> None:
    try:
        bot.edit_message_text(text, chat_id=chat_id, message_id=message_id, reply_markup=reply_markup, parse_mode="HTML")
    except TypeError:
        bot.edit_message_text(text, chat_id=chat_id, message_id=message_id, reply_markup=reply_markup)


def _send_chunked(chat_id: int, text: str, reply_markup: InlineKeyboardMarkup | None = None) -> None:
    """Splits long Telegram messages safely within the 4096-character limit."""
    limit = 3900
    if len(text) <= limit:
        _send_html(chat_id, text, reply_markup=reply_markup)
        return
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
    for idx, chunk in enumerate(chunks):
        markup = reply_markup if idx == len(chunks) - 1 else None
        _send_html(chat_id, chunk, reply_markup=markup)


def _clear_markup_or_edit(chat_id: int, message_id: int | None, new_text: str | None = None) -> None:
    if not message_id:
        return
    if new_text is not None:
        try:
            _edit_html(chat_id, message_id, new_text)
            return
        except telebot.apihelper.ApiTelegramException:
            pass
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


def _build_scene_payload(view: SceneView) -> tuple[str, InlineKeyboardMarkup]:
    """Formats scene header/body and wraps overly long option texts neatly above compact inline buttons."""
    long_mode = any(len(" ".join(t.split())) > INLINE_BTN_MAX for _, t in view.options)
    parts = [f"<i>{_esc(view.chapter_title)}</i>", SEP, "", _esc(view.text)]

    markup = InlineKeyboardMarkup(row_width=1)
    if long_mode and view.options:
        parts.extend(["", SEP, "<b>Варианты:</b>"])
        for disp_idx, (real_idx, btn_text) in enumerate(view.options, 1):
            wrapped = _esc(_wrap_block(btn_text, TEXT_WRAP_WIDTH))
            parts.append(f"<b>{disp_idx}.</b> {wrapped}")
            short_lbl = f"{disp_idx}. {_shorten_label(btn_text, INLINE_BTN_MAX - 3)}"
            markup.add(InlineKeyboardButton(short_lbl, callback_data=f"opt|{view.scene_id}|{real_idx}"))
    else:
        for real_idx, btn_text in view.options:
            markup.add(InlineKeyboardButton(btn_text, callback_data=f"opt|{view.scene_id}|{real_idx}"))

    if view.can_return_to_fail:
        fail_lbl = _shorten_label("Вернуться к месту провала", INLINE_BTN_MAX)
        markup.add(InlineKeyboardButton(fail_lbl, callback_data="rb|fail"))

    if view.is_ending_scene:
        if view.can_step_back:
            markup.add(InlineKeyboardButton("На шаг назад", callback_data="rb|death"))
        markup.add(
            InlineKeyboardButton("Менеджер глав", callback_data="rb|ch_menu"),
            InlineKeyboardButton("Концовки", callback_data="show|endings"),
        )

    return "\n".join(parts), markup


def _build_rollback_markup(
    can_step_back: bool,
    can_return_to_fail: bool = False,
    chapter_title: str = "",
) -> InlineKeyboardMarkup:
    markup = InlineKeyboardMarkup(row_width=1)
    if can_return_to_fail:
        markup.add(InlineKeyboardButton("Вернуться к месту провала", callback_data="rb|fail"))
    elif can_step_back:
        markup.add(InlineKeyboardButton("На шаг назад", callback_data="rb|death"))
    ch_label = _shorten_label(f"В начало главы: {chapter_title}" if chapter_title else "В начало текущей главы", 38)
    markup.add(InlineKeyboardButton(ch_label, callback_data="rb|cur_ch"))
    markup.add(InlineKeyboardButton("Менеджер глав", callback_data="rb|ch_menu"))
    markup.add(
        InlineKeyboardButton("Концовки", callback_data="show|endings"),
        InlineKeyboardButton("Начать квест заново", callback_data="restart"),
    )
    return markup


def send_scene_view(chat_id: int, view: SceneView | None, edit_message_id: int | None = None) -> None:
    if not view:
        _send_html(chat_id, "Квест не выбран. Используй /start или /choose.")
        return

    if view.missing_scene:
        msg = "<b>Ошибка:</b> сцена не найдена."
        markup = _build_rollback_markup(view.can_step_back, view.can_return_to_fail, view.chapter_title)
        if edit_message_id:
            try:
                _edit_html(chat_id, edit_message_id, msg, reply_markup=markup)
                return
            except telebot.apihelper.ApiTelegramException:
                pass
        _send_html(chat_id, msg, reply_markup=markup)
        return

    if view.is_finished:
        _clear_markup_or_edit(chat_id, edit_message_id)
        status = engine.get_status_summary(chat_id, view.quest_id)
        ch_title = status["chapter_title"] if status else view.chapter_title
        markup = _build_rollback_markup(view.can_step_back, view.can_return_to_fail, ch_title)
        _send_html(
            chat_id,
            f"<b>Пробег остановлен</b>\n"
            f"Глава: {_esc(ch_title)}\n"
            f"Концовки: <code>{view.unlocked_count}/{view.total_endings}</code>\n"
            f"{SEP}\n"
            "Выбери действие:",
            reply_markup=markup,
        )
        return

    scene_body, markup = _build_scene_payload(view)
    if edit_message_id:
        try:
            _edit_html(chat_id, edit_message_id, scene_body, reply_markup=markup)
        except telebot.apihelper.ApiTelegramException as exc:
            if "message is not modified" not in str(exc).lower():
                _send_chunked(chat_id, scene_body, reply_markup=markup)
    else:
        _send_chunked(chat_id, scene_body, reply_markup=markup)

    if view.is_ending_scene and view.total_endings > 0:
        badge = "Открыта новая концовка" if view.ending_unlocked_now else "Концовка уже открыта ранее"
        _send_html(
            chat_id,
            f"<b>{badge}</b>\n"
            f"Финал: {_esc(view.ending_title)}\n"
            f"Прогресс: <code>{view.unlocked_count}/{view.total_endings}</code>",
        )


def send_ending_outcome(chat_id: int, res: ChoiceResult, edit_message_id: int | None = None) -> None:
    ending_body = f"<b>КОНЕЦ ВЕТКИ</b>\n{SEP}\n\n{_esc(res.ending_text)}"
    if edit_message_id:
        try:
            _edit_html(chat_id, edit_message_id, ending_body)
        except telebot.apihelper.ApiTelegramException:
            _send_chunked(chat_id, ending_body)
    else:
        _send_chunked(chat_id, ending_body)

    if res.sticker:
        try:
            bot.send_sticker(chat_id, res.sticker)
        except telebot.apihelper.ApiTelegramException:
            bot.send_message(chat_id, f"[Sticker placeholder: {res.sticker}]")

    status_badge = "Открыта новая концовка" if res.ending_is_new else "Эта концовка уже была открыта"
    total_part = f"{res.unlocked_count}/{res.total_endings}" if res.total_endings > 0 else f"{res.unlocked_count}"

    if res.auto_rolled_back_to_chapter and res.scene_view:
        _send_html(
            chat_id,
            f"<b>{status_badge}</b>\n"
            f"Концовки: <code>{total_part}</code>\n"
            f"{SEP}\n"
            f"Автооткат к началу главы: <i>{_esc(res.died_in_chapter_title)}</i>\n"
            "Можно сразу переиграть главу или нажать «Вернуться к месту провала» под сценой.",
        )
        send_scene_view(chat_id, res.scene_view)
        return

    footer = (
        f"<b>{status_badge}</b>\n"
        f"Концовки: <code>{total_part}</code>\n"
        f"Глава: {_esc(res.died_in_chapter_title)}\n"
        f"{SEP}\n"
        "Куда откатиться?"
    )
    markup = _build_rollback_markup(res.can_step_back, res.can_return_to_fail, res.died_in_chapter_title)
    _send_html(chat_id, footer, reply_markup=markup)


def send_main_menu(chat_id: int, quest_id: str | None = None) -> None:
    qid = quest_id or _ensure_active_quest(chat_id)
    if not qid:
        send_quest_picker(chat_id)
        return
    st = engine.get_status_summary(chat_id, qid)
    markup = InlineKeyboardMarkup(row_width=1)
    if st and st["can_step_back"]:
        markup.add(InlineKeyboardButton("Продолжить игру", callback_data="resume_quest"))
    else:
        markup.add(InlineKeyboardButton("К текущей сцене", callback_data="resume_quest"))
    markup.add(
        InlineKeyboardButton("Менеджер глав (откат)", callback_data="rb|ch_menu"),
        InlineKeyboardButton("Концовки", callback_data="show|endings"),
        InlineKeyboardButton("Начать квест заново", callback_data="restart"),
    )
    if len(engine.quests) > 1:
        markup.add(InlineKeyboardButton("Сменить квест", callback_data="show|choose"))

    ch_title = st["chapter_title"] if st else ""
    flags_txt = st["flags_summary"] if st else "стартовые"
    end_txt = f"{st['unlocked_endings']}/{st['total_endings']}" if st else "0/0"
    _send_html(
        chat_id,
        f"<b>Меню: {_esc(st['quest_title'] if st else qid)}</b>\n"
        f"{SEP}\n"
        f"Глава: {_esc(ch_title)}\n"
        f"Флаги: <code>{_esc(flags_txt)}</code>\n"
        f"Концовки: <code>{end_txt}</code>",
        reply_markup=markup,
    )


def send_chapters_menu(chat_id: int, quest_id: str | None = None, edit_message_id: int | None = None) -> None:
    qid = quest_id or _ensure_active_quest(chat_id)
    if not qid:
        _send_html(chat_id, "Сначала выбери квест через /choose или /start.")
        return

    chapters = engine.get_chapters_overview(chat_id, qid)
    if not chapters:
        _send_html(chat_id, "Главы не найдены.")
        return

    lines = [
        "<b>Менеджер глав</b>",
        "Откат сохраняет флаги и выборы на входе в главу (переход вперёд закрыт).",
        SEP,
        "",
    ]
    markup = InlineKeyboardMarkup(row_width=1)

    for ch in chapters:
        if ch["can_rollback"]:
            mark = "[Текущая]" if ch["is_current"] else "[Доступна]"
            lines.append(
                f"<b>{mark} {_esc(ch['title'])}</b>\n"
                f"   Вход: <code>{_esc(ch['entry_scene'])}</code>  |  Выборов: {ch['choices_count']}\n"
                f"   Флаги: <code>{_esc(ch['flags_summary'])}</code>\n"
            )
            prefix = "В начало: " if ch["is_current"] else "Откат: "
            btn_text = _shorten_label(f"{prefix}{ch['title']}", INLINE_BTN_MAX + 6)
            markup.add(InlineKeyboardButton(btn_text, callback_data=f"rb|ch|{ch['id']}"))
        else:
            lines.append(f"[Недоступна] {_esc(ch['title'])}\n")

    markup.add(InlineKeyboardButton("Вернуться к текущей сцене", callback_data="rb|back_scene"))
    text = "\n".join(lines)

    if edit_message_id and len(text) <= 3900:
        try:
            _edit_html(chat_id, edit_message_id, text, reply_markup=markup)
            return
        except telebot.apihelper.ApiTelegramException:
            pass
    _send_chunked(chat_id, text, reply_markup=markup)


def send_endings_summary(chat_id: int, quest_id: str | None = None) -> None:
    qid = quest_id or _ensure_active_quest(chat_id)
    if not qid:
        _send_html(chat_id, "Ты ещё не начал квест. Используй /choose или /start.")
        return

    info = engine.get_endings_overview(chat_id, qid)
    if not info:
        _send_html(chat_id, "Данные о концовках недоступны.")
        return

    lines = [
        f"<b>Концовки: {_esc(info['quest_title'])}</b>",
        f"Прогресс: <code>{info['unlocked_count']}/{info['total_endings']}</code> ({info['percent']}%)",
        SEP,
        "",
    ]
    if info["unlocked_items"]:
        for idx, item in enumerate(info["unlocked_items"], 1):
            tag = "[Победа] " if item.get("is_victory") else ""
            lines.append(f"{idx}. {tag}{_esc(item['title'])}")
    else:
        lines.append("Пока не открыто ни одной концовки.")

    if info["locked_count"] > 0:
        lines.append(f"\n{SEP}\nОсталось открыть: <b>{info['locked_count']}</b>")
    _send_chunked(chat_id, "\n".join(lines))


def send_quest_picker(chat_id: int) -> None:
    markup = InlineKeyboardMarkup(row_width=1)
    for q_id, q_def in engine.quests.items():
        markup.add(InlineKeyboardButton(_shorten_label(q_def.title, INLINE_BTN_MAX + 6), callback_data=f"start_quest|{q_id}"))
    _send_html(chat_id, "<b>Выбери квест:</b>", reply_markup=markup)


def begin_or_prompt_quest(chat_id: int, quest_id: str) -> None:
    if quest_id not in engine.quests:
        return
    qdef = engine.quests[quest_id]
    engine.set_active_quest(chat_id, quest_id)

    if engine.has_resume_state(chat_id, quest_id):
        status = engine.get_status_summary(chat_id, quest_id)
        view = engine.get_current_view(chat_id, quest_id)
        markup = InlineKeyboardMarkup(row_width=1)
        markup.add(InlineKeyboardButton("Продолжить с места остановки", callback_data="resume_quest"))
        if view and view.can_return_to_fail:
            markup.add(InlineKeyboardButton("Вернуться к месту провала", callback_data="rb|fail"))
        markup.add(
            InlineKeyboardButton("Менеджер глав (откат)", callback_data="rb|ch_menu"),
            InlineKeyboardButton("Начать сначала", callback_data="restart"),
        )
        ch_title = status["chapter_title"] if status else ""
        flags_txt = status["flags_summary"] if status else ""
        _send_html(
            chat_id,
            f"<b>Сохранённый прогресс: {_esc(qdef.title)}</b>\n"
            f"{SEP}\n"
            f"Глава: {_esc(ch_title)}\n"
            f"Флаги: <code>{_esc(flags_txt)}</code>\n"
            f"Концовки: <code>{status['unlocked_endings'] if status else 0}/{qdef.total_endings}</code>",
            reply_markup=markup,
        )
        return

    view = engine.start_quest(chat_id, quest_id, preserve_progress=False)
    _send_html(chat_id, _esc(qdef.data.get("initial_message", "Welcome to the game!")))
    send_scene_view(chat_id, view)


@bot.message_handler(commands=["start"])
def cmd_start(message):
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
    send_main_menu(message.chat.id)


@bot.message_handler(commands=["choose"])
def cmd_choose(message):
    chat_id = message.chat.id
    if not engine.quests:
        _send_html(chat_id, "Квесты не загружены.")
        return
    send_quest_picker(chat_id)


@bot.message_handler(commands=["continue"])
def cmd_continue(message):
    chat_id = message.chat.id
    qid = _ensure_active_quest(chat_id)
    if not qid:
        _send_html(chat_id, "Сначала выбери квест: /choose или /start.")
        return
    send_scene_view(chat_id, engine.get_current_view(chat_id, qid))


@bot.message_handler(commands=["back"])
def cmd_back(message):
    chat_id = message.chat.id
    qid = _ensure_active_quest(chat_id)
    if not qid:
        _send_html(chat_id, "Сначала выбери квест: /choose или /start.")
        return
    res = engine.rollback_to_death(chat_id, qid)
    if res.success:
        _send_html(
            chat_id,
            f"<b>{_esc(res.message)}</b>\n"
            f"Флаги: <code>{_esc(res.restored_flags_summary)}</code>",
        )
        send_scene_view(chat_id, res.scene_view)
    else:
        _send_html(chat_id, _esc(res.message))


@bot.message_handler(commands=["chapters"])
def cmd_chapters(message):
    send_chapters_menu(message.chat.id)


@bot.message_handler(commands=["endings"])
def cmd_endings(message):
    send_endings_summary(message.chat.id)


@bot.message_handler(commands=["status"])
def cmd_status(message):
    chat_id = message.chat.id
    qid = _ensure_active_quest(chat_id)
    if not qid:
        _send_html(chat_id, "Сначала выбери квест: /choose или /start.")
        return
    st = engine.get_status_summary(chat_id, qid)
    if not st:
        _send_html(chat_id, "Статус недоступен.")
        return
    lines = [
        f"<b>{_esc(st['quest_title'])}</b>",
        SEP,
        f"Глава: {_esc(st['chapter_title'])}",
        f"Сцена: <code>{_esc(st['scene_id'])}</code>",
        f"Флаги: <code>{_esc(st['flags_summary'])}</code>",
        f"Открыто глав: <code>{st['unlocked_chapters']}/{st['total_chapters']}</code>",
        f"Концовки: <code>{st['unlocked_endings']}/{st['total_endings']}</code>",
    ]
    if st["recent_choices"]:
        lines.extend(["", SEP, "<b>Последние выборы:</b>"])
        for item in st["recent_choices"]:
            lines.append(f"• <code>{_esc(item['scene'])}</code> — {_esc(item['choice'])}")
    _send_chunked(chat_id, "\n".join(lines))


@bot.callback_query_handler(
    func=lambda call: (
        call.data.startswith("start_quest|")
        or call.data.startswith("opt|")
        or call.data.startswith("rb|")
        or call.data in {"restart", "resume_quest", "show|endings", "show|choose"}
    )
)
def handle_callback(call):
    chat_id = call.message.chat.id
    msg_id = call.message.message_id
    data = call.data

    if data == "show|endings":
        _safe_answer(call.id)
        send_endings_summary(chat_id)
        return

    if data == "show|choose":
        _safe_answer(call.id)
        send_quest_picker(chat_id)
        return

    if data.startswith("start_quest|"):
        _safe_answer(call.id)
        _clear_markup_or_edit(chat_id, msg_id)
        _, quest_id = data.split("|", 1)
        begin_or_prompt_quest(chat_id, quest_id)
        return

    if data == "resume_quest":
        _safe_answer(call.id)
        _clear_markup_or_edit(chat_id, msg_id)
        qid = _ensure_active_quest(chat_id)
        send_scene_view(chat_id, engine.get_current_view(chat_id, qid))
        return

    if data == "restart":
        _safe_answer(call.id)
        _clear_markup_or_edit(chat_id, msg_id)
        qid = _ensure_active_quest(chat_id)
        if qid:
            qdef = engine.quests[qid]
            _send_html(chat_id, _esc(qdef.data.get("initial_message", "Начинаем заново!")))
            send_scene_view(chat_id, engine.restart_quest(chat_id, qid, keep_chapters=False))
        return

    if data.startswith("rb|"):
        _safe_answer(call.id)
        qid = _ensure_active_quest(chat_id)
        if not qid:
            _send_html(chat_id, "Квест не выбран. Используй /start.")
            return

        if data == "rb|ch_menu":
            send_chapters_menu(chat_id, qid)
            return

        if data == "rb|back_scene":
            _clear_markup_or_edit(chat_id, msg_id)
            send_scene_view(chat_id, engine.get_current_view(chat_id, qid))
            return

        _clear_markup_or_edit(chat_id, msg_id)
        if data == "rb|fail":
            res = engine.rollback_to_fail(chat_id, qid)
        elif data == "rb|death":
            res = engine.rollback_to_death(chat_id, qid)
        elif data == "rb|cur_ch":
            res = engine.rollback_to_current_chapter(chat_id, qid)
        elif data.startswith("rb|ch|"):
            ch_id = data.split("|", 2)[2]
            res = engine.rollback_to_chapter(chat_id, ch_id, qid)
        else:
            return

        if res.success:
            _send_html(
                chat_id,
                f"<b>{_esc(res.message)}</b>\n"
                f"Флаги: <code>{_esc(res.restored_flags_summary)}</code>",
            )
            send_scene_view(chat_id, res.scene_view)
        else:
            _send_html(chat_id, _esc(res.message))
        return

    # opt|<scene_id>|<opt_idx>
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
        _safe_answer(call.id, "Нажми /start для начала квеста")
        return

    res = engine.choose_option(chat_id, scene_id, opt_idx, quest_id=qid)
    if res.stale:
        _safe_answer(call.id, "Эта кнопка уже устарела — показываю актуальную сцену")
        _clear_markup_or_edit(chat_id, msg_id)
        send_scene_view(chat_id, res.scene_view)
        return

    if not res.valid:
        _safe_answer(call.id, res.error or "Действие недоступно")
        return

    _safe_answer(call.id)
    for note in res.messages:
        _send_html(chat_id, _esc(note))

    if res.ending_triggered:
        send_ending_outcome(chat_id, res, edit_message_id=msg_id)
        return

    if res.sticker:
        try:
            bot.send_sticker(chat_id, res.sticker)
        except telebot.apihelper.ApiTelegramException:
            bot.send_message(chat_id, f"[Sticker placeholder: {res.sticker}]")

    if res.chapter_changed and res.new_chapter_title:
        _send_html(
            chat_id,
            f"<b>Новая глава:</b> {_esc(res.new_chapter_title)}\n"
            "Чекпоинт сохранён.",
        )

    send_scene_view(chat_id, res.scene_view, edit_message_id=msg_id)


def _shutdown_handler(signum, _frame):
    print(f"\nReceived signal {signum}, saving SQLite progress and shutting down cleanly...")
    try:
        bot.stop_polling()
    except Exception:
        pass
    engine.close()
    sys.exit(0)


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, _shutdown_handler)
    signal.signal(signal.SIGINT, _shutdown_handler)

    print("Setting up bot commands...")
    bot.set_my_commands(
        [
            BotCommand("/start", "Начать или продолжить квест"),
            BotCommand("/menu", "Меню (главы, статус, концовки)"),
            BotCommand("/chapters", "Менеджер глав (откат назад)"),
            BotCommand("/continue", "Вернуться к текущей сцене"),
            BotCommand("/back", "Откат на шаг назад"),
            BotCommand("/endings", "Прогресс и список концовок"),
            BotCommand("/status", "Текущая глава, флаги и выборы"),
            BotCommand("/choose", "Выбрать другой квест"),
        ]
    )
    print("Engine is running and ready...")
    try:
        bot.infinity_polling()
    finally:
        engine.close()
