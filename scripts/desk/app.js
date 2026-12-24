// Desk. Everything from the server is rendered as plain text.
(function () {
  'use strict';
  const VIEWS = ['home', 'org', 'board', 'decisions', 'log'];
  const S = { data: null, view: 'home', filter: null, picks: {}, sending: {}, notes: {}, ctxOpen: {}, compose: {}, editing: {}, full: {}, images: {}, uploading: {}, seen: {}, on: {}, sure: {}, pickOf: {}, gone: {}, mine: {}, unsure: {}, lost: {}, auto: {}, flip: {}, q: '', showSuperseded: false };
  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };

  const within = (ms) => window.AbortSignal && AbortSignal.timeout ? { signal: AbortSignal.timeout(ms) } : {}; // a request that never ends counts as no reply

  const draftKey = (id) => 'desk-draft:' + id;
  const loadDraft = (id) => { try { return localStorage.getItem(draftKey(id)) || ''; } catch (e) { return ''; } };
  const saveDraft = (id, v) => { try { if (v) localStorage.setItem(draftKey(id), v); else localStorage.removeItem(draftKey(id)); } catch (e) {} };

  // ---------- a question that was changed after it had been on this screen ----------
  const rev = (a) => (a.versions || []).length + 1;
  const seen = (id) => { if (!S.seen[id]) { try { S.seen[id] = JSON.parse(localStorage.getItem('desk-seen:' + id)); } catch (e) { S.seen[id] = null; } } return S.seen[id]; };
  const setSeen = (id, first, ok) => { S.seen[id] = { first, ok }; try { localStorage.setItem('desk-seen:' + id, JSON.stringify(S.seen[id])); } catch (e) {} };
  const saw = (a) => { if (!seen(a.id)) setSeen(a.id, rev(a), rev(a)); }; // she picked, wrote or pressed something on it: this version was on the screen
  const changedSince = (a) => { const v = seen(a.id); return v && v.ok < rev(a) ? Array.from(new Set(a.versions.slice(v.ok - 1).flatMap((x) => x.parts))).join('、') : ''; }; // what changed since the version last acknowledged
  const sure = (a) => S.sure[a.id] && S.sure[a.id].rev === rev(a) && S.sure[a.id];
  function look() { // once a second: a version counts as seen when any part of its card was on the screen at two looks in a row
    const on = {};
    if (!document.hidden) for (const c of document.querySelectorAll('article.ask.open')) {
      const r = c.getBoundingClientRect(); if (!r.height || r.bottom <= 0 || r.top >= window.innerHeight) continue;
      const id = c.dataset.ask; on[id] = Number(c.dataset.rev);
      if (S.on[id] === on[id] && !seen(id)) setSeen(id, on[id], on[id]);
    }
    S.on = on;
  }
  setInterval(look, 1000);
  function forgetSeen() { const keep = new Set(S.data.asks.filter((a) => askState(a) !== 'closed').map((a) => a.id)); try { for (const k of Object.keys(localStorage)) if (k.startsWith('desk-seen:') && !keep.has(k.slice(10))) localStorage.removeItem(k); } catch (e) {} }
  // ---------- what has not been sent ----------
  // Kept in this browser beside the draft: which answer of hers the words were to change (0: none yet), or that an answer
  // was refused because the question was closed. So the words can be told from an old draft, also after a reload.
  const markOf = (id) => { try { return JSON.parse(localStorage.getItem('desk-unsent:' + id)); } catch (e) { return null; } };
  const nowRev = (id) => (S.data.answers[id] || {}).rev || 0;
  const mark = (id, more) => { try { localStorage.setItem('desk-unsent:' + id, JSON.stringify({ rev: nowRev(id), ...more })); } catch (e) {} };
  const unmark = (id) => { try { localStorage.removeItem('desk-unsent:' + id); } catch (e) {} };
  const newer = (id) => { const m = markOf(id); return Boolean(m && (m.refused || (m.rev === nowRev(id) && loadDraft(id).trim()))); };
  // Closed or withdrawn before it was sent: the card stays, with what was not sent, until she puts it away.
  const left = (a) => askState(a) === 'closed' && (newer(a.id) || (S.images[a.id] || []).length > 0);
  // An answered question is open for changes when she has asked for that, when a new answer was refused, or when newer words are still here.
  const editing = (a) => S.editing[a.id] === undefined ? newer(a.id) : S.editing[a.id];
  function sent(id) { saveDraft(id, ''); unmark(id); S.images[id] = []; S.notes[id] = null; S.editing[id] = false; S.compose[id] = false; S.gone[id] = null; S.lost[id] = null; delete S.unsure[id]; unpick(id); }
  const unpick = (id) => { delete S.picks[id]; delete S.pickOf[id]; delete S.auto[id]; S.gone[id] = null; };
  const refused = (a, choice) => mark(a.id, { refused: true, label: ((a.options || []).find((o) => o.key === choice) || {}).label || '' }); // closed before it was sent

  // ---------- a press counts only on a button that has been lying there for half a second ----------
  // A redraw can move things under her finger: a question was changed, came or went, or the one she has just answered made
  // room for the next. A press that then lands on another button does nothing. The card says so, and so does the card of the
  // button that lay there a moment ago, wherever the press has landed (not for the second half of a double click). If it was
  // an option, 送出 asks once more: the answer must not go out with the option from before. What lies under an open file or a
  // large picture is not on the screen. The second half of the double click that has closed one does nothing at all.
  // What counts is what she saw when she pressed: a new place counts from the moment it is drawn on the screen, and the time
  // of a press is the time at which the button went down, not when a busy page got round to it.
  const MISSED = '畫面剛好變了，剛才那一下沒有算，請再按一次。'; const REST = 500; const clock = () => performance.now(); const isOpt = (b) => (b.dataset.k || '').startsWith('opt:');
  const lay = new Map(); // name of a button -> { id of the question, is it an option, places: [[on the screen since, left, top, right, bottom], ...] newest last, gone: from the screen since }
  const layOf = new WeakMap(); const fresh = new Set(); // button -> its entry in lay; the places and entries whose time is not known yet, because nothing has been drawn on the screen since
  let drift = 0; let down = -1e9; let tap = { at: -1e9, x: 0, y: 0, hit: '' }; let covered = false; let bare = -1e9; // drift: how far redraws, not she, have scrolled the page
  const nameOf = (b) => { const c = b.closest('article.ask'); return c.id + '|' + (b.dataset.k === 'send' ? 'send' + (S.flip[c.dataset.ask] || '') : (b.dataset.k || '') + b.textContent); }; // an option that says something else is another button; so is 送出 when another option is marked than a moment ago and she did not do it
  const on = (p, x, y, more) => x > p[1] - more && x < p[3] + more && y > p[2] - more && y < p[4] + more;
  const missed = (id) => { const l = S.lost[id]; return Boolean(l && l.said && clock() - l.said < 10000); };
  function measure(y0 = window.scrollY) { // after every redraw; y0: how far the page was scrolled before it
    const y = window.scrollY; drift += y - y0; const now = clock(); const there = new Set(); const first = !fresh.size;
    const was = covered; covered = Boolean(document.querySelector('dialog[open]')) || !$('file-view').hidden; if (was && !covered) bare = now; // bare: since when nothing has lain over the page
    for (const b of covered ? [] : document.querySelectorAll('article.ask button')) {
      const r = b.getBoundingClientRect(); if (!r.height) continue; let k = nameOf(b); while (there.has(k)) k += '+'; there.add(k); // (two with the same name: the second is k+)
      const p = [Infinity, r.left, r.top + y - drift, r.right, r.bottom + y - drift]; let o = lay.get(k); if (o && o.gone && fresh.delete(o)) o.gone = 0; // (away, but never drawn without it)
      if (!o || o.gone) { o = { id: b.closest('article.ask').dataset.ask, opt: isOpt(b), places: [], gone: 0 }; lay.set(k, o); }
      layOf.set(b, o); const q = o.places; if (q.length && p.every((v, i) => !i || Math.abs(v - q[q.length - 1][i]) < 2)) continue; // where it was
      if (q.length && fresh.delete(q[q.length - 1])) q.pop(); // that one never got as far as the screen
      while (q.length > 1 && q[1][0] < now - 5000) q.shift();
      q.push(p); fresh.add(p);
    }
    for (const [k, o] of lay) if (!there.has(k)) { if (!o.gone) { o.gone = Infinity; fresh.add(o); } else if (now - o.gone > 5000) lay.delete(k); }
    if (first && fresh.size) requestAnimationFrame(() => { const t = clock(); for (const f of fresh) if (Array.isArray(f)) f[0] = t; else f.gone = t; fresh.clear(); });
  }
  function lain(o, x, y, at) { // was it on the screen under this spot all the half second before?
    const q = o.places; let i = q.length - 1; if (q[i][0] <= at - REST) return true; // it has not moved: the browser knows best what she pressed
    while (i > 0 && q[i][0] > at - REST) i--;
    return q[i][0] <= at - REST && q.slice(i).every((p) => on(p, x, y, 8));
  }
  const asks = (id) => { const a = S.data.asks.find((x) => x.id === id); return Boolean(a) && (askState(a) === 'open' || (askState(a) === 'answered' && editing(a))); }; // does it still take an answer?
  function movedAway(x, y, at) { // what was on the screen under this spot in the half second before and is not there now
    return [...lay.values()].filter((o) => { const q = o.places; const end = (i) => i < q.length - 1 ? q[i + 1][0] : o.gone; return (!o.gone || (o.opt && asks(o.id))) && (o.gone || !on(q[q.length - 1], x, y, 0)) && q.some((p, i) => on(p, x, y, 0) && p[0] < at && end(i) > at - REST); });
  }
  document.addEventListener('pointerdown', (e) => { if (e.button === 0) down = e.timeStamp; }, true);
  document.addEventListener('click', (e) => {
    if (e.target !== U.composing) U.composing = null; // she has left the half-typed word
    const hand = e.detail > 0; const now = clock(); const late = now - e.timeStamp; const at = late < -50 || late > 10000 ? now : hand && e.timeStamp - down < 5000 ? down : e.timeStamp; down = -1e9; // (a time from some other clock is no use)
    const x = e.clientX; const y = e.clientY + window.scrollY - drift; // (a key has no place: it always counts)
    const near = (sel) => (e.target.closest ? e.target.closest(sel) : null); const over = Boolean(near('.rail, .file-view, dialog')); // (these lie over the cards)
    const half = hand && tap.hit && at - tap.at < REST && Math.abs(x - tap.x) < 12 && Math.abs(e.clientY - tap.y) < 12; const shut = half && tap.hit === 'over'; // the second half of a double click (the first one has hit something); one that has closed what lay there
    if (hand && (!half || shut)) tap = { at, x, y: e.clientY, hit: over || shut ? 'over' : '' };
    if (!S.data || over) return; measure(); if (shut) { e.preventDefault(); e.stopPropagation(); return; }
    const b = near('article.ask') && near('button'); const id = b && b.closest('article.ask').dataset.ask; const l = b && S.lost[id];
    const name = b ? id + '|' + b.dataset.k : near('button, a, summary, label') ? 'other' : ''; if (hand && !half) tap.hit = name; // what the first half has hit: after a near miss the next press is one of its own
    const counts = Boolean(b) && (!hand || !layOf.has(b) || lain(layOf.get(b), x, y, at));
    if (counts && !(half && isOpt(b) && tap.hit === name)) { if (l && isOpt(b)) { S.lost[id] = null; if (l.asked) S.notes[id] = null; } else if (l) l.said = 0; return; }
    if (b) { e.preventDefault(); e.stopPropagation(); } // (a double click on an option: it stays picked)
    if (counts || half || !hand) return;
    const all = movedAway(x, y, at); if (b) all.push({ id, opt: isOpt(b) });
    for (const o of all) S.lost[o.id] = { opt: o.opt || Boolean(S.lost[o.id] && S.lost[o.id].opt), said: clock() };
    if (all.length) render();
  }, true);
  // Things also move without a redraw: a line at the top, a font that arrives, a part that is folded out, a text box that she makes larger.
  if (window.ResizeObserver) new ResizeObserver(() => { if (S.data) measure(); }).observe($('stage')); // (tells at once, but only when the page itself gets longer or shorter)
  setInterval(() => { if (S.data && !document.hidden) measure(); }, 200);

  // ---------- helpers ----------
  const pad = (n) => String(n).padStart(2, '0');
  function fmt(iso) {
    if (!iso) return '';
    const d = new Date(iso); if (isNaN(d)) return String(iso);
    const same = d.toDateString() === new Date().toDateString();
    return (same ? '' : (d.getMonth() + 1) + '/' + d.getDate() + ' ') + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }
  function ago(iso) {
    const ms = Date.now() - new Date(iso).getTime(); if (!(ms >= 0)) return '';
    const m = Math.round(ms / 60000); if (m < 1) return ''; if (m < 60) return m + ' 分鐘';
    const h = Math.round(m / 60); if (h < 48) return h + ' 小時';
    return Math.round(h / 24) + ' 天';
  }
  const nodes = () => (S.data && S.data.org && S.data.org.nodes) || [];
  const node = (id) => nodes().find((n) => n.id === id);
  const label = (id) => { if (S.data && id === S.data.owner) return '你'; const n = node(id); return n ? (n.tmux || n.name || id) : (id || ''); };
  const short = (id) => { const t = label(id); const m = /「(.+?)」/.exec(t); return m ? m[1] : t; };
  // ---------- grouping by the owner's tmux sessions ----------
  const sessOf = (tmux) => { const m = /^([^「]+)「/.exec(String(tmux || '')); return m ? m[1].trim() : ''; };
  const winOf = (tmux) => { const m = /「(.+?)」/.exec(String(tmux || '')); return m ? m[1] : String(tmux || ''); };
  const gFromTmux = (tmux) => { const m = S.data.groupFromTmux || {}; return m[sessOf(tmux)] || sessOf(tmux); };
  const groupOfNode = (n) => n.group || gFromTmux(n.tmux) || n.line || '';
  const seenRecently = (id) => { const at = (S.data.seen || {})[id]; return at && (Date.now() - new Date(at).getTime()) < 6 * 3600 * 1000; };
  // The window is open when its program runs (S.data.open, judged by processes); only when that is unknown, by its last use.
  const isUp = (n) => { const o = (S.data.open || {})[n.id]; return (S.data.listening || []).includes(n.id) || (typeof o === 'boolean' ? o : seenRecently(n.id)); };
  const remoteOf = (n) => (S.data.remotes || []).find((r) => n.id.startsWith(r.prefix));
  function groups() {
    if (S.data.groups && S.data.groups.length) return S.data.groups.map((g) => ({ key: g.key, label: g.label, note: g.note, bySession: true }));
    return ((S.data.org || {}).lines || []).map((l) => ({ key: l.key, label: l.label, note: l.note, bySession: false }));
  }
  function membersOf(g) {
    const running = S.data.running || [];
    const idx = (tmux) => { const r = running.find((x) => x.tmux.replace(/\s+/g, '') === String(tmux || '').replace(/\s+/g, '')); return r ? r.index : 999; };
    let list;
    if (g.bySession) {
      list = nodes().filter((n) => n.line !== 'root' && groupOfNode(n) === g.key).map((n) => ({ node: n, tmux: n.tmux || n.where || '', index: idx(n.tmux), running: isUp(n) }));
      for (const r of running.filter((x) => gFromTmux(x.tmux) === g.key)) {
        if (!list.some((m) => String(m.tmux || '').replace(/\s+/g, '') === r.tmux.replace(/\s+/g, ''))) list.push({ node: null, tmux: r.tmux, index: r.index, running: true, agent: r.agent });
      }
    } else list = nodes().filter((n) => n.line === g.key).map((n) => ({ node: n, tmux: n.tmux, index: 0, running: true }));
    return list.sort((a, b) => a.index - b.index);
  }
  // '' = in none of the groups the page draws: its questions are under 「其他」
  function groupOfFrom(from) { const n = node(from); if (!n) return ''; const gs = groups(); const k = gs.length && gs[0].bySession ? groupOfNode(n) : n.line; return gs.some((g) => g.key === k) ? k : ''; }
  // Who is in no group and waits for the owner: they get a stone at the top as well, as long as they wait.
  function othersWaiting() { return Array.from(new Set(openAsks().map((a) => a.from))).filter((id) => !groupOfFrom(id)).map((id) => { const n = node(id) || { id, name: '' }; return { node: n, tmux: n.tmux || n.where || '', running: isUp(n) }; }); }
  function askState(a) { if (a.status === 'closed' || a.status === 'withdrawn') return 'closed'; return S.data.answers[a.id] ? 'answered' : 'open'; }
  const openAsks = () => S.data.asks.filter((a) => askState(a) === 'open');
  const match = (from) => !S.filter || from === S.filter;
  function waitsOwner(t) { return Boolean(t) && (t.includes('你') || (S.data.owner && t.includes(S.data.owner))); }
  function hotWaits(c) { return (c.waitsOn || []).some((id) => { const x = S.data.asks.find((y) => y.id === id); return x && askState(x) === 'open'; }); }
  // Only open asks count as "waiting on you"; board cards light up on the board itself.
  function waitingFor(id) { return openAsks().filter((a) => a.from === id).length; }

  // ---------- navigation ----------
  function setView(v) {
    let [base, arg] = String(v || '').split('/'); if (base === 'talk') base = 'org'; // the old 對話 page now lives in 組織
    S.view = VIEWS.includes(base) ? base : 'home';
    if (S.view === 'org' && arg) { try { selectTalk(decodeURIComponent(arg), true); } catch (e) {} }
    else if (S.view === 'org' && C.sel) { C.sel = null; C.dirty = true; if (S.data) { renderTalkList(); renderTalkPanel(); } }
    if (S.view === 'org') loadConvos();
    if (S.view === 'board' && arg) { S.scrollProj = decodeURIComponent(arg); setTimeout(scrollToProject, 80); }
    for (const name of VIEWS) $('view-' + name).hidden = name !== S.view;
    for (const a of document.querySelectorAll('.nav')) { if (a.dataset.view === S.view) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current'); }
    if (S.view === 'log' && !L.loaded) loadLog(false);
  }
  window.addEventListener('hashchange', () => { setView(location.hash.slice(1)); window.scrollTo(0, 0); });

  // ---------- home ----------
  function renderHero() {
    const open = openAsks().filter((a) => match(a.from));
    const d = new Date(S.data.now || Date.now());
    const wk = '日一二三四五六'[d.getDay()];
    $('hero-date').textContent = (d.getMonth() + 1) + ' 月 ' + d.getDate() + ' 日 · 週' + wk + (S.filter ? ' · 只看 ' + label(S.filter) : '');
    const num = $('hero-num'); num.textContent = String(open.length); num.classList.toggle('zero', open.length === 0);
    $('hero-label').textContent = open.length ? '件事等你' : '件事等你，可以休息一下';
    let sub;
    if (open.length) {
      const oldest = open.slice().sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))[0];
      const whos = Array.from(new Set(open.map((a) => short(a.from))));
      const w = ago(oldest.createdAt);
      sub = '來自 ' + whos.join('、') + '。' + (w ? '最久的一件已經等了 ' + w + '。' : '剛剛才送來。');
    } else sub = '新的問題會出現在這裡；你回覆後，提問的 session 幾秒內就收到。';
    $('hero-sub').textContent = sub;
    const n = openAsks().length; $('nav-count').hidden = !n; $('nav-count').textContent = String(n);
  }
  function renderTrail() {
    const host = $('trail'); host.textContent = ''; const gs = groups();
    for (const g of gs.length ? gs.concat([{ key: '', label: '其他' }]) : []) {
      const members = g.key ? membersOf(g) : othersWaiting();
      if (!members.length) continue;
      const lane = el('div', 'lane'); lane.append(el('div', 'lane-name', g.label));
      const row = el('div', 'stones');
      for (const m of members) {
        const n = m.node;
        const w = n ? waitingFor(n.id) : 0;
        const unreg = !n || (n.unregistered && !n.name);
        const b = el('button', 'stone' + (n && n.lead ? ' lead' : '') + (w ? ' waiting' : '') + (n && S.filter === n.id ? ' selected' : '') + (unreg ? ' unreg' : '') + (!m.running ? ' idle' : ''));
        b.type = 'button';
        const primary = winOf(m.tmux) || (n && n.id) || '';
        const secondary = n?.name || (m.agent === 'codex' ? 'Codex · 未登記' : '未登記');
        b.title = [m.tmux || primary, secondary, n?.now, !n && '還沒登記：請它用 desk org node 登記', !m.running && '現在沒在跑'].filter(Boolean).join('\n');
        b.setAttribute('aria-label', (m.tmux || primary) + '，' + secondary + (w ? '，' + w + ' 件等你' : ''));
        b.append(el('span', 's1', primary), el('span', 's2', secondary));
        if (w) b.append(el('span', 'blaze-count', String(w)));
        if (n) { b.setAttribute('aria-pressed', String(S.filter === n.id)); b.addEventListener('click', () => { S.filter = S.filter === n.id ? null : n.id; render(); }); }
        else b.disabled = true;
        row.append(b);
      }
      lane.append(row); host.append(lane);
    }
    $('trail-note').hidden = true;
    $('filter-note').hidden = !S.filter;
    $('filter-label').textContent = S.filter ? '只看 ' + label(S.filter) + ' 的事' : '';
    $('filter-talk').href = '#org/' + encodeURIComponent(S.filter || '');
  }

  const IMG_OK = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
  const imgUrl = (id) => '/api/image/' + encodeURIComponent(id);
  async function attachImages(askId, files) {
    const list = S.images[askId] || (S.images[askId] = []);
    for (const f of files) {
      if (!IMG_OK.includes(f.type)) { S.notes[askId] = { err: true, text: '只能貼 PNG、JPG、WebP、GIF 圖片。' }; continue; }
      if (f.size > 10 * 1024 * 1024) { S.notes[askId] = { err: true, text: '圖片太大（上限 10 MB）。' }; continue; }
      if (list.length >= 6) { S.notes[askId] = { err: true, text: '一次最多 6 張圖。' }; break; }
      S.notes[askId] = { text: '上傳圖片中…' }; if (String(askId).startsWith('talk:')) C.dirty = true; render();
      S.uploading[askId] = (S.uploading[askId] || 0) + 1;
      try {
        const r = await fetch('/api/upload', { method: 'POST', headers: { 'Content-Type': f.type }, body: f });
        const j = await r.json().catch(() => ({}));
        if (!r.ok || !j.id) S.notes[askId] = { err: true, text: j.message || ('圖片沒傳上去（' + r.status + '）。') };
        else { list.push(j.id); S.notes[askId] = null; S.compose[askId] = true; }
      } catch (e) { S.notes[askId] = { err: true, text: '圖片沒傳上去：服務沒有回應。' }; }
      S.uploading[askId] = Math.max(0, (S.uploading[askId] || 1) - 1);
    }
    if (String(askId).startsWith('talk:')) C.dirty = true;
    render();
  }
  const imageFiles = (dt) => Array.from((dt && dt.files) || []).filter((f) => f.type.startsWith('image/'));
  function thumbs(ids, removable, askId) {
    const row = el('div', 'thumbs');
    for (const id of ids) {
      const t = el('a', 'thumb'); t.href = imgUrl(id); t.target = '_blank'; t.rel = 'noopener'; t.title = '開新分頁看原圖';
      const img = el('img'); img.src = imgUrl(id); img.alt = '附圖'; img.loading = 'lazy'; t.append(img);
      if (removable) {
        const x = el('button', 'thumb-x', '×'); x.type = 'button'; x.setAttribute('aria-label', '拿掉這張圖');
        x.dataset.k = 'x:' + id;
        x.addEventListener('click', (e) => { e.preventDefault(); S.images[askId] = (S.images[askId] || []).filter((y) => y !== id); if (String(askId).startsWith('talk:')) C.dirty = true; render(); });
        t.append(x);
      }
      row.append(t);
    }
    return row;
  }
  // Pictures that belong to a question: large on the card, a press shows them on the whole screen. The row is kept across redraws, so nothing loads again or jumps.
  const pics = new Map();
  // They are fetched two at a time, and only near what she looks at: a browser keeps six connections to the desk, and 送出 needs one at once.
  const inLine = []; let fetching = 0;
  const inSight = new IntersectionObserver((L) => { for (const x of L) if (x.isIntersecting) { inSight.unobserve(x.target); inLine.push(x.target); } nextPic(); }, { rootMargin: '1000px' });
  function nextPic() {
    while (fetching < 2 && inLine.length) {
      const img = inLine.shift(); if (!img.isConnected) { inSight.observe(img); continue; }
      let on = true; const done = () => { if (on) { on = false; fetching--; nextPic(); } }; fetching++;
      img.addEventListener('load', done); img.addEventListener('error', done); img.src = img.dataset.src;
    }
  }
  function picsOf(a, where) {
    const k = (where || 'home') + '|' + a.id; const ids = a.images.map((x) => x.id).join(); const old = pics.get(k);
    if (old && old.dataset.ids === ids) { for (const x of old.querySelectorAll('img[data-again]')) { delete x.dataset.again; inSight.observe(x); } return old; }
    const row = el('div', 'pics'); row.dataset.ids = ids;
    a.images.forEach((x, i) => {
      const box = el('figure', 'pic-box'); const t = el('a', 'pic'); t.href = imgUrl(x.id); t.target = '_blank'; t.rel = 'noopener'; t.title = '點一下放大';
      const fit = (w, h) => { if (w > 0 && h > 0) { box.style.setProperty('--ratio', String(w / h)); box.style.setProperty('--w', w + 'px'); } };
      const img = el('img'); img.alt = '圖 ' + (i + 1); fit(x.w, x.h); img.addEventListener('load', () => fit(img.naturalWidth, img.naturalHeight)); img.dataset.src = imgUrl(x.id); inSight.observe(img);
      let tries = 0; img.addEventListener('error', () => { if (++tries < 6) img.dataset.again = '1'; }); // it did not arrive: asked for again at the next redraw
      t.append(img); box.append(t); if (a.images.length > 1) box.append(el('figcaption', null, img.alt));
      t.addEventListener('click', (e) => { if (e.ctrlKey || e.metaKey || e.shiftKey) return; e.preventDefault(); zoom(a.images, i, t); });
      row.append(box);
    });
    pics.set(k, row); return row;
  }
  function zoom(list, i, from) { // a press anywhere or Esc closes it, the arrow keys turn the pages; from: what she pressed, it is found at the same place afterwards
    const born = clock(); const top = from.getBoundingClientRect().top; const d = el('dialog', 'zoom'); d.setAttribute('aria-label', '放大的圖'); const img = el('img'); const bar = el('div', 'zoom-bar'); const n = el('span'); const orig = el('a', null, '開原圖'); orig.target = '_blank'; orig.rel = 'noopener';
    const go = (to) => { i = (to + list.length) % list.length; img.src = orig.href = imgUrl(list[i].id); img.alt = '圖 ' + (i + 1); n.textContent = '圖 ' + (i + 1) + '／' + list.length; d.scrollTop = 0; };
    const btn = (text, name, f) => { const b = el('button', null, text); b.type = 'button'; b.setAttribute('aria-label', name); b.addEventListener('click', f); return b; };
    if (list.length > 1) bar.append(btn('‹', '上一張', () => go(i - 1)), n, btn('›', '下一張', () => go(i + 1)));
    const x = btn('×', '關掉', () => d.close()); x.autofocus = true; bar.append(orig, x); d.append(img, bar);
    d.addEventListener('click', (e) => { if (e.detail && clock() - born < REST) { e.preventDefault(); e.stopPropagation(); } }, true); // the second half of the double click that opened it
    d.addEventListener('click', (e) => { if (!e.target.closest('.zoom-bar')) d.close(); });
    const keys = (e) => { // the others move the picture, never the page behind it
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') { if (list.length > 1) go(i + (e.key === 'ArrowLeft' ? -1 : 1)); return; }
      const h = d.clientHeight * 0.9; const by = { ArrowDown: 60, ArrowUp: -60, PageDown: h, PageUp: -h, Home: -1e9, End: 1e9, ' ': e.target.closest('button, a') ? 0 : h }[e.key];
      if (by) { e.preventDefault(); d.scrollBy(0, by); }
    };
    document.addEventListener('keydown', keys, true);
    d.addEventListener('close', () => { document.removeEventListener('keydown', keys, true); d.remove(); if (from.isConnected) window.scrollBy(0, from.getBoundingClientRect().top - top); measure(); }); document.body.append(d); go(i); d.showModal(); measure();
  }
  document.addEventListener('paste', (e) => {
    const files = imageFiles(e.clipboardData); if (!files.length) return;
    if (e.target && e.target.tagName === 'TEXTAREA' && e.clipboardData.getData('text/plain')) return; // e.g. cells copied from a spreadsheet: keep the text
    const tc = e.target && e.target.closest ? e.target.closest('.talk-compose') : null;
    if (tc) { e.preventDefault(); attachImages(talkKey(tc.dataset.talk), files); return; }
    const card = e.target && e.target.closest ? e.target.closest('article.ask') : null;
    let a = card ? S.data.asks.find((x) => x.id === card.dataset.ask) : null;
    if (!a) { const vis = openAsks(); if (vis.length === 1) a = vis[0]; }
    if (!a || askState(a) === 'closed' || (askState(a) === 'answered' && !editing(a))) return;
    e.preventDefault(); attachImages(a.id, files);
  });
  async function sendAnswer(a) {
    if (S.sending[a.id]) return;
    if (S.uploading[a.id]) { S.notes[a.id] = { err: true, text: '圖片還在上傳，等它傳完再送。' }; render(); return; }
    saw(a); dropStalePick(a);
    const choice = S.picks[a.id] || null;
    const text = loadDraft(a.id).trim();
    const images = S.images[a.id] || [];
    if (!choice && !text && !images.length) { S.notes[a.id] = { err: true, text: '先選一個選項，或寫一句話。' }; render(); return; }
    const l = S.lost[a.id];
    if (l && l.opt) { // she pressed an option, and it did not count
      if (!l.asked) l.asked = clock();
      if (clock() - l.asked < 800) { S.notes[a.id] = { err: true, text: '剛才按的選項沒有算到，還沒送出。看一下現在選的，對的話再按一次。' }; render(); return; }
      S.lost[a.id] = null;
    }
    if (changedSince(a) && !(sure(a) && sure(a).at !== null && clock() - sure(a).at > 800)) { // a double click does not count as the second press
      if (!sure(a)) S.sure[a.id] = { rev: rev(a), at: clock() };
      S.notes[a.id] = { err: true, rev: rev(a), changed: true }; render(); return;
    }
    const v = seen(a.id);
    delete S.unsure[a.id]; S.sending[a.id] = true; S.notes[a.id] = { text: '送出中…' }; render();
    try {
      const r = await fetch('/api/answer', { ...within(60000), method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ askId: a.id, choice, text, images, askRev: rev(a), ...(v.first < rev(a) ? { askFirst: v.first } : {}) }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) {
        S.notes[a.id] = { err: true, text: j.message || ('沒送出去（' + r.status + '）。') }; S.editing[a.id] = true; // in view also when she has answered on another device meanwhile
        if (j.error === 'changed') { S.sure[a.id] = { rev: j.askRev, at: null }; S.notes[a.id] = { err: true, rev: j.askRev, changed: true }; } // changed on the way: said on the new text; the second press counts 0.8 s after that is drawn
        if (j.error === 'closed') refused(a, choice);
      } else {
        setSeen(a.id, v.first, rev(a)); if (j.answer) { S.mine[a.id] = j.answer; S.data.answers[a.id] = j.answer; S.data.deliveredTo[a.id] = []; }
        sent(a.id);
      }
    } catch (e) { S.notes[a.id] = { err: true, text: '沒送出去：服務沒有回應。' }; S.unsure[a.id] = { choice, text, images: images.join() }; }
    S.sending[a.id] = false; if (!(S.notes[a.id] || {}).changed) render(); await refresh(); // what became of it is said at once; that the text has changed, together with the new text
  }
  function dropStalePick(a) { // the option that was picked says something else now, or is gone
    const o = S.pickOf[a.id]; if (S.picks[a.id] && o && !(a.options || []).some((x) => JSON.stringify(x) === o)) { S.gone[a.id] = JSON.parse(o).label; S.picks[a.id] = null; S.pickOf[a.id] = null; }
  }
  function pickOfAnswer(a) { // she changes an answer: marked is the option of the present one, wherever she gave it, until she presses another one here
    const ans = S.data.answers[a.id]; const which = [ans.at, ans.rev].join(); if (S.picks[a.id] !== undefined && (!S.auto[a.id] || S.auto[a.id] === which)) return;
    const was = S.picks[a.id]; unpick(a.id); if (ans.choice) { S.picks[a.id] = ans.choice; S.auto[a.id] = which; } if (S.picks[a.id] !== was) S.flip[a.id] = (S.flip[a.id] || 0) + 1;
  }
  function controls(a, where) {
    const rid = (where === 'panel' ? 'preply-' : 'reply-') + a.id;
    const box = el('div', 'compose'); box.tabIndex = -1;
    box.addEventListener('dragover', (e) => { if (Array.from(e.dataTransfer.items || []).some((i) => i.kind === 'file')) { e.preventDefault(); box.classList.add('dragover'); } });
    box.addEventListener('dragleave', () => box.classList.remove('dragover'));
    box.addEventListener('drop', (e) => { box.classList.remove('dragover'); const f = imageFiles(e.dataTransfer); if (f.length) { e.preventDefault(); attachImages(a.id, f); } });
    const ans = S.data.answers[a.id];
    if ((a.options || []).length) {
      const opts = el('div', 'opts');
      for (const o of a.options) {
        const b = el('button', 'opt' + (o.key === a.recommend ? ' recommended' : '') + (S.picks[a.id] === o.key ? ' chosen' : ''));
        b.type = 'button'; b.setAttribute('aria-pressed', String(S.picks[a.id] === o.key));
        if (o.key === a.recommend) b.append(el('span', 'rtag', '建議'));
        b.append(el('span', null, o.label)); if (o.note) b.append(el('small', null, o.note));
        b.dataset.k = 'opt:' + o.key;
        b.addEventListener('click', () => { if (S.sending[a.id]) return; saw(a); S.gone[a.id] = null; S.picks[a.id] = S.picks[a.id] === o.key ? null : o.key; S.pickOf[a.id] = JSON.stringify(o); delete S.auto[a.id]; render(); });
        opts.append(b);
      }
      box.append(opts);
    }
    const draft = loadDraft(a.id); if (draft && (markOf(a.id) || {}).rev !== nowRev(a.id)) mark(a.id);
    const showText = S.compose[a.id] || Boolean(draft) || !(a.options || []).length;
    if (showText) {
      const ta = el('textarea'); ta.id = rid; ta.value = draft;
      ta.placeholder = '想補充的話（可留空）；也可以直接貼上圖片'; ta.setAttribute('aria-label', '回覆：' + a.title);
      ta.addEventListener('input', () => { saw(a); saveDraft(a.id, ta.value); if (ta.value) mark(a.id); else unmark(a.id); });
      box.append(ta);
    }
    if ((S.images[a.id] || []).length) box.append(thumbs(S.images[a.id], true, a.id));
    const row = el('div', 'send-row');
    const parts = changedSince(a); const anyway = S.gone[a.id] ? '不選就送出' : '照樣送出';
    const btn = el('button', 'send', sure(a) && parts ? anyway : ans ? '送出新的回覆' : '送出'); btn.type = 'button'; btn.dataset.k = 'send'; btn.disabled = Boolean(S.sending[a.id]);
    btn.addEventListener('click', () => sendAnswer(a)); row.append(btn);
    const pick = el('input'); pick.type = 'file'; pick.accept = IMG_OK.join(','); pick.multiple = true; pick.hidden = true;
    pick.addEventListener('change', () => { const f = Array.from(pick.files || []); if (f.length) attachImages(a.id, f); });
    const pb = el('button', 'text-btn', '＋ 附圖'); pb.type = 'button'; pb.title = '也可以直接 Ctrl+V 貼上，或把圖片拖進來'; pb.addEventListener('click', () => pick.click());
    if (!showText) { const t = el('button', 'text-btn', '＋ 補充一句'); t.type = 'button'; t.addEventListener('click', () => { S.compose[a.id] = true; render(); const x = $(rid); if (x) x.focus(); }); row.append(t); }
    row.append(pb, pick);
    if (ans) { const c = el('button', 'text-btn', '取消'); c.type = 'button'; c.addEventListener('click', () => { S.editing[a.id] = false; S.notes[a.id] = null; unmark(a.id); unpick(a.id); render(); }); row.append(c); }
    const n = S.notes[a.id]; if (n && (!n.rev || n.rev === rev(a))) row.append(el('span', 'note' + (n.err ? ' err' : ''), n.changed ? '這題改過了' + (parts ? '（' + parts + '）' : '') + '，還沒送出。看一下現在的內容，要' + anyway + '就再按一次。' : n.text));
    box.append(row);
    return box;
  }
  function askCard(a, compact, where) {
    const card = drawCard(a, compact, where);
    if (missed(a.id)) card.append(el('div', 'note err missed', MISSED));
    return card;
  }
  function drawCard(a, compact, where) {
    const st = askState(a); const ans = S.data.answers[a.id];
    const card = el('article', 'ask ' + st); card.id = (where === 'panel' ? 'pask-' : 'ask-') + a.id; card.dataset.ask = a.id; card.dataset.rev = rev(a);
    const meta = el('div', 'ask-meta');
    meta.append(el('span', 'who', label(a.from)));
    if (!compact && st !== 'closed') meta.append(el('span', 'tag' + (a.kind === 'act' ? ' act' : ''), a.kind === 'act' ? '要你動手' : '要你決定'));
    if (a.approval && !compact) meta.append(el('span', 'tag approval', '正式核准'));
    meta.append(el('span', 'time', st === 'open' ? (ago(a.createdAt) ? '等了 ' + ago(a.createdAt) : '剛剛') : fmt(a.closedAt || a.createdAt)));
    card.append(meta);
    card.append(el('h3', null, a.title));
    if (st === 'answered' && editing(a)) pickOfAnswer(a);
    if ((st === 'open' || (st === 'answered' && editing(a))) && rev(a) > 1) {
      dropStalePick(a); if (sure(a) && sure(a).at === null) sure(a).at = clock(); const at = a.versions[a.versions.length - 1].at; const parts = changedSince(a);
      if (!parts) meta.append(el('span', 'tag', fmt(at) + ' 改過'));
      else {
        const line = el('div', 'changed'); line.append(el('span', null, (Date.now() - new Date(at).getTime() < 1800000 ? '這題剛改過（' + fmt(at) + '）：' : '你看過之後，這題在 ' + fmt(at) + ' 改過：') + parts + (S.gone[a.id] ? '。你原本選的「' + S.gone[a.id] + '」改掉了，要的話請重選。' : '')));
        const ok = el('button', 'text-btn', '知道了'); ok.type = 'button'; ok.addEventListener('click', () => { setSeen(a.id, seen(a.id).first, rev(a)); S.notes[a.id] = null; S.gone[a.id] = null; render(); });
        line.append(ok); card.append(line);
      }
    }
    if (st === 'closed') {
      if (a.status === 'withdrawn') meta.append(el('span', 'tag', '撤回')); if (a.outcome) card.append(el('div', 'outcome', a.outcome));
      if (left(a)) {
        const line = el('div', 'changed unsent'); line.append(el('span', null, (a.status === 'withdrawn' ? '這題撤回了' : '這題已經處理完了') + '，你的回覆沒有送出：' + ([(markOf(a.id) || {}).label, loadDraft(a.id).trim()].filter(Boolean).join('：') || '（只附圖）')));
        const ok = el('button', 'text-btn', '收起來'); ok.type = 'button'; ok.addEventListener('click', () => { sent(a.id); render(); });
        line.append(ok); card.append(line); if ((S.images[a.id] || []).length) card.append(thumbs(S.images[a.id], false));
      }
      return card;
    }
    if (st === 'answered' && !editing(a)) {
      const mine = el('div', 'my-answer'); mine.append(el('b', null, '你回覆了'), [ans.choiceLabel, ans.text].filter(Boolean).join('：') || '（只附圖）');
      if ((ans.images || []).length) mine.append(thumbs(ans.images, false));
      card.append(mine);
      const recips = [a.from].concat(a.notify || []); const got = (S.data.deliveredTo && S.data.deliveredTo[a.id]) || [];
      const tags = el('div', 'ask-meta');
      for (const r of recips) tags.append(el('span', 'tag ' + (got.includes(r) ? 'ok' : 'pending'), got.includes(r) ? '已送達 ' + short(r) : '等 ' + short(r) + ' 讀取'));
      const edit = el('button', 'text-btn', '改回覆'); edit.type = 'button'; edit.addEventListener('click', () => { unpick(a.id); S.editing[a.id] = true; render(); }); // (what she had picked here before that answer, and never sent, is older)
      tags.append(edit); card.append(tags);
      return card;
    }
    if (st === 'answered') { const now = el('div', 'my-answer'); now.append(el('b', null, '目前的回覆'), [ans.choiceLabel, ans.text].filter(Boolean).join('：') || '（只附圖）'); card.append(now); }
    if (a.context) {
      const long = a.context.length > 900 || a.context.split('\n').length > 18;
      const folded = long && !S.ctxOpen[a.id];
      const ctx = el('div', 'ctx' + (folded ? ' folded' : '')); ctx.append(renderMd(a.context));
      if (folded) { ctx.title = '點一下看完整背景'; ctx.addEventListener('click', (e) => { if (e.target.closest('a, button')) return; S.ctxOpen[a.id] = true; render(); }); }
      card.append(ctx);
      if (long) { const t = el('button', 'text-btn', S.ctxOpen[a.id] ? '收起背景' : '看完整背景'); t.type = 'button'; t.addEventListener('click', () => { S.ctxOpen[a.id] = !S.ctxOpen[a.id]; render(); }); card.append(t); }
    }
    if ((a.images || []).length) card.append(picsOf(a, where));
    if (a.recommendText || a.recommend) {
      const rec = el('div', 'rec');
      const opt = (a.options || []).find((o) => o.key === a.recommend);
      rec.append(el('b', null, '建議' + (opt ? '：' + opt.label : '')), el('span', null, a.recommendText || ''));
      card.append(rec);
    }
    card.append(controls(a, where));
    return card;
  }
  function renderHome() {
    renderHero(); renderTrail();
    const open = S.data.asks.filter((a) => (askState(a) === 'open' || left(a)) && match(a.from)).sort((x, y) => String(x.createdAt).localeCompare(String(y.createdAt)));
    const host = $('asks'); host.textContent = '';
    const gs = groups();
    if (open.length && gs.length > 1 && !S.filter) {
      const used = new Set();
      for (const g of gs.concat([{ key: '', label: '其他' }])) {
        const items = open.filter((a) => (groupOfFrom(a.from) || '') === g.key && !used.has(a.id));
        if (!items.length) continue;
        items.forEach((a) => used.add(a.id));
        const head = el('h2', 'group-h'); head.append(el('span', null, g.label), el('em', null, String(items.length))); host.append(head);
        items.forEach((a) => host.append(askCard(a)));
      }
    } else if (!open.length) {
      const e = el('div', 'empty-state');
      e.append(el('strong', null, S.filter ? short(S.filter) + ' 沒有等你的事' : '都處理完了'), el('span', null, S.filter ? '點上面的石頭換一個人，或看全部。' : '有新的問題時，這裡會出現一張卡。'));
      host.append(e);
    } else if (!(open.length && gs.length > 1 && !S.filter)) open.forEach((a) => host.append(askCard(a)));
    const answered = S.data.asks.filter((a) => askState(a) === 'answered' && match(a.from)).sort((x, y) => String(y.createdAt).localeCompare(String(x.createdAt)));
    $('answered-block').hidden = !answered.length;
    const ah = $('answered'); ah.textContent = ''; answered.forEach((a) => ah.append(askCard(a)));
    const done = S.data.asks.filter((a) => askState(a) === 'closed' && !left(a) && match(a.from)).sort((x, y) => String(y.closedAt || y.createdAt).localeCompare(String(x.closedAt || x.createdAt)));
    $('count-done').textContent = String(done.length);
    const dh = $('done'); dh.textContent = ''; done.slice(0, 40).forEach((a) => dh.append(askCard(a, true)));
  }

  // ---------- org ----------
  function renderOrg() { /* the org chart is drawn by renderTalkList (tree + conversation) */ }
  function renderUnplaced() {
    const box = $('unplaced'); box.textContent = '';
    const list = (groups()[0] || {}).bySession ? [] : (S.data.unplaced || []);
    box.hidden = !list.length; if (!list.length) return;
    box.append(el('h3', null, '還沒放進組織圖的 session（' + list.length + '）'));
    box.append(el('p', null, '這些視窗正在跑 Claude Code 或 Codex，但組織圖上沒有它們。請負責那條線的主控用 desk org node 補上（名字、負責什麼、屬於哪條線）。'));
    const ul = el('ul'); list.forEach((d) => ul.append(el('li', null, d.tmux + (d.agent === 'codex' ? '（Codex）' : '')))); box.append(ul);
  }
  // ---------- feed (recent activity) ----------
  const F = { busy: false };
  const wide = window.matchMedia('(min-width: 1400px)');
  wide.addEventListener('change', loadFeed);
  async function loadFeed() {
    if (F.busy || !wide.matches || !S.data) return; F.busy = true;
    try { const r = await fetch('/api/log?limit=14', { cache: 'no-store' }); const j = await r.json(); renderFeed(j.entries || []); } catch (e) {}
    F.busy = false;
  }
  function renderFeed(entries) {
    const host = $('feed'); host.textContent = '';
    if (!entries.length) { host.append(el('li', 'note', '還沒有動態。')); return; }
    for (const e of entries) {
      const li = el('li', 'f-' + (e.kind || 'note'));
      const m = el('div', 'f-meta'); m.append(el('span', 'time', fmt(e.at)), el('span', null, e.from === S.data.owner ? '你' : short(e.from)), el('span', null, KIND[e.kind] || '日誌'));
      li.append(m, el('div', 'f-text', String(e.text).replace(/\*\*/g, '').split('\n').slice(0, 2).join(' ')));
      host.append(li);
    }
  }

  // ---------- big projects (one row per feature) ----------
  const rowDone = (r) => (r.status || '') === '完成';
  function scrollToProject() {
    if (!S.scrollProj || S.view !== 'board') return;
    const t = $('proj-' + S.scrollProj); if (!t) return;
    S.scrollProj = null; t.scrollIntoView({ block: 'start' });
  }
  function renderProjects() {
    const host = $('projects'); if (!host) return; host.textContent = '';
    for (const pj of (S.data.projects || []).slice().sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))) {
      const rows = pj.rows || [];
      const sec = el('section', 'proj'); sec.id = 'proj-' + pj.id;
      const head = el('div', 'proj-head');
      const h = el('h3'); const a = el('a', null, pj.title); a.href = '#board/' + encodeURIComponent(pj.id); h.append(a);
      head.append(h, el('span', 'proj-meta', rows.filter(rowDone).length + ' / ' + rows.length + ' 完成 · 更新 ' + fmt(pj.updatedAt)));
      sec.append(head);
      const tbl = el('div', 'ptable'); tbl.setAttribute('role', 'table'); tbl.setAttribute('aria-label', pj.title);
      const hr = el('div', 'prow phead'); hr.setAttribute('role', 'row');
      for (const t of ['項目', '現在', '目標', '負責', '卡住']) { const c = el('div', 'pc', t); c.setAttribute('role', 'columnheader'); hr.append(c); }
      tbl.append(hr);
      const secs = pj.sections || [];
      const known = new Set(secs.map((x) => x.id));
      const groups = [[null, rows.filter((r) => !r.section || !known.has(r.section))]].concat(secs.map((x) => [x, rows.filter((r) => r.section === x.id)]));
      for (const [sec, list] of groups) {
        if (sec) {
          const sh = el('div', 'prow psec'); sh.setAttribute('role', 'row');
          const c = el('div', 'pc'); c.setAttribute('role', 'rowheader'); c.append(el('span', 'psec-title', sec.title));
          const n = list.filter(rowDone).length; if (list.length) c.append(el('span', 'psec-count', n + ' / ' + list.length));
          sh.append(c); tbl.append(sh);
          if (!list.length) { const e = el('div', 'prow pempty'); e.setAttribute('role', 'row'); const ec = el('div', 'pc', '還沒填' + ((sec.owner || []).length ? '（由 ' + sec.owner.map(short).join('、') + ' 填）' : '')); ec.setAttribute('role', 'cell'); e.append(ec); tbl.append(e); }
        }
      for (const r of list) {
        const done = rowDone(r); const blocked = !done && Boolean(r.blocker);
        const tr = el('div', 'prow' + (done ? ' done' : '') + (blocked ? ' blocked' : '')); tr.setAttribute('role', 'row');
        const cell = (k, labelText, v) => { const c = el('div', 'pc pc-' + k + (v ? '' : ' empty'), v || '—'); c.setAttribute('role', 'cell'); c.dataset.label = labelText; return c; };
        const title = el('div', 'pc pc-title'); title.setAttribute('role', 'cell');
        title.append(el('span', 'p-name', r.title));
        if (r.status || blocked) title.append(el('span', 'p-status', blocked && !r.status ? '卡住' : r.status));
        tr.append(title, cell('now', '現在', r.now), cell('target', '目標', r.target), cell('owner', '負責', (r.owner || []).map(short).join('、')), cell('blocker', '卡住', r.blocker));
        tr.title = '更新 ' + fmt(r.updatedAt) + (r.by ? '（' + short(r.by) + '）' : '');
        tbl.append(tr);
      }
      }
      sec.append(tbl); host.append(sec);
    }
    scrollToProject();
  }

  // ---------- board ----------
  function renderBoard() {
    renderProjects();
    const host = $('board-cols'); host.textContent = '';
    const cards = S.data.board;
    const lineOf = (c) => (node(c.owner) || {}).line || 'other';
    const lines = ((S.data.org || {}).lines || []).map((l) => [l.key, l.label]);
    // A line key used on a node but never declared in org.lines (a fresh desk declares none) still gets a column, named by its key.
    for (const c of cards) { const k = lineOf(c); if (k !== 'other' && !lines.some(([key]) => key === k)) lines.push([k, k]); }
    lines.push(['other', '其他']);
    for (const [key, name] of lines) {
      const items = cards.filter((c) => lineOf(c) === key).sort((a, b) => (hotWaits(b) ? 1 : 0) - (hotWaits(a) ? 1 : 0) || String(b.updatedAt).localeCompare(String(a.updatedAt)));
      if (!items.length) continue;
      const col = el('section', 'col'); const h = el('h3', null, name); h.append(el('span', null, String(items.length))); col.append(h);
      for (const c of items) {
        const hot = waitsOwner(c.waitingOn) || hotWaits(c);
        const b = el('article', 'bcard' + (hot ? ' hot' : ''));
        const top = el('div', 'b-top'); top.append(el('span', 'who', short(c.owner)), el('span', 'time', (c.status ? c.status + ' · ' : '') + fmt(c.updatedAt)));
        b.append(top, el('div', 'b-title', c.title), el('div', 'b-now', c.now || ''));
        const more = el('div', 'b-more');
        if (c.next) { const r = el('div'); r.append(el('span', 'k', '下一步'), c.next); more.append(r); }
        if (c.waitingOn) { const r = el('div'); r.append(el('span', 'k', '等'), c.waitingOn); more.append(r); }
        if (more.childNodes.length) b.append(more);
        for (const askId of (c.waitsOn || [])) {
          const ask = S.data.asks.find((x) => x.id === askId);
          const link = el('button', 'b-waits', (ask && askState(ask) === 'open' ? '等你回覆：' : '已回覆：') + (ask ? ask.title : askId)); link.type = 'button';
          link.addEventListener('click', () => { location.hash = '#home'; setTimeout(() => { const t = $('ask-' + askId); if (t) { t.scrollIntoView({ block: 'center' }); t.classList.add('flash'); setTimeout(() => t.classList.remove('flash'), 1400); } }, 60); });
          b.append(link);
        }
        if (c.migrated) b.append(el('div', 'b-stale', '舊看板搬來，等負責人改寫'));
        col.append(b);
      }
      host.append(col);
    }
  }

  // ---------- decisions ----------
  async function loadFull(id, box) {
    if (S.full[id]) { box.textContent = S.full[id]; return; }
    box.textContent = '載入中…';
    try { const r = await fetch('/api/decision/' + encodeURIComponent(id)); const j = await r.json(); S.full[id] = j.full || '（沒有額外的全文）'; box.textContent = S.full[id]; }
    catch (e) { box.textContent = '讀不到全文。'; }
  }
  function renderDecisions() {
    const host = $('decision-list'); host.textContent = '';
    const q = S.q.trim().toLowerCase();
    const list = S.data.decisions
      .filter((d) => S.showSuperseded || d.status !== 'superseded')
      .filter((d) => !q || [d.id, d.title, d.fullTitle, d.words, (d.points || []).join(' ')].join(' ').toLowerCase().includes(q))
      .sort((a, b) => (a.status === 'superseded') - (b.status === 'superseded') || b.num - a.num);
    if (!list.length) { const e = el('li', 'empty-state'); e.append(el('strong', null, '找不到'), el('span', null, '換個字搜尋看看。')); host.append(e); return; }
    for (const d of list) {
      const li = el('li', 'dec' + (d.status === 'superseded' ? ' superseded' : ''));
      const num = el('div', 'dec-num', d.id === 'D-early' ? '早' : String(d.num)); num.append(el('small', null, d.date || ''));
      const body = el('div', 'dec-body');
      body.append(el('h3', 'dec-title', d.title), el('p', 'dec-words' + (d.noWords ? ' nowords' : ''), d.words));
      const flags = el('div', 'dec-flags');
      if (d.status === 'superseded') flags.append(el('span', 'tag', '已被 ' + d.supersededBy + ' 取代'));
      if (d.partlyBy && d.partlyBy.length) flags.append(el('span', 'tag', '部分被 ' + d.partlyBy.join('、') + ' 修改'));
      if (d.where) flags.append(el('span', 'tag', d.where));
      for (const n of d.notes || []) body.append(el('p', 'dec-note', '補充（' + fmt(n.at) + '）：' + n.text));
      if (flags.childNodes.length) body.append(flags);
      if ((d.points && d.points.length) || d.hasFull) {
        const det = el('details'); det.append(el('summary', null, '重點與全文'));
        if (d.points && d.points.length) { const ul = el('ul'); d.points.forEach((x) => ul.append(el('li', null, x))); det.append(ul); }
        if (d.hasFull) { const box = el('div', 'fulltext'); det.append(box); det.addEventListener('toggle', () => { if (det.open) loadFull(d.id, box); }); }
        body.append(det);
      }
      li.append(num, body); host.append(li);
    }
  }

  // ---------- log ----------
  const L = { entries: [], more: false, loaded: false, busy: false, q: '', from: '', day: '', open: {} };
  const KIND = { note: '日誌', ask: '提問', answer: '你的回覆', board: '看板', decision: '決定', message: '你傳話' };
  async function loadLog(append) {
    if (L.busy) return; L.busy = true;
    const params = new URLSearchParams({ limit: '50' });
    if (L.q) params.set('q', L.q); if (L.from) params.set('from', L.from); if (L.day) params.set('day', L.day);
    if (append && L.entries.length) { const last = L.entries[L.entries.length - 1]; params.set('before', last.at + '|' + last.id); }
    try { const r = await fetch('/api/log?' + params.toString(), { cache: 'no-store' }); const j = await r.json(); L.entries = append ? L.entries.concat(j.entries) : j.entries; L.more = j.more; L.loaded = true; }
    catch (e) {}
    L.busy = false; renderLog();
  }
  function renderLog() {
    const sel = $('log-from');
    if (sel.options.length <= 1 && S.data) {
      for (const n of nodes()) { if (n.line === 'root') continue; const o = el('option', null, label(n.id)); o.value = n.id; sel.append(o); }
      const o = el('option', null, '你'); o.value = S.data.owner || 'owner'; sel.append(o);
    }
    const host = $('log-list'); host.textContent = '';
    if (!L.loaded) { host.append(el('li', 'note', '載入中…')); return; }
    if (!L.entries.length) { const e = el('li', 'empty-state'); e.append(el('strong', null, '沒有符合的日誌')); host.append(e); }
    for (const e of L.entries) {
      const li = el('li', 'lentry k-' + (e.kind || 'note'));
      const m = el('div', 'l-meta'); m.append(el('span', 'time', fmt(e.at)), el('span', 'who', e.from === S.data.owner ? '你' : short(e.from)), el('span', null, KIND[e.kind] || '日誌'));
      if (e.topic) m.append(el('span', 'mono', e.topic));
      if (e.imported) m.append(el('span', null, '舊日誌'));
      const t = el('div', 'l-text' + (L.open[e.id] ? ' open' : ''), String(e.text).replace(/\*\*/g, ''));
      t.addEventListener('click', () => { L.open[e.id] = !L.open[e.id]; t.classList.toggle('open'); });
      li.append(m, t); host.append(li);
    }
    $('log-more').hidden = !L.more;
  }
  let logTimer = null;
  const relog = () => { clearTimeout(logTimer); logTimer = setTimeout(() => loadLog(false), 250); };
  $('log-q').addEventListener('input', (e) => { L.q = e.target.value.trim(); relog(); });
  $('log-from').addEventListener('change', (e) => { L.from = e.target.value; relog(); });
  $('log-day').addEventListener('change', (e) => { L.day = e.target.value; relog(); });
  $('log-more').addEventListener('click', () => loadLog(true));


  // ---------- talk: conversations with each session ----------
  const C = { list: null, sel: null, pages: [], cursor: null, lower: null, sid: '', listening: false, none: false, loading: false, err: '', open: {}, busyList: false, dirty: true, sig: '', askSig: '', recentSig: '', moreRecent: false, only: false };
  try { C.only = localStorage.getItem('desk-talk-only') === '1'; } catch (e) {}
  const setOnly = (v) => { C.only = Boolean(v); try { localStorage.setItem('desk-talk-only', C.only ? '1' : '0'); } catch (e) {} };
  const talkKey = (id) => 'talk:' + id;
  async function loadConvos() {
    if (C.busyList || !S.data) return; C.busyList = true;
    try { const r = await fetch('/api/convos', { cache: 'no-store' }); if (r.ok) C.list = (await r.json()).convos || []; } catch (e) {}
    C.busyList = false; if (userBusy()) { if (!U.deferred) { U.deferred = true; setTimeout(() => { U.deferred = false; bgRender(); }, 700); } } else { renderTalkList(); renderTalkPanel(); }
  }
  async function loadConvo(more, bg) {
    if (!C.sel || C.loading) return;
    const id = C.sel; C.loading = true; if (more) { C.dirty = true; renderTalkPanel(); }
    try {
      // Older pages are tied to the same transcript (sid) and share one time boundary (until = the newer page's lower).
      const q = (more && C.cursor != null ? '?before=' + encodeURIComponent(C.cursor) + (C.lower != null ? '&until=' + encodeURIComponent(C.lower) : '') + (C.sid ? '&sid=' + encodeURIComponent(C.sid) : '') : '?') + (C.only ? '&mine=1' : '');
      const r = await fetch('/api/convo/' + encodeURIComponent(id) + q, { cache: 'no-store' });
      const j = await r.json().catch(() => ({}));
      if (id !== C.sel) { C.loading = false; return; }
      if (r.status === 409 && more) { Object.assign(C, { pages: [], cursor: null, lower: null, sid: '', sig: '', loading: false }); return loadConvo(false); }
      if (!r.ok) { C.err = j.message || ('讀不到（' + r.status + '）'); C.dirty = true; }
      else if (more) { C.pages.push(j.turns || []); C.cursor = j.cursor; C.lower = j.lower; C.dirty = true; }
      else {
        const sig = JSON.stringify([j.turns, j.listening, j.cursor, j.none, j.sid]);
        if (sig !== C.sig) { C.sig = sig; C.pages = [j.turns || []]; C.cursor = j.cursor; C.lower = j.lower; C.sid = j.sid || ''; C.listening = Boolean(j.listening); C.none = Boolean(j.none); C.err = ''; C.dirty = true; }
      }
    } catch (e) { C.err = '服務沒有回應'; C.dirty = true; }
    C.loading = false; if (bg) bgTalkPanel(); else renderTalkPanel();
  }
  function selectTalk(id, fromHash) {
    if (C.sel === id) return;
    Object.assign(C, { sel: id, pages: [], cursor: null, lower: null, sid: '', err: '', none: false, sig: '', open: {}, dirty: true });
    if (!fromHash) history.replaceState(null, '', '#org/' + encodeURIComponent(id));
    renderTalkList(); renderTalkPanel(); loadConvo(false);
    const p = $('talk-panel'); if (p && window.matchMedia('(max-width: 1100px)').matches) window.scrollTo(0, 0);
  }
  // A session's open questions, plus ones answered in the last 15 minutes (so a reply sent here stays visible with its delivery state).
  function panelAsks(id) {
    const now = Date.now();
    return S.data.asks.filter((a) => a.from === id && (askState(a) === 'open' || left(a) || (askState(a) === 'answered' && (editing(a) || now - new Date((S.data.answers[a.id] || {}).at || 0).getTime() < 15 * 60000))))
      .sort((x, y) => String(x.createdAt).localeCompare(String(y.createdAt)));
  }
  // Her latest words to each session (typed in its window, or sent from the desk), newest first.
  function recentTalks() {
    const out = [];
    for (const c of C.list || []) {
      const n = node(c.id); if (!n) continue;
      const win = c.you && c.youAt ? { at: c.youAt, text: c.you, via: 'win', reply: c.youReply || '', replyAt: c.youReplyAt || null } : null;
      const dk = c.desk ? { at: c.desk.at, text: c.desk.text || (c.desk.images ? '（附圖 ' + c.desk.images + ' 張）' : ''), via: 'desk', delivered: c.desk.delivered } : null;
      const pick = win && dk ? (Date.parse(win.at) >= Date.parse(dk.at) ? win : dk) : (win || dk);
      if (pick && Date.now() - Date.parse(pick.at) < 14 * 86400000) out.push({ id: c.id, ...pick });
    }
    return out.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  }
  function renderRecent(host) {
    const head = el('div', 'talk-head'); head.append(el('h3', null, '你最近的對話'), el('div', 'talk-sub', '你最近跟每個 session 說的最後一句（14 天內）。點一下就打開那段對話，只看你們的來回。'));
    host.append(head);
    if (!C.list) { host.append(el('p', 'note', '讀取對話中…')); return; }
    const all = recentTalks();
    if (!all.length) { host.append(el('div', 'talk-empty', '最近 14 天沒有對話。從左邊選一個 session 跟它說。')); return; }
    const list = el('div', 'recent');
    const limit = C.moreRecent ? 30 : (window.matchMedia('(max-width: 1100px)').matches ? 3 : 8); // on a phone the list sits above the tree
    for (const r of all.slice(0, limit)) {
      const b = el('button', 'recent-row ' + r.via); b.type = 'button';
      const top = el('span', 'rr-top'); top.append(el('span', 'rr-name', winOf((node(r.id) || {}).tmux) || r.id), el('span', 'rr-via', r.via === 'desk' ? '從 desk' : '在視窗'), el('span', 'ti-time', fmt(r.at)));
      b.append(top, el('span', 'rr-you', r.text || ''));
      if (r.via === 'win') b.append(el('span', 'rr-reply' + (r.reply ? '' : ' none'), r.reply ? '它回：' + r.reply : '還沒有文字回覆'));
      else b.append(el('span', 'rr-reply none', r.delivered ? '已送到，回覆在對話裡' : '還沒送到：它下次掛上 desk wait 時會收到'));
      b.addEventListener('click', () => { setOnly(true); selectTalk(r.id); });
      list.append(b);
    }
    host.append(list);
    if (all.length > limit || C.moreRecent) { const m = el('button', 'text-btn', C.moreRecent ? '收起' : '看更多（共 ' + all.length + ' 個）'); m.type = 'button'; m.addEventListener('click', () => { C.moreRecent = !C.moreRecent; C.dirty = true; renderTalkPanel(); }); host.append(m); }
  }
  // The org chart: a tree from the owner down (parent links), each card showing what that session is doing now.
  function renderTalkList() {
    const host = $('talk-list'); if (!host || !S.data) return; host.textContent = '';
    const by = Object.fromEntries((C.list || []).map((x) => [x.id, x]));
    const norm = (x) => String(x || '').replace(/\s+/g, '');
    const all = nodes(); const root = all.find((n) => n.line === 'root'); const kids = {};
    for (const n of all) { if (n === root) continue; const k = n.parent && all.some((m) => m.id === n.parent) ? n.parent : ''; (kids[k] = kids[k] || []).push(n); }
    const card = (n) => {
      const c = by[n.id] || {}; const w = waitingFor(n.id);
      const st = (S.data.stale || []).find((x) => x.id === n.id); // its waiter is not taking what should wake it
      const live = c.listening || (S.data.listening || []).includes(n.id);
      const far = remoteOf(n); const lost = far && !far.up; const up = live || lost || isUp(n);
      const b = el('button', 'oc' + (C.sel === n.id ? ' selected' : '') + (w ? ' waiting' : '') + (!up ? ' idle' : '')); b.type = 'button';
      const top = el('span', 'oc-top'); top.append(el('span', 'oc-name', winOf(n.tmux) || n.id));
      if (far) top.append(el('span', 'oc-host', far.label));
      if (n.agent === 'codex') top.append(el('span', 'oc-host', 'Codex'));
      if (live) top.append(el('span', 'ti-live', '在聽'));
      top.append(el('span', 'ti-time', fmt(c.replyAt || c.at)));
      b.append(top, el('span', 'oc-role', n.name || ''));
      if (w || !up || st || lost) {
        const flags = el('span', 'oc-flags');
        if (w) flags.append(el('span', 'oc-flag asks', '有 ' + w + ' 件問你'));
        if (st) flags.append(el('span', 'oc-flag stale', (st.stopped ? '被按停了，在它的視窗打一句話才會收信 · ' : st.codex ? '訊息還沒看 · ' : '等待沒掛 · ') + fmt(st.oldest.at) + ' 起'));
        if (lost) flags.append(el('span', 'oc-flag off', '連不上 ' + far.label)); else if (!up) flags.append(el('span', 'oc-flag off', '沒開著'));
        b.append(flags);
      }
      if (n.now) b.append(el('span', 'oc-now', n.now));
      b.title = [n.tmux || n.id, n.name, n.note, far && ('在 ' + far.label), lost ? '現在連不上那台，不知道有沒有開' : !up && '視窗現在沒開著', st && ('desk wait 沒在收：' + st.count + ' 件沒送到，最早 ' + st.oldest.ref)].filter(Boolean).join('\n');
      b.setAttribute('aria-current', String(C.sel === n.id));
      b.setAttribute('aria-label', (winOf(n.tmux) || n.id) + (w ? '，有 ' + w + ' 件問你' : '') + (st ? '，等待沒掛' : '') + (far ? '，在 ' + far.label : '') + (!up ? '，沒開著' : ''));
      b.addEventListener('click', () => selectTalk(n.id));
      return b;
    };
    const branch = (pid) => { const list = kids[pid] || []; if (!list.length) return null; const ul = el('ul'); for (const n of list) { const li = el('li'); li.append(card(n)); const sub = branch(n.id); if (sub) li.append(sub); ul.append(li); } return ul; };
    const tree = el('div', 'tree');
    const top = el('div', 'tree-root'); top.append(el('span', 'oc-name', '你'), el('span', 'oc-role', 'owner · ' + (S.data.owner || '')));
    tree.append(top);
    const sub = root ? branch(root.id) : null; if (sub) tree.append(sub);
    host.append(tree);
    const loose = root ? (kids[''] || []) : [];
    const unreg = (S.data.running || []).filter((r) => !all.some((n) => norm(n.tmux) === norm(r.tmux)));
    if (loose.length || unreg.length) {
      host.append(el('div', 'talk-group', '還沒放進組織圖的'));
      loose.forEach((n) => host.append(card(n)));
      unreg.forEach((r) => host.append(el('div', 'oc unreg-row', r.tmux + (r.agent === 'codex' ? '（Codex）' : '') + ' · 未登記')));
    }
    if (!C.list) host.append(el('p', 'note', '讀取對話中…'));
  }
  // 全部 / 只看你跟它的來回: one switch for every session (remembered), always in the panel's top right.
  function switchOnly(v) { if (C.only === v) return; setOnly(v); Object.assign(C, { pages: [], cursor: null, lower: null, sid: '', sig: '', dirty: true }); renderTalkPanel(); loadConvo(false); }
  function onlySwitch() {
    const g = el('div', 'seg-group'); g.setAttribute('role', 'group'); g.setAttribute('aria-label', '要看哪些對話');
    for (const [v, txt, tip] of [[false, '全部', '它的所有對話，包括背景工作叫醒它的'], [true, '只看你跟它的來回', '只看你說的話（視窗和 desk 都算）和它回你的；每個 session 都套用，會記住']]) {
      const b = el('button', 'seg' + (C.only === v ? ' on' : ''), txt); b.type = 'button'; b.title = tip; b.setAttribute('aria-pressed', String(C.only === v));
      b.addEventListener('click', () => switchOnly(v)); g.append(b);
    }
    return g;
  }
  function placeBox(n) {
    const box = el('div', 'place');
    const row = (k, v) => { if (!v) return; const d = el('div', 'place-row'); d.append(el('span', 'place-k', k), el('span', 'place-v', v)); box.append(d); };
    const par = n.parent ? node(n.parent) : null;
    row('向誰報告', !par || par.line === 'root' ? '你' : (par.tmux || par.id) + (par.name ? '（' + par.name + '）' : ''));
    row('帶', nodes().filter((x) => x.parent === n.id).map((x) => winOf(x.tmux) || x.id).join('、'));
    const far = remoteOf(n); row('在哪台', far ? far.label + (far.up ? '' : '（現在連不上）') : '');
    row('備註', n.note || '');
    row('現在', n.now || '');
    return box;
  }
  function renderRules() {
    const rules = (S.data && S.data.rules) || []; const box = $('org-rules'); if (!box) return;
    box.hidden = !rules.length; const ol = $('org-rules-list'); ol.textContent = '';
    rules.forEach((r) => ol.append(el('li', null, r)));
    box.querySelector('summary').textContent = '聯絡規則（' + rules.length + ' 條，每個 session 開工時都會收到）';
  }
  function renderTalkPanel() { if (held()) { bgTalkPanel(); return; } const y0 = window.scrollY; drawTalkPanel(); measure(y0); }
  function drawTalkPanel() {
    const host = $('talk-panel'); if (!host || !S.data) return;
    $('talk-wrap').classList.toggle('has-sel', Boolean(C.sel));
    const asks = C.sel ? panelAsks(C.sel) : [];
    const askSig = JSON.stringify(asks.map((a) => [a.id, rev(a), changedSince(a), S.gone[a.id], S.lost[a.id], missed(a.id), left(a), editing(a), askState(a), S.data.answers[a.id] && S.data.answers[a.id].rev, S.picks[a.id], S.compose[a.id], S.editing[a.id], S.notes[a.id], S.sending[a.id], S.images[a.id], S.ctxOpen[a.id], (S.data.deliveredTo || {})[a.id]]));
    if (askSig !== C.askSig) { C.askSig = askSig; C.dirty = true; }
    if (!C.sel) { const rs = JSON.stringify([Boolean(C.list), recentTalks().map((r) => [r.id, r.at, r.text, r.reply, r.delivered]), C.moreRecent]); if (rs !== C.recentSig) { C.recentSig = rs; C.dirty = true; } }
    if (!C.dirty) return; C.dirty = false;
    const active = document.activeElement && document.activeElement.id; const sel = active && document.activeElement.selectionStart;
    host.textContent = '';
    if (!C.sel) { renderRecent(host); return; }
    const n = node(C.sel);
    const head = el('div', 'talk-head');
    const back = el('button', 'text-btn talk-back', '← 你最近的對話'); back.type = 'button';
    back.addEventListener('click', () => { C.sel = null; C.dirty = true; history.replaceState(null, '', '#org'); renderTalkList(); renderTalkPanel(); loadConvos(); });
    const sub = el('div', 'talk-sub');
    sub.append(el('span', null, (n && n.name) || ''), el('span', 'talk-state ' + (C.listening ? 'on' : 'off'), C.listening ? '在聽：你說的話幾秒內會送到' : '現在沒在聽：要等它下次掛上 desk wait 才收得到'));
    const title = el('div', 'talk-title'); title.append(el('h3', null, n ? (n.tmux || n.id) : C.sel), onlySwitch());
    head.append(back, title, sub);
    host.append(head);
    if (n) host.append(placeBox(n));
    if (asks.length) {
      const sec = el('section', 'panel-asks'); sec.setAttribute('aria-label', '它問你的事');
      const open = asks.filter((a) => askState(a) === 'open').length;
      sec.append(el('h4', 'panel-h', open ? '它在等你回覆（' + open + ' 件）' : asks.some(left) ? '有回覆沒送出' : '你剛回覆的'));
      asks.forEach((a) => sec.append(askCard(a, false, 'panel')));
      host.append(sec);
    }
    host.append(talkCompose(C.sel));
    if (C.err) host.append(el('p', 'note err', C.err));
    if (!C.pages.length && C.loading) host.append(el('p', 'note', '讀取中…'));
    if (C.none) host.append(el('p', 'note', '還接不到這個 session 的對話紀錄。它下次用 desk（例如掛上 desk wait）時就會接上。'));
    const turns = [].concat(...C.pages.map((pg) => pg.slice().reverse()));
    const shown = C.only ? turns.filter((t) => t.you != null) : turns;
    if (shown.some((t) => t.you != null)) {
      const lg = el('div', 'talk-legend'); lg.append('色條：', el('i', 'sw desk'), '你從 desk 說', el('i', 'sw win'), '你在視窗說'); host.append(lg);
    }
    shown.forEach((t) => host.append(turnView(t, t === shown[0])));
    const loaded = C.pages.length > 0 && !C.err && !C.none;
    const emptyOnly = C.only && loaded && !shown.length;
    if (emptyOnly) {
      const box = el('div', 'talk-none');
      box.append(el('p', null, C.cursor != null ? '最近這段沒有你跟它的來回。' : '你還沒跟它說過話。'));
      const acts = el('div', 'talk-none-acts');
      if (C.cursor != null) { const go = el('button', 'text-btn', C.loading ? '讀取中…' : '往前找'); go.type = 'button'; go.disabled = C.loading; go.addEventListener('click', () => loadConvo(true)); acts.append(go); }
      const all = el('button', 'text-btn', '看全部對話'); all.type = 'button'; all.addEventListener('click', () => switchOnly(false)); acts.append(all);
      box.append(acts); host.append(box);
    }
    if (C.cursor != null && !emptyOnly) {
      const more = el('button', 'more-btn', C.loading ? '讀取中…' : (C.only ? '看更早的來回' : '看更早的對話')); more.type = 'button'; more.disabled = C.loading;
      more.addEventListener('click', () => loadConvo(true)); host.append(more);
    }
    if (active) { const b = document.getElementById(active); if (b && b.tagName === 'TEXTAREA') { b.focus(); try { if (sel != null) b.setSelectionRange(sel, sel); } catch (e) {} } }
  }
  function turnView(t, latest) {
    const key = t.at + '|' + (t.msgId || '');
    const mine = t.you != null; const desk = t.source === 'desk';
    const box = el('article', 'turn' + (latest ? ' latest' : '') + (mine ? ' mine' + (desk ? ' desk' : ' win') : ' auto'));
    const meta = el('div', 'turn-meta'); meta.append(el('span', 'time', fmt(t.at)));
    if (mine) meta.append(el('span', 'who', desk ? '你從 desk 說' : '你在視窗說'));
    else meta.append(el('span', 'who trig', t.trigger ? '自動：' + t.trigger : '自動'));
    if (t.source === 'desk') meta.append(el('span', 'tag ' + (t.delivered ? 'ok' : 'pending'), t.delivered ? '已送達' : '還沒送到'));
    box.append(meta);
    if (t.you != null) {
      const y = el('div', 'turn-you', t.you || ''); if (t.images) y.append(el('span', 'img-note', '（附圖 ' + t.images + ' 張）'));
      box.append(y); if ((t.deskImages || []).length) box.append(thumbs(t.deskImages, false));
    }
    const replies = t.replies || [];
    if (!replies.length) { box.append(el('div', 'turn-wait', t.source === 'desk' ? '還沒有回覆' : '（沒有文字回覆）')); return box; }
    const open = latest || C.open[key];
    const rep = el('div', 'turn-reply');
    rep.append(el('div', 'reply-label', (mine ? '它回你' : '它的回覆') + (replies.length > 1 ? '（最後一段）' : '')));
    const md = renderMd(replies[replies.length - 1].text);
    if (!open) { md.classList.add('clamped'); md.title = '點一下展開'; md.addEventListener('click', (e) => { if (e.target.closest('a, button')) return; C.open[key] = true; C.dirty = true; renderTalkPanel(); }); }
    rep.append(md); box.append(rep);
    if (replies.length > 1) {
      const k2 = key + '|steps'; const show = C.open[k2];
      const tg = el('button', 'text-btn steps-btn', show ? '收起過程' : '看過程中的 ' + (replies.length - 1) + ' 段說明'); tg.type = 'button';
      tg.addEventListener('click', () => { C.open[k2] = !show; C.dirty = true; renderTalkPanel(); });
      box.append(tg);
      if (show) { const st = el('div', 'steps'); for (const r of replies.slice(0, -1)) { const s1 = el('div', 'step'); s1.append(el('span', 'time', fmt(r.at)), renderMd(r.text)); st.append(s1); } box.append(st); }
    }
    return box;
  }
  function talkCompose(id) {
    const key = talkKey(id);
    const box = el('div', 'talk-compose'); box.tabIndex = -1; box.dataset.talk = id;
    const ta = el('textarea'); ta.id = 'talk-input-' + id; ta.placeholder = '跟它說…（可以直接貼上圖片）'; ta.value = loadDraft(key);
    ta.setAttribute('aria-label', '跟 ' + label(id) + ' 說');
    ta.addEventListener('input', () => saveDraft(key, ta.value));
    ta.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); sendTalk(id); } });
    box.append(ta);
    if ((S.images[key] || []).length) box.append(thumbs(S.images[key], true, key));
    const row = el('div', 'send-row');
    const btn = el('button', 'send', '送出'); btn.type = 'button'; btn.disabled = Boolean(S.sending[key]);
    btn.addEventListener('click', (e) => { if (e.detail && clock() - bare < REST) { S.notes[key] = { err: true, text: MISSED }; C.dirty = true; renderTalkPanel(); } else sendTalk(id); });
    const pick = el('input'); pick.type = 'file'; pick.accept = IMG_OK.join(','); pick.multiple = true; pick.hidden = true;
    pick.addEventListener('change', () => { const f = Array.from(pick.files || []); if (f.length) attachImages(key, f); });
    const pb = el('button', 'text-btn', '＋ 附圖'); pb.type = 'button'; pb.addEventListener('click', () => pick.click());
    row.append(btn, pb, pick, el('span', 'hint', 'Ctrl+Enter 送出'));
    const nt = S.notes[key]; if (nt) row.append(el('span', 'note' + (nt.err ? ' err' : ''), nt.text));
    box.append(row);
    box.addEventListener('dragover', (e) => { if (Array.from(e.dataTransfer.items || []).some((i) => i.kind === 'file')) { e.preventDefault(); box.classList.add('dragover'); } });
    box.addEventListener('dragleave', () => box.classList.remove('dragover'));
    box.addEventListener('drop', (e) => { box.classList.remove('dragover'); const f = imageFiles(e.dataTransfer); if (f.length) { e.preventDefault(); attachImages(key, f); } });
    return box;
  }
  async function sendTalk(id) {
    const key = talkKey(id); if (S.sending[key]) return;
    if (S.uploading[key]) { S.notes[key] = { err: true, text: '圖片還在上傳，等它傳完再送。' }; C.dirty = true; renderTalkPanel(); return; }
    const text = loadDraft(key).trim(); const images = S.images[key] || [];
    if (!text && !images.length) { S.notes[key] = { err: true, text: '寫幾個字，或貼一張圖。' }; C.dirty = true; renderTalkPanel(); return; }
    S.sending[key] = true; S.notes[key] = { text: '送出中…' }; C.dirty = true; renderTalkPanel();
    try {
      const r = await fetch('/api/message', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ to: id, text, images }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) S.notes[key] = { err: true, text: j.message || ('沒送出去（' + r.status + '）。') };
      else { saveDraft(key, ''); S.images[key] = []; S.notes[key] = { text: j.listening ? '送出了，它幾秒內會收到。' : '送出了。它現在沒在聽，下次掛上 desk wait 時會收到。' }; }
    } catch (e) { S.notes[key] = { err: true, text: '沒送出去：服務沒有回應。' }; }
    S.sending[key] = false; C.sig = ''; C.dirty = true; await loadConvo(false); loadConvos();
  }
  // Markdown → DOM (no innerHTML). Paths to .md/.txt files open in the file viewer.
  const INLINE_SRC = '(`[^`\\n]{1,500}`)|(\\*\\*[^*\\n]{1,500}?\\*\\*)|\\[([^\\]\\n]{1,300})\\]\\((https?:\\/\\/[^)\\s]{1,500})\\)|(https?:\\/\\/[^\\s<>)）」』，。]{1,500})(?![^\\s<>)）」』，。])|(?<![\\w.~\\-\\/])((?:\\/[\\w.@+\\-\\u3400-\\u9fff]{1,120}){1,24}\\.(?:md|markdown|txt))(?![\\w])';
  function extLink(text, href) { const a = el('a', null, text); a.href = href; a.target = '_blank'; a.rel = 'noopener noreferrer'; return a; }
  function fileLink(fp) {
    const b = el('button', 'file-link', fp); b.type = 'button'; b.title = '在 desk 上打開這個檔案';
    b.addEventListener('click', (e) => { e.stopPropagation(); openFile(fp); }); return b;
  }
  function inline(parent, text) {
    if (text.length > 4000) { parent.append(document.createTextNode(text)); return; } // bounded work per line
    const re = new RegExp(INLINE_SRC, 'g'); let last = 0; let m;
    while ((m = re.exec(text))) {
      if (m.index > last) parent.append(document.createTextNode(text.slice(last, m.index)));
      if (m[1]) { const code = m[1].slice(1, -1); parent.append(/^\/\S+\.(md|markdown|txt)$/.test(code) ? fileLink(code) : el('code', null, code)); }
      else if (m[2]) { const b = el('strong'); inline(b, m[2].slice(2, -2)); parent.append(b); }
      else if (m[3]) parent.append(extLink(m[3], m[4]));
      else if (m[5]) parent.append(extLink(m[5], m[5]));
      else if (m[6]) parent.append(fileLink(m[6]));
      last = re.lastIndex;
    }
    if (last < text.length) parent.append(document.createTextNode(text.slice(last)));
  }
  function renderMd(src, depth = 0) {
    const root = el('div', 'md');
    if (depth > 5 || String(src || '').length > 400000) { const pre = el('pre'); pre.textContent = String(src || ''); root.append(pre); return root; }
    const lines = String(src || '').replace(/\r\n/g, '\n').split('\n');
    let i = 0; let para = [];
    const flush = () => { if (para.length) { const p = el('p'); para.forEach((l, k) => { if (k) p.append(el('br')); inline(p, l); }); root.append(p); para = []; } };
    const cells = (s) => s.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
    while (i < lines.length) {
      const L = lines[i]; let m;
      if ((m = /^\s*(```|~~~)/.exec(L))) { flush(); const buf = []; i++; while (i < lines.length && !lines[i].trim().startsWith(m[1])) { buf.push(lines[i]); i++; } i++; const pre = el('pre'); pre.append(el('code', null, buf.join('\n'))); root.append(pre); continue; }
      if ((m = /^(#{1,6})\s+(.*)$/.exec(L))) { flush(); const h = el('h' + Math.min(6, m[1].length + 3)); inline(h, m[2]); root.append(h); i++; continue; }
      if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(L)) { flush(); root.append(el('hr')); i++; continue; }
      if (/^\s*\|.*\|\s*$/.test(L) && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1])) {
        flush(); const tb = el('table'); const thead = el('thead'); const tr = el('tr');
        cells(L).forEach((c) => { const th = el('th'); inline(th, c); tr.append(th); }); thead.append(tr); tb.append(thead);
        const tbody = el('tbody'); i += 2;
        while (i < lines.length && /^\s*\|/.test(lines[i])) { const r = el('tr'); cells(lines[i]).forEach((c) => { const td = el('td'); inline(td, c); r.append(td); }); tbody.append(r); i++; }
        tb.append(tbody); const wrap = el('div', 'table-wrap'); wrap.append(tb); root.append(wrap); continue;
      }
      if (/^\s*>/.test(L)) { flush(); const buf = []; while (i < lines.length && /^\s*>/.test(lines[i])) { buf.push(lines[i].replace(/^\s*>\s?/, '')); i++; } const bq = el('blockquote'); bq.append(renderMd(buf.join('\n'), depth + 1)); root.append(bq); continue; }
      if ((m = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(L))) {
        flush(); const ordered = /\d/.test(m[2]); const list = el(ordered ? 'ol' : 'ul'); if (ordered) list.start = parseInt(m[2], 10) || 1;
        while (i < lines.length) {
          const mm = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(lines[i]);
          if (mm) { const li = el('li'); const lvl = Math.min(3, Math.floor(mm[1].replace(/\t/g, '  ').length / 2)); if (lvl) li.className = 'lvl-' + lvl; inline(li, mm[3]); list.append(li); i++; continue; }
          if (lines[i].trim() && /^\s{2,}/.test(lines[i]) && list.lastChild) { list.lastChild.append(el('br')); inline(list.lastChild, lines[i].trim()); i++; continue; }
          break;
        }
        root.append(list); continue;
      }
      if (!L.trim()) { flush(); i++; continue; }
      para.push(L); i++;
    }
    flush(); return root;
  }
  async function openFile(fp) {
    const box = $('file-view'); box.hidden = false; box.textContent = '';
    const inner = el('div', 'file-inner'); inner.setAttribute('role', 'dialog'); inner.setAttribute('aria-label', fp);
    const head = el('div', 'file-head'); const close = el('button', 'text-btn', '關閉 ✕'); close.type = 'button';
    const shut = () => { box.hidden = true; box.textContent = ''; measure(); };
    close.addEventListener('click', shut); const born = clock(); box.onclick = (e) => { if (e.target === box && !(e.detail && clock() - born < REST)) shut(); }; // (not by the second half of the double click that opened it)
    head.append(el('code', null, fp), close); const wait = el('p', 'note', '讀取中…'); inner.append(head, wait); box.append(inner); close.focus(); measure();
    try {
      const r = await fetch('/api/file?path=' + encodeURIComponent(fp), { cache: 'no-store' }); const j = await r.json().catch(() => ({})); wait.remove();
      if (!r.ok) inner.append(el('p', 'note err', j.message || ('開不了（' + r.status + '）')));
      else { inner.append(el('div', 'file-meta', '更新於 ' + fmt(j.mtime))); if (/\.txt$/i.test(fp)) { const pre = el('pre', 'file-pre'); pre.textContent = j.text; inner.append(pre); } else inner.append(renderMd(j.text)); }
    } catch (e) { wait.textContent = '開不了：服務沒有回應。'; }
  }
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('file-view').hidden) { $('file-view').hidden = true; $('file-view').textContent = ''; measure(); } });

  // ---------- frame ----------
  // Never rebuild the page under the owner's hands. While typing (IME composing, or a key in the last 3 s in a text box)
  // or while a pointer is pressed, background updates wait and run once, when things are idle. While a pointer is pressed or a
  // word is half typed every redraw waits: a button that is replaced between down and up gets no click, and nobody would notice.
  const U = { composing: null, lastKey: 0, pointer: 0, deferred: false, panelDeferred: false };
  document.addEventListener('compositionstart', (e) => { U.composing = e.target; }, true);
  document.addEventListener('compositionend', () => { U.composing = null; U.lastKey = Date.now(); }, true);
  document.addEventListener('keydown', (e) => { const t = e.target; if (t && (t.tagName === 'TEXTAREA' || t.tagName === 'INPUT')) U.lastKey = Date.now(); }, true);
  document.addEventListener('pointerdown', (e) => { if (e.button === 0) U.pointer = Date.now(); }, true);
  document.addEventListener('pointermove', (e) => { if (!e.buttons) U.pointer = 0; }, true); // the release was not reported, e.g. after the scroll bar
  for (const ev of ['pointerup', 'pointercancel']) document.addEventListener(ev, () => { U.pointer = 0; }, true);
  const held = () => Date.now() - U.pointer < 60000 || Boolean(U.composing && U.composing.isConnected && U.composing === document.activeElement);
  function userBusy() {
    if (held()) return true;
    const a = document.activeElement;
    return Boolean(a && (a.tagName === 'TEXTAREA' || a.tagName === 'INPUT') && Date.now() - U.lastKey < 3000);
  }
  function bgRender() {
    if (userBusy()) { if (!U.deferred) { U.deferred = true; setTimeout(() => { U.deferred = false; bgRender(); }, 700); } return; }
    render();
  }
  function bgTalkPanel() {
    if (userBusy()) { if (!U.panelDeferred) { U.panelDeferred = true; setTimeout(() => { U.panelDeferred = false; bgTalkPanel(); }, 700); } return; }
    renderTalkPanel();
  }
  function render() {
    if (!S.data) return; if (held()) { bgRender(); return; }
    const y0 = window.scrollY; const active = document.activeElement && document.activeElement.id;
    const sel = active && document.activeElement.selectionStart;
    renderHome(); renderOrg(); renderUnplaced(); renderBoard(); renderDecisions(); loadFeed(); renderTalkList(); drawTalkPanel(); renderRules(); if (S.view === 'org' && !C.list) loadConvos();
    $('rail-foot').textContent = '更新 ' + fmt(S.data.now) + ' · ' + S.data.decisions.filter((d) => d.status !== 'superseded').length + ' 條有效決定';
    if (active) { const back = document.getElementById(active); if (back && (back.tagName === 'TEXTAREA' || back.tagName === 'INPUT')) { back.focus(); try { if (sel != null) back.setSelectionRange(sel, sel); } catch (e) {} } }
    samePlace(); measure(y0);
  }
  // A newer version of this page is on the desk: it is loaded when nothing has been touched for ten minutes, and only when nothing gets
  // lost by it (what she writes is kept in the browser; a picked option and pasted pictures are not). She finds the same place again.
  let touched = Date.now(); // (this clock goes on while a phone sleeps)
  for (const x of ['pointerdown', 'pointermove', 'keydown', 'input', 'wheel', 'touchmove']) document.addEventListener(x, (e) => { if (x !== 'pointermove' || e.movementX || e.movementY) touched = Date.now(); }, { passive: true, capture: true });
  const some = (o) => Object.values(o).some((x) => (Array.isArray(x) ? x.length : x));
  const atRest = () => Date.now() - touched > 600000 && !document.querySelector('dialog') && $('file-view').hidden && ![S.filter, S.q, L.q, L.from, L.day].some(Boolean) && !some(S.sending) && !some(S.uploading) && !some(S.images)
    && !S.data.asks.some((a) => askState(a) !== 'closed' && S.picks[a.id] && S.picks[a.id] !== (S.data.answers[a.id] || {}).choice);
  async function loadNew() { // true: the page is on its way
    try { if (!(await fetch('/', { cache: 'no-store', ...within(15000) })).ok || !atRest()) return false; } catch (e) { return false; } // (never into an error page; and she may just have come back)
    const c = [...document.querySelectorAll('article.ask')].find((x) => { const q = x.getBoundingClientRect(); return q.height && q.bottom > 0; });
    try { sessionStorage.setItem('desk-place', JSON.stringify({ id: c ? c.id : '', top: c ? c.getBoundingClientRect().top : 0, y: window.scrollY })); history.scrollRestoration = 'manual'; } catch (e) {}
    const off = (v) => { document.body.inert = v; document.body.style.opacity = v ? '.5' : ''; }; off(true); setTimeout(off, 15000, false); // what she would press now would be lost
    location.reload(); return true;
  }
  function samePlace() {
    let was = null; try { was = JSON.parse(sessionStorage.getItem('desk-place')); sessionStorage.removeItem('desk-place'); } catch (e) {} if (!was) return;
    const c = was.id && $(was.id); window.scrollBy(0, c ? c.getBoundingClientRect().top - was.top : was.y - window.scrollY); history.scrollRestoration = 'auto';
  }
  let refreshing = false; let refreshAgain = false;
  async function refresh() {
    if (refreshing) { refreshAgain = true; return; } // one at a time; a burst of changes becomes one more refresh
    refreshing = true;
    try {
      const r = await fetch('/api/state?app=' + encodeURIComponent(S.app || ''), { cache: 'no-store', ...within(120000) });
      if (r.status === 401) { $('status').hidden = false; $('status').textContent = '登入過期了：電腦上用 desk open，手機用 desk pair。'; return; }
      S.data = await r.json(); forgetSeen(); for (const k of [...pics.keys()]) if (!S.data.asks.some((a) => a.id === k.split('|')[1] && askState(a) !== 'closed')) pics.delete(k);
      if (S.app && S.app !== S.data.app && atRest() && await loadNew()) return; S.app = S.app || S.data.app;
      for (const id of Object.keys(S.mine)) { const s = S.data.answers[id]; if (s && s.rev >= S.mine[id].rev) delete S.mine[id]; else S.data.answers[id] = S.mine[id]; }
      for (const id of Object.keys(S.unsure)) { // the service did not reply to an answer: was it stored all the same?
        const x = S.unsure[id]; const s = S.data.answers[id]; const same = s && s.choice === x.choice && s.text === x.text && (s.images || []).join() === x.images; delete S.unsure[id];
        if (same && loadDraft(id).trim() === x.text) sent(id); else { S.editing[id] = true; const a = S.data.asks.find((y) => y.id === id); if (same) S.notes[id] = null; else if (a && askState(a) === 'closed') refused(a, x.choice); }
      }
      if (S.data.ui) {
        document.title = S.data.ui.title;
        $('brand-name').textContent = S.data.ui.brand;
        $('brand-title').textContent = S.data.ui.title;
      }
      $('status').hidden = true; bgRender();
    } catch (e) { $('status').hidden = false; $('status').textContent = '連不到 desk 服務，請確認它還在跑。'; }
    finally { refreshing = false; if (refreshAgain) { refreshAgain = false; setTimeout(refresh, 400); } }
  }
  $('clear-filter').addEventListener('click', () => { S.filter = null; render(); });
  $('decision-q').addEventListener('input', (e) => { S.q = e.target.value; renderDecisions(); });
  $('show-superseded').addEventListener('change', (e) => { S.showSuperseded = e.target.checked; renderDecisions(); });

  setView(location.hash.slice(1) || 'home');
  refresh();
  function connect() {
    try {
      const es = new EventSource('/api/stream');
      es.addEventListener('changed', () => { refresh(); if (S.view === 'log' && L.loaded && !L.q && !L.day) loadLog(false); if (S.view === 'org') { loadConvos(); if (C.sel && C.pages.length <= 1) loadConvo(false, true); } });
      es.onerror = () => { try { es.close(); } catch (e) {} setTimeout(connect, 5000); };
    } catch (e) {}
  }
  if (!/HeadlessChrome/.test(navigator.userAgent)) {
    connect(); setInterval(refresh, 30000);
    setInterval(() => { if (document.hidden || S.view !== 'org') return; loadConvos(); if (C.sel && C.pages.length <= 1) loadConvo(false, true); }, 15000);
  }
})();
