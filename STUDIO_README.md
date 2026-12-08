# Quest Studio (`studio` branch)

**Quest Studio** is an interactive visual UML authoring environment for `tg-quest-engine` with visual route subgroups, clean flag-influence edge bundling, sticker management, a live engine simulator, and a built-in guide:

* **Interactive UML Quest Compiler** — edit **directly on the diagram**: click any **Scene**, **Ending**, **Chapter header**, **Visual Subgroup**, or **Transition arrow/pill** to edit text, choice buttons, No-Code/Python flag actions, stickers, and conditions.
* **Visual Chapter Subgroups (`studio_meta/*.json`)** — organize routes inside chapters into visual sub-boxes without altering compiled `quests/*.json`.
* **Per-Node Flag Influence Controls** — mute noisy outgoing green variable-influence edges on specific scenes (the starting scene is muted by default).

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

## 3. Interactive UML Quest Compiler

* **Click any Scene or Ending card** to edit its chapter, visual subgroup, conditional text variants, image (`Image`: local path under `assets/` or `quests/`, URL, or Telegram `file_id` with live preview), flag-influence visibility, or ending metadata (`ending_id`, `ending_title`, `image`, `sticker`, `countable`, `Victory`).
* Use `\n---\n` inside scene text (or a list of strings in JSON) to split a scene into multiple sequential Telegram messages, and inspect scene/ending images live inside the **Engine Simulator**.
* **Click any Transition arrow or label pill** (or click an option chip inside a Scene card) to edit:
  * **Choice Button Label** (shown on Telegram `ReplyKeyboardMarkup`)
  * **Flag Actions (`actions`)**: No-Code Builder (`=`, `+=`, `-=`, `Toggle`) or **Py** mode for arbitrary Python
  * **Branch Conditions (`logic`)**: `Default`, No-Code `Builder` (`==`, `!=`, `>=`, `<=`, `>`, `<`), `Random %` slider, or `Python`
  * **Target**: Scene (`next`) or Ending/Fail node
* **Visual Chapter Subgroups (`+ Subgroup` / `G`)**: group scenes within a chapter by route/branch. Stored in `studio_meta/<id>.json` so `quests/<id>.json` and `QuestEngine` stay 100% clean.

### Keyboard Shortcuts (when not typing in an input)
| Key | Action |
|---|---|
| `Ctrl+K` or `/` | Open **Command Palette** (fuzzy-jump to any scene/ending or run action) |
| `S` or `N` | Create a new **Scene** |
| `E` | Create a new **Ending / Fail** |
| `C` / `G` | Create a new **Chapter** / **Visual Subgroup** |
| `D` / `R` | **Duplicate** / **Rename** selected node |
| `L` | Toggle **Link Mode** (click source scene, then target node to create a choice + arrow) |
| `I` | Toggle global green **Flag Influence** edges |
| `B` | Toggle left navigator sidebar |
| `A` / `0` | **Auto-Layout** / **Center** pan & zoom |
| `Ctrl+Z` | **Undo** last edit (up to 25 steps) |
| `Delete` / `Backspace` | Delete selected node or transition |
| `Ctrl+S` / `Ctrl+Enter` | Save to `quests/<id>.json` + `studio_meta/<id>.json` / Open **Engine Simulator** |
| `?` | Open **Guide & Examples** |

---

## 4. Import & Export (JSON & Interactive HTML UML)

* **Export JSON**: compiles cleanly into `quests/<id>.json` for `tg-quest-engine` (zero visual metadata).
* **Export UML...**:
  * **Interactive UML (.html)** — standalone `quest_uml.html`-style interactive diagram (pan/zoom, chapters, subgroups, scenes, endings, arrows) with embedded lossless project data so it can be **re-imported** back into Quest Studio.
  * **UML Diagram (.svg)** — static vector diagram.
  * **Mermaid UML (.mmd)** / **PlantUML (.puml)** — text UML diagrams.
  * **Studio Project (.studio.json)** — full Studio snapshot including visual subgroups and per-node flag visibility settings.
* **Import**: auto-detects `*.json`, `*.studio.json`, `*.html` (Interactive UML), `*.mmd`, and `*.puml`.
