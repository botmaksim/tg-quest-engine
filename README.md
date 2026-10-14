# TG-Quest-Engine: Schema-Driven Interactive Fiction Platform

[![Python 3.10+](https://img.shields.io/badge/Python-3.10%2B-3776AB.svg)](https://python.org/)
[![Telegram Bot](https://img.shields.io/badge/Telegram-Bot%20API-2CA5E0.svg)](https://core.telegram.org/bots)
[![Format](https://img.shields.io/badge/Scenario-JSON%20Schema-yellow.svg)](#)
[![Docker](https://img.shields.io/badge/Docker-Containerized-blue.svg)](https://docker.com/)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

TG-Quest-Engine is a data-driven branching interactive fiction and text quest platform for Telegram bots and command-line environments. Game logic, story branches, player inventory variables, random events, and conditional requirements are isolated in JSON configuration files, allowing complete scenarios to be written without code changes.

---

## Table of Contents
1. [Core Features](#core-features)
2. [Scenario Schema](#scenario-schema)
3. [Prerequisites](#prerequisites)
4. [Execution](#execution)
5. [Directory Structure](#directory-structure)
6. [License](#license)

---

## Core Features

* **JSON Scenario Definition**: Narrative scenes, transitions, and logic operators authored entirely in JSON.
* **Dual Execution Harness**: Runs natively as a Telegram bot with inline keyboard navigation or as a local console narrative.
* **Dynamic Variable Tracking**: Supports numerical counters, flags, inventories, and probabilistic outcome branches.
* **Session Isolation**: Independent player states persisted across game sessions.

---

## Scenario Schema

Story files define states and available options:

```json
{
  "start": {
    "text": "You stand before a heavy stone door.",
    "buttons": [
      { "text": "Inspect the lock", "goto": "inspect_lock" },
      { "text": "Turn back", "goto": "retreat" }
    ]
  }
}
```

---

## Prerequisites

* Python 3.10 or higher
* Telegram Bot API token for Telegram deployment

---

## Execution

### Console Mode

```bash
git clone git@github.com:botmaksim/tg-quest-engine.git
cd tg-quest-engine

python3 -m venv venv
source venv/bin/activate
pip install -r requirements.txt

python3 console_bot.py
```

### Telegram Bot Mode

```bash
cp .env.example .env
# Set BOT_TOKEN in .env

python3 telegram_bot.py
```

---

## Directory Structure

```text
tg-quest-engine/
├── telegram_bot.py          # Telegram bot client using inline keyboards
├── console_bot.py           # Interactive CLI game loop runner
├── requirements.txt         # Dependencies
├── Dockerfile               # Container deployment definition
├── .env.example             # Environment variable template
└── quests/                  # JSON narrative story packages
```

---

## License

This project is open-source software licensed under the [MIT License](LICENSE).
