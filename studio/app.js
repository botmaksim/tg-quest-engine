(() => {
  'use strict';

  const STORAGE_KEY = 'tg_quest_studio_v3';
  const STORAGE_DIRTY_KEY = 'tg_quest_studio_dirty_v3';

  const state = {
    dirty: false,
    project: createBlankProject(),
    uml: {
      selection: { type: 'meta' }, // 'meta' | 'scene' | 'ending' | 'edge' | 'chapter' | 'subgroup'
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
      subgroups: [],
      hiddenInfluenceFrom: { start: true },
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
          ...(sc.secret && typeof sc.secret === 'object' ? { secret: JSON.parse(JSON.stringify(sc.secret)) } : {}),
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
                  ...(r.secret && typeof r.secret === 'object' ? { secret: JSON.parse(JSON.stringify(r.secret)) } : {}),
                };
              }
              r.endingRef = eid;
              delete r.ending;
              delete r.ending_id;
              delete r.ending_title;
              delete r.sticker;
              delete r.countable;
              delete r.secret;
            }
            return r;
          }),
        })),
      };
    });

    const startId = (chapters[0] && (chapters[0].start_scene || chapters[0].scenes[0])) || Object.keys(scenes)[0] || '';
    const proj = {
      questId: questId === '__example__' ? 'example_quest' : (questId || 'quest'),
      name: data.name || questId || 'Quest',
      initial_message: data.initial_message || '',
      initial_state: data.initial_state && typeof data.initial_state === 'object' ? { ...data.initial_state } : {},
      chapters,
      scenes,
      endings,
      layout: {},
      subgroups: [],
      hiddenInfluenceFrom: startId ? { [startId]: true } : {},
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
          ...(sc.secret && typeof sc.secret === 'object' ? { secret: JSON.parse(JSON.stringify(sc.secret)) } : {}),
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
              if (e.secret && typeof e.secret === 'object' && (e.secret.flag || (e.secret.words && e.secret.words.length))) {
                r.secret = JSON.parse(JSON.stringify(e.secret));
              }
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
      return 118 + Math.min(n, 4) * 26 + (n > 4 ? 16 : 0) + (sc.is_ending && sc.sticker ? 22 : 0);
    }
    return proj.endings[id] && proj.endings[id].sticker ? 142 : 124;
  }

  function getStartSceneId(proj) {
    if (!proj) return '';
    const ch0 = Array.isArray(proj.chapters) ? proj.chapters[0] : null;
    if (ch0) {
      if (ch0.start_scene && proj.scenes && proj.scenes[ch0.start_scene]) return ch0.start_scene;
      const firstInCh = (ch0.scenes || []).find((s) => proj.scenes && proj.scenes[s]);
      if (firstInCh) return firstInCh;
    }
    return Object.keys(proj.scenes || {})[0] || '';
  }

  function normalizeProjectMeta(proj) {
    if (!proj || typeof proj !== 'object') return;
    if (!proj.scenes || typeof proj.scenes !== 'object') proj.scenes = {};
    if (!proj.endings || typeof proj.endings !== 'object') proj.endings = {};
    if (!Array.isArray(proj.chapters)) proj.chapters = [];
    if (!Array.isArray(proj.subgroups)) proj.subgroups = [];
    if (!proj.hiddenInfluenceFrom || typeof proj.hiddenInfluenceFrom !== 'object') {
      const startId = getStartSceneId(proj);
      proj.hiddenInfluenceFrom = startId ? { [startId]: true } : {};
    }

    const chById = {};
    const sceneToChap = {};
    proj.chapters.forEach((c) => {
      chById[c.id] = c;
      (c.scenes || []).forEach((s) => { sceneToChap[s] = c.id; });
    });

    const seenSg = new Set();
    const claimedScene = new Set();
    const cleaned = [];
    proj.subgroups.forEach((sg, idx) => {
      if (!sg || typeof sg !== 'object') return;
      const id = String(sg.id || `sg_${idx + 1}`).trim();
      const chId = String(sg.chapterId || '').trim();
      if (!id || seenSg.has(id) || (proj.chapters.length && !chById[chId])) return;
      seenSg.add(id);
      const validScenes = [];
      (Array.isArray(sg.scenes) ? sg.scenes : []).forEach((sid) => {
        if (proj.scenes[sid] && (!chById[chId] || sceneToChap[sid] === chId) && !claimedScene.has(sid)) {
          claimedScene.add(sid);
          validScenes.push(sid);
        }
      });
      cleaned.push({
        id,
        chapterId: chId,
        title: String(sg.title || id).trim() || id,
        ...(sg.tone !== undefined ? { tone: Number(sg.tone) || 0 } : {}),
        scenes: validScenes,
      });
    });
    proj.subgroups = cleaned;
  }

  function getSceneSubgroup(proj, sid) {
    return (proj.subgroups || []).find((sg) => Array.isArray(sg.scenes) && sg.scenes.includes(sid)) || null;
  }

  function assignSceneToSubgroup(proj, sid, targetSgId) {
    normalizeProjectMeta(proj);
    (proj.subgroups || []).forEach((sg) => {
      sg.scenes = (sg.scenes || []).filter((s) => s !== sid);
    });
    if (!targetSgId) return;
    const sg = (proj.subgroups || []).find((g) => g.id === targetSgId);
    if (!sg) return;
    (proj.chapters || []).forEach((c) => {
      if (c.id !== sg.chapterId) c.scenes = (c.scenes || []).filter((s) => s !== sid);
    });
    const ch = (proj.chapters || []).find((c) => c.id === sg.chapterId);
    if (ch && !ch.scenes.includes(sid)) ch.scenes.push(sid);
    if (!sg.scenes.includes(sid)) sg.scenes.push(sid);
  }

  function partitionChapterEndingsBySubgroup(proj, ch, chSubgroups, chScenes, chEndings) {
    const sgById = {};
    const sceneToSgId = {};
    chSubgroups.forEach((sg) => {
      sgById[sg.id] = sg;
      (sg.scenes || []).forEach((sid) => { sceneToSgId[sid] = sg.id; });
    });

    const endToSgId = {};
    chScenes.forEach((sid) => {
      const sgId = sceneToSgId[sid];
      if (!sgId) return;
      const sc = proj.scenes[sid];
      if (!sc) return;
      (sc.options || []).forEach((opt) => {
        (opt.logic || []).forEach((rule) => {
          if (rule.endingRef && proj.endings[rule.endingRef] && !endToSgId[rule.endingRef]) {
            if (proj.endings[rule.endingRef].chapterId === ch.id) {
              endToSgId[rule.endingRef] = sgId;
            }
          }
        });
      });
    });

    const endingsBySg = {};
    const unassignedEndings = [];
    chEndings.forEach((eid) => {
      const sgId = endToSgId[eid];
      if (sgId && sgById[sgId]) {
        (endingsBySg[sgId] = endingsBySg[sgId] || []).push(eid);
      } else {
        unassignedEndings.push(eid);
      }
    });
    return { sceneToSgId, endingsBySg, unassignedEndings };
  }

  function autoLayoutProject(proj) {
    normalizeProjectMeta(proj);
    const layout = proj.layout || {};
    const chapters = proj.chapters.length ? proj.chapters : [{ id: '_all', title: 'All Scenes', scenes: Object.keys(proj.scenes) }];
    const COL_STEP = 435;
    const ROW_GAP = 60;
    const SUBGROUP_GAP = 66;
    const CHAPTER_GAP = 98;
    let yCursor = 80;

    const layoutBand = (sceneList, endingList, startY) => {
      const bandScenes = sceneList.filter((s) => proj.scenes[s]);
      const bandSceneSet = new Set(bandScenes);
      const bandAll = new Set([...bandScenes, ...endingList]);
      if (!bandAll.size) return startY;

      // Grid fallback when a subgroup contains 4+ parallel standalone scenes with no internal edges
      let internalEdgeCount = 0;
      const inDeg = {};
      bandScenes.forEach((s) => { inDeg[s] = 0; });
      bandScenes.forEach((sid) => {
        const sc = proj.scenes[sid];
        (sc.options || []).forEach((opt) => {
          (opt.logic || []).forEach((rule) => {
            if (rule.next && bandSceneSet.has(rule.next) && rule.next !== sid) {
              internalEdgeCount++;
              inDeg[rule.next] = (inDeg[rule.next] || 0) + 1;
            }
          });
        });
      });

      if (internalEdgeCount === 0 && !endingList.length && bandScenes.length >= 4) {
        const perRow = Math.min(4, Math.ceil(Math.sqrt(bandScenes.length)));
        let maxGridY = startY;
        const rowHeights = {};
        bandScenes.forEach((sid, idx) => {
          const r = Math.floor(idx / perRow);
          rowHeights[r] = Math.max(rowHeights[r] || 0, estimateNodeHeight(proj, sid));
        });
        let curY = startY;
        const rowTop = {};
        Object.keys(rowHeights).sort((a, b) => Number(a) - Number(b)).forEach((r) => {
          rowTop[r] = curY;
          curY += rowHeights[r] + ROW_GAP;
          maxGridY = curY;
        });
        bandScenes.forEach((sid, idx) => {
          const c = idx % perRow;
          const r = Math.floor(idx / perRow);
          if (!layout[sid]) layout[sid] = { x: 96 + c * COL_STEP, y: rowTop[r] };
        });
        return maxGridY;
      }

      const depth = {};
      const roots = bandScenes.filter((s) => inDeg[s] === 0);
      const q = roots.length ? [...roots] : (bandScenes[0] ? [bandScenes[0]] : []);
      q.forEach((r) => { depth[r] = 0; });

      while (q.length) {
        const cur = q.shift();
        const sc = proj.scenes[cur];
        if (!sc) continue;
        (sc.options || []).forEach((opt) => {
          (opt.logic || []).forEach((rule) => {
            if (rule.endingRef && bandAll.has(rule.endingRef) && depth[rule.endingRef] === undefined) {
              depth[rule.endingRef] = (depth[cur] || 0) + 1;
            }
            if (rule.next && bandSceneSet.has(rule.next) && depth[rule.next] === undefined) {
              depth[rule.next] = (depth[cur] || 0) + 1;
              q.push(rule.next);
            }
          });
        });
      }

      const maxSceneCol = Math.max(0, ...bandScenes.map((s) => (depth[s] === undefined ? 0 : depth[s])));
      bandScenes.forEach((sid) => { if (depth[sid] === undefined) depth[sid] = maxSceneCol; });
      endingList.forEach((eid) => { if (depth[eid] === undefined) depth[eid] = maxSceneCol + 1; });

      const cols = {};
      [...bandScenes, ...endingList].forEach((id) => {
        const c = depth[id] || 0;
        (cols[c] = cols[c] || []).push(id);
      });

      let bandMaxY = startY;
      Object.entries(cols).forEach(([colStr, ids]) => {
        const col = Number(colStr);
        ids.sort((a, b) => (proj.scenes[a] ? 0 : 1) - (proj.scenes[b] ? 0 : 1));
        let y = startY;
        ids.forEach((id) => {
          if (!layout[id]) layout[id] = { x: 96 + col * COL_STEP, y };
          y += estimateNodeHeight(proj, id) + ROW_GAP;
        });
        bandMaxY = Math.max(bandMaxY, y);
      });
      return bandMaxY;
    };

    chapters.forEach((ch) => {
      const chScenes = (ch.scenes || []).filter((s) => proj.scenes[s]);
      const chEndings = Object.keys(proj.endings).filter((eid) => proj.endings[eid].chapterId === ch.id);
      const chSubgroups = (proj.subgroups || []).filter((sg) => sg.chapterId === ch.id);
      if (!chScenes.length && !chEndings.length && !chSubgroups.length) return;

      if (!chSubgroups.length) {
        const bandEnd = layoutBand(chScenes, chEndings, yCursor + 46);
        yCursor = Math.max(bandEnd, yCursor + 80) + CHAPTER_GAP;
        return;
      }

      const { sceneToSgId, endingsBySg, unassignedEndings } = partitionChapterEndingsBySubgroup(
        proj, ch, chSubgroups, chScenes, chEndings
      );
      const unassignedScenes = chScenes.filter((sid) => !sceneToSgId[sid]);
      let chCursor = yCursor + 52;

      if (unassignedScenes.length || unassignedEndings.length) {
        const endU = layoutBand(unassignedScenes, unassignedEndings, chCursor);
        chCursor = endU + SUBGROUP_GAP;
      }

      chSubgroups.forEach((sg) => {
        const sgScenes = (sg.scenes || []).filter((s) => proj.scenes[s]);
        const sgEndings = endingsBySg[sg.id] || [];
        if (!sgScenes.length && !sgEndings.length) return;
        const endSg = layoutBand(sgScenes, sgEndings, chCursor + 36);
        chCursor = endSg + SUBGROUP_GAP;
      });

      yCursor = Math.max(chCursor - SUBGROUP_GAP, yCursor + 90) + CHAPTER_GAP;
    });

    let extraX = 96;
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
  let saveTimer = null;
  let vpRafId = 0;
  let dragRafId = 0;
  let navSearchTimer = null;

  const scheduleRaf = (fn) => (typeof requestAnimationFrame === 'function' ? requestAnimationFrame(fn) : (fn(), 0));
  const cancelRaf = (id) => { if (id && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(id); };
  const makeFrag = () => (typeof document.createDocumentFragment === 'function' ? document.createDocumentFragment() : null);
  const closestMatch = (el, sel) => (el && typeof el.closest === 'function' ? el.closest(sel) : null);

  function scheduleViewportTransform() {
    if (vpRafId) return;
    vpRafId = scheduleRaf(() => {
      vpRafId = 0;
      const vp = document.getElementById('umlViewport');
      if (vp) vp.style.transform = `translate(${state.uml.panX}px, ${state.uml.panY}px) scale(${state.uml.zoom})`;
    });
  }

  function saveLocal(markDirty = true, skipStatus = false) {
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    state.dirty = Boolean(markDirty);
    const snap = JSON.stringify(state.project);
    if (!isUndoing) {
      if (undoStack[undoStack.length - 1] !== snap) {
        undoStack.push(snap);
        if (undoStack.length > 25) undoStack.shift();
      }
    }
    try {
      localStorage.setItem(STORAGE_KEY, snap);
      localStorage.setItem(STORAGE_DIRTY_KEY, state.dirty ? '1' : '0');
    } catch (_e) {}
    if (!skipStatus) updateStatusCounts();
  }

  function scheduleSaveLocal(markDirty = true) {
    state.dirty = Boolean(markDirty);
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = null;
      saveLocal(state.dirty, true);
    }, 450);
  }

  function flushSaveLocal() {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
      saveLocal(state.dirty, true);
    }
  }

  function undoLast() {
    flushSaveLocal();
    if (undoStack.length < 2) { setStatus('Nothing to undo.', 'warn'); return; }
    undoStack.pop();
    const prev = undoStack[undoStack.length - 1];
    isUndoing = true;
    try {
      state.project = JSON.parse(prev);
      normalizeProjectMeta(state.project);
      try { localStorage.setItem(STORAGE_KEY, prev); } catch (_e) {}
      renderUml();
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
          normalizeProjectMeta(parsed);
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

  // ---------- Status ----------
  function updateStatusCounts() {
    const p = state.project;
    const sgCount = (p.subgroups || []).length;
    document.getElementById('statusRight').textContent = `Scenes: ${Object.keys(p.scenes || {}).length} | Endings: ${Object.keys(p.endings || {}).length} | Chapters: ${(p.chapters || []).length}${sgCount ? ` | Subgroups: ${sgCount}` : ''}`;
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

  function findCanvasNodeEl(id) {
    const layer = document.getElementById('umlNodesLayer');
    if (!layer || typeof layer.querySelector !== 'function') return null;
    try { return layer.querySelector(`.uml-node[data-id="${CSS.escape(id)}"]`); } catch (_e) { return null; }
  }

  function buildInfBadgeHtml(sid, infCnt, isMutedInf, isSel) {
    if (!infCnt || (!isMutedInf && !isSel)) return '';
    return `<button type="button" class="uml-inf-badge ${isMutedInf ? 'muted' : ''}" data-inf-toggle="${escAttr(sid)}" title="${isMutedInf ? 'Outgoing green flag lines hidden (click to show)' : 'Outgoing green flag lines visible (click to hide)'}">${isMutedInf ? '🚫' : '⚡'} ${infCnt}</button>`;
  }

  function patchSceneNodeOnCanvas(sid) {
    const p = state.project;
    const sc = p.scenes && p.scenes[sid];
    const el = findCanvasNodeEl(sid);
    if (!sc || !el) return;
    const hdrTitle = el.querySelector('.uml-node-hdr > span:first-child');
    if (hdrTitle) hdrTitle.textContent = sc.ending_title || sid;
    const bodyEl = el.querySelector('.uml-node-body');
    if (bodyEl) {
      const txt = (sc.text && sc.text[0] && sc.text[0].value) || '(empty text)';
      if (sc.is_ending) {
        bodyEl.innerHTML = `${escHtml(txt)}${renderNodeStickerBadge(sc.sticker)}`;
      } else {
        bodyEl.textContent = txt;
      }
    }
  }

  function patchEndingNodeOnCanvas(eid) {
    const p = state.project;
    const e = p.endings && p.endings[eid];
    const el = findCanvasNodeEl(eid);
    if (e && el) {
      const hdrTitle = el.querySelector('.uml-node-hdr > span:first-child');
      if (hdrTitle) hdrTitle.textContent = e.ending_title || eid;
      const bodyEl = el.querySelector('.uml-node-body');
      if (bodyEl) bodyEl.innerHTML = `${escHtml(e.ending || '(ending text)')}${renderNodeStickerBadge(e.sticker)}`;
    }
    const navList = document.getElementById('umlNavList');
    if (e && navList && typeof navList.querySelector === 'function') {
      try {
        const navSpan = navList.querySelector(`.nav-item[data-nav-id="${CSS.escape(eid)}"] > span:first-child`);
        if (navSpan) navSpan.textContent = e.ending_title || eid;
      } catch (_e) {}
    }
  }

  function patchEdgeLabelOnCanvas(sid, oi, labelText) {
    const lbl = labelText || `Option ${oi + 1}`;
    const el = findCanvasNodeEl(sid);
    if (el && typeof el.querySelector === 'function') {
      const chip = el.querySelector(`.uml-opt-chip[data-oi="${oi}"]`);
      if (chip) chip.textContent = lbl;
    }
    const svg = document.getElementById('umlSvg');
    if (svg && typeof svg.querySelectorAll === 'function') {
      const shortLbl = lbl.length > 22 ? lbl.slice(0, 21) + '…' : lbl;
      const w = Math.max(56, shortLbl.length * 6.5 + 14);
      const hw = w / 2;
      svg.querySelectorAll(`.edge-pill[data-edge-opt="${CSS.escape(`${sid}|${oi}`)}"]`).forEach((g) => {
        const rect = g.querySelector('rect');
        const txt = g.querySelector('text');
        if (rect && txt) {
          const cx = Number(txt.getAttribute('x')) || 0;
          rect.setAttribute('x', String(cx - hw));
          rect.setAttribute('width', String(w));
          txt.textContent = shortLbl;
        }
      });
    }
  }

  function renderUml() {
    autoLayoutProject(state.project);
    renderUmlNav();
    renderUmlCanvas();
    renderUmlInspector();
    updateStatusCounts();
  }

  function renderUmlSelectionOnly() {
    const p = state.project;
    const nodesLayer = document.getElementById('umlNodesLayer');
    const renderedOk = state.uml.renderedForCount === (Object.keys(p.scenes).length + Object.keys(p.endings).length) &&
      nodesLayer && nodesLayer.children && nodesLayer.children.length > 0;
    if (!renderedOk) {
      renderUml();
      return;
    }

    const sel = state.uml.selection;
    const selNodeId = (sel.type === 'scene' || sel.type === 'ending') ? sel.id : null;
    const allInfEdges = getFlagInfluenceEdges();
    const visibleInfEdges = allInfEdges.filter((inf) => !inf.hidden);
    const infOutCountByNode = {};
    allInfEdges.forEach((inf) => { infOutCountByNode[inf.from] = (infOutCountByNode[inf.from] || 0) + inf.vars.length; });

    const connOutIds = new Set();
    const connInIds = new Set();
    const connInfIds = new Set();
    if (selNodeId) {
      getAllUmlEdges().forEach((e) => {
        if (e.from === selNodeId) connOutIds.add(e.to);
        if (e.to === selNodeId) connInIds.add(e.from);
      });
      if (state.uml.showInfluence) {
        visibleInfEdges.forEach((inf) => {
          if (inf.from === selNodeId) connInfIds.add(inf.to);
          if (inf.to === selNodeId) connInfIds.add(inf.from);
        });
      }
    }

    const children = nodesLayer.children;
    for (let i = 0; i < children.length; i++) {
      const el = children[i];
      const id = el.dataset && el.dataset.id;
      if (!id) continue;
      const isSel = id === selNodeId;
      el.classList.toggle('selected', isSel);
      el.classList.toggle('connected-out', !isSel && connOutIds.has(id));
      el.classList.toggle('connected-in', !isSel && connInIds.has(id));
      el.classList.toggle('connected-inf', !isSel && !connOutIds.has(id) && !connInIds.has(id) && connInfIds.has(id));
      el.classList.toggle('dimmed', Boolean(selNodeId) && !isSel && !connOutIds.has(id) && !connInIds.has(id) && !connInfIds.has(id));

      if (p.scenes[id]) {
        const slot = el.querySelector('[data-badge-slot]');
        if (slot) {
          const isEnd = Boolean(p.scenes[id].is_ending);
          const pill = isEnd
            ? `<span class="nav-pill ${p.scenes[id].is_victory !== false ? 'win' : 'end'}">${p.scenes[id].is_victory !== false ? 'Victory' : 'Ending'}</span>`
            : '<span class="nav-pill">Scene</span>';
          const infCnt = infOutCountByNode[id] || 0;
          const isMuted = Boolean((p.hiddenInfluenceFrom || {})[id]);
          slot.innerHTML = buildInfBadgeHtml(id, infCnt, isMuted, isSel) + pill;
        }
      }
    }

    const chLayer = document.getElementById('umlChaptersLayer');
    if (chLayer && chLayer.children) {
      const sgSelId = sel.type === 'subgroup' ? sel.id : '';
      for (let i = 0; i < chLayer.children.length; i++) {
        const box = chLayer.children[i];
        if (box.dataset && box.dataset.sgId) box.classList.toggle('selected', box.dataset.sgId === sgSelId);
      }
    }

    const navList = document.getElementById('umlNavList');
    if (navList && navList.children) {
      for (let i = 0; i < navList.children.length; i++) {
        const item = navList.children[i];
        if (item.dataset && item.dataset.navId) {
          item.classList.toggle('active', item.dataset.navId === selNodeId);
        }
      }
    }

    renderUmlEdges(allInfEdges);
    renderUmlInspector();
  }

  function renderUmlNav() {
    const list = document.getElementById('umlNavList');
    const q = state.uml.search.trim().toLowerCase();
    const p = state.project;
    const sel = state.uml.selection;
    list.innerHTML = '';
    const frag = makeFrag();
    const target = frag || list;

    const secS = document.createElement('div');
    secS.className = 'nav-sec';
    secS.textContent = `Scenes (${Object.keys(p.scenes).length})`;
    target.appendChild(secS);

    Object.entries(p.scenes).forEach(([sid, sc]) => {
      if (q && !sid.toLowerCase().includes(q) && !(sc.ending_title || '').toLowerCase().includes(q)) {
        const txtMatch = (sc.text || []).some((t) => String(t.value || '').toLowerCase().includes(q));
        if (!txtMatch) return;
      }
      const item = document.createElement('div');
      item.className = `nav-item ${sel.type === 'scene' && sel.id === sid ? 'active' : ''}`;
      item.dataset.navId = sid;
      const badge = sc.is_ending ? `<span class="nav-pill ${sc.is_victory !== false ? 'win' : 'end'}">${sc.is_victory !== false ? 'Win' : 'End'}</span>` : `<span class="nav-pill">${(sc.options || []).length}</span>`;
      item.innerHTML = `<span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escHtml(sc.ending_title || sid)}</span>${badge}`;
      target.appendChild(item);
    });

    const secE = document.createElement('div');
    secE.className = 'nav-sec';
    secE.textContent = `Endings & Fails (${Object.keys(p.endings).length})`;
    target.appendChild(secE);

    Object.entries(p.endings).forEach(([eid, e]) => {
      if (q && !eid.toLowerCase().includes(q) && !(e.ending_title || '').toLowerCase().includes(q)) return;
      const item = document.createElement('div');
      item.className = `nav-item ${sel.type === 'ending' && sel.id === eid ? 'active' : ''}`;
      item.dataset.navId = eid;
      item.innerHTML = `<span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escHtml(e.ending_title || eid)}</span><span class="nav-pill ${e.isVictory ? 'win' : 'end'}">${e.isVictory ? 'Win' : 'End'}</span>`;
      target.appendChild(item);
    });
    if (frag) list.appendChild(frag);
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
      const vp = document.getElementById('umlViewport');
      if (vp) vp.style.transform = `translate(${state.uml.panX}px, ${state.uml.panY}px) scale(${state.uml.zoom})`;
    }
    renderUmlSelectionOnly();
  }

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

  function renderUmlCanvas() {
    const p = state.project;
    normalizeProjectMeta(p);
    const vp = document.getElementById('umlViewport');
    vp.style.transform = `translate(${state.uml.panX}px, ${state.uml.panY}px) scale(${state.uml.zoom})`;

    // Chapters & Visual Subgroups
    const chLayer = document.getElementById('umlChaptersLayer');
    chLayer.innerHTML = '';
    const chFrag = makeFrag();
    const chTarget = chFrag || chLayer;
    const sel = state.uml.selection;

    p.chapters.forEach((ch, cidx) => {
      const chScenes = (ch.scenes || []).filter((s) => p.scenes[s]);
      const chEndings = Object.keys(p.endings).filter((e) => p.endings[e].chapterId === ch.id);
      const chSubgroups = (p.subgroups || []).filter((sg) => sg.chapterId === ch.id);
      const ids = [...chScenes, ...chEndings].filter((id) => p.layout[id]);
      if (!ids.length && !chSubgroups.length) return;

      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      ids.forEach((id) => {
        const pos = p.layout[id];
        minX = Math.min(minX, pos.x);
        minY = Math.min(minY, pos.y);
        maxX = Math.max(maxX, pos.x + 245);
        maxY = Math.max(maxY, pos.y + estimateNodeHeight(p, id));
      });
      if (!ids.length) {
        minX = 96;
        minY = 80 + cidx * 160;
        maxX = 340;
        maxY = minY + 70;
      }

      const { endingsBySg } = partitionChapterEndingsBySubgroup(p, ch, chSubgroups, chScenes, chEndings);
      const sgBoxes = [];
      let emptyCursorY = maxY + 34;

      chSubgroups.forEach((sg, sgIdx) => {
        const sgNodeIds = [...(sg.scenes || []), ...(endingsBySg[sg.id] || [])].filter((id) => p.layout[id]);
        let sMinX, sMinY, sMaxX, sMaxY;
        if (sgNodeIds.length) {
          sMinX = Infinity; sMinY = Infinity; sMaxX = -Infinity; sMaxY = -Infinity;
          sgNodeIds.forEach((id) => {
            const pos = p.layout[id];
            sMinX = Math.min(sMinX, pos.x);
            sMinY = Math.min(sMinY, pos.y);
            sMaxX = Math.max(sMaxX, pos.x + 245);
            sMaxY = Math.max(sMaxY, pos.y + estimateNodeHeight(p, id));
          });
          sMinX -= 16; sMinY -= 32; sMaxX += 16; sMaxY += 16;
        } else {
          sMinX = minX; sMinY = emptyCursorY;
          sMaxX = sMinX + 260; sMaxY = sMinY + 46;
          emptyCursorY += 56;
        }
        minX = Math.min(minX, sMinX);
        minY = Math.min(minY, sMinY);
        maxX = Math.max(maxX, sMaxX);
        maxY = Math.max(maxY, sMaxY);

        const sBox = document.createElement('div');
        const tone = sg.tone !== undefined ? Math.abs(Number(sg.tone)) % 6 : sgIdx % 6;
        const isSel = sel.type === 'subgroup' && sel.id === sg.id;
        sBox.className = `uml-subgroup-box${isSel ? ' selected' : ''}`;
        sBox.dataset.tone = String(tone);
        sBox.dataset.sgId = sg.id;
        sBox.style.left = `${sMinX}px`;
        sBox.style.top = `${sMinY}px`;
        sBox.style.width = `${sMaxX - sMinX}px`;
        sBox.style.height = `${sMaxY - sMinY}px`;

        const sHdr = document.createElement('div');
        sHdr.className = 'uml-subgroup-hdr';
        sHdr.dataset.sgId = sg.id;
        sHdr.textContent = `${sg.title} (${(sg.scenes || []).length})`;
        sHdr.title = 'Click to edit subgroup or assign scenes';
        sBox.appendChild(sHdr);
        sgBoxes.push(sBox);
      });

      const box = document.createElement('div');
      box.className = 'uml-chapter-box';
      box.style.left = `${minX - 24}px`;
      box.style.top = `${minY - 40}px`;
      box.style.width = `${maxX - minX + 48}px`;
      box.style.height = `${maxY - minY + 64}px`;
      const hdr = document.createElement('div');
      hdr.className = 'uml-chapter-hdr';
      hdr.dataset.chapIdx = String(cidx);
      hdr.textContent = ch.title;
      hdr.title = 'Click to edit chapter & subgroups';
      box.appendChild(hdr);
      chTarget.appendChild(box);
      sgBoxes.forEach((sb) => chTarget.appendChild(sb));
    });
    if (chFrag) chLayer.appendChild(chFrag);

    // Nodes
    const nodesLayer = document.getElementById('umlNodesLayer');
    nodesLayer.innerHTML = '';
    const nFrag = makeFrag();
    const nTarget = nFrag || nodesLayer;

    const selNodeId = (sel.type === 'scene' || sel.type === 'ending') ? sel.id : null;
    const allInfEdges = getFlagInfluenceEdges();
    const visibleInfEdges = allInfEdges.filter((inf) => !inf.hidden);
    const infOutCountByNode = {};
    allInfEdges.forEach((inf) => {
      infOutCountByNode[inf.from] = (infOutCountByNode[inf.from] || 0) + inf.vars.length;
    });

    const connOutIds = new Set();
    const connInIds = new Set();
    const connInfIds = new Set();
    if (selNodeId) {
      getAllUmlEdges().forEach((e) => {
        if (e.from === selNodeId) connOutIds.add(e.to);
        if (e.to === selNodeId) connInIds.add(e.from);
      });
      if (state.uml.showInfluence) {
        visibleInfEdges.forEach((inf) => {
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

      const infCnt = infOutCountByNode[sid] || 0;
      const isMutedInf = Boolean((p.hiddenInfluenceFrom || {})[sid]);
      const infBadge = buildInfBadgeHtml(sid, infCnt, isMutedInf, sel.type === 'scene' && sel.id === sid);

      el.innerHTML = `
        <div class="uml-node-hdr">
          <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escHtml(sc.ending_title || sid)}</span>
          <span data-badge-slot="1" style="display:inline-flex;align-items:center;gap:4px;flex:none;">${infBadge}${pill}</span>
        </div>
        <div class="uml-node-body">${escHtml(txt)}${sc.is_ending ? renderNodeStickerBadge(sc.sticker) : ''}</div>
        ${(sc.options || []).length ? `<div class="uml-node-opts">${optChips}${more}</div>` : ''}
        <div class="uml-port" title="Click or drag to link to another node"></div>
      `;
      nTarget.appendChild(el);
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
      nTarget.appendChild(el);
    });

    if (nFrag) nodesLayer.appendChild(nFrag);
    state.uml.renderedForCount = Object.keys(p.scenes).length + Object.keys(p.endings).length;
    renderUmlEdges(allInfEdges);
  }

  function getFlagInfluenceEdges() {
    const p = state.project;
    const writers = {};
    const readers = {};
    const addMap = (map, varName, sid) => {
      if (!varName || varName === 'scene') return;
      (map[varName] = map[varName] || new Set()).add(sid);
    };
    const writeRe = /(?:state|meta)\['([a-zA-Z0-9_]+)'\]\s*(?:\+=|-=|=)/g;
    const readRe = /(?:state|meta)\['([a-zA-Z0-9_]+)'\]|(?:state|meta)\.get\('([a-zA-Z0-9_]+)'/g;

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
          if (r.endingRef && p.endings[r.endingRef] && p.endings[r.endingRef].secret && p.endings[r.endingRef].secret.flag) {
            addMap(writers, String(p.endings[r.endingRef].secret.flag), sid);
          }
          if (r.condition) {
            for (const m of String(r.condition).matchAll(readRe)) addMap(readers, m[1] || m[2], sid);
          }
        });
      });
    });

    const bundled = new Map();
    const hiddenMap = p.hiddenInfluenceFrom || {};
    Object.entries(writers).forEach(([varName, wSet]) => {
      const rSet = readers[varName];
      if (!rSet) return;
      wSet.forEach((from) => {
        rSet.forEach((to) => {
          if (from === to) return;
          const pairKey = `${from}::${to}`;
          let entry = bundled.get(pairKey);
          if (!entry) {
            entry = { from, to, vars: [], hidden: Boolean(hiddenMap[from]) };
            bundled.set(pairKey, entry);
          }
          if (!entry.vars.includes(varName)) entry.vars.push(varName);
        });
      });
    });

    const out = Array.from(bundled.values()).map((entry) => {
      entry.vars.sort();
      const shortVars = entry.vars.slice(0, 2).join(', ') + (entry.vars.length > 2 ? ` +${entry.vars.length - 2}` : '');
      return {
        from: entry.from,
        to: entry.to,
        vars: entry.vars,
        varName: shortVars,
        allVarsLabel: entry.vars.join(', '),
        hidden: entry.hidden,
      };
    });
    out.sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to));
    return out;
  }

  function renderUmlEdges(precomputedInfEdges = null) {
    const svg = document.getElementById('umlSvg');
    const p = state.project;
    const edges = getAllUmlEdges();
    const selNodeId = (state.uml.selection.type === 'scene' || state.uml.selection.type === 'ending') ? state.uml.selection.id : null;

    const svgParts = [
      '<defs><marker id="umlArr" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 1 L 10 5 L 0 9 z" fill="#64748b"/></marker><marker id="infArr" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 1 L 10 5 L 0 9 z" fill="#10b981"/></marker></defs>'
    ];
    const pillParts = [];
    const placedChoicePills = [];
    const pairTotals = {};
    edges.forEach((e) => {
      const k = `${e.from}->${e.to}`;
      pairTotals[k] = (pairTotals[k] || 0) + 1;
    });
    const pairSeen = {};

    edges.forEach((e) => {
      const a = p.layout[e.from];
      const b = p.layout[e.to];
      if (!a || !b) return;
      const pk = `${e.from}->${e.to}`;
      const pIdx = pairSeen[pk] || 0;
      pairSeen[pk] = pIdx + 1;
      const pTot = pairTotals[pk] || 1;
      const pOff = pTot > 1 ? (pIdx - (pTot - 1) / 2) : 0;

      const x1 = a.x + 245;
      const y1 = a.y + 52 + (e.optIndex % 4) * 18;
      const x2 = b.x;
      const y2 = b.y + 52 + pOff * 22;
      let d, mx, my;
      if (x2 >= x1 - 10) {
        const dx = Math.max(60, (x2 - x1) * 0.45);
        const arcShift = pOff * 26;
        d = `M ${x1} ${y1} C ${x1 + dx} ${y1 + arcShift}, ${x2 - dx} ${y2 + arcShift}, ${x2} ${y2}`;
        mx = (x1 + x2) / 2;
        my = (y1 + y2) / 2 + arcShift * 0.6;
      } else {
        const topY = Math.min(a.y, b.y) - 55 - (e.optIndex % 3) * 24 - pIdx * 16;
        d = `M ${x1} ${y1} C ${x1 + 70} ${topY}, ${x2 - 70} ${topY}, ${x2} ${y2}`;
        mx = (x1 + x2) / 2;
        my = topY + 12;
      }
      const selected = isEdgeSelected(e);
      const isOut = selNodeId && e.from === selNodeId;
      const isIn = selNodeId && e.to === selNodeId;
      const isConnected = isOut || isIn;
      const dimCls = selNodeId && !isConnected ? 'dimmed' : '';
      const edgeAttr = escAttr(`${e.from}|${e.optIndex}|${e.ruleIndex}`);
      const optAttr = escAttr(`${e.from}|${e.optIndex}`);

      svgParts.push(`<path d="${d}" class="uml-edge-hit" data-edge="${edgeAttr}"/>`);
      svgParts.push(`<path d="${d}" class="uml-edge ${e.isVictory ? 'to-victory' : e.isEnding ? 'to-ending' : ''} ${selected ? 'selected' : ''} ${isOut ? 'connected-out' : ''} ${isIn ? 'connected-in' : ''} ${dimCls}" marker-end="url(#umlArr)"/>`);

      const shortLbl = e.label.length > 22 ? e.label.slice(0, 21) + '…' : e.label;
      const w = Math.max(56, shortLbl.length * 6.5 + 14);
      const hw = w / 2, hh = 10;
      let py = my;
      let tries = 0;
      while (tries < 10 && placedChoicePills.some((q) => !(mx + hw < q.x - q.hw || mx - hw > q.x + q.hw || py + hh < q.y - q.hh || py - hh > q.y + q.hh))) {
        py += 22;
        tries++;
      }
      placedChoicePills.push({ x: mx, y: py, hw, hh });
      pillParts.push(`<g class="edge-pill ${selected ? 'selected' : ''} ${isConnected ? 'connected' : ''} ${dimCls}" data-edge="${edgeAttr}" data-edge-opt="${optAttr}"><rect x="${mx - hw}" y="${py - 10}" width="${w}" height="20"/><text x="${mx}" y="${py}">${escHtml(shortLbl)}</text></g>`);
    });

    // Bundled, port-distributed, interval-tracked green Flag Influence edges
    if (state.uml.showInfluence) {
      const sourceInf = precomputedInfEdges || getFlagInfluenceEdges();
      const visInf = sourceInf.filter((inf) => !inf.hidden && p.layout[inf.from] && p.layout[inf.to]);

      const outSlots = {};
      const inSlots = {};
      visInf.forEach((inf) => {
        (outSlots[inf.from] = outSlots[inf.from] || []).push(inf);
        (inSlots[inf.to] = inSlots[inf.to] || []).push(inf);
      });
      Object.values(outSlots).forEach((arr) => {
        arr.sort((a, b) => (p.layout[a.to].x - p.layout[b.to].x) || (p.layout[a.to].y - p.layout[b.to].y));
      });
      Object.values(inSlots).forEach((arr) => {
        arr.sort((a, b) => (p.layout[a.from].x - p.layout[b.from].x) || (p.layout[a.from].y - p.layout[b.from].y));
      });

      const outIdxMap = new Map();
      const inIdxMap = new Map();
      Object.values(outSlots).forEach((arr) => arr.forEach((inf, idx) => outIdxMap.set(inf, { idx, n: arr.length })));
      Object.values(inSlots).forEach((arr) => arr.forEach((inf, idx) => inIdxMap.set(inf, { idx, n: arr.length })));

      const sortedInf = [...visInf].sort((a, b) => {
        const spanA = Math.abs(p.layout[a.to].x - p.layout[a.from].x);
        const spanB = Math.abs(p.layout[b.to].x - p.layout[b.from].x);
        return spanA - spanB || p.layout[a.from].y - p.layout[b.from].y;
      });

      const placedTracks = [];
      const placedGutterX = [];
      const placedPills = [];

      sortedInf.forEach((inf) => {
        const a = p.layout[inf.from], b = p.layout[inf.to];
        const ha = estimateNodeHeight(p, inf.from), hb = estimateNodeHeight(p, inf.to);
        const oInfo = outIdxMap.get(inf) || { idx: 0, n: 1 };
        const iInfo = inIdxMap.get(inf) || { idx: 0, n: 1 };

        const isConn = selNodeId && (inf.from === selNodeId || inf.to === selNodeId);
        const dimCls = selNodeId && !isConn ? 'dimmed' : '';

        let d, mx, my;
        if (Math.abs(a.x - b.x) < 42) {
          const yStart = a.y + 30 + (oInfo.idx % 3) * 14;
          const yEnd = b.y + 30 + (iInfo.idx % 3) * 14;
          const xStart = a.x;
          const xEnd = b.x;
          const spanTop = Math.min(yStart, yEnd) - 10;
          const spanBot = Math.max(yStart, yEnd) + 10;
          let gutterX = Math.min(xStart, xEnd) - 34;
          while (placedGutterX.some((g) => Math.abs(g.x - gutterX) < 12 && !(spanBot < g.t || spanTop > g.b))) {
            gutterX -= 13;
          }
          placedGutterX.push({ x: gutterX, t: spanTop, b: spanBot });
          d = `M ${xStart} ${yStart} C ${gutterX} ${yStart}, ${gutterX} ${yEnd}, ${xEnd} ${yEnd}`;
          mx = 0.125 * (xStart + xEnd) + 0.75 * gutterX;
          my = (yStart + yEnd) / 2;
        } else {
          const x1 = a.x + 36 + (172 * (oInfo.idx + 0.5)) / oInfo.n;
          const y1 = a.y + ha;
          const x2 = b.x + 36 + (172 * (iInfo.idx + 0.5)) / iInfo.n;
          const y2 = b.y + hb;
          const segL = Math.min(x1, x2) - 20;
          const segR = Math.max(x1, x2) + 20;
          let trackY = Math.max(y1, y2) + 22;
          while (placedTracks.some((t) => Math.abs(t.y - trackY) < 12 && !(segR < t.l || segL > t.r))) {
            trackY += 13;
          }
          placedTracks.push({ y: trackY, l: segL, r: segR });
          d = `M ${x1} ${y1} C ${x1} ${trackY}, ${x2} ${trackY}, ${x2} ${y2}`;
          mx = (x1 + x2) / 2;
          my = 0.125 * (y1 + y2) + 0.75 * trackY;
        }

        svgParts.push(`<path d="${d}" class="uml-edge influence ${isConn ? 'connected' : ''} ${dimCls}" marker-end="url(#infArr)"/>`);

        if (isConn) {
          const lbl = `flag: ${inf.varName}`;
          const w = Math.max(58, lbl.length * 6.5 + 14);
          const hw = w / 2, hh = 11;
          let py = my - 4;
          let tries = 0;
          while (tries < 12 && placedPills.some((q) => !(mx + hw < q.x - q.hw || mx - hw > q.x + q.hw || py + hh < q.y - q.hh || py - hh > q.y + q.hh))) {
            py += 23;
            tries++;
          }
          placedPills.push({ x: mx, y: py, hw, hh });
          pillParts.push(`<g class="edge-pill connected"><title>${escHtml(inf.allVarsLabel || inf.varName)}</title><rect x="${mx - hw}" y="${py - 10}" width="${w}" height="20" style="stroke:#10b981;fill:#0f261e;"/><text x="${mx}" y="${py}" style="fill:#6ee7b7;">${escHtml(lbl)}</text></g>`);
        }
      });
    }

    svg.innerHTML = svgParts.join('') + pillParts.join('');
  }

  function onUmlNodeMouseDown(ev, id, elOverride = null) {
    ev.stopPropagation();
    const p = state.project;
    if (ev.target && ev.target.classList && ev.target.classList.contains('uml-port')) {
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
    state.uml.dragging = {
      id,
      el: elOverride || findCanvasNodeEl(id),
      infCache: null,
      moved: false,
      startX: ev.clientX,
      startY: ev.clientY,
      origX: pos.x,
      origY: pos.y,
    };
    renderUmlSelectionOnly();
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
    if (sel.type === 'subgroup') {
      const sg = (p.subgroups || []).find((g) => g.id === sel.id);
      if (sg) {
        titleEl.textContent = `Subgroup: ${sg.title}`;
        renderSubgroupInspector(bodyEl, sg.id);
        return;
      }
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

    const optTextCond = (opt.text && opt.text[0] && opt.text[0].condition) || '';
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
        <label class="field-lbl">Show Button Only When (optional Python condition)</label>
        <input id="edgeOptCond" type="text" value="${escAttr(optTextCond)}" placeholder="Always visible (or e.g. meta.get('mx_reboot'))">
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
      scheduleSaveLocal();
      patchEdgeLabelOnCanvas(sid, oi, e.target.value);
    };
    document.getElementById('edgeOptCond').onchange = (e) => {
      if (!opt.text || !opt.text.length) opt.text = [{ default: true, value: '' }];
      const cond = e.target.value.trim();
      if (cond) {
        opt.text[0].condition = cond;
        delete opt.text[0].default;
      } else {
        delete opt.text[0].condition;
        opt.text[0].default = true;
      }
      saveLocal();
      renderUml();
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
        scheduleSaveLocal();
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
      scheduleSaveLocal();
      if (targetMeta && targetMeta.type === 'ending') patchEndingNodeOnCanvas(targetMeta.id);
      else if (targetMeta && targetMeta.type === 'scene') patchSceneNodeOnCanvas(targetMeta.id);
    };

    mountStickerPreview(prevEl, capEl, targetObj.sticker || '');
    parentCard.appendChild(box);
  }

  function renderSceneInspector(ed, sid) {
    const p = state.project;
    normalizeProjectMeta(p);
    const sc = p.scenes[sid];
    const chapObj = p.chapters.find((c) => (c.scenes || []).includes(sid));
    const curChapId = chapObj ? chapObj.id : '';
    const chapOpts = p.chapters.map((c) => `<option value="${escAttr(c.id)}" ${c.id === curChapId ? 'selected' : ''}>${escHtml(c.title)}</option>`).join('');
    const chapSubgroups = (p.subgroups || []).filter((sg) => sg.chapterId === curChapId);
    const curSg = getSceneSubgroup(p, sid);
    const sgOpts = chapSubgroups.map((sg) => `<option value="${escAttr(sg.id)}" ${curSg && curSg.id === sg.id ? 'selected' : ''}>${escHtml(sg.title)}</option>`).join('');
    const outInfCnt = getFlagInfluenceEdges().filter((inf) => inf.from === sid).reduce((acc, inf) => acc + inf.vars.length, 0);
    const isMutedInf = Boolean((p.hiddenInfluenceFrom || {})[sid]);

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
        <label class="field-lbl">Visual Subgroup (layout only — not exported to quest JSON)</label>
        <div class="row">
          <select id="scSgSel" class="col" ${!curChapId ? 'disabled' : ''}>
            <option value="">(no subgroup)</option>
            ${sgOpts}
          </select>
          <button id="btnScNewSg" class="sm" type="button" title="Create subgroup in this chapter">+ Sub</button>
        </div>
        <label class="chk-row" style="margin-top:2px;">
          <input id="scMuteInfChk" type="checkbox" ${isMutedInf ? 'checked' : ''}>
          <span>Hide outgoing green flag lines (${outInfCnt})</span>
        </label>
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
      (p.subgroups || []).forEach((sg) => {
        if (sg.chapterId !== chId) sg.scenes = (sg.scenes || []).filter((s) => s !== sid);
      });
      saveLocal();
      renderUml();
    };
    document.getElementById('scSgSel').onchange = (e) => {
      assignSceneToSubgroup(p, sid, e.target.value);
      p.layout = {};
      autoLayoutProject(p);
      saveLocal();
      renderUml();
    };
    document.getElementById('btnScNewSg').onclick = () => {
      const sg = addSubgroupQuick(curChapId || null, sid);
      if (sg) setStatus(`Created subgroup "${sg.title}" with "${sid}".`, 'ok');
    };
    document.getElementById('scMuteInfChk').onchange = (e) => {
      p.hiddenInfluenceFrom = p.hiddenInfluenceFrom || {};
      if (e.target.checked) p.hiddenInfluenceFrom[sid] = true;
      else delete p.hiddenInfluenceFrom[sid];
      saveLocal();
      renderUml();
    };
    document.getElementById('scImgInp').oninput = (e) => {
      const val = e.target.value.trim();
      if (val) sc.image = val; else delete sc.image;
      const src = resolveMediaSrc(val);
      document.getElementById('scImgPrev').innerHTML = src ? `<img src="${escAttr(src)}" style="max-width:100%;max-height:130px;border-radius:8px;margin-top:4px;border:1px solid var(--border);" onerror="this.style.display='none'">` : '';
      scheduleSaveLocal();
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
      ta.oninput = (e) => {
        t.value = e.target.value;
        scheduleSaveLocal();
        if (ti === 0) patchSceneNodeOnCanvas(sid);
      };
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

    const allInfEdges = getFlagInfluenceEdges();
    const infEdges = allInfEdges.filter((inf) => inf.from === nodeId || inf.to === nodeId);
    const outInf = infEdges.filter((inf) => inf.from === nodeId);
    const isMutedSelf = Boolean((p.hiddenInfluenceFrom || {})[nodeId]);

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

    if (infEdges.length || isMutedSelf) {
      const fCard = document.createElement('div');
      fCard.className = 'card';
      const toggleLabel = isMutedSelf ? 'Show outgoing' : 'Mute outgoing';
      const toggleBtnHtml = outInf.length || isMutedSelf
        ? `<button id="btnToggleInfFromNode" class="sm ${isMutedSelf ? 'primary' : ''}" type="button">${toggleLabel}</button>`
        : '';
      fCard.innerHTML = `<div class="card-hdr"><span>Flag Influences (${infEdges.length})${isMutedSelf ? ' — muted' : ''}</span>${toggleBtnHtml}</div><div id="infLinksBox" style="display:flex;flex-direction:column;gap:5px;"></div>`;
      const fBox = fCard.querySelector('#infLinksBox');
      if (!infEdges.length) {
        fBox.innerHTML = `<div style="font-size:11.5px;color:var(--muted);">Outgoing flag lines muted for this scene.</div>`;
      } else {
        infEdges.slice(0, 32).forEach((inf) => {
          const isWriter = inf.from === nodeId;
          const other = isWriter ? inf.to : inf.from;
          const row = document.createElement('div');
          row.className = 'conn-item inf';
          const varsTxt = inf.allVarsLabel || inf.varName;
          const hiddenNote = inf.hidden ? `<span class="nav-pill" title="Hidden from canvas by source node">hidden</span>` : '';
          row.innerHTML = `<div class="row" style="justify-content:space-between;"><span class="conn-cond" title="${escAttr(varsTxt)}">${isWriter ? 'sets' : 'reads'} <b>${escHtml(varsTxt)}</b></span><span class="row" style="gap:4px;">${hiddenNote}<span class="nav-pill win conn-jump">${isWriter ? '→' : '←'} ${escHtml(other)}</span></span></div>`;
          row.querySelector('.conn-jump').onclick = () => focusUmlNode(other);
          fBox.appendChild(row);
        });
      }
      const toggleBtn = fCard.querySelector('#btnToggleInfFromNode');
      if (toggleBtn) {
        toggleBtn.onclick = () => {
          p.hiddenInfluenceFrom = p.hiddenInfluenceFrom || {};
          if (p.hiddenInfluenceFrom[nodeId]) delete p.hiddenInfluenceFrom[nodeId];
          else p.hiddenInfluenceFrom[nodeId] = true;
          saveLocal();
          renderUml();
        };
      }
      ed.appendChild(fCard);
    }
  }

  function renderEndingInspector(ed, eid) {
    const end = state.project.endings[eid];
    const sec = (end.secret && typeof end.secret === 'object') ? end.secret : null;
    const secWords = sec ? (Array.isArray(sec.words) ? sec.words.join(', ') : String(sec.word || sec.words || '')) : '';
    ed.innerHTML = `
      <div class="card">
        <div class="card-hdr"><span>Ending / Fail Node</span><button id="btnEndDel" class="sm danger" type="button">Delete</button></div>
        <label class="field-lbl">ending_id</label>
        <input id="endIdInp" type="text" value="${escAttr(end.ending_id || eid)}">
        <label class="field-lbl">ending_title (shown in /endings)</label>
        <input id="endTitleInp" type="text" value="${escAttr(end.ending_title || '')}">
        <label class="field-lbl">Ending Text (*italic*, ~~strike~~ supported)</label>
        <textarea id="endBodyInp" rows="5">${escHtml(end.ending || '')}</textarea>
        <label class="field-lbl">Image (path, URL, or Telegram file_id)</label>
        <input id="endImgInp" type="text" value="${escAttr(end.image || '')}" placeholder="e.g. assets/end.png or https://...">
        <div id="endStickerSlot"></div>
        <label class="row"><input id="endCountInp" type="checkbox" ${end.countable !== false ? 'checked' : ''} style="width:auto;"> Count in /endings</label>
        <label class="row"><input id="endWinInp" type="checkbox" ${end.isVictory ? 'checked' : ''} style="width:auto;"> Victory ending</label>
      </div>
      <div class="card">
        <div class="card-hdr"><span>Secret Word Anomaly (Meta Puzzle)</span></div>
        <label class="row"><input id="endSecEnabled" type="checkbox" ${sec ? 'checked' : ''} style="width:auto;"> Enable text-word trigger on this fail</label>
        <div id="endSecBox" style="display:${sec ? 'flex' : 'none'};flex-direction:column;gap:6px;margin-top:6px;">
          <label class="field-lbl">Trigger words (comma-separated, case-insensitive)</label>
          <input id="endSecWords" type="text" value="${escAttr(secWords)}" placeholder="e.g. перезагрузка, reboot">
          <label class="field-lbl">Global meta flag (persists across deaths &amp; restarts)</label>
          <input id="endSecFlag" type="text" value="${escAttr((sec && sec.flag) || '')}" placeholder="e.g. mx_reboot">
          <label class="field-lbl">Rewritten ending text after word is typed</label>
          <textarea id="endSecResolved" rows="4" placeholder="Updated fail text...">${escHtml((sec && sec.resolved_text) || '')}</textarea>
          <div style="font-size:11px;color:var(--muted);">Conditions in any scene/option can check <code>meta.get('${escHtml((sec && sec.flag) || 'flag')}')</code>.</div>
        </div>
      </div>
    `;
    document.getElementById('endIdInp').onchange = (e) => { end.ending_id = e.target.value.trim(); saveLocal(); renderUml(); };
    document.getElementById('endTitleInp').oninput = (e) => { end.ending_title = e.target.value; scheduleSaveLocal(); patchEndingNodeOnCanvas(eid); };
    document.getElementById('endBodyInp').oninput = (e) => { end.ending = e.target.value; scheduleSaveLocal(); patchEndingNodeOnCanvas(eid); };
    document.getElementById('endImgInp').oninput = (e) => { end.image = e.target.value.trim(); scheduleSaveLocal(); };
    document.getElementById('endCountInp').onchange = (e) => { end.countable = e.target.checked; saveLocal(); };
    document.getElementById('endWinInp').onchange = (e) => { end.isVictory = e.target.checked; saveLocal(); renderUml(); };
    document.getElementById('btnEndDel').onclick = () => deleteSelectedUmlNode();
    document.getElementById('endSecEnabled').onchange = (e) => {
      if (e.target.checked) {
        end.secret = end.secret || { words: [], flag: `sec_${eid.replace(/[^a-zA-Z0-9_]/g, '_')}`, resolved_text: end.ending || '' };
      } else {
        delete end.secret;
      }
      saveLocal();
      renderUml();
    };
    const syncSec = () => {
      if (!end.secret) return;
      const rawW = document.getElementById('endSecWords').value;
      end.secret.words = rawW.split(',').map((w) => w.trim()).filter(Boolean);
      end.secret.flag = document.getElementById('endSecFlag').value.trim();
      end.secret.resolved_text = document.getElementById('endSecResolved').value;
      scheduleSaveLocal();
    };
    ['endSecWords', 'endSecFlag', 'endSecResolved'].forEach((id) => {
      const el = document.getElementById(id);
      if (el) el.oninput = syncSec;
    });
    appendStickerEditorBlock(document.getElementById('endStickerSlot'), end, { type: 'ending', id: eid, label: end.ending_title || eid }, 'endStickerInp');
    renderIncomingAndFlagConnections(ed, eid);
  }

  function renderMetaInspector(ed) {
    const p = state.project;
    normalizeProjectMeta(p);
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
        <div class="card-hdr"><span>Chapters &amp; Visual Subgroups</span><button id="btnAddChap" class="sm primary" type="button">+ Chapter</button></div>
        <div id="chapsBox" style="display:flex;flex-direction:column;gap:8px;"></div>
      </div>
    `;
    document.getElementById('metaId').oninput = (e) => { p.questId = e.target.value.trim(); scheduleSaveLocal(); };
    document.getElementById('metaName').oninput = (e) => { p.name = e.target.value; scheduleSaveLocal(); };
    document.getElementById('metaInitMsg').oninput = (e) => { p.initial_message = e.target.value; scheduleSaveLocal(); };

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
      const sync = (debounce = false) => {
        const nk = kInp.value.trim();
        if (!nk) return;
        if (nk !== k) delete p.initial_state[k];
        if (tSel.value === 'bool') p.initial_state[nk] = vInp.value === 'true' || vInp.value === 'True';
        else if (tSel.value === 'num') p.initial_state[nk] = Number(vInp.value) || 0;
        else p.initial_state[nk] = vInp.value;
        if (debounce) scheduleSaveLocal(); else saveLocal();
      };
      kInp.onchange = () => sync(false); tSel.onchange = () => sync(false); vInp.oninput = () => sync(true);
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
      const isFocusedChap = state.uml.selection.type === 'chapter' && state.uml.selection.index === idx;
      if (isFocusedChap) row.style.borderColor = 'var(--chapter)';
      row.innerHTML = `
        <div class="row">
          <input type="text" value="${escAttr(ch.title)}" class="col" placeholder="Chapter title">
          <button class="sm" data-act="addsg" type="button" title="Add visual subgroup in this chapter">+ Sub</button>
          <button class="sm danger" data-act="delch" type="button">&times;</button>
        </div>
        <div class="row">
          <input type="text" value="${escAttr(ch.id)}" style="width:90px;" placeholder="id">
          <select class="col">${scOpts}</select>
        </div>
        <div data-slot="sgs" style="display:flex;flex-wrap:wrap;gap:4px;margin-top:2px;"></div>
      `;
      const titleInp = row.querySelectorAll('input')[0];
      const idInp = row.querySelectorAll('input')[1];
      const startSel = row.querySelector('select');
      const addSgBtn = row.querySelector('[data-act="addsg"]');
      const delBtn = row.querySelector('[data-act="delch"]');
      const sgsSlot = row.querySelector('[data-slot="sgs"]');

      startSel.value = ch.start_scene || ch.scenes[0] || '';
      titleInp.oninput = () => {
        ch.title = titleInp.value;
        scheduleSaveLocal();
        const chLayer = document.getElementById('umlChaptersLayer');
        const hdrEl = chLayer && typeof chLayer.querySelector === 'function'
          ? chLayer.querySelector(`.uml-chapter-hdr[data-chap-idx="${idx}"]`)
          : null;
        if (hdrEl) hdrEl.textContent = ch.title;
      };
      idInp.onchange = () => {
        const oldId = ch.id;
        const newId = idInp.value.trim() || oldId;
        if (newId !== oldId) {
          ch.id = newId;
          (p.subgroups || []).forEach((sg) => { if (sg.chapterId === oldId) sg.chapterId = newId; });
          Object.values(p.endings || {}).forEach((e) => { if (e.chapterId === oldId) e.chapterId = newId; });
          saveLocal();
          renderUml();
        }
      };
      startSel.onchange = () => { ch.start_scene = startSel.value; saveLocal(); };
      addSgBtn.onclick = () => addSubgroupQuick(ch.id);
      delBtn.onclick = () => {
        p.subgroups = (p.subgroups || []).filter((sg) => sg.chapterId !== ch.id);
        p.chapters.splice(idx, 1);
        saveLocal(); renderUml();
      };

      const chSgs = (p.subgroups || []).filter((sg) => sg.chapterId === ch.id);
      chSgs.forEach((sg) => {
        const pillBtn = document.createElement('button');
        pillBtn.type = 'button';
        pillBtn.className = 'sm';
        pillBtn.style.fontSize = '11px';
        pillBtn.textContent = `${sg.title} (${(sg.scenes || []).length})`;
        pillBtn.onclick = () => {
          state.uml.selection = { type: 'subgroup', id: sg.id };
          renderUml();
        };
        sgsSlot.appendChild(pillBtn);
      });
      chapsBox.appendChild(row);
    });
    document.getElementById('btnAddChap').onclick = () => addChapterQuick();
  }

  function renderSubgroupInspector(ed, sgId) {
    const p = state.project;
    normalizeProjectMeta(p);
    const sg = (p.subgroups || []).find((g) => g.id === sgId);
    if (!sg) { renderMetaInspector(ed); return; }
    const ch = p.chapters.find((c) => c.id === sg.chapterId) || { id: sg.chapterId, title: sg.chapterId, scenes: [] };
    const chScenes = (ch.scenes || []).filter((s) => p.scenes[s]);
    const toneNames = ['Auto / Default', 'Sky Blue', 'Emerald', 'Amber', 'Rose', 'Purple', 'Indigo'];
    const toneOpts = toneNames.map((lbl, idx) => {
      const val = idx === 0 ? '' : String(idx - 1);
      const cur = sg.tone === undefined ? '' : String(sg.tone);
      return `<option value="${val}" ${cur === val ? 'selected' : ''}>${escHtml(lbl)}</option>`;
    }).join('');

    ed.innerHTML = `
      <div class="card">
        <div class="card-hdr">
          <span>Visual Subgroup</span>
          <div class="row">
            <button id="btnSgBackChap" class="sm" type="button">Chapter</button>
            <button id="btnSgDel" class="sm danger" type="button">Delete</button>
          </div>
        </div>
        <div style="font-size:11.5px;color:var(--muted);">Visual grouping only — never written into compiled <code>quests/*.json</code>.</div>
        <label class="field-lbl">Subgroup Title</label>
        <input id="sgTitleInp" type="text" value="${escAttr(sg.title || '')}" placeholder="Route / branch name">
        <label class="field-lbl">Chapter</label>
        <input type="text" value="${escAttr(ch.title)}" disabled>
        <label class="field-lbl">Color Accent</label>
        <select id="sgToneSel">${toneOpts}</select>
        <div class="row" style="margin-top:4px;">
          <button id="btnSgRelayout" class="sm primary col" type="button">Auto-Layout Diagram</button>
        </div>
      </div>
      <div class="card">
        <div class="card-hdr"><span>Scenes in Chapter (${(sg.scenes || []).length} / ${chScenes.length})</span></div>
        <div id="sgScenesList" style="display:flex;flex-direction:column;gap:4px;"></div>
      </div>
    `;

    document.getElementById('sgTitleInp').oninput = (e) => {
      sg.title = e.target.value;
      scheduleSaveLocal();
      const inspTitle = document.getElementById('umlInspectorTitle');
      if (inspTitle) inspTitle.textContent = `Subgroup: ${sg.title}`;
      const chLayer = document.getElementById('umlChaptersLayer');
      if (chLayer && typeof chLayer.querySelector === 'function') {
        try {
          const hdrEl = chLayer.querySelector(`.uml-subgroup-hdr[data-sg-id="${CSS.escape(sg.id)}"]`);
          if (hdrEl) hdrEl.textContent = `${sg.title} (${(sg.scenes || []).length})`;
        } catch (_e) {}
      }
    };
    document.getElementById('sgToneSel').onchange = (e) => {
      if (e.target.value === '') delete sg.tone;
      else sg.tone = Number(e.target.value);
      saveLocal();
      renderUmlCanvas();
    };
    document.getElementById('btnSgBackChap').onclick = () => {
      const ci = p.chapters.findIndex((c) => c.id === sg.chapterId);
      state.uml.selection = ci >= 0 ? { type: 'chapter', index: ci } : { type: 'meta' };
      renderUml();
    };
    document.getElementById('btnSgDel').onclick = () => deleteSelectedUmlNode();
    document.getElementById('btnSgRelayout').onclick = () => {
      p.layout = {};
      autoLayoutProject(p);
      saveLocal();
      renderUml();
    };

    const listEl = document.getElementById('sgScenesList');
    if (!chScenes.length) {
      listEl.innerHTML = `<div style="font-size:11.5px;color:var(--muted);">No scenes in this chapter yet.</div>`;
      return;
    }
    chScenes.forEach((sid) => {
      const curOwner = getSceneSubgroup(p, sid);
      const checked = curOwner && curOwner.id === sg.id;
      const otherLbl = !checked && curOwner ? ` (${curOwner.title})` : '';
      const row = document.createElement('div');
      row.className = 'row';
      row.style.justifyContent = 'space-between';
      row.innerHTML = `
        <label class="chk-row col" style="min-block-size:28px;">
          <input type="checkbox" ${checked ? 'checked' : ''}>
          <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escHtml(sid)}${escHtml(otherLbl)}</span>
        </label>
        <button class="sm" type="button" title="Jump to scene">→</button>
      `;
      row.querySelector('input').onchange = (ev) => {
        assignSceneToSubgroup(p, sid, ev.target.checked ? sg.id : '');
        p.layout = {};
        autoLayoutProject(p);
        saveLocal();
        renderUml();
      };
      row.querySelector('button').onclick = () => focusUmlNode(sid);
      listEl.appendChild(row);
    });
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
        scheduleSaveLocal();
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
      const upd = (debounce = false) => {
        rule.condition = buildConditionPython(vI.value, opS.value, valI.value);
        if (debounce) scheduleSaveLocal(); else saveLocal();
      };
      vI.oninput = () => upd(true); opS.onchange = () => upd(false); valI.oninput = () => upd(true);
    } else if (mode === 'python') {
      body.innerHTML = `<input class="mono" type="text" value="${escAttr(rule.condition || '')}" placeholder="state['key'] == True">`;
      body.querySelector('input').oninput = (e) => { delete rule.default; rule.condition = e.target.value; scheduleSaveLocal(); };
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
        row.children[0].oninput = (e) => { actionsArr[idx] = e.target.value; scheduleSaveLocal(); };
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
        const upd = (debounce = false) => {
          valI.disabled = oS.value === 'toggle';
          actionsArr[idx] = buildActionPython(vI.value, oS.value, valI.value, state.project.initial_state);
          if (debounce) scheduleSaveLocal(); else saveLocal();
        };
        vI.oninput = () => upd(true); oS.onchange = () => upd(false); valI.oninput = () => upd(true);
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

  function addSubgroupQuick(chapterIdOverride = null, initialSceneId = null) {
    const p = state.project;
    normalizeProjectMeta(p);
    let chId = chapterIdOverride;
    if (!chId) {
      const sel = state.uml.selection;
      if (sel.type === 'chapter' && p.chapters[sel.index]) chId = p.chapters[sel.index].id;
      else if (sel.type === 'subgroup') {
        const curSg = p.subgroups.find((g) => g.id === sel.id);
        if (curSg) chId = curSg.chapterId;
      } else if (sel.type === 'scene') {
        const ch = p.chapters.find((c) => (c.scenes || []).includes(sel.id));
        if (ch) chId = ch.id;
      } else if (sel.type === 'ending' && p.endings[sel.id]) {
        chId = p.endings[sel.id].chapterId;
      }
      if (!chId && p.chapters[0]) chId = p.chapters[0].id;
    }
    if (!chId) { setStatus('Create a chapter first before adding a subgroup.', 'warn'); return null; }

    let i = 1;
    while (p.subgroups.some((g) => g.id === `sg_${i}`)) i++;
    const id = `sg_${i}`;
    const sg = { id, chapterId: chId, title: `Subgroup ${i}`, scenes: [] };
    p.subgroups.push(sg);
    if (initialSceneId && p.scenes[initialSceneId]) {
      assignSceneToSubgroup(p, initialSceneId, id);
      p.layout = {};
      autoLayoutProject(p);
    }
    state.uml.selection = { type: 'subgroup', id };
    saveLocal();
    renderUml();
    setStatus(`Added subgroup "${sg.title}" in chapter "${chId}".`, 'ok');
    return sg;
  }

  function deleteSelectedUmlNode() {
    const sel = state.uml.selection;
    const p = state.project;
    if (sel.type === 'scene' && p.scenes[sel.id]) {
      delete p.scenes[sel.id];
      p.chapters.forEach((c) => { c.scenes = c.scenes.filter((s) => s !== sel.id); });
      (p.subgroups || []).forEach((sg) => { sg.scenes = (sg.scenes || []).filter((s) => s !== sel.id); });
      if (p.hiddenInfluenceFrom) delete p.hiddenInfluenceFrom[sel.id];
      state.uml.selection = { type: 'meta' };
      saveLocal(); renderUml();
    } else if (sel.type === 'ending' && p.endings[sel.id]) {
      delete p.endings[sel.id];
      state.uml.selection = { type: 'meta' };
      saveLocal(); renderUml();
    } else if (sel.type === 'subgroup') {
      const idx = (p.subgroups || []).findIndex((g) => g.id === sel.id);
      if (idx >= 0) {
        const chId = p.subgroups[idx].chapterId;
        p.subgroups.splice(idx, 1);
        const ci = p.chapters.findIndex((c) => c.id === chId);
        state.uml.selection = ci >= 0 ? { type: 'chapter', index: ci } : { type: 'meta' };
        p.layout = {};
        autoLayoutProject(p);
        saveLocal(); renderUml();
        setStatus('Removed visual subgroup (scenes preserved).', 'ok');
      }
    } else if (sel.type === 'edge' && p.scenes[sel.sceneId]) {
      p.scenes[sel.sceneId].options.splice(sel.optIndex, 1);
      state.uml.selection = { type: 'scene', id: sel.sceneId };
      saveLocal(); renderUml();
    }
  }

  // ---------- Simulator ----------
  async function startSimulator(startScene = null) {
    flushSaveLocal();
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

  async function simSendSecret(rawText, endingId) {
    const resp = await fetch('/api/sim/secret', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ session_id: state.sim.sessionId, text: rawText, ending_id: endingId || null }),
    });
    renderSimDrawer(await resp.json());
  }

  function formatQuestHtml(raw) {
    return escHtml(raw)
      .replace(/~~([^~\n]+?)~~/g, '<s>$1</s>')
      .replace(/\*([^*\n]+?)\*/g, '<i>$1</i>');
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
      html += `<div class="sim-bubble ending"><strong>${escHtml(data.ending_id || 'Ending')}</strong>\n\n${formatQuestHtml(data.ending_text)}${data.sticker ? '<button type="button" id="simStickerPreview" class="sticker-preview-box" style="margin-top:8px;"></button>' : ''}</div>`;
      html += `<div class="row" style="gap:6px;margin:6px 0;"><input id="simSecretInp" type="text" placeholder="Type word in chat (secret)..." class="col"><button id="btnSimSecret" class="sm primary" type="button">Send</button></div>`;
    }
    html += `<div style="font-size:11.5px;color:var(--muted)">Scene: <b>${escHtml(v.scene_id)}</b> | Chapter: ${escHtml(v.chapter_title)} | Endings: ${v.unlocked_endings}/${v.total_endings}</div>`;
    if (!data.ending_text && data.sticker) {
      html += `<button type="button" id="simSceneStickerPreview" class="sticker-preview-box" style="margin-top:4px;"></button>`;
    }
    const scImg = resolveMediaSrc(v.image);
    if (scImg) html += `<img src="${escAttr(scImg)}" style="max-width:100%;border-radius:8px;border:1px solid var(--border);" onerror="this.style.display='none'">`;
    html += `<div class="sim-bubble">${formatQuestHtml(v.text)}</div><div class="sim-opts">`;
    (v.options || []).forEach((o) => { html += `<button class="sim-opt-btn" data-opt="${o.index}" type="button">${escHtml(o.label)}</button>`; });
    if (v.can_return_to_fail) html += `<button id="btnSimRbFail" class="sim-opt-btn" type="button">Return to fail spot</button>`;
    html += `</div><div class="sim-state-box">state = ${escHtml(JSON.stringify(data.state || {}, null, 2))}\nmeta = ${escHtml(JSON.stringify(data.meta || {}, null, 2))}</div>`;
    body.innerHTML = html;
    if (data.ending_text && data.sticker) {
      mountStickerPreview(document.getElementById('simStickerPreview'), null, data.sticker);
    } else if (!data.ending_text && data.sticker) {
      mountStickerPreview(document.getElementById('simSceneStickerPreview'), null, data.sticker);
    }
    body.querySelectorAll('[data-opt]').forEach((btn) => { btn.onclick = () => simChoose(v.scene_id, Number(btn.dataset.opt)); });
    const rb = document.getElementById('btnSimRbFail');
    if (rb) rb.onclick = () => simRollback('fail');
    const secBtn = document.getElementById('btnSimSecret');
    const secInp = document.getElementById('simSecretInp');
    if (secBtn && secInp) {
      const fire = () => { if (secInp.value.trim()) simSendSecret(secInp.value.trim(), data.ending_id); };
      secBtn.onclick = fire;
      secInp.onkeydown = (e) => { if (e.key === 'Enter') fire(); };
    }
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
    try {
      const metaResp = await fetch(`/api/quest-meta/${encodeURIComponent(qid)}`);
      if (metaResp && metaResp.ok) {
        const metaPayload = await metaResp.json();
        const meta = metaPayload && metaPayload.meta;
        if (metaPayload && metaPayload.exists && meta && typeof meta === 'object') {
          if (Array.isArray(meta.subgroups)) state.project.subgroups = meta.subgroups;
          if (meta.hiddenInfluenceFrom && typeof meta.hiddenInfluenceFrom === 'object') {
            state.project.hiddenInfluenceFrom = { ...meta.hiddenInfluenceFrom };
          }
          state.project.layout = (meta.layout && typeof meta.layout === 'object') ? { ...meta.layout } : {};
          normalizeProjectMeta(state.project);
          autoLayoutProject(state.project);
        }
      }
    } catch (_e) { /* sidecar optional */ }
    state.uml.selection = { type: 'meta' };
    state.uml.panX = 40;
    state.uml.panY = 50;
    state.uml.zoom = 1;
    const sel = document.getElementById('questSelect');
    if (sel) sel.value = qid;
    saveLocal(false);
    renderUml();
    const sgCount = (state.project.subgroups || []).length;
    setStatus(`Loaded quest "${state.project.name}" (${Object.keys(state.project.scenes).length} scenes, ${Object.keys(state.project.endings).length} inline fails${sgCount ? `, ${sgCount} subgroups` : ''}).`, 'ok');
  }

  async function saveQuestToDisk() {
    flushSaveLocal();
    const qid = state.project.questId || 'quest';
    const compiled = compileToEngineJson(state.project);
    const resp = await fetch(`/api/quest/${encodeURIComponent(qid)}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ data: compiled }),
    });
    const payload = await resp.json();
    if (!resp.ok) { setStatus(payload.error || 'Save failed', 'err'); return; }
    try {
      await fetch(`/api/quest-meta/${encodeURIComponent(qid)}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          meta: {
            subgroups: state.project.subgroups || [],
            hiddenInfluenceFrom: state.project.hiddenInfluenceFrom || {},
          },
        }),
      });
    } catch (_e) {}
    saveLocal(false);
    await refreshQuestsDropdown(false);
    const d = payload.validation;
    setStatus(`Saved to ${payload.saved} (endings: ${d.endings_count}, errors: ${d.errors.length})`, d.ok ? 'ok' : 'warn');
  }

  async function validateCurrent() {
    flushSaveLocal();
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
    flushSaveLocal();
    const p = state.project;
    autoLayoutProject(p);
    const edges = getAllUmlEdges();
    const safeJson = JSON.stringify({ studioFormat: 'tg-quest-studio', version: 2, project: p }).replace(/<\/script/gi, '<\\/script');

    const chapHtml = p.chapters.map((ch) => {
      const chScenes = (ch.scenes || []).filter((s) => p.scenes[s]);
      const chEndings = Object.keys(p.endings).filter((e) => p.endings[e].chapterId === ch.id);
      const chSubgroups = (p.subgroups || []).filter((sg) => sg.chapterId === ch.id);
      const ids = [...chScenes, ...chEndings].filter((id) => p.layout[id]);
      if (!ids.length) return '';
      let minX = Infinity, minY = Infinity, mx = -Infinity, my = -Infinity;
      ids.forEach((id) => { const pos = p.layout[id]; minX = Math.min(minX, pos.x); minY = Math.min(minY, pos.y); mx = Math.max(mx, pos.x + 245); my = Math.max(my, pos.y + 135); });
      const { endingsBySg } = partitionChapterEndingsBySubgroup(p, ch, chSubgroups, chScenes, chEndings);
      const sgParts = chSubgroups.map((sg) => {
        const sIds = [...(sg.scenes || []), ...(endingsBySg[sg.id] || [])].filter((id) => p.layout[id]);
        if (!sIds.length) return '';
        let sx1 = Infinity, sy1 = Infinity, sx2 = -Infinity, sy2 = -Infinity;
        sIds.forEach((id) => { const pos = p.layout[id]; sx1 = Math.min(sx1, pos.x); sy1 = Math.min(sy1, pos.y); sx2 = Math.max(sx2, pos.x + 245); sy2 = Math.max(sy2, pos.y + 135); });
        minX = Math.min(minX, sx1 - 16); minY = Math.min(minY, sy1 - 32); mx = Math.max(mx, sx2 + 16); my = Math.max(my, sy2 + 16);
        return `<div class="subpkg" style="left:${sx1 - 16}px;top:${sy1 - 32}px;width:${sx2 - sx1 + 32}px;height:${sy2 - sy1 + 48}px;"><div class="subpkg-hdr">${escHtml(sg.title)}</div></div>`;
      }).join('');
      return `<div class="pkg" style="left:${minX - 24}px;top:${minY - 40}px;width:${mx - minX + 48}px;height:${my - minY + 64}px;"><div class="pkg-hdr">${escHtml(ch.title)}</div></div>${sgParts}`;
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
  .subpkg{position:absolute;border:1.5px dashed rgba(56,189,248,.4);background:rgba(56,189,248,.03);border-radius:10px}
  .subpkg-hdr{padding:4px 10px;font-size:10.5px;font-weight:700;color:#bae6fd}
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
      if (parsed && parsed.project) {
        normalizeProjectMeta(parsed.project);
        return parsed.project;
      }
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
    flushSaveLocal();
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
    flushSaveLocal();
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
    flushSaveLocal();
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
    flushSaveLocal();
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
      renderUml();
    };
    guideModal.onclick = (e) => { if (e.target === guideModal) guideModal.classList.remove('open'); };

    // Import / Export
    document.getElementById('btnExportJson').onclick = () => {
      flushSaveLocal();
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
        if (raw && raw.studioFormat === 'tg-quest-studio' && raw.project) {
          normalizeProjectMeta(raw.project);
          state.project = raw.project;
        } else {
          state.project = importQuestJson(base, raw);
        }
        setStatus(`Imported "${state.project.name}".`, 'ok');
      }
      e.target.value = ''; saveLocal();
      renderUml();
    };

    // UML Canvas Pan/Zoom/Drag & Delegated Graph Interactions
    const umlWrap = document.getElementById('umlCanvasWrap');
    umlWrap.addEventListener('scroll', () => {
      if (umlWrap.scrollTop) umlWrap.scrollTop = 0;
      if (umlWrap.scrollLeft) umlWrap.scrollLeft = 0;
    });
    umlWrap.addEventListener('mousedown', (ev) => {
      if (ev.target === umlWrap || ev.target.id === 'umlViewport' || ev.target.id === 'umlSvg') {
        state.uml.panning = { startX: ev.clientX, startY: ev.clientY, origX: state.uml.panX, origY: state.uml.panY };
      }
    });
    umlWrap.addEventListener('wheel', (ev) => {
      ev.preventDefault();
      state.uml.zoom = Math.max(0.35, Math.min(1.8, state.uml.zoom * (ev.deltaY < 0 ? 1.08 : 0.92)));
      scheduleViewportTransform();
    }, { passive: false });

    const navListEl = document.getElementById('umlNavList');
    if (navListEl && typeof navListEl.addEventListener === 'function') {
      navListEl.addEventListener('click', (ev) => {
        const item = closestMatch(ev.target, '[data-nav-id]');
        const navId = item && item.getAttribute ? item.getAttribute('data-nav-id') : null;
        if (navId) focusUmlNode(navId);
      });
    }

    const chLayerEl = document.getElementById('umlChaptersLayer');
    if (chLayerEl && typeof chLayerEl.addEventListener === 'function') {
      chLayerEl.addEventListener('mousedown', (ev) => {
        if (closestMatch(ev.target, '.uml-subgroup-hdr[data-sg-id], .uml-chapter-hdr[data-chap-idx]')) {
          ev.stopPropagation();
        }
      });
      chLayerEl.addEventListener('click', (ev) => {
        const sgHdr = closestMatch(ev.target, '.uml-subgroup-hdr[data-sg-id]');
        if (sgHdr) {
          ev.stopPropagation();
          state.uml.selection = { type: 'subgroup', id: sgHdr.getAttribute('data-sg-id') };
          renderUmlSelectionOnly();
          return;
        }
        const chHdr = closestMatch(ev.target, '.uml-chapter-hdr[data-chap-idx]');
        if (chHdr) {
          ev.stopPropagation();
          state.uml.selection = { type: 'chapter', index: Number(chHdr.getAttribute('data-chap-idx')) };
          renderUmlSelectionOnly();
        }
      });
    }

    const nodesLayerEl = document.getElementById('umlNodesLayer');
    if (nodesLayerEl && typeof nodesLayerEl.addEventListener === 'function') {
      nodesLayerEl.addEventListener('error', (ev) => {
        if (ev.target && ev.target.classList && ev.target.classList.contains('sticker-node-thumb')) {
          ev.target.style.display = 'none';
        }
      }, true);
      nodesLayerEl.addEventListener('mousedown', (ev) => {
        if (closestMatch(ev.target, '[data-inf-toggle], .uml-opt-chip')) {
          ev.stopPropagation();
          return;
        }
        const nodeEl = closestMatch(ev.target, '.uml-node[data-id]');
        const nodeId = nodeEl && nodeEl.getAttribute ? nodeEl.getAttribute('data-id') : null;
        if (nodeId) onUmlNodeMouseDown(ev, nodeId, nodeEl);
      });
      nodesLayerEl.addEventListener('click', (ev) => {
        const infBtn = closestMatch(ev.target, '[data-inf-toggle]');
        if (infBtn) {
          ev.stopPropagation();
          const sid = infBtn.getAttribute('data-inf-toggle');
          const p = state.project;
          p.hiddenInfluenceFrom = p.hiddenInfluenceFrom || {};
          if (p.hiddenInfluenceFrom[sid]) delete p.hiddenInfluenceFrom[sid];
          else p.hiddenInfluenceFrom[sid] = true;
          saveLocal();
          renderUmlSelectionOnly();
          return;
        }
        const optChip = closestMatch(ev.target, '.uml-opt-chip[data-sid]');
        if (optChip) {
          ev.stopPropagation();
          state.uml.selection = {
            type: 'edge',
            sceneId: optChip.getAttribute('data-sid'),
            optIndex: Number(optChip.getAttribute('data-oi')),
            ruleIndex: 0,
          };
          renderUmlSelectionOnly();
        }
      });
    }

    const umlSvgEl = document.getElementById('umlSvg');
    if (umlSvgEl && typeof umlSvgEl.addEventListener === 'function') {
      umlSvgEl.addEventListener('click', (ev) => {
        const hit = closestMatch(ev.target, '[data-edge]');
        const raw = hit && hit.getAttribute ? hit.getAttribute('data-edge') : null;
        if (!raw) return;
        const i2 = raw.lastIndexOf('|');
        const i1 = i2 > 0 ? raw.lastIndexOf('|', i2 - 1) : -1;
        if (i1 <= 0 || i2 <= i1) return;
        ev.stopPropagation();
        state.uml.selection = {
          type: 'edge',
          sceneId: raw.slice(0, i1),
          optIndex: Number(raw.slice(i1 + 1, i2)),
          ruleIndex: Number(raw.slice(i2 + 1)),
        };
        renderUmlSelectionOnly();
      });
    }

    window.addEventListener('mousemove', (ev) => {
      if (state.uml.dragging) {
        const d = state.uml.dragging;
        const dx = ev.clientX - d.startX;
        const dy = ev.clientY - d.startY;
        if (!d.moved && Math.abs(dx) + Math.abs(dy) >= 2) d.moved = true;
        if (!d.moved) return;
        const pos = state.project.layout[d.id];
        if (!pos) return;
        pos.x = Math.round(d.origX + dx / state.uml.zoom);
        pos.y = Math.round(d.origY + dy / state.uml.zoom);
        const el = d.el || findCanvasNodeEl(d.id);
        if (el) { el.style.left = `${pos.x}px`; el.style.top = `${pos.y}px`; }
        if (!d.infCache && state.uml.showInfluence) d.infCache = getFlagInfluenceEdges();
        if (!dragRafId) {
          dragRafId = scheduleRaf(() => {
            dragRafId = 0;
            const cur = state.uml.dragging;
            renderUmlEdges(cur ? cur.infCache : null);
          });
        }
      } else if (state.uml.panning) {
        const pn = state.uml.panning;
        state.uml.panX = pn.origX + (ev.clientX - pn.startX);
        state.uml.panY = pn.origY + (ev.clientY - pn.startY);
        scheduleViewportTransform();
      }
    });

    window.addEventListener('mouseup', () => {
      if (state.uml.dragging) {
        const moved = state.uml.dragging.moved;
        state.uml.dragging = null;
        cancelRaf(dragRafId);
        dragRafId = 0;
        if (moved) {
          saveLocal();
          renderUmlCanvas();
        }
      }
      state.uml.panning = null;
    });

    // UML Toolbar & Nav
    document.getElementById('umlSearch').oninput = (e) => {
      state.uml.search = e.target.value;
      if (navSearchTimer) clearTimeout(navSearchTimer);
      navSearchTimer = setTimeout(() => {
        navSearchTimer = null;
        renderUmlNav();
      }, 120);
    };
    document.getElementById('btnUmlMeta').onclick = () => { state.uml.selection = { type: 'meta' }; renderUml(); };
    document.getElementById('btnInspectorMeta').onclick = () => { state.uml.selection = { type: 'meta' }; renderUml(); };
    document.getElementById('btnUmlAddScene').onclick = addSceneQuick;
    document.getElementById('btnCanvasScene').onclick = addSceneQuick;
    document.getElementById('btnUmlAddEnding').onclick = addEndingQuick;
    document.getElementById('btnCanvasEnding').onclick = addEndingQuick;
    document.getElementById('btnCanvasChapter').onclick = addChapterQuick;
    const btnSub = document.getElementById('btnCanvasSubgroup');
    if (btnSub) btnSub.onclick = () => addSubgroupQuick();
    document.getElementById('btnCanvasLink').onclick = () => {
      state.uml.linkMode = !state.uml.linkMode;
      state.uml.linkSourceId = null;
      updateLinkBtn();
    };
    const toggleInfluence = () => {
      state.uml.showInfluence = !state.uml.showInfluence;
      document.getElementById('btnCanvasInfluence').classList.toggle('active-tool', state.uml.showInfluence);
      renderUml();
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
      (p.subgroups || []).forEach((sg) => {
        sg.scenes = (sg.scenes || []).map((s) => (s === oldId ? clean : s));
      });
      if (p.hiddenInfluenceFrom && p.hiddenInfluenceFrom[oldId]) {
        p.hiddenInfluenceFrom[clean] = true;
        delete p.hiddenInfluenceFrom[oldId];
      }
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
        { label: '+ New Visual Subgroup', tag: 'G', run: () => addSubgroupQuick() },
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
          run: () => focusUmlNode(sid),
        });
      });
      Object.entries(p.endings).forEach(([eid, e]) => {
        items.push({
          label: `Ending: ${e.ending_title || eid}`,
          tag: e.isVictory ? 'Win' : 'End',
          run: () => focusUmlNode(eid),
        });
      });
      (p.subgroups || []).forEach((sg) => {
        items.push({
          label: `Subgroup: ${sg.title}`,
          tag: sg.chapterId,
          run: () => { state.uml.selection = { type: 'subgroup', id: sg.id }; renderUml(); },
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

      const k = ev.key.toLowerCase();
      if (k === 's' || k === 'n') { ev.preventDefault(); addSceneQuick(); }
      else if (k === 'e') { ev.preventDefault(); addEndingQuick(); }
      else if (k === 'c') { ev.preventDefault(); addChapterQuick(); }
      else if (k === 'g') { ev.preventDefault(); addSubgroupQuick(); }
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
    window.__QUEST_STUDIO_TEST__ = {
      importQuestJson,
      compileToEngineJson,
      exportUmlHtml,
      importUmlHtml,
      autoLayoutProject,
      estimateNodeHeight,
      partitionChapterEndingsBySubgroup,
      getFlagInfluenceEdges,
      addSubgroupQuick,
      assignSceneToSubgroup,
      normalizeProjectMeta,
      state,
    };
  }
  loadLocal();
  bindEvents();
  refreshQuestsDropdown(true);
  fetchStickerCatalog();
  renderUml();
})();
