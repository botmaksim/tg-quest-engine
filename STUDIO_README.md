# Quest Studio (`studio` branch)

**Quest Studio** is a visual authoring environment for `tg-quest-engine` that combines two tightly integrated tools and a live engine simulator:

1. **Architect (UML / Sketcher)** — a visual node-and-edge canvas for designing quest structure: chapters, scenes, endings/fails, and transitions.
2. **Logic Studio (JSON Compiler)** — a detailed logic editor with no-code builders, raw Python expression support, graph validation, and direct export to `quests/*.json`.

---

## 1. Quick Start

1. Switch to the `studio` branch and start the local Studio server (uses Python standard library + `quest_engine.py`, no extra packages required):
   ```bash
   git checkout studio
   python3 studio.py --host 127.0.0.1 --port 8765
   ```
2. Open in your browser: `http://127.0.0.1:8765/`

> **Offline mode:** Both tools auto-save your working project to browser `localStorage` and support local file import/export even without the server. Running `studio.py` is required for reading/saving `quests/*.json`, engine-level validation, and the **Live Engine Simulator**.

---

## 2. Opening, Creating, and Managing Quests

### Open an existing quest or template
1. Select a quest from the top dropdown (lists all `*.json` files in `quests/` with scene/ending counts, plus `Example Quest (template)` from `quests/example_quest.json.example`).
2. Click **Open** to load the quest into both **Architect** and **Logic Studio**.

### Create a new quest
1. Open **2. Logic Studio (JSON Compiler)** → click **Quest Settings & Variables**.
2. Configure:
   - **File ID** (`quests/<id>.json`, alphanumeric + `_` / `-`) — target filename when saving to disk.
   - **Quest Name** and **Initial Message** (`initial_message`).
   - **Variables & Flags** (`initial_state`) via **+ Variable** (`Bool`, `Number`, `String`).
   - **Chapters** (`chapters`) and each chapter's `start_scene`.

### Validate & Save
* **Validate** — runs the engine validator (`validate_quest_payload`): checks Python syntax of all conditions/actions, verifies all `next` scene targets exist, checks chapter assignments, and counts reachable endings.
* **Save to quests/** — compiles the project to clean `tg-quest-engine` JSON and writes `quests/<id>.json`.

---

## 3. Tool 1: Architect (UML / Sketcher)

Designed for fast, high-level story sketching before writing detailed JSON logic.

* **Canvas navigation:** drag the empty background to pan, scroll to zoom. Use **Center** to reset the view and **Auto-Layout** to organize nodes by chapter.
* **Creating blocks:**
  * **+ Scene** — adds a blue scene node.
  * **+ Ending / Fail** — adds a red (fail) or green (victory) ending node.
  * **+ Chapter** (left sidebar) — adds a new chapter group box.
* **Drawing edges:** click **Link Mode** (or click the blue port dot on the right edge of a scene card), then click the target scene or ending. Draft links are drawn as sketch edges; click a sketch edge to remove it.
* **Author notes:** use the left inspector to write draft scene text, assign a chapter, and attach notes about flags or conditions.

### Bidirectional Sync
* **To Logic Studio →** (in the Architect inspector) — converts new scenes, endings, and sketch edges into **Logic Studio** `options` and `logic` rules without overwriting existing detailed logic.
* **← Sync from Logic Studio** — refreshes the UML canvas with any scenes, endings, chapters, or transitions edited in Logic Studio.
* Click **Open in Logic** in any node's inspector to jump straight to that node in Tool 2.

---

## 4. Tool 2: Logic Studio (JSON Compiler)

Designed for exact quest logic, conditional text, flag mutations, and compiling to `tg-quest-engine` JSON.

### Left Navigator
* Separate lists for **Scenes** (showing option count) and **Endings & Fails** (`End` / `Win` badges), plus instant search by ID, text, or title.

### Scene Editor
* **Scene Text Variants:** add conditional text blocks (the first matching condition is displayed) plus a **Default** fallback.
* **Options (`options`):**
  * **Flag Actions (`actions`):**
    * **No-code builder:** choose a variable (autocompleted from `initial_state`), operator (`=`, `+=`, `-=`, `Toggle`), and value.
    * **Python mode (`Py`):** click **Py** to write any custom Python statement (e.g. `state['score'] = max(0, state['score'] - 2)`), or **UI** to switch back.
  * **Transitions & Conditions (`logic`):**
    * **Default:** unconditional fallback branch.
    * **Builder:** no-code comparison (`==`, `!=`, `>=`, `<=`, `>`, `<`) against a variable.
    * **Random %:** probability slider from `1%` to `99%` (compiles to `random.random() < p`).
    * **Python:** arbitrary Python boolean expression.
    * **Target:** choose **Scene (`next`)** or **Ending / Fail** (select from defined ending blocks).

### Ending / Fail Editor
* Configure `ending_id`, `ending_title` (shown in `/endings`), full ending text, optional Telegram `sticker` `file_id`, **Count in /endings** (`countable`), and **Victory ending**.

---

## 5. Live Engine Simulator

* Click **Test in Engine** in the top bar (or **Test from this scene** inside any scene editor).
* The right-hand **Engine Simulator** drawer runs a live `QuestEngine` session:
  * Displays current scene, chapter, unlocked ending counter, and choice buttons.
  * Shows the live `state` dictionary in real time.
  * Supports **Return to fail spot** when hitting a fail ending.

---

## 6. Import & Export (JSON & UML Diagrams)

### Export
* **Export JSON** — downloads the compiled `<questId>.json` ready for `tg-quest-engine` (UML layout coordinates and sketch notes are stripped cleanly).
* **Export UML...** dropdown:
  * **UML Diagram (.svg)** — vector SVG diagram of chapters, scene/ending cards, and edges (`<id>_uml.svg`).
  * **Mermaid UML (.mmd)** — `flowchart LR` with chapter `subgraph` blocks and labeled transitions.
  * **PlantUML (.puml)** — `@startuml ... @enduml` state diagram with chapter `package` blocks.
  * **Studio Project (.studio.json)** — full Studio snapshot preserving UML coordinates, author notes, and sketch edges.

### Import
Click **Import JSON / UML** and select a file — the format is detected automatically:
* `*.json` — imports a `tg-quest-engine` quest JSON into both tools with auto-layout.
* `*.studio.json` — restores a full Studio project with exact UML layout and notes.
* `*.mmd` (Mermaid) or `*.puml` (PlantUML) — parses chapters (`subgraph` / `package`), nodes, and transitions onto the **Architect** canvas, ready to refine and sync via **To Logic Studio →**.
