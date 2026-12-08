(() => {
  'use strict';

  const STORAGE_KEY = 'tg_quest_studio_v2';
  const STORAGE_DIRTY_KEY = 'tg_quest_studio_dirty_v2';

  const state = {
    mode: 'uml', // 'board' | 'uml'
    dirty: false,
    project: createBlankProject(),
    uml: {
      selection: { type: 'meta' }, // 'meta' | 'scene' | 'ending' | 'edge' | 'chapter'
      search: '',
      linkMode: false,
      linkSourceId: null,
      showInfluence: true,
      panX: 40,
      panY: 50,
      zoom: 1,
      dragging: null,
      panning: null,
      pythonModeKeys: {},
    },
    board: {
      selectedId: null,
      linkMode: false,
      linkSourceId: null,
      showInfluence: true,
      panX: 40,
      panY: 50,
      zoom: 1,
      dragging: null,
      panning: null,
    },
    sim: {
      sessionId: null,
      lastPayload: null,
    },
    stickers: {
      loaded: false,
      botConfigured: false,
      packs: [],
      index: {},
      modalTarget: null,
      packFilter: 'all',
      query: '',
      autoNext: false,
    },
  };

  function createBlankProject() {
    return {
      questId: 'my_quest',
      name: 'New Quest',
      initial_message: 'Welcome to the quest.',
      initial_state: { courage: 0, has_key: false },
      chapters: [
        { id: 'ch1', title: 'Chapter 1: Beginning', start_scene: 'start', scenes: ['start', 'hallway'] },
      ],
      scenes: {
        start: {
          text: [{ default: true, value: 'You wake up in an unfamiliar room. The door is slightly ajar.' }],
          options: [
            {
              text: [{ default: true, value: 'Step into the hallway' }],
              actions: ["state['courage'] += 1"],
              logic: [{ default: true, next: 'hallway' }],
            },
            {
              text: [{ default: true, value: 'Touch the glowing wire' }],
              actions: [],
              logic: [{ default: true, endingRef: 'end_fail_1' }],
            },
          ],
        },
        hallway: {
          text: [{ default: true, value: 'The hallway is quiet. A locked chest sits in the corner.' }],
          options: [],
        },
      },
      endings: {
        end_fail_1: {
          ending_id: 'end_fail_1',
          ending_title: 'ENDING 1: Shocking Discovery',
          ending: 'ENDING 1: Shocking Discovery\n\nThat wire was live.',
          sticker: '',
          countable: true,
          isVictory: false,
          chapterId: 'ch1',
        },
      },
      layout: {},
      // Tool 1: Non-compiled Human Storyboard & Notes
      boardNodes: {
        beat_1: { id: 'beat_1', kind: 'beat', title: 'Opening Hook', body: 'Player wakes up with amnesia and must decide whether to explore or rush.', linkedSceneId: 'start', x: 80, y: 90 },
        note_1: { id: 'note_1', kind: 'note', title: 'Pacing Note', body: 'Add a secret key in Chapter 1 that pays off in Chapter 2.', linkedSceneId: '', x: 360, y: 120 },
      },
      boardEdges: [
        { from: 'beat_1', to: 'note_1', label: 'idea' },
      ],
    };
  }

  // ---------- Import / Compile ----------
  function importQuestJson(questId, raw) {
    const data = JSON.parse(JSON.stringify(raw || {}));
    const chapters = Array.isArray(data.chapters) ? data.chapters.map((c, idx) => ({
      id: c.id || `ch_${idx + 1}`,
      title: c.title || `Chapter ${idx + 1}`,
      start_scene: c.start_scene || (c.scenes && c.scenes[0]) || '',
      scenes: Array.isArray(c.scenes) ? [...c.scenes] : [],
    })) : [];

    const sceneToChap = {};
    chapters.forEach((c) => c.scenes.forEach((s) => { sceneToChap[s] = c.id; }));

    const endings = {};
    let autoEndCounter = 1;
    const scenes = {};
    Object.entries(data.scenes || {}).forEach(([sid, sc]) => {
      const isEndScene = Boolean(sc.is_ending) || sid === 'epilogue';
      scenes[sid] = {
        ...(isEndScene ? {
          is_ending: true,
          is_victory: sc.is_victory !== undefined ? Boolean(sc.is_victory) : /(?:^|[^a-zA-Z])(victory|win|epilogue)(?:$|[^a-zA-Z])/i.test(`${sid} ${sc.ending_id || ''} ${sc.ending_title || ''}`),
          ending_id: sc.ending_id || sid,
          ending_title: sc.ending_title || '',
          ...(sc.sticker ? { sticker: String(sc.sticker) } : {}),
        } : {}),
        text: Array.isArray(sc.text) ? sc.text : [{ default: true, value: String(sc.text || '') }],
        ...(sc.image ? { image: JSON.parse(JSON.stringify(sc.image)) } : {}),
        options: (sc.options || []).map((opt) => ({
          text: Array.isArray(opt.text) ? opt.text : [{ default: true, value: String(opt.text || 'Continue') }],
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
                  image: r.image || '',
                  countable: r.countable !== false,
                  isVictory: r.is_victory !== undefined ? Boolean(r.is_victory) : /(?:^|[^a-zA-Z])(victory|win|epilogue)(?:$|[^a-zA-Z])/i.test(eid + ' ' + title),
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
    });

    const proj = {
      questId: questId === '__example__' ? 'example_quest' : (questId || 'quest'),
      name: data.name || questId || 'Quest',
      initial_message: data.initial_message || '',
      initial_state: data.initial_state && typeof data.initial_state === 'object' ? { ...data.initial_state } : {},
      chapters,
      scenes,
      endings,
      layout: {},
      boardNodes: state.project.boardNodes || {},
      boardEdges: state.project.boardEdges || [],
    };
    autoLayoutProject(proj);
    return proj;
  }

  function compileToEngineJson(proj) {
    const outScenes = {};
    Object.entries(proj.scenes).forEach(([sid, sc]) => {
      outScenes[sid] = {
        ...(sc.is_ending ? {
          is_ending: true,
          ...(sc.is_victory !== undefined ? { is_victory: Boolean(sc.is_victory) } : {}),
          ...(sc.ending_id ? { ending_id: sc.ending_id } : {}),
          ...(sc.ending_title ? { ending_title: sc.ending_title } : {}),
          ...(sc.sticker ? { sticker: sc.sticker } : {}),
        } : {}),
        text: (sc.text || []).map((t) => ({ ...t })),
        ...(sc.image ? { image: sc.image } : {}),
        options: (sc.options || []).map((opt) => {
          const compiledOpt = { text: (opt.text || []).map((t) => ({ ...t })) };
          if (opt.actions && opt.actions.length) compiledOpt.actions = [...opt.actions];
          compiledOpt.logic = (opt.logic || []).map((rule) => {
            const r = {};
            if (rule.condition) r.condition = rule.condition;
            if (rule.chance !== undefined) r.chance = rule.chance;
            if (rule.default) r.default = true;
            if (Array.isArray(rule.actions) && rule.actions.length) r.actions = [...rule.actions];
            if (rule.transition_text) r.transition_text = rule.transition_text;
            if (rule.message) r.message = rule.message;
            if (Array.isArray(rule.messages) && rule.messages.length) r.messages = [...rule.messages];
            if (rule.endingRef && proj.endings[rule.endingRef]) {
              const e = proj.endings[rule.endingRef];
              r.ending = e.ending;
              if (e.ending_id) r.ending_id = e.ending_id;
              if (e.ending_title) r.ending_title = e.ending_title;
              r.is_victory = Boolean(e.isVictory);
              if (e.sticker) r.sticker = e.sticker;
              if (e.image) r.image = e.image;
              if (e.countable === false) r.countable = false;
            } else if (rule.next) {
              if (rule.image) r.image = rule.image;
              r.next = rule.next;
            }
            return r;
          });
          return compiledOpt;
        }),
      };
    });

    return {
      name: proj.name || 'Quest',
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
  }

  function estimateNodeHeight(proj, id) {
    if (proj.scenes[id]) {
      const sc = proj.scenes[id];
      const n = (sc.options || []).length;
      return 112 + Math.min(n, 4) * 26 + (n > 4 ? 16 : 0) + (sc.is_ending && sc.sticker ? 20 : 0);
    }
    return proj.endings[id] && proj.endings[id].sticker ? 132 : 115;
  }

  function autoLayoutProject(proj) {
    const layout = proj.layout || {};
    const chapters = proj.chapters.length ? proj.chapters : [{ id: '_all', title: 'All Scenes', scenes: Object.keys(proj.scenes) }];
    const COL_STEP = 430;
    const ROW_GAP = 56;
    let yCursor = 70;

    chapters.forEach((ch) => {
      const chScenes = ch.scenes.filter((s) => proj.scenes[s]);
      const chSet = new Set(chScenes);
      const chEndings = Object.keys(proj.endings).filter((eid) => proj.endings[eid].chapterId === ch.id);
      const chAll = new Set([...chScenes, ...chEndings]);
      if (!chAll.size) return;

      // BFS topological column assignment within chapter
      const depth = {};
      const start = (ch.start_scene && chSet.has(ch.start_scene)) ? ch.start_scene : chScenes[0];
      const q = start ? [start] : [];
      if (start) depth[start] = 0;

      while (q.length) {
        const cur = q.shift();
        const sc = proj.scenes[cur];
        if (!sc) continue;
        (sc.options || []).forEach((opt) => {
          (opt.logic || []).forEach((rule) => {
            const tgt = rule.endingRef && chAll.has(rule.endingRef) ? rule.endingRef : (rule.next && chAll.has(rule.next) ? rule.next : null);
            if (tgt && depth[tgt] === undefined) {
              depth[tgt] = depth[cur] + 1;
              q.push(tgt);
            }
          });
        });
      }

      let maxCol = Math.max(0, ...Object.values(depth));
      chScenes.forEach((sid) => { if (depth[sid] === undefined) { depth[sid] = maxCol; } });
      chEndings.forEach((eid) => { if (depth[eid] === undefined) { depth[eid] = maxCol + 1; } });

      // Group by column and stack vertically with real node heights
      const cols = {};
      chAll.forEach((id) => {
        const c = depth[id] || 0;
        (cols[c] = cols[c] || []).push(id);
      });

      let chapterMaxY = yCursor + 40;
      Object.entries(cols).forEach(([colStr, ids]) => {
        const col = Number(colStr);
        let y = yCursor + 40;
        ids.forEach((id) => {
          if (!layout[id]) layout[id] = { x: 70 + col * COL_STEP, y };
          y += estimateNodeHeight(proj, id) + ROW_GAP;
        });
        chapterMaxY = Math.max(chapterMaxY, y);
      });

      yCursor = chapterMaxY + 70;
    });

    let extraX = 70;
    Object.keys(proj.scenes).forEach((sid) => {
      if (!layout[sid]) { layout[sid] = { x: extraX, y: yCursor }; extraX += COL_STEP; }
    });
    Object.keys(proj.endings).forEach((eid) => {
      if (!layout[eid]) { layout[eid] = { x: extraX, y: yCursor }; extraX += COL_STEP; }
    });
    proj.layout = layout;
  }

  const undoStack = [];
  let isUndoing = false;

  function saveLocal(markDirty = true) {
    state.dirty = Boolean(markDirty);
    if (!isUndoing) {
      const snap = JSON.stringify(state.project);
      if (undoStack[undoStack.length - 1] !== snap) {
        undoStack.push(snap);
        if (undoStack.length > 25) undoStack.shift();
      }
    }
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state.project));
      localStorage.setItem(STORAGE_DIRTY_KEY, state.dirty ? '1' : '0');
    } catch (_e) {}
    updateStatusCounts();
  }

  function undoLast() {
    if (undoStack.length < 2) { setStatus('Nothing to undo.', 'warn'); return; }
    undoStack.pop();
    const prev = undoStack[undoStack.length - 1];
    isUndoing = true;
    try {
      state.project = JSON.parse(prev);
      try { localStorage.setItem(STORAGE_KEY, prev); } catch (_e) {}
      if (state.mode === 'board') renderBoard(); else renderUml();
      setStatus('Undid last change.', 'ok');
    } finally {
      isUndoing = false;
    }
  }

  function loadLocal() {
    try {
      state.dirty = localStorage.getItem(STORAGE_DIRTY_KEY) === '1';
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && parsed.scenes) {
          if (!parsed.boardNodes) parsed.boardNodes = {};
          if (!parsed.boardEdges) parsed.boardEdges = [];
          state.project = parsed;
        }
      }
    } catch (_e) {}
  }

  // ---------- No-Code Expression Helpers ----------
  function parseActionNoCode(expr) {
    const m = String(expr || '').trim().match(/^state\['([a-zA-Z0-9_]+)'\]\s*(\+=|-=|=)\s*(.+)$/);
    if (!m) return null;
    const [, varName, op] = m;
    let val = m[3].trim();
    if (op === '=' && val === `not state['${varName}']`) return { varName, op: 'toggle', val: '' };
    if ((val.startsWith("'") && val.endsWith("'")) || (val.startsWith('"') && val.endsWith('"'))) val = val.slice(1, -1);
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
    const randM = s.match(/^random\.random\(\)\s*<\s*([0-9.]+)$/);
    if (randM) return { kind: 'chance', pct: Math.round(parseFloat(randM[1]) * 100) };
    const cmpM = s.match(/^state\['([a-zA-Z0-9_]+)'\]\s*(==|!=|>=|<=|>|<)\s*(.+)$/);
    if (cmpM) {
      let val = cmpM[3].trim();
      if ((val.startsWith("'") && val.endsWith("'")) || (val.startsWith('"') && val.endsWith('"'))) val = val.slice(1, -1);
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

  // ---------- Mode Switch & Status ----------
  function switchMode(mode) {
    state.mode = mode;
    document.getElementById('tabBoard').classList.toggle('active', mode === 'board');
    document.getElementById('tabUml').classList.toggle('active', mode === 'uml');
    document.getElementById('paneBoard').classList.toggle('active', mode === 'board');
    document.getElementById('paneUml').classList.toggle('active', mode === 'uml');
    if (mode === 'board') renderBoard();
    else renderUml();
  }

  function updateStatusCounts() {
    const p = state.project;
    document.getElementById('statusRight').textContent = `Scenes: ${Object.keys(p.scenes || {}).length} | Endings: ${Object.keys(p.endings || {}).length} | Chapters: ${(p.chapters || []).length}`;
  }

  function setStatus(msg, kind = '') {
    const el = document.getElementById('statusLeft');
    el.textContent = msg;
    el.className = kind === 'ok' ? 'badge-ok' : kind === 'err' ? 'badge-err' : kind === 'warn' ? 'badge-warn' : '';
  }

  // ---------- Tool 2: Interactive UML Quest Compiler ----------
  function getAllUmlEdges() {
    const p = state.project;
    const edges = [];
    Object.entries(p.scenes).forEach(([sid, sc]) => {
      (sc.options || []).forEach((opt, oi) => {
        const lbl = (opt.text && opt.text[0] && opt.text[0].value) || `Option ${oi + 1}`;
        (opt.logic || []).forEach((rule, li) => {
          if (rule.next && p.scenes[rule.next]) {
            edges.push({ from: sid, to: rule.next, optIndex: oi, ruleIndex: li, label: lbl, isEnding: false, isVictory: false });
          } else if (rule.endingRef && p.endings[rule.endingRef]) {
            const end = p.endings[rule.endingRef];
            edges.push({ from: sid, to: rule.endingRef, optIndex: oi, ruleIndex: li, label: lbl, isEnding: true, isVictory: Boolean(end.isVictory) });
          }
        });
      });
    });
    return edges;
  }

  function isEdgeSelected(e) {
    const sel = state.uml.selection;
    return sel.type === 'edge' && sel.sceneId === e.from && sel.optIndex === e.optIndex && sel.ruleIndex === e.ruleIndex;
  }

  function renderUml() {
    autoLayoutProject(state.project);
    renderUmlNav();
    renderUmlCanvas();
    renderUmlInspector();
    updateStatusCounts();
  }

  function renderUmlNav() {
    const list = document.getElementById('umlNavList');
    const q = state.uml.search.trim().toLowerCase();
    const p = state.project;
    const sel = state.uml.selection;
    list.innerHTML = '';

    const secS = document.createElement('div');
    secS.className = 'nav-sec';
    secS.textContent = `Scenes (${Object.keys(p.scenes).length})`;
    list.appendChild(secS);

    Object.entries(p.scenes).forEach(([sid, sc]) => {
      if (q && !sid.toLowerCase().includes(q) && !JSON.stringify(sc.text).toLowerCase().includes(q)) return;
      const item = document.createElement('div');
      item.className = `nav-item ${sel.type === 'scene' && sel.id === sid ? 'active' : ''}`;
      const badge = sc.is_ending ? `<span class="nav-pill ${sc.is_victory !== false ? 'win' : 'end'}">${sc.is_victory !== false ? 'Win' : 'End'}</span>` : `<span class="nav-pill">${(sc.options || []).length}</span>`;
      item.innerHTML = `<span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escHtml(sc.ending_title || sid)}</span>${badge}`;
      item.onclick = () => focusUmlNode(sid);
      list.appendChild(item);
    });

    const secE = document.createElement('div');
    secE.className = 'nav-sec';
    secE.textContent = `Endings & Fails (${Object.keys(p.endings).length})`;
    list.appendChild(secE);

    Object.entries(p.endings).forEach(([eid, e]) => {
      if (q && !eid.toLowerCase().includes(q) && !(e.ending_title || '').toLowerCase().includes(q)) return;
      const item = document.createElement('div');
      item.className = `nav-item ${sel.type === 'ending' && sel.id === eid ? 'active' : ''}`;
      item.innerHTML = `<span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escHtml(e.ending_title || eid)}</span><span class="nav-pill ${e.isVictory ? 'win' : 'end'}">${e.isVictory ? 'Win' : 'End'}</span>`;
      item.onclick = () => focusUmlNode(eid);
      list.appendChild(item);
    });
  }

  function focusUmlNode(nodeId) {
    const p = state.project;
    if (!p.scenes[nodeId] && !p.endings[nodeId]) return;
    state.uml.selection = p.scenes[nodeId] ? { type: 'scene', id: nodeId } : { type: 'ending', id: nodeId };
    const pos = p.layout[nodeId];
    const wrap = document.getElementById('umlCanvasWrap');
    if (pos && wrap && wrap.getBoundingClientRect) {
      const rect = wrap.getBoundingClientRect();
      const z = state.uml.zoom || 1;
      state.uml.panX = Math.round(rect.width / 2 - (pos.x + 122) * z);
      state.uml.panY = Math.round(rect.height / 2 - (pos.y + 70) * z);
    }
    renderUml();
  }

  function renderUmlCanvas() {
    const p = state.project;
    const vp = document.getElementById('umlViewport');
    vp.style.transform = `translate(${state.uml.panX}px, ${state.uml.panY}px) scale(${state.uml.zoom})`;

    // Chapters
    const chLayer = document.getElementById('umlChaptersLayer');
    chLayer.innerHTML = '';
    p.chapters.forEach((ch, cidx) => {
      const ids = [...ch.scenes, ...Object.keys(p.endings).filter((e) => p.endings[e].chapterId === ch.id)].filter((id) => p.layout[id]);
      if (!ids.length) return;
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      ids.forEach((id) => {
        const pos = p.layout[id];
        minX = Math.min(minX, pos.x);
        minY = Math.min(minY, pos.y);
        maxX = Math.max(maxX, pos.x + 245);
        maxY = Math.max(maxY, pos.y + estimateNodeHeight(p, id));
      });
      const box = document.createElement('div');
      box.className = 'uml-chapter-box';
      box.style.left = `${minX - 22}px`;
      box.style.top = `${minY - 36}px`;
      box.style.width = `${maxX - minX + 44}px`;
      box.style.height = `${maxY - minY + 58}px`;
      const hdr = document.createElement('div');
      hdr.className = 'uml-chapter-hdr';
      hdr.textContent = ch.title;
      hdr.title = 'Click to edit chapter';
      hdr.onclick = (ev) => {
        ev.stopPropagation();
        state.uml.selection = { type: 'chapter', index: cidx };
        renderUmlInspector();
      };
      box.appendChild(hdr);
      chLayer.appendChild(box);
    });

    // Nodes
    const nodesLayer = document.getElementById('umlNodesLayer');
    nodesLayer.innerHTML = '';
    const sel = state.uml.selection;
    const selNodeId = (sel.type === 'scene' || sel.type === 'ending') ? sel.id : null;
    const connOutIds = new Set();
    const connInIds = new Set();
    const connInfIds = new Set();
    if (selNodeId) {
      getAllUmlEdges().forEach((e) => {
        if (e.from === selNodeId) connOutIds.add(e.to);
        if (e.to === selNodeId) connInIds.add(e.from);
      });
      if (state.uml.showInfluence) {
        getFlagInfluenceEdges().forEach((inf) => {
          if (inf.from === selNodeId) connInfIds.add(inf.to);
          if (inf.to === selNodeId) connInfIds.add(inf.from);
        });
      }
    }
    const connClassFor = (id) => {
      if (!selNodeId || id === selNodeId) return '';
      if (connOutIds.has(id)) return 'connected-out';
      if (connInIds.has(id)) return 'connected-in';
      if (connInfIds.has(id)) return 'connected-inf';
      return 'dimmed';
    };

    const renderNodeStickerBadge = (ref) => {
      const s = String(ref || '').trim();
      if (!s) return '';
      const meta = state.stickers.index[s] || {};
      const showThumb = canRenderStickerPreview(s) && !(meta.isVideo || meta.is_video) && !/\.webm(?:$|\?)/i.test(s) && !(meta.isAnimated || meta.is_animated);
      const thumb = showThumb
        ? `<img class="sticker-node-thumb" src="${escAttr(resolveStickerPreview(s))}" alt="" loading="lazy" decoding="async">`
        : '';
      return `<div class="sticker-node-badge" title="${escAttr(s)}">${thumb}<span>${escHtml(meta.emoji || '🎭')} Sticker</span></div>`;
    };

    const bindBadgeImgErrors = (el) => {
      el.querySelectorAll('.sticker-node-thumb').forEach((img) => {
        img.addEventListener('error', () => { img.style.display = 'none'; });
      });
    };

    Object.entries(p.scenes).forEach(([sid, sc]) => {
      const pos = p.layout[sid] || { x: 80, y: 80 };
      const el = document.createElement('div');
      const nodeType = sc.is_ending ? (sc.is_victory !== false ? 'type-victory' : 'type-ending') : 'type-scene';
      const pill = sc.is_ending ? `<span class="nav-pill ${sc.is_victory !== false ? 'win' : 'end'}">${sc.is_victory !== false ? 'Victory' : 'Ending'}</span>` : `<span class="nav-pill">Scene</span>`;
      el.className = `uml-node ${nodeType} ${sel.type === 'scene' && sel.id === sid ? 'selected' : ''} ${connClassFor(sid)}`;
      el.dataset.id = sid;
      el.style.left = `${pos.x}px`;
      el.style.top = `${pos.y}px`;
      const txt = (sc.text && sc.text[0] && sc.text[0].value) || '(empty text)';
      const optChips = (sc.options || []).slice(0, 4).map((opt, oi) => {
        const lbl = (opt.text && opt.text[0] && opt.text[0].value) || `Option ${oi + 1}`;
        return `<div class="uml-opt-chip" data-sid="${escAttr(sid)}" data-oi="${oi}" title="Click to edit this choice &amp; transition">${escHtml(lbl)}</div>`;
      }).join('');
      const more = (sc.options || []).length > 4 ? `<div style="font-size:10px;color:var(--muted);padding-left:4px;">+${sc.options.length - 4} more</div>` : '';

      el.innerHTML = `
        <div class="uml-node-hdr">
          <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escHtml(sc.ending_title || sid)}</span>
          ${pill}
        </div>
        <div class="uml-node-body">${escHtml(txt)}${sc.is_ending ? renderNodeStickerBadge(sc.sticker) : ''}</div>
        ${(sc.options || []).length ? `<div class="uml-node-opts">${optChips}${more}</div>` : ''}
        <div class="uml-port" title="Click or drag to link to another node"></div>
      `;

      bindBadgeImgErrors(el);
      el.querySelectorAll('.uml-opt-chip').forEach((chip) => {
        chip.addEventListener('mousedown', (ev) => ev.stopPropagation());
        chip.addEventListener('click', (ev) => {
          ev.stopPropagation();
          const oi = Number(chip.dataset.oi);
          state.uml.selection = { type: 'edge', sceneId: sid, optIndex: oi, ruleIndex: 0 };
          renderUml();
        });
      });

      el.addEventListener('mousedown', (ev) => onUmlNodeMouseDown(ev, sid));
      nodesLayer.appendChild(el);
    });

    Object.entries(p.endings).forEach(([eid, e]) => {
      const pos = p.layout[eid] || { x: 400, y: 80 };
      const kind = e.isVictory ? 'victory' : 'ending';
      const el = document.createElement('div');
      el.className = `uml-node type-${kind} ${sel.type === 'ending' && sel.id === eid ? 'selected' : ''} ${connClassFor(eid)}`;
      el.dataset.id = eid;
      el.style.left = `${pos.x}px`;
      el.style.top = `${pos.y}px`;
      el.innerHTML = `
        <div class="uml-node-hdr">
          <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escHtml(e.ending_title || eid)}</span>
          <span class="nav-pill ${e.isVictory ? 'win' : 'end'}">${e.isVictory ? 'Victory' : 'Fail'}</span>
        </div>
        <div class="uml-node-body">${escHtml(e.ending || '(ending text)')}${renderNodeStickerBadge(e.sticker)}</div>
      `;
      bindBadgeImgErrors(el);
      el.addEventListener('mousedown', (ev) => onUmlNodeMouseDown(ev, eid));
      nodesLayer.appendChild(el);
    });

    renderUmlEdges();
  }

  function getFlagInfluenceEdges() {
    const p = state.project;
    const writers = {};
    const readers = {};
    const addMap = (map, varName, sid) => {
      if (!varName || varName === 'scene') return;
      (map[varName] = map[varName] || new Set()).add(sid);
    };
    const writeRe = /state\['([a-zA-Z0-9_]+)'\]\s*(?:\+=|-=|=)/g;
    const readRe = /state\['([a-zA-Z0-9_]+)'\]|state\.get\('([a-zA-Z0-9_]+)'/g;

    Object.entries(p.scenes).forEach(([sid, sc]) => {
      (sc.text || []).forEach((t) => {
        if (t.condition) {
          for (const m of String(t.condition).matchAll(readRe)) addMap(readers, m[1] || m[2], sid);
        }
      });
      (sc.options || []).forEach((opt) => {
        (opt.actions || []).forEach((act) => {
          for (const m of String(act).matchAll(writeRe)) addMap(writers, m[1], sid);
        });
        (opt.text || []).forEach((t) => {
          if (t.condition) {
            for (const m of String(t.condition).matchAll(readRe)) addMap(readers, m[1] || m[2], sid);
          }
        });
        (opt.logic || []).forEach((r) => {
          (r.actions || []).forEach((act) => {
            for (const m of String(act).matchAll(writeRe)) addMap(writers, m[1], sid);
          });
          if (r.condition) {
            for (const m of String(r.condition).matchAll(readRe)) addMap(readers, m[1] || m[2], sid);
          }
        });
      });
    });

    const out = [];
    const seen = new Set();
    Object.entries(writers).forEach(([varName, wSet]) => {
      const rSet = readers[varName];
      if (!rSet) return;
      wSet.forEach((from) => {
        rSet.forEach((to) => {
          if (from === to) return;
          const k = `${from}->${to}:${varName}`;
          if (!seen.has(k)) {
            seen.add(k);
            out.push({ from, to, varName });
          }
        });
      });
    });
    return out;
  }

  function renderUmlEdges() {
    const svg = document.getElementById('umlSvg');
    const p = state.project;
    const edges = getAllUmlEdges();
    svg.innerHTML = `<defs><marker id="umlArr" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 1 L 10 5 L 0 9 z" fill="#64748b"/></marker><marker id="infArr" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 1 L 10 5 L 0 9 z" fill="#10b981"/></marker></defs>`;

    const pillNodes = [];
    edges.forEach((e) => {
      const a = p.layout[e.from];
      const b = p.layout[e.to];
      if (!a || !b) return;
      const x1 = a.x + 245;
      const y1 = a.y + 54 + (e.optIndex % 4) * 18;
      const x2 = b.x;
      const y2 = b.y + 54;
      let d, mx, my;
      if (x2 >= x1 - 10) {
        const dx = Math.max(60, (x2 - x1) * 0.45);
        d = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
        mx = (x1 + x2) / 2;
        my = (y1 + y2) / 2;
      } else {
        // Loop / backward edge: arc cleanly above both cards
        const topY = Math.min(a.y, b.y) - 55 - (e.optIndex % 3) * 24;
        d = `M ${x1} ${y1} C ${x1 + 70} ${topY}, ${x2 - 70} ${topY}, ${x2} ${y2}`;
        mx = (x1 + x2) / 2;
        my = topY + 12;
      }
      const selected = isEdgeSelected(e);
      const selNodeId = (state.uml.selection.type === 'scene' || state.uml.selection.type === 'ending') ? state.uml.selection.id : null;
      const isOut = selNodeId && e.from === selNodeId;
      const isIn = selNodeId && e.to === selNodeId;
      const isConnected = isOut || isIn;
      const dimCls = selNodeId && !isConnected ? 'dimmed' : '';

      const selectThisEdge = (ev) => {
        ev.stopPropagation();
        state.uml.selection = { type: 'edge', sceneId: e.from, optIndex: e.optIndex, ruleIndex: e.ruleIndex };
        renderUml();
      };

      const hit = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      hit.setAttribute('d', d);
      hit.setAttribute('class', 'uml-edge-hit');
      hit.addEventListener('click', selectThisEdge);

      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', d);
      path.setAttribute('class', `uml-edge ${e.isVictory ? 'to-victory' : e.isEnding ? 'to-ending' : ''} ${selected ? 'selected' : ''} ${isOut ? 'connected-out' : ''} ${isIn ? 'connected-in' : ''} ${dimCls}`);
      path.setAttribute('marker-end', 'url(#umlArr)');

      svg.appendChild(hit);
      svg.appendChild(path);

      const shortLbl = e.label.length > 22 ? e.label.slice(0, 21) + '…' : e.label;
      const w = Math.max(56, shortLbl.length * 6.5 + 14);
      const g = document.createElementNS('http://www.w3.org/2000/svg', 'g');
      g.setAttribute('class', `edge-pill ${selected ? 'selected' : ''} ${isConnected ? 'connected' : ''} ${dimCls}`);
      g.innerHTML = `<rect x="${mx - w / 2}" y="${my - 10}" width="${w}" height="20"></rect><text x="${mx}" y="${my}">${escHtml(shortLbl)}</text>`;
      g.addEventListener('click', selectThisEdge);
      pillNodes.push(g);
    });

    // Green dashed Flag Influence edges (writer scene -> reader scene)
    if (state.uml.showInfluence) {
      const selNodeId = (state.uml.selection.type === 'scene' || state.uml.selection.type === 'ending') ? state.uml.selection.id : null;
      getFlagInfluenceEdges().forEach((inf, idx) => {
        const a = p.layout[inf.from], b = p.layout[inf.to];
        if (!a || !b) return;
        const isConn = selNodeId && (inf.from === selNodeId || inf.to === selNodeId);
        const dimCls = selNodeId && !isConn ? 'dimmed' : '';
        const x1 = a.x + 122, y1 = a.y + estimateNodeHeight(p, inf.from);
        const x2 = b.x + 122, y2 = b.y + estimateNodeHeight(p, inf.to);
        const arcY = Math.max(y1, y2) + 46 + (idx % 3) * 18;
        const d = `M ${x1} ${y1} C ${x1} ${arcY}, ${x2} ${arcY}, ${x2} ${y2}`;
        const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        path.setAttribute('d', d);
        path.setAttribute('class', `uml-edge influence ${isConn ? 'connected' : ''} ${dimCls}`);
        path.setAttribute('marker-end', 'url(#infArr)');
        svg.appendChild(path);
        if (isConn) {
          const mx = (x1 + x2) / 2, my = arcY - 6;
          const lbl = `flag: ${inf.varName}`;
          const w = Math.max(54, lbl.length * 6.5 + 14);
          const g = document.createElementNS('http://www.w3.org/2000/svg', 'g');
          g.setAttribute('class', 'edge-pill connected');
          g.innerHTML = `<rect x="${mx - w / 2}" y="${my - 10}" width="${w}" height="20" style="stroke:#10b981;fill:#0f261e;"></rect><text x="${mx}" y="${my}" style="fill:#6ee7b7;">${escHtml(lbl)}</text>`;
          pillNodes.push(g);
        }
      });
    }

    pillNodes.forEach((g) => svg.appendChild(g));
  }

  function onUmlNodeMouseDown(ev, id) {
    ev.stopPropagation();
    const p = state.project;
    if (ev.target.classList.contains('uml-port')) {
      state.uml.linkMode = true;
      state.uml.linkSourceId = id;
      updateLinkBtn();
      return;
    }

    if (state.uml.linkMode) {
      if (!state.uml.linkSourceId) {
        if (p.scenes[id]) {
          state.uml.linkSourceId = id;
          updateLinkBtn();
        }
        return;
      }
      if (state.uml.linkSourceId !== id && p.scenes[state.uml.linkSourceId]) {
        const src = p.scenes[state.uml.linkSourceId];
        const isEnd = Boolean(p.endings[id]);
        const newOpt = {
          text: [{ default: true, value: isEnd ? 'Risky choice' : `Go to ${id}` }],
          actions: [],
          logic: [isEnd ? { default: true, endingRef: id } : { default: true, next: id }],
        };
        src.options.push(newOpt);
        const oi = src.options.length - 1;
        state.uml.selection = { type: 'edge', sceneId: state.uml.linkSourceId, optIndex: oi, ruleIndex: 0 };
        state.uml.linkSourceId = null;
        updateLinkBtn();
        saveLocal();
        renderUml();
        setStatus(`Created transition from ${state.uml.selection.sceneId} -> ${id}. Link Mode stays active (Esc or L to exit).`, 'ok');
        return;
      }
    }

    state.uml.selection = p.scenes[id] ? { type: 'scene', id } : { type: 'ending', id };
    const pos = p.layout[id] || { x: 80, y: 80 };
    state.uml.dragging = { id, startX: ev.clientX, startY: ev.clientY, origX: pos.x, origY: pos.y };
    renderUml();
  }

  function updateLinkBtn() {
    const btn = document.getElementById('btnCanvasLink');
    if (!state.uml.linkMode) {
      btn.textContent = 'Link Mode (L)';
      btn.classList.remove('active-tool');
    } else if (state.uml.linkSourceId) {
      btn.textContent = `Target for ${state.uml.linkSourceId}...`;
      btn.classList.add('active-tool');
    } else {
      btn.textContent = 'Select Source Scene...';
      btn.classList.add('active-tool');
    }
  }

  // ---------- Tool 2: Docked UML Inspector ----------
  function renderUmlInspector() {
    const titleEl = document.getElementById('umlInspectorTitle');
    const bodyEl = document.getElementById('umlInspectorBody');
    const sel = state.uml.selection;
    const p = state.project;

    if (sel.type === 'edge' && p.scenes[sel.sceneId]) {
      const sc = p.scenes[sel.sceneId];
      const opt = sc.options[sel.optIndex];
      if (opt) {
        titleEl.textContent = `Transition: ${sel.sceneId} [#${sel.optIndex + 1}]`;
        renderEdgeInspector(bodyEl, sel.sceneId, sel.optIndex, sel.ruleIndex || 0);
        return;
      }
    }
    if (sel.type === 'scene' && p.scenes[sel.id]) {
      titleEl.textContent = `Scene: ${sel.id}`;
      renderSceneInspector(bodyEl, sel.id);
      return;
    }
    if (sel.type === 'ending' && p.endings[sel.id]) {
      titleEl.textContent = `Ending: ${sel.id}`;
      renderEndingInspector(bodyEl, sel.id);
      return;
    }
    if (sel.type === 'chapter' && p.chapters[sel.index]) {
      titleEl.textContent = `Chapter: ${p.chapters[sel.index].title}`;
      renderMetaInspector(bodyEl);
      return;
    }
    titleEl.textContent = 'Quest Settings & Variables';
    renderMetaInspector(bodyEl);
  }

  function renderEdgeInspector(ed, sid, oi, ri) {
    const p = state.project;
    const sc = p.scenes[sid];
    const opt = sc.options[oi];
    const btnText = (opt.text && opt.text[0] && opt.text[0].value) || '';
    const sceneIds = Object.keys(p.scenes);
    const endIds = Object.keys(p.endings);

    ed.innerHTML = `
      <div class="card">
        <div class="card-hdr">
          <span>Choice Button</span>
          <div class="row">
            <button id="btnEdgeOpenScene" class="sm" type="button">Open ${escHtml(sid)}</button>
            <button id="btnEdgeDelOpt" class="sm danger" type="button">Delete</button>
          </div>
        </div>
        <label class="field-lbl">Button Label (ReplyKeyboard)</label>
        <input id="edgeOptLabel" type="text" value="${escAttr(btnText)}" placeholder="Choice button text">
      </div>

      <div class="card">
        <div class="card-hdr"><span>Flag Actions (actions)</span><button id="btnEdgeAddAct" class="sm" type="button">+ Action</button></div>
        <div id="edgeActsBox"></div>
      </div>

      <div class="card">
        <div class="card-hdr"><span>Branch Rules (logic)</span><button id="btnEdgeAddRule" class="sm" type="button">+ Rule</button></div>
        <div id="edgeRulesBox" style="display:flex;flex-direction:column;gap:8px;"></div>
      </div>
    `;

    document.getElementById('btnEdgeOpenScene').onclick = () => {
      state.uml.selection = { type: 'scene', id: sid };
      renderUml();
    };
    document.getElementById('btnEdgeDelOpt').onclick = () => {
      sc.options.splice(oi, 1);
      state.uml.selection = { type: 'scene', id: sid };
      saveLocal();
      renderUml();
    };
    document.getElementById('edgeOptLabel').oninput = (e) => {
      if (!opt.text || !opt.text.length) opt.text = [{ default: true, value: '' }];
      opt.text[0].value = e.target.value;
      saveLocal();
      renderUmlCanvas();
    };

    document.getElementById('btnEdgeAddAct').onclick = () => {
      opt.actions = opt.actions || [];
      const v = Object.keys(p.initial_state)[0] || 'flag';
      opt.actions.push(`state['${v}'] = True`);
      saveLocal();
      renderUmlInspector();
    };
    document.getElementById('edgeActsBox').appendChild(
      renderActionsList(opt.actions || (opt.actions = []), `edge_${sid}_${oi}`, () => renderUmlInspector())
    );

    const rulesBox = document.getElementById('edgeRulesBox');
    (opt.logic || []).forEach((rule, li) => {
      const rCard = document.createElement('div');
      rCard.className = 'subcard';
      if (li === ri) rCard.style.borderColor = 'var(--accent)';
      rCard.appendChild(renderConditionControl(rule, `er_${sid}_${oi}_${li}`, () => renderUmlInspector()));

      const isEnd = Boolean(rule.endingRef);
      const row = document.createElement('div');
      row.className = 'row';
      row.innerHTML = `
        <select style="width:115px;">
          <option value="scene" ${!isEnd ? 'selected' : ''}>Scene</option>
          <option value="ending" ${isEnd ? 'selected' : ''}>Ending</option>
        </select>
        <select class="col"></select>
        <button class="sm danger" type="button">&times;</button>
      `;
      const [kindSel, tgtSel, delBtn] = row.children;
      const fill = () => {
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
      fill();
      kindSel.onchange = () => { fill(); saveLocal(); renderUml(); };
      tgtSel.onchange = () => {
        if (kindSel.value === 'ending') rule.endingRef = tgtSel.value;
        else rule.next = tgtSel.value;
        saveLocal();
        renderUmlCanvas();
      };
      delBtn.onclick = () => { opt.logic.splice(li, 1); saveLocal(); renderUml(); };
      rCard.appendChild(row);
      const trInp = document.createElement('input');
      trInp.type = 'text';
      trInp.value = rule.transition_text || '';
      trInp.placeholder = 'Optional transition message (sent before next scene / chapter)';
      trInp.oninput = (e) => {
        const val = e.target.value;
        if (val) rule.transition_text = val; else delete rule.transition_text;
        saveLocal();
      };
      rCard.appendChild(trInp);
      rulesBox.appendChild(rCard);
    });

    document.getElementById('btnEdgeAddRule').onclick = () => {
      opt.logic = opt.logic || [];
      opt.logic.unshift({ condition: `state['${Object.keys(p.initial_state)[0] || 'flag'}'] == True`, next: sceneIds[0] || sid });
      saveLocal();
      renderUml();
    };
  }

  function resolveStickerPreview(ref) {
    const s = String(ref || '').trim();
    if (!s) return '';
    if (s.startsWith('http://') || s.startsWith('https://')) return s;
    return `/api/sticker-preview?ref=${encodeURIComponent(s)}`;
  }

  function canRenderStickerPreview(ref) {
    const s = String(ref || '').trim();
    if (!s) return false;
    const meta = state.stickers.index[s];
    if (meta && meta.has_preview === false) return false;
    if (s.startsWith('http://') || s.startsWith('https://') || s.includes('/') || /\.(webp|png|jpe?g|gif|webm)$/i.test(s)) return true;
    return Boolean(state.stickers.botConfigured) || Boolean(meta && meta.has_preview);
  }

  function buildStickerMediaEl(ref, onFailInfo) {
    const s = String(ref || '').trim();
    const meta = state.stickers.index[s] || {};
    const isVideo = Boolean(meta.isVideo || meta.is_video) || /\.webm(?:$|\?)/i.test(s);
    const el = document.createElement(isVideo ? 'video' : 'img');
    el.src = resolveStickerPreview(s);
    if (isVideo) {
      el.autoplay = true;
      el.loop = true;
      el.muted = true;
      el.playsInline = true;
    } else {
      el.alt = '';
      el.loading = 'lazy';
      el.decoding = 'async';
    }
    el.addEventListener('error', () => {
      if (typeof onFailInfo === 'function') onFailInfo(s);
    });
    return el;
  }

  function mountStickerPreview(boxEl, capEl, ref) {
    if (!boxEl) return;
    const s = String(ref || '').trim();
    boxEl.innerHTML = '';
    boxEl.classList.remove('is-zoomable');
    boxEl.onclick = null;
    if (!s) {
      boxEl.title = '';
      const empty = document.createElement('div');
      empty.className = 'sticker-empty';
      empty.textContent = 'Нет стикера';
      boxEl.appendChild(empty);
      if (capEl) capEl.textContent = 'Выбери из пака, нажми 🎲 или вставь file_id / путь.';
      return;
    }
    const meta = state.stickers.index[s] || {};
    if (!canRenderStickerPreview(s)) {
      boxEl.title = '';
      const empty = document.createElement('div');
      empty.className = 'sticker-empty';
      empty.textContent = meta.preview_reason === 'tgs_only' ? '🎭 .tgs (без миниатюры)' : '🎭 Нужен BOT_TOKEN в .env';
      boxEl.appendChild(empty);
    } else {
      const showFallback = async (failedRef) => {
        boxEl.innerHTML = '';
        boxEl.classList.remove('is-zoomable');
        boxEl.onclick = null;
        const msg = document.createElement('div');
        msg.className = 'sticker-empty';
        msg.textContent = meta.isAnimated ? '🎭 .tgs стикер (нет превью)' : '⏳ Нет превью в кэше';
        try {
          const resp = await fetch(`/api/sticker-preview?ref=${encodeURIComponent(failedRef)}`);
          if (!resp.ok) {
            const err = await resp.json().catch(() => ({}));
            if (err && err.code === 'no_token') msg.textContent = 'Нужен BOT_TOKEN в .env или импорт пака';
            else if (err && err.code === 'tgs_only') msg.textContent = '🎭 .tgs (без миниатюры)';
            else if (err && err.code === 'tg_unreachable') msg.textContent = 'file_id от другого бота / недоступен';
          }
        } catch (_e) { /* keep default message */ }
        boxEl.appendChild(msg);
      };
      boxEl.appendChild(buildStickerMediaEl(s, showFallback));
      boxEl.classList.add('is-zoomable');
      boxEl.title = 'Кликните, чтобы открыть стикер на весь экран';
      boxEl.onclick = () => openStickerLightbox(s);
    }
    if (capEl) {
      const parts = [];
      if (meta.emoji) parts.push(meta.emoji);
      if (meta.packTitle) parts.push(meta.packTitle);
      const shortRef = s.length > 26 ? `${s.slice(0, 12)}…${s.slice(-8)}` : s;
      parts.push(shortRef);
      capEl.textContent = parts.join(' • ');
    }
  }

  function getSelectableStickers(packFilter = 'all') {
    const out = [];
    (state.stickers.packs || []).forEach((pk) => {
      if (packFilter !== 'all' && pk.id !== packFilter) return;
      (pk.stickers || []).forEach((st) => {
        out.push({ ...st, packId: pk.id, packTitle: pk.title, source: pk.source });
      });
    });
    return out;
  }

  function getCyclePool() {
    const primary = (state.stickers.packs || [])
      .filter((pk) => pk.source !== 'quest')
      .flatMap((pk) => (pk.stickers || []).map((st) => ({ ...st, packId: pk.id, packTitle: pk.title })));
    return primary.length ? primary : getSelectableStickers('all');
  }

  async function fetchStickerCatalog(force = false) {
    if (state.stickers.loaded && !force) return;
    try {
      const resp = await fetch('/api/stickers/catalog');
      if (!resp || !resp.ok) return;
      const data = await resp.json();
      state.stickers.loaded = true;
      state.stickers.botConfigured = Boolean(data.bot_configured);
      state.stickers.packs = Array.isArray(data.packs) ? data.packs : [];
      const idx = {};
      state.stickers.packs.forEach((pk) => {
        (pk.stickers || []).forEach((st) => {
          const ref = String(st.ref || st.file_id || '').trim();
          if (ref && (!idx[ref] || idx[ref].source === 'quest')) {
            idx[ref] = { ...st, packId: pk.id, packTitle: pk.title, source: pk.source };
          }
        });
      });
      state.stickers.index = idx;
      if (document.getElementById('stickerModal') && document.getElementById('stickerModal').open) {
        renderStickerModalContents();
      }
      if (state.uml.selection && (state.uml.selection.type === 'ending' || state.uml.selection.type === 'scene')) {
        renderUmlInspector();
      }
      renderUmlCanvas();
    } catch (_e) { /* offline / VM test */ }
  }

  function appendStickerEditorBlock(parentCard, targetObj, targetMeta, inputId, onChanged) {
    const box = document.createElement('div');
    box.className = 'sticker-card-box';
    box.innerHTML = `
      <div class="card-hdr" style="font-size:12px;">
        <span>Sticker</span>
        <div class="row" style="gap:4px;">
          <button class="sm" data-st="prev" type="button" title="Previous sticker in loaded packs">◀</button>
          <button class="sm" data-st="rand" type="button" title="Pick random sticker from loaded packs">🎲</button>
          <button class="sm" data-st="next" type="button" title="Next sticker in loaded packs">▶</button>
          <button class="sm primary" data-st="pick" type="button">Выбрать</button>
          <button class="sm danger" data-st="clear" type="button" title="Clear sticker">&times;</button>
        </div>
      </div>
      <div class="sticker-preview-stage">
        <button type="button" class="sticker-preview-box" data-st="preview"></button>
        <div class="sticker-meta-col">
          <div class="sticker-meta-caption" data-st="caption"></div>
          <input id="${escAttr(inputId)}" type="text" value="${escAttr(targetObj.sticker || '')}" placeholder="file_id, URL, or assets/stickers/...">
        </div>
      </div>
    `;
    const prevEl = box.querySelector('[data-st="preview"]');
    const capEl = box.querySelector('[data-st="caption"]');
    const inpEl = box.querySelector(`#${inputId}`);
    const applyVal = (val) => {
      const clean = String(val || '').trim();
      if (clean) targetObj.sticker = clean; else delete targetObj.sticker;
      if (inpEl) inpEl.value = clean;
      mountStickerPreview(prevEl, capEl, clean);
      saveLocal();
      renderUmlCanvas();
      if (typeof onChanged === 'function') onChanged(clean);
    };

    const cycle = (dir) => {
      const pool = getCyclePool();
      if (!pool.length) {
        openStickerPicker(targetMeta);
        return;
      }
      const curIdx = pool.findIndex((it) => it.ref === (targetObj.sticker || ''));
      let nextIdx;
      if (dir === 0) {
        nextIdx = pool.length === 1 ? 0 : Math.floor(Math.random() * pool.length);
        if (nextIdx === curIdx && pool.length > 1) nextIdx = (nextIdx + 1) % pool.length;
      } else {
        nextIdx = curIdx === -1 ? (dir > 0 ? 0 : pool.length - 1) : (curIdx + dir + pool.length) % pool.length;
      }
      applyVal(pool[nextIdx].ref);
    };

    box.querySelector('[data-st="prev"]').onclick = () => cycle(-1);
    box.querySelector('[data-st="rand"]').onclick = () => cycle(0);
    box.querySelector('[data-st="next"]').onclick = () => cycle(1);
    box.querySelector('[data-st="clear"]').onclick = () => applyVal('');
    box.querySelector('[data-st="pick"]').onclick = () => openStickerPicker(targetMeta);
    inpEl.oninput = (e) => {
      const val = e.target.value.trim();
      if (val) targetObj.sticker = val; else delete targetObj.sticker;
      mountStickerPreview(prevEl, capEl, val);
      saveLocal();
      renderUmlCanvas();
    };

    mountStickerPreview(prevEl, capEl, targetObj.sticker || '');
    parentCard.appendChild(box);
  }

  function renderSceneInspector(ed, sid) {
    const p = state.project;
    const sc = p.scenes[sid];
    const chapOpts = p.chapters.map((c) => `<option value="${escAttr(c.id)}" ${c.scenes.includes(sid) ? 'selected' : ''}>${escHtml(c.title)}</option>`).join('');

    ed.innerHTML = `
      <div class="card" id="scMainCard">
        <div class="card-hdr">
          <span>Scene Properties</span>
          <div class="row">
            <button id="btnScSim" class="sm primary" type="button">Test Here</button>
            <button id="btnScDel" class="sm danger" type="button">Delete</button>
          </div>
        </div>
        <label class="field-lbl">Chapter</label>
        <select id="scChapSel"><option value="">(no chapter)</option>${chapOpts}</select>
        <label class="field-lbl">Image (path, URL, or Telegram file_id)</label>
        <input id="scImgInp" type="text" value="${escAttr(sc.image || '')}" placeholder="e.g. assets/bot_avatar.png or https://...">
        <div id="scImgPrev">${sc.image && resolveMediaSrc(sc.image) ? `<img src="${escAttr(resolveMediaSrc(sc.image))}" style="max-width:100%;max-height:130px;border-radius:8px;margin-top:4px;border:1px solid var(--border);" onerror="this.style.display='none'">` : ''}</div>
        <div class="card-hdr" style="font-size:11.5px;color:var(--muted);margin-top:4px;"><span>Text Variants</span><button id="btnScAddTxt" class="sm" type="button">+ Condition</button></div>
        <div id="scTxtsBox" style="display:flex;flex-direction:column;gap:8px;"></div>
      </div>

      <div class="card">
        <div class="card-hdr"><span>Choices / Outgoing Edges (${(sc.options || []).length})</span><button id="btnScAddOpt" class="sm primary" type="button">+ Choice</button></div>
        <div id="scOptsMini" style="display:flex;flex-direction:column;gap:6px;"></div>
      </div>
    `;

    document.getElementById('scChapSel').onchange = (e) => {
      const chId = e.target.value;
      p.chapters.forEach((c) => { c.scenes = c.scenes.filter((s) => s !== sid); });
      const t = p.chapters.find((c) => c.id === chId);
      if (t) t.scenes.push(sid);
      saveLocal();
      renderUmlCanvas();
    };
    document.getElementById('scImgInp').oninput = (e) => {
      const val = e.target.value.trim();
      if (val) sc.image = val; else delete sc.image;
      const src = resolveMediaSrc(val);
      document.getElementById('scImgPrev').innerHTML = src ? `<img src="${escAttr(src)}" style="max-width:100%;max-height:130px;border-radius:8px;margin-top:4px;border:1px solid var(--border);" onerror="this.style.display='none'">` : '';
      saveLocal();
    };
    document.getElementById('btnScSim').onclick = () => startSimulator(sid);
    document.getElementById('btnScDel').onclick = () => deleteSelectedUmlNode();

    const txtsBox = document.getElementById('scTxtsBox');
    (sc.text || []).forEach((t, ti) => {
      const box = document.createElement('div');
      box.className = 'subcard';
      box.appendChild(renderConditionControl(t, `sc_${sid}_t_${ti}`, () => renderUmlInspector()));
      const ta = document.createElement('textarea');
      ta.rows = 3;
      ta.value = t.value || '';
      ta.oninput = (e) => { t.value = e.target.value; saveLocal(); renderUmlCanvas(); };
      box.appendChild(ta);
      if (sc.text.length > 1) {
        const del = document.createElement('button');
        del.className = 'sm danger';
        del.textContent = 'Remove variant';
        del.onclick = () => { sc.text.splice(ti, 1); saveLocal(); renderUmlInspector(); };
        box.appendChild(del);
      }
      txtsBox.appendChild(box);
    });
    document.getElementById('btnScAddTxt').onclick = () => {
      sc.text.unshift({ condition: `state['${Object.keys(p.initial_state)[0] || 'flag'}'] == True`, value: '' });
      saveLocal();
      renderUmlInspector();
    };

    const optsMini = document.getElementById('scOptsMini');
    (sc.options || []).forEach((opt, oi) => {
      const card = document.createElement('div');
      card.className = 'conn-item out';
      const lbl = (opt.text && opt.text[0] && opt.text[0].value) || `Option ${oi + 1}`;
      const hdr = document.createElement('div');
      hdr.className = 'row';
      hdr.style.justifyContent = 'space-between';
      hdr.innerHTML = `<span class="conn-opt-title col">${oi + 1}. ${escHtml(lbl)}</span><button class="sm" type="button">Edit</button>`;
      hdr.querySelector('button').onclick = () => {
        state.uml.selection = { type: 'edge', sceneId: sid, optIndex: oi, ruleIndex: 0 };
        renderUml();
      };
      card.appendChild(hdr);

      (opt.logic || []).forEach((lb, ri) => {
        const tgt = lb.endingRef || lb.next;
        if (!tgt) return;
        const endObj = p.endings[tgt];
        const scObj = p.scenes[tgt];
        const tgtLbl = (endObj && (endObj.ending_title || tgt)) || (scObj && scObj.ending_title) || tgt;
        const badgeCls = endObj ? (endObj.isVictory ? 'win' : 'end') : (scObj && scObj.is_ending ? (scObj.is_victory !== false ? 'win' : 'end') : '');
        const bRow = document.createElement('div');
        bRow.className = 'conn-branch';
        const condTxt = lb.condition || 'default';
        bRow.innerHTML = `<span class="conn-cond" title="${escAttr(condTxt)}">→ ${escHtml(condTxt)}</span><span class="nav-pill ${badgeCls} conn-jump" title="Jump to ${escAttr(tgt)}">${escHtml(tgtLbl)}</span>`;
        bRow.querySelector('.conn-cond').onclick = () => {
          state.uml.selection = { type: 'edge', sceneId: sid, optIndex: oi, ruleIndex: ri };
          renderUml();
        };
        bRow.querySelector('.conn-jump').onclick = () => focusUmlNode(tgt);
        card.appendChild(bRow);
      });
      optsMini.appendChild(card);
    });
    document.getElementById('btnScAddOpt').onclick = () => {
      sc.options.push({ text: [{ default: true, value: 'New choice' }], actions: [], logic: [{ default: true, next: sid }] });
      state.uml.selection = { type: 'edge', sceneId: sid, optIndex: sc.options.length - 1, ruleIndex: 0 };
      saveLocal();
      renderUml();
    };

    if (sc.is_ending) {
      const mainCard = document.getElementById('scMainCard');
      if (mainCard) {
        appendStickerEditorBlock(mainCard, sc, { type: 'scene', id: sid, label: sc.ending_title || sid }, 'scStickerInp');
      }
    }

    renderIncomingAndFlagConnections(ed, sid);
  }

  function renderIncomingAndFlagConnections(ed, nodeId) {
    const p = state.project;
    const incoming = [];
    Object.entries(p.scenes || {}).forEach(([fromSid, fromSc]) => {
      (fromSc.options || []).forEach((opt, oi) => {
        const optLbl = (opt.text && opt.text[0] && opt.text[0].value) || `Option ${oi + 1}`;
        (opt.logic || []).forEach((lb, ri) => {
          const tgt = lb.endingRef || lb.next;
          if (tgt === nodeId) {
            incoming.push({ fromSid, oi, ri, optLbl, condition: lb.condition || 'default' });
          }
        });
      });
    });

    const infEdges = state.uml.showInfluence ? getFlagInfluenceEdges().filter((inf) => inf.from === nodeId || inf.to === nodeId) : [];

    const inCard = document.createElement('div');
    inCard.className = 'card';
    inCard.innerHTML = `<div class="card-hdr"><span>Incoming Links (${incoming.length})</span></div><div id="inLinksBox" style="display:flex;flex-direction:column;gap:6px;"></div>`;
    const inBox = inCard.querySelector('#inLinksBox');
    if (!incoming.length) {
      inBox.innerHTML = `<div style="font-size:11.5px;color:var(--muted);">No incoming transitions yet.</div>`;
    } else {
      incoming.forEach((item) => {
        const row = document.createElement('div');
        row.className = 'conn-item in';
        row.innerHTML = `
          <div class="row" style="justify-content:space-between;">
            <span class="nav-pill conn-jump" title="Jump to ${escAttr(item.fromSid)}">${escHtml(item.fromSid)}</span>
            <span class="conn-cond" title="${escAttr(item.condition)}">${escHtml(item.condition)}</span>
            <button class="sm" type="button">Edit</button>
          </div>
          <div class="conn-opt-title">← «${escHtml(item.optLbl)}»</div>
        `;
        row.querySelector('.conn-jump').onclick = () => focusUmlNode(item.fromSid);
        row.querySelector('button').onclick = () => {
          state.uml.selection = { type: 'edge', sceneId: item.fromSid, optIndex: item.oi, ruleIndex: item.ri };
          renderUml();
        };
        inBox.appendChild(row);
      });
    }
    ed.appendChild(inCard);

    if (infEdges.length) {
      const fCard = document.createElement('div');
      fCard.className = 'card';
      fCard.innerHTML = `<div class="card-hdr"><span>Flag Influences (${infEdges.length})</span></div><div id="infLinksBox" style="display:flex;flex-direction:column;gap:5px;"></div>`;
      const fBox = fCard.querySelector('#infLinksBox');
      infEdges.slice(0, 24).forEach((inf) => {
        const isWriter = inf.from === nodeId;
        const other = isWriter ? inf.to : inf.from;
        const row = document.createElement('div');
        row.className = 'conn-item inf';
        row.innerHTML = `<div class="row" style="justify-content:space-between;"><span class="conn-cond">${isWriter ? 'sets' : 'reads'} <b>${escHtml(inf.varName)}</b></span><span class="nav-pill win conn-jump">${isWriter ? '→' : '←'} ${escHtml(other)}</span></div>`;
        row.querySelector('.conn-jump').onclick = () => focusUmlNode(other);
        fBox.appendChild(row);
      });
      ed.appendChild(fCard);
    }
  }

  function renderEndingInspector(ed, eid) {
    const end = state.project.endings[eid];
    ed.innerHTML = `
      <div class="card">
        <div class="card-hdr"><span>Ending / Fail Node</span><button id="btnEndDel" class="sm danger" type="button">Delete</button></div>
        <label class="field-lbl">ending_id</label>
        <input id="endIdInp" type="text" value="${escAttr(end.ending_id || eid)}">
        <label class="field-lbl">ending_title (shown in /endings)</label>
        <input id="endTitleInp" type="text" value="${escAttr(end.ending_title || '')}">
        <label class="field-lbl">Ending Text</label>
        <textarea id="endBodyInp" rows="5">${escHtml(end.ending || '')}</textarea>
        <label class="field-lbl">Image (path, URL, or Telegram file_id)</label>
        <input id="endImgInp" type="text" value="${escAttr(end.image || '')}" placeholder="e.g. assets/end.png or https://...">
        <div id="endStickerSlot"></div>
        <label class="row"><input id="endCountInp" type="checkbox" ${end.countable !== false ? 'checked' : ''} style="width:auto;"> Count in /endings</label>
        <label class="row"><input id="endWinInp" type="checkbox" ${end.isVictory ? 'checked' : ''} style="width:auto;"> Victory ending</label>
      </div>
    `;
    document.getElementById('endIdInp').onchange = (e) => { end.ending_id = e.target.value.trim(); saveLocal(); renderUml(); };
    document.getElementById('endTitleInp').oninput = (e) => { end.ending_title = e.target.value; saveLocal(); renderUmlCanvas(); renderUmlNav(); };
    document.getElementById('endBodyInp').oninput = (e) => { end.ending = e.target.value; saveLocal(); renderUmlCanvas(); };
    document.getElementById('endImgInp').oninput = (e) => { end.image = e.target.value.trim(); saveLocal(); };
    document.getElementById('endCountInp').onchange = (e) => { end.countable = e.target.checked; saveLocal(); };
    document.getElementById('endWinInp').onchange = (e) => { end.isVictory = e.target.checked; saveLocal(); renderUml(); };
    document.getElementById('btnEndDel').onclick = () => deleteSelectedUmlNode();
    appendStickerEditorBlock(document.getElementById('endStickerSlot'), end, { type: 'ending', id: eid, label: end.ending_title || eid }, 'endStickerInp');
    renderIncomingAndFlagConnections(ed, eid);
  }

  function renderMetaInspector(ed) {
    const p = state.project;
    ed.innerHTML = `
      <div class="card">
        <div class="card-hdr"><span>Quest Metadata</span></div>
        <label class="field-lbl">File ID (quests/&lt;id&gt;.json)</label>
        <input id="metaId" type="text" value="${escAttr(p.questId)}">
        <label class="field-lbl">Quest Name</label>
        <input id="metaName" type="text" value="${escAttr(p.name)}">
        <label class="field-lbl">Initial Message</label>
        <textarea id="metaInitMsg" rows="3">${escHtml(p.initial_message || '')}</textarea>
      </div>
      <div class="card">
        <div class="card-hdr"><span>Variables (initial_state)</span><button id="btnAddVar" class="sm primary" type="button">+ Var</button></div>
        <div id="varsBox" style="display:flex;flex-direction:column;gap:6px;"></div>
      </div>
      <div class="card">
        <div class="card-hdr"><span>Chapters</span><button id="btnAddChap" class="sm primary" type="button">+ Chapter</button></div>
        <div id="chapsBox" style="display:flex;flex-direction:column;gap:6px;"></div>
      </div>
    `;
    document.getElementById('metaId').oninput = (e) => { p.questId = e.target.value.trim(); saveLocal(); };
    document.getElementById('metaName').oninput = (e) => { p.name = e.target.value; saveLocal(); };
    document.getElementById('metaInitMsg').oninput = (e) => { p.initial_message = e.target.value; saveLocal(); };

    const varsBox = document.getElementById('varsBox');
    Object.entries(p.initial_state || {}).forEach(([k, v]) => {
      const row = document.createElement('div');
      row.className = 'row';
      row.innerHTML = `
        <input type="text" value="${escAttr(k)}" class="col" placeholder="key">
        <select style="width:76px;">
          <option value="bool" ${typeof v === 'boolean' ? 'selected' : ''}>Bool</option>
          <option value="num" ${typeof v === 'number' ? 'selected' : ''}>Num</option>
          <option value="str" ${typeof v === 'string' ? 'selected' : ''}>Str</option>
        </select>
        <input type="text" value="${escAttr(String(v))}" style="width:78px;">
        <button class="sm danger" type="button">&times;</button>
      `;
      const [kInp, tSel, vInp, dBtn] = row.children;
      const sync = () => {
        const nk = kInp.value.trim();
        if (!nk) return;
        if (nk !== k) delete p.initial_state[k];
        if (tSel.value === 'bool') p.initial_state[nk] = vInp.value === 'true' || vInp.value === 'True';
        else if (tSel.value === 'num') p.initial_state[nk] = Number(vInp.value) || 0;
        else p.initial_state[nk] = vInp.value;
        saveLocal();
      };
      kInp.onchange = sync; tSel.onchange = sync; vInp.oninput = sync;
      dBtn.onclick = () => { delete p.initial_state[k]; saveLocal(); renderUmlInspector(); };
      varsBox.appendChild(row);
    });
    document.getElementById('btnAddVar').onclick = () => {
      let idx = 1; while (`flag_${idx}` in p.initial_state) idx++;
      p.initial_state[`flag_${idx}`] = false;
      saveLocal(); renderUmlInspector();
    };

    const chapsBox = document.getElementById('chapsBox');
    const scOpts = Object.keys(p.scenes).map((s) => `<option value="${escAttr(s)}">${escHtml(s)}</option>`).join('');
    p.chapters.forEach((ch, idx) => {
      const row = document.createElement('div');
      row.className = 'subcard';
      row.innerHTML = `
        <div class="row">
          <input type="text" value="${escAttr(ch.title)}" class="col" placeholder="Chapter title">
          <button class="sm danger" type="button">&times;</button>
        </div>
        <div class="row">
          <input type="text" value="${escAttr(ch.id)}" style="width:90px;" placeholder="id">
          <select class="col">${scOpts}</select>
        </div>
      `;
      const [titleInp, delBtn, idInp, startSel] = row.querySelectorAll('input, button, select');
      startSel.value = ch.start_scene || ch.scenes[0] || '';
      titleInp.oninput = () => { ch.title = titleInp.value; saveLocal(); renderUmlCanvas(); };
      idInp.onchange = () => { ch.id = idInp.value.trim() || ch.id; saveLocal(); };
      startSel.onchange = () => { ch.start_scene = startSel.value; saveLocal(); };
      delBtn.onclick = () => { p.chapters.splice(idx, 1); saveLocal(); renderUml(); };
      chapsBox.appendChild(row);
    });
    document.getElementById('btnAddChap').onclick = () => addChapterQuick();
  }

  function renderConditionControl(rule, uniqueKey, onChange) {
    const parsed = parseConditionNoCode(rule.default ? '' : rule.condition);
    const mode = state.uml.pythonModeKeys[uniqueKey] ? 'python' : parsed.kind;
    const varNames = Object.keys(state.project.initial_state || {});

    const wrap = document.createElement('div');
    wrap.style.display = 'flex'; wrap.style.flexDirection = 'column'; wrap.style.gap = '6px';
    wrap.innerHTML = `
      <div class="row" style="justify-content:space-between;">
        <span style="font-size:11px;font-weight:700;color:var(--muted);">Condition</span>
        <div class="pill-toggle">
          <button type="button" data-m="default" class="${mode === 'default' ? 'active' : ''}">Default</button>
          <button type="button" data-m="nocode" class="${mode === 'nocode' ? 'active' : ''}">Builder</button>
          <button type="button" data-m="chance" class="${mode === 'chance' ? 'active' : ''}">Random %</button>
          <button type="button" data-m="python" class="${mode === 'python' ? 'active' : ''}">Python</button>
        </div>
      </div>
      <div class="cond-body"></div>
    `;
    wrap.querySelectorAll('.pill-toggle button').forEach((btn) => {
      btn.onclick = () => {
        const m = btn.dataset.m;
        state.uml.pythonModeKeys[uniqueKey] = m === 'python';
        if (m === 'default') { delete rule.condition; rule.default = true; }
        else if (m === 'chance') { delete rule.default; rule.condition = 'random.random() < 0.50'; }
        else if (m === 'nocode') { delete rule.default; rule.condition = buildConditionPython(varNames[0] || 'flag', '==', 'True'); }
        else { delete rule.default; if (!rule.condition) rule.condition = "state.get('flag') == True"; }
        saveLocal(); onChange();
      };
    });
    const body = wrap.querySelector('.cond-body');
    if (mode === 'chance') {
      const pct = parsed.kind === 'chance' ? parsed.pct : 50;
      body.innerHTML = `<div class="row"><input type="range" min="1" max="99" value="${pct}" class="col"><span style="width:40px;text-align:right;">${pct}%</span></div>`;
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
      const dlId = `dl_${uniqueKey}`;
      body.innerHTML = `
        <div class="row">
          <input list="${dlId}" type="text" value="${escAttr(v)}" class="col" placeholder="var">
          <select style="width:66px;">${['==', '!=', '>=', '<=', '>', '<'].map((o) => `<option value="${o}" ${o === op ? 'selected' : ''}>${o}</option>`).join('')}</select>
          <input type="text" value="${escAttr(val)}" class="col" placeholder="val">
        </div>
        <datalist id="${dlId}">${varNames.map((n) => `<option value="${escAttr(n)}">`).join('')}</datalist>
      `;
      const [vI, opS, valI] = body.querySelectorAll('input, select');
      const upd = () => { rule.condition = buildConditionPython(vI.value, opS.value, valI.value); saveLocal(); };
      vI.oninput = upd; opS.onchange = upd; valI.oninput = upd;
    } else if (mode === 'python') {
      body.innerHTML = `<input class="mono" type="text" value="${escAttr(rule.condition || '')}" placeholder="state['key'] == True">`;
      body.querySelector('input').oninput = (e) => { delete rule.default; rule.condition = e.target.value; saveLocal(); };
    }
    return wrap;
  }

  function renderActionsList(actionsArr, uniquePrefix, onRedraw) {
    const box = document.createElement('div');
    box.style.display = 'flex'; box.style.flexDirection = 'column'; box.style.gap = '6px';
    const varNames = Object.keys(state.project.initial_state || {});
    actionsArr.forEach((act, idx) => {
      const key = `${uniquePrefix}_a_${idx}`;
      const parsed = parseActionNoCode(act);
      const isPy = state.uml.pythonModeKeys[key] || !parsed;
      const row = document.createElement('div');
      row.className = 'row';
      if (isPy) {
        row.innerHTML = `<input class="mono col" type="text" value="${escAttr(act)}"><button class="sm" type="button">UI</button><button class="sm danger" type="button">&times;</button>`;
        row.children[0].oninput = (e) => { actionsArr[idx] = e.target.value; saveLocal(); };
        row.children[1].onclick = () => { state.uml.pythonModeKeys[key] = false; onRedraw(); };
        row.children[2].onclick = () => { actionsArr.splice(idx, 1); saveLocal(); onRedraw(); };
      } else {
        row.innerHTML = `
          <input type="text" value="${escAttr(parsed.varName)}" list="dl_a_${uniquePrefix}" class="col">
          <select style="width:74px;">
            <option value="=" ${parsed.op === '=' ? 'selected' : ''}>=</option>
            <option value="+=" ${parsed.op === '+=' ? 'selected' : ''}>+=</option>
            <option value="-=" ${parsed.op === '-=' ? 'selected' : ''}>-=</option>
            <option value="toggle" ${parsed.op === 'toggle' ? 'selected' : ''}>Toggle</option>
          </select>
          <input type="text" value="${escAttr(parsed.val)}" style="width:70px;" ${parsed.op === 'toggle' ? 'disabled' : ''}>
          <button class="sm" type="button">Py</button>
          <button class="sm danger" type="button">&times;</button>
        `;
        const [vI, oS, valI, pyB, delB] = row.children;
        const upd = () => { valI.disabled = oS.value === 'toggle'; actionsArr[idx] = buildActionPython(vI.value, oS.value, valI.value, state.project.initial_state); saveLocal(); };
        vI.oninput = upd; oS.onchange = upd; valI.oninput = upd;
        pyB.onclick = () => { state.uml.pythonModeKeys[key] = true; onRedraw(); };
        delB.onclick = () => { actionsArr.splice(idx, 1); saveLocal(); onRedraw(); };
      }
      box.appendChild(row);
    });
    const dl = document.createElement('datalist');
    dl.id = `dl_a_${uniquePrefix}`;
    dl.innerHTML = varNames.map((n) => `<option value="${escAttr(n)}">`).join('');
    box.appendChild(dl);
    return box;
  }

  // ---------- Quick Creation / Deletion Helpers (Hotkeys & Toolbar) ----------
  function addSceneQuick() {
    let i = 1; while (state.project.scenes[`scene_${i}`]) i++;
    const id = `scene_${i}`;
    state.project.scenes[id] = { text: [{ default: true, value: 'New scene' }], options: [] };
    if (state.project.chapters[0]) state.project.chapters[0].scenes.push(id);
    state.project.layout[id] = { x: Math.round((260 - state.uml.panX) / state.uml.zoom), y: Math.round((180 - state.uml.panY) / state.uml.zoom) };
    state.uml.selection = { type: 'scene', id };
    saveLocal();
    renderUml();
    setStatus(`Created scene "${id}".`, 'ok');
  }

  function addEndingQuick() {
    let i = 1; while (state.project.endings[`end_${i}`]) i++;
    const id = `end_${i}`;
    state.project.endings[id] = {
      ending_id: id, ending_title: `ENDING ${i}`, ending: `ENDING ${i}\n\nEnding description.`,
      sticker: '', countable: true, isVictory: false,
      chapterId: (state.project.chapters[0] && state.project.chapters[0].id) || '',
    };
    state.project.layout[id] = { x: Math.round((520 - state.uml.panX) / state.uml.zoom), y: Math.round((180 - state.uml.panY) / state.uml.zoom) };
    state.uml.selection = { type: 'ending', id };
    saveLocal();
    renderUml();
    setStatus(`Created ending "${id}".`, 'ok');
  }

  function addChapterQuick() {
    const n = state.project.chapters.length + 1;
    state.project.chapters.push({ id: `ch_${n}`, title: `Chapter ${n}`, start_scene: Object.keys(state.project.scenes)[0] || '', scenes: [] });
    state.uml.selection = { type: 'chapter', index: state.project.chapters.length - 1 };
    saveLocal();
    renderUml();
    setStatus(`Added Chapter ${n}.`, 'ok');
  }

  function deleteSelectedUmlNode() {
    const sel = state.uml.selection;
    const p = state.project;
    if (sel.type === 'scene' && p.scenes[sel.id]) {
      delete p.scenes[sel.id];
      p.chapters.forEach((c) => { c.scenes = c.scenes.filter((s) => s !== sel.id); });
      state.uml.selection = { type: 'meta' };
      saveLocal(); renderUml();
    } else if (sel.type === 'ending' && p.endings[sel.id]) {
      delete p.endings[sel.id];
      state.uml.selection = { type: 'meta' };
      saveLocal(); renderUml();
    } else if (sel.type === 'edge' && p.scenes[sel.sceneId]) {
      p.scenes[sel.sceneId].options.splice(sel.optIndex, 1);
      state.uml.selection = { type: 'scene', id: sel.sceneId };
      saveLocal(); renderUml();
    }
  }

  // ---------- Tool 1: Freeform Human Storyboard & Notes ----------
  function renderBoard() {
    const p = state.project;
    const vp = document.getElementById('boardViewport');
    vp.style.transform = `translate(${state.board.panX}px, ${state.board.panY}px) scale(${state.board.zoom})`;

    const nodesLayer = document.getElementById('boardNodesLayer');
    nodesLayer.innerHTML = '';
    Object.values(p.boardNodes || {}).forEach((bn) => {
      const el = document.createElement('div');
      el.className = `uml-node type-${bn.kind === 'note' ? 'note' : 'beat'} ${state.board.selectedId === bn.id ? 'selected' : ''}`;
      el.dataset.id = bn.id;
      el.style.left = `${bn.x}px`;
      el.style.top = `${bn.y}px`;
      el.innerHTML = `
        <div class="uml-node-hdr">
          <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escHtml(bn.title || bn.id)}</span>
          <span class="nav-pill note">${bn.kind === 'note' ? 'Note' : 'Beat'}</span>
        </div>
        <div class="uml-node-body">${escHtml(bn.body || '(empty)')}</div>
        ${bn.linkedSceneId ? `<div class="uml-node-opts"><div class="uml-opt-chip">Linked UML: ${escHtml(bn.linkedSceneId)}</div></div>` : ''}
        <div class="uml-port" title="Connect storyboard nodes"></div>
      `;
      el.addEventListener('mousedown', (ev) => {
        ev.stopPropagation();
        if (ev.target.classList.contains('uml-port')) {
          state.board.linkMode = true;
          state.board.linkSourceId = bn.id;
          document.getElementById('btnBoardLinkMode').textContent = `Target for ${bn.title}...`;
          return;
        }
        if (state.board.linkMode) {
          if (!state.board.linkSourceId) {
            state.board.linkSourceId = bn.id;
            document.getElementById('btnBoardLinkMode').textContent = `Target for ${bn.title}...`;
            return;
          }
          if (state.board.linkSourceId !== bn.id) {
            p.boardEdges.push({ from: state.board.linkSourceId, to: bn.id, label: 'path' });
            state.board.linkSourceId = null;
            document.getElementById('btnBoardLinkMode').textContent = 'Select Source...';
            saveLocal(); renderBoard();
            return;
          }
        }
        state.board.selectedId = bn.id;
        state.board.dragging = { id: bn.id, startX: ev.clientX, startY: ev.clientY, origX: bn.x, origY: bn.y };
        renderBoard();
      });
      nodesLayer.appendChild(el);
    });

    renderBoardEdges();
    renderBoardInspector();
  }

  function renderBoardEdges() {
    const svg = document.getElementById('boardSvg');
    const p = state.project;
    svg.innerHTML = `<defs><marker id="bArr" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 1 L 10 5 L 0 9 z" fill="#f59e0b"/></marker></defs>`;
    (p.boardEdges || []).forEach((e, idx) => {
      const a = p.boardNodes[e.from];
      const b = p.boardNodes[e.to];
      if (!a || !b) return;
      const x1 = a.x + 230, y1 = a.y + 48, x2 = b.x, y2 = b.y + 48;
      const dx = Math.max(40, Math.abs(x2 - x1) * 0.4);
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`);
      path.setAttribute('class', 'uml-edge sketch');
      path.setAttribute('marker-end', 'url(#bArr)');
      path.style.pointerEvents = 'stroke';
      path.style.cursor = 'pointer';
      path.onclick = () => { p.boardEdges.splice(idx, 1); saveLocal(); renderBoard(); };
      svg.appendChild(path);
    });
  }

  function renderBoardInspector() {
    const box = document.getElementById('boardInspector');
    const bn = state.project.boardNodes[state.board.selectedId];
    if (!bn) {
      box.innerHTML = `<div style="color:var(--muted)">Select a Story Beat or Sticky Note, or click <strong>Pull UML Snapshot</strong> to annotate your UML scenes without cluttering the engine JSON.</div>`;
      return;
    }
    const scOpts = Object.keys(state.project.scenes).map((s) => `<option value="${escAttr(s)}" ${bn.linkedSceneId === s ? 'selected' : ''}>${escHtml(s)}</option>`).join('');
    box.innerHTML = `
      <div class="card">
        <div class="card-hdr"><span>${bn.kind === 'note' ? 'Sticky Note' : 'Story Beat'}</span><button id="btnBoardDel" class="sm danger" type="button">Delete</button></div>
        <label class="field-lbl">Title</label>
        <input id="bnTitle" type="text" value="${escAttr(bn.title || '')}">
        <label class="field-lbl">Human Notes / Rough Script</label>
        <textarea id="bnBody" rows="5">${escHtml(bn.body || '')}</textarea>
        <label class="field-lbl">Linked UML Scene (optional)</label>
        <select id="bnLinkScene"><option value="">(none)</option>${scOpts}</select>
        <div class="row" style="margin-top:4px;">
          <button id="btnPromoteBeat" class="sm primary col" type="button">Promote to UML Scene &rarr;</button>
          ${bn.linkedSceneId ? `<button id="btnJumpUmlScene" class="sm" type="button">Open in UML</button>` : ''}
        </div>
      </div>
    `;
    document.getElementById('bnTitle').oninput = (e) => { bn.title = e.target.value; saveLocal(); renderBoard(); };
    document.getElementById('bnBody').oninput = (e) => { bn.body = e.target.value; saveLocal(); renderBoard(); };
    document.getElementById('bnLinkScene').onchange = (e) => { bn.linkedSceneId = e.target.value; saveLocal(); renderBoard(); };
    document.getElementById('btnBoardDel').onclick = () => {
      delete state.project.boardNodes[bn.id];
      state.board.selectedId = null;
      saveLocal(); renderBoard();
    };
    document.getElementById('btnPromoteBeat').onclick = () => {
      const sid = (bn.linkedSceneId && state.project.scenes[bn.linkedSceneId])
        ? bn.linkedSceneId
        : bn.id.replace(/[^a-zA-Z0-9_-]/g, '_');
      if (!state.project.scenes[sid]) {
        state.project.scenes[sid] = { text: [{ default: true, value: bn.body || bn.title }], options: [] };
        if (state.project.chapters[0]) state.project.chapters[0].scenes.push(sid);
        state.project.layout[sid] = { x: bn.x, y: bn.y };
        bn.linkedSceneId = sid;
      }
      saveLocal();
      state.uml.selection = { type: 'scene', id: sid };
      switchMode('uml');
      setStatus(`Promoted "${bn.title}" to UML Scene "${sid}".`, 'ok');
    };
    const jump = document.getElementById('btnJumpUmlScene');
    if (jump) {
      jump.onclick = () => {
        state.uml.selection = { type: 'scene', id: bn.linkedSceneId };
        switchMode('uml');
      };
    }
  }

  // ---------- Simulator ----------
  async function startSimulator(startScene = null) {
    document.getElementById('simDrawer').classList.add('open');
    const compiled = compileToEngineJson(state.project);
    try {
      const resp = await fetch('/api/sim/start', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ data: compiled, start_scene: startScene }),
      });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error || 'Failed to start simulator');
      state.sim.sessionId = data.session_id;
      renderSimDrawer(data);
    } catch (err) {
      document.getElementById('simBody').innerHTML = `<div class="sim-bubble ending">${escHtml(err.message)}</div>`;
    }
  }

  async function simChoose(sceneId, optionIndex) {
    const resp = await fetch('/api/sim/choose', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ session_id: state.sim.sessionId, scene_id: sceneId, option_index: optionIndex }),
    });
    renderSimDrawer(await resp.json());
  }

  async function simRollback(target) {
    const resp = await fetch('/api/sim/rollback', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ session_id: state.sim.sessionId, target }),
    });
    renderSimDrawer(await resp.json());
  }

  function resolveMediaSrc(ref) {
    const s = String(ref || '').trim();
    if (!s) return '';
    if (s.startsWith('http://') || s.startsWith('https://')) return s;
    if (s.includes('/') || /\.(png|jpe?g|gif|webp)$/i.test(s)) return `/api/media?path=${encodeURIComponent(s)}`;
    return '';
  }

  function renderSimDrawer(data) {
    const body = document.getElementById('simBody');
    const v = data.view;
    let html = '';
    if (data.ending_text) {
      const endImg = resolveMediaSrc(data.image);
      if (endImg) html += `<img src="${escAttr(endImg)}" style="max-width:100%;border-radius:8px;border:1px solid var(--border);" onerror="this.style.display='none'">`;
      html += `<div class="sim-bubble ending"><strong>${escHtml(data.ending_id || 'Ending')}</strong>\n\n${escHtml(data.ending_text)}${data.sticker ? '<button type="button" id="simStickerPreview" class="sticker-preview-box" style="margin-top:8px;"></button>' : ''}</div>`;
    }
    html += `<div style="font-size:11.5px;color:var(--muted)">Scene: <b>${escHtml(v.scene_id)}</b> | Chapter: ${escHtml(v.chapter_title)} | Endings: ${v.unlocked_endings}/${v.total_endings}</div>`;
    if (!data.ending_text && data.sticker) {
      html += `<button type="button" id="simSceneStickerPreview" class="sticker-preview-box" style="margin-top:4px;"></button>`;
    }
    const scImg = resolveMediaSrc(v.image);
    if (scImg) html += `<img src="${escAttr(scImg)}" style="max-width:100%;border-radius:8px;border:1px solid var(--border);" onerror="this.style.display='none'">`;
    html += `<div class="sim-bubble">${escHtml(v.text)}</div><div class="sim-opts">`;
    (v.options || []).forEach((o) => { html += `<button class="sim-opt-btn" data-opt="${o.index}" type="button">${escHtml(o.label)}</button>`; });
    if (v.can_return_to_fail) html += `<button id="btnSimRbFail" class="sim-opt-btn" type="button">Return to fail spot</button>`;
    html += `</div><div class="sim-state-box">state = ${escHtml(JSON.stringify(data.state || {}, null, 2))}</div>`;
    body.innerHTML = html;
    if (data.ending_text && data.sticker) {
      mountStickerPreview(document.getElementById('simStickerPreview'), null, data.sticker);
    } else if (!data.ending_text && data.sticker) {
      mountStickerPreview(document.getElementById('simSceneStickerPreview'), null, data.sticker);
    }
    body.querySelectorAll('[data-opt]').forEach((btn) => { btn.onclick = () => simChoose(v.scene_id, Number(btn.dataset.opt)); });
    const rb = document.getElementById('btnSimRbFail');
    if (rb) rb.onclick = () => simRollback('fail');
  }

  // ---------- Server I/O, Validation & UML Import/Export ----------
  async function refreshQuestsDropdown(autoSync = false) {
    const sel = document.getElementById('questSelect');
    try {
      const resp = await fetch('/api/quests');
      const data = await resp.json();
      const list = data.quests || [];
      sel.innerHTML = '';
      list.forEach((q) => {
        const opt = document.createElement('option');
        opt.value = q.id;
        opt.textContent = q.is_example ? q.name : `${q.id} (${q.scenes_count || 0} scenes, ${q.endings_count || 0} end.)`;
        sel.appendChild(opt);
      });
      const curId = state.project.questId;
      const hasCur = list.some((q) => q.id === curId);
      if (hasCur) sel.value = curId;

      if (autoSync && list.length) {
        const preferred = list.find((q) => !q.is_example) || list[0];
        const targetId = hasCur ? curId : (preferred && preferred.id);
        const srvInfo = list.find((q) => q.id === targetId);
        const localCount = Object.keys(state.project.scenes || {}).length;
        const localEndings = Object.keys(state.project.endings || {}).length + Object.values(state.project.scenes || {}).filter((s) => s.is_ending).length;
        const diskDiffers = srvInfo && !srvInfo.is_example && ((srvInfo.scenes_count && srvInfo.scenes_count !== localCount) || (srvInfo.endings_count && srvInfo.endings_count !== localEndings));
        if (targetId && (!state.dirty || curId === 'my_quest' || diskDiffers)) {
          sel.value = targetId;
          await loadQuestFromDisk(targetId);
        }
      }
    } catch (_e) { sel.innerHTML = '<option value="">Offline mode</option>'; }
  }

  async function loadQuestFromDisk(qid) {
    if (!qid) return;
    const resp = await fetch(`/api/quest/${encodeURIComponent(qid)}`);
    const payload = await resp.json();
    if (!resp.ok) { setStatus(payload.error || 'Failed to load quest', 'err'); return; }
    state.project = importQuestJson(qid, payload.data);
    state.uml.selection = { type: 'meta' };
    state.uml.panX = 40;
    state.uml.panY = 50;
    state.uml.zoom = 1;
    const sel = document.getElementById('questSelect');
    if (sel) sel.value = qid;
    saveLocal(false);
    if (state.mode === 'board') renderBoard(); else renderUml();
    setStatus(`Loaded quest "${state.project.name}" (${Object.keys(state.project.scenes).length} scenes, ${Object.keys(state.project.endings).length} inline fails).`, 'ok');
  }

  async function saveQuestToDisk() {
    const qid = state.project.questId || 'quest';
    const compiled = compileToEngineJson(state.project);
    const resp = await fetch(`/api/quest/${encodeURIComponent(qid)}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ data: compiled }),
    });
    const payload = await resp.json();
    if (!resp.ok) { setStatus(payload.error || 'Save failed', 'err'); return; }
    saveLocal(false);
    await refreshQuestsDropdown(false);
    const d = payload.validation;
    setStatus(`Saved to ${payload.saved} (endings: ${d.endings_count}, errors: ${d.errors.length})`, d.ok ? 'ok' : 'warn');
  }

  async function validateCurrent() {
    const resp = await fetch('/api/validate', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ data: compileToEngineJson(state.project) }),
    });
    const d = await resp.json();
    if (d.errors.length) setStatus(`Errors (${d.errors.length}): ${d.errors[0]}`, 'err');
    else if (d.warnings.length) setStatus(`OK with warnings (${d.warnings.length}): ${d.warnings[0]}`, 'warn');
    else setStatus(`Validation passed: ${d.scenes_count} scenes, ${d.endings_count} endings, ${d.chapters_count} chapters.`, 'ok');
  }

  function escHtml(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
  function escAttr(s) { return escHtml(s).replace(/"/g, '&quot;'); }
  function downloadTextFile(filename, content, mime = 'text/plain;charset=utf-8') {
    const blob = new Blob([content], { type: mime });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  function exportUmlHtml() {
    const p = state.project;
    autoLayoutProject(p);
    const edges = getAllUmlEdges();
    const safeJson = JSON.stringify({ studioFormat: 'tg-quest-studio', version: 2, project: p }).replace(/<\/script/gi, '<\\/script');

    const chapHtml = p.chapters.map((ch) => {
      const ids = [...ch.scenes, ...Object.keys(p.endings).filter((e) => p.endings[e].chapterId === ch.id)].filter((id) => p.layout[id]);
      if (!ids.length) return '';
      let minX = Infinity, minY = Infinity, mx = -Infinity, my = -Infinity;
      ids.forEach((id) => { const pos = p.layout[id]; minX = Math.min(minX, pos.x); minY = Math.min(minY, pos.y); mx = Math.max(mx, pos.x + 245); my = Math.max(my, pos.y + 135); });
      return `<div class="pkg" style="left:${minX - 22}px;top:${minY - 36}px;width:${mx - minX + 44}px;height:${my - minY + 58}px;"><div class="pkg-hdr">${escHtml(ch.title)}</div></div>`;
    }).join('');

    const edgesSvg = edges.map((e) => {
      const a = p.layout[e.from], b = p.layout[e.to];
      if (!a || !b) return '';
      const x1 = a.x + 245, y1 = a.y + 52 + (e.optIndex % 3) * 14, x2 = b.x, y2 = b.y + 52;
      const dx = Math.max(55, Math.abs(x2 - x1) * 0.45);
      const cls = e.isVictory ? 'win' : e.isEnding ? 'end' : '';
      return `<path class="edge ${cls}" d="M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}" marker-end="url(#arr)"/>`;
    }).join('');

    const nodesHtml = [
      ...Object.entries(p.scenes).map(([sid, sc]) => {
        const pos = p.layout[sid] || { x: 60, y: 60 };
        const txt = (sc.text && sc.text[0] && sc.text[0].value) || '';
        const opts = (sc.options || []).slice(0, 4).map((o, i) => `<div class="opt">${escHtml((o.text && o.text[0] && o.text[0].value) || `Option ${i + 1}`)}</div>`).join('');
        return `<div class="node scene" style="left:${pos.x}px;top:${pos.y}px;"><div class="hdr"><span>${escHtml(sid)}</span><span class="pill">Scene</span></div><div class="body">${escHtml(txt)}</div>${opts ? `<div class="opts">${opts}</div>` : ''}</div>`;
      }),
      ...Object.entries(p.endings).map(([eid, e]) => {
        const pos = p.layout[eid] || { x: 60, y: 60 };
        return `<div class="node ${e.isVictory ? 'win' : 'end'}" style="left:${pos.x}px;top:${pos.y}px;"><div class="hdr"><span>${escHtml(e.ending_title || eid)}</span><span class="pill">${e.isVictory ? 'Victory' : 'Fail'}</span></div><div class="body">${escHtml(e.ending || '')}</div></div>`;
      }),
    ].join('');

    const html = `<!doctype html>
<html lang="en"><head><meta charset="UTF-8"><title>${escHtml(p.name || 'Quest UML')}</title>
<style>
  *{box-sizing:border-box} html,body{margin:0;height:100%;background:#0f141b;color:#e6edf5;font-family:Inter,system-ui,sans-serif;overflow:hidden}
  .bar{height:44px;background:#161d26;border-bottom:1px solid #2c3a4c;display:flex;align-items:center;justify-content:space-between;padding:0 16px;font-size:13px}
  .wrap{position:relative;height:calc(100vh - 44px);overflow:hidden;background-image:radial-gradient(circle,#243040 1px,transparent 1px);background-size:24px 24px;cursor:grab}
  .vp{position:absolute;inset:0;transform-origin:0 0}
  svg{position:absolute;inset:0;width:8000px;height:8000px;overflow:visible;pointer-events:none}
  .edge{fill:none;stroke:#4b617d;stroke-width:2} .edge.end{stroke:#be3b57;stroke-dasharray:5 4} .edge.win{stroke:#10b981}
  .pkg{position:absolute;border:1.5px dashed rgba(139,92,246,.45);background:rgba(139,92,246,.04);border-radius:12px}
  .pkg-hdr{padding:5px 10px;font-size:11px;font-weight:700;color:#c4b5fd;text-transform:uppercase}
  .node{position:absolute;width:245px;background:#161d26;border:1.5px solid #2c3a4c;border-radius:10px;box-shadow:0 8px 24px rgba(0,0,0,.35)}
  .node.scene{border-top:3px solid #38bdf8} .node.end{border-top:3px solid #f43f5e;background:#1d1620} .node.win{border-top:3px solid #10b981;background:#13211d}
  .hdr{padding:7px 10px;border-bottom:1px solid #2c3a4c;display:flex;justify-content:space-between;font-weight:700;font-size:12px}
  .pill{font-size:10px;padding:1px 6px;border-radius:99px;background:#243040;color:#93a4b8}
  .body{padding:7px 10px;font-size:11.5px;color:#93a4b8;max-height:64px;overflow:hidden}
  .opts{padding:4px 8px 7px;display:flex;flex-direction:column;gap:3px;border-top:1px solid rgba(255,255,255,.05)}
  .opt{font-size:11px;padding:3px 6px;border-radius:5px;background:#1c2531;border:1px solid #2c3a4c;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
</style></head>
<body>
<div class="bar"><strong>${escHtml(p.name || 'Quest UML')}</strong><span>Drag to pan &middot; Scroll to zoom &middot; Re-importable into Quest Studio</span></div>
<div class="wrap" id="w"><div class="vp" id="v">${chapHtml}<svg><defs><marker id="arr" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 1 L 10 5 L 0 9 z" fill="#64748b"/></marker></defs>${edgesSvg}</svg>${nodesHtml}</div></div>
<script id="quest-uml-data" type="application/json">${safeJson}</script>
<script>
let px=40,py=40,z=1,drag=null;const w=document.getElementById('w'),v=document.getElementById('v');
const apply=()=>v.style.transform='translate('+px+'px,'+py+'px) scale('+z+')';apply();
w.onmousedown=e=>{drag={x:e.clientX,y:e.clientY,px,py};};
window.onmousemove=e=>{if(!drag)return;px=drag.px+(e.clientX-drag.x);py=drag.py+(e.clientY-drag.y);apply();};
window.onmouseup=()=>{drag=null;};
w.onwheel=e=>{e.preventDefault();z=Math.max(.3,Math.min(2,z*(e.deltaY<0?1.08:.92)));apply();};
</script></body></html>`;

    downloadTextFile(`${p.questId || 'quest'}_uml.html`, html, 'text/html;charset=utf-8');
    setStatus('Interactive UML diagram exported to HTML.', 'ok');
  }

  function importUmlHtml(htmlText, baseName) {
    const doc = new DOMParser().parseFromString(htmlText, 'text/html');
    const embedded = doc.getElementById('quest-uml-data');
    if (embedded && embedded.textContent) {
      const parsed = JSON.parse(embedded.textContent);
      if (parsed && parsed.project) return parsed.project;
      if (parsed && parsed.scenes) return importQuestJson(baseName, parsed);
    }
    const proj = createBlankProject();
    proj.questId = baseName.replace(/[^a-zA-Z0-9_-]/g, '_') || 'imported_html_uml';
    proj.name = doc.title || baseName || 'Imported HTML UML';
    proj.chapters = [{ id: 'ch_1', title: 'Chapter 1', start_scene: '', scenes: [] }];
    proj.scenes = {}; proj.endings = {}; proj.layout = {};
    doc.querySelectorAll('.node, .uml-node, [data-scene-id]').forEach((el, idx) => {
      const id = el.dataset.sceneId || el.dataset.id || `scene_${idx + 1}`;
      const body = (el.querySelector('.body, .uml-node-body') && el.querySelector('.body, .uml-node-body').textContent) || id;
      proj.scenes[id] = { text: [{ default: true, value: body.trim() }], options: [] };
      if (!proj.chapters[0].start_scene) proj.chapters[0].start_scene = id;
      proj.chapters[0].scenes.push(id);
      proj.layout[id] = { x: parseInt(el.style.left, 10) || 60 + (idx % 4) * 280, y: parseInt(el.style.top, 10) || 60 + Math.floor(idx / 4) * 190 };
    });
    if (!Object.keys(proj.scenes).length) proj.scenes.start = { text: [{ default: true, value: 'Imported HTML' }], options: [] };
    autoLayoutProject(proj);
    return proj;
  }

  function exportUmlSvg() {
    const p = state.project;
    autoLayoutProject(p);
    const edges = getAllUmlEdges();
    let maxX = 800, maxY = 600;
    Object.values(p.layout).forEach((pos) => { maxX = Math.max(maxX, pos.x + 300); maxY = Math.max(maxY, pos.y + 200); });
    const parts = [
      `<svg xmlns="http://www.w3.org/2000/svg" width="${maxX}" height="${maxY}" viewBox="0 0 ${maxX} ${maxY}">`,
      `<rect width="100%" height="100%" fill="#0f141b"/>`,
      `<defs><marker id="arr" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 1 L 10 5 L 0 9 z" fill="#64748b"/></marker></defs>`,
    ];
    p.chapters.forEach((ch) => {
      const ids = [...ch.scenes, ...Object.keys(p.endings).filter((e) => p.endings[e].chapterId === ch.id)].filter((id) => p.layout[id]);
      if (!ids.length) return;
      let minX = Infinity, minY = Infinity, mx = -Infinity, my = -Infinity;
      ids.forEach((id) => { const pos = p.layout[id]; minX = Math.min(minX, pos.x); minY = Math.min(minY, pos.y); mx = Math.max(mx, pos.x + 245); my = Math.max(my, pos.y + 135); });
      parts.push(`<rect x="${minX - 22}" y="${minY - 36}" width="${mx - minX + 44}" height="${my - minY + 58}" rx="12" fill="rgba(139,92,246,0.05)" stroke="rgba(139,92,246,0.5)" stroke-dasharray="6 4"/>`);
      parts.push(`<text x="${minX - 10}" y="${minY - 15}" fill="#c4b5fd" font-family="sans-serif" font-size="12" font-weight="700">${escHtml(ch.title)}</text>`);
    });
    edges.forEach((e) => {
      const a = p.layout[e.from], b = p.layout[e.to];
      if (!a || !b) return;
      const x1 = a.x + 245, y1 = a.y + 52, x2 = b.x, y2 = b.y + 52;
      const dx = Math.max(55, Math.abs(x2 - x1) * 0.45);
      parts.push(`<path d="M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}" fill="none" stroke="${e.isVictory ? '#10b981' : e.isEnding ? '#be3b57' : '#4b617d'}" stroke-width="2" ${e.isEnding && !e.isVictory ? 'stroke-dasharray="5 4"' : ''} marker-end="url(#arr)"/>`);
    });
    Object.entries(p.scenes).forEach(([sid, sc]) => {
      const pos = p.layout[sid] || { x: 60, y: 60 };
      const txt = (sc.text && sc.text[0] && sc.text[0].value) || '';
      parts.push(`<g transform="translate(${pos.x},${pos.y})"><rect width="245" height="110" rx="10" fill="#161d26" stroke="#2c3a4c"/><rect width="245" height="4" rx="2" fill="#38bdf8"/><text x="10" y="24" fill="#e6edf5" font-family="sans-serif" font-size="12" font-weight="700">${escHtml(sid)}</text><text x="10" y="48" fill="#93a4b8" font-family="sans-serif" font-size="11">${escHtml(txt.slice(0, 34))}</text></g>`);
    });
    Object.entries(p.endings).forEach(([eid, e]) => {
      const pos = p.layout[eid] || { x: 60, y: 60 };
      parts.push(`<g transform="translate(${pos.x},${pos.y})"><rect width="245" height="106" rx="10" fill="${e.isVictory ? '#13211d' : '#1d1620'}" stroke="#2c3a4c"/><rect width="245" height="4" rx="2" fill="${e.isVictory ? '#10b981' : '#f43f5e'}"/><text x="10" y="24" fill="#e6edf5" font-family="sans-serif" font-size="12" font-weight="700">${escHtml((e.ending_title || eid).slice(0, 28))}</text><text x="10" y="48" fill="#93a4b8" font-family="sans-serif" font-size="11">${escHtml((e.ending || '').slice(0, 34))}</text></g>`);
    });
    parts.push('</svg>');
    downloadTextFile(`${p.questId || 'quest'}_uml.svg`, parts.join('\n'), 'image/svg+xml;charset=utf-8');
    setStatus('UML diagram exported to SVG.', 'ok');
  }

  function exportUmlMermaid() {
    const p = state.project;
    const lines = ['flowchart LR'];
    const safeId = (id) => String(id).replace(/[^a-zA-Z0-9_]/g, '_');
    const escMmd = (s) => String(s || '').replace(/"/g, "'").replace(/\n+/g, ' ').slice(0, 60);
    const assigned = new Set();
    p.chapters.forEach((ch, idx) => {
      lines.push(`  subgraph ${safeId(ch.id || `ch_${idx}`)}["${escMmd(ch.title)}"]`);
      (ch.scenes || []).forEach((sid) => { if (p.scenes[sid]) { assigned.add(sid); lines.push(`    ${safeId(sid)}["${escMmd(sid)}"]`); } });
      Object.entries(p.endings).forEach(([eid, e]) => { if (e.chapterId === ch.id) { assigned.add(eid); lines.push(`    ${safeId(eid)}(["${escMmd(e.ending_title || eid)}"])`); } });
      lines.push('  end');
    });
    Object.keys(p.scenes).forEach((sid) => { if (!assigned.has(sid)) lines.push(`  ${safeId(sid)}["${escMmd(sid)}"]`); });
    Object.entries(p.endings).forEach(([eid, e]) => { if (!assigned.has(eid)) lines.push(`  ${safeId(eid)}(["${escMmd(e.ending_title || eid)}"])`); });
    getAllUmlEdges().forEach((e) => { lines.push(`  ${safeId(e.from)} ${e.isEnding ? '-.->' : '-->'}|"${escMmd(e.label)}"| ${safeId(e.to)}`); });
    downloadTextFile(`${p.questId || 'quest'}.mmd`, lines.join('\n'));
    setStatus('UML diagram exported to Mermaid (.mmd).', 'ok');
  }

  function exportUmlPlantUml() {
    const p = state.project;
    const lines = ['@startuml', `title ${p.name || p.questId || 'Quest UML'}`];
    const safeId = (id) => String(id).replace(/[^a-zA-Z0-9_]/g, '_');
    const escPuml = (s) => String(s || '').replace(/"/g, "'").replace(/\n+/g, ' ').slice(0, 60);
    const assigned = new Set();
    p.chapters.forEach((ch) => {
      lines.push(`package "${escPuml(ch.title)}" {`);
      (ch.scenes || []).forEach((sid) => { if (p.scenes[sid]) { assigned.add(sid); lines.push(`  state "${escPuml(sid)}" as ${safeId(sid)}`); } });
      Object.entries(p.endings).forEach(([eid, e]) => { if (e.chapterId === ch.id) { assigned.add(eid); lines.push(`  state "${escPuml(e.ending_title || eid)}" as ${safeId(eid)} #${e.isVictory ? '10b981' : 'f43f5e'}`); } });
      lines.push('}');
    });
    Object.keys(p.scenes).forEach((sid) => { if (!assigned.has(sid)) lines.push(`state "${escPuml(sid)}" as ${safeId(sid)}`); });
    Object.entries(p.endings).forEach(([eid, e]) => { if (!assigned.has(eid)) lines.push(`state "${escPuml(e.ending_title || eid)}" as ${safeId(eid)} #${e.isVictory ? '10b981' : 'f43f5e'}`); });
    getAllUmlEdges().forEach((e) => { lines.push(`${safeId(e.from)} --> ${safeId(e.to)} : ${escPuml(e.label)}`); });
    lines.push('@enduml');
    downloadTextFile(`${p.questId || 'quest'}.puml`, lines.join('\n'));
    setStatus('UML diagram exported to PlantUML (.puml).', 'ok');
  }

  function exportStudioProject() {
    downloadTextFile(`${state.project.questId || 'quest'}.studio.json`, JSON.stringify({ studioFormat: 'tg-quest-studio', version: 2, project: state.project }, null, 2), 'application/json;charset=utf-8');
    setStatus('Studio project (.studio.json) exported.', 'ok');
  }

  function importUmlText(rawText, baseName) {
    const proj = createBlankProject();
    proj.questId = baseName.replace(/[^a-zA-Z0-9_-]/g, '_') || 'imported_uml';
    proj.name = baseName || 'Imported UML';
    proj.chapters = []; proj.scenes = {}; proj.endings = {}; proj.layout = {};
    let curChap = { id: 'ch_1', title: 'Chapter 1', start_scene: '', scenes: [] };
    const ensureScene = (id, label = '') => {
      const clean = id.replace(/[^a-zA-Z0-9_-]/g, '_');
      if (!proj.scenes[clean] && !proj.endings[clean]) {
        proj.scenes[clean] = { text: [{ default: true, value: label || clean }], options: [] };
        if (!curChap.start_scene) curChap.start_scene = clean;
        if (!curChap.scenes.includes(clean)) curChap.scenes.push(clean);
      }
      return clean;
    };
    String(rawText || '').split(/\r?\n/).forEach((rawLine) => {
      const line = rawLine.trim();
      if (!line || line.startsWith('%%') || line.startsWith("'")) return;
      const mSub = line.match(/^subgraph\s+([a-zA-Z0-9_-]+)(?:\["(.+?)"\])?/);
      const mPkg = line.match(/^package\s+"(.+?)"\s*\{?$/);
      if (mSub || mPkg) {
        if (curChap.scenes.length) proj.chapters.push(curChap);
        curChap = { id: mSub ? mSub[1] : `ch_${proj.chapters.length + 1}`, title: mSub ? (mSub[2] || mSub[1]) : mPkg[1], start_scene: '', scenes: [] };
        return;
      }
      if (line === 'end' || line === '}') {
        if (curChap.scenes.length) { proj.chapters.push(curChap); curChap = { id: `ch_${proj.chapters.length + 1}`, title: `Chapter ${proj.chapters.length + 1}`, start_scene: '', scenes: [] }; }
        return;
      }
      const mEndMmd = line.match(/^([a-zA-Z0-9_-]+)\(\["(.+?)"\]\)$/);
      if (mEndMmd) { proj.endings[mEndMmd[1]] = { ending_id: mEndMmd[1], ending_title: mEndMmd[2], ending: mEndMmd[2], sticker: '', countable: true, isVictory: false, chapterId: curChap.id }; return; }
      const mStatePuml = line.match(/^state\s+"(.+?)"\s+as\s+([a-zA-Z0-9_-]+)(?:\s+#([0-9a-fA-F]+))?/);
      if (mStatePuml) {
        if (mStatePuml[3]) proj.endings[mStatePuml[2]] = { ending_id: mStatePuml[2], ending_title: mStatePuml[1], ending: mStatePuml[1], sticker: '', countable: true, isVictory: mStatePuml[3].toLowerCase() === '10b981', chapterId: curChap.id };
        else ensureScene(mStatePuml[2], mStatePuml[1]);
        return;
      }
      const mEdgeMmd = line.match(/^([a-zA-Z0-9_-]+)(?:\[.*?\])?\s*(?:-->|-\.->)(?:\|"([^"]*)"\||\|([^|]*)\|)?\s*([a-zA-Z0-9_-]+)/);
      if (mEdgeMmd) {
        const from = ensureScene(mEdgeMmd[1]), to = ensureScene(mEdgeMmd[4]), lbl = mEdgeMmd[2] || mEdgeMmd[3] || 'Continue';
        proj.scenes[from].options.push({ text: [{ default: true, value: lbl }], actions: [], logic: [proj.endings[to] ? { default: true, endingRef: to } : { default: true, next: to }] });
        return;
      }
      const mEdgePuml = line.match(/^([a-zA-Z0-9_-]+)\s*-+>\s*([a-zA-Z0-9_-]+)(?:\s*:\s*(.+))?$/);
      if (mEdgePuml) {
        const from = ensureScene(mEdgePuml[1]), to = ensureScene(mEdgePuml[2]), lbl = mEdgePuml[3] || 'Continue';
        proj.scenes[from].options.push({ text: [{ default: true, value: lbl }], actions: [], logic: [proj.endings[to] ? { default: true, endingRef: to } : { default: true, next: to }] });
      }
    });
    if (curChap.scenes.length) proj.chapters.push(curChap);
    if (!Object.keys(proj.scenes).length) { proj.scenes.start = { text: [{ default: true, value: 'Initial scene' }], options: [] }; proj.chapters = [{ id: 'ch_1', title: 'Chapter 1', start_scene: 'start', scenes: ['start'] }]; }
    autoLayoutProject(proj);
    return proj;
  }

  // ---------- Event Wiring & Hotkeys ----------
  function bindEvents() {
    document.getElementById('tabBoard').onclick = () => switchMode('board');
    document.getElementById('tabUml').onclick = () => switchMode('uml');
    document.getElementById('btnLoadQuest').onclick = () => loadQuestFromDisk(document.getElementById('questSelect').value);
    document.getElementById('questSelect').onchange = () => loadQuestFromDisk(document.getElementById('questSelect').value);
    document.getElementById('btnSaveDisk').onclick = saveQuestToDisk;
    document.getElementById('btnValidate').onclick = validateCurrent;
    document.getElementById('btnRunSim').onclick = () => startSimulator();
    document.getElementById('btnSimRestart').onclick = () => startSimulator();
    document.getElementById('btnSimClose').onclick = () => document.getElementById('simDrawer').classList.remove('open');

    // Guide Modal
    const guideModal = document.getElementById('guideModal');
    document.getElementById('btnGuide').onclick = () => guideModal.classList.add('open');
    document.getElementById('btnGuideClose').onclick = () => guideModal.classList.remove('open');
    document.getElementById('btnGuideLoadExample').onclick = async () => {
      await loadQuestFromDisk('__example__');
      guideModal.classList.remove('open');
      switchMode('uml');
    };
    guideModal.onclick = (e) => { if (e.target === guideModal) guideModal.classList.remove('open'); };

    // Import / Export
    document.getElementById('btnExportJson').onclick = () => {
      downloadTextFile(`${state.project.questId || 'quest'}.json`, JSON.stringify(compileToEngineJson(state.project), null, 2), 'application/json;charset=utf-8');
      setStatus('Engine quest JSON exported.', 'ok');
    };
    document.getElementById('umlExportSelect').onchange = (e) => {
      const val = e.target.value; e.target.value = '';
      if (val === 'html') exportUmlHtml();
      else if (val === 'svg') exportUmlSvg();
      else if (val === 'mmd') exportUmlMermaid();
      else if (val === 'puml') exportUmlPlantUml();
      else if (val === 'studio') exportStudioProject();
    };
    document.getElementById('btnImportJson').onclick = () => document.getElementById('fileImportInput').click();
    document.getElementById('fileImportInput').onchange = async (e) => {
      const file = e.target.files[0]; if (!file) return;
      const text = await file.text();
      const base = file.name.replace(/\.(studio\.json|uml\.html|uml\.json|json|html|htm|mmd|puml|txt)$/i, '');
      if (/\.(html|htm)$/i.test(file.name) || text.trim().toLowerCase().startsWith('<!doctype') || text.trim().toLowerCase().startsWith('<html')) {
        state.project = importUmlHtml(text, base);
        setStatus(`Imported interactive UML HTML from ${file.name}.`, 'ok');
      } else if (/\.(mmd|puml|txt)$/i.test(file.name) || text.trim().startsWith('@startuml') || text.trim().startsWith('flowchart') || text.trim().startsWith('graph ')) {
        state.project = importUmlText(text, base);
        setStatus(`Imported UML diagram from ${file.name}.`, 'ok');
      } else {
        const raw = JSON.parse(text);
        if (raw && raw.studioFormat === 'tg-quest-studio' && raw.project) state.project = raw.project;
        else state.project = importQuestJson(base, raw);
        setStatus(`Imported "${state.project.name}".`, 'ok');
      }
      e.target.value = ''; saveLocal();
      if (state.mode === 'board') renderBoard(); else renderUml();
    };

    // UML Canvas Pan/Zoom/Drag
    const umlWrap = document.getElementById('umlCanvasWrap');
    umlWrap.addEventListener('mousedown', (ev) => {
      if (ev.target === umlWrap || ev.target.id === 'umlViewport' || ev.target.id === 'umlSvg') {
        state.uml.panning = { startX: ev.clientX, startY: ev.clientY, origX: state.uml.panX, origY: state.uml.panY };
      }
    });
    umlWrap.addEventListener('wheel', (ev) => {
      ev.preventDefault();
      state.uml.zoom = Math.max(0.35, Math.min(1.8, state.uml.zoom * (ev.deltaY < 0 ? 1.08 : 0.92)));
      document.getElementById('umlViewport').style.transform = `translate(${state.uml.panX}px, ${state.uml.panY}px) scale(${state.uml.zoom})`;
    }, { passive: false });

    // Board Canvas Pan/Zoom/Drag
    const boardWrap = document.getElementById('boardCanvasWrap');
    boardWrap.addEventListener('mousedown', (ev) => {
      if (ev.target === boardWrap || ev.target.id === 'boardViewport' || ev.target.id === 'boardSvg') {
        state.board.panning = { startX: ev.clientX, startY: ev.clientY, origX: state.board.panX, origY: state.board.panY };
      }
    });
    boardWrap.addEventListener('wheel', (ev) => {
      ev.preventDefault();
      state.board.zoom = Math.max(0.35, Math.min(1.8, state.board.zoom * (ev.deltaY < 0 ? 1.08 : 0.92)));
      document.getElementById('boardViewport').style.transform = `translate(${state.board.panX}px, ${state.board.panY}px) scale(${state.board.zoom})`;
    }, { passive: false });

    window.addEventListener('mousemove', (ev) => {
      if (state.uml.dragging) {
        const d = state.uml.dragging, pos = state.project.layout[d.id];
        pos.x = Math.round(d.origX + (ev.clientX - d.startX) / state.uml.zoom);
        pos.y = Math.round(d.origY + (ev.clientY - d.startY) / state.uml.zoom);
        const el = document.querySelector(`#umlNodesLayer .uml-node[data-id="${CSS.escape(d.id)}"]`);
        if (el) { el.style.left = `${pos.x}px`; el.style.top = `${pos.y}px`; }
        renderUmlEdges();
      } else if (state.uml.panning) {
        const pn = state.uml.panning;
        state.uml.panX = pn.origX + (ev.clientX - pn.startX); state.uml.panY = pn.origY + (ev.clientY - pn.startY);
        document.getElementById('umlViewport').style.transform = `translate(${state.uml.panX}px, ${state.uml.panY}px) scale(${state.uml.zoom})`;
      } else if (state.board.dragging) {
        const d = state.board.dragging, bn = state.project.boardNodes[d.id];
        bn.x = Math.round(d.origX + (ev.clientX - d.startX) / state.board.zoom);
        bn.y = Math.round(d.origY + (ev.clientY - d.startY) / state.board.zoom);
        const el = document.querySelector(`#boardNodesLayer .uml-node[data-id="${CSS.escape(d.id)}"]`);
        if (el) { el.style.left = `${bn.x}px`; el.style.top = `${bn.y}px`; }
        renderBoardEdges();
      } else if (state.board.panning) {
        const pn = state.board.panning;
        state.board.panX = pn.origX + (ev.clientX - pn.startX); state.board.panY = pn.origY + (ev.clientY - pn.startY);
        document.getElementById('boardViewport').style.transform = `translate(${state.board.panX}px, ${state.board.panY}px) scale(${state.board.zoom})`;
      }
    });

    window.addEventListener('mouseup', () => {
      if (state.uml.dragging) { state.uml.dragging = null; saveLocal(); renderUmlCanvas(); }
      state.uml.panning = null;
      if (state.board.dragging) { state.board.dragging = null; saveLocal(); renderBoard(); }
      state.board.panning = null;
    });

    // UML Toolbar & Nav
    document.getElementById('umlSearch').oninput = (e) => { state.uml.search = e.target.value; renderUmlNav(); };
    document.getElementById('btnUmlMeta').onclick = () => { state.uml.selection = { type: 'meta' }; renderUml(); };
    document.getElementById('btnInspectorMeta').onclick = () => { state.uml.selection = { type: 'meta' }; renderUml(); };
    document.getElementById('btnUmlAddScene').onclick = addSceneQuick;
    document.getElementById('btnCanvasScene').onclick = addSceneQuick;
    document.getElementById('btnUmlAddEnding').onclick = addEndingQuick;
    document.getElementById('btnCanvasEnding').onclick = addEndingQuick;
    document.getElementById('btnCanvasChapter').onclick = addChapterQuick;
    document.getElementById('btnCanvasLink').onclick = () => {
      state.uml.linkMode = !state.uml.linkMode;
      state.uml.linkSourceId = null;
      updateLinkBtn();
    };
    const toggleInfluence = () => {
      state.uml.showInfluence = !state.uml.showInfluence;
      document.getElementById('btnCanvasInfluence').classList.toggle('active-tool', state.uml.showInfluence);
      renderUmlEdges();
    };
    document.getElementById('btnCanvasInfluence').onclick = toggleInfluence;
    document.getElementById('btnCanvasAutoLayout').onclick = () => {
      state.project.layout = {};
      autoLayoutProject(state.project);
      saveLocal(); renderUml();
    };
    document.getElementById('btnCanvasCenter').onclick = () => {
      state.uml.panX = 40; state.uml.panY = 50; state.uml.zoom = 1; renderUmlCanvas();
    };

    // Board Toolbar
    document.getElementById('btnBoardAddBeat').onclick = () => {
      let i = 1; while (state.project.boardNodes[`beat_${i}`]) i++;
      const id = `beat_${i}`;
      state.project.boardNodes[id] = { id, kind: 'beat', title: `Story Beat ${i}`, body: 'Rough plot idea...', linkedSceneId: '', x: 140 + i * 20, y: 120 + i * 20 };
      state.board.selectedId = id;
      saveLocal(); renderBoard();
    };
    document.getElementById('btnBoardAddNote').onclick = () => {
      let i = 1; while (state.project.boardNodes[`note_${i}`]) i++;
      const id = `note_${i}`;
      state.project.boardNodes[id] = { id, kind: 'note', title: `Note ${i}`, body: 'Author reminder or flag idea...', linkedSceneId: '', x: 180 + i * 20, y: 160 + i * 20 };
      state.board.selectedId = id;
      saveLocal(); renderBoard();
    };
    document.getElementById('btnBoardLinkMode').onclick = () => {
      state.board.linkMode = !state.board.linkMode; state.board.linkSourceId = null;
      document.getElementById('btnBoardLinkMode').textContent = state.board.linkMode ? 'Select Source...' : 'Link Mode: Off';
    };
    document.getElementById('btnBoardCenter').onclick = () => { state.board.panX = 40; state.board.panY = 50; state.board.zoom = 1; renderBoard(); };
    document.getElementById('btnBoardPullUml').onclick = () => {
      let added = 0;
      Object.entries(state.project.scenes).forEach(([sid, sc]) => {
        const bid = `ref_${sid}`;
        if (!state.project.boardNodes[bid]) {
          const pos = state.project.layout[sid] || { x: 80, y: 80 };
          state.project.boardNodes[bid] = { id: bid, kind: 'beat', title: sid, body: (sc.text && sc.text[0] && sc.text[0].value) || '', linkedSceneId: sid, x: pos.x, y: pos.y };
          added++;
        }
      });
      saveLocal(); renderBoard();
      setStatus(`Pulled ${added} UML scene cards onto Storyboard.`, 'ok');
    };
    document.getElementById('btnBoardPromoteAll').onclick = () => {
      let count = 0;
      Object.values(state.project.boardNodes).forEach((bn) => {
        if (bn.kind === 'beat' && !bn.linkedSceneId) {
          const sid = bn.id.replace(/[^a-zA-Z0-9_-]/g, '_');
          if (!state.project.scenes[sid]) {
            state.project.scenes[sid] = { text: [{ default: true, value: bn.body || bn.title }], options: [] };
            if (state.project.chapters[0]) state.project.chapters[0].scenes.push(sid);
            state.project.layout[sid] = { x: bn.x, y: bn.y };
            bn.linkedSceneId = sid;
            count++;
          }
        }
      });
      saveLocal(); switchMode('uml');
      setStatus(`Promoted ${count} Story Beats into UML Compiler.`, 'ok');
    };

    const toggleNav = () => {
      document.getElementById('umlNavPane').classList.toggle('collapsed');
    };
    document.getElementById('btnToggleNav').onclick = toggleNav;

    const duplicateSelected = () => {
      const sel = state.uml.selection;
      const p = state.project;
      if (sel.type === 'scene' && p.scenes[sel.id]) {
        let i = 1; while (p.scenes[`${sel.id}_copy${i}`]) i++;
        const nid = `${sel.id}_copy${i}`;
        p.scenes[nid] = JSON.parse(JSON.stringify(p.scenes[sel.id]));
        const pos = p.layout[sel.id] || { x: 100, y: 100 };
        p.layout[nid] = { x: pos.x + 40, y: pos.y + 40 };
        if (p.chapters[0]) p.chapters[0].scenes.push(nid);
        state.uml.selection = { type: 'scene', id: nid };
        saveLocal(); renderUml(); setStatus(`Duplicated scene -> ${nid}`, 'ok');
      } else if (sel.type === 'ending' && p.endings[sel.id]) {
        let i = 1; while (p.endings[`${sel.id}_copy${i}`]) i++;
        const nid = `${sel.id}_copy${i}`;
        p.endings[nid] = { ...JSON.parse(JSON.stringify(p.endings[sel.id])), ending_id: nid };
        const pos = p.layout[sel.id] || { x: 200, y: 100 };
        p.layout[nid] = { x: pos.x + 40, y: pos.y + 40 };
        state.uml.selection = { type: 'ending', id: nid };
        saveLocal(); renderUml(); setStatus(`Duplicated ending -> ${nid}`, 'ok');
      }
    };

    const renameSelectedScene = () => {
      const sel = state.uml.selection;
      const p = state.project;
      if (sel.type !== 'scene' || !p.scenes[sel.id]) return;
      const oldId = sel.id;
      const newId = (typeof prompt === 'function' ? prompt('New scene ID:', oldId) : '') || '';
      const clean = newId.trim().replace(/[^a-zA-Z0-9_-]/g, '_');
      if (!clean || clean === oldId || p.scenes[clean]) return;
      p.scenes[clean] = p.scenes[oldId];
      delete p.scenes[oldId];
      p.layout[clean] = p.layout[oldId];
      delete p.layout[oldId];
      p.chapters.forEach((c) => {
        c.scenes = c.scenes.map((s) => (s === oldId ? clean : s));
        if (c.start_scene === oldId) c.start_scene = clean;
      });
      Object.values(p.scenes).forEach((sc) => {
        (sc.options || []).forEach((o) => (o.logic || []).forEach((r) => { if (r.next === oldId) r.next = clean; }));
      });
      state.uml.selection = { type: 'scene', id: clean };
      saveLocal(); renderUml(); setStatus(`Renamed ${oldId} -> ${clean}`, 'ok');
    };

    // Sticker Picker & Pack Importer Modal (<dialog closedby="any">)
    const stickerDlg = document.getElementById('stickerModal');
    const setStickerDlgMsg = (msg, cls = 'muted') => {
      const el = document.getElementById('stickerDlgMsg');
      if (!el) return;
      el.textContent = msg || '';
      el.className = `sticker-dlg-msg ${cls === 'ok' ? 'badge-ok' : cls === 'err' ? 'badge-err' : cls === 'warn' ? 'badge-warn' : ''}`;
    };

    const getTargetObj = (meta) => {
      if (!meta) return null;
      if (meta.type === 'ending') return state.project.endings[meta.id] || null;
      if (meta.type === 'scene') return state.project.scenes[meta.id] || null;
      return null;
    };

    const findNextUnstickeredFail = (excludeId) => {
      const p = state.project;
      const nextEnd = Object.entries(p.endings || {}).find(([eid, e]) => eid !== excludeId && !e.sticker);
      if (nextEnd) return { type: 'ending', id: nextEnd[0], label: nextEnd[1].ending_title || nextEnd[0] };
      const nextSc = Object.entries(p.scenes || {}).find(([sid, s]) => s.is_ending && sid !== excludeId && !s.sticker);
      if (nextSc) return { type: 'scene', id: nextSc[0], label: nextSc[1].ending_title || nextSc[0] };
      return null;
    };

    window.renderStickerModalContents = () => {
      const botBadge = document.getElementById('stickerBotBadge');
      if (botBadge) {
        botBadge.textContent = state.stickers.botConfigured ? 'BOT_TOKEN: подключён' : 'BOT_TOKEN не задан (.env)';
        botBadge.className = `nav-pill ${state.stickers.botConfigured ? 'win' : 'note'}`;
      }
      const targetInfo = document.getElementById('stickerTargetInfo');
      const curTarget = state.stickers.modalTarget;
      const curObj = getTargetObj(curTarget);
      if (targetInfo) {
        targetInfo.textContent = curTarget && curObj
          ? `Назначаем стикер для: ${curTarget.label || curTarget.id}`
          : 'Режим просмотра — кликните по ноде фейла/концовки, чтобы назначать стикер в 1 клик.';
      }

      const sel = document.getElementById('stickerPackFilter');
      if (sel) {
        const packs = state.stickers.packs || [];
        const total = packs.reduce((acc, pk) => acc + (pk.stickers || []).length, 0);
        const curVal = state.stickers.packFilter || 'all';
        sel.innerHTML = `<option value="all">Все паки (${total})</option>`;
        packs.forEach((pk) => {
          const opt = document.createElement('option');
          opt.value = pk.id;
          opt.textContent = `${pk.title} (${(pk.stickers || []).length})`;
          sel.appendChild(opt);
        });
        if ([...sel.options].some((o) => o.value === curVal)) sel.value = curVal;
        else state.stickers.packFilter = 'all';
      }

      const grid = document.getElementById('stickerGrid');
      if (!grid) return;
      grid.innerHTML = '';
      const q = (state.stickers.query || '').trim().toLowerCase();
      const items = getSelectableStickers(state.stickers.packFilter || 'all').filter((it) => {
        if (!q) return true;
        return `${it.emoji || ''} ${it.label || ''} ${it.packTitle || ''} ${it.ref || ''}`.toLowerCase().includes(q);
      });

      if (!items.length) {
        const emptyMsg = document.createElement('div');
        emptyMsg.style.cssText = 'grid-column: 1 / -1; color: var(--muted); font-size: 12.5px; line-height: 1.5; padding: 12px 4px;';
        emptyMsg.textContent = state.stickers.packs.length
          ? 'По фильтру ничего не найдено.'
          : 'Пока нет загруженных паков. Вставьте ссылку https://t.me/addstickers/... (при заданном BOT_TOKEN в .env) или сложите .webp/.png/.webm в папку assets/stickers/<pack>/.';
        grid.appendChild(emptyMsg);
        return;
      }

      const activeSticker = curObj ? String(curObj.sticker || '').trim() : '';
      items.slice(0, 400).forEach((item) => {
        const tile = document.createElement('div');
        tile.className = `sticker-tile ${activeSticker && activeSticker === item.ref ? 'selected' : ''}`;

        const selectBtn = document.createElement('button');
        selectBtn.type = 'button';
        selectBtn.className = 'sticker-tile-select';
        selectBtn.title = curObj ? `${item.packTitle}\nКлик: назначить стикер` : `${item.packTitle}\nКлик: открыть на весь экран`;

        const mediaWrap = document.createElement('div');
        mediaWrap.className = 'sticker-tile-media';
        if (!canRenderStickerPreview(item.ref)) {
          mediaWrap.innerHTML = `<span class="sticker-empty">${escHtml(item.emoji || '🎭')} нужен BOT_TOKEN</span>`;
        } else {
          mediaWrap.appendChild(buildStickerMediaEl(item.ref, () => {
            mediaWrap.innerHTML = `<span class="sticker-empty">${escHtml(item.emoji || '🎭')} нет кэша</span>`;
          }));
        }

        const lbl = document.createElement('span');
        lbl.className = 'sticker-tile-lbl';
        lbl.textContent = item.label || item.emoji || item.packTitle || 'Sticker';

        selectBtn.appendChild(mediaWrap);
        selectBtn.appendChild(lbl);
        selectBtn.onclick = () => {
          const obj = getTargetObj(state.stickers.modalTarget);
          if (!obj) {
            if (canRenderStickerPreview(item.ref)) openStickerLightbox(item.ref);
            else setStickerDlgMsg(`Выбран: ${item.ref}`, 'ok');
            return;
          }
          obj.sticker = item.ref;
          saveLocal();
          if (state.stickers.autoNext) {
            const nxt = findNextUnstickeredFail(state.stickers.modalTarget.id);
            if (nxt) {
              state.stickers.modalTarget = nxt;
              state.uml.selection = { type: nxt.type, id: nxt.id };
              renderUml();
              window.renderStickerModalContents();
              setStickerDlgMsg(`Стикер поставлен! Следующий: ${nxt.label}`, 'ok');
              return;
            }
            setStatus('Стикеры проставлены всем фейлам в списке!', 'ok');
          }
          renderUml();
          if (stickerDlg && typeof stickerDlg.close === 'function') stickerDlg.close('selected');
        };
        tile.appendChild(selectBtn);

        if (canRenderStickerPreview(item.ref)) {
          const zoomBtn = document.createElement('button');
          zoomBtn.type = 'button';
          zoomBtn.className = 'sticker-tile-zoom';
          zoomBtn.title = 'Открыть на весь экран';
          zoomBtn.setAttribute('aria-label', 'Открыть на весь экран');
          zoomBtn.textContent = '🔍';
          zoomBtn.onclick = (ev) => {
            ev.stopPropagation();
            openStickerLightbox(item.ref);
          };
          tile.appendChild(zoomBtn);
        }

        grid.appendChild(tile);
      });
    };

    const lightboxDlg = document.getElementById('stickerLightbox');
    const lightboxStage = document.getElementById('stickerLightboxStage');
    const lightboxCap = document.getElementById('stickerLightboxCaption');

    window.openStickerLightboxImpl = (ref) => {
      const s = String(ref || '').trim();
      if (!s || !lightboxDlg || !lightboxStage) return;
      const meta = state.stickers.index[s] || {};
      lightboxStage.innerHTML = '';
      lightboxStage.appendChild(buildStickerMediaEl(s, () => {
        lightboxStage.innerHTML = '<div class="sticker-empty" style="font-size:15px;">Не удалось загрузить стикер в полном размере</div>';
      }));
      lightboxStage.onclick = () => {
        if (typeof lightboxDlg.close === 'function') lightboxDlg.close('backdrop');
      };
      if (lightboxCap) {
        const parts = [];
        if (meta.emoji) parts.push(meta.emoji);
        if (meta.packTitle) parts.push(meta.packTitle);
        const shortRef = s.length > 32 ? `${s.slice(0, 14)}…${s.slice(-10)}` : s;
        parts.push(shortRef);
        lightboxCap.textContent = parts.join(' • ');
      }
      if (typeof lightboxDlg.showModal === 'function') lightboxDlg.showModal();
    };

    const attachDialogLightDismiss = (dlg) => {
      if (!dlg || !dlg.addEventListener) return;
      dlg.addEventListener('close', () => { dlg.returnValue = ''; });
      if (typeof HTMLDialogElement !== 'undefined' && !('closedBy' in HTMLDialogElement.prototype)) {
        let pressedOutside = false;
        const outside = (ev) => {
          const r = dlg.getBoundingClientRect();
          return ev.clientX < r.left || ev.clientX > r.right || ev.clientY < r.top || ev.clientY > r.bottom;
        };
        dlg.addEventListener('pointerdown', (ev) => { pressedOutside = outside(ev); });
        dlg.addEventListener('pointerup', (ev) => { if (pressedOutside && outside(ev)) dlg.close(); });
      }
    };
    attachDialogLightDismiss(stickerDlg);
    attachDialogLightDismiss(lightboxDlg);

    const btnLbClose = document.getElementById('btnStickerLightboxClose');
    if (btnLbClose && lightboxDlg) btnLbClose.onclick = () => lightboxDlg.close('cancel');

    window.openStickerPickerImpl = async (targetMeta) => {
      if (targetMeta) {
        state.stickers.modalTarget = targetMeta;
      } else {
        const sel = state.uml.selection;
        if (sel.type === 'ending' && state.project.endings[sel.id]) {
          state.stickers.modalTarget = { type: 'ending', id: sel.id, label: state.project.endings[sel.id].ending_title || sel.id };
        } else if (sel.type === 'scene' && state.project.scenes[sel.id] && state.project.scenes[sel.id].is_ending) {
          state.stickers.modalTarget = { type: 'scene', id: sel.id, label: state.project.scenes[sel.id].ending_title || sel.id };
        } else {
          state.stickers.modalTarget = null;
        }
      }
      if (!state.stickers.loaded) await fetchStickerCatalog(true);
      setStickerDlgMsg(
        state.stickers.botConfigured
          ? 'Вставьте ссылку на любой стикерпак (t.me/addstickers/...) или выберите стикер ниже.'
          : 'Добавьте BOT_TOKEN=... в .env рядом со studio.py для автоимпорта паков по ссылкам, либо положите .webp/.png/.webm в assets/stickers/.',
        state.stickers.botConfigured ? 'muted' : 'warn'
      );
      window.renderStickerModalContents();
      if (stickerDlg && typeof stickerDlg.showModal === 'function') stickerDlg.showModal();
    };

    const bindEl = (id) => document.getElementById(id);
    if (bindEl('btnStickers')) bindEl('btnStickers').onclick = () => window.openStickerPickerImpl(null);
    if (bindEl('btnStickerDlgClose')) bindEl('btnStickerDlgClose').onclick = () => stickerDlg && stickerDlg.close('cancel');
    if (bindEl('btnRefreshStickers')) bindEl('btnRefreshStickers').onclick = async () => {
      await fetchStickerCatalog(true);
      window.renderStickerModalContents();
      setStickerDlgMsg('Каталог стикеров обновлён.', 'ok');
    };
    if (bindEl('btnToggleManualIds')) bindEl('btnToggleManualIds').onclick = () => {
      const box = bindEl('stickerManualBox');
      if (box) box.style.display = box.style.display === 'none' ? 'block' : 'none';
    };
    if (bindEl('stickerPackFilter')) bindEl('stickerPackFilter').onchange = (e) => {
      state.stickers.packFilter = e.target.value;
      window.renderStickerModalContents();
    };
    if (bindEl('stickerSearchInp')) bindEl('stickerSearchInp').oninput = (e) => {
      state.stickers.query = e.target.value;
      window.renderStickerModalContents();
    };
    if (bindEl('stickerAutoNextChk')) bindEl('stickerAutoNextChk').onchange = (e) => {
      state.stickers.autoNext = e.target.checked;
    };
    if (bindEl('btnImportStickerPack')) bindEl('btnImportStickerPack').onclick = async () => {
      const inp = bindEl('stickerPackInp');
      const raw = inp ? inp.value.trim() : '';
      if (!raw) { setStickerDlgMsg('Вставьте ссылку вида https://t.me/addstickers/<имя_пака>', 'warn'); return; }
      setStickerDlgMsg('Загружаю стикерпак из Telegram...', 'muted');
      try {
        const resp = await fetch('/api/stickers/import-pack', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ pack: raw }),
        });
        const data = await resp.json();
        if (!resp.ok) { setStickerDlgMsg(data.error || 'Ошибка импорта пака', 'err'); return; }
        await fetchStickerCatalog(true);
        if (data.imported && data.imported[0]) state.stickers.packFilter = data.imported[0].id;
        window.renderStickerModalContents();
        if (inp) inp.value = '';
        setStickerDlgMsg(`Импортировано паков: ${(data.imported || []).length}`, 'ok');
      } catch (err) {
        setStickerDlgMsg(`Ошибка сети: ${err}`, 'err');
      }
    };
    if (bindEl('btnImportManualIds')) bindEl('btnImportManualIds').onclick = async () => {
      const title = (bindEl('stickerManualTitle') && bindEl('stickerManualTitle').value) || 'Custom Stickers';
      const raw = (bindEl('stickerManualRaw') && bindEl('stickerManualRaw').value) || '';
      if (!raw.trim()) { setStickerDlgMsg('Вставьте хотя бы один file_id.', 'warn'); return; }
      const resp = await fetch('/api/stickers/import-ids', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title, raw }),
      });
      const data = await resp.json();
      if (!resp.ok) { setStickerDlgMsg(data.error || 'Ошибка импорта ID', 'err'); return; }
      await fetchStickerCatalog(true);
      window.renderStickerModalContents();
      if (bindEl('stickerManualRaw')) bindEl('stickerManualRaw').value = '';
      setStickerDlgMsg('Список file_id добавлен в каталог.', 'ok');
    };

    // Command Palette (Ctrl+K / /)
    const cmdModal = document.getElementById('cmdModal');
    const cmdInput = document.getElementById('cmdInput');
    const cmdList = document.getElementById('cmdList');
    let cmdActiveIdx = 0;
    let cmdItems = [];

    const buildCmdItems = (query) => {
      const q = query.trim().toLowerCase();
      const p = state.project;
      const items = [
        { label: '+ New Scene', tag: 'S', run: addSceneQuick },
        { label: '+ New Ending / Fail', tag: 'E', run: addEndingQuick },
        { label: '+ New Chapter', tag: 'C', run: addChapterQuick },
        { label: 'Validate Quest Graph', tag: 'Check', run: validateCurrent },
        { label: 'Test in Engine Simulator', tag: 'Ctrl+Enter', run: () => startSimulator() },
        { label: 'Open Sticker Picker & Packs', tag: 'Stickers', run: () => window.openStickerPickerImpl(null) },
        { label: 'Save to quests/', tag: 'Ctrl+S', run: saveQuestToDisk },
        { label: 'Export Interactive UML (.html)', tag: 'HTML', run: exportUmlHtml },
        { label: 'Export Engine JSON', tag: 'JSON', run: () => document.getElementById('btnExportJson').click() },
        { label: 'Auto-Layout UML', tag: 'A', run: () => document.getElementById('btnCanvasAutoLayout').click() },
        { label: 'Toggle Sidebar', tag: 'B', run: toggleNav },
      ];
      Object.keys(p.scenes).forEach((sid) => {
        items.push({
          label: `Scene: ${sid}`,
          tag: 'Scene',
          run: () => { state.uml.selection = { type: 'scene', id: sid }; switchMode('uml'); },
        });
      });
      Object.entries(p.endings).forEach(([eid, e]) => {
        items.push({
          label: `Ending: ${e.ending_title || eid}`,
          tag: e.isVictory ? 'Win' : 'End',
          run: () => { state.uml.selection = { type: 'ending', id: eid }; switchMode('uml'); },
        });
      });
      return items.filter((it) => !q || it.label.toLowerCase().includes(q) || it.tag.toLowerCase().includes(q)).slice(0, 20);
    };

    const renderCmdList = () => {
      cmdItems = buildCmdItems(cmdInput.value);
      cmdActiveIdx = Math.max(0, Math.min(cmdActiveIdx, cmdItems.length - 1));
      cmdList.innerHTML = '';
      cmdItems.forEach((it, idx) => {
        const row = document.createElement('div');
        row.className = `cmd-item ${idx === cmdActiveIdx ? 'active' : ''}`;
        row.innerHTML = `<span>${escHtml(it.label)}</span><span class="nav-pill">${escHtml(it.tag)}</span>`;
        row.onclick = () => { cmdModal.classList.remove('open'); it.run(); };
        cmdList.appendChild(row);
      });
    };

    const openCmdPalette = () => {
      cmdModal.classList.add('open');
      cmdInput.value = '';
      cmdActiveIdx = 0;
      renderCmdList();
      if (typeof cmdInput.focus === 'function') cmdInput.focus();
    };
    document.getElementById('btnCmdPalette').onclick = openCmdPalette;
    cmdModal.onclick = (e) => { if (e.target === cmdModal) cmdModal.classList.remove('open'); };
    cmdInput.oninput = () => { cmdActiveIdx = 0; renderCmdList(); };
    cmdInput.onkeydown = (ev) => {
      if (ev.key === 'ArrowDown') { ev.preventDefault(); cmdActiveIdx = Math.min(cmdItems.length - 1, cmdActiveIdx + 1); renderCmdList(); }
      else if (ev.key === 'ArrowUp') { ev.preventDefault(); cmdActiveIdx = Math.max(0, cmdActiveIdx - 1); renderCmdList(); }
      else if (ev.key === 'Enter' && cmdItems[cmdActiveIdx]) { ev.preventDefault(); cmdModal.classList.remove('open'); cmdItems[cmdActiveIdx].run(); }
    };

    // Global Keyboard Hotkeys
    window.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape') {
        guideModal.classList.remove('open');
        cmdModal.classList.remove('open');
        if (state.uml.linkMode) { state.uml.linkMode = false; state.uml.linkSourceId = null; updateLinkBtn(); }
        return;
      }
      if (document.querySelector && document.querySelector('dialog[open]')) return;
      if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'k') { ev.preventDefault(); openCmdPalette(); return; }
      if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 's') { ev.preventDefault(); saveQuestToDisk(); return; }
      if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'z') { ev.preventDefault(); undoLast(); return; }
      if ((ev.ctrlKey || ev.metaKey) && ev.key === 'Enter') { ev.preventDefault(); startSimulator(); return; }

      const tag = (document.activeElement && document.activeElement.tagName) || '';
      if (['INPUT', 'TEXTAREA', 'SELECT'].includes(tag)) return;

      if (ev.key === '/') { ev.preventDefault(); openCmdPalette(); return; }
      if (ev.key === '?') { ev.preventDefault(); guideModal.classList.toggle('open'); return; }
      if (state.mode !== 'uml') return;

      const k = ev.key.toLowerCase();
      if (k === 's' || k === 'n') { ev.preventDefault(); addSceneQuick(); }
      else if (k === 'e') { ev.preventDefault(); addEndingQuick(); }
      else if (k === 'c') { ev.preventDefault(); addChapterQuick(); }
      else if (k === 'l') { ev.preventDefault(); document.getElementById('btnCanvasLink').click(); }
      else if (k === 'i') { ev.preventDefault(); toggleInfluence(); }
      else if (k === 'd') { ev.preventDefault(); duplicateSelected(); }
      else if (k === 'r') { ev.preventDefault(); renameSelectedScene(); }
      else if (k === 'b') { ev.preventDefault(); toggleNav(); }
      else if (k === 'a') { ev.preventDefault(); document.getElementById('btnCanvasAutoLayout').click(); }
      else if (k === '0' || k === 'f') { ev.preventDefault(); document.getElementById('btnCanvasCenter').click(); }
      else if (ev.key === 'Delete' || ev.key === 'Backspace') { ev.preventDefault(); deleteSelectedUmlNode(); }
    });
  }

  function openStickerPicker(targetMeta) {
    if (typeof window.openStickerPickerImpl === 'function') window.openStickerPickerImpl(targetMeta);
  }

  function openStickerLightbox(ref) {
    if (typeof window.openStickerLightboxImpl === 'function') window.openStickerLightboxImpl(ref);
  }

  if (typeof window !== 'undefined') {
    window.__QUEST_STUDIO_TEST__ = { importQuestJson, compileToEngineJson, exportUmlHtml, importUmlHtml, state };
  }
  loadLocal();
  bindEvents();
  refreshQuestsDropdown(true);
  fetchStickerCatalog();
  renderUml();
})();
