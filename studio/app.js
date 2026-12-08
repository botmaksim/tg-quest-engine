(() => {
  'use strict';

  const STORAGE_KEY = 'tg_quest_studio_project_v1';

  const state = {
    mode: 'architect', // 'architect' | 'logic'
    project: createBlankProject(),
    arch: {
      selectedId: null,
      linkMode: false,
      linkSourceId: null,
      panX: 40,
      panY: 40,
      zoom: 1,
      dragging: null,
      panning: null,
    },
    logic: {
      selectedType: 'meta', // 'meta' | 'scene' | 'ending'
      selectedId: null,
      search: '',
      pythonModeKeys: {}, // key -> true if raw python mode
    },
    sim: {
      sessionId: null,
      lastPayload: null,
    },
  };

  function createBlankProject() {
    return {
      questId: 'my_quest',
      name: 'Новый квест',
      initial_message: 'Добро пожаловать в квест.',
      initial_state: { courage: 0, has_key: false },
      chapters: [
        { id: 'ch1', title: 'Глава 1: Начало', start_scene: 'start', scenes: ['start'] },
      ],
      scenes: {
        start: {
          text: [{ default: true, value: 'Вы просыпаетесь в неизвестной комнате. Дверь приоткрыта.' }],
          options: [
            {
              text: [{ default: true, value: 'Выйти в коридор' }],
              actions: ["state['courage'] += 1"],
              logic: [{ default: true, endingRef: 'end_fail_1' }],
            },
          ],
        },
      },
      endings: {
        end_fail_1: {
          ending_id: 'end_fail_1',
          ending_title: 'ФИНАЛ 1: Слишком смелый шаг',
          ending: 'ФИНАЛ 1: Слишком смелый шаг\n\nЗа дверью оказалась ловушка.',
          sticker: '',
          countable: true,
          isVictory: false,
          chapterId: 'ch1',
        },
      },
      layout: {
        start: { x: 80, y: 120 },
        end_fail_1: { x: 400, y: 120 },
      },
      sketchNotes: {},
      sketchEdges: [],
    };
  }

  // ---------- Import / Compile ----------
  function importQuestJson(questId, raw) {
    const data = JSON.parse(JSON.stringify(raw || {}));
    const chapters = Array.isArray(data.chapters) ? data.chapters.map((c, idx) => ({
      id: c.id || `ch_${idx + 1}`,
      title: c.title || `Глава ${idx + 1}`,
      start_scene: c.start_scene || (c.scenes && c.scenes[0]) || '',
      scenes: Array.isArray(c.scenes) ? [...c.scenes] : [],
    })) : [];

    const sceneToChap = {};
    chapters.forEach((c) => c.scenes.forEach((s) => { sceneToChap[s] = c.id; }));

    const endings = {};
    let autoEndCounter = 1;
    const rawScenes = data.scenes || {};
    const scenes = {};

    Object.entries(rawScenes).forEach(([sid, sc]) => {
      const cloned = {
        text: Array.isArray(sc.text) ? sc.text : [{ default: true, value: String(sc.text || '') }],
        options: (sc.options || []).map((opt) => ({
          text: Array.isArray(opt.text) ? opt.text : [{ default: true, value: String(opt.text || 'Далее') }],
          actions: Array.isArray(opt.actions) ? [...opt.actions] : [],
          logic: (opt.logic || []).map((rule) => {
            const r = { ...rule };
            if ('ending' in r) {
              const eid = r.ending_id || `end_auto_${autoEndCounter++}`;
              if (!endings[eid]) {
                const title = r.ending_title || String(r.ending).split('\n')[0].slice(0, 64) || eid;
                endings[eid] = {
                  ending_id: eid,
                  ending_title: title,
                  ending: String(r.ending || ''),
                  sticker: r.sticker || '',
                  countable: r.countable !== false,
                  isVictory: /побед|финал.*успех|сдал|epilogue/i.test(eid + ' ' + title),
                  chapterId: sceneToChap[sid] || (chapters[0] && chapters[0].id) || '',
                };
              }
              r.endingRef = eid;
              delete r.ending;
              delete r.ending_id;
              delete r.ending_title;
              delete r.sticker;
              delete r.countable;
            }
            return r;
          }),
        })),
      };
      scenes[sid] = cloned;
    });

    const proj = {
      questId: questId === '__example__' ? 'example_quest' : (questId || 'quest'),
      name: data.name || questId || 'Квест',
      initial_message: data.initial_message || '',
      initial_state: data.initial_state && typeof data.initial_state === 'object' ? { ...data.initial_state } : {},
      chapters,
      scenes,
      endings,
      layout: {},
      sketchNotes: {},
      sketchEdges: [],
    };
    autoLayoutProject(proj);
    return proj;
  }

  function compileToEngineJson(proj) {
    const outScenes = {};
    Object.entries(proj.scenes).forEach(([sid, sc]) => {
      outScenes[sid] = {
        text: (sc.text || []).map((t) => ({ ...t })),
        options: (sc.options || []).map((opt) => {
          const compiledOpt = {
            text: (opt.text || []).map((t) => ({ ...t })),
          };
          if (opt.actions && opt.actions.length) {
            compiledOpt.actions = [...opt.actions];
          }
          compiledOpt.logic = (opt.logic || []).map((rule) => {
            const r = {};
            if (rule.condition) r.condition = rule.condition;
            if (rule.default) r.default = true;
            if (Array.isArray(rule.actions) && rule.actions.length) r.actions = [...rule.actions];
            if (rule.endingRef && proj.endings[rule.endingRef]) {
              const e = proj.endings[rule.endingRef];
              r.ending = e.ending;
              if (e.ending_id) r.ending_id = e.ending_id;
              if (e.ending_title) r.ending_title = e.ending_title;
              if (e.sticker) r.sticker = e.sticker;
              if (e.countable === false) r.countable = false;
            } else if (rule.next) {
              r.next = rule.next;
            }
            return r;
          });
          return compiledOpt;
        }),
      };
    });

    const out = {
      name: proj.name || 'Квест',
      initial_message: proj.initial_message || '',
      initial_state: { ...(proj.initial_state || {}) },
      chapters: (proj.chapters || []).map((c) => ({
        id: c.id,
        title: c.title,
        ...(c.start_scene ? { start_scene: c.start_scene } : {}),
        scenes: (c.scenes || []).filter((s) => Boolean(outScenes[s])),
      })),
      scenes: outScenes,
    };
    return out;
  }

  function autoLayoutProject(proj) {
    const layout = proj.layout || {};
    const chapters = proj.chapters.length ? proj.chapters : [{ id: '_all', title: 'Все сцены', scenes: Object.keys(proj.scenes) }];
    let yCursor = 60;

    chapters.forEach((ch) => {
      const chScenes = ch.scenes.filter((s) => proj.scenes[s]);
      const cols = Math.max(1, Math.min(4, Math.ceil(Math.sqrt(chScenes.length || 1))));
      chScenes.forEach((sid, idx) => {
        const col = idx % cols;
        const row = Math.floor(idx / cols);
        if (!layout[sid]) {
          layout[sid] = { x: 60 + col * 270, y: yCursor + 40 + row * 170 };
        }
      });

      const chEndings = Object.keys(proj.endings).filter((eid) => proj.endings[eid].chapterId === ch.id);
      chEndings.forEach((eid, idx) => {
        if (!layout[eid]) {
          layout[eid] = { x: 60 + cols * 270 + 60, y: yCursor + 40 + idx * 145 };
        }
      });

      const rows = Math.max(Math.ceil(chScenes.length / cols), chEndings.length, 1);
      yCursor += rows * 170 + 110;
    });

    // Unassigned scenes/endings
    let extraX = 60;
    Object.keys(proj.scenes).forEach((sid) => {
      if (!layout[sid]) {
        layout[sid] = { x: extraX, y: yCursor };
        extraX += 260;
      }
    });
    Object.keys(proj.endings).forEach((eid) => {
      if (!layout[eid]) {
        layout[eid] = { x: extraX, y: yCursor };
        extraX += 260;
      }
    });
    proj.layout = layout;
  }

  function saveLocal() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state.project));
    } catch (_e) {}
    updateStatusCounts();
  }

  function loadLocal() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && parsed.scenes) state.project = parsed;
      }
    } catch (_e) {}
  }

  // ---------- No-Code Expression Parsers & Builders ----------
  function parseActionNoCode(expr) {
    const s = String(expr || '').trim();
    let m = s.match(/^state\['([a-zA-Z0-9_]+)'\]\s*(\+=|-=|=)\s*(.+)$/);
    if (!m) return null;
    const varName = m[1];
    const op = m[2];
    let val = m[3].trim();
    if (op === '=' && val === `not state['${varName}']`) {
      return { varName, op: 'toggle', val: '' };
    }
    if ((val.startsWith("'") && val.endsWith("'")) || (val.startsWith('"') && val.endsWith('"'))) {
      val = val.slice(1, -1);
    }
    return { varName, op, val };
  }

  function buildActionPython(varName, op, val, initialState) {
    const cleanVar = (varName || 'flag').replace(/[^a-zA-Z0-9_]/g, '_');
    if (op === 'toggle') return `state['${cleanVar}'] = not state['${cleanVar}']`;
    const sample = initialState ? initialState[cleanVar] : undefined;
    let formatted = String(val).trim();
    if (formatted === 'True' || formatted === 'true') formatted = 'True';
    else if (formatted === 'False' || formatted === 'false') formatted = 'False';
    else if (/^-?\d+(\.\d+)?$/.test(formatted)) formatted = formatted;
    else if (typeof sample === 'boolean') formatted = formatted ? 'True' : 'False';
    else formatted = JSON.stringify(formatted);
    return `state['${cleanVar}'] ${op} ${formatted}`;
  }

  function parseConditionNoCode(cond) {
    const s = String(cond || '').trim();
    if (!s) return { kind: 'default' };
    let randM = s.match(/^random\.random\(\)\s*<\s*([0-9.]+)$/);
    if (randM) return { kind: 'chance', pct: Math.round(parseFloat(randM[1]) * 100) };
    let cmpM = s.match(/^state\['([a-zA-Z0-9_]+)'\]\s*(==|!=|>=|<=|>|<)\s*(.+)$/);
    if (cmpM) {
      let val = cmpM[3].trim();
      if ((val.startsWith("'") && val.endsWith("'")) || (val.startsWith('"') && val.endsWith('"'))) {
        val = val.slice(1, -1);
      }
      return { kind: 'nocode', varName: cmpM[1], op: cmpM[2], val };
    }
    return { kind: 'python', expr: s };
  }

  function buildConditionPython(varName, op, val) {
    const cleanVar = (varName || 'flag').replace(/[^a-zA-Z0-9_]/g, '_');
    let formatted = String(val).trim();
    if (formatted === 'True' || formatted === 'true') formatted = 'True';
    else if (formatted === 'False' || formatted === 'false') formatted = 'False';
    else if (/^-?\d+(\.\d+)?$/.test(formatted)) formatted = formatted;
    else formatted = JSON.stringify(formatted);
    return `state['${cleanVar}'] ${op} ${formatted}`;
  }

  // ---------- Tool 1 <-> Tool 2 Integration ----------
  function syncArchitectToLogic() {
    const proj = state.project;
    let addedOpts = 0;
    if (Array.isArray(proj.sketchEdges) && proj.sketchEdges.length) {
      proj.sketchEdges.forEach((edge) => {
        const sc = proj.scenes[edge.from];
        if (!sc) return;
        const already = (sc.options || []).some((o) =>
          (o.logic || []).some((r) => r.next === edge.to || r.endingRef === edge.to)
        );
        if (!already) {
          const isEnd = Boolean(proj.endings[edge.to]);
          sc.options.push({
            text: [{ default: true, value: edge.label || (isEnd ? 'Опасный выбор' : 'Перейти дальше') }],
            actions: [],
            logic: [isEnd ? { default: true, endingRef: edge.to } : { default: true, next: edge.to }],
          });
          addedOpts += 1;
        }
      });
      proj.sketchEdges = [];
    }
    saveLocal();
    setStatus(`Синхронизация в Logic Studio выполнена${addedOpts ? ` (+${addedOpts} переходов)` : ''}.`, 'ok');
    switchMode('logic');
  }

  function syncLogicToArchitect() {
    autoLayoutProject(state.project);
    saveLocal();
    renderArchitect();
    setStatus('Граф Архитектора обновлён из Logic Studio.', 'ok');
  }

  // ---------- Rendering: Mode Switch ----------
  function switchMode(mode) {
    state.mode = mode;
    document.getElementById('tabArchitect').classList.toggle('active', mode === 'architect');
    document.getElementById('tabLogic').classList.toggle('active', mode === 'logic');
    document.getElementById('paneArchitect').classList.toggle('active', mode === 'architect');
    document.getElementById('paneLogic').classList.toggle('active', mode === 'logic');
    if (mode === 'architect') renderArchitect();
    else renderLogic();
  }

  function updateStatusCounts() {
    const p = state.project;
    const sc = Object.keys(p.scenes || {}).length;
    const en = Object.keys(p.endings || {}).length;
    const ch = (p.chapters || []).length;
    document.getElementById('statusRight').textContent = `Сцен: ${sc} | Концовок: ${en} | Глав: ${ch}`;
  }

  function setStatus(msg, kind = '') {
    const el = document.getElementById('statusLeft');
    el.textContent = msg;
    el.className = kind === 'ok' ? 'badge-ok' : kind === 'err' ? 'badge-err' : kind === 'warn' ? 'badge-warn' : '';
  }

  // ---------- Tool 1: Architect UML Renderer ----------
  function getAllArchEdges() {
    const p = state.project;
    const edges = [];
    Object.entries(p.scenes).forEach(([sid, sc]) => {
      (sc.options || []).forEach((opt, oi) => {
        const lbl = (opt.text && opt.text[0] && opt.text[0].value) || `Вариант ${oi + 1}`;
        (opt.logic || []).forEach((rule) => {
          if (rule.next && p.scenes[rule.next]) {
            edges.push({ from: sid, to: rule.next, label: lbl.slice(0, 26), isEnding: false, sketch: false });
          } else if (rule.endingRef && p.endings[rule.endingRef]) {
            edges.push({ from: sid, to: rule.endingRef, label: lbl.slice(0, 26), isEnding: true, sketch: false });
          }
        });
      });
    });
    (p.sketchEdges || []).forEach((se, idx) => {
      edges.push({ from: se.from, to: se.to, label: se.label || 'Набросок', isEnding: Boolean(p.endings[se.to]), sketch: true, sketchIndex: idx });
    });
    return edges;
  }

  function renderArchitect() {
    const p = state.project;
    autoLayoutProject(p);
    const vp = document.getElementById('archViewport');
    vp.style.transform = `translate(${state.arch.panX}px, ${state.arch.panY}px) scale(${state.arch.zoom})`;

    // Chapters background boxes
    const chLayer = document.getElementById('archChaptersLayer');
    chLayer.innerHTML = '';
    p.chapters.forEach((ch) => {
      const ids = [...ch.scenes, ...Object.keys(p.endings).filter((e) => p.endings[e].chapterId === ch.id)]
        .filter((id) => p.layout[id]);
      if (!ids.length) return;
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      ids.forEach((id) => {
        const pos = p.layout[id];
        minX = Math.min(minX, pos.x);
        minY = Math.min(minY, pos.y);
        maxX = Math.max(maxX, pos.x + 220);
        maxY = Math.max(maxY, pos.y + 115);
      });
      const box = document.createElement('div');
      box.className = 'arch-chapter-box';
      box.style.left = `${minX - 20}px`;
      box.style.top = `${minY - 34}px`;
      box.style.width = `${maxX - minX + 40}px`;
      box.style.height = `${maxY - minY + 54}px`;
      box.innerHTML = `<div class="arch-chapter-hdr">${escHtml(ch.title)}</div>`;
      chLayer.appendChild(box);
    });

    // Nodes
    const nodesLayer = document.getElementById('archNodesLayer');
    nodesLayer.innerHTML = '';

    const createNodeEl = (id, kind, title, body, footLeft, footRight) => {
      const pos = p.layout[id] || { x: 80, y: 80 };
      const el = document.createElement('div');
      el.className = `arch-node type-${kind} ${state.arch.selectedId === id ? 'selected' : ''}`;
      el.dataset.id = id;
      el.style.left = `${pos.x}px`;
      el.style.top = `${pos.y}px`;
      el.innerHTML = `
        <div class="arch-node-hdr">
          <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escHtml(title)}</span>
          <span class="nav-pill ${kind === 'ending' ? 'end' : kind === 'victory' ? 'win' : ''}">${kind === 'scene' ? 'Сцена' : kind === 'victory' ? 'Финал' : 'Фейл'}</span>
        </div>
        <div class="arch-node-body">${escHtml(body)}</div>
        <div class="arch-node-foot"><span>${escHtml(footLeft)}</span><span>${escHtml(footRight)}</span></div>
        ${kind === 'scene' ? '<div class="arch-port" title="Протянуть или кликнуть для связи"></div>' : ''}
      `;
      el.addEventListener('mousedown', (ev) => onNodeMouseDown(ev, id));
      nodesLayer.appendChild(el);
    };

    Object.entries(p.scenes).forEach(([sid, sc]) => {
      const txt = (sc.text && sc.text[0] && sc.text[0].value) || '(пустой текст)';
      createNodeEl(sid, 'scene', sid, txt, `Выборов: ${(sc.options || []).length}`, p.sketchNotes[sid] ? 'Заметка' : '');
    });

    Object.entries(p.endings).forEach(([eid, e]) => {
      createNodeEl(eid, e.isVictory ? 'victory' : 'ending', e.ending_title || eid, e.ending || '(текст концовки)', e.ending_id || eid, e.countable === false ? 'скрытая' : 'в зачёт');
    });

    renderArchEdges();
    renderArchInspector();
    renderArchChaptersSidebar();
    updateStatusCounts();
  }

  function renderArchEdges() {
    const svg = document.getElementById('archSvg');
    const p = state.project;
    const edges = getAllArchEdges();
    svg.innerHTML = `<defs><marker id="arr" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 1 L 10 5 L 0 9 z" fill="#64748b"/></marker></defs>`;
    edges.forEach((e) => {
      const a = p.layout[e.from];
      const b = p.layout[e.to];
      if (!a || !b) return;
      const x1 = a.x + 220;
      const y1 = a.y + 52;
      const x2 = b.x;
      const y2 = b.y + 52;
      const dx = Math.max(50, Math.abs(x2 - x1) * 0.45);
      const d = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', d);
      path.setAttribute('class', `arch-edge ${e.isEnding ? 'to-ending' : ''}`);
      path.setAttribute('marker-end', 'url(#arr)');
      if (e.sketch) {
        path.addEventListener('click', () => {
          p.sketchEdges.splice(e.sketchIndex, 1);
          saveLocal();
          renderArchitect();
        });
      }
      svg.appendChild(path);
    });
  }

  function onNodeMouseDown(ev, id) {
    ev.stopPropagation();
    if (ev.target.classList.contains('arch-port')) {
      state.arch.linkMode = true;
      state.arch.linkSourceId = id;
      document.getElementById('btnArchLinkMode').textContent = `Связь от ${id}...`;
      return;
    }

    if (state.arch.linkMode) {
      if (!state.arch.linkSourceId) {
        if (state.project.scenes[id]) {
          state.arch.linkSourceId = id;
          document.getElementById('btnArchLinkMode').textContent = `Связь от ${id}...`;
        }
        return;
      }
      if (state.arch.linkSourceId !== id) {
        state.project.sketchEdges.push({ from: state.arch.linkSourceId, to: id, label: 'Переход' });
        state.arch.linkSourceId = null;
        state.arch.linkMode = false;
        document.getElementById('btnArchLinkMode').textContent = 'Режим связи: Выкл';
        saveLocal();
        renderArchitect();
        setStatus(`Добавлен набросок связи → ${id}. Нажмите «В Logic Studio →» для компиляции опции.`, 'ok');
        return;
      }
    }

    state.arch.selectedId = id;
    const pos = state.project.layout[id] || { x: 80, y: 80 };
    state.arch.dragging = { id, startX: ev.clientX, startY: ev.clientY, origX: pos.x, origY: pos.y };
    renderArchitect();
  }

  function renderArchInspector() {
    const box = document.getElementById('archInspector');
    const id = state.arch.selectedId;
    const p = state.project;
    if (!id) {
      box.innerHTML = `<div style="color:var(--muted)">Кликните по блоку сцены или концовки на холсте, чтобы редактировать набросок или перетащить его.</div>`;
      return;
    }
    if (p.scenes[id]) {
      const sc = p.scenes[id];
      const txt = (sc.text && sc.text[0] && sc.text[0].value) || '';
      const chapOpts = p.chapters.map((c) => `<option value="${escAttr(c.id)}" ${c.scenes.includes(id) ? 'selected' : ''}>${escHtml(c.title)}</option>`).join('');
      box.innerHTML = `
        <div class="card-hdr"><span>Сцена: ${escHtml(id)}</span><button id="btnArchOpenLogic" class="sm primary" type="button">Открыть в Logic</button></div>
        <label class="field-lbl">Глава</label>
        <select id="archSceneChapter"><option value="">(без главы)</option>${chapOpts}</select>
        <label class="field-lbl">Текст (черновик)</label>
        <textarea id="archSceneText" rows="4">${escHtml(txt)}</textarea>
        <label class="field-lbl">Заметка автора / флаги</label>
        <input id="archSceneNote" type="text" value="${escAttr(p.sketchNotes[id] || '')}" placeholder="Например: нужен ключ, проверка смелости">
        <div class="row" style="margin-top:4px;">
          <button id="btnArchStartLink" class="sm col" type="button">Протянуть связь</button>
          <button id="btnArchDelNode" class="sm danger" type="button">Удалить</button>
        </div>
      `;
      document.getElementById('btnArchOpenLogic').onclick = () => {
        state.logic.selectedType = 'scene';
        state.logic.selectedId = id;
        switchMode('logic');
      };
      document.getElementById('archSceneChapter').onchange = (e) => {
        const chId = e.target.value;
        p.chapters.forEach((c) => { c.scenes = c.scenes.filter((s) => s !== id); });
        const target = p.chapters.find((c) => c.id === chId);
        if (target) target.scenes.push(id);
        saveLocal();
        renderArchitect();
      };
      document.getElementById('archSceneText').oninput = (e) => {
        if (!sc.text || !sc.text.length) sc.text = [{ default: true, value: '' }];
        sc.text[0].value = e.target.value;
        saveLocal();
        const cardBody = document.querySelector(`.arch-node[data-id="${CSS.escape(id)}"] .arch-node-body`);
        if (cardBody) cardBody.textContent = e.target.value;
      };
      document.getElementById('archSceneNote').oninput = (e) => {
        p.sketchNotes[id] = e.target.value;
        saveLocal();
      };
      document.getElementById('btnArchStartLink').onclick = () => {
        state.arch.linkMode = true;
        state.arch.linkSourceId = id;
        document.getElementById('btnArchLinkMode').textContent = `Связь от ${id}...`;
      };
      document.getElementById('btnArchDelNode').onclick = () => {
        delete p.scenes[id];
        p.chapters.forEach((c) => { c.scenes = c.scenes.filter((s) => s !== id); });
        state.arch.selectedId = null;
        saveLocal();
        renderArchitect();
      };
      return;
    }

    if (p.endings[id]) {
      const end = p.endings[id];
      box.innerHTML = `
        <div class="card-hdr"><span>Концовка: ${escHtml(id)}</span><button id="btnArchOpenLogicEnd" class="sm primary" type="button">В Logic</button></div>
        <label class="field-lbl">Заголовок концовки</label>
        <input id="archEndTitle" type="text" value="${escAttr(end.ending_title || '')}">
        <label class="field-lbl">Текст концовки / фейла</label>
        <textarea id="archEndText" rows="4">${escHtml(end.ending || '')}</textarea>
        <label class="row" style="font-size:12px;"><input id="archEndVictory" type="checkbox" ${end.isVictory ? 'checked' : ''} style="width:auto;"> Победный финал (иначе фейл)</label>
        <button id="btnArchDelEnd" class="sm danger" type="button">Удалить концовку</button>
      `;
      document.getElementById('btnArchOpenLogicEnd').onclick = () => {
        state.logic.selectedType = 'ending';
        state.logic.selectedId = id;
        switchMode('logic');
      };
      document.getElementById('archEndTitle').oninput = (e) => { end.ending_title = e.target.value; saveLocal(); };
      document.getElementById('archEndText').oninput = (e) => { end.ending = e.target.value; saveLocal(); };
      document.getElementById('archEndVictory').onchange = (e) => { end.isVictory = e.target.checked; saveLocal(); renderArchitect(); };
      document.getElementById('btnArchDelEnd').onclick = () => {
        delete p.endings[id];
        state.arch.selectedId = null;
        saveLocal();
        renderArchitect();
      };
    }
  }

  function renderArchChaptersSidebar() {
    const list = document.getElementById('archChaptersList');
    list.innerHTML = '';
    state.project.chapters.forEach((ch, idx) => {
      const row = document.createElement('div');
      row.className = 'subcard';
      row.innerHTML = `
        <input type="text" value="${escAttr(ch.title)}" data-ch="${idx}" style="font-weight:600;">
        <div style="font-size:11px;color:var(--muted)">Сцен: ${ch.scenes.length} | Старт: ${escHtml(ch.start_scene || ch.scenes[0] || '—')}</div>
      `;
      row.querySelector('input').oninput = (e) => {
        ch.title = e.target.value;
        saveLocal();
      };
      list.appendChild(row);
    });
  }

  // ---------- Tool 2: Logic Studio Renderer ----------
  function renderLogic() {
    renderLogicNav();
    renderLogicEditor();
    updateStatusCounts();
  }

  function renderLogicNav() {
    const list = document.getElementById('logicNavList');
    const q = state.logic.search.trim().toLowerCase();
    const p = state.project;
    list.innerHTML = '';

    const secScenes = document.createElement('div');
    secScenes.className = 'nav-section-title';
    secScenes.innerHTML = `<span>Сцены (${Object.keys(p.scenes).length})</span>`;
    list.appendChild(secScenes);

    Object.entries(p.scenes).forEach(([sid, sc]) => {
      if (q && !sid.toLowerCase().includes(q) && !JSON.stringify(sc.text).toLowerCase().includes(q)) return;
      const item = document.createElement('div');
      item.className = `nav-item ${state.logic.selectedType === 'scene' && state.logic.selectedId === sid ? 'active' : ''}`;
      item.innerHTML = `<span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escHtml(sid)}</span><span class="nav-pill">${(sc.options || []).length}</span>`;
      item.onclick = () => { state.logic.selectedType = 'scene'; state.logic.selectedId = sid; renderLogic(); };
      list.appendChild(item);
    });

    const secEnds = document.createElement('div');
    secEnds.className = 'nav-section-title';
    secEnds.innerHTML = `<span>Концовки и фейлы (${Object.keys(p.endings).length})</span>`;
    list.appendChild(secEnds);

    Object.entries(p.endings).forEach(([eid, e]) => {
      if (q && !eid.toLowerCase().includes(q) && !(e.ending_title || '').toLowerCase().includes(q)) return;
      const item = document.createElement('div');
      item.className = `nav-item ${state.logic.selectedType === 'ending' && state.logic.selectedId === eid ? 'active' : ''}`;
      item.innerHTML = `<span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escHtml(e.ending_title || eid)}</span><span class="nav-pill ${e.isVictory ? 'win' : 'end'}">${e.isVictory ? 'Win' : 'End'}</span>`;
      item.onclick = () => { state.logic.selectedType = 'ending'; state.logic.selectedId = eid; renderLogic(); };
      list.appendChild(item);
    });
  }

  function renderLogicEditor() {
    const ed = document.getElementById('logicEditor');
    const p = state.project;

    if (state.logic.selectedType === 'scene' && p.scenes[state.logic.selectedId]) {
      renderSceneEditor(ed, state.logic.selectedId);
      return;
    }
    if (state.logic.selectedType === 'ending' && p.endings[state.logic.selectedId]) {
      renderEndingEditor(ed, state.logic.selectedId);
      return;
    }
    renderMetaEditor(ed);
  }

  function renderMetaEditor(ed) {
    const p = state.project;
    ed.innerHTML = `
      <div class="card">
        <div class="card-hdr"><span>Основные параметры квеста</span></div>
        <div class="row">
          <div class="col"><label class="field-lbl">ID файла (quests/&lt;id&gt;.json)</label><input id="metaQuestId" type="text" value="${escAttr(p.questId)}"></div>
          <div class="col"><label class="field-lbl">Название квеста</label><input id="metaName" type="text" value="${escAttr(p.name)}"></div>
        </div>
        <label class="field-lbl">Приветственное сообщение (initial_message)</label>
        <textarea id="metaInitMsg" rows="3">${escHtml(p.initial_message || '')}</textarea>
      </div>

      <div class="card">
        <div class="card-hdr"><span>Переменные и флаги (initial_state)</span><button id="btnAddVar" class="sm primary" type="button">+ Переменная</button></div>
        <div id="varsList" style="display:flex;flex-direction:column;gap:8px;"></div>
      </div>

      <div class="card">
        <div class="card-hdr"><span>Главы (chapters)</span><button id="btnAddChapMeta" class="sm primary" type="button">+ Глава</button></div>
        <div id="chapsMetaList" style="display:flex;flex-direction:column;gap:8px;"></div>
      </div>
    `;
    document.getElementById('metaQuestId').oninput = (e) => { p.questId = e.target.value.trim(); saveLocal(); };
    document.getElementById('metaName').oninput = (e) => { p.name = e.target.value; saveLocal(); };
    document.getElementById('metaInitMsg').oninput = (e) => { p.initial_message = e.target.value; saveLocal(); };

    const varsList = document.getElementById('varsList');
    Object.entries(p.initial_state || {}).forEach(([k, v]) => {
      const row = document.createElement('div');
      row.className = 'builder-row';
      row.innerHTML = `
        <input type="text" value="${escAttr(k)}" placeholder="имя флага">
        <select style="width:110px;">
          <option value="bool" ${typeof v === 'boolean' ? 'selected' : ''}>Bool</option>
          <option value="num" ${typeof v === 'number' ? 'selected' : ''}>Число</option>
          <option value="str" ${typeof v === 'string' ? 'selected' : ''}>Текст</option>
        </select>
        <input type="text" value="${escAttr(String(v))}">
        <button class="sm danger" type="button">&times;</button>
      `;
      const [keyInp, typeSel, valInp, delBtn] = row.children;
      const syncVar = () => {
        const nk = keyInp.value.trim();
        if (!nk) return;
        if (nk !== k) delete p.initial_state[k];
        if (typeSel.value === 'bool') p.initial_state[nk] = valInp.value === 'true' || valInp.value === 'True';
        else if (typeSel.value === 'num') p.initial_state[nk] = Number(valInp.value) || 0;
        else p.initial_state[nk] = valInp.value;
        saveLocal();
      };
      keyInp.onchange = syncVar;
      typeSel.onchange = syncVar;
      valInp.oninput = syncVar;
      delBtn.onclick = () => { delete p.initial_state[k]; saveLocal(); renderLogicEditor(); };
      varsList.appendChild(row);
    });
    document.getElementById('btnAddVar').onclick = () => {
      let idx = 1;
      while (`flag_${idx}` in p.initial_state) idx++;
      p.initial_state[`flag_${idx}`] = false;
      saveLocal();
      renderLogicEditor();
    };

    const chList = document.getElementById('chapsMetaList');
    const sceneOpts = Object.keys(p.scenes).map((s) => `<option value="${escAttr(s)}">${escHtml(s)}</option>`).join('');
    p.chapters.forEach((ch, idx) => {
      const row = document.createElement('div');
      row.className = 'subcard';
      row.innerHTML = `
        <div class="row">
          <input type="text" value="${escAttr(ch.id)}" style="width:120px;" placeholder="id">
          <input type="text" value="${escAttr(ch.title)}" class="col" placeholder="Название главы">
          <select style="width:180px;">${sceneOpts}</select>
          <button class="sm danger" type="button">&times;</button>
        </div>
      `;
      const [idInp, titleInp, startSel, delBtn] = row.querySelectorAll('input, select, button');
      startSel.value = ch.start_scene || ch.scenes[0] || '';
      idInp.onchange = () => { ch.id = idInp.value.trim() || ch.id; saveLocal(); };
      titleInp.oninput = () => { ch.title = titleInp.value; saveLocal(); };
      startSel.onchange = () => { ch.start_scene = startSel.value; saveLocal(); };
      delBtn.onclick = () => { p.chapters.splice(idx, 1); saveLocal(); renderLogicEditor(); };
      chList.appendChild(row);
    });
    document.getElementById('btnAddChapMeta').onclick = () => {
      const n = p.chapters.length + 1;
      p.chapters.push({ id: `ch_${n}`, title: `Глава ${n}`, start_scene: Object.keys(p.scenes)[0] || '', scenes: [] });
      saveLocal();
      renderLogicEditor();
    };
  }

  function renderEndingEditor(ed, eid) {
    const end = state.project.endings[eid];
    ed.innerHTML = `
      <div class="card">
        <div class="card-hdr">
          <span>Редактор концовки / фейла: ${escHtml(eid)}</span>
          <button id="btnDelEndLogic" class="sm danger" type="button">Удалить</button>
        </div>
        <div class="row">
          <div class="col"><label class="field-lbl">ending_id</label><input id="endIdInp" type="text" value="${escAttr(end.ending_id || eid)}"></div>
          <div class="col"><label class="field-lbl">ending_title (название в /endings)</label><input id="endTitleInp" type="text" value="${escAttr(end.ending_title || '')}"></div>
        </div>
        <label class="field-lbl">Текст концовки</label>
        <textarea id="endBodyInp" rows="6">${escHtml(end.ending || '')}</textarea>
        <div class="row">
          <div class="col"><label class="field-lbl">Telegram Sticker file_id (необязательно)</label><input id="endStickerInp" type="text" value="${escAttr(end.sticker || '')}"></div>
          <label class="row" style="margin-top:16px;"><input id="endCountableInp" type="checkbox" ${end.countable !== false ? 'checked' : ''} style="width:auto;"> Учитывать в /endings</label>
          <label class="row" style="margin-top:16px;"><input id="endWinInp" type="checkbox" ${end.isVictory ? 'checked' : ''} style="width:auto;"> Победный финал</label>
        </div>
      </div>
    `;
    document.getElementById('endIdInp').onchange = (e) => { end.ending_id = e.target.value.trim(); saveLocal(); renderLogicNav(); };
    document.getElementById('endTitleInp').oninput = (e) => { end.ending_title = e.target.value; saveLocal(); renderLogicNav(); };
    document.getElementById('endBodyInp').oninput = (e) => { end.ending = e.target.value; saveLocal(); };
    document.getElementById('endStickerInp').oninput = (e) => { end.sticker = e.target.value.trim(); saveLocal(); };
    document.getElementById('endCountableInp').onchange = (e) => { end.countable = e.target.checked; saveLocal(); };
    document.getElementById('endWinInp').onchange = (e) => { end.isVictory = e.target.checked; saveLocal(); renderLogicNav(); };
    document.getElementById('btnDelEndLogic').onclick = () => {
      delete state.project.endings[eid];
      state.logic.selectedType = 'meta';
      saveLocal();
      renderLogic();
    };
  }

  function renderConditionControl(rule, uniqueKey, onChange) {
    const parsed = parseConditionNoCode(rule.default ? '' : rule.condition);
    const forcePy = Boolean(state.logic.pythonModeKeys[uniqueKey]);
    const mode = forcePy ? 'python' : parsed.kind;
    const varNames = Object.keys(state.project.initial_state || {});

    const wrap = document.createElement('div');
    wrap.className = 'subcard';
    wrap.style.background = '#141a22';
    wrap.innerHTML = `
      <div class="row" style="justify-content:space-between;">
        <span style="font-size:11px;font-weight:700;color:var(--muted);">Условие</span>
        <div class="pill-toggle">
          <button type="button" data-m="default" class="${mode === 'default' ? 'active' : ''}">Всегда</button>
          <button type="button" data-m="nocode" class="${mode === 'nocode' ? 'active' : ''}">Конструктор</button>
          <button type="button" data-m="chance" class="${mode === 'chance' ? 'active' : ''}">Рандом %</button>
          <button type="button" data-m="python" class="${mode === 'python' ? 'active' : ''}">Python</button>
        </div>
      </div>
      <div class="cond-body"></div>
    `;

    wrap.querySelectorAll('.pill-toggle button').forEach((btn) => {
      btn.onclick = () => {
        const m = btn.dataset.m;
        state.logic.pythonModeKeys[uniqueKey] = m === 'python';
        if (m === 'default') {
          delete rule.condition;
          rule.default = true;
        } else if (m === 'chance') {
          delete rule.default;
          rule.condition = 'random.random() < 0.50';
        } else if (m === 'nocode') {
          delete rule.default;
          const v = varNames[0] || 'flag';
          rule.condition = buildConditionPython(v, '==', 'True');
        } else {
          delete rule.default;
          if (!rule.condition) rule.condition = "state.get('flag') == True";
        }
        saveLocal();
        onChange();
      };
    });

    const body = wrap.querySelector('.cond-body');
    if (mode === 'chance') {
      const pct = parsed.kind === 'chance' ? parsed.pct : 50;
      body.innerHTML = `<div class="row"><input type="range" min="1" max="99" value="${pct}" class="col"><span style="width:45px;text-align:right;">${pct}%</span></div>`;
      body.querySelector('input').oninput = (e) => {
        const p = Number(e.target.value);
        body.querySelector('span').textContent = `${p}%`;
        rule.condition = `random.random() < ${(p / 100).toFixed(2)}`;
        saveLocal();
      };
    } else if (mode === 'nocode') {
      const v = parsed.varName || varNames[0] || 'flag';
      const op = parsed.op || '==';
      const val = parsed.val !== undefined ? parsed.val : 'True';
      const datalistId = `dl_${uniqueKey}`;
      body.innerHTML = `
        <div class="builder-row" style="grid-template-columns:1fr 80px 1fr;">
          <input list="${datalistId}" type="text" value="${escAttr(v)}" placeholder="переменная">
          <select>${['==', '!=', '>=', '<=', '>', '<'].map((o) => `<option value="${o}" ${o === op ? 'selected' : ''}>${o}</option>`).join('')}</select>
          <input type="text" value="${escAttr(val)}" placeholder="значение">
        </div>
        <datalist id="${datalistId}">${varNames.map((n) => `<option value="${escAttr(n)}">`).join('')}</datalist>
      `;
      const [vInp, opSel, valInp] = body.querySelectorAll('input, select');
      const upd = () => {
        rule.condition = buildConditionPython(vInp.value, opSel.value, valInp.value);
        saveLocal();
      };
      vInp.oninput = upd;
      opSel.onchange = upd;
      valInp.oninput = upd;
    } else if (mode === 'python') {
      body.innerHTML = `<input class="mono" type="text" value="${escAttr(rule.condition || '')}" placeholder="state['key'] == True and not state['dead']">`;
      body.querySelector('input').oninput = (e) => {
        delete rule.default;
        rule.condition = e.target.value;
        saveLocal();
      };
    }
    return wrap;
  }

  function renderActionsList(actionsArr, uniquePrefix, onRedraw) {
    const box = document.createElement('div');
    box.style.display = 'flex';
    box.style.flexDirection = 'column';
    box.style.gap = '6px';
    const varNames = Object.keys(state.project.initial_state || {});

    actionsArr.forEach((act, idx) => {
      const key = `${uniquePrefix}_act_${idx}`;
      const parsed = parseActionNoCode(act);
      const isPy = state.logic.pythonModeKeys[key] || !parsed;
      const row = document.createElement('div');
      row.className = 'row';

      if (isPy) {
        row.innerHTML = `
          <input class="mono col" type="text" value="${escAttr(act)}" placeholder="Python: state['x'] = 1">
          <button class="sm" type="button" title="В конструктор">UI</button>
          <button class="sm danger" type="button">&times;</button>
        `;
        row.children[0].oninput = (e) => { actionsArr[idx] = e.target.value; saveLocal(); };
        row.children[1].onclick = () => { state.logic.pythonModeKeys[key] = false; onRedraw(); };
        row.children[2].onclick = () => { actionsArr.splice(idx, 1); saveLocal(); onRedraw(); };
      } else {
        row.innerHTML = `
          <input type="text" value="${escAttr(parsed.varName)}" list="dl_vars_${uniquePrefix}" class="col" placeholder="флаг">
          <select style="width:95px;">
            <option value="=" ${parsed.op === '=' ? 'selected' : ''}>=</option>
            <option value="+=" ${parsed.op === '+=' ? 'selected' : ''}>+=</option>
            <option value="-=" ${parsed.op === '-=' ? 'selected' : ''}>-=</option>
            <option value="toggle" ${parsed.op === 'toggle' ? 'selected' : ''}>Инверсия</option>
          </select>
          <input type="text" value="${escAttr(parsed.val)}" class="col" ${parsed.op === 'toggle' ? 'disabled' : ''} placeholder="значение">
          <button class="sm" type="button" title="Python код">Py</button>
          <button class="sm danger" type="button">&times;</button>
        `;
        const [vInp, opSel, valInp, pyBtn, delBtn] = row.children;
        const upd = () => {
          valInp.disabled = opSel.value === 'toggle';
          actionsArr[idx] = buildActionPython(vInp.value, opSel.value, valInp.value, state.project.initial_state);
          saveLocal();
        };
        vInp.oninput = upd;
        opSel.onchange = upd;
        valInp.oninput = upd;
        pyBtn.onclick = () => { state.logic.pythonModeKeys[key] = true; onRedraw(); };
        delBtn.onclick = () => { actionsArr.splice(idx, 1); saveLocal(); onRedraw(); };
      }
      box.appendChild(row);
    });

    const dl = document.createElement('datalist');
    dl.id = `dl_vars_${uniquePrefix}`;
    dl.innerHTML = varNames.map((n) => `<option value="${escAttr(n)}">`).join('');
    box.appendChild(dl);
    return box;
  }

  function renderSceneEditor(ed, sid) {
    const p = state.project;
    const sc = p.scenes[sid];
    const chapOpts = p.chapters.map((c) => `<option value="${escAttr(c.id)}" ${c.scenes.includes(sid) ? 'selected' : ''}>${escHtml(c.title)}</option>`).join('');

    ed.innerHTML = `
      <div class="card">
        <div class="card-hdr">
          <span>Сцена: ${escHtml(sid)}</span>
          <div class="row">
            <select id="scChapSel" style="width:200px;"><option value="">(без главы)</option>${chapOpts}</select>
            <button id="btnSimHere" class="sm primary" type="button">Тест с этой сцены</button>
            <button id="btnDelScene" class="sm danger" type="button">Удалить</button>
          </div>
        </div>
        <div class="card-hdr" style="font-size:12px;color:var(--muted);"><span>Варианты текста сцены (условные или по умолчанию)</span><button id="btnAddScText" class="sm" type="button">+ Условие текста</button></div>
        <div id="scTextsBox" style="display:flex;flex-direction:column;gap:8px;"></div>
      </div>

      <div class="card">
        <div class="card-hdr"><span>Варианты выбора (options)</span><button id="btnAddOpt" class="sm primary" type="button">+ Вариант выбора</button></div>
        <div id="scOptsBox" style="display:flex;flex-direction:column;gap:12px;"></div>
      </div>
    `;

    document.getElementById('scChapSel').onchange = (e) => {
      const chId = e.target.value;
      p.chapters.forEach((c) => { c.scenes = c.scenes.filter((s) => s !== sid); });
      const target = p.chapters.find((c) => c.id === chId);
      if (target) target.scenes.push(sid);
      saveLocal();
    };
    document.getElementById('btnSimHere').onclick = () => startSimulator(sid);
    document.getElementById('btnDelScene').onclick = () => {
      delete p.scenes[sid];
      p.chapters.forEach((c) => { c.scenes = c.scenes.filter((s) => s !== sid); });
      state.logic.selectedType = 'meta';
      saveLocal();
      renderLogic();
    };

    const textsBox = document.getElementById('scTextsBox');
    (sc.text || []).forEach((t, ti) => {
      const card = document.createElement('div');
      card.className = 'subcard';
      card.appendChild(renderConditionControl(t, `sc_${sid}_txt_${ti}`, () => renderLogicEditor()));
      const ta = document.createElement('textarea');
      ta.rows = 3;
      ta.value = t.value || '';
      ta.oninput = (e) => { t.value = e.target.value; saveLocal(); };
      card.appendChild(ta);
      if (sc.text.length > 1) {
        const del = document.createElement('button');
        del.className = 'sm danger';
        del.textContent = 'Удалить вариант текста';
        del.onclick = () => { sc.text.splice(ti, 1); saveLocal(); renderLogicEditor(); };
        card.appendChild(del);
      }
      textsBox.appendChild(card);
    });
    document.getElementById('btnAddScText').onclick = () => {
      sc.text.unshift({ condition: "state['flag'] == True", value: '' });
      saveLocal();
      renderLogicEditor();
    };

    const optsBox = document.getElementById('scOptsBox');
    const sceneIds = Object.keys(p.scenes);
    const endIds = Object.keys(p.endings);

    (sc.options || []).forEach((opt, oi) => {
      const oCard = document.createElement('div');
      oCard.className = 'subcard';
      const btnText = (opt.text && opt.text[0] && opt.text[0].value) || '';
      oCard.innerHTML = `
        <div class="row">
          <strong style="width:80px;">Выбор #${oi + 1}</strong>
          <input type="text" value="${escAttr(btnText)}" class="col" placeholder="Текст кнопки выбора">
          <button class="sm danger" type="button">Удалить выбор</button>
        </div>
      `;
      oCard.querySelector('input').oninput = (e) => {
        if (!opt.text || !opt.text.length) opt.text = [{ default: true, value: '' }];
        opt.text[0].value = e.target.value;
        saveLocal();
      };
      oCard.querySelector('button.danger').onclick = () => {
        sc.options.splice(oi, 1);
        saveLocal();
        renderLogicEditor();
      };

      // Actions
      const actHdr = document.createElement('div');
      actHdr.className = 'row';
      actHdr.style.justifyContent = 'space-between';
      actHdr.innerHTML = `<span style="font-size:11.5px;font-weight:700;color:var(--muted);">Действия с флагами (actions)</span><button class="sm" type="button">+ Действие</button>`;
      actHdr.querySelector('button').onclick = () => {
        opt.actions = opt.actions || [];
        const v = Object.keys(p.initial_state)[0] || 'flag';
        opt.actions.push(`state['${v}'] = True`);
        saveLocal();
        renderLogicEditor();
      };
      oCard.appendChild(actHdr);
      oCard.appendChild(renderActionsList(opt.actions || (opt.actions = []), `opt_${sid}_${oi}`, () => renderLogicEditor()));

      // Logic rules
      const logHdr = document.createElement('div');
      logHdr.className = 'row';
      logHdr.style.justifyContent = 'space-between';
      logHdr.innerHTML = `<span style="font-size:11.5px;font-weight:700;color:var(--muted);">Переходы и условия (logic)</span><button class="sm" type="button">+ Ветка перехода</button>`;
      logHdr.querySelector('button').onclick = () => {
        opt.logic = opt.logic || [];
        opt.logic.unshift({ condition: "state['flag'] == True", next: sceneIds[0] || sid });
        saveLocal();
        renderLogicEditor();
      };
      oCard.appendChild(logHdr);

      (opt.logic || []).forEach((rule, li) => {
        const rBox = document.createElement('div');
        rBox.className = 'subcard';
        rBox.style.background = '#10151c';
        rBox.appendChild(renderConditionControl(rule, `log_${sid}_${oi}_${li}`, () => renderLogicEditor()));

        const isEnd = Boolean(rule.endingRef);
        const tgtRow = document.createElement('div');
        tgtRow.className = 'row';
        tgtRow.innerHTML = `
          <select style="width:130px;">
            <option value="scene" ${!isEnd ? 'selected' : ''}>Сцена (next)</option>
            <option value="ending" ${isEnd ? 'selected' : ''}>Концовка / Фейл</option>
          </select>
          <select class="col"></select>
          <button class="sm danger" type="button">&times;</button>
        `;
        const [kindSel, tgtSel, delRuleBtn] = tgtRow.children;
        const fillTargets = () => {
          if (kindSel.value === 'ending') {
            tgtSel.innerHTML = endIds.map((id) => `<option value="${escAttr(id)}" ${rule.endingRef === id ? 'selected' : ''}>${escHtml(p.endings[id].ending_title || id)}</option>`).join('');
            if (!rule.endingRef && endIds[0]) rule.endingRef = endIds[0];
            delete rule.next;
          } else {
            tgtSel.innerHTML = sceneIds.map((id) => `<option value="${escAttr(id)}" ${rule.next === id ? 'selected' : ''}>${escHtml(id)}</option>`).join('');
            if (!rule.next && sceneIds[0]) rule.next = sceneIds[0];
            delete rule.endingRef;
          }
        };
        fillTargets();
        kindSel.onchange = () => { fillTargets(); saveLocal(); renderLogicEditor(); };
        tgtSel.onchange = () => {
          if (kindSel.value === 'ending') rule.endingRef = tgtSel.value;
          else rule.next = tgtSel.value;
          saveLocal();
        };
        delRuleBtn.onclick = () => { opt.logic.splice(li, 1); saveLocal(); renderLogicEditor(); };
        rBox.appendChild(tgtRow);
        oCard.appendChild(rBox);
      });

      optsBox.appendChild(oCard);
    });

    document.getElementById('btnAddOpt').onclick = () => {
      sc.options.push({
        text: [{ default: true, value: 'Новый выбор' }],
        actions: [],
        logic: [{ default: true, next: sceneIds[0] || sid }],
      });
      saveLocal();
      renderLogicEditor();
    };
  }

  // ---------- Simulator ----------
  async function startSimulator(startScene = null) {
    document.getElementById('simDrawer').classList.add('open');
    const compiled = compileToEngineJson(state.project);
    try {
      const resp = await fetch('/api/sim/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ data: compiled, start_scene: startScene }),
      });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error || 'Ошибка запуска симулятора');
      state.sim.sessionId = data.session_id;
      state.sim.lastPayload = data;
      renderSimDrawer(data);
    } catch (err) {
      document.getElementById('simBody').innerHTML = `<div class="sim-bubble ending">${escHtml(err.message)}</div>`;
    }
  }

  async function simChoose(sceneId, optionIndex) {
    const resp = await fetch('/api/sim/choose', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ session_id: state.sim.sessionId, scene_id: sceneId, option_index: optionIndex }),
    });
    const data = await resp.json();
    state.sim.lastPayload = data;
    renderSimDrawer(data);
  }

  async function simRollback(target) {
    const resp = await fetch('/api/sim/rollback', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ session_id: state.sim.sessionId, target }),
    });
    const data = await resp.json();
    state.sim.lastPayload = data;
    renderSimDrawer(data);
  }

  function renderSimDrawer(data) {
    const body = document.getElementById('simBody');
    const v = data.view;
    let html = '';
    if (data.ending_text) {
      html += `<div class="sim-bubble ending"><strong>${escHtml(data.ending_id || 'Финал')}</strong>\n\n${escHtml(data.ending_text)}</div>`;
    }
    html += `<div style="font-size:11.5px;color:var(--muted)">Сцена: <b>${escHtml(v.scene_id)}</b> | Глава: ${escHtml(v.chapter_title)} | Концовки: ${v.unlocked_endings}/${v.total_endings}</div>`;
    html += `<div class="sim-bubble">${escHtml(v.text)}</div>`;
    html += `<div class="sim-opts">`;
    (v.options || []).forEach((o) => {
      html += `<button class="sim-opt-btn" data-opt="${o.index}" type="button">${escHtml(o.label)}</button>`;
    });
    if (v.can_return_to_fail) {
      html += `<button id="btnSimRbFail" class="sim-opt-btn" type="button">Вернуться к провалу</button>`;
    }
    html += `</div>`;
    html += `<div class="sim-state-box">state = ${escHtml(JSON.stringify(data.state || {}, null, 2))}</div>`;
    body.innerHTML = html;
    body.querySelectorAll('[data-opt]').forEach((btn) => {
      btn.onclick = () => simChoose(v.scene_id, Number(btn.dataset.opt));
    });
    const rb = document.getElementById('btnSimRbFail');
    if (rb) rb.onclick = () => simRollback('fail');
  }

  // ---------- Server I/O & Validation ----------
  async function refreshQuestsDropdown() {
    const sel = document.getElementById('questSelect');
    try {
      const resp = await fetch('/api/quests');
      const data = await resp.json();
      sel.innerHTML = '';
      (data.quests || []).forEach((q) => {
        const opt = document.createElement('option');
        opt.value = q.id;
        opt.textContent = q.is_example ? q.name : `${q.id} (${q.scenes_count || 0} сцен, ${q.endings_count || 0} конц.)`;
        sel.appendChild(opt);
      });
    } catch (_e) {
      sel.innerHTML = '<option value="">Офлайн режим</option>';
    }
  }

  async function loadQuestFromDisk(qid) {
    if (!qid) return;
    const resp = await fetch(`/api/quest/${encodeURIComponent(qid)}`);
    const payload = await resp.json();
    if (!resp.ok) {
      setStatus(payload.error || 'Ошибка загрузки квеста', 'err');
      return;
    }
    state.project = importQuestJson(qid, payload.data);
    state.arch.selectedId = null;
    state.logic.selectedType = 'meta';
    saveLocal();
    if (state.mode === 'architect') renderArchitect();
    else renderLogic();
    setStatus(`Загружен квест "${state.project.name}"`, 'ok');
  }

  async function saveQuestToDisk() {
    const qid = state.project.questId || 'quest';
    const compiled = compileToEngineJson(state.project);
    const resp = await fetch(`/api/quest/${encodeURIComponent(qid)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ data: compiled }),
    });
    const payload = await resp.json();
    if (!resp.ok) {
      setStatus(payload.error || 'Ошибка сохранения', 'err');
      return;
    }
    await refreshQuestsDropdown();
    const d = payload.validation;
    setStatus(`Сохранено в ${payload.saved} (концовок: ${d.endings_count}, ошибок: ${d.errors.length})`, d.ok ? 'ok' : 'warn');
  }

  async function validateCurrent() {
    const compiled = compileToEngineJson(state.project);
    const resp = await fetch('/api/validate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ data: compiled }),
    });
    const d = await resp.json();
    if (d.errors.length) {
      setStatus(`Ошибки (${d.errors.length}): ${d.errors[0]}`, 'err');
    } else if (d.warnings.length) {
      setStatus(`OK, но есть предупреждения (${d.warnings.length}): ${d.warnings[0]}`, 'warn');
    } else {
      setStatus(`Проверка пройдена: ${d.scenes_count} сцен, ${d.endings_count} концовок, ${d.chapters_count} глав.`, 'ok');
    }
  }

  function escHtml(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }
  function escAttr(s) {
    return escHtml(s).replace(/"/g, '&quot;');
  }

  function downloadTextFile(filename, content, mime = 'text/plain;charset=utf-8') {
    const blob = new Blob([content], { type: mime });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  function exportUmlSvg() {
    const p = state.project;
    autoLayoutProject(p);
    const edges = getAllArchEdges();
    let maxX = 800, maxY = 600;
    Object.values(p.layout).forEach((pos) => {
      maxX = Math.max(maxX, pos.x + 280);
      maxY = Math.max(maxY, pos.y + 180);
    });

    const parts = [];
    parts.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${maxX}" height="${maxY}" viewBox="0 0 ${maxX} ${maxY}">`);
    parts.push(`<rect width="100%" height="100%" fill="#0f141b"/>`);
    parts.push(`<defs><marker id="arr" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 1 L 10 5 L 0 9 z" fill="#64748b"/></marker></defs>`);

    p.chapters.forEach((ch) => {
      const ids = [...ch.scenes, ...Object.keys(p.endings).filter((e) => p.endings[e].chapterId === ch.id)].filter((id) => p.layout[id]);
      if (!ids.length) return;
      let minX = Infinity, minY = Infinity, mx = -Infinity, my = -Infinity;
      ids.forEach((id) => {
        const pos = p.layout[id];
        minX = Math.min(minX, pos.x);
        minY = Math.min(minY, pos.y);
        mx = Math.max(mx, pos.x + 220);
        my = Math.max(my, pos.y + 115);
      });
      parts.push(`<rect x="${minX - 20}" y="${minY - 34}" width="${mx - minX + 40}" height="${my - minY + 54}" rx="12" fill="rgba(139,92,246,0.05)" stroke="rgba(139,92,246,0.5)" stroke-dasharray="6 4"/>`);
      parts.push(`<text x="${minX - 8}" y="${minY - 14}" fill="#c4b5fd" font-family="sans-serif" font-size="12" font-weight="700">${escHtml(ch.title)}</text>`);
    });

    edges.forEach((e) => {
      const a = p.layout[e.from];
      const b = p.layout[e.to];
      if (!a || !b) return;
      const x1 = a.x + 220, y1 = a.y + 52, x2 = b.x, y2 = b.y + 52;
      const dx = Math.max(50, Math.abs(x2 - x1) * 0.45);
      const stroke = e.isEnding ? '#be3b57' : '#4b617d';
      const dash = e.isEnding ? 'stroke-dasharray="5 4"' : '';
      parts.push(`<path d="M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}" fill="none" stroke="${stroke}" stroke-width="2" ${dash} marker-end="url(#arr)"/>`);
    });

    const drawNode = (id, title, body, topColor, bgColor) => {
      const pos = p.layout[id] || { x: 60, y: 60 };
      parts.push(`<g transform="translate(${pos.x},${pos.y})">`);
      parts.push(`<rect width="220" height="106" rx="10" fill="${bgColor}" stroke="#2c3a4c" stroke-width="1.5"/>`);
      parts.push(`<rect width="220" height="4" rx="2" fill="${topColor}"/>`);
      parts.push(`<text x="10" y="24" fill="#e6edf5" font-family="sans-serif" font-size="12" font-weight="700">${escHtml(String(title).slice(0, 26))}</text>`);
      parts.push(`<text x="10" y="48" fill="#93a4b8" font-family="sans-serif" font-size="11">${escHtml(String(body).slice(0, 32))}</text>`);
      parts.push(`<text x="10" y="92" fill="#64748b" font-family="monospace" font-size="10">${escHtml(id)}</text>`);
      parts.push(`</g>`);
    };

    Object.entries(p.scenes).forEach(([sid, sc]) => {
      const txt = (sc.text && sc.text[0] && sc.text[0].value) || '';
      drawNode(sid, sid, txt, '#38bdf8', '#161d26');
    });
    Object.entries(p.endings).forEach(([eid, e]) => {
      drawNode(eid, e.ending_title || eid, e.ending || '', e.isVictory ? '#10b981' : '#f43f5e', e.isVictory ? '#13211d' : '#1d1620');
    });

    parts.push(`</svg>`);
    downloadTextFile(`${p.questId || 'quest'}_uml.svg`, parts.join('\n'), 'image/svg+xml;charset=utf-8');
    setStatus('UML-диаграмма экспортирована в SVG.', 'ok');
  }

  function exportUmlMermaid() {
    const p = state.project;
    const lines = ['flowchart LR'];
    const safeId = (id) => String(id).replace(/[^a-zA-Z0-9_]/g, '_');
    const escMmd = (s) => String(s || '').replace(/"/g, "'").replace(/\n+/g, ' ').slice(0, 60);

    const assigned = new Set();
    p.chapters.forEach((ch, idx) => {
      lines.push(`  subgraph ${safeId(ch.id || `ch_${idx}`)}["${escMmd(ch.title)}"]`);
      (ch.scenes || []).forEach((sid) => {
        if (!p.scenes[sid]) return;
        assigned.add(sid);
        lines.push(`    ${safeId(sid)}["${escMmd(sid)}"]`);
      });
      Object.entries(p.endings).forEach(([eid, e]) => {
        if (e.chapterId === ch.id) {
          assigned.add(eid);
          lines.push(`    ${safeId(eid)}(["${escMmd(e.ending_title || eid)}"])`);
        }
      });
      lines.push('  end');
    });
    Object.keys(p.scenes).forEach((sid) => {
      if (!assigned.has(sid)) lines.push(`  ${safeId(sid)}["${escMmd(sid)}"]`);
    });
    Object.entries(p.endings).forEach(([eid, e]) => {
      if (!assigned.has(eid)) lines.push(`  ${safeId(eid)}(["${escMmd(e.ending_title || eid)}"])`);
    });

    getAllArchEdges().forEach((e) => {
      const arrow = e.isEnding ? '-.->' : '-->';
      lines.push(`  ${safeId(e.from)} ${arrow}|"${escMmd(e.label)}"| ${safeId(e.to)}`);
    });
    downloadTextFile(`${p.questId || 'quest'}.mmd`, lines.join('\n'), 'text/plain;charset=utf-8');
    setStatus('UML-диаграмма экспортирована в Mermaid (.mmd).', 'ok');
  }

  function exportUmlPlantUml() {
    const p = state.project;
    const lines = ['@startuml', `title ${p.name || p.questId || 'Quest UML'}`];
    const safeId = (id) => String(id).replace(/[^a-zA-Z0-9_]/g, '_');
    const escPuml = (s) => String(s || '').replace(/"/g, "'").replace(/\n+/g, ' ').slice(0, 60);

    const assigned = new Set();
    p.chapters.forEach((ch) => {
      lines.push(`package "${escPuml(ch.title)}" {`);
      (ch.scenes || []).forEach((sid) => {
        if (!p.scenes[sid]) return;
        assigned.add(sid);
        lines.push(`  state "${escPuml(sid)}" as ${safeId(sid)}`);
      });
      Object.entries(p.endings).forEach(([eid, e]) => {
        if (e.chapterId === ch.id) {
          assigned.add(eid);
          lines.push(`  state "${escPuml(e.ending_title || eid)}" as ${safeId(eid)} #${e.isVictory ? '10b981' : 'f43f5e'}`);
        }
      });
      lines.push('}');
    });
    Object.keys(p.scenes).forEach((sid) => {
      if (!assigned.has(sid)) lines.push(`state "${escPuml(sid)}" as ${safeId(sid)}`);
    });
    Object.entries(p.endings).forEach(([eid, e]) => {
      if (!assigned.has(eid)) lines.push(`state "${escPuml(e.ending_title || eid)}" as ${safeId(eid)} #${e.isVictory ? '10b981' : 'f43f5e'}`);
    });

    getAllArchEdges().forEach((e) => {
      lines.push(`${safeId(e.from)} --> ${safeId(e.to)} : ${escPuml(e.label)}`);
    });
    lines.push('@enduml');
    downloadTextFile(`${p.questId || 'quest'}.puml`, lines.join('\n'), 'text/plain;charset=utf-8');
    setStatus('UML-диаграмма экспортирована в PlantUML (.puml).', 'ok');
  }

  function exportStudioProject() {
    const payload = {
      studioFormat: 'tg-quest-studio',
      version: 1,
      project: state.project,
    };
    downloadTextFile(`${state.project.questId || 'quest'}.studio.json`, JSON.stringify(payload, null, 2), 'application/json;charset=utf-8');
    setStatus('Проект студии (.studio.json с координатами UML и заметками) экспортирован.', 'ok');
  }

  function importUmlText(rawText, baseName) {
    const text = String(rawText || '');
    const proj = createBlankProject();
    proj.questId = baseName.replace(/[^a-zA-Z0-9_-]/g, '_') || 'imported_uml';
    proj.name = baseName || 'Импорт UML';
    proj.chapters = [];
    proj.scenes = {};
    proj.endings = {};
    proj.layout = {};
    proj.sketchEdges = [];

    let curChap = { id: 'ch_1', title: 'Глава 1', start_scene: '', scenes: [] };
    const ensureScene = (id, label = '') => {
      const clean = id.replace(/[^a-zA-Z0-9_-]/g, '_');
      if (!proj.scenes[clean] && !proj.endings[clean]) {
        proj.scenes[clean] = { text: [{ default: true, value: label || clean }], options: [] };
        if (!curChap.start_scene) curChap.start_scene = clean;
        if (!curChap.scenes.includes(clean)) curChap.scenes.push(clean);
      }
      return clean;
    };

    const lines = text.split(/\r?\n/);
    lines.forEach((rawLine) => {
      const line = rawLine.trim();
      if (!line || line.startsWith('%%') || line.startsWith("'")) return;

      // Mermaid subgraph / PlantUML package
      let mSub = line.match(/^subgraph\s+([a-zA-Z0-9_-]+)(?:\["(.+?)"\])?/);
      let mPkg = line.match(/^package\s+"(.+?)"\s*\{?$/);
      if (mSub || mPkg) {
        if (curChap.scenes.length) proj.chapters.push(curChap);
        const cid = mSub ? mSub[1] : `ch_${proj.chapters.length + 1}`;
        const ctitle = mSub ? (mSub[2] || mSub[1]) : mPkg[1];
        curChap = { id: cid, title: ctitle, start_scene: '', scenes: [] };
        return;
      }
      if (line === 'end' || line === '}') {
        if (curChap.scenes.length) {
          proj.chapters.push(curChap);
          curChap = { id: `ch_${proj.chapters.length + 1}`, title: `Глава ${proj.chapters.length + 1}`, start_scene: '', scenes: [] };
        }
        return;
      }

      // Ending node in Mermaid (["..."]) or PlantUML (#f43f5e / #10b981)
      let mEndMmd = line.match(/^([a-zA-Z0-9_-]+)\(\["(.+?)"\]\)$/);
      if (mEndMmd) {
        const eid = mEndMmd[1];
        proj.endings[eid] = { ending_id: eid, ending_title: mEndMmd[2], ending: mEndMmd[2], sticker: '', countable: true, isVictory: false, chapterId: curChap.id };
        return;
      }
      let mStatePuml = line.match(/^state\s+"(.+?)"\s+as\s+([a-zA-Z0-9_-]+)(?:\s+#([0-9a-fA-F]+))?/);
      if (mStatePuml) {
        const [, title, sid, color] = mStatePuml;
        if (color) {
          proj.endings[sid] = { ending_id: sid, ending_title: title, ending: title, sticker: '', countable: true, isVictory: color.toLowerCase() === '10b981', chapterId: curChap.id };
        } else {
          ensureScene(sid, title);
        }
        return;
      }

      // Mermaid edge: A -->|label| B or A -.->|"label"| B or A --> B
      let mEdgeMmd = line.match(/^([a-zA-Z0-9_-]+)(?:\[.*?\])?\s*(?:-->|-\.->)(?:\|"([^"]*)"\||\|([^|]*)\|)?\s*([a-zA-Z0-9_-]+)/);
      if (mEdgeMmd) {
        const from = ensureScene(mEdgeMmd[1]);
        const to = ensureScene(mEdgeMmd[4]);
        const lbl = mEdgeMmd[2] || mEdgeMmd[3] || 'Переход';
        proj.sketchEdges.push({ from, to, label: lbl });
        return;
      }

      // PlantUML edge: A --> B : label
      let mEdgePuml = line.match(/^([a-zA-Z0-9_-]+)\s*-+>\s*([a-zA-Z0-9_-]+)(?:\s*:\s*(.+))?$/);
      if (mEdgePuml) {
        const from = ensureScene(mEdgePuml[1]);
        const to = ensureScene(mEdgePuml[2]);
        const lbl = mEdgePuml[3] || 'Переход';
        proj.sketchEdges.push({ from, to, label: lbl });
      }
    });

    if (curChap.scenes.length) proj.chapters.push(curChap);
    if (!Object.keys(proj.scenes).length) {
      proj.scenes.start = { text: [{ default: true, value: 'Начальная сцена' }], options: [] };
      proj.chapters = [{ id: 'ch_1', title: 'Глава 1', start_scene: 'start', scenes: ['start'] }];
    }
    autoLayoutProject(proj);
    return proj;
  }

  // ---------- Event Wiring ----------
  function bindEvents() {
    document.getElementById('tabArchitect').onclick = () => switchMode('architect');
    document.getElementById('tabLogic').onclick = () => switchMode('logic');
    document.getElementById('btnSyncToLogic').onclick = syncArchitectToLogic;
    document.getElementById('btnSyncFromLogic').onclick = syncLogicToArchitect;

    document.getElementById('btnLoadQuest').onclick = () => loadQuestFromDisk(document.getElementById('questSelect').value);
    document.getElementById('btnSaveDisk').onclick = saveQuestToDisk;
    document.getElementById('btnValidate').onclick = validateCurrent;
    document.getElementById('btnRunSim').onclick = () => startSimulator();
    document.getElementById('btnSimRestart').onclick = () => startSimulator();
    document.getElementById('btnSimClose').onclick = () => document.getElementById('simDrawer').classList.remove('open');

    document.getElementById('btnExportJson').onclick = () => {
      const compiled = compileToEngineJson(state.project);
      downloadTextFile(`${state.project.questId || 'quest'}.json`, JSON.stringify(compiled, null, 2), 'application/json;charset=utf-8');
      setStatus('JSON квеста для движка экспортирован.', 'ok');
    };
    document.getElementById('umlExportSelect').onchange = (e) => {
      const val = e.target.value;
      e.target.value = '';
      if (val === 'svg') exportUmlSvg();
      else if (val === 'mmd') exportUmlMermaid();
      else if (val === 'puml') exportUmlPlantUml();
      else if (val === 'studio') exportStudioProject();
    };
    document.getElementById('btnImportJson').onclick = () => document.getElementById('fileImportInput').click();
    document.getElementById('fileImportInput').onchange = async (e) => {
      const file = e.target.files[0];
      if (!file) return;
      const text = await file.text();
      const base = file.name.replace(/\.(studio\.json|uml\.json|json|mmd|puml|txt)$/i, '');
      if (/\.(mmd|puml|txt)$/i.test(file.name) || text.trim().startsWith('@startuml') || text.trim().startsWith('flowchart') || text.trim().startsWith('graph ')) {
        state.project = importUmlText(text, base);
        setStatus(`Импортирована UML-диаграмма из ${file.name}. Нажмите «В Logic Studio →» для компиляции переходов.`, 'ok');
      } else {
        const raw = JSON.parse(text);
        if (raw && raw.studioFormat === 'tg-quest-studio' && raw.project) {
          state.project = raw.project;
          setStatus(`Загружен проект студии "${state.project.name}" с UML-раскладкой.`, 'ok');
        } else {
          state.project = importQuestJson(base, raw);
          setStatus(`Импортирован JSON квеста "${state.project.name}".`, 'ok');
        }
      }
      e.target.value = '';
      saveLocal();
      if (state.mode === 'architect') renderArchitect();
      else renderLogic();
    };

    // Architect canvas drag/pan
    const wrap = document.getElementById('archCanvasWrap');
    wrap.addEventListener('mousedown', (ev) => {
      if (ev.target === wrap || ev.target.id === 'archViewport' || ev.target.id === 'archSvg') {
        state.arch.panning = { startX: ev.clientX, startY: ev.clientY, origX: state.arch.panX, origY: state.arch.panY };
      }
    });
    window.addEventListener('mousemove', (ev) => {
      if (state.arch.dragging) {
        const d = state.arch.dragging;
        const pos = state.project.layout[d.id];
        pos.x = Math.round(d.origX + (ev.clientX - d.startX) / state.arch.zoom);
        pos.y = Math.round(d.origY + (ev.clientY - d.startY) / state.arch.zoom);
        const el = document.querySelector(`.arch-node[data-id="${CSS.escape(d.id)}"]`);
        if (el) { el.style.left = `${pos.x}px`; el.style.top = `${pos.y}px`; }
        renderArchEdges();
      } else if (state.arch.panning) {
        const pn = state.arch.panning;
        state.arch.panX = pn.origX + (ev.clientX - pn.startX);
        state.arch.panY = pn.origY + (ev.clientY - pn.startY);
        document.getElementById('archViewport').style.transform = `translate(${state.arch.panX}px, ${state.arch.panY}px) scale(${state.arch.zoom})`;
      }
    });
    window.addEventListener('mouseup', () => {
      if (state.arch.dragging) { state.arch.dragging = null; saveLocal(); renderArchitect(); }
      state.arch.panning = null;
    });
    wrap.addEventListener('wheel', (ev) => {
      ev.preventDefault();
      const factor = ev.deltaY < 0 ? 1.08 : 0.92;
      state.arch.zoom = Math.max(0.35, Math.min(1.8, state.arch.zoom * factor));
      document.getElementById('archViewport').style.transform = `translate(${state.arch.panX}px, ${state.arch.panY}px) scale(${state.arch.zoom})`;
    }, { passive: false });

    // Architect buttons
    document.getElementById('btnArchAddScene').onclick = () => {
      let i = 1;
      while (state.project.scenes[`scene_${i}`]) i++;
      const id = `scene_${i}`;
      state.project.scenes[id] = { text: [{ default: true, value: 'Новая сцена' }], options: [] };
      if (state.project.chapters[0]) state.project.chapters[0].scenes.push(id);
      state.project.layout[id] = { x: Math.round((240 - state.arch.panX) / state.arch.zoom), y: Math.round((160 - state.arch.panY) / state.arch.zoom) };
      state.arch.selectedId = id;
      saveLocal();
      renderArchitect();
    };
    document.getElementById('btnArchAddEnding').onclick = () => {
      let i = 1;
      while (state.project.endings[`end_${i}`]) i++;
      const id = `end_${i}`;
      state.project.endings[id] = {
        ending_id: id,
        ending_title: `ФИНАЛ ${i}`,
        ending: `ФИНАЛ ${i}\n\nОписание концовки.`,
        sticker: '',
        countable: true,
        isVictory: false,
        chapterId: (state.project.chapters[0] && state.project.chapters[0].id) || '',
      };
      state.project.layout[id] = { x: Math.round((480 - state.arch.panX) / state.arch.zoom), y: Math.round((160 - state.arch.panY) / state.arch.zoom) };
      state.arch.selectedId = id;
      saveLocal();
      renderArchitect();
    };
    document.getElementById('btnArchLinkMode').onclick = () => {
      state.arch.linkMode = !state.arch.linkMode;
      state.arch.linkSourceId = null;
      document.getElementById('btnArchLinkMode').textContent = state.arch.linkMode ? 'Режим связи: Выберите источник' : 'Режим связи: Выкл';
    };
    document.getElementById('btnArchAutoLayout').onclick = () => {
      state.project.layout = {};
      autoLayoutProject(state.project);
      saveLocal();
      renderArchitect();
    };
    document.getElementById('btnArchCenter').onclick = () => {
      state.arch.panX = 40;
      state.arch.panY = 40;
      state.arch.zoom = 1;
      renderArchitect();
    };
    document.getElementById('btnArchAddChapter').onclick = () => {
      const n = state.project.chapters.length + 1;
      state.project.chapters.push({ id: `ch_${n}`, title: `Глава ${n}`, start_scene: '', scenes: [] });
      saveLocal();
      renderArchitect();
    };

    // Logic Studio buttons
    document.getElementById('logicSearch').oninput = (e) => { state.logic.search = e.target.value; renderLogicNav(); };
    document.getElementById('btnLogicMeta').onclick = () => { state.logic.selectedType = 'meta'; renderLogic(); };
    document.getElementById('btnLogicAddScene').onclick = () => {
      let i = 1;
      while (state.project.scenes[`scene_${i}`]) i++;
      const id = `scene_${i}`;
      state.project.scenes[id] = { text: [{ default: true, value: 'Новая сцена' }], options: [] };
      if (state.project.chapters[0]) state.project.chapters[0].scenes.push(id);
      state.logic.selectedType = 'scene';
      state.logic.selectedId = id;
      saveLocal();
      renderLogic();
    };
    document.getElementById('btnLogicAddEnding').onclick = () => {
      let i = 1;
      while (state.project.endings[`end_${i}`]) i++;
      const id = `end_${i}`;
      state.project.endings[id] = {
        ending_id: id,
        ending_title: `ФИНАЛ ${i}`,
        ending: `ФИНАЛ ${i}\n\nОписание концовки.`,
        sticker: '',
        countable: true,
        isVictory: false,
        chapterId: (state.project.chapters[0] && state.project.chapters[0].id) || '',
      };
      state.logic.selectedType = 'ending';
      state.logic.selectedId = id;
      saveLocal();
      renderLogic();
    };
  }

  loadLocal();
  bindEvents();
  refreshQuestsDropdown();
  renderArchitect();
})();
