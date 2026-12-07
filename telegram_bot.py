"""Telegram bot client powered by QuestEngine with persistence and chapter rollbacks."""

from __future__ import annotations

import os
import signal
import sys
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

print(f"Quests loaded: {len(engine.quests)}")
for qid, qdef in engine.quests.items():
    print(f"  - {qid}: '{qdef.title}' ({len(qdef.chapters)} chapters, {qdef.total_endings} endings)")


def _safe_answer(call_id: str, text: str | None = None) -> None:
    try:
        bot.answer_callback_query(call_id, text=text)
    except Exception as exc:
        print(f"Failed to answer callback query: {exc}")


def _send_chunked(chat_id: int, text: str, reply_markup: InlineKeyboardMarkup | None = None) -> None:
    """Splits long Telegram messages safely within the 4096-character limit."""
    limit = 3900
    if len(text) <= limit:
        bot.send_message(chat_id, text, reply_markup=reply_markup)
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
        bot.send_message(chat_id, chunk, reply_markup=markup)


def _clear_markup_or_edit(chat_id: int, message_id: int | None, new_text: str | None = None) -> None:
    if not message_id:
        return
    if new_text is not None:
        try:
            bot.edit_message_text(new_text, chat_id=chat_id, message_id=message_id)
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


def _build_scene_markup(view: SceneView) -> InlineKeyboardMarkup:
    markup = InlineKeyboardMarkup(row_width=1)
    for idx, btn_text in view.options:
        markup.add(InlineKeyboardButton(btn_text, callback_data=f"opt|{view.scene_id}|{idx}"))
    if view.is_ending_scene:
        markup.add(
            InlineKeyboardButton("📚 Выбрать главу (откат)", callback_data="rb|ch_menu"),
            InlineKeyboardButton("🏆 Концовки", callback_data="show|endings"),
        )
    return markup


def _build_rollback_markup(
    can_step_back: bool,
    chapter_title: str = "",
) -> InlineKeyboardMarkup:
    markup = InlineKeyboardMarkup(row_width=1)
    if can_step_back:
        markup.add(InlineKeyboardButton("🔙 На место смерти (шаг назад)", callback_data="rb|death"))
    ch_label = f"📖 В начало главы ({chapter_title})" if chapter_title else "📖 В начало текущей главы"
    if len(ch_label) > 54:
        ch_label = ch_label[:51] + "…"
    markup.add(InlineKeyboardButton(ch_label, callback_data="rb|cur_ch"))
    markup.add(InlineKeyboardButton("📚 Выбрать главу для отката", callback_data="rb|ch_menu"))
    markup.add(
        InlineKeyboardButton("🏆 Концовки", callback_data="show|endings"),
        InlineKeyboardButton("🔄 Начать квест заново", callback_data="restart"),
    )
    return markup


def send_scene_view(chat_id: int, view: SceneView | None, edit_message_id: int | None = None) -> None:
    if not view:
        bot.send_message(chat_id, "Квест не выбран. Нажми /start или /choose.")
        return

    if view.missing_scene:
        msg = "Error: scene not found!"
        markup = _build_rollback_markup(view.can_step_back, view.chapter_title)
        if edit_message_id:
            try:
                bot.edit_message_text(msg, chat_id=chat_id, message_id=edit_message_id, reply_markup=markup)
                return
            except telebot.apihelper.ApiTelegramException:
                pass
        bot.send_message(chat_id, msg, reply_markup=markup)
        return

    if view.is_finished:
        _clear_markup_or_edit(chat_id, edit_message_id)
        status = engine.get_status_summary(chat_id, view.quest_id)
        ch_title = status["chapter_title"] if status else view.chapter_title
        markup = _build_rollback_markup(view.can_step_back, ch_title)
        bot.send_message(
            chat_id,
            f"💀 Пробег остановлен на главе «{ch_title}».\n"
            f"🏆 Концовки: {view.unlocked_count}/{view.total_endings}\n\n"
            "Выбери действие для продолжения:",
            reply_markup=markup,
        )
        return

    markup = _build_scene_markup(view)
    if edit_message_id:
        try:
            bot.edit_message_text(view.text, chat_id=chat_id, message_id=edit_message_id, reply_markup=markup)
        except telebot.apihelper.ApiTelegramException as exc:
            if "message is not modified" not in str(exc).lower():
                _send_chunked(chat_id, view.text, reply_markup=markup)
    else:
        _send_chunked(chat_id, view.text, reply_markup=markup)

    if view.is_ending_scene and view.total_endings > 0:
        badge = "🆕 Открыта новая концовка!" if view.ending_unlocked_now else "🏆 Концовка уже открыта ранее."
        bot.send_message(
            chat_id,
            f"{badge}\nФинал: {view.ending_title}\n"
            f"Прогресс: {view.unlocked_count}/{view.total_endings}",
        )


def send_ending_outcome(chat_id: int, res: ChoiceResult, edit_message_id: int | None = None) -> None:
    ending_body = f"💀 {res.ending_text}"
    if edit_message_id:
        try:
            bot.edit_message_text(ending_body, chat_id=chat_id, message_id=edit_message_id)
        except telebot.apihelper.ApiTelegramException:
            _send_chunked(chat_id, ending_body)
    else:
        _send_chunked(chat_id, ending_body)

    if res.sticker:
        try:
            bot.send_sticker(chat_id, res.sticker)
        except telebot.apihelper.ApiTelegramException:
            bot.send_message(chat_id, f"[Sticker placeholder: {res.sticker}]")

    status_badge = "🆕 Открыта новая концовка!" if res.ending_is_new else "🔁 Эта концовка уже была открыта."
    total_part = f"{res.unlocked_count}/{res.total_endings}" if res.total_endings > 0 else f"{res.unlocked_count}"
    footer = (
        f"{status_badge}\n"
        f"🏆 Концовки: {total_part}\n"
        f"📍 Глава: {res.died_in_chapter_title}\n\n"
        "Куда откатимся?"
    )
    markup = _build_rollback_markup(res.can_step_back, res.died_in_chapter_title)
    bot.send_message(chat_id, footer, reply_markup=markup)


def send_chapters_menu(chat_id: int, quest_id: str | None = None, edit_message_id: int | None = None) -> None:
    qid = quest_id or _ensure_active_quest(chat_id)
    if not qid:
        bot.send_message(chat_id, "Сначала выбери квест через /choose или /start.")
        return

    chapters = engine.get_chapters_overview(chat_id, qid)
    if not chapters:
        bot.send_message(chat_id, "Главы не найдены.")
        return

    lines = ["📚 Откат по главам (сохраняются выборы и флаги на момент входа):", ""]
    markup = InlineKeyboardMarkup(row_width=1)

    for ch in chapters:
        if ch["unlocked"]:
            icon = "📍" if ch["is_current"] else "✅"
            lines.append(
                f"{icon} {ch['title']}\n"
                f"   └ Сцена: {ch['entry_scene']} | Выборов: {ch['choices_count']} | Флаги: {ch['flags_summary']}"
            )
            btn_text = f"{icon} {ch['title']}"
            if len(btn_text) > 54:
                btn_text = btn_text[:51] + "…"
            markup.add(InlineKeyboardButton(btn_text, callback_data=f"rb|ch|{ch['id']}"))
        else:
            lines.append(f"🔒 {ch['title']} — ещё не открыта")

    markup.add(InlineKeyboardButton("↩️ Вернуться к текущей сцене", callback_data="rb|back_scene"))
    text = "\n".join(lines)

    if edit_message_id and len(text) <= 3900:
        try:
            bot.edit_message_text(text, chat_id=chat_id, message_id=edit_message_id, reply_markup=markup)
            return
        except telebot.apihelper.ApiTelegramException:
            pass
    _send_chunked(chat_id, text, reply_markup=markup)


def send_endings_summary(chat_id: int, quest_id: str | None = None) -> None:
    qid = quest_id or _ensure_active_quest(chat_id)
    if not qid:
        bot.send_message(chat_id, "Ты ещё не начал квест. Нажми /choose или /start.")
        return

    info = engine.get_endings_overview(chat_id, qid)
    if not info:
        bot.send_message(chat_id, "Данные о концовках недоступны.")
        return

    header = f"🏆 Концовки квеста «{info['quest_title']}»: {info['unlocked_count']}/{info['total_endings']} ({info['percent']}%)"
    lines = [header, ""]
    if info["unlocked_items"]:
        for item in info["unlocked_items"]:
            icon = "👑" if item.get("is_victory") else "✅"
            lines.append(f"{icon} {item['title']}")
    else:
        lines.append("Пока не открыто ни одной концовки.")

    if info["locked_count"] > 0:
        lines.append(f"\n🔒 Осталось открыть: {info['locked_count']}")
    _send_chunked(chat_id, "\n".join(lines))


def send_quest_picker(chat_id: int) -> None:
    markup = InlineKeyboardMarkup(row_width=1)
    for q_id, q_def in engine.quests.items():
        markup.add(InlineKeyboardButton(q_def.title, callback_data=f"start_quest|{q_id}"))
    bot.send_message(chat_id, "Выбери квест:", reply_markup=markup)


def begin_or_prompt_quest(chat_id: int, quest_id: str) -> None:
    if quest_id not in engine.quests:
        return
    qdef = engine.quests[quest_id]
    engine.set_active_quest(chat_id, quest_id)

    if engine.has_resume_state(chat_id, quest_id):
        status = engine.get_status_summary(chat_id, quest_id)
        markup = InlineKeyboardMarkup(row_width=1)
        if status and status["is_finished"]:
            markup.add(
                InlineKeyboardButton("🔙 На место последней смерти", callback_data="rb|death"),
                InlineKeyboardButton("📖 В начало последней главы", callback_data="rb|cur_ch"),
            )
        else:
            markup.add(InlineKeyboardButton("▶ Продолжить с места остановки", callback_data="resume_quest"))
        markup.add(
            InlineKeyboardButton("📚 Выбрать главу (откат)", callback_data="rb|ch_menu"),
            InlineKeyboardButton("🔄 Начать сначала (концовки сохранятся)", callback_data="restart"),
        )
        ch_title = status["chapter_title"] if status else ""
        flags_txt = status["flags_summary"] if status else ""
        bot.send_message(
            chat_id,
            f"💾 Найден сохранённый прогресс в «{qdef.title}».\n"
            f"📍 Глава: {ch_title}\n"
            f"🚩 Флаги: {flags_txt}\n"
            f"🏆 Концовки: {status['unlocked_endings'] if status else 0}/{qdef.total_endings}",
            reply_markup=markup,
        )
        return

    view = engine.start_quest(chat_id, quest_id, preserve_progress=False)
    bot.send_message(chat_id, qdef.data.get("initial_message", "Welcome to the game!"))
    send_scene_view(chat_id, view)


@bot.message_handler(commands=["start"])
def cmd_start(message):
    chat_id = message.chat.id
    if not engine.quests:
        bot.send_message(chat_id, "No quests loaded!")
        return
    if len(engine.quests) == 1:
        begin_or_prompt_quest(chat_id, next(iter(engine.quests)))
    else:
        send_quest_picker(chat_id)


@bot.message_handler(commands=["choose"])
def cmd_choose(message):
    chat_id = message.chat.id
    if not engine.quests:
        bot.send_message(chat_id, "No quests loaded!")
        return
    send_quest_picker(chat_id)


@bot.message_handler(commands=["continue"])
def cmd_continue(message):
    chat_id = message.chat.id
    qid = _ensure_active_quest(chat_id)
    if not qid:
        bot.send_message(chat_id, "Сначала выбери квест: /choose или /start.")
        return
    send_scene_view(chat_id, engine.get_current_view(chat_id, qid))


@bot.message_handler(commands=["back"])
def cmd_back(message):
    chat_id = message.chat.id
    qid = _ensure_active_quest(chat_id)
    if not qid:
        bot.send_message(chat_id, "Сначала выбери квест: /choose или /start.")
        return
    res = engine.rollback_to_death(chat_id, qid)
    bot.send_message(chat_id, f"{res.message}\n🚩 Флаги: {res.restored_flags_summary}" if res.success else res.message)
    if res.success:
        send_scene_view(chat_id, res.scene_view)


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
        bot.send_message(chat_id, "Сначала выбери квест: /choose или /start.")
        return
    st = engine.get_status_summary(chat_id, qid)
    if not st:
        bot.send_message(chat_id, "Статус недоступен.")
        return
    lines = [
        f"🎮 Квест: {st['quest_title']}",
        f"📍 Глава: {st['chapter_title']} (сцена: {st['scene_id']})",
        f"🚩 Флаги: {st['flags_summary']}",
        f"📚 Открыто глав: {st['unlocked_chapters']}/{st['total_chapters']}",
        f"🏆 Концовки: {st['unlocked_endings']}/{st['total_endings']}",
    ]
    if st["recent_choices"]:
        lines.append("\n🧭 Последние выборы:")
        for item in st["recent_choices"]:
            lines.append(f"• [{item['scene']}] {item['choice']}")
    _send_chunked(chat_id, "\n".join(lines))


@bot.callback_query_handler(
    func=lambda call: (
        call.data.startswith("start_quest|")
        or call.data.startswith("opt|")
        or call.data.startswith("rb|")
        or call.data in {"restart", "resume_quest", "show|endings"}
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
            bot.send_message(chat_id, qdef.data.get("initial_message", "Начинаем заново!"))
            send_scene_view(chat_id, engine.restart_quest(chat_id, qid, keep_chapters=True))
        return

    if data.startswith("rb|"):
        _safe_answer(call.id)
        qid = _ensure_active_quest(chat_id)
        if not qid:
            bot.send_message(chat_id, "Квест не выбран. Нажми /start.")
            return

        if data == "rb|ch_menu":
            send_chapters_menu(chat_id, qid)
            return

        if data == "rb|back_scene":
            _clear_markup_or_edit(chat_id, msg_id)
            send_scene_view(chat_id, engine.get_current_view(chat_id, qid))
            return

        _clear_markup_or_edit(chat_id, msg_id)
        if data == "rb|death":
            res = engine.rollback_to_death(chat_id, qid)
        elif data == "rb|cur_ch":
            res = engine.rollback_to_current_chapter(chat_id, qid)
        elif data.startswith("rb|ch|"):
            ch_id = data.split("|", 2)[2]
            res = engine.rollback_to_chapter(chat_id, ch_id, qid)
        else:
            return

        if res.success:
            bot.send_message(chat_id, f"{res.message}\n🚩 Флаги: {res.restored_flags_summary}")
            send_scene_view(chat_id, res.scene_view)
        else:
            bot.send_message(chat_id, res.message)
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
        _safe_answer(call.id, "Эта кнопка уже устарела — показываю текущую сцену")
        _clear_markup_or_edit(chat_id, msg_id)
        send_scene_view(chat_id, res.scene_view)
        return

    if not res.valid:
        _safe_answer(call.id, res.error or "Действие недоступно")
        return

    _safe_answer(call.id)
    for note in res.messages:
        bot.send_message(chat_id, note)

    if res.ending_triggered:
        send_ending_outcome(chat_id, res, edit_message_id=msg_id)
        return

    if res.sticker:
        try:
            bot.send_sticker(chat_id, res.sticker)
        except telebot.apihelper.ApiTelegramException:
            bot.send_message(chat_id, f"[Sticker placeholder: {res.sticker}]")

    if res.chapter_changed and res.new_chapter_title:
        bot.send_message(chat_id, f"📖 Новая глава: {res.new_chapter_title} (чекпоинт сохранён)")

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
            BotCommand("/continue", "Вернуться к текущей сцене"),
            BotCommand("/back", "Откат на шаг назад (перед смертью)"),
            BotCommand("/chapters", "Выбрать главу для отката"),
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
