# TG-Quest-Engine: Schema-Driven Interactive Fiction Platform

[![Python 3.10+](https://img.shields.io/badge/Python-3.10%2B-3776AB.svg)](https://python.org/)
[![Telegram Bot](https://img.shields.io/badge/Telegram-Bot%20API-2CA5E0.svg)](https://core.telegram.org/bots)
[![Format](https://img.shields.io/badge/Scenario-JSON%20Schema-yellow.svg)](#)
[![Docker](https://img.shields.io/badge/Docker-Containerized-blue.svg)](https://docker.com/)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

TG-Quest-Engine is a data-driven branching interactive fiction platform for Telegram bots and CLI environments. Narrative scenes, chapters, variables, random branches, and endings are defined cleanly in JSON, while `quest_engine.py` persists player progress safely to SQLite across restarts.

---

## Core Features

* **Persistent Progress (SQLite WAL) & Chat History Modes**: Player states, flags, choice history, unlocked chapters, and endings survive container rebuilds and bot restarts (`QUEST_DATA_DIR/progress.db`). Players can configure Telegram chat cleanup in `/settings` (or `/menu` → **Settings**): `Keep full chat history`, `Keep endings + current scene` (deletes previous scene/choice messages while keeping endings), or `Clean chat` (also deletes endings on the next choice or restart).
* **Immersive Telegram UI**:
  * **2-Line ReplyKeyboard Choices**: Scene options use `ReplyKeyboardMarkup` with balanced 2-line wrapping (`wrap_reply_button`) and automatically hide when browsing menus or endings.
  * **Cinematic Chapter Splashes**: Chapter headers appear only on quest start, entering a new chapter, or manual chapter rollback (never repeated on fail auto-rollback).
  * **Media & Multi-Message Scenes**: Supports sequential scene messages, pre-chapter `transition_text`, stickers, and scene/ending images (local file path, URL, or Telegram `file_id`).
* **Chapters & Rollback System**:
  * **Return to Fail Spot**: Steps right back before the fatal choice with exact pre-death variables intact.
  * **Chapter Checkpoints**: Automatically snapshots `state`, flags, and choice history at chapter boundaries.
  * **Chapter Manager** (`/chapters`): Roll back to the start of the current chapter or any previously unlocked chapter.
* **Chapter-Grouped Interactive Endings** (`/endings`): Automatically scans reachable endings using deterministic IDs (`ending_id` or canonical title digest), groups them by chapter, and lets players tap any unlocked ending to view its full text, image, and sticker.
* **Dual Execution Harness**: Shared `QuestEngine` powering both `telegram_bot.py` and `console_bot.py`.

---

## Scenario Schema Extensions

Optional fields supported on top of the standard `initial_state` + `scenes` schema:

* `chapters`: Ordered list of chapters `{ "id": "ch1", "title": "Chapter 1", "start_scene": "scene_1", "scenes": [...] }` (or `"chapter"` per scene).
* `image`: Optional string or conditional list on scenes and `logic` ending blocks (local path under `assets/` or `quests/`, `https://` URL, or Telegram `file_id`).
* `value` list / `\n---\n` & `transition_text`: Split a scene into multiple sequential messages, or emit a transition message before a chapter splash.
* `is_ending` / `is_victory` / `ending_id` / `ending_title`: Marks victory/ending scenes and groups variants of the same logical ending under one canonical ID.
* `countable: false` on defensive fallback `logic` blocks: Prevents unreachable stubs from inflating total endings.
* `actions` on `logic` blocks: Executed alongside `option.actions` when that branch matches.

---

## Execution

### Console Mode

```bash
python3 -m venv venv
source venv/bin/activate
pip install -r requirements.txt
python3 console_bot.py
```

### Telegram Bot Mode (Docker with persistent volume)

```bash
cp .env.example .env
# Set BOT_TOKEN in .env
mkdir -p data
docker build -t tg-quest-bot .
docker run -d --name tg-quest-bot --restart unless-stopped \
  --env-file .env \
  -v "$(pwd)/data:/app/data" \
  tg-quest-bot
```

---

## Directory Structure

```text
tg-quest-engine/
├── quest_engine.py          # Core stateful engine, SQLite store, chapters & endings catalog
├── telegram_bot.py          # Telegram bot frontend (inline keyboards & rollback commands)
├── console_bot.py           # Interactive CLI game runner
├── requirements.txt         # Dependencies
├── Dockerfile               # Container deployment with persistent /app/data volume
├── .env.example             # Environment variable template
└── quests/                  # JSON narrative story packages (*.example tracked)
```

---

## License

This project is open-source software licensed under the [MIT License](LICENSE).
