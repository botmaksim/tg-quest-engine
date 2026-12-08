# Quest Studio (`studio` branch)

**Quest Studio** is an interactive visual authoring environment for `tg-quest-engine`, designed around two tightly integrated layers plus a live engine simulator and a built-in interactive guide:

1. **1. Storyboard & Notes (Human Layer)** — a freeform, non-compiled canvas for plot beats, sticky notes, author comments, and rough arrows. Nothing here is compiled into engine JSON, so you can brainstorm freely and promote ideas to Tool 2 when ready.
2. **2. UML Quest Compiler (Engine Layer)** — an interactive UML diagram (modeled after `quest_uml.html`) where you edit **directly on the diagram**: click any **Scene**, **Ending**, **Chapter header**, or **Transition arrow/pill** to edit text, choice buttons, No-Code/Python flag actions, and conditions.

---

## 1. Quick Start

```bash
git checkout studio
python3 studio.py --host 127.0.0.1 --port 8765
# Open http://127.0.0.1:8765/
```

Click **Guide (?)** in the top bar (or press `?`) at any time for the built-in interactive manual, hotkey cheat sheet, and JSON/Python examples.

---

## 2. Opening, Creating, and Saving Quests

1. **Open an existing quest:** pick a quest from the top dropdown (`quests/*.json` or `Example Quest (template)`) and click **Open**.
2. **Create a new quest:** click **Settings** in the UML Inspector (or **Quest Settings & Vars**), set the **File ID** (`quests/<id>.json`), **Quest Name**, **Initial Message**, `initial_state` variables, and **Chapters**.
3. **Validate & Save:** click **Validate** to run `validate_quest_payload` (checks Python syntax, missing `next` targets, and reachable endings), then **Save** (`Ctrl+S`) to write `quests/<id>.json`.

---

## 3. Tool 2: Interactive UML Quest Compiler (Main Workspace)

* **Click any Scene or Ending card** to edit its chapter, conditional text variants, image (`Image`: local path under `assets/` or `quests/`, URL, or Telegram `file_id` with live preview), or ending metadata (`ending_id`, `ending_title`, `image`, `sticker`, `countable`, `Victory`).
* Use `\n---\n` inside scene text (or a list of strings in JSON) to split a scene into multiple sequential Telegram messages, and inspect scene/ending images live inside the **Engine Simulator**.
* **Click any Transition arrow or label pill** (or click an option chip inside a Scene card) to edit:
  * **Choice Button Label** (shown on Telegram `ReplyKeyboardMarkup`)
  * **Flag Actions (`actions`)**: No-Code Builder (`=`, `+=`, `-=`, `Toggle`) or **Py** mode for arbitrary Python
  * **Branch Conditions (`logic`)**: `Default`, No-Code `Builder` (`==`, `!=`, `>=`, `<=`, `>`, `<`), `Random %` slider, or `Python`
  * **Target**: Scene (`next`) or Ending/Fail node

### Keyboard Shortcuts (when not typing in an input)
| Key | Action |
|---|---|
| `Ctrl+K` or `/` | Open **Command Palette** (fuzzy-jump to any scene/ending or run action) |
| `S` or `N` | Create a new **Scene** |
| `E` | Create a new **Ending / Fail** |
| `C` | Create a new **Chapter** |
| `D` / `R` | **Duplicate** / **Rename** selected node |
| `L` | Toggle **Link Mode** (click source scene, then target node to create a choice + arrow) |
| `B` | Toggle left navigator sidebar |
| `A` / `0` | **Auto-Layout** / **Center** pan & zoom |
| `Ctrl+Z` | **Undo** last edit (up to 25 steps) |
| `Delete` / `Backspace` | Delete selected node or transition |
| `Ctrl+S` / `Ctrl+Enter` | Save to `quests/<id>.json` / Open **Engine Simulator** |
| `?` | Open **Guide & Examples** |

---

## 4. Tool 1: Storyboard & Notes (Human Layer)

* Add **Story Beats** and **Sticky Notes** and connect them with rough arrows.
* Attach a note to any existing UML scene (`Linked UML Scene`) or click **Pull UML Snapshot** to bring UML scenes onto the board for annotation.
* Click **Promote to UML Scene →** (or **Promote Path →**) to turn freeform beats into real compiled scenes in Tool 2.

---

## 5. Import & Export (JSON & Interactive HTML UML)

* **Export JSON**: compiles Tool 2 into clean `quests/<id>.json` for `tg-quest-engine`.
* **Export UML...**:
  * **Interactive UML (.html)** — standalone `quest_uml.html`-style interactive diagram (pan/zoom, chapters, scenes, endings, arrows) with embedded lossless project data so it can be **re-imported** back into Quest Studio!
  * **UML Diagram (.svg)** — static vector diagram.
  * **Mermaid UML (.mmd)** / **PlantUML (.puml)** — text UML diagrams.
  * **Studio Project (.studio.json)** — full project snapshot including Tool 1 Storyboard & Notes.
* **Import**: auto-detects `*.json`, `*.studio.json`, `*.html` (Interactive UML), `*.mmd`, and `*.puml`.
