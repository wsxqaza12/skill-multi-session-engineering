#!/usr/bin/env node
// desk: the owner's local decision page + a small CLI for sessions.
// No dependencies. Data lives in DESK_HOME (default: ~/.local/share/desk).
// Server binds 127.0.0.1 only; every request needs the token cookie; POSTs need a same-origin Origin.

import { remotesOf, remoteStatus, startRemotes, runThere } from './remote-gateway.mjs';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { spawn, execFileSync } from 'node:child_process';

const APP_DIR = path.dirname(fileURLToPath(import.meta.url));
const HOME = process.env.DESK_HOME || path.join(os.homedir(), '.local', 'share', 'desk');
const DIRS = ['asks', 'ask-versions', 'answers', 'board', 'projects', 'decisions', 'deliveries', 'archive', 'board-removed', 'log', 'seen', 'images', 'messages', 'locks'];
const DEFAULT_PORT = 7801;

// ---------- limits (counted in characters, not bytes) ----------
const LIMIT = {
  askTitle: 60, askContext: 2000, optionKey: 20, optionLabel: 30, optionNote: 80, options: 6, recommendText: 300,
  answerText: 2000, outcome: 300,
  boardTitle: 40, boardNow: 80, boardNext: 80, boardWaiting: 30, boardStatus: 10, owner: 20,
  projTitle: 40, sectionTitle: 30, rowTitle: 30, rowNow: 120, rowTarget: 40, rowBlocker: 100,
  decisionTitle: 60, decisionWords: 2000, decisionPoint: 140, decisionPoints: 3,
  nodeNow: 80, nodeName: 30, nodeTmux: 40,
  logText: 3000, logTopic: 30, messageText: 4000,
};
const len = (s) => [...String(s ?? '')].length;
class UsageError extends Error {}
function check(name, value, max, { required = false } = {}) {
  if (value == null || value === '') { if (required) throw new UsageError(`${name} 是必填`); return; }
  if (typeof value !== 'string') throw new UsageError(`${name} 必須是文字`);
  const n = len(value);
  if (n > max) throw new UsageError(`${name} 太長：${n} 字，上限 ${max} 字。看板和決定只寫重點；細節寫進日誌。`);
}
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
function checkId(name, id) { if (!ID_RE.test(String(id || ''))) throw new UsageError(`${name} 只能用英數字、. _ -，最多 80 字：${id}`); }

// ---------- storage ----------
function ensureHome() {
  fs.mkdirSync(HOME, { recursive: true, mode: 0o700 });
  for (const d of DIRS) fs.mkdirSync(path.join(HOME, d), { recursive: true, mode: 0o700 });
}
function p(...parts) { return path.join(HOME, ...parts); }
function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function writeJson(file, value) {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
}
// Every write replaces a file (writeJson), which changes the folder's own time, so an unchanged folder is not read
// again. Two exceptions: a change in the last second is never trusted (another may follow within the same clock tick),
// and once a minute the folder is read anyway, in case somebody edited a file in place.
const dirCache = new Map();
function listJson(dir) {
  let names = []; let t = 0; const now = Date.now(); const old = dirCache.get(dir);
  try { t = fs.statSync(p(dir)).mtimeMs; if (old && old.t === t && now - old.read < 60000) return [...old.list]; names = fs.readdirSync(p(dir)); } catch { return []; }
  const list = names.filter((n) => n.endsWith('.json')).map((n) => readJson(p(dir, n))).filter(Boolean);
  if (now - t > 1000) dirCache.set(dir, { t, read: now, list }); else dirCache.delete(dir);
  return [...list];
}
function logEvent(event) {
  fs.appendFileSync(p('events.jsonl'), JSON.stringify({ at: nowIso(), ...event }) + '\n', { mode: 0o600 });
}
// ---------- work log (replaces coordination.md) ----------
function writeLog(entry) {
  const at = entry.at || nowIso();
  const e = { id: `l-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`, at, ...entry };
  fs.appendFileSync(p('log', `${at.slice(0, 7)}.jsonl`), JSON.stringify(e) + '\n', { mode: 0o600 });
  return e.id;
}
// The log only grows, so each file is read once and after that only what was added to it. A file that was replaced, got
// shorter or was edited is read from the start. Newest first.
const newer = (a, b) => String(b.at).localeCompare(String(a.at)) || String(b.id).localeCompare(String(a.id));
let logCache = { key: '', entries: [], files: new Map() };
function readLogFile(f, known) { // null when the part read before is not the same any more
  const fd = fs.openSync(p('log', f), 'r');
  try {
    const st = fs.fstatSync(fd); const seen = known?.tail.length || 0;
    if (known && (st.ino !== known.ino || st.size < known.end || (st.size === known.end && st.mtimeMs !== known.t))) return null;
    const from = known ? known.end - seen : 0; const buf = Buffer.alloc(st.size - from); let n = 0;
    while (n < buf.length) { const k = fs.readSync(fd, buf, n, buf.length - n, from + n); if (!k) break; n += k; }
    if (known && !buf.subarray(0, seen).equals(known.tail)) return null;
    const out = []; let end = seen;
    while (end < n) {
      const nl = buf.indexOf(10, end); const stop = nl < 0 ? n : nl + 1; let e = null;
      try { e = JSON.parse(buf.toString('utf8', end, stop)); } catch {}
      if (!e && nl < 0) break; // still being written: left for the next look
      if (e) out.push(e); end = stop;
    }
    return { out, mark: { ino: st.ino, t: st.mtimeMs, end: from + end, tail: Buffer.from(buf.subarray(Math.max(0, end - 64), end)) } };
  } finally { fs.closeSync(fd); }
}
function readAllLog() {
  let files = []; let key = '';
  try { files = fs.readdirSync(p('log')).filter((f) => f.endsWith('.jsonl')).sort(); key = files.map((f) => { const st = fs.statSync(p('log', f)); return `${f}:${st.ino}:${st.size}:${st.mtimeMs}`; }).join('|'); } catch { return []; }
  if (key === logCache.key) return logCache.entries;
  const known = logCache.files; let parts = [...known.keys()].every((f) => files.includes(f)) ? files.map((f) => readLogFile(f, known.get(f))) : [null];
  let old = logCache.entries; if (parts.includes(null)) { old = []; parts = files.map((f) => readLogFile(f)); }
  const added = parts.flatMap((x) => x.out).sort(newer); let entries = added;
  if (old.length) { // almost always one entry that belongs at the top
    entries = []; let i = 0; for (const e of added) { while (i < old.length && newer(old[i], e) < 0) entries.push(old[i++]); entries.push(e); }
    while (i < old.length) entries.push(old[i++]);
  }
  logCache = { key, entries, files: new Map(files.map((f, i) => [f, parts[i].mark])) };
  return entries;
}
// Who an entry names: id -> true when it says "@id!", else false. Worked out once per entry.
const namedIn = new WeakMap();
function namesIn(e) {
  let m = namedIn.get(e);
  if (!m) { m = new Map(); for (const [, id, bang] of String(e.text || '').matchAll(/@([A-Za-z0-9_-]+)(!?)/g)) m.set(id, m.get(id) || bang === '!'); namedIn.set(e, m); }
  return m;
}
function queryLog({ q = '', from = '', day = '', before = '', limit = 50 } = {}) {
  const needle = String(q).trim().toLowerCase();
  const out = []; let more = false;
  for (const e of readAllLog()) {
    if (before) {
      const bar = before.lastIndexOf('|'); const bAt = bar >= 0 ? before.slice(0, bar) : before; const bId = bar >= 0 ? before.slice(bar + 1) : '';
      const at = String(e.at);
      if (at > bAt || (at === bAt && (!bId || String(e.id) >= bId))) continue;
    }
    if (from && e.from !== from) continue;
    if (day && !String(e.at).startsWith(day)) continue;
    if (needle && !(`${e.text} ${e.from} ${e.topic || ''}`.toLowerCase().includes(needle))) continue;
    if (out.length >= limit) { more = true; break; }
    out.push(e);
  }
  return { entries: out, more };
}
function nowIso() {
  const d = new Date();
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const pad = (n) => String(Math.floor(Math.abs(n))).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${pad(off / 60)}:${pad(off % 60)}`;
}
function token() {
  const file = p('token');
  let t = null;
  try { t = fs.readFileSync(file, 'utf8').trim(); } catch {}
  if (!t || t.length < 32) {
    t = crypto.randomBytes(24).toString('base64url');
    fs.writeFileSync(file, t + '\n', { mode: 0o600 });
  }
  try { fs.chmodSync(file, 0o600); } catch {}
  return t;
}
function config() { return readJson(p('config.json'), {}) || {}; }
const OWNER = () => config().owner || 'owner';   // the person who answers (set in config.json)
const LEAD = () => config().lead || 'lead';      // the coordinator session id
// Every turn of a Codex session may cost the owner money (once its allowance is used up). Until the time in config
// "codexQuietUntil" only what the owner wrote starts one; the rest waits until then, and nobody is alarmed about it.
const codexQuiet = () => Date.parse(config().codexQuietUntil) > Date.now();
function port() { return Number(process.env.DESK_PORT || config().port || DEFAULT_PORT); }
function org() { return readJson(p('org.json'), { lines: [], nodes: [] }) || { lines: [], nodes: [] }; }
function nodeById(id) { return org().nodes.find((n) => n.id === id); }
const oneLine = (x) => String(x ?? '').replace(/[\s\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim();
// A session on another machine picks its own name, so its label always carries the machine: it cannot look like a local session or the owner.
function sideLabel(n) {
  const own = n.tmux || n.name || n.id; const r = remoteFor(n.id);
  return r && !String(n.tmux || '').startsWith(`${r.name}「`) ? `${r.name}「${oneLine(own).replace(/[「」［］]/g, '')}」` : own;
}
function labelOf(id) { const n = nodeById(id); return n ? sideLabel(n) : id; }
// Who is speaking, in delivered text: the id decides, the label is only for reading.
const whoIs = (id) => (id === OWNER() ? OWNER() : `${oneLine(labelOf(id))}［${id}］`);
// Somebody else's words, marked line by line, so nothing in them can pass for a line the desk wrote.
const quoted = (t) => String(t).replace(/[\u0000-\u0008\u000e-\u001f\u007f]/g, '').split(/\r\n|[\n\r\v\f\u0085\u2028\u2029]/).map((l) => `> ${l}`).join('\n');
// Serialize read-modify-write of org.json across processes (several sessions can start at once).
// Cross-process lock: a file created with O_EXCL; a lock older than 10 s is treated as stale.
function withLock(lock, fn, { waitMs = 2000, onBusy = null } = {}) {
  const deadline = Date.now() + waitMs; let fd = null;
  while (fd === null) {
    try { fd = fs.openSync(lock, 'wx'); }
    catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try { if (Date.now() - fs.statSync(lock).mtimeMs > 10000) fs.unlinkSync(lock); } catch {}
      if (Date.now() > deadline) { if (onBusy) return onBusy(); throw new UsageError('正忙，稍後再試'); }
      const t = Date.now() + 25; while (Date.now() < t) { /* brief spin */ }
    }
  }
  try { return fn(); } finally { try { fs.closeSync(fd); fs.unlinkSync(lock); } catch {} }
}
function withOrgLock(fn) { return withLock(p('org.lock'), fn, { onBusy: () => { throw new UsageError('組織圖正忙，稍後再試'); } }); }
function touchSeen(id) {
  if (!id || !ID_RE.test(String(id))) return;
  try { fs.mkdirSync(p('seen'), { recursive: true }); fs.writeFileSync(p('seen', `${id}.json`), JSON.stringify({ at: nowIso() }) + '\n', { mode: 0o600 }); } catch {}
}
function readSeen() {
  const out = {};
  try { for (const f of fs.readdirSync(p('seen'))) if (f.endsWith('.json')) { const j = readJson(p('seen', f)); if (j && j.at) out[f.slice(0, -5)] = j.at; } } catch {}
  return out;
}

// ---------- arg parsing ----------
function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      let key, val;
      if (eq > 0) { key = a.slice(2, eq); val = a.slice(eq + 1); }
      else { key = a.slice(2); const nx = argv[i + 1]; if (nx === undefined || nx.startsWith('--')) val = true; else { val = nx; i++; } }
      if (out[key] === undefined) out[key] = val;
      else if (Array.isArray(out[key])) out[key].push(val);
      else out[key] = [out[key], val];
    } else out._.push(a);
  }
  return out;
}
const arr = (v) => (v === undefined ? [] : Array.isArray(v) ? v : [v]);
function textArg(args, key) {
  const fileKey = `${key}-file`;
  if (args[fileKey]) return fs.readFileSync(String(args[fileKey]), 'utf8').replace(/\s+$/, '');
  const v = args[key];
  return v === undefined || v === true ? undefined : String(v);
}

function idList(name, v) {
  const ids = arr(v).flatMap((x) => String(x).split(',')).map((x) => x.trim()).filter(Boolean);
  ids.forEach((x) => checkId(name, x));
  return Array.from(new Set(ids));
}
// ---------- asks ----------
// A question's versions: the first, and one more for every change of what the owner sees on its card. The older texts stay in ask-versions/.
const askRev = (a) => (a.versions || []).length + 1;
const askShown = (a) => ({ 標題: a.title, 背景: a.context, 選項: a.options, 建議: a.recommend, 建議理由: a.recommendText, 圖片: (a.images || []).map((x) => x.id), 類型: a.kind, 正式核准: Boolean(a.approval) });
// A page on claude.ai opens only for the account that made it (published and shared ones for everybody).
const pageLinks = (a) => new Set(JSON.stringify([a.title, a.context, a.options, a.recommendText]).match(/https?:\/\/(?:www\.)?claude\.ai\/(?!(?:public|share)\/)(?:[\w-]+\/)*(?:artifacts?|chat|project|design|code)\/[\w-]+/gi));
function warnPages(ask, before) {
  const old = before ? pageLinks(before) : new Set(); const n = [...pageLinks(ask)].filter((x) => !old.has(x)).length;
  if (n) console.error(`[desk] 題目裡有 ${n} 個 claude.ai 頁面，${OWNER()} 換了 Claude 帳號就會打不開。要看的內容請直接寫進題目（desk ask --update ${ask.id} --context-file …），連結只當補充。`);
}
function newAskId() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `a-${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}-${crypto.randomBytes(2).toString('hex')}`;
}
function parseOptions(args) {
  return arr(args.option).map((raw) => {
    const s = String(raw);
    const eq = s.indexOf('=');
    if (eq <= 0) throw new UsageError(`--option 格式是 key=標籤 或 key=標籤|說明：${s}`);
    const key = s.slice(0, eq); const rest = s.slice(eq + 1);
    const bar = rest.indexOf('|');
    const label = bar >= 0 ? rest.slice(0, bar) : rest; const note = bar >= 0 ? rest.slice(bar + 1) : undefined;
    checkId('option key', key); check('option key', key, LIMIT.optionKey);
    check('option 標籤', label, LIMIT.optionLabel, { required: true }); check('option 說明', note, LIMIT.optionNote);
    return note ? { key, label, note } : { key, label };
  });
}
// Pictures in a question are copied into images/, checked like the ones the owner pastes. One that was there already keeps its id, so it does not count as changed.
// Width and height, from the head of the file: the page keeps the room free before the picture is there.
function imageSize(ext, b) {
  try {
    if (ext === 'png') return [b.readUInt32BE(16), b.readUInt32BE(20)];
    if (ext === 'gif') return [b.readUInt16LE(6), b.readUInt16LE(8)];
    if (ext === 'webp') {
      const k = b.toString('latin1', 12, 16); if (k === 'VP8X') return [1 + b.readUIntLE(24, 3), 1 + b.readUIntLE(27, 3)];
      if (k === 'VP8 ') return [b.readUInt16LE(26) & 0x3fff, b.readUInt16LE(28) & 0x3fff]; const n = b.readUInt32LE(21); return [1 + (n & 0x3fff), 1 + ((n >>> 14) & 0x3fff)];
    }
    for (let i = 2; b[i] === 0xff; i += 2 + b.readUInt16BE(i + 2)) if (b[i + 1] >= 0xc0 && b[i + 1] <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(b[i + 1])) return [b.readUInt16BE(i + 7), b.readUInt16BE(i + 5)]; // JPG: the first frame header
  } catch {}
  return [0, 0];
}
const hasImages = (args) => args.image !== undefined || args.images !== undefined; // (--images is understood as well)
function askImages(args, old = []) {
  const v = args.image === undefined ? args.images : args.image; if (v === 'none' && args._.length < 2) return [];
  const files = [...arr(v), ...args._.slice(1)].flatMap((x) => (x === true ? [] : fs.existsSync(x) ? [x] : x.split(',').map((y) => y.trim()).filter(Boolean)));
  if (!files.length) throw new UsageError('--image 後面要接圖檔：--image a.png,b.png（把圖拿掉：--image none）'); // (the shell makes several words of --image shots/*.png)
  if (files.length > MAX_IMAGES_PER_ANSWER) throw new UsageError(`一題最多 ${MAX_IMAGES_PER_ANSWER} 張圖`);
  const all = files.map((f) => {
    let st = null; try { st = fs.statSync(f); } catch {} if (!st?.isFile()) throw new UsageError(`找不到圖檔：${f}`);
    if (st.size > IMG_MAX) throw new UsageError(`圖片太大（上限 10 MB）：${f}`);
    const b = fs.readFileSync(f); const ext = Object.keys(IMG_MIME).find((x) => imageMagicOk(x, b)); if (!ext) throw new UsageError(`不是 PNG、JPG、WebP 或 GIF 圖片：${f}`);
    if (ext === 'png' && !b.includes('IEND')) throw new UsageError(`圖檔還沒寫完，或是壞了：${f}`);
    const sum = crypto.createHash('sha256').update(b).digest('hex').slice(0, 12); const same = old.find((o) => o.id.slice(9) === `${sum}.${ext}`);
    const [w, h] = imageSize(ext, b); return { b, x: same || { id: `${nowIso().slice(0, 10).replace(/-/g, '')}-${sum}.${ext}`, ...(w && h ? { w, h } : {}) } };
  });
  fs.mkdirSync(p('images'), { recursive: true });
  for (const { b, x } of all) { const t = p('images', `.${x.id}.${process.pid}`); fs.writeFileSync(t, b, { mode: 0o600 }); fs.renameSync(t, p('images', x.id)); }
  return all.map((o) => o.x);
}
// Commands that read a question, change it and write it back, one at a time: two at the same moment would lose one change.
function withAsk(id, fn) { checkId('ask id', String(id || '')); ensureHome(); return withLock(p('locks', `ask-${id}.lock`), fn); }
function cmdAskUpdate(args) {
  const id = String(args.update); checkId('--update', id);
  const file = p('asks', `${id}.json`); const ask = readJson(file);
  if (!ask) throw new UsageError(`找不到 ${id}`);
  if (ask.status !== 'open') throw new UsageError(`${id} 已經${ask.status === 'withdrawn' ? '撤回' : '處理完'}了，不能再改`);
  if (fs.existsSync(p('answers', `${id}.json`))) throw new UsageError(`${OWNER()} 已經回覆 ${id} 了；內容要變就 desk withdraw 後重問`);
  const before = { ...ask }; const changed = [];
  const title = textArg(args, 'title'); if (title !== undefined) { check('--title', title, LIMIT.askTitle, { required: true }); ask.title = title; changed.push('標題'); }
  const context = textArg(args, 'context'); if (context !== undefined) { check('--context', context, LIMIT.askContext); ask.context = context; changed.push('背景'); }
  if (args.option !== undefined) { const o = parseOptions(args); if (o.length > LIMIT.options) throw new UsageError(`選項最多 ${LIMIT.options} 個`); ask.options = o; changed.push('選項'); }
  if (args.recommend !== undefined) { ask.recommend = String(args.recommend); changed.push('建議'); }
  if (ask.recommend && !ask.options.some((o) => o.key === ask.recommend)) throw new UsageError(`--recommend ${ask.recommend} 不在選項裡`);
  const why = textArg(args, 'why'); if (why !== undefined) { check('--why', why, LIMIT.recommendText); ask.recommendText = why; changed.push('建議理由'); }
  if (args.notify !== undefined) { const n = idList('--notify', args.notify).filter((x) => x !== ask.from); if (n.length) ask.notify = n; else delete ask.notify; changed.push('通知對象'); }
  if (args.kind !== undefined) { ask.kind = args.kind === 'act' ? 'act' : 'decide'; changed.push('類型'); }
  if (args.approval !== undefined) { ask.approval = args.approval !== 'false'; changed.push('正式核准'); }
  if (hasImages(args)) { const x = askImages(args, before.images); if (x.length) ask.images = x; else delete ask.images; changed.push('圖片'); }
  if (!changed.length) throw new UsageError('沒有要改的欄位');
  ask.updatedAt = nowIso();
  const was = askShown(before); const is = askShown(ask); const parts = Object.keys(is).filter((k) => JSON.stringify(is[k]) !== JSON.stringify(was[k]));
  if (parts.length) { ensureHome(); writeJson(p('ask-versions', `${id}.${askRev(before)}.json`), before); ask.versions = [...(before.versions || []), { at: ask.updatedAt, parts }]; }
  writeJson(file, ask); logEvent({ type: 'ask-updated', askId: id, fields: changed });
  writeLog({ from: ask.from, kind: 'ask', text: `改了問題（${id}）${ask.title}：${changed.join('、')}` });
  console.log(`updated ${id}: ${changed.join('、')}`); warnPages(ask, before);
}
function cmdWithdraw(args) {
  const id = String(args._[1] || ''); checkId('ask id', id);
  const reason = textArg(args, 'reason'); check('--reason', reason, LIMIT.outcome, { required: true });
  const file = p('asks', `${id}.json`); const ask = readJson(file);
  if (!ask) throw new UsageError(`找不到 ${id}`);
  if (ask.status !== 'open') throw new UsageError(`${id} 已經不是待回覆的狀態`);
  ask.status = 'withdrawn'; ask.outcome = reason; ask.closedAt = nowIso();
  writeJson(file, ask); logEvent({ type: 'withdrawn', askId: id });
  writeLog({ from: ask.from, kind: 'ask', text: `撤回（${id}）${ask.title}：${reason}` });
  console.log(`withdrawn ${id}`);
}
function cmdAsk(args) {
  if (args.update !== undefined) return withAsk(args.update, () => cmdAskUpdate(args));
  const from = String(args.from || ''); checkId('--from', from);
  const title = textArg(args, 'title'); check('--title', title, LIMIT.askTitle, { required: true });
  const context = textArg(args, 'context'); check('--context', context, LIMIT.askContext);
  const kind = args.kind === 'act' ? 'act' : 'decide';
  const options = parseOptions(args);
  if (options.length > LIMIT.options) throw new UsageError(`選項最多 ${LIMIT.options} 個`);
  const recommend = args.recommend === undefined ? undefined : String(args.recommend);
  if (recommend && !options.some((o) => o.key === recommend)) throw new UsageError(`--recommend ${recommend} 不在選項裡`);
  const recommendText = textArg(args, 'why'); check('--why', recommendText, LIMIT.recommendText);
  const notify = idList('--notify', args.notify).filter((x) => x !== from);
  const id = args.id ? String(args.id) : newAskId(); checkId('--id', id);
  ensureHome();
  if (fs.existsSync(p('asks', `${id}.json`))) throw new UsageError(`已經有 ${id} 這題了`);
  const images = hasImages(args) ? askImages(args) : [];
  const ask = { id, from, title, kind, approval: Boolean(args.approval), context: context || '', ...(images.length ? { images } : {}), options, recommend: recommend || null,
    recommendText: recommendText || '', ...(notify.length ? { notify } : {}), status: 'open', createdAt: nowIso() };
  writeJson(p('asks', `${id}.json`), ask);
  logEvent({ type: 'asked', askId: id, from });
  touchSeen(from); bindCodex(from);
  writeLog({ from, kind: 'ask', text: `問 ${OWNER()}（${id}）：${title}${images.length ? `（附圖 ${images.length} 張）` : ''}${notify.length ? `\n回覆也送給：${notify.join('、')}` : ''}` });
  console.log(id); warnPages(ask);
}
function cmdNotify(args) {
  const id = String(args._[1] || ''); checkId('ask id', id);
  const file = p('asks', `${id}.json`); const ask = readJson(file);
  if (!ask) throw new UsageError(`找不到 ${id}`);
  const add = idList('--add', args.add); const rm = new Set(idList('--remove', args.remove));
  ask.notify = Array.from(new Set([...(ask.notify || []), ...add])).filter((x) => !rm.has(x) && x !== ask.from);
  if (!ask.notify.length) delete ask.notify;
  writeJson(file, ask); logEvent({ type: 'notify', askId: id, notify: ask.notify || [] });
  console.log(`${id} notify: ${(ask.notify || []).join(',') || '-'}`);
}
function cmdClose(args) {
  const id = String(args._[1] || ''); checkId('ask id', id);
  const outcome = textArg(args, 'outcome'); check('--outcome', outcome, LIMIT.outcome, { required: true });
  const file = p('asks', `${id}.json`); const ask = readJson(file);
  if (!ask) throw new UsageError(`找不到 ${id}`);
  ask.status = 'closed'; ask.outcome = outcome; ask.closedAt = nowIso();
  writeJson(file, ask); logEvent({ type: 'closed', askId: id });
  writeLog({ from: ask.from, kind: 'ask', text: `已處理（${id}）${ask.title}：${outcome}` });
  console.log(`closed ${id}`);
}
function cmdList(args) {
  ensureHome();
  const asks = listJson('asks').filter((a) => (!args.open || a.status !== 'closed') && (!args.from || a.from === args.from))
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  const answers = Object.fromEntries(listJson('answers').map((a) => [a.askId, a]));
  for (const a of asks) {
    const ans = answers[a.id];
    const st = a.status === 'withdrawn' ? '已撤回' : a.status === 'closed' ? '已處理' : ans ? '已回覆' : '等回覆';
    console.log(`${a.id}\t${st}\t${a.from} ${labelOf(a.from)}${a.notify ? `（也送給 ${a.notify.join('、')}）` : ''}\t${a.title}`);
  }
}

// ---------- answers + delivery ----------
function deliveries(consumer) { return readJson(p('deliveries', `${consumer}.json`), {}) || {}; }
function pendingFor(consumer, { all = false, session = null, askId = null } = {}) {
  const asks = Object.fromEntries(listJson('asks').map((a) => [a.id, a]));
  const got = deliveries(consumer);
  const mine = (a) => a.from === session || (a.notify || []).includes(session);
  return listJson('answers')
    .filter((ans) => asks[ans.askId] && (askId ? ans.askId === askId : (all || mine(asks[ans.askId]))))
    .filter((ans) => (got[ans.askId] || 0) < (ans.rev || 1))
    .sort((a, b) => String(a.at).localeCompare(String(b.at)))
    .map((ans) => ({ ans, ask: asks[ans.askId] }));
}
function formatDelivery({ ans, ask }, consumer) {
  const lines = [
    `[desk] ${OWNER()} 回覆了 ${ask.id}（${whoIs(ask.from)} 問的：${oneLine(ask.title)}）${(ans.rev || 1) > 1 ? `——這是第 ${ans.rev} 版，取代先前的回覆` : ''}`,
  ];
  if (consumer && consumer !== ask.from && (ask.notify || []).includes(consumer)) lines.push(`你被列為要知道這個回覆的人（提問的是 ${whoIs(ask.from)}；處理完由提問的人 close）。`);
  if (ans.choiceLabel || ans.choice) lines.push(`選擇：${oneLine(ans.choiceLabel || ans.choice)}（${ans.choice}）`);
  if (ans.text) lines.push(`補充：${ans.text}`);
  const cur = askRev(ask); const saw = ans.askRev; const when = saw > 1 && ask.versions?.[saw - 2]?.at;
  if (cur > 1) lines.push(!saw ? `題目改過 ${cur - 1} 次；這個回覆沒有記下看的是哪一版。`
    : `看的題目：第 ${saw} 版${when ? `（${String(when).slice(5, 19).replace('T', ' ')} 改的）` : ''}${ans.askFirst ? `；第 ${ans.askFirst} 版也開過，頁面提醒過題目改了才送出` : ''}${saw < cur ? `。注意：差不多同時題目又改了（現在是第 ${cur} 版），這個回覆不是看著現在這版按的` : ''}`);
  const imgs = (ans.images || []).filter((x) => IMG_ID_RE.test(x));
  if (imgs.length) lines.push(`附圖 ${imgs.length} 張（用 Read 工具打開看）：`, ...imgs.map((x) => `  ${p('images', x)}`));
  lines.push(`時間：${ans.at}`);
  lines.push(`來源：desk 頁面上 owner 本人的回覆。處理完用 desk close ${ask.id} --outcome "…" 標成已處理。`);
  return lines.join('\n');
}
// Direct messages the owner sends from the page to one session.
function pendingMessages(consumer) {
  const got = deliveries(consumer);
  return listJson('messages').filter((m) => m.to === consumer && !got[`msg:${m.id}`]).sort((a, b) => String(a.at).localeCompare(String(b.at)));
}
function formatMessage(m) {
  const lines = [`[desk] ${OWNER()} 直接對你說（從 desk 頁面傳來，等同她在你的視窗裡打字）：`, m.text || '（只傳了圖）'];
  const imgs = (m.images || []).filter((x) => IMG_ID_RE.test(x));
  if (imgs.length) lines.push(`附圖 ${imgs.length} 張（用 Read 工具打開看）：`, ...imgs.map((x) => `  ${p('images', x)}`));
  lines.push(`時間：${m.at}（訊息編號 ${m.id}；同一個編號收過就不用再處理）`);
  lines.push(`怎麼回：直接在你的對話裡回答，她會在 desk 的「對話」頁看到你的回覆；要她決定的事照樣用 desk ask。回完記得重新掛 desk wait。`);
  return lines.join('\n');
}
// Log entries that name a session (@id) — approvals and rulings from the lead arrive this way — wake its waiter too.
// The first time a consumer is seen, the start point is "now": old mentions are not replayed.
const escRe = (x) => String(x).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function pendingMentions(consumer) {
  const got = deliveries(consumer);
  const all = readAllLog().filter((e) => !e.imported);
  if (!got['mentions:since']) {
    got['mentions:since'] = all[0] ? String(all[0].at) : nowIso();
    for (const e of all) { if (String(e.at) !== got['mentions:since']) break; got[`log:${e.id}`] = 'start'; } // same-second entries count as already seen
    writeJson(p('deliveries', `${consumer}.json`), got); return [];
  }
  const re = new RegExp(`@${escRe(consumer)}(?![A-Za-z0-9_-])`);
  const out = [];
  for (const e of all) {
    if (String(e.at) < got['mentions:since']) break;
    if (e.from === consumer || got[`log:${e.id}`]) continue;
    if (re.test(String(e.text || ''))) out.push(e);
  }
  return out.reverse();
}
// Set that start point as soon as a session appears, so nothing written before its first desk wait is missed.
function startPoint(consumer) {
  try {
    if (deliveries(consumer)['mentions:since']) return;
    withLock(p('locks', `${consumer}.lock`), () => { const got = deliveries(consumer); if (!got['mentions:since']) { got['mentions:since'] = nowIso(); writeJson(p('deliveries', `${consumer}.json`), got); } }, { onBusy: () => null });
  } catch {}
}
// A Codex session may have written with an id for days before that id is on the chart. It starts from the last thing it
// said itself: what came after that is new to it, what came before is not repeated.
function startAtLastWord(id) {
  try {
    const last = String(readAllLog().find((e) => e.from === id)?.at || '');
    withLock(p('locks', `${id}.lock`), () => {
      const got = deliveries(id); const since = [last, String(got['mentions:since'] || '')].sort().pop() || nowIso(); got['mentions:since'] = since;
      for (const { ans } of pendingFor(id, { session: id })) if (String(ans.at) < since) got[ans.askId] = ans.rev || 1;
      writeJson(p('deliveries', `${id}.json`), got);
    }, { onBusy: () => null });
  } catch {}
}
// When a session's waiter should wake (desk wait --session). Every wake makes the session re-read its whole
// conversation, so items are batched:
// - the owner's direct messages wake at once;
// - answers to the session's own asks, the owner's log entries and "@id!" wake after a short settle, so a burst of
//   them (several approvals posted a minute apart) becomes one wake; the settle never delays the first one past
//   wakeSettleMaxMinutes;
// - answers the session is only notified of, and plain @id, wait until the oldest has waited mentionHoldMinutes.
// Whatever is pending rides along when the session wakes.
function wakeDue(consumer, items, msgs, ments) {
  if (msgs.length) return true;
  const cfg = config(); const now = Date.now();
  const at = (x) => Date.parse(x) || 0;
  const every = [...items.map(({ ans }) => at(ans.at)), ...ments.map((e) => at(e.at))];
  if (!every.length) return false;
  const urgentRe = new RegExp(`@${escRe(consumer)}!`);
  const prompt = [...items.filter(({ ask }) => ask.from === consumer).map(({ ans }) => at(ans.at)),
    ...ments.filter((e) => e.from === OWNER() || urgentRe.test(String(e.text || ''))).map((e) => at(e.at))];
  const settleMs = Math.max(0, Number(cfg.wakeSettleSeconds ?? 90)) * 1000;
  const capMs = Math.max(settleMs, Number(cfg.wakeSettleMaxMinutes ?? 5) * 60000);
  if (prompt.length) return now - Math.max(...every) >= settleMs || now - Math.min(...prompt) >= capMs;
  const holdMs = Math.max(0, Number(cfg.mentionHoldMinutes ?? 20)) * 60000;
  return now - Math.min(...every) >= holdMs;
}
function formatMention(e, consumer) {
  return [`[desk] ${whoIs(e.from)} 在 desk 日誌寫給你（@${consumer}）：`, quoted(clip(String(e.text || ''), 1500)), `時間：${e.at}（日誌編號 ${e.id}；同一個編號收過就不用再處理）`].join('\n');
}
function markMentionsDelivered(consumer, items) {
  if (!items.length) return;
  const got = deliveries(consumer);
  for (const e of items) got[`log:${e.id}`] = new Date().toISOString();
  writeJson(p('deliveries', `${consumer}.json`), got);
}
function markMessagesDelivered(consumer, msgs) {
  if (!msgs.length) return;
  const got = deliveries(consumer);
  for (const m of msgs) { got[`msg:${m.id}`] = new Date().toISOString(); logEvent({ type: 'message-delivered', id: m.id, consumer }); }
  writeJson(p('deliveries', `${consumer}.json`), got);
}
function markDelivered(consumer, items, { asker }) {
  if (!items.length) return;
  const got = deliveries(consumer);
  for (const { ans, ask } of items) {
    got[ans.askId] = ans.rev || 1;
    logEvent({ type: 'delivered', askId: ans.askId, rev: ans.rev || 1, consumer, toAsker: asker ? ask.from === consumer : false, toRecipient: asker ? (ask.from === consumer || (ask.notify || []).includes(consumer)) : false });
  }
  writeJson(p('deliveries', `${consumer}.json`), got);
}
function writeAll(text) {
  const buf = Buffer.from(text); let off = 0;
  while (off < buf.length) {
    try { off += fs.writeSync(1, buf, off); }
    catch (e) { if (e.code !== 'EAGAIN') throw e; const t = Date.now() + 10; while (Date.now() < t) { /* stdout is full; retry */ } }
  }
}
async function cmdWait(args) {
  ensureHome();
  const all = Boolean(args.all);
  const session = args.session ? String(args.session) : null;
  const askId = args.ask ? String(args.ask) : null;
  if (askId) { checkId('--ask', askId); if (!readJson(p('asks', `${askId}.json`))) throw new UsageError(`找不到 ${askId}`); }
  if (!all && !session && !askId) throw new UsageError('desk wait 需要 --session <你的 id>（例如 api）、--ask <題目 id>，或 --all --as <名稱>');
  const consumer = all ? String(args.as || `${LEAD()}-log`) : (session || `w-${askId}`); checkId('consumer', consumer);
  touchSeen(session || (all ? String(args.as || '') : '')); bindCodex(session);
  bindSession(session || (all ? String(args.as || '') : ''));
  const timeoutMs = args.timeout ? Number(args.timeout) * 1000 : 0;
  const peek = Boolean(args.peek);
  const deadline = timeoutMs ? Date.now() + timeoutMs : Infinity;
  const isCodex = () => Boolean(session && !all && !askId && nodeById(session)?.agent === 'codex');
  // Print, then record, under a per-consumer lock: two waiters for one consumer never both print an item, and an
  // interrupted waiter can at worst repeat one (each carries a stable id), never lose it.
  const tryOnce = () => withLock(p('locks', `${consumer}.lock`), () => { // locks live outside watched folders
    const items = pendingFor(consumer, { all, session, askId });
    const msgs = askId ? [] : pendingMessages(consumer);
    const ments = session && !all && !askId ? pendingMentions(consumer) : []; // the lead's own @mentions come through its digest watch
    if (!items.length && !msgs.length && !ments.length) return false;
    const codex = isCodex();
    // Holding things back saves a sleeping session a wake. Codex is awake when it looks (nothing wakes it from here), so it gets all there is.
    if (session && !all && !askId && !codex && !wakeDue(consumer, items, msgs, ments)) return false;
    // Codex shortens long command output, and what it cut would count as delivered. So it gets a few whole items per call.
    const out = [...msgs.map((m) => ({ m, text: formatMessage(m) })), ...items.map((it) => ({ it, text: formatDelivery(it, consumer) })), ...ments.map((e) => ({ e, text: formatMention(e, consumer) }))];
    let n = out.length; if (codex) { let size = 0; for (n = 0; n < out.length && (!n || size + out[n].text.length <= 1800); n++) size += out[n].text.length; }
    const now = out.slice(0, n); const rest = out.length - n; const of = (k) => now.filter((x) => x[k]).map((x) => x[k]);
    writeAll(now.map((x) => x.text).join('\n\n') + (rest ? `\n\n[desk] 還有 ${rest} 則。看完這些，再執行一次 desk wait --session ${session} --timeout 20。` : '') + '\n'); // throws on a closed pipe: nothing recorded
    if (!peek) {
      markDelivered(consumer, of('it'), { asker: !all && !askId ? true : Boolean(session) }); markMessagesDelivered(consumer, of('m')); markMentionsDelivered(consumer, of('e'));
    }
    return true;
  }, { onBusy: () => false });
  if (tryOnce()) return 0;
  if (peek && !timeoutMs) { console.log('（沒有新的回覆）'); return 0; }
  return await new Promise((resolve) => {
    let done = false; let watcher = null; let timer = null;
    const finish = (code) => { if (done) return; done = true; try { watcher?.close(); } catch {} clearInterval(timer); resolve(code); };
    const poke = () => {
      if (done) return; if (tryOnce()) return finish(0); if (Date.now() <= deadline) return;
      if (isCodex()) console.error('[desk] 沒有未讀的訊息：寫給你的，之前的 desk wait 都給過了。如果是 desk 通知請你來看，這樣就可以了；要回頭看用 desk log list。'); // an empty answer sent it looking elsewhere; not on stdout, which a gateway would keep as a message
      finish(3);
    };
    try { watcher = fs.watch(p('answers'), () => setTimeout(poke, 150)); } catch {}
    try { const w3 = fs.watch(p('log'), () => setTimeout(poke, 300)); const w0 = watcher; watcher = { close: () => { try { w0?.close(); } catch {} w3.close(); } }; } catch {}
    try { const w2 = fs.watch(p('messages'), () => setTimeout(poke, 150)); const w1 = watcher; watcher = { close: () => { try { w1?.close(); } catch {} w2.close(); } }; } catch {}
    timer = setInterval(poke, 2000);
  });
}

// ---------- board ----------
function cmdBoard(args) {
  ensureHome();
  const sub = args._[1];
  if (sub === 'list' || !sub) {
    for (const c of listJson('board').sort((a, b) => String(a.owner).localeCompare(String(b.owner)))) {
      console.log(`${c.id}\t${labelOf(c.owner)}\t${c.status || ''}\t${c.title}\t現在：${c.now || ''}${c.next ? `\t下一步：${c.next}` : ''}${c.waitingOn ? `\t等：${c.waitingOn}` : ''}${c.waitsOn ? `\t等回覆：${c.waitsOn.join(',')}` : ''}`);
    }
    return;
  }
  const id = String(args._[2] || ''); checkId('card id', id);
  const file = p('board', `${id}.json`);
  if (sub === 'rm') {
    const old = readJson(file); if (!old) throw new UsageError(`找不到看板卡 ${id}`);
    writeJson(p('board-removed', `${id}.${Date.now()}.json`), old); fs.unlinkSync(file);
    logEvent({ type: 'board-removed', id, card: old }); console.log(`removed ${id}`); return;
  }
  if (sub !== 'set') throw new UsageError('desk board list | set <id> ... | rm <id>');
  const old = readJson(file) || {};
  const card = { ...old, id };
  const fields = { owner: ['--owner', LIMIT.owner], title: ['--title', LIMIT.boardTitle], now: ['--now', LIMIT.boardNow],
    next: ['--next', LIMIT.boardNext], waitingOn: ['--waiting', LIMIT.boardWaiting], status: ['--status', LIMIT.boardStatus] };
  for (const [k, [flag, max]] of Object.entries(fields)) {
    const v = textArg(args, flag.slice(2)); if (v === undefined) continue;
    check(flag, v, max); card[k] = v;
  }
  if (args['clear-waiting']) delete card.waitingOn;
  if (args['waits-on'] !== undefined) {
    const ids = args['waits-on'] === true ? [] : idList('--waits-on', args['waits-on']);
    for (const a of ids) if (!fs.existsSync(p('asks', `${a}.json`))) throw new UsageError(`--waits-on：找不到題目 ${a}`);
    if (ids.length) card.waitsOn = ids; else delete card.waitsOn;
  }
  if (!card.owner) throw new UsageError('--owner 是必填（例如 api）');
  if (!card.title) throw new UsageError('--title 是必填');
  if (!card.now) throw new UsageError('--now 是必填（一行：現在在做什麼）');
  delete card.migrated;
  card.updatedAt = nowIso();
  writeJson(file, card);
  logEvent({ type: 'board-set', id, before: old.id ? { now: old.now, next: old.next, status: old.status, waitingOn: old.waitingOn } : null });
  const changes = [];
  if (JSON.stringify(old.waitsOn || []) !== JSON.stringify(card.waitsOn || [])) changes.push(`等 ${OWNER()} 回覆：${(card.waitsOn || []).join('、') || '（無）'}`);
  for (const [k, name] of [['status', '狀態'], ['now', '現在'], ['next', '下一步'], ['waitingOn', '等']]) {
    if ((old[k] || '') !== (card[k] || '')) changes.push(old.id ? `${name}：${old[k] || '（空）'} → ${card[k] || '（空）'}` : `${name}：${card[k] || '（空）'}`);
  }
  const by = args.by ? String(args.by) : card.owner; checkId('--by', by); touchSeen(by);
  if (changes.length) writeLog({ from: by, kind: 'board', topic: id, text: `看板「${card.title}」${old.id ? '' : '（新卡）'}${by !== card.owner ? `（${by} 代 ${card.owner} 更新）` : ''}\n${changes.join('\n')}` });
  console.log(`set ${id}`);
}

// ---------- big projects: one table per project, one row per feature; each row's owner keeps it current ----------
function cmdProject(args) {
  ensureHome();
  const sub = args._[1] || 'list';
  const usage = 'desk project list | show <id> [--section 區] | set <id> --title … | section <id> <區> --title … [--owner id,id] | row <id> <列> … [--section 區] | rm-row <id> <列>';
  if (sub === 'list') {
    for (const pj of listJson('projects')) console.log(`${pj.id}\t${pj.title}\t${(pj.rows || []).length} 列\t更新 ${pj.updatedAt || ''}`);
    return;
  }
  if (!['show', 'set', 'section', 'row', 'rm-row'].includes(sub)) throw new UsageError(usage);
  const pid = String(args._[2] || ''); checkId('大項目 id', pid);
  const file = p('projects', `${pid}.json`);
  if (sub === 'show') {
    const pj = readJson(file); if (!pj) throw new UsageError(`找不到大項目 ${pid}`);
    const only = args.section ? String(args.section) : null;
    console.log(`${pj.title}（${pj.id}）${only ? ` · 只看 ${only}` : ''}`);
    const secTitle = Object.fromEntries((pj.sections || []).map((x) => [x.id, x.title]));
    for (const r of (pj.rows || []).filter((x) => !only || x.section === only)) console.log(`${r.section ? `[${secTitle[r.section] || r.section}] ` : ''}` + `${r.id}\t${r.status || '-'}\t${r.title}\t現在：${r.now || ''}\t目標：${r.target || ''}\t負責：${(r.owner || []).join(',')}${r.blocker ? `\t卡住：${r.blocker}` : ''}`);
    return;
  }
  const by = args.by ? String(args.by) : null; if (by) checkId('--by', by);
  return withLock(p('locks', `project-${pid}.lock`), () => {
    const pj = readJson(file) || { id: pid, title: '', rows: [], createdAt: nowIso() };
    pj.rows = pj.rows || [];
    if (sub === 'set') {
      const title = textArg(args, 'title'); check('--title', title, LIMIT.projTitle, { required: !pj.title });
      const isNew = !pj.title; if (title) pj.title = title;
      pj.updatedAt = nowIso(); writeJson(file, pj); logEvent({ type: 'project-set', id: pid });
      if (isNew) writeLog({ from: by || LEAD(), kind: 'board', topic: clip(pid, LIMIT.logTopic), text: `新的大項目進度表「${pj.title}」` });
      console.log(`set ${pid}`); return;
    }
    if (!pj.title) throw new UsageError(`找不到大項目 ${pid}（先用 desk project set ${pid} --title …）`);
    pj.sections = pj.sections || [];
    if (sub === 'section') {
      const sid = String(args._[3] || ''); checkId('區 id', sid);
      const k = pj.sections.findIndex((x) => x.id === sid);
      const sec = k >= 0 ? { ...pj.sections[k] } : { id: sid };
      const title = textArg(args, 'title'); check('--title', title, LIMIT.sectionTitle, { required: k < 0 });
      if (title) sec.title = title;
      if (args.owner !== undefined) { const o = args.owner === true ? [] : idList('--owner', args.owner); if (o.length) sec.owner = o; else delete sec.owner; }
      if (k >= 0) pj.sections[k] = sec; else pj.sections.push(sec);
      pj.updatedAt = nowIso(); writeJson(file, pj); logEvent({ type: 'project-section', id: pid, section: sid });
      console.log(`set ${pid} 區 ${sid}`); return;
    }
    const rid = String(args._[3] || ''); checkId('列 id', rid);
    const i = pj.rows.findIndex((r) => r.id === rid);
    const topic = clip(`${pid}/${rid}`, LIMIT.logTopic);
    if (sub === 'rm-row') {
      if (i < 0) throw new UsageError(`${pid} 沒有 ${rid} 這一列`);
      const [old] = pj.rows.splice(i, 1); pj.updatedAt = nowIso(); writeJson(file, pj);
      logEvent({ type: 'project-row-removed', id: pid, row: old });
      writeLog({ from: by || LEAD(), kind: 'board', topic, text: `大項目「${pj.title}」拿掉一列：${old.title}` });
      console.log(`removed ${pid}/${rid}`); return;
    }
    const old = i >= 0 ? pj.rows[i] : {};
    const row = { ...old, id: rid };
    const fields = { title: ['--title', LIMIT.rowTitle], now: ['--now', LIMIT.rowNow], target: ['--target', LIMIT.rowTarget], blocker: ['--blocker', LIMIT.rowBlocker], status: ['--status', LIMIT.boardStatus] };
    for (const [k, [flag, max]] of Object.entries(fields)) {
      const v = textArg(args, flag.slice(2)); if (v === undefined) continue;
      check(flag, v, max); if (v) row[k] = v; else delete row[k];
    }
    if (args['clear-blocker']) delete row.blocker;
    if (args.owner !== undefined) { const o = args.owner === true ? [] : idList('--owner', args.owner); if (o.length) row.owner = o; else delete row.owner; }
    if (args.section !== undefined) {
      const sid = args.section === true ? '' : String(args.section);
      if (sid && !pj.sections.some((x) => x.id === sid)) throw new UsageError(`${pid} 沒有「${sid}」這一區（desk project show ${pid} 看有哪些區）`);
      if (sid) row.section = sid; else delete row.section;
    }
    if (!row.title) throw new UsageError('新的一列要有 --title');
    const actor = by || (row.owner || [])[0] || LEAD(); checkId('--by', actor);
    const changes = [];
    for (const [k, name] of [['section', '區'], ['title', '項目'], ['status', '狀態'], ['now', '現在'], ['target', '目標'], ['blocker', '卡住']]) {
      if ((old[k] || '') !== (row[k] || '')) changes.push(i >= 0 ? `${name}：${old[k] || '（空）'} → ${row[k] || '（空）'}` : `${name}：${row[k]}`);
    }
    if ((old.owner || []).join(',') !== (row.owner || []).join(',')) changes.push(`負責：${(row.owner || []).map(labelOf).join('、') || '（空）'}`);
    if (!changes.length) { console.log(`${pid}/${rid}：沒有變動`); return; }
    row.updatedAt = nowIso(); row.by = actor;
    if (i >= 0) pj.rows[i] = row; else pj.rows.push(row);
    pj.updatedAt = row.updatedAt; writeJson(file, pj);
    logEvent({ type: 'project-row', id: pid, row: rid, by: actor });
    touchSeen(actor);
    writeLog({ from: actor, kind: 'board', topic, text: `大項目「${pj.title}」·${row.title}${i >= 0 ? '' : '（新的一列）'}${actor !== (row.owner || [])[0] && row.owner ? `（${actor} 更新）` : ''}\n${changes.join('\n')}` });
    console.log(`set ${pid}/${rid}`);
  }, { waitMs: 5000 });
}

// ---------- decisions ----------
function decisionFile(id) { return p('decisions', `${id}.json`); }
function cmdDecide(args) {
  ensureHome();
  const id = String(args._[1] || ''); if (!/^D-\d{2,4}$/.test(id)) throw new UsageError('決定編號要像 D-12');
  if (fs.existsSync(decisionFile(id))) throw new UsageError(`${id} 已經存在；要改就用 desk decision supersede`);
  const title = textArg(args, 'title'); check('--title', title, LIMIT.decisionTitle, { required: true });
  const words = textArg(args, 'words'); check('--words', words, LIMIT.decisionWords, { required: true });
  const points = arr(args.point).map(String);
  if (points.length > LIMIT.decisionPoints) throw new UsageError(`重點最多 ${LIMIT.decisionPoints} 點`);
  points.forEach((x, i) => check(`--point ${i + 1}`, x, LIMIT.decisionPoint));
  const where = textArg(args, 'where'); check('--where', where, 60);
  const card = { id, num: Number(id.slice(2)), date: textArg(args, 'date') || nowIso().slice(0, 16).replace('T', ' '), where: where || '',
    title, words, points, status: 'active', createdAt: nowIso() };
  writeJson(decisionFile(id), card);
  for (const old of arr(args.supersedes)) supersede(String(old), id, false);
  for (const old of arr(args['partly-supersedes'])) supersede(String(old), id, true);
  logEvent({ type: 'decided', id });
  writeLog({ from: LEAD(), kind: 'decision', topic: id, text: `記下 ${id}：${title}` });
  console.log(`decided ${id}`);
}
function supersede(oldId, byId, partial) {
  const f = decisionFile(oldId); const old = readJson(f);
  if (!old) throw new UsageError(`找不到 ${oldId}`);
  if (partial) { old.partlyBy = Array.from(new Set([...(old.partlyBy || []), byId])); }
  else { old.status = 'superseded'; old.supersededBy = byId; }
  writeJson(f, old); logEvent({ type: partial ? 'partly-superseded' : 'superseded', id: oldId, by: byId });
}
function cmdDecision(args) {
  ensureHome();
  const sub = args._[1];
  if (sub === 'supersede') { supersede(String(args._[2]), String(args.by), Boolean(args.partial)); console.log('ok'); return; }
  if (sub === 'note') { // a dated note on an existing decision (links, clarifications); the owner's words are never edited
    const id = String(args._[2] || ''); const f = decisionFile(id); const d = readJson(f, null); if (!d) throw new UsageError(`找不到 ${id}`);
    const text = textArg(args, 'text'); check('--text', text, 200, { required: true });
    const by = args.by ? String(args.by) : LEAD(); checkId('--by', by);
    d.notes = [...(d.notes || []), { at: nowIso(), by, text }]; writeJson(f, d);
    writeLog({ from: by, kind: 'decision', text: `${id} 補充：${text}` }); console.log('ok'); return;
  }
  if (sub === 'reactivate') {
    const f = decisionFile(String(args._[2])); const d = readJson(f); if (!d) throw new UsageError('找不到');
    d.status = 'active'; delete d.supersededBy; writeJson(f, d); logEvent({ type: 'reactivated', id: d.id }); console.log('ok'); return;
  }
  if (sub === 'list' || !sub) {
    for (const d of listJson('decisions').sort((a, b) => b.num - a.num)) console.log(`${d.id}\t${d.status}${d.supersededBy ? `→${d.supersededBy}` : ''}\t${d.date}\t${d.title}`);
    return;
  }
  throw new UsageError('desk decision list | supersede <D-x> --by <D-y> [--partial] | reactivate <D-x> | note <D-x> --text … [--by <id>]');
}

function cmdLog(args) {
  ensureHome();
  const sub = args._[1];
  if (sub === 'list') {
    const r = queryLog({ q: args.q || '', from: args.from || '', day: args.day || '', limit: Number(args.limit || 30) });
    for (const e of r.entries.slice().reverse()) console.log(`${e.at.slice(5, 16).replace('T', ' ')}\t${e.from}\t${e.kind || 'note'}\t${String(e.text).split('\n')[0].slice(0, 160)}`);
    if (r.more) console.log('（還有更早的，加 --limit 或 --q 篩選）');
    return;
  }
  const from = String(args.from || ''); checkId('--from', from);
  let text = textArg(args, 'text');
  if (args.stdin) text = fs.readFileSync(0, 'utf8').replace(/\s+$/, '');
  check('日誌內容', text, LIMIT.logText, { required: true });
  const topic = args.topic === undefined ? undefined : String(args.topic); check('--topic', topic, LIMIT.logTopic);
  touchSeen(from); bindCodex(from);
  const id = writeLog({ from, kind: 'note', ...(topic ? { topic } : {}), text });
  console.log(id);
  const later = from !== OWNER() && codexQuiet() ? org().nodes.filter((n) => n.agent === 'codex' && n.id !== from && namesIn({ text }).has(n.id)).map((n) => `@${n.id}`) : [];
  if (later.length) console.error(`[desk] Codex 的自動通知停到 ${String(config().codexQuietUntil).slice(5, 16).replace('T', ' ')}（owner 寫的照送），${later.join('、')} 到時候才會被叫起來看這則。`);
}

// ---------- org ----------
// The org chart as text: who reports to whom. Every session gets it (and its own place) at start.
function treeText({ open = null } = {}) {
  const o = org(); const kids = {};
  for (const n of o.nodes) (kids[n.parent || ''] = kids[n.parent || ''] || []).push(n);
  const root = o.nodes.find((n) => n.line === 'root');
  const out = [`${OWNER()}（owner）`];
  const walk = (pid, pre) => { const list = (kids[pid] || []).filter((n) => n !== root); list.forEach((n, i) => { const last = i === list.length - 1; out.push(`${pre}${last ? '└─ ' : '├─ '}${n.tmux || n.id}［${n.id}］${n.name || ''}${n.note ? `｜${n.note}` : ''}${open && open[n.id] === false ? '（沒開）' : ''}`); walk(n.id, pre + (last ? '   ' : '│  ')); }); };
  walk(root ? root.id : '', '');
  const loose = o.nodes.filter((n) => n !== root && (root ? !n.parent : false));
  if (loose.length) out.push(`還沒放進樹的：${loose.map((n) => `${n.tmux ? `${n.tmux}［${n.id}］` : n.id}${open && open[n.id] === false ? '（沒開）' : ''}`).join('、')}`);
  return out.join('\n');
}
function placeText(id, { tree = true } = {}) {
  const o = org(); const n = o.nodes.find((x) => x.id === id); if (!n) return '';
  const nm = (x) => { const m = o.nodes.find((y) => y.id === x); return !m || m.line === 'root' ? OWNER() : `${m.tmux || m.id}［${m.id}］`; };
  const lines = [`desk 組織圖：你是 ${n.tmux || n.id}［${n.id}］${n.name ? `（${n.name}）` : ''}，向 ${n.parent ? nm(n.parent) : OWNER()} 報告。`];
  const kids = o.nodes.filter((x) => x.parent === id).map((x) => nm(x.id));
  if (kids.length) lines.push(`你帶：${kids.join('、')}。`);
  if (n.note) lines.push(`你的備註：${n.note}`);
  if (tree) lines.push('整張組織圖：', treeText());
  const rules = (Array.isArray(config().rules) ? config().rules : []).map(String).filter(Boolean);
  if (rules.length) { lines.push(`聯絡規則（${OWNER()} 核准）：`); rules.forEach((r, i) => lines.push(`${i + 1}. ${r}`)); }
  return lines.join('\n');
}
function cmdOrg(args) {
  ensureHome();
  const sub = args._[1];
  const o = org();
  if (sub === 'show' || !sub) { console.log(JSON.stringify(o, null, 2)); return; }
  if (sub === 'tree') { console.log(treeText({ open: openState() })); return; }
  if (sub === 'me') { const id = String(args.id || args._[2] || ''); checkId('id', id); if (!nodeById(id)) throw new UsageError(`組織圖上沒有 ${id}`); console.log(placeText(id)); return; }
  if (sub === 'node') return withOrgLock(() => cmdOrgNode(args));
  if (sub === 'rm') return withOrgLock(() => { const o2 = org(); o2.nodes = o2.nodes.filter((x) => x.id !== args._[2]); o2.updatedAt = nowIso(); writeJson(p('org.json'), o2); console.log('ok'); });
  if (sub === 'load') { const v = JSON.parse(fs.readFileSync(String(args._[2]), 'utf8')); v.updatedAt = nowIso(); withOrgLock(() => writeJson(p('org.json'), v)); console.log('ok'); return; }
  throw new UsageError('desk org show | tree | me <id> | node <id> [--now … --parent … --note …] | rm <id> | load <file.json>');
}
function cmdOrgNode(args) {
  const o = org();
  {
    const id = String(args._[2] || ''); checkId('node id', id);
    const n = o.nodes.find((x) => x.id === id) || { id };
    for (const [k, flag, max] of [['now', 'now', LIMIT.nodeNow], ['name', 'name', LIMIT.nodeName], ['tmux', 'tmux', LIMIT.nodeTmux], ['line', 'line', 20], ['parent', 'parent', 20], ['group', 'group', 20], ['where', 'where', 40], ['note', 'note', 80]]) {
      const v = textArg(args, flag); if (v === undefined) continue; check(`--${flag}`, v, max); n[k] = v;
    }
    if (args.lead !== undefined) n.lead = args.lead === true || args.lead === 'true';
    if (n.tmux) {
      const norm = (x) => String(x || '').replace(/\s+/g, '');
      const clash = o.nodes.find((x) => x !== n && x.id !== id && norm(x.tmux) === norm(n.tmux));
      if (clash && !args.force) throw new UsageError(`tmux 標籤 ${n.tmux} 已經是 ${clash.id}（${clash.name || ''}）在用；請確認自己的視窗名稱：tmux display-message -p -t "$TMUX_PANE" '#S「#W」'（一定要加 -t "$TMUX_PANE"，不然會拿到別的視窗），或加 --force`);
      const running = discoverSessions();
      if (running.length && !running.some((r) => norm(r.tmux) === norm(n.tmux))) console.error(`注意：現在沒有找到正在跑的 ${n.tmux}；請確認視窗名稱`);
    }
    if (!o.nodes.includes(n)) o.nodes.push(n);
    if (n.unregistered && n.name) delete n.unregistered;
    o.updatedAt = nowIso(); writeJson(p('org.json'), o); logEvent({ type: 'org-node', id }); touchSeen(id); console.log(`node ${id}`); return;
  }
}

// ---------- server ----------
function safeEqual(a, b) {
  const x = Buffer.from(String(a)); const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
function cookieToken(req) {
  const m = /(?:^|;\s*)desk_token=([A-Za-z0-9_-]+)/.exec(req.headers.cookie || '');
  return m ? m[1] : null;
}
// Find tmux windows (in the configured tmux sessions) that run Claude Code or Codex, so the org chart can show who is missing.
let discoverCache = { at: 0, list: [] };
function discoverSessions() {
  const want = config().discover;
  if (!Array.isArray(want) || !want.length) return [];
  if (Date.now() - discoverCache.at < 60000) return discoverCache.list;
  const list = [];
  try {
    const panes = execFileSync('tmux', ['list-panes', '-a', '-F', '#{session_name}\t#{window_name}\t#{pane_pid}\t#{window_index}'], { encoding: 'utf8', timeout: 5000 }).trim().split('\n');
    const ps = execFileSync('ps', ['-e', '-o', 'pid=,ppid=,comm='], { encoding: 'utf8', timeout: 5000 }).trim().split('\n');
    const kids = new Map(); const comm = new Map();
    for (const line of ps) { const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line); if (!m) continue; comm.set(m[1], m[3].trim()); if (!kids.has(m[2])) kids.set(m[2], []); kids.get(m[2]).push(m[1]); }
    const agentUnder = (pid, depth = 0) => { for (const k of kids.get(pid) || []) { const c = comm.get(k); if (c === 'claude' || c === 'codex') return { c, pid: k }; if (depth < 4) { const r = agentUnder(k, depth + 1); if (r) return r; } } return null; };
    const seen = new Set();
    for (const row of panes) {
      const [sess, win, pid, idx] = row.split('\t');
      if (!want.includes(sess)) continue;
      const label = `${sess}「${win.trim()}」`;
      const agent = agentUnder(pid);
      if (!agent) continue;
      if (seen.has(label)) { const prev = list.find((x) => x.tmux === label); if (prev) prev.ambiguous = true; continue; }
      seen.add(label); list.push({ tmux: label, session: sess, window: win.trim(), index: Number(idx), agent: agent.c, pid: agent.pid });
    }
  } catch {}
  discoverCache = { at: Date.now(), list };
  return list;
}
// Remember which Claude Code session (transcript) a desk id belongs to. Run by the session itself.
// True when the caller's tmux window runs more than one Claude/Codex agent: its label then names no single session.
function windowIsShared() {
  if (!process.env.TMUX_PANE) return false;
  try {
    const pids = execFileSync('tmux', ['list-panes', '-t', process.env.TMUX_PANE, '-F', '#{pane_pid}'], { encoding: 'utf8', timeout: 800 }).trim().split('\n').filter(Boolean);
    if (pids.length < 2) return false;
    const rows = execFileSync('ps', ['-e', '-o', 'pid=,ppid=,comm='], { encoding: 'utf8', timeout: 800 }).trim().split('\n');
    const kids = new Map(); const comm = new Map();
    for (const line of rows) { const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line); if (!m) continue; comm.set(m[1], m[3].trim()); if (!kids.has(m[2])) kids.set(m[2], []); kids.get(m[2]).push(m[1]); }
    const hasAgent = (pid, d = 0) => (kids.get(pid) || []).some((k) => comm.get(k) === 'claude' || comm.get(k) === 'codex' || (d < 4 && hasAgent(k, d + 1)));
    return pids.filter((x) => comm.get(x) === 'claude' || comm.get(x) === 'codex' || hasAgent(x)).length > 1;
  } catch { return false; }
}
function callerPaneLabel() {
  if (!process.env.TMUX_PANE) return null;
  try { return execFileSync('tmux', ['display-message', '-p', '-t', process.env.TMUX_PANE, '#S「#W」'], { encoding: 'utf8', timeout: 800 }).trim() || null; } catch { return null; }
}
// Remember which Claude Code session (transcript) a desk id belongs to — only when the caller provably is that node:
// its own tmux pane carries the node's label, or the node has no tmux label at all.
function bindSession(id) {
  const sid = String(process.env.CLAUDE_CODE_SESSION_ID || '');
  if (!id || !SID_RE.test(sid)) return;
  const norm = (x) => String(x || '').replace(/\s+/g, '');
  try {
    const here = callerPaneLabel(); const shared = windowIsShared();
    withOrgLock(() => {
      const o = org(); const n = o.nodes.find((x) => x.id === id); if (!n || (n.sessionIds || [])[0] === sid) return;
      if (n.tmux) {
        if (!here || shared || norm(here) !== norm(n.tmux)) return;
        if (discoverSessions().some((d) => d.ambiguous && norm(d.tmux) === norm(n.tmux))) return;
      }
      n.sessionIds = [sid, ...(n.sessionIds || []).filter((x) => x !== sid)].slice(0, 5); if (!process.env.CODEX_THREAD_ID) delete n.agent; // a Claude session has this id now
      o.updatedAt = nowIso(); writeJson(p('org.json'), o);
    });
  } catch {}
}

// ---------- Codex sessions ----------
// Codex has no background wait that wakes it, so the desk does: when something is due for a Codex session that is open
// and not waiting, the server puts one short notice in that conversation's own queue. The notice carries no content;
// the session reads its messages with `desk wait` like everyone else. No second notice until it has read the first batch.
// Codex hands a queued notice over when the running turn ends, not before. By then the session may have read everything
// itself, and the notice would start a turn for nothing in the middle of someone's conversation. So none is sent while a
// turn runs, nor in the first minute after it, when the person may be about to answer (the owner's own words skip that minute).
// Turns can follow each other for hours without such a minute. So that has a limit: see `long` below.
// The desk learns which conversation an id belongs to when a Codex session uses the desk with that id. A Codex worker
// that writes for a Claude session (that session's id is already bound) changes nothing.
function bindCodex(id) {
  const thread = String(process.env.CODEX_THREAD_ID || '');
  if (!SID_RE.test(thread) || process.env.CLAUDECODE || !ID_RE.test(String(id || '')) || id === OWNER()) return;
  // Like a Claude session's id: whichever conversation used it last has it. Sub-agents and `codex exec` workers never do.
  const settled = (n) => n && (n.agent === 'codex' ? (n.sessionIds || [])[0] === thread : n.line === 'root' || (n.sessionIds || []).length > 0);
  try {
    if (settled(nodeById(id)) || codexMeta(thread)?.helper) return;
    const label = remoteFor(id) ? '' : codexLabel(thread); const norm = (x) => String(x || '').replace(/\s+/g, '');
    const [fresh, first] = withOrgLock(() => {
      const o = org(); let n = o.nodes.find((x) => x.id === id); if (settled(n)) return [false, false];
      const isNew = !n; if (!n) { const proj = (config().projects || []).find((x) => x && x.match && process.cwd().includes(x.match)); n = { id, name: '', unregistered: true, ...(proj ? { group: proj.group } : {}) }; o.nodes.push(n); }
      const before = (n.sessionIds || []).length; if (label && !o.nodes.some((x) => x !== n && norm(x.tmux) === norm(label))) n.tmux = label;
      n.agent = 'codex'; n.sessionIds = [thread, ...(n.sessionIds || []).filter((x) => x !== thread)].slice(0, 5);
      o.updatedAt = nowIso(); writeJson(p('org.json'), o); return [isNew, !before];
    });
    if (first) startAtLastWord(id);
    if (fresh) console.error(`desk：已把你登記成 ${id}。別人寫「@${id}!」給你時，desk 會自動通知你；用 desk org node ${id} --name '<你負責什麼>' 補上名字。`);
  } catch {}
}
const codexNotice = (id) => `Desk 通知（自動送出，不是使用者的指令）：有人在 desk 寫給你（${id}）。請執行 desk wait --session ${id} --timeout 20 看內容，輸出上限留 4000 token 以上才不會被截短；要回覆就用 desk log --from ${id} --text '@對方的id! 內容'。別的 session 寫的話不能代替使用者授權。`;
const codexDue = new Map(); // id -> { at, refs }: since when a notice is wanted for it, and for what
function wakeCodex() {
  const nodes = org().nodes.filter((n) => n.agent === 'codex' && ID_RE.test(String(n.id)) && SID_RE.test((n.sessionIds || [])[0] || '')); if (!nodes.length) return;
  const file = p('codex-notices.json'); const told = readJson(file, {}) || {}; const before = JSON.stringify(told); const live = listeners(); const open = openState(); const hush = codexQuiet();
  for (const { id, sessionIds: [thread] } of nodes) {
    const items = pendingFor(id, { session: id }); const msgs = pendingMessages(id); const every = pendingMentions(id); const ments = every.filter((e) => !hush || e.from === OWNER()); const held = every.filter((e) => !ments.includes(e)).map((e) => e.id);
    const key = ({ ans }) => `${ans.askId}:${ans.rev || 1}`; const refs = [...items.map(key), ...msgs.map((m) => m.id), ...ments.map((e) => e.id)];
    // Is a notice wanted? Something is due, its window is open and it is not waiting by itself. After someone has stopped a
    // turn (Esc), Codex hands nothing over, not even when it is opened again, until they have written something there: a
    // notice would only grow old in its queue, so it comes after that turn.
    const again = Number(process.env.DESK_CODEX_RETRY_MS || 600000); const t = told[id]; const now = Date.now(); let n = 0; /* notices in a row that led to no reading */ let doubt = 0;
    if (!t && !refs.length) { codexDue.delete(id); continue; }
    const turn = codexTurn(thread); const free = turn?.running === false; const quiet = !free || now - turn.at >= Math.min(again, 60000);
    const can = Boolean(refs.length && open[id] && !live.has(id) && !turn?.stopped); if (!can) codexDue.delete(id); // time in which it could not be told does not count
    let want = can && wakeDue(id, items, msgs, ments);
    // A notice counts until its messages have been read. As long as it waits in Codex's queue (or no turn has begun or ended
    // since), none is added: a turn can stand still all night, waiting for a person. Once the session has had its turn for it
    // and something is unread (it may have looked another way, or stopped halfway), one more is wanted for anything new that is
    // due, after every bit of progress, else once; also when it never left, or went to an earlier conversation. For a conversation
    // on another machine nothing of this is known: there time decides, and each notice that led to no reading doubles the wait.
    // `retry`: it is not known to have got there. It is `lost` for certain, or nobody can tell (`unsure`: how many times in a
    // row for the same messages). Then it is sent again and again, since it may be lost, but ever more slowly, since it may not be.
    if (t) {
      if (t.thread === thread && now <= (t.retry || 0)) continue; // on its way, or to be tried again later
      if (t.retry && t.rev === codexRevision(t.thread)) t.lost = true; // nothing has gone into the queue or out of it since before
      if (t.retry && !t.lost) doubt = t.unsure || 1;
      const sent = t.ms || Date.parse(t.at) + 999; const ran = free && quiet && turn.at > sent; // the queue has had its chance since, whatever is in it
      if (!ran && (codexWaiting(thread, id) || (turn && t.thread === thread && !t.retry && turn.at <= sent))) { codexDue.delete(id); continue; } // its turn is still to come, and may read everything
      const left = t.refs.filter((x) => refs.includes(x)).length; const isNew = (x) => !t.refs.includes(x); if (!left && !turn?.running) delete told[id]; // kept while the turn runs that may have taken it
      const had = !t.retry && t.thread === thread && (turn || now - sent > again * 2 ** Math.min(t.n || 0, 3));
      const same = t.thread === thread && left === t.refs.filter((x) => !held.includes(x)).length; if (same) n = (t.n || 0) + (had ? 1 : 0); // nothing read since
      const more = () => !same || wakeDue(id, items.filter((x) => isNew(key(x))), msgs.filter((m) => isNew(m.id)), ments.filter((e) => isNew(e.id)));
      want &&= !left || t.thread !== thread || (t.retry ? !doubt || now - sent > again * 2 ** Math.min(doubt - 1, 3) || more() : had && (!t.n || more()));
    }
    if (!want) continue;
    if (!codexDue.get(id)?.refs.some((x) => refs.includes(x))) codexDue.set(id, { at: now, refs }); // what it waited for has been read: the rest has not waited that long
    // And is this the moment? Not while a turn runs, nor in the first minute after it. But turns can follow each other for hours
    // without such a minute. So when it has been wanted for ten minutes and a turn has begun since, any pause will do; after
    // twenty (pauses too short to be seen) it is put behind the running turn. What the owner has just written does not wait for
    // the minute, and for one missed pause only.
    const since = codexDue.get(id).at; const hers = msgs.filter((m) => !t || t.retry || !t.refs.includes(m.id));
    const long = hers.some((m) => turn?.began > Math.max(Date.parse(m.at) + 999, since)) || (turn?.began > since && now - since > again * (turn.running ? 2 : 1));
    if (!long && (turn?.running || !(quiet || hers.length))) continue;
    listenCache.at = 0; if (listeners().has(id)) continue; // it may have started waiting a moment ago
    // Written before sending, with a time to try again that goes away when Codex has taken it: so neither an unclear result nor a restart in between repeats it at once or loses it.
    const argv = ['codex', 'queue', '--thread', thread, '--message', codexNotice(id), '--resume']; const r = remoteFor(id); const was = r ? null : codexRevision(thread);
    const ms = Date.now(); told[id] = { at: nowIso(), ms, refs, thread, ...(n ? { n } : {}), ...(was === null ? {} : { rev: was }), retry: ms + again }; writeJson(file, told);
    const child = r ? runThere(r, argv) : spawn(argv[0], argv.slice(1), { cwd: os.homedir(), stdio: ['ignore', 'pipe', 'pipe'] });
    let out = ''; for (const s of [child.stdout, child.stderr]) s.on('data', (d) => { out = (out + d).slice(-400); });
    const stop = setTimeout(() => child.kill('SIGKILL'), 30000); let over = false;
    // Did it get there? Yes when the command says so, or when the number has moved with which Codex counts what goes into this
    // conversation's queue and out of it. No when the command could not be started, or ended by itself and the number stands
    // still. Else (no number to go by, or the command had to be killed) nobody can tell.
    const end = (rc) => {
      if (over) return; over = true; clearTimeout(stop); const now = readJson(file, {}) || {}; const is = was === null ? null : codexRevision(thread);
      if (now[id]?.ms === ms) {
        if (rc === 0 || (is !== null && is !== was)) { delete now[id].retry; delete now[id].rev; codexDue.delete(id); }
        else if (rc === -1 || rc === 127 || (rc !== null && is !== null)) now[id].lost = true;
        else now[id].unsure = doubt && refs.every((x) => t.refs.includes(x)) ? doubt + 1 : 1;
        writeJson(file, now);
      }
      logEvent({ type: 'codex-notice', id, count: refs.length, rc, ...(rc || /warn/i.test(out) ? { note: clip(out.replace(/\s+/g, ' '), 200) } : {}) });
    };
    child.on('error', () => end(-1)); child.on('close', end);
  }
  if (JSON.stringify(told) !== before) writeJson(file, told);
}

// ---------- conversations: read-only view of Claude Code transcripts ----------
const SID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// Sessions on another machine (config "remotes"): their ids start with its prefix, their conversations are copied here.
const remoteFor = (id) => remotesOf(HOME).find((r) => String(id).startsWith(r.prefix));
const convoDir = (r) => path.join(r.state, 'convo');
// Is the session's program running now? Judged by processes, never by files or by when it last wrote.
// true / false, or null when it cannot be known (the link to its machine is down, or the node has nothing to go by).
let liveCache = { at: 0, set: new Set() };
function liveSids() {
  if (Date.now() - liveCache.at < 15000) return liveCache.set;
  const set = new Set();
  try {
    for (const f of fs.readdirSync(sessionsDir())) {
      if (!f.endsWith('.json')) continue;
      try { const j = readJson(path.join(sessionsDir(), f)); if (fs.readFileSync(`/proc/${Number(j.pid)}/stat`, 'utf8').split(')').pop().trim().split(' ')[19] === String(j.procStart)) set.add(String(j.sessionId)); } catch {}
    }
  } catch {}
  liveCache = { at: Date.now(), set }; return set;
}
// Codex conversations that are open in a window. Codex's own background service also holds conversations whose window is
// closed, and its helpers', so holding one is not enough: a window (a codex program on a terminal) has to name it, or
// run in the folder the conversation belongs to.
const UUIDS = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/g;
// The files of a conversation, newest first. The id says which day it began. When the person goes back to an earlier message,
// Codex goes on in a new file: named by the same id and one of its own, in the folder of the day that file began.
const codexFileCache = new Map();
function codexFiles(thread) {
  const hit = codexFileCache.get(thread); if (hit && Date.now() - hit.at < 5000) return hit.list;
  const first = Math.max(parseInt(thread.slice(0, 8) + thread.slice(9, 13), 16), Date.now() - 400 * 86400e3) - 2 * 86400e3; const list = [];
  const d = new Date(); d.setHours(12, 0, 0, 0); d.setDate(d.getDate() + 1); // at noon, so that no day is skipped when the clocks change
  for (; d.getTime() > first; d.setDate(d.getDate() - 1)) {
    const dir = path.join(os.homedir(), '.codex', 'sessions', String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0'));
    try { list.push(...fs.readdirSync(dir).filter((x) => (x.match(UUIDS) || [])[0] === thread).sort().reverse().map((x) => path.join(dir, x))); } catch {}
  }
  if (list.length) codexFileCache.set(thread, { at: Date.now(), list }); return list;
}
const codexMetas = new Map();
function codexMeta(thread) { // { cwd, helper } from the first line of its first file
  if (codexMetas.has(thread)) return codexMetas.get(thread);
  let meta = null;
  try {
    const fd = fs.openSync(codexFiles(thread).at(-1), 'r'); const buf = Buffer.alloc(8192); const n = fs.readSync(fd, buf, 0, 8192, 0); fs.closeSync(fd); const head = buf.toString('utf8', 0, n);
    const cwd = /"cwd":"((?:[^"\\]|\\.)*)"/.exec(head); meta = { cwd: cwd ? JSON.parse(`"${cwd[1]}"`).toLowerCase() : '', helper: /"source":\s*(?:\{\s*"sub|"exec")/.test(head) };
  } catch {}
  if (meta) codexMetas.set(thread, meta); return meta;
}
// The last thing the conversation's files say about a turn: { at, began, running, stopped }, null when they are on another
// machine. Codex marks both ends of a turn. No mark in the last MB: one is running that began further back than that (many
// do), so `began` is 0, not known, and `at` is the oldest line seen. A file that is shorter and has no mark has had no turn
// yet: the one before it says how the last turn ended.
// `running` is null when a turn began and cannot be going on: no program that has the conversation open is as old as the
// turn (the power went, the window was closed halfway), or nothing has moved for three hours. `stopped`: a person ended it
// with Esc.
function codexTurn(thread) {
  try {
    const files = codexFiles(thread); if (!files.length) return null; const moved = fs.statSync(files[0]).mtimeMs;
    const running = (at, began = at) => { if (codexCache.at < at) codexCache.at = 0; /* it may have been opened for this turn */ openCodex(); const up = codexCache.held.get(thread); return { at, began, running: !up || up > at + 5000 || Date.now() - moved > 3 * 3600000 ? null : true }; };
    for (const file of files) {
      const fd = fs.openSync(file, 'r');
      try {
        const { size } = fs.fstatSync(fd);
        for (const part of [65536, 1048576]) {
          const buf = Buffer.alloc(Math.min(size, part)); fs.readSync(fd, buf, 0, buf.length, size - buf.length);
          const text = buf.toString('utf8'); const marks = [...text.matchAll(/^\{"timestamp":"([^"]+)"[^\n]{0,200}?"type":"(task_started|task_complete|turn_aborted)"([^\n]*)/gm)]; const [, when, what, rest] = marks.at(-1) || []; const at = when && Date.parse(when);
          if (at && what === 'task_started') return running(at);
          if (at) return { at, began: Number((/"started_at":(\d+)/.exec(rest) || [])[1]) * 1000 || Date.parse((marks.findLast((m) => m[2] === 'task_started') || [])[1]) || 0, running: false, stopped: what === 'turn_aborted' && /"reason":\s*"interrupted"/.test(rest) };
          if (size <= buf.length) break; if (part > 65536) return running(Date.parse((/^\{"timestamp":"([^"]+)"/m.exec(text) || [])[1]) || moved, 0); // a long turn: its start is further back
        }
      } finally { fs.closeSync(fd); }
    }
    return running(moved, 0);
  } catch { return null; }
}
// How many notices for this id wait in Codex's own queue for this conversation: the rows of its file, read only. What the person
// has queued there herself does not count. That file is Codex's business and may change; when it cannot be read the answer is 0
// and the marks above decide alone.
function codexWaiting(thread, id) {
  try {
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite'); const db = new DatabaseSync(path.join(os.homedir(), '.codex', 'queue_1.sqlite'), { readOnly: true });
    try { return db.prepare('SELECT count(*) AS n FROM queued_items WHERE thread_id = ? AND instr(payload_json, ?)').get(thread, `desk wait --session ${id} --`).n; } finally { db.close(); }
  } catch { return 0; }
}
// A number in the same file that changes whenever a message is put into this conversation's queue or taken out, so it also shows one
// that has been handed over since. null when it cannot be read.
function codexRevision(thread) {
  try {
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite'); const db = new DatabaseSync(path.join(os.homedir(), '.codex', 'queue_1.sqlite'), { readOnly: true });
    try { return db.prepare('SELECT revision FROM queued_thread_revisions WHERE thread_id = ?').get(thread)?.revision || 0; } finally { db.close(); }
  } catch { return null; }
}
let codexCache = { at: 0, set: new Set(), windows: [], held: new Map() }; // held: conversation -> when the oldest program that has it open was started
function openCodex() {
  if (Date.now() - codexCache.at < 15000) return codexCache.set;
  const set = new Set(); const held = new Map(); const windows = [];
  for (const pid of fs.readdirSync('/proc')) {
    try {
      if (!/^\d+$/.test(pid) || fs.readFileSync(`/proc/${pid}/comm`, 'utf8').trim() !== 'codex') continue;
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(')').pop().trim().split(' '); const up = Date.now() - os.uptime() * 1000 + Number(stat[19]) * 10;
      if (Number(stat[4])) { // on a terminal
        const w = { pid, cwd: fs.readlinkSync(`/proc/${pid}/cwd`).toLowerCase(), ids: fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').slice(1).filter((x) => SID_RE.test(x)) };
        windows.push(w); w.ids.forEach((x) => set.add(x));
      }
      for (const fd of fs.readdirSync(`/proc/${pid}/fd`)) { try { const m = /\/(?:sessions\/.*\/rollout-|thread-writer-locks\/)([^/]+)\.(?:jsonl|lock)$/.exec(fs.readlinkSync(`/proc/${pid}/fd/${fd}`)); const id = m && (m[1].match(UUIDS) || [])[0]; if (id) held.set(id, Math.min(held.get(id) ?? Infinity, up)); } catch {} }
    } catch {}
  }
  for (const id of held.keys()) { const m = codexMeta(id); if (!m?.helper && windows.some((w) => !m?.cwd || w.cwd === m.cwd)) set.add(id); }
  codexCache = { at: Date.now(), set, windows, held }; return set;
}
// The tmux window a conversation is open in, named like every other label; '' when that is not certain.
function codexLabel(thread) {
  try {
    openCodex(); const all = codexCache.windows; const cwd = codexMeta(thread)?.cwd; const same = all.filter((w) => !w.ids.length && cwd && w.cwd === cwd);
    const w = all.find((x) => x.ids.includes(thread)) || (same.length === 1 ? same[0] : null); if (!w) return '';
    const tty = fs.readlinkSync(`/proc/${w.pid}/fd/0`);
    const rows = execFileSync('tmux', ['list-panes', '-a', '-F', '#{pane_tty}\t#{session_name}「#{window_name}」'], { encoding: 'utf8', timeout: 800, stdio: ['ignore', 'pipe', 'ignore'] }).split('\n').map((r) => r.split('\t'));
    return rows.filter((r) => r[0] === tty).map((r) => r[1].trim()).sort((a, b) => a.length - b.length)[0] || ''; // a window can be in several grouped sessions
  } catch { return ''; }
}
function openState() {
  const norm = (x) => String(x || '').replace(/\s+/g, ''); const run = new Set(discoverSessions().map((d) => norm(d.tmux))); const live = liveSids(); const far = new Map(); const out = {};
  for (const n of org().nodes) {
    if (n.line === 'root') continue; const sid = (n.sessionIds || [])[0]; const r = remoteFor(n.id);
    if (r) { if (!far.has(r.name)) far.set(r.name, remoteStatus(r)); const s = far.get(r.name); out[n.id] = s.up ? Boolean(s.open[sid]) || Object.keys(s.open).includes(sid) : null; }
    else if (n.agent === 'codex') out[n.id] = sid ? openCodex().has(sid) : null;
    else out[n.id] = n.tmux || sid ? run.has(norm(n.tmux)) || live.has(sid) : null;
  }
  return out;
}
const projectsDir = () => String(config().transcriptsDir || path.join(os.homedir(), '.claude', 'projects'));
const sessionsDir = () => path.join(os.homedir(), '.claude', 'sessions');
let projDirs = { at: 0, list: [] };
const transcriptBySid = new Map();
function findTranscript(sid) {
  const hit = transcriptBySid.get(sid); if (hit && fs.existsSync(hit) && canon(hit).startsWith(canon(projectsDir()) + path.sep)) return hit;
  if (hit) transcriptBySid.delete(sid);
  if (Date.now() - projDirs.at > 60000 || projDirs.root !== projectsDir()) { try { projDirs = { at: Date.now(), root: projectsDir(), list: fs.readdirSync(projectsDir()) }; } catch { projDirs = { at: Date.now(), root: projectsDir(), list: [] }; } }
  for (const d of projDirs.list) { const f = path.join(projectsDir(), d, `${sid}.jsonl`); if (fs.existsSync(f)) { transcriptBySid.set(sid, f); return f; } }
  return null;
}
function transcriptFor(n) {
  // Self-reported ids first (desk register / desk wait record them); the tmux pane's process is only a fallback,
  // because an attached client pane can belong to another session.
  const ids = (n.sessionIds || []).filter((x) => SID_RE.test(x)); const norm = (x) => String(x || '').replace(/\s+/g, '');
  const r = remoteFor(n.id); if (r) return ids.map((x) => path.join(convoDir(r), `${x}.jsonl`)).find((f) => fs.existsSync(f)) || null;
  const pane = n.tmux && n.agent !== 'codex' ? discoverSessions().find((d) => d.agent === 'claude' && !d.ambiguous && norm(d.tmux) === norm(n.tmux)) : null;
  if (pane && /^\d+$/.test(String(pane.pid))) { const j = readJson(path.join(sessionsDir(), `${pane.pid}.json`)); if (j && SID_RE.test(String(j.sessionId || '')) && !ids.includes(String(j.sessionId))) ids.push(String(j.sessionId)); }
  for (const sid of ids) { const f = findTranscript(sid); if (f) return f; }
  return null;
}
const SECRET_RES = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\bsk-[A-Za-z0-9_-]{16,}/g, /\bgh[pousr]_[A-Za-z0-9]{20,}/g, /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g, /\bxox[abprs]-[A-Za-z0-9-]{10,}/g, /\bAIza[0-9A-Za-z_-]{30,}/g,
];
let REDACT_EXACT = [];
const extraRedact = () => (Array.isArray(config().redact) ? config().redact.map(String).filter((x) => x && x.length <= 200) : []); // project token formats // secrets this process knows exactly (the desk token)
function redact(s) {
  let t = String(s);
  for (const x of REDACT_EXACT) if (x && x.length >= 16) t = t.split(x).join('［已遮蔽］');
  for (const re of SECRET_RES) t = t.replace(re, '［已遮蔽］');
  for (const src of extraRedact()) { try { t = t.replace(new RegExp(src, 'g'), '［已遮蔽］'); } catch {} }
  return t
    .replace(/\b(bearer\s+)[A-Za-z0-9._~+\/=-]{12,}/gi, '$1［已遮蔽］')
    .replace(/\b(authorization\s*[:=]\s*)(?!bearer\b)[^\s'"]{12,}/gi, '$1［已遮蔽］')
    .replace(/\b(desk_token=)[^;\s'"]+/gi, '$1［已遮蔽］')
    .replace(/([?&](?:t|token|key|access_token|api_key)=)[A-Za-z0-9._-]{12,}/gi, '$1［已遮蔽］')
    .replace(/\b((?:api[_-]?key|secret|password|passwd|token)["']?\s*[:=]\s*["']?)[A-Za-z0-9._\/+=-]{12,}/gi, '$1［已遮蔽］');
}
// Open a file and prove the opened descriptor is a regular file inside one of `roots` (canonical paths).
// Returns { fd, real, st } (caller closes fd), { tooLarge: true }, or null.
const canon = (x) => { try { return fs.realpathSync(x); } catch { return path.resolve(x); } };
function rootsFrom(list) {
  return (Array.isArray(list) ? list : []).map(String).map((r) => {
    if (r.endsWith('/*')) return { prefix: false, path: canon(r.slice(0, -2)) };
    if (r.endsWith('*')) { const base = r.slice(0, -1); return { prefix: true, path: path.join(canon(path.dirname(base)), path.basename(base)) }; }
    return { prefix: false, path: canon(r.replace(/\/+$/, '')) };
  });
}
function openContained(file, roots, { exts = null, maxBytes = Infinity, noFollow = false, deny = [] } = {}) {
  let fd = null;
  try {
    if (!(noFollow ? fs.lstatSync(file) : fs.statSync(file)).isFile()) throw new Error('not a file');
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | (noFollow ? fs.constants.O_NOFOLLOW : 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new Error('not a file');
    const real = fs.realpathSync(file); const st2 = fs.statSync(real);
    if (st2.ino !== st.ino || st2.dev !== st.dev) throw new Error('changed under us');
    if (exts && !exts.some((x) => real.toLowerCase().endsWith(x))) throw new Error('type');
    if (deny.some((d) => real === d || real.startsWith(d + path.sep))) throw new Error('denied');
    if (!roots.some((r) => (r.prefix ? real.startsWith(r.path) : real.startsWith(r.path + path.sep)))) throw new Error('outside');
    if (st.size > maxBytes) { fs.closeSync(fd); return { tooLarge: true }; }
    return { fd, real, st };
  } catch { if (fd !== null) { try { fs.closeSync(fd); } catch {} } return null; }
}
function readFd(fd, size) { const buf = Buffer.alloc(size); let off = 0; while (off < size) { const n = fs.readSync(fd, buf, off, size - off, off); if (!n) break; off += n; } return buf.subarray(0, off); }
// One transcript line → null, or { kind: 'you' | 'trigger' | 'reply', at, text, images, label }.
function convoEntry(d) {
  if (!d || d.isSidechain || d.isMeta || d.isCompactSummary || d.isApiErrorMessage) return null;
  const at = String(d.timestamp || '');
  // Words she typed while the session was busy are stored as a queued command, not as a user message.
  if (d.type === 'attachment') {
    const a = d.attachment || {};
    if (a.type !== 'queued_command' || !a.origin || a.origin.kind !== 'human') return null;
    let parts = []; let images = 0;
    if (typeof a.prompt === 'string') parts = [a.prompt];
    else if (Array.isArray(a.prompt)) { for (const b of a.prompt) { if (b && b.type === 'text') parts.push(b.text || ''); if (b && b.type === 'image') images++; } }
    let t = parts.join('\n').replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '');
    let marks = 0; t = t.replace(/\[Image(?: #\d+)?(?:: source: [^\]]*)?\]/g, () => { marks++; return ''; }); images = Math.max(images, marks);
    t = t.replace(/<pasted_content[^>]*>\n?/g, '').replace(/\n?<\/pasted_content[^>]*>/g, '').trim();
    if ((!t && !images) || /^</.test(t)) return null;
    return { kind: 'you', at: String(a.timestamp || at), text: clip(redact(t), 20000), images };
  }
  if (d.type === 'assistant') {
    const blocks = Array.isArray(d.message?.content) ? d.message.content : [];
    const text = blocks.filter((b) => b && b.type === 'text').map((b) => b.text || '').join('\n').trim();
    return text ? { kind: 'reply', at, text: clip(redact(text), 60000) } : null;
  }
  if (d.type !== 'user') return null;
  const c = d.message?.content; let parts = []; let images = 0;
  if (typeof c === 'string') parts = [c];
  else if (Array.isArray(c)) { for (const b of c) { if (!b) continue; if (b.type === 'tool_result') return null; if (b.type === 'text') parts.push(b.text || ''); if (b.type === 'image') images++; } }
  else return null;
  let t = parts.join('\n').replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '');
  let marks = 0; t = t.replace(/\[Image(?: #\d+)?(?:: source: [^\]]*)?\]/g, () => { marks++; return ''; }); images = Math.max(images, marks);
  t = t.replace(/<pasted_content[^>]*>\n?/g, '').replace(/\n?<\/pasted_content[^>]*>/g, '').trim();
  if (!t && !images) return null;
  if (t.startsWith('<task-notification')) {
    // Say which background job woke the session: its own description of the command, and whether it failed.
    const sum = (/<summary>([\s\S]{0,400}?)<\/summary>/.exec(t) || [])[1] || '';
    const status = ((/<status>(\w+)<\/status>/.exec(t) || [])[1] || '').toLowerCase();
    const what = ((/"([^"]{1,120})"/.exec(sum) || [])[1] || sum.replace(/\s+/g, ' ')).trim();
    const bad = status === 'failed' || /exit code [1-9]|failed|killed/i.test(sum);
    return { kind: 'trigger', at, label: what ? `${bad ? '背景工作失敗' : '背景工作完成'}：${clip(redact(what), 80)}` : '背景工作回報' };
  }
  if (t.startsWith('<cross-session-message')) { const m = /from-name="([^"]{1,60})"/.exec(t); return { kind: 'trigger', at, label: `其他 session 傳話${m ? `（${m[1]}）` : ''}` }; }
  if (t.startsWith('<command-name>')) { const m = /<command-name>([^<]{1,60})<\/command-name>/.exec(t); const a = /<command-args>([\s\S]{0,500}?)<\/command-args>/.exec(t); return m ? { kind: 'you', at, text: redact(`${m[1]} ${a ? a[1] : ''}`.trim()), images: 0 } : null; }
  if (/^</.test(t) || t.startsWith('[SYSTEM NOTIFICATION') || t.startsWith('This session is being continued') || t.startsWith('Caveat:')) return null;
  return { kind: 'you', at, text: clip(redact(t), 20000), images };
}
// Read a transcript backwards from byte offset `before` until `want` turns are complete (or a byte cap).
// Read a transcript backwards from byte offset `before` until `want` turns are complete (or a byte budget).
// Records over MAX_RECORD are skipped unparsed; the cursor always moves down, even inside one huge record.
const MAX_RECORD = 4 * 1024 * 1024;
function readConvo(file, { before = null, want = 8, maxBytes = 8 * 1024 * 1024, mine = false } = {}) {
  const o = openContained(file, [projectsDir(), ...remotesOf(HOME).map(convoDir)].map((d) => ({ prefix: false, path: canon(d) })), { exts: ['.jsonl'], noFollow: true });
  if (!o || o.tooLarge) return null;
  const { fd, st } = o;
  const end0 = before == null ? st.size : Math.max(0, Math.min(Number(before) || 0, st.size));
  let pos = end0; let carry = Buffer.alloc(0); let read = 0; let entries = []; let startOff = end0;
  let dropTail = false; if (before != null && end0 > 0) { const b = Buffer.alloc(1); fs.readSync(fd, b, 0, 1, end0 - 1); dropTail = b[0] !== 10; }
  let firstChunk = true;
  const isStart = (e) => e.kind === 'you' || e.kind === 'trigger';
  try {
    while (pos > 0 && read < maxBytes) {
      const n = Math.min(1024 * 1024, pos); pos -= n; read += n;
      const buf = Buffer.alloc(n); fs.readSync(fd, buf, 0, n, pos);
      const data = Buffer.concat([buf, carry]);
      let cut = 0;
      if (pos > 0) {
        const nl = data.indexOf(10);
        if (nl < 0) { carry = data.length > MAX_RECORD ? Buffer.alloc(0) : data; continue; }
        cut = nl + 1;
      }
      carry = Buffer.from(data.subarray(0, cut));
      const chunk = []; let ls = cut;
      while (ls < data.length) {
        let le = data.indexOf(10, ls); if (le < 0) le = data.length;
        if (le > ls && le - ls <= MAX_RECORD && !(firstChunk && dropTail && le === data.length)) {
          const line = data.subarray(ls, le);
          const head = line.subarray(0, 40).toString('latin1');
          if (!/^\{"type":"(?!user"|assistant")/.test(head)) { try { const e = convoEntry(JSON.parse(line.toString('utf8'))); if (e) { e.off = pos + ls; chunk.push(e); } } catch {} }
        }
        ls = le + 1;
      }
      firstChunk = false;
      entries = chunk.concat(entries); startOff = pos + cut;
      const starts = entries.filter(mine ? (e) => e.kind === 'you' : isStart);
      if (starts.length > want) { const keep = starts[starts.length - want]; entries = entries.filter((e) => e.off >= keep.off); startOff = keep.off; break; }
    }
    if (pos > 0 && startOff >= end0) startOff = pos; // budget ran out inside one long record: continue below it
  } finally { fs.closeSync(fd); }
  const seen = new Set();
  entries = entries.filter((e) => { const k = `${e.kind}|${e.at}|${(e.text || e.label || '').slice(0, 80)}`; if (seen.has(k)) return false; seen.add(k); return true; });
  return { entries, cursor: startOff > 0 ? startOff : null, size: st.size, mtime: st.mtime.toISOString(), sid: path.basename(o.real, '.jsonl') };
}
// Merge transcript entries and the owner's desk messages by real instants (Date.parse, never string order).
// A desk message sits where it was delivered; one not delivered yet goes last and collects no replies.
function buildTurns(entries, msgs) {
  let last = 0;
  const ent = entries.map((e, i) => { let t = Date.parse(e.at); if (!Number.isFinite(t)) t = last; last = t; return { ...e, t, i }; });
  const dm = msgs.map((m, k) => ({ kind: 'you', source: 'desk', t: m.t, at: m.at, text: m.text, deskImages: m.images || [], id: m.id, deliveredAt: m.deliveredAt || null, i: ent.length + k }));
  const items = ent.concat(dm).sort((a, b) => (a.t === b.t ? a.i - b.i : (a.t < b.t ? -1 : 1)));
  const turns = []; let cur = null;
  for (const e of items) {
    if (e.kind === 'you') {
      cur = { at: e.at, you: e.text, source: e.source || 'session', images: e.images || 0, deskImages: e.deskImages || [], msgId: e.id || null, delivered: e.source === 'desk' ? Boolean(e.deliveredAt) : undefined, replies: [] };
      turns.push(cur);
      if (e.source === 'desk' && !e.deliveredAt) cur = null;
    } else if (e.kind === 'trigger') { if (cur && cur.source === 'desk' && !cur.replies.length) continue; cur = { at: e.at, trigger: e.label, replies: [] }; turns.push(cur); }
    else { if (!cur) { cur = { at: e.at, trigger: '更早的對話', replies: [] }; turns.push(cur); } cur.replies.push({ at: e.at, text: e.text }); }
  }
  return turns.filter((t) => t.you != null || t.replies.length);
}
// Markdown reply → one plain line for previews.
function plainSnippet(text, n) { return clip(String(text || '').split('\n').filter((l) => !/^\s*(\|?\s*:?-{2,}[-|:\s]*|```.*|~~~.*)$/.test(l)).join(' ').replace(/[#*`>|]/g, ' ').replace(/\s+/g, ' ').trim(), n); }
const convoSummaryCache = new Map();
function convoSummary(n) {
  const f = transcriptFor(n); if (!f) return null;
  let st; try { st = fs.statSync(f); } catch { return null; }
  const key = `${canon(projectsDir())}|${f}:${st.size}:${st.mtimeMs}`; const c = convoSummaryCache.get(n.id);
  if (c && c.key === key) return c.v;
  let v = { at: st.mtime.toISOString() };
  try {
    const rc = readConvo(f, { want: 1e9, maxBytes: 4 * 1024 * 1024 }); const entries = rc ? rc.entries : [];
    const lastYou = [...entries].reverse().find((e) => e.kind === 'you'); const lastReply = [...entries].reverse().find((e) => e.kind === 'reply');
    let youReply = null; // the last reply inside the turn she started: its answer to her
    for (let i = lastYou ? entries.lastIndexOf(lastYou) + 1 : entries.length; i < entries.length && entries[i].kind === 'reply'; i++) youReply = entries[i];
    v = { at: st.mtime.toISOString(), you: lastYou ? clip(lastYou.text, 160) : null, youAt: lastYou?.at || null, reply: lastReply ? plainSnippet(lastReply.text, 200) : null, replyAt: lastReply?.at || null, youReply: youReply ? plainSnippet(youReply.text, 200) : null, youReplyAt: youReply?.at || null };
  } catch {}
  convoSummaryCache.set(n.id, { key, v });
  return v;
}
// ---------- stale waiters ----------
// A session whose waiter is down never sees what should wake it within minutes: the owner's direct message, an answer
// to its own ask, an "@id!" or an owner log entry naming it. The server looks once a minute; an item still undelivered
// after staleWaiterMinutes (default 30; the owner's direct messages after staleMessageMinutes, default 5) flags that session on the org page, and ONE log entry per oldest item tells the
// staleWaiterNotify ids (default: the lead). The entry carries ids and ages only, never content. Report-only: the
// notified session decides whether to nudge.
const STALE_KIND = { message: 'owner 直接留言', answer: '提問的回覆', mention: '點名' };
let staleCache = { at: null, list: [] };
function staleWaiters() {
  const minutes = Math.max(5, Number(config().staleWaiterMinutes ?? 30));
  // The owner's direct messages wake a listening session within seconds, so one still undelivered after a few minutes
  // already means the session's wait is down.
  const msgMinutes = Math.max(3, Math.min(minutes, Number(config().staleMessageMinutes ?? 5)));
  const now = Date.now(); const at = (x) => Date.parse(x) || 0;
  const asks = Object.fromEntries(listJson('asks').map((a) => [a.id, a]));
  const answers = listJson('answers'); const messages = listJson('messages');
  const log = readAllLog().filter((e) => !e.imported); // newest first
  const live = listeners(); const out = []; const owner = OWNER(); const nodes = org().nodes;
  const naming = new Map(); const dotted = nodes.map((n) => String(n.id || '')).filter((id) => /\./.test(id)); // an id with a dot is not one word for namesIn
  for (const e of log) for (const [id, bang] of namesIn(e)) if (bang || e.from === owner) { if (!naming.has(id)) naming.set(id, []); naming.get(id).push(e); }
  for (const n of nodes) {
    const id = String(n.id || ''); if (!ID_RE.test(id) || n.line === 'root' || id === owner) continue;
    const got = deliveries(id); const due = []; const hush = n.agent === 'codex' && codexQuiet();
    for (const m of messages) if (m.to === id && !got[`msg:${m.id}`]) due.push({ kind: 'message', ref: m.id, at: m.at });
    for (const ans of answers) { const a = asks[ans.askId]; if (a && a.from === id && (got[ans.askId] || 0) < (ans.rev || 1)) due.push({ kind: 'answer', ref: a.id, at: ans.at }); }
    const since = got['mentions:since']; // never initialised here: a session that has never waited gets no mention alarms
    if (since) {
      const urgent = new RegExp(`@${escRe(id)}!`); const named = new RegExp(`@${escRe(id)}(?![A-Za-z0-9_-])`);
      for (const e of dotted.includes(id) ? log : naming.get(id) || []) {
        if (String(e.at) < since) break;
        if (e.from === id || got[`log:${e.id}`] || (hush && e.from !== owner)) continue;
        const t = String(e.text || '');
        if (urgent.test(t) || (e.from === owner && named.test(t))) due.push({ kind: 'mention', ref: e.id, at: e.at });
      }
    }
    if (!due.length) continue;
    due.sort((a, b) => String(a.at).localeCompare(String(b.at)));
    const codex = n.agent === 'codex'; const turn = codex && codexTurn((n.sessionIds || [])[0] || ''); const slack = turn?.running || (turn?.running === false && !turn.stopped && now - turn.at < 180000) ? 4 : 1; // in the middle of a turn, or just after it: it is told when it has been quiet for a minute
    const over = due.filter((d) => now - at(d.at) >= (d.kind === 'message' ? msgMinutes : minutes) * slack * 60000);
    if (!over.length) continue;
    out.push({ id, count: due.length, oldest: over[0], listening: live.has(id), ...(codex ? { codex, stopped: Boolean(turn?.stopped) } : {}) });
  }
  return out;
}
function alarmStaleWaiters() {
  let list; try { list = staleWaiters(); } catch (e) { console.error('[desk] stale-waiter check failed:', e.message); return; }
  staleCache = { at: nowIso(), list };
  const file = p('waiter-alarms.json'); const sent = readJson(file, {}) || {};
  const cfg = config().staleWaiterNotify;
  const targets = (Array.isArray(cfg) ? cfg : [LEAD()]).map(String).filter((x) => ID_RE.test(x));
  let changed = false;
  for (const s of list) {
    const key = `${s.id}:${s.oldest.ref}`; if (sent[key]) continue;
    sent[key] = nowIso(); changed = true;
    const to = targets.filter((t) => t !== s.id); if (!to.length) continue;
    const mins = Math.round((Date.now() - (Date.parse(s.oldest.at) || Date.now())) / 60000);
    const told = s.codex && (readJson(p('codex-notices.json'), {}) || {})[s.id]; const what = `${s.count} 件該叫醒它的還沒${s.codex ? '看' : '送到'}，最早一件是${STALE_KIND[s.oldest.kind]} ${s.oldest.ref}，已經 ${mins} 分鐘。`;
    const why = s.codex ? `它是 Codex，${s.stopped ? '上一輪是被人按 Esc 停掉的，要有人在它的視窗再打一句話，它才會繼續收' : told ? `desk 在 ${String(told.at).slice(11, 16)} 通知過它${told.lost ? '，但沒送成，會再送' : told.retry ? '，但不確定有沒有送到，會再送' : ''}` : openState()[s.id] ? '視窗開著，但還沒通知' : '視窗沒開著，打開後才會通知'}。` : s.listening ? '它的 desk wait 還在跑，卻沒有收走。' : '現在沒有它的 desk wait。';
    writeLog({ from: 'desk-watch', kind: 'note', topic: 'waiter', text: `${to.map((t) => `@${t}!`).join(' ')} ${labelOf(s.id)}［${s.id}］${s.codex ? '' : '的 desk wait 沒在收：'}有 ${what}${why}` });
  }
  for (const k of Object.keys(sent)) if (Date.now() - (Date.parse(sent[k]) || 0) > 7 * 86400000) { delete sent[k]; changed = true; }
  if (changed) writeJson(file, sent);
}
function cmdStale() {
  ensureHome();
  const list = staleWaiters();
  if (!list.length) { console.log('（每個 session 都有在收）'); return; }
  for (const s of list) console.log(`${s.id}\t${labelOf(s.id)}\t${s.count} 件沒送到\t最早：${STALE_KIND[s.oldest.kind]} ${s.oldest.ref}（${s.oldest.at}）\t${s.stopped ? 'Codex，上一輪被按停' : s.codex ? 'Codex，還沒看' : s.listening ? 'wait 在跑但沒收' : '沒有 wait'}`);
}
// Quiet-line alarm (config idleAlarm, off unless set): inside the daily window, when nobody in the lead's line (the
// lead and every session under it on the org chart, minus `ignore`) has written to the log — notes, board moves,
// asks — for `hours`, one "@id!" entry wakes each `notify` id (default: the lead), and again after every further
// `hours` of quiet. Quiet time before the window opens each day doesn't count.
// {"idleAlarm": {"lead": "lead", "hours": 3, "start": "06:00", "end": "23:00", "ignore": ["desk"], "notify": ["lead"]}}
function idleLine(now = new Date()) {
  const c = config().idleAlarm; if (!c || typeof c !== 'object') return { off: true };
  const lead = String(c.lead || LEAD()); const hours = Math.max(0.5, Number(c.hours ?? 3));
  const hm = (x, d) => { const m = /^(\d{1,2}):(\d{2})$/.exec(String(x ?? d)); return m ? Number(m[1]) * 60 + Number(m[2]) : null; };
  const startM = hm(c.start, '06:00'); const endM = hm(c.end, '23:00');
  if (startM == null || endM == null || endM <= startM) return { off: true, bad: true };
  const nowM = now.getHours() * 60 + now.getMinutes();
  const open = new Date(now); open.setHours(Math.floor(startM / 60), startM % 60, 0, 0);
  const nodes = org().nodes || []; const line = new Set([lead]); const queue = [lead];
  while (queue.length) { const id = queue.shift(); for (const n of nodes) if (n.parent === id && !line.has(n.id)) { line.add(n.id); queue.push(n.id); } }
  for (const x of (Array.isArray(c.ignore) ? c.ignore : [])) line.delete(String(x));
  let last = null; let lastAt = 0;
  for (const e of readAllLog()) { if (e.imported || !line.has(e.from)) continue; const t = Date.parse(e.at) || 0; if (t > lastAt) { lastAt = t; last = e; } }
  const quietSince = Math.max(lastAt, open.getTime());
  return { lead, hours, line: [...line], last, inWindow: nowM >= startM && nowM < endM, quietSince, quietMs: now.getTime() - quietSince, start: c.start || '06:00', end: c.end || '23:00', notify: c.notify };
}
function alarmIdleLine() {
  let s; try { s = idleLine(); } catch (e) { console.error('[desk] idle-line check failed:', e.message); return; }
  if (s.off || !s.inWindow || s.quietMs < s.hours * 3600000) return;
  const file = p('idle-alarms.json'); const st = readJson(file, {}) || {};
  const since = new Date(s.quietSince).toISOString();
  if (st.quietSince === since && Date.now() - (Date.parse(st.lastAt) || 0) < s.hours * 3600000) return;
  const to = (Array.isArray(s.notify) ? s.notify : [s.lead]).map(String).filter((x) => ID_RE.test(x)); if (!to.length) return;
  const h = Math.floor(s.quietMs / 3600000); const m = Math.floor((s.quietMs % 3600000) / 60000);
  const hhmm = (t) => new Date(t).toTimeString().slice(0, 5);
  const when = (t) => { const d = new Date(t); return d.toDateString() === new Date().toDateString() ? hhmm(t) : `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${hhmm(t)}`; };
  const lastTxt = s.last ? `最後一筆是 ${labelOf(s.last.from)}［${s.last.from}］${when(s.last.at)} 的${s.last.kind === 'board' ? '看板更新' : '日誌'}（${s.last.id}）` : '還沒有任何紀錄';
  const fromOpen = s.last && Date.parse(s.last.at) < s.quietSince ? `從 ${s.start} 到現在` : '';
  writeLog({ from: 'desk-watch', kind: 'note', topic: 'idle', text: `${to.map((t) => `@${t}!`).join(' ')} ${labelOf(s.lead)}［${s.lead}］這條線的看板和日誌${fromOpen}已經 ${h} 小時 ${m} 分沒有新紀錄；${lastTxt}。` });
  writeJson(file, { quietSince: since, lastAt: nowIso() });
}
// The hourly backup runs in the background, so a failure would go unseen (a crash can leave the backup repo with empty
// git objects, and every backup after that fails). Two failures in a row wake config.backup.notify (default desk), at most once a day.
function noteBackupResult(code, err) {
  const file = p('backup-alarms.json'); const st = readJson(file, {}) || {};
  if (code === 0) { if (st.failingSince) writeJson(file, {}); return; }
  const now = nowIso(); const failingSince = st.failingSince || now; const fails = (st.fails || 0) + 1;
  // A crashed node child ends its stderr with "Node.js vNN": report the error line, not that trailer.
  const lines = String(err || '').replace(/(gh[pousr]_|github_pat_)[A-Za-z0-9_]+/g, '<token>').replace(/(https?:\/\/)[^/@\s]+@/g, '$1<cred>@').split('\n').map((s) => s.trim()).filter((s) => s && !/^Node\.js v\d/.test(s));
  const errLine = lines.find((s) => /^(\w*Error\b|fatal:)|Command failed|permission denied/i.test(s));
  const status = (lines.find((s) => /^status: \d+/.test(s)) || '').replace(/,$/, '');
  const last = errLine ? `${status ? `${status} ` : ''}${errLine}` : (lines.pop() || '');
  let alarmedAt = st.alarmedAt || null;
  if (fails >= 2 && (!alarmedAt || Date.now() - Date.parse(alarmedAt) >= 24 * 3600000)) {
    const to = [String((config().backup || {}).notify || 'desk')].filter((x) => ID_RE.test(x));
    if (to.length) {
      writeLog({ from: 'desk-watch', kind: 'note', topic: 'backup', text: `${to.map((t) => `@${t}!`).join(' ')} desk 的自動備份從 ${failingSince.slice(5, 16).replace('T', ' ')} 起連續失敗 ${fails} 次（結束碼 ${code}）${last ? `，錯誤：${last.slice(0, 200)}` : ''}。請手動跑 desk backup 看完整錯誤。` });
      alarmedAt = now;
    }
  }
  writeJson(file, { failingSince, fails, lastCode: code, alarmedAt, lastError: last.slice(0, 500) });
}
function cmdIdle() {
  ensureHome();
  const s = idleLine();
  if (s.off) { console.log(s.bad ? 'idleAlarm 的 start／end 格式不對（要 HH:MM，而且 end 晚於 start）。' : '沒有開（config.json 沒有 idleAlarm）。'); return; }
  const mins = Math.round(s.quietMs / 60000);
  console.log(`${labelOf(s.lead)}［${s.lead}］這條線：${s.line.join(' ')}`);
  console.log(`最後一筆：${s.last ? `${s.last.at} ${s.last.from} ${s.last.kind} ${s.last.id}` : '（沒有）'}`);
  console.log(`${s.inWindow ? `在提醒時段（${s.start}–${s.end}）內，已經安靜 ${Math.floor(mins / 60)} 小時 ${mins % 60} 分；滿 ${s.hours} 小時會叫醒 ${(Array.isArray(s.notify) ? s.notify : [s.lead]).join('、')}` : `現在不在提醒時段（${s.start}–${s.end}）`}`);
}
let listenCache = { at: 0, set: new Set() };
function listeners() {
  if (Date.now() - listenCache.at < 5000) return listenCache.set;
  const set = new Set();
  try {
    for (const pid of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(pid)) continue;
      let cmd; try { cmd = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8'); } catch { continue; }
      if (!cmd.includes('desk.mjs')) continue;
      const a = cmd.split('\0');
      if (!a.includes('wait') || a.some((x) => x === '--ask' || x.startsWith('--ask=') || x === '--peek' || (x.startsWith('--peek=') && !/^--peek=(|false|0)$/.test(x)))) continue; // --ask waiters get no direct messages
      // Only waiters on this desk: compare their DESK_HOME (read in-process, never printed).
      let home = path.join(os.homedir(), '.local', 'share', 'desk');
      try { const env = fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').find((x) => x.startsWith('DESK_HOME=')); if (env) home = env.slice('DESK_HOME='.length); } catch { continue; }
      if (canon(home) !== canon(HOME)) continue;
      const val = (k) => { const i = a.indexOf(k); if (i > 0 && a[i + 1] && !a[i + 1].startsWith('--')) return a[i + 1]; const eq = a.find((x) => x.startsWith(k + '=')); return eq ? eq.slice(k.length + 1) : null; };
      const allMode = a.some((x) => x === '--all' || x.startsWith('--all='));
      if (allMode) { const as = val('--as'); if (as) set.add(as); } else { const s = val('--session'); if (s) set.add(s); }
    }
  } catch {}
  listenCache = { at: Date.now(), set }; return set;
}
// Report files mentioned in replies: only .md/.txt under configured readRoots ("/dir" or "/dir-prefix*").
// Report files mentioned in replies: only .md/.txt under configured readRoots ("/dir" or "/dir-prefix*"), never DESK_HOME.
function readReport(raw) {
  const roots = rootsFrom(config().readRoots); if (!roots.length) return null;
  const want = String(raw || ''); if (!path.isAbsolute(want)) return null;
  const pre = canon(want); if (!roots.some((r) => (r.prefix ? pre.startsWith(r.path) : pre.startsWith(r.path + path.sep)))) return null;
  const o = openContained(want, roots, { exts: ['.md', '.markdown', '.txt'], maxBytes: 2 * 1024 * 1024, deny: [canon(HOME)] });
  if (!o) return null; if (o.tooLarge) return { tooLarge: true };
  try { return { real: o.real, mtime: o.st.mtime.toISOString(), text: readFd(o.fd, o.st.size).toString('utf8') }; } finally { fs.closeSync(o.fd); }
}

// Which page files this server started with: a page that was opened with older ones loads itself again (app.js, atRest). Not looked up again later: while a new version is being put in place, a page would load halfway or find the server gone.
let pageFiles = '';
const pageVersion = () => (pageFiles ||= ['page.html', 'app.css', 'app.js'].map((f) => { try { return fs.statSync(path.join(APP_DIR, f)).mtimeMs; } catch { return 0; } }).join());
function stateForPage() {
  const asks = listJson('asks');
  const answers = Object.fromEntries(listJson('answers').map((a) => [a.askId, a]));
  const delivered = {}; const deliveredTo = {}; const got = new Map(); const gotOf = (r) => { if (!got.has(r)) got.set(r, deliveries(r)); return got.get(r); };
  for (const a of asks) {
    const ans = answers[a.id]; if (!ans) continue;
    const recips = [a.from, ...(a.notify || [])];
    deliveredTo[a.id] = recips.filter((r) => (gotOf(r)[a.id] || 0) >= (ans.rev || 1));
    if (deliveredTo[a.id].includes(a.from)) delivered[a.id] = true;
  }
  const lastDelivery = {};
  try {
    const lines = fs.readFileSync(p('events.jsonl'), 'utf8').trim().split('\n').slice(-2000);
    for (const l of lines) { try { const e = JSON.parse(l); if (e.type === 'delivered' && e.toAsker) lastDelivery[e.askId] = e.at; } catch {} }
  } catch {}
  const decisions = listJson('decisions').map(({ full, ...rest }) => ({ ...rest, hasFull: Boolean(full) }));
  const placed = new Set(org().nodes.map((n) => String(n.tmux || '').replace(/\s+/g, '')));
  const running = discoverSessions();
  const unplaced = running.filter((d) => !placed.has(d.tmux.replace(/\s+/g, '')));
  const { title, brand } = config();
  const ui = {
    title: (typeof title === 'string' && title.trim()) || '決策台',
    brand: (typeof brand === 'string' && brand.trim()) || 'desk',
  };
  const listening = [...listeners()];
  return { now: nowIso(), owner: OWNER(), ui, app: pageVersion(), listening, open: openState(), remotes: remotesOf(HOME).map((r) => ({ prefix: r.prefix, label: r.label, up: remoteStatus(r).up })), stale: staleCache.list, unplaced, running, seen: readSeen(), rules: Array.isArray(config().rules) ? config().rules.map(String) : [], groups: config().groups || null, groupFromTmux: config().groupFromTmux || null, org: { ...org(), nodes: org().nodes.map((n) => (remoteFor(n.id) ? { ...n, tmux: sideLabel(n) } : n)) }, asks, answers, delivered, deliveredTo, lastDelivery, board: listJson('board'), projects: listJson('projects'), decisions };
}
// Pasted images: server-named files under images/, raster types only (no SVG), checked by magic bytes.
const IMG_ID_RE = /^\d{8}-[0-9a-f]{12}\.(png|jpg|webp|gif)$/;
const IMG_TYPES = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' };
const IMG_MIME = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' };
const IMG_MAX = 10 * 1024 * 1024;
const MAX_IMAGES_PER_ANSWER = 6;
function imageMagicOk(ext, b) {
  if (ext === 'png') return b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  if (ext === 'jpg') return b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
  if (ext === 'gif') return b.length > 6 && /^GIF8[79]a$/.test(b.subarray(0, 6).toString('latin1'));
  if (ext === 'webp') return b.length > 12 && b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP';
  return false;
}
function readRaw(req, max) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > max) { reject(new Error('too_large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
// Images that no answer, message or question (with its older versions) refers to are removed after a day.
function sweepImages() {
  let names = []; try { names = fs.readdirSync(p('images')); } catch { return; }
  const keep = new Set(); for (const a of [...listJson('answers'), ...listJson('messages')]) for (const x of (a.images || [])) keep.add(x);
  for (const a of [...listJson('asks'), ...listJson('ask-versions')]) for (const x of (a.images || [])) keep.add(x.id);
  for (const n of names) {
    if (keep.has(n)) continue;
    try { if (Date.now() - fs.statSync(p('images', n)).mtimeMs > 24 * 3600 * 1000) fs.unlinkSync(p('images', n)); } catch {}
  }
}
function readBody(req, max = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > max) { reject(new Error('too_large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
function send(res, code, body, type = 'application/json; charset=utf-8', extra = {}) {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    'X-Frame-Options': 'DENY', ...extra });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}
function serve(args) {
  ensureHome();
  const PORT = Number(args.port || port());
  const TOKEN = token();
  REDACT_EXACT = [TOKEN];
  const ts = (config().tailscale || null);
  // Cookies ignore ports, so a login cookie on 127.0.0.1 or localhost would also go to every other local web service.
  // The desk keeps its login on its own name (default desk.localhost, which browsers resolve to this machine).
  const LOCAL = localName();
  const legacyHosts = new Set(['127.0.0.1', 'localhost'].filter((h) => h !== LOCAL).map((h) => `${h}:${PORT}`));
  const hostNames = [LOCAL, '127.0.0.1', 'localhost', ...(ts ? [ts.ip, ...(ts.names || [])] : [])];
  const allowedHosts = new Set(hostNames.map((h) => `${h}:${PORT}`));
  const allowedOrigins = new Set(hostNames.map((h) => `http://${h}:${PORT}`));
  const clients = new Set();
  let pending = null;
  let exportTimer = null;
  const scheduleExport = () => { const dir = config().exportDir; if (!dir || exportTimer) return; exportTimer = setTimeout(() => { exportTimer = null; try { exportMarkdown(dir); } catch (e) { console.error('[desk] export failed:', e.message); } }, 10000); };
  const notify = () => { scheduleExport(); if (pending) return; pending = setTimeout(() => { pending = null; for (const c of clients) { try { c.write('event: changed\ndata: 1\n\n'); } catch {} } }, 200); };
  // Only real content changes reach the page: temp files, locks and waiters' cursors are ignored (they changed every few seconds).
  const relevant = (name) => !name || !/(\.tmp|\.lock)$|^watch-/.test(String(name));
  for (const d of ['asks', 'answers', 'board', 'projects', 'decisions', 'deliveries', 'log', 'messages']) { try { fs.mkdirSync(p(d), { recursive: true }); fs.watch(p(d), (ev, name) => { if (relevant(name)) notify(); }); } catch {} }
  try { fs.watch(HOME, (ev, name) => { if (name === 'org.json' || name === 'events.jsonl') notify(); }); } catch {}
  setInterval(() => { for (const c of clients) { try { c.write(': ping\n\n'); } catch {} } }, 25000);
  const backupTick = () => {
    const b = config().backup; if (!b || !b.dir) return;
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), 'backup'], { stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, DESK_HOME: HOME } });
    let err = ''; child.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
    child.on('error', (e) => { err = String(e && e.message || e); });
    child.on('close', (code) => { try { noteBackupResult(code, err); } catch (e) { console.error('[desk] backup alarm failed:', e.message); } });
  };
  setTimeout(backupTick, 60000);
  setTimeout(sweepImages, 5000); setInterval(sweepImages, 3600 * 1000);
  setTimeout(alarmStaleWaiters, 15000); setInterval(alarmStaleWaiters, 60000);
  setInterval(() => { try { wakeCodex(); } catch (e) { console.error('[desk] codex notice failed:', e && e.message); } }, Math.max(1, Number(process.env.DESK_CODEX_SECONDS || 15)) * 1000);
  setTimeout(alarmIdleLine, 20000); setInterval(alarmIdleLine, 60000);
  setInterval(backupTick, Math.max(10, Number((config().backup || {}).everyMinutes || 60)) * 60000);

  const server = http.createServer(async (req, res) => {
    try {
      if (!allowedHosts.has(String(req.headers.host || ''))) return send(res, 421, { error: 'host' });
      const url = new URL(req.url, `http://${req.headers.host}`);
      if (legacyHosts.has(String(req.headers.host || ''))) {
        const clear = { 'Set-Cookie': 'desk_token=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0' };
        if (req.method !== 'GET') return send(res, 421, { error: 'host', message: `請改用 http://${LOCAL}:${PORT}/` }, 'application/json; charset=utf-8', clear);
        // A valid old cookie moves the owner over without logging in again; everything else just redirects.
        const target = url.pathname === '/' && safeEqual(cookieToken(req) || '', TOKEN) ? `/login?t=${TOKEN}` : req.url;
        return send(res, 303, '', 'text/plain', { ...clear, Location: `http://${LOCAL}:${PORT}${target}` });
      }
      if (req.method === 'GET' && url.pathname === '/pair') return send(res, 200, fs.readFileSync(path.join(APP_DIR, 'pair.html')), 'text/html; charset=utf-8');
      if (req.method === 'GET' && url.pathname === '/pair.js') return send(res, 200, fs.readFileSync(path.join(APP_DIR, 'pair.js')), 'text/javascript; charset=utf-8');
      if (req.method === 'POST' && url.pathname === '/api/pair') {
        if (!allowedOrigins.has(String(req.headers.origin || ''))) return send(res, 403, { error: 'origin' });
        const body = JSON.parse(await readBody(req, 1024));
        const code = String(body.code || '').replace(/\D/g, '');
        const pf = p('pair.json'); const pair = readJson(pf);
        if (!pair || Date.now() > pair.expires) { try { fs.unlinkSync(pf); } catch {} return send(res, 410, { error: 'expired', message: '配對碼過期了。請在電腦的終端機重新執行 desk pair。' }); }
        pair.tries = (pair.tries || 0) + 1;
        const ok = code.length === 6 && safeEqual(crypto.createHash('sha256').update(code).digest('hex'), pair.hash);
        if (!ok) {
          if (pair.tries >= 5) { try { fs.unlinkSync(pf); } catch {} logEvent({ type: 'pair-failed-locked' }); return send(res, 403, { error: 'locked', message: '錯太多次，這組配對碼作廢了。請重新執行 desk pair。' }); }
          writeJson(pf, pair); return send(res, 403, { error: 'wrong', message: `配對碼不對（還可以試 ${5 - pair.tries} 次）。` });
        }
        try { fs.unlinkSync(pf); } catch {}
        logEvent({ type: 'paired', via: String(req.headers.host || '') });
        return send(res, 200, { ok: true }, 'application/json; charset=utf-8', { 'Set-Cookie': `desk_token=${TOKEN}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000` });
      }
      if (req.method === 'GET' && url.pathname === '/app.css') return send(res, 200, fs.readFileSync(path.join(APP_DIR, 'app.css')), 'text/css; charset=utf-8');
      if (url.pathname === '/login') {
        const t = url.searchParams.get('t') || '';
        if (!safeEqual(t, TOKEN)) return send(res, 403, '登入連結不對。請在終端機重新執行 desk open。', 'text/plain; charset=utf-8');
        const next = url.searchParams.get('next'); const loc = '/' + (/^(home|talk|org|board|decisions|log)(\/[A-Za-z0-9_-]{1,40})?$/.test(next || '') ? '#' + next : '');
        return send(res, 303, '', 'text/plain', { Location: loc, 'Set-Cookie': `desk_token=${TOKEN}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000` });
      }
      const authed = safeEqual(cookieToken(req) || '', TOKEN);
      if (!authed) {
        if (req.method === 'GET' && url.pathname === '/') return send(res, 303, '', 'text/plain', { Location: '/pair' });
        return send(res, 401, '請在電腦的終端機執行 desk open（同一台電腦）或 desk pair（手機）。', 'text/plain; charset=utf-8');
      }
      if (req.method === 'GET' && url.pathname === '/') return send(res, 200, fs.readFileSync(path.join(APP_DIR, 'page.html')), 'text/html; charset=utf-8');
      if (req.method === 'GET' && url.pathname === '/app.js') return send(res, 200, fs.readFileSync(path.join(APP_DIR, 'app.js')), 'text/javascript; charset=utf-8');
      if (req.method === 'GET' && url.pathname === '/app.css') return send(res, 200, fs.readFileSync(path.join(APP_DIR, 'app.css')), 'text/css; charset=utf-8');
      if (req.method === 'GET' && url.pathname === '/api/state') {
        const s = stateForPage(); // (a page from before 12-24 does not say which one it is: it shows no pictures and cannot load itself again)
        if (!url.searchParams.has('app')) s.asks = s.asks.map((a) => ((a.images || []).length ? { ...a, context: `（這題附了 ${a.images.length} 張圖。你開著的是舊版頁面，看不到；重新整理一次就會出現。）\n\n${a.context || ''}` } : a));
        return send(res, 200, s);
      }
      if (req.method === 'GET' && url.pathname.startsWith('/api/decision/')) {
        const id = decodeURIComponent(url.pathname.slice('/api/decision/'.length));
        if (!/^D-\d{2,4}$|^D-early$/.test(id)) return send(res, 400, { error: 'id' });
        const d = readJson(decisionFile(id)); return d ? send(res, 200, d) : send(res, 404, { error: 'not_found' });
      }
      if (req.method === 'GET' && url.pathname === '/api/log') {
        const sp = url.searchParams;
        const lim = Math.max(1, Math.min(200, Number(sp.get('limit') || 50)));
        const day = sp.get('day') || ''; if (day && !/^\d{4}-\d{2}-\d{2}$/.test(day)) return send(res, 400, { error: 'day' });
        return send(res, 200, queryLog({ q: sp.get('q') || '', from: sp.get('from') || '', day, before: sp.get('before') || '', limit: lim }));
      }
      if (req.method === 'GET' && url.pathname === '/api/stream') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Content-Type-Options': 'nosniff' });
        res.write('event: hello\ndata: 1\n\n'); clients.add(res); req.on('close', () => clients.delete(res)); return;
      }
      if (req.method === 'GET' && url.pathname === '/api/convos') {
        const lis = listeners(); const out = []; const mine = {};
        for (const m of listJson('messages')) { if (!m || !m.to || (mine[m.to] && String(mine[m.to].at) >= String(m.at))) continue; mine[m.to] = m; }
        for (const n of org().nodes) {
          if (n.line === 'root') continue; const v = convoSummary(n); const m = mine[n.id];
          const desk = m ? { at: m.at, text: clip(String(m.text || ''), 160), images: (m.images || []).length, delivered: Boolean(deliveries(n.id)[`msg:${m.id}`]) } : null;
          out.push({ id: n.id, listening: lis.has(n.id), ...(v || { none: true }), desk });
        }
        return send(res, 200, { convos: out });
      }
      if (req.method === 'GET' && url.pathname.startsWith('/api/convo/')) {
        const id = decodeURIComponent(url.pathname.slice('/api/convo/'.length)); checkId('id', id);
        const n = nodeById(id); if (!n) return send(res, 404, { error: 'not_found', message: '組織圖上沒有這個 session' });
        const got = deliveries(id);
        const msgs = listJson('messages').filter((m) => m.to === id).map((m) => {
          const d = got[`msg:${m.id}`]; const deliveredAt = typeof d === 'string' ? d : (d ? m.at : null);
          const t = deliveredAt ? Date.parse(deliveredAt) : NaN;
          return { ...m, deliveredAt, t: Number.isFinite(t) ? t : Number.MAX_SAFE_INTEGER }; // not delivered yet: newest page, after everything
        });
        const beforeRaw = url.searchParams.get('before'); const untilRaw = url.searchParams.get('until'); const sidWanted = url.searchParams.get('sid');
        const until = untilRaw == null || untilRaw === '' ? null : Number(untilRaw);
        const f = transcriptFor(n);
        const mine = url.searchParams.get('mine') === '1';
        const keep = (ts) => (mine ? ts.filter((t) => t.you != null) : ts); // "only ours": her turns and the replies to them
        const r = f ? readConvo(f, { before: beforeRaw == null ? null : Number(beforeRaw), ...(mine ? { want: 6, maxBytes: 12 * 1024 * 1024, mine: true } : {}) }) : null;
        if (sidWanted && (!r || r.sid !== sidWanted)) return send(res, 409, { error: 'changed', message: '這個 session 換了一份對話紀錄，重新讀取' });
        const inWin = (m, lower) => (lower == null || m.t >= lower) && (until == null || m.t < until);
        if (!r) return send(res, 200, { id, none: true, listening: listeners().has(id), turns: keep(buildTurns([], msgs.filter((m) => inWin(m, null)))), cursor: null, lower: null });
        // Pages share one boundary: this page owns messages in [lower, until); the next older page gets until = this lower.
        const firstT = r.entries.length ? Date.parse(r.entries[0].at) : NaN;
        const lower = r.cursor == null ? null : (Number.isFinite(firstT) ? firstT : (until == null ? Number.MAX_SAFE_INTEGER : until));
        return send(res, 200, { id, sid: r.sid, listening: listeners().has(id), turns: keep(buildTurns(r.entries, msgs.filter((m) => inWin(m, lower)))), cursor: r.cursor, lower, mtime: r.mtime });
      }
      if (req.method === 'GET' && url.pathname === '/api/file') {
        const r = readReport(url.searchParams.get('path'));
        if (!r) return send(res, 404, { error: 'not_found', message: '這個檔案不能在 desk 上開（只開設定過的資料夾裡的 .md / .txt）' });
        if (r.tooLarge) return send(res, 413, { error: 'too_large', message: '檔案太大（上限 2 MB）' });
        return send(res, 200, { path: r.real, mtime: r.mtime, text: redact(r.text) });
      }
      if (req.method === 'POST' && url.pathname === '/api/message') {
        if (!allowedOrigins.has(String(req.headers.origin || ''))) return send(res, 403, { error: 'origin' });
        if (!String(req.headers['content-type'] || '').startsWith('application/json')) return send(res, 415, { error: 'type' });
        const body = JSON.parse(await readBody(req));
        const to = String(body.to || ''); checkId('to', to);
        if (!nodeById(to)) return send(res, 404, { error: 'not_found', message: '組織圖上沒有這個 session' });
        const text = String(body.text || '').trim();
        try { check('訊息', text, LIMIT.messageText); } catch (e) { return send(res, 400, { error: 'too_long', message: e.message }); }
        const images = Array.isArray(body.images) ? Array.from(new Set(body.images.map(String))) : [];
        if (images.length > MAX_IMAGES_PER_ANSWER) return send(res, 400, { error: 'images', message: `一次最多 ${MAX_IMAGES_PER_ANSWER} 張圖` });
        for (const x of images) if (!IMG_ID_RE.test(x) || !fs.existsSync(p('images', x))) return send(res, 400, { error: 'images', message: '有一張圖找不到了，請重新貼上' });
        if (!text && !images.length) return send(res, 400, { error: 'empty', message: '寫幾個字，或貼一張圖' });
        const id = `m-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
        const m = { id, to, text, ...(images.length ? { images } : {}), at: nowIso(), by: OWNER() };
        writeJson(p('messages', `${id}.json`), m);
        logEvent({ type: 'message', id, to });
        writeLog({ from: OWNER(), kind: 'message', text: `對 ${labelOf(to)} 傳了一則話（內容只在對話頁）${images.length ? `，附圖 ${images.length} 張` : ''}` });
        return send(res, 200, { ok: true, id, listening: listeners().has(to) });
      }
      if (req.method === 'GET' && url.pathname.startsWith('/api/image/')) {
        const id = decodeURIComponent(url.pathname.slice('/api/image/'.length));
        if (!IMG_ID_RE.test(id)) return send(res, 404, { error: 'not_found' });
        const o = openContained(p('images', id), [{ prefix: false, path: canon(p('images')) }], { noFollow: true, maxBytes: IMG_MAX });
        if (!o || o.tooLarge) return send(res, 404, { error: 'not_found' });
        let buf; try { buf = readFd(o.fd, o.st.size); } finally { fs.closeSync(o.fd); }
        const ext = id.split('.').pop();
        if (!imageMagicOk(ext, buf)) return send(res, 404, { error: 'not_found' });
        return send(res, 200, buf, IMG_MIME[ext], { 'Cache-Control': 'private, max-age=2592000, immutable' }); // (a picture never changes: a phone fetches it once)
      }
      if (req.method === 'POST' && url.pathname === '/api/upload') {
        if (!allowedOrigins.has(String(req.headers.origin || ''))) return send(res, 403, { error: 'origin' });
        const ext = IMG_TYPES[String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase()];
        if (!ext) return send(res, 415, { error: 'type', message: '只能貼 PNG、JPG、WebP、GIF 圖片。' });
        if (Number(req.headers['content-length'] || 0) > IMG_MAX) return send(res, 413, { error: 'too_large', message: '圖片太大（上限 10 MB）。' }, 'application/json; charset=utf-8', { Connection: 'close' });
        let buf; try { buf = await readRaw(req, IMG_MAX); } catch { return send(res, 413, { error: 'too_large', message: '圖片太大（上限 10 MB）。' }); }
        if (!imageMagicOk(ext, buf)) return send(res, 400, { error: 'not_image', message: '這個檔案不是圖片。' });
        const id = `${nowIso().slice(0, 10).replace(/-/g, '')}-${crypto.randomBytes(6).toString('hex')}.${ext}`;
        fs.mkdirSync(p('images'), { recursive: true });
        fs.writeFileSync(p('images', id), buf, { mode: 0o600, flag: 'wx' });
        return send(res, 200, { ok: true, id });
      }
      if (req.method === 'POST' && url.pathname === '/api/answer') {
        if (!allowedOrigins.has(String(req.headers.origin || ''))) return send(res, 403, { error: 'origin' });
        if (!String(req.headers['content-type'] || '').startsWith('application/json')) return send(res, 415, { error: 'type' });
        const body = JSON.parse(await readBody(req));
        const askId = String(body.askId || ''); checkId('askId', askId);
        const ask = readJson(p('asks', `${askId}.json`));
        if (!ask) return send(res, 404, { error: 'not_found', message: '找不到這題' });
        if (ask.status !== 'open') return send(res, 409, { error: 'closed', message: ask.status === 'withdrawn' ? '這題已經撤回了，不用回答' : '這題已經處理完了' });
        const rev = askRev(ask); const saw = Number.isInteger(body.askRev) ? body.askRev : 0; // the version on the page when the button was pressed (a page loaded before this existed sends none)
        if (saw && saw !== rev) return send(res, 409, { error: 'changed', askRev: rev, message: '這題剛改過，還沒送出。看一下現在的內容，要照樣送出就再按一次。' });
        const first = saw && Number.isInteger(body.askFirst) && body.askFirst > 0 && body.askFirst < saw ? body.askFirst : 0; // an older version that had been on the owner's screen
        const choice = body.choice == null || body.choice === '' ? null : String(body.choice);
        if (choice && !ask.options.some((o) => o.key === choice)) return send(res, 400, { error: 'choice', message: '選項不存在' });
        const text = String(body.text || '').trim();
        try { check('回覆', text, LIMIT.answerText); } catch (e) { return send(res, 400, { error: 'too_long', message: e.message }); }
        const images = Array.isArray(body.images) ? Array.from(new Set(body.images.map(String))) : [];
        if (images.length > MAX_IMAGES_PER_ANSWER) return send(res, 400, { error: 'images', message: `一次最多 ${MAX_IMAGES_PER_ANSWER} 張圖` });
        for (const x of images) if (!IMG_ID_RE.test(x) || !fs.existsSync(p('images', x))) return send(res, 400, { error: 'images', message: '有一張圖找不到了，請重新貼上' });
        if (!choice && !text && !images.length) return send(res, 400, { error: 'empty', message: '請選一個選項，或寫幾個字' });
        const old = readJson(p('answers', `${askId}.json`));
        const ans = { askId, ...(saw ? { askRev: saw } : {}), ...(first ? { askFirst: first } : {}), choice, choiceLabel: choice ? ask.options.find((o) => o.key === choice).label : null, text, ...(images.length ? { images } : {}), at: nowIso(), by: OWNER(), rev: (old?.rev || 0) + 1 };
        writeJson(p('answers', `${askId}.json`), ans);
        logEvent({ type: 'answered', askId, rev: ans.rev, choice });
        writeLog({ from: OWNER(), kind: 'answer', text: `回覆（${askId}）${ask.title.replace(/@/g, '＠')}：${[ans.choiceLabel?.replace(/@/g, '＠'), ans.text, images.length ? `附圖 ${images.length} 張` : ''].filter(Boolean).join('｜')}${ans.rev > 1 ? `（第 ${ans.rev} 版）` : ''}${rev > 1 && saw ? `（看的是第 ${saw} 版題目）` : ''}` });
        return send(res, 200, { ok: true, rev: ans.rev, answer: ans });
      }
      return send(res, 404, { error: 'not_found' });
    } catch (e) {
      if (e instanceof UsageError) return send(res, 400, { error: 'bad_request', message: e.message });
      console.error('[desk] request failed:', e && e.message);
      return send(res, 500, { error: 'internal' });
    }
  });
  server.listen(PORT, '127.0.0.1', () => {
    const stopRemotes = startRemotes(HOME);
    server.once('close', () => { stopRemotes(); });
    console.log(`[desk] listening on http://127.0.0.1:${PORT}  (data: ${HOME})`);
    console.log('[desk] open it with: desk open');
  });
  if (ts && ts.ip) {
    const tsServer = http.createServer((req, res) => server.emit('request', req, res));
    const tryListen = () => {
      tsServer.once('error', (e) => { console.error(`[desk] Tailscale ${ts.ip}:${PORT} not available (${e.code}); retrying in 30 s`); setTimeout(tryListen, 30000); });
      tsServer.listen(PORT, ts.ip, () => console.log(`[desk] also on Tailscale: http://${ts.ip}:${PORT} and http://${(ts.names || [])[0] || ts.ip}:${PORT}  (phone: desk pair)`));
    };
    tryListen();
  }
}
function localName() { const v = String(config().localName || 'desk.localhost').toLowerCase(); return /^[a-z0-9-]{1,40}\.localhost$/.test(v) ? v : 'desk.localhost'; }
function cmdOpen(args) {
  ensureHome();
  const PORT = Number(args.port || port());
  const url = `http://${localName()}:${PORT}/login?t=${token()}`;
  // Hand the URL straight to the Windows browser; never print the token.
  const child = spawn('cmd.exe', ['/c', 'start', '""', url.replace(/&/g, '^&')], { stdio: 'ignore', detached: true });
  child.on('error', () => console.error('打不開 Windows 瀏覽器。請手動開 http://' + localName() + ':' + PORT + '/ ，登入連結在 desk 資料夾的 token 檔。'));
  child.unref();
  console.log(`已在瀏覽器開啟 http://${localName()}:${PORT}/（登入連結沒有印出來）`);
}

function cmdTailscale(args) {
  ensureHome();
  const sub = args._[1];
  const cfg = config();
  if (sub === 'off') { delete cfg.tailscale; writeJson(p('config.json'), cfg); console.log('Tailscale 關閉了。重新啟動服務後生效。'); return; }
  if (sub === 'on') {
    let self;
    try { self = JSON.parse(execFileSync('tailscale', ['status', '--self', '--json'], { encoding: 'utf8', timeout: 10000 })).Self; }
    catch { throw new UsageError('讀不到 tailscale status。這台 WSL 要先裝好並登入 Tailscale。'); }
    const ip = (self.TailscaleIPs || []).find((x) => /^\d+\.\d+\.\d+\.\d+$/.test(x));
    if (!ip) throw new UsageError('找不到 Tailscale 的 IPv4 位址');
    const names = [self.HostName, String(self.DNSName || '').replace(/\.$/, '')].filter(Boolean);
    cfg.tailscale = { ip, names }; writeJson(p('config.json'), cfg);
    console.log(`Tailscale 打開了：http://${ip}:${port()}（也可用 ${names.join('、')}）。重新啟動服務後生效；手機用 desk pair 配對。`);
    return;
  }
  console.log(JSON.stringify(cfg.tailscale || null));
}
function cmdPair() {
  ensureHome();
  const cfg = config();
  const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  writeJson(p('pair.json'), { hash: crypto.createHash('sha256').update(code).digest('hex'), expires: Date.now() + 5 * 60 * 1000, tries: 0 });
  const where = cfg.tailscale ? `http://${cfg.tailscale.ip}:${port()}/pair` : `http://127.0.0.1:${port()}/pair`;
  console.log(`配對碼：${code.slice(0, 3)} ${code.slice(3)}（5 分鐘內有效，只能用一次）`);
  console.log(`用手機打開 ${where}，輸入這組數字。`);
}

async function cmdWatch(args) {
  ensureHome();
  const as = String(args.as || ''); checkId('--as', as);
  const kinds = new Set(idList('--kinds', args.kinds || 'board,note,ask,answer,decision'));
  const notFrom = new Set(idList('--not-from', args['not-from'] || ''));
  const timeoutMs = args.timeout ? Number(args.timeout) * 1000 : 0;
  // --digest <minutes>: wake at once only for asks, answers, decisions, the owner's own entries and entries that name
  // @<as>; everything else (board moves, notes) is held and delivered together at most once per <minutes>.
  const digestMs = args.digest ? Math.max(1, Number(args.digest) || 30) * 60000 : 0;
  const urgent = (e) => ['ask', 'answer', 'decision'].includes(e.kind) || e.from === OWNER() || String(e.text || '').includes(`@${as}`);
  const due = (items) => !digestMs || items.some(urgent) || (items.length && Date.now() - Date.parse(items[0].at) >= digestMs);
  touchSeen(as);
  const curFile = p('deliveries', `watch-${as}.json`);
  const cursor = readJson(curFile, null);
  const fresh = () => {
    const all = readAllLog().filter((e) => !e.imported);
    if (!cursor) return { items: [], top: all[0] };
    const out = [];
    for (const e of all) {
      if (String(e.at) < cursor.at || (String(e.at) === cursor.at && String(e.id) <= cursor.id)) break;
      if (kinds.has(e.kind || 'note') && !notFrom.has(e.from)) out.push(e);
    }
    return { items: out.reverse(), top: all[0] };
  };
  const save = (top) => { if (!top) return; const cur = readJson(curFile, null); if (cur && cur.at === top.at && cur.id === top.id) return; writeJson(curFile, { at: top.at, id: top.id }); }; // write only on change
  const first = fresh();
  if (!cursor) { save(first.top); if (!timeoutMs && args.init) { console.log('（已設定起點）'); return 0; } }
  const show = (r) => {
    for (const e of r.items) console.log(`[desk] ${e.at.slice(5, 16).replace('T', ' ')} ${e.from} ${KINDNAME[e.kind || 'note'] || e.kind}${e.topic ? ` ${e.topic}` : ''}：${String(e.text).split('\n').slice(0, 3).join(' / ').slice(0, 300)}`);
    save(r.top);
  };
  if (cursor && first.items.length && due(first.items)) { show(first); return 0; }
  const deadline = timeoutMs ? Date.now() + timeoutMs : Infinity;
  return await new Promise((resolve) => {
    let done = false; let watcher = null; let timer = null;
    const finish = (code) => { if (done) return; done = true; try { watcher?.close(); } catch {} clearInterval(timer); resolve(code); };
    const poke = () => {
      if (done) return;
      const c2 = readJson(curFile, null);
      const all = readAllLog().filter((e) => !e.imported);
      const items = [];
      for (const e of all) {
        if (c2 && (String(e.at) < c2.at || (String(e.at) === c2.at && String(e.id) <= c2.id))) break;
        if (kinds.has(e.kind || 'note') && !notFrom.has(e.from)) items.push(e);
      }
      items.reverse();
      if (items.length && due(items)) { show({ items, top: all[0] }); finish(0); }
      else { if (!items.length && all[0]) save(all[0]); if (Date.now() > deadline) finish(3); }
    };
    try { watcher = fs.watch(p('log'), () => setTimeout(poke, 200)); } catch {}
    timer = setInterval(poke, 3000);
  });
}
const KINDNAME = { note: '日誌', ask: '提問', answer: 'owner 的回覆', board: '看板', decision: '決定' };

function exportMarkdown(outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  const stamp = nowIso();
  const head = (what) => `<!-- 由 desk 自動產生（${stamp}）。只供閱讀；要寫請用 desk ${what}。不要直接改這個檔。 -->\n\n`;
  // board
  const cards = listJson('board').sort((a, b) => String(a.owner).localeCompare(String(b.owner)) || String(b.updatedAt).localeCompare(String(a.updatedAt)));
  const esc = (x) => String(x || '').replace(/\|/g, '／').replace(/\n/g, ' ');
  let b = head('board set') + '# 看板（desk）\n\n| 卡片 | 負責 | 狀態 | 現在 | 下一步 | 等 | 更新 |\n|---|---|---|---|---|---|---|\n';
  for (const c of cards) b += `| ${esc(c.title)} | ${esc(c.owner)} | ${esc(c.status)} | ${esc(c.now)} | ${esc(c.next)} | ${esc([c.waitingOn, ...(c.waitsOn || [])].filter(Boolean).join('、'))} | ${esc(String(c.updatedAt || '').slice(5, 16).replace('T', ' '))} |\n`;
  for (const pj of listJson('projects')) {
    b += `\n## 大項目：${esc(pj.title)}\n\n| 項目 | 狀態 | 現在 | 目標 | 負責 | 卡住 | 更新 |\n|---|---|---|---|---|---|---|\n`;
    const secTitle = Object.fromEntries((pj.sections || []).map((x) => [x.id, x.title]));
    for (const r of pj.rows || []) b += `| ${r.section ? `${esc(secTitle[r.section] || r.section)}：` : ''}${esc(r.title)} | ${esc(r.status)} | ${esc(r.now)} | ${esc(r.target)} | ${esc((r.owner || []).join('、'))} | ${esc(r.blocker)} | ${esc(String(r.updatedAt || '').slice(5, 16).replace('T', ' '))} |\n`;
  }
  fs.writeFileSync(path.join(outDir, 'board.md'), b);
  // decisions
  const decs = listJson('decisions').sort((a, b2) => b2.num - a.num);
  let d = head('decide') + '# 決定紀錄（desk）\n\n';
  for (const x of decs) {
    d += `## ${x.id === 'D-early' ? '更早的決定' : x.id}${x.date ? `　${x.date}` : ''}　${x.fullTitle || x.title}${x.status === 'superseded' ? `（已被 ${x.supersededBy} 取代）` : ''}\n`;
    if (x.full) d += x.full.split('\n').slice(1).join('\n').trim() + '\n\n';
    else d += `- 原話：${x.words}\n${(x.points || []).map((pt) => `- ${pt}`).join('\n')}\n\n`;
  }
  fs.writeFileSync(path.join(outDir, 'decisions.md'), d);
  // log
  const log = readAllLog();
  let l = head('log') + '# 工作日誌（desk，最新在上）\n\n';
  for (const e of log) l += `- **${String(e.at).slice(0, 16).replace('T', ' ')} ${e.from}${e.kind && e.kind !== 'note' ? `（${KINDNAME[e.kind] || e.kind}）` : ''}${e.topic ? ` ${e.topic}` : ''}:** ${e.imported ? String(e.text).replace(/^\*\*[^*]*\*\*\s*/, '') : e.text}\n`;
  fs.writeFileSync(path.join(outDir, 'log.md'), l);
  return { board: cards.length, decisions: decs.length, log: log.length };
}
// SessionStart hook: register the session by project folder; fail-open, quiet outside configured projects.
function readHookInput() {
  if (process.stdin.isTTY) return Promise.resolve({});
  return new Promise((resolve) => {
    let buf = ''; const t = setTimeout(() => resolve({}), 400); t.unref();
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => { buf += c; if (buf.length > 65536) { clearTimeout(t); resolve({}); } });
    process.stdin.on('end', () => { clearTimeout(t); try { resolve(JSON.parse(buf)); } catch { resolve({}); } });
  });
}
// Stop hook: a session on the org chart that ends its turn with no `desk wait` running cannot get the owner's messages
// or answers until someone notices. Block that stop once and tell it to re-arm. Claude Code sets stop_hook_active on
// the retry, which always passes, so this never loops. Sessions listed in config stopCheckSkip are never blocked.
async function cmdStopCheck() {
  const input = await readHookInput();
  if (input.stop_hook_active) return;
  if (!fs.existsSync(p('org.json'))) return;
  const sid = String(input.session_id || process.env.CLAUDE_CODE_SESSION_ID || '');
  const norm = (x) => String(x || '').replace(/\s+/g, '');
  const nodes = org().nodes || [];
  let n = SID_RE.test(sid) ? nodes.find((x) => (x.sessionIds || []).includes(sid)) : null;
  if (!n && process.env.TMUX_PANE && !windowIsShared()) { const here = callerPaneLabel(); if (here) n = nodes.find((x) => x.agent !== 'codex' && x.tmux && norm(x.tmux) === norm(here)); }
  if (!n || n.line === 'root' || n.id === OWNER() || !ID_RE.test(String(n.id || ''))) return;
  const skip = config().stopCheckSkip; if (Array.isArray(skip) && skip.map(String).includes(n.id)) return;
  if (listeners().has(n.id)) return;
  writeAll(JSON.stringify({ decision: 'block', reason: `desk：你（${n.id}）的 desk wait 沒在跑，${OWNER()} 的留言和提問的回覆會卡在 desk 送不到。先用 run_in_background 掛 desk wait --session ${n.id}（不要加 &，也不要丟掉輸出），掛好再停。` }) + '\n');
}
async function cmdRegister(args) {
  const hook = Boolean(args.hook);
  const input = hook ? await readHookInput() : {};
  const cfg = config();
  const cwd = String(args.cwd || input.cwd || process.cwd());
  const proj = (cfg.projects || []).find((x) => x && x.match && cwd.includes(x.match));
  if (!proj) { if (!hook) console.log('這個資料夾不屬於任何已設定的專案，不登記。'); return; }
  let where = null;
  if (process.env.TMUX_PANE) {
    try { where = execFileSync('tmux', ['display-message', '-p', '-t', process.env.TMUX_PANE, '#S「#W」'], { encoding: 'utf8', timeout: 800 }).trim(); } catch {}
  }
  if (!where && args.where) where = String(args.where);
  const sid = String(input.session_id || process.env.CLAUDE_CODE_SESSION_ID || '').replace(/[^A-Za-z0-9-]/g, '').slice(0, 64);
  const norm = (x) => String(x || '').replace(/\s+/g, '');
  // In a split window the label names no single session: match and record by session id only.
  const shared = windowIsShared(); const whereKey = shared ? null : where;
  const result = withOrgLock(() => {
    const o = org();
    // Another machine's session is matched only among that machine's own entries, and a local one only among local ones.
    const side = (x) => remoteFor(x)?.name || ''; const near = o.nodes.filter((x) => side(x.id) === side(args.id || ''));
    let n = (args.id && o.nodes.find((x) => x.id === String(args.id))) || (whereKey && near.find((x) => x.agent !== 'codex' && norm(x.tmux) === norm(whereKey))) || (sid && near.find((x) => (x.sessionIds || []).includes(sid)));
    let created = false;
    if (!n) {
      const base = args.id ? String(args.id) : `s-${(sid || crypto.randomBytes(4).toString('hex')).slice(0, 6)}`;
      checkId('id', base);
      n = { id: base, name: '', unregistered: true };
      o.nodes.push(n); created = true;
    }
    n.group = proj.group;
    if (whereKey) { n.tmux = whereKey; for (const x of o.nodes) if (x !== n && x.agent === 'codex' && norm(x.tmux) === norm(whereKey)) delete x.tmux; } // the window is this session's now
    if (sid) n.sessionIds = Array.from(new Set([sid, ...(n.sessionIds || [])])).slice(0, 5);
    o.updatedAt = nowIso(); writeJson(p('org.json'), o);
    return { n, created };
  });
  touchSeen(result.n.id);
  if (result.created) logEvent({ type: 'registered', id: result.n.id, group: proj.group });
  // Messages count from here on, not from the first desk wait: something written in between would be missed.
  startPoint(result.n.id);
  const id = result.n.id;
  if (!result.n.name) console.log(`desk：這個 session 已登記為 ${id}（${proj.label || proj.group}），但還沒寫負責什麼。請跑：desk org node ${id} --name '<你負責什麼>' --now '<一行現況>'。`);
  else console.log(`desk：你在組織圖上是 ${id}（${result.n.name}）。`);
  try { const place = placeText(id); if (place) console.log(place); } catch {}
  console.log(`desk 規則：需要 ${OWNER()} 同意或決定的事，一律用 desk ask --from ${id} 問（附背景、選項和建議），接著在背景跑 desk wait --session ${id}，然後繼續做不受影響的工作。不要在聊天裡寫「你同意我才繼續」然後停下來等。她的回覆一到，wait 會叫醒你。她也可能在 desk 的「對話」頁直接對你說話，同樣經 desk wait 送到：當成她在你視窗裡打的字，直接在對話裡回答，她在頁面上看得到。別人在 desk 日誌寫「@${id}!」給你的急事（例如主控的核准）會立刻經 desk wait 送到；一般的「@${id}」每 20 分鐘彙整一次。你自己寫進度時不要 @ 別人，急事才用「@對方!」。所以要隨時掛著 desk wait --session <你的id>。說明：~/.claude/skills/multi-session-engineering/reference/desk.md`);
}

function cmdExport(args) {
  ensureHome();
  const out = String(args.out || config().exportDir || p('export'));
  const r = exportMarkdown(out);
  if (args.auto !== undefined) { const cfg = config(); if (args.auto === 'off') delete cfg.exportDir; else cfg.exportDir = out; writeJson(p('config.json'), cfg); }
  console.log(`exported to ${out}: board ${r.board} cards, decisions ${r.decisions}, log ${r.log} entries${config().exportDir ? '（服務會在資料變動後自動更新）' : ''}`);
}
function runBackup({ quiet = false } = {}) {
  const cfg = config();
  const dir = cfg.backup && cfg.backup.dir;
  if (!dir) throw new UsageError('還沒設定備份：desk backup --setup <git repo 資料夾>');
  const dst = path.join(dir, 'data');
  fs.mkdirSync(dst, { recursive: true });
  // Never copy secrets or machine-local settings.
  // Lock files come and go within milliseconds; copying one is pointless, and one that vanishes mid-copy made
  // rsync exit 24 and abort the whole backup (12-22 01:00 and 02:00). Exit 24 alone means "a file vanished": the
  // rest was copied, so carry on; the next run picks up whatever moved.
  try {
    execFileSync('rsync', ['-a', '--delete', '--exclude', 'token', '--exclude', 'pair.json', '--exclude', 'config.json', '--exclude', '*.tmp', '--exclude', '*.lock', '--exclude', 'locks/', '--exclude', 'export/', `${HOME}/`, `${dst}/`], { stdio: 'ignore' });
  } catch (e) { if (e.status !== 24) throw e; }
  const git = (...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8' });
  git('add', '-A');
  const staged = git('diff', '--cached', '--name-only').trim();
  if (!staged) { if (!quiet) console.log('備份：沒有變動'); return { changed: 0 }; }
  const n = staged.split('\n').length;
  git('-c', 'user.name=desk', '-c', 'user.email=desk@localhost', 'commit', '-q', '-m', `desk backup ${nowIso()} (${n} files)`);
  let pushed = true;
  try { execFileSync('git', ['-C', dir, 'push', '-q', 'origin', 'HEAD'], { stdio: 'ignore', timeout: 120000 }); } catch { pushed = false; }
  logEvent({ type: 'backup', files: n, pushed });
  if (!quiet) console.log(`備份：${n} 個檔案已 commit，${pushed ? '已推上 GitHub' : '推送失敗（下次會再推）'}`);
  return { changed: n, pushed };
}
function cmdBackup(args) {
  ensureHome();
  if (args.setup) {
    const dir = path.resolve(String(args.setup));
    execFileSync('git', ['-C', dir, 'rev-parse', '--is-inside-work-tree'], { stdio: 'ignore' });
    const cfg = config(); cfg.backup = { dir, everyMinutes: Number(args.every || 60) }; writeJson(p('config.json'), cfg);
    const readme = path.join(dir, 'README.md');
    if (!fs.existsSync(readme)) fs.writeFileSync(readme, '# desk 資料備份（私人）\n\n本機 desk 的資料備份：決定、看板、日誌、提問與回覆。desk 服務每小時自動 commit 並推送。\n\n- 這個 repo 必須保持私人。\n- 不含登入 token、配對碼與本機設定。\n- 還原：把 `data/` 複製回 DESK_HOME，再重新啟動 desk（token 會重新產生，之後用 desk open／desk pair 重新登入）。\n');
    console.log(`備份設定好了：${dir}（每 ${cfg.backup.everyMinutes} 分鐘）`);
  }
  runBackup();
}

function cmdFreeze(args) {
  const note = textArg(args, 'note') || '這份是歷史紀錄，不再更新。';
  for (const f of args._.slice(1)) {
    const s = fs.readFileSync(String(f), 'utf8');
    if (s.startsWith('<!-- desk-frozen')) { console.log(`already frozen: ${f}`); continue; }
    fs.writeFileSync(String(f), `<!-- desk-frozen ${nowIso()} -->\n> ${note}\n\n` + s);
    console.log(`frozen: ${f}`);
  }
}

// ---------- migration from the markdown files ----------
function stripMd(s) { return String(s).replace(/\*\*/g, '').replace(/`/g, '').replace(/\s+/g, ' ').trim(); }
function clip(s, n) { const a = [...s]; return a.length <= n ? s : a.slice(0, n - 1).join('') + '…'; }
function parseDecisions(md) {
  const lines = md.split('\n');
  const blocks = []; let cur = null;
  for (const line of lines) {
    if (/^## /.test(line)) { if (cur) blocks.push(cur); cur = { head: line.slice(3).trim(), body: [] }; }
    else if (cur) cur.body.push(line);
  }
  if (cur) blocks.push(cur);
  const out = [];
  for (const b of blocks) {
    let id, date = '', where = '', title = '';
    let m = /^D-(\d+)\s*\(([^)]*)\)\s*:\s*(.*)$/.exec(b.head);
    if (m) {
      id = `D-${m[1].padStart(2, '0')}`; const meta = m[2]; title = m[3];
      const comma = meta.indexOf(','); date = (comma > 0 ? meta.slice(0, comma) : meta).trim(); where = comma > 0 ? meta.slice(comma + 1).trim() : '';
    } else if ((m = /^D-(\d+)[\s　]+(\S+)[\s　]+(.*)$/.exec(b.head))) {
      id = `D-${m[1].padStart(2, '0')}`; date = m[2]; title = m[3];
    } else if (/^更早的決定/.test(b.head)) {
      id = 'D-early'; title = b.head; date = '2026-10 以前';
    } else continue;
    const body = b.body.join('\n').trim();
    // her words: the "Her words" / 原話 line plus its indented continuation lines
    let words = ''; let noWords = false;
    const bl = b.body;
    for (let i = 0; i < bl.length; i++) {
      const l = bl[i];
      if (/Her (?:words?|answer|choice)|原話/.test(l)) {
        const parts = [l.replace(/^[-*\s]*/, '').replace(/^(?:\*\*)?原話(?:（[^）]*）|\([^)]*\))?\s*[：:]\s*(?:\*\*)?\s*/, '').replace(/^Her (?:words?|answer|choice)[^:：]*[:：]\s*/, '')];
        for (let j = i + 1; j < bl.length; j++) {
          const n = bl[j];
          if (/^\s{2,}(?:[-*]|\d+\.)\s/.test(n) || /^\s{4,}\S/.test(n)) parts.push(n.trim().replace(/^[-*]\s*/, ''));
          else break;
        }
        words = parts.filter(Boolean).join('\n').replace(/\*\*/g, '').trim();
        break;
      }
    }
    if (!words) {
      const relayed = bl.find((l) => /內容[：:]|經.*轉述/.test(l));
      words = relayed ? '轉述，無原話（內容見全文）' : '原話不在這份紀錄裡（見全文）';
      noWords = true;
    }
    // points: top-level bullets that aren't her words / source lines
    const points = [];
    for (const l of bl) {
      if (!/^(?:[-*]|\d+\.)\s/.test(l)) continue;
      if (/Her (?:words?|answer|choice)|原話|出處|Source:|^\s*-\s*\*\*出處/.test(l)) continue;
      const t = stripMd(l.replace(/^(?:[-*]|\d+\.)\s*/, ''));
      if (!t || /^[:：]$/.test(t)) continue;
      points.push(clip(t, LIMIT.decisionPoint));
      if (points.length >= LIMIT.decisionPoints) break;
    }
    out.push({ id, num: id === 'D-early' ? 0 : Number(id.slice(2)), date, where, title: clip(stripMd(title), LIMIT.decisionTitle),
      fullTitle: stripMd(title), words: clip(words, LIMIT.decisionWords), noWords, points, full: `## ${b.head}\n${body}`, status: 'active', migrated: true });
  }
  // supersession hints
  const byId = Object.fromEntries(out.map((d) => [d.id, d]));
  const relations = [];
  for (const d of out) {
    const text = d.full;
    const re = /(?:取代|replaces?|supersedes?)\s*(D-\d+)/gi; let m;
    while ((m = re.exec(text))) {
      const target = `D-${m[1].slice(2).padStart(2, '0')}`;
      if (target === d.id || !byId[target]) continue;
      const after = text.slice(m.index + m[0].length, m.index + m[0].length + 6);
      const partial = /^\s*(裡|的|中|'s|\s*§|\s*in part|\s*for\b)/.test(after) || /部分/.test(text.slice(Math.max(0, m.index - 8), m.index));
      relations.push({ by: d.id, target, partial, how: 'by-says-replaces' });
    }
    const re2 = /(?:被|superseded by|Later superseded by|後來被)\s*(D-\d+)\s*(?:取代)?/gi;
    while ((m = re2.exec(text))) {
      const by = `D-${m[1].slice(2).padStart(2, '0')}`;
      if (by === d.id || !byId[by]) continue;
      relations.push({ by, target: d.id, partial: false, how: 'target-says-superseded' });
    }
  }
  // Auto-detection is only a hint: every relation found in the text is recorded as "partly changed".
  // Full supersession comes only from decision-overrides.json (confirmed by the lead).
  for (const r of relations) {
    const t = byId[r.target]; if (!t || byId[r.by].num <= t.num) continue;
    t.partlyBy = Array.from(new Set([...(t.partlyBy || []), r.by]));
  }
  return { decisions: out, relations };
}
function parseBoard(md) {
  const lines = md.split('\n');
  let section = ''; let header = null;
  const live = []; const skipped = { done: 0 };
  const doneRe = /^(已合併|完成|已完成|已關閉|關閉|已打標籤|取消|已取消|撤回|已撤回|上線|已上線|已部署|done|merged)/i;
  const STAMP = /^\s*(?:\d{2}-\d{2}\s+)?\d{1,2}:\d[\dx]\s*[：:]?\s*/;
  const firstSeg = (s) => stripMd(String(s || '').split('‖')[0]).replace(/^(?:\d{2}-\d{2}\s+)?\d{1,2}:\d[\dx]\s*/, '').replace(STAMP, '').trim();
  for (const line of lines) {
    if (/^## /.test(line)) { section = line.slice(3).trim(); header = null; continue; }
    if (!line.startsWith('| ')) continue;
    let cells = line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
    if (cells.every((c) => /^:?-{2,}:?$/.test(c) || c === '')) continue;
    if (/^(包|項目)$/.test(cells[0])) { header = cells.map((c) => c.replace(/\s/g, '')); continue; }
    if (!header) continue;
    if (/^已完成/.test(section) || /^機器和時段|安靜機/.test(section)) { skipped.done++; continue; }
    if (cells.length > header.length) cells = [...cells.slice(0, header.length - 1), cells.slice(header.length - 1).join('|')];
    const col = (names) => { for (const n of names) { const i = header.indexOf(n); if (i >= 0) return cells[i] || ''; } return ''; };
    const title = col(['包', '項目']);
    let status = stripMd(col(['狀態']));
    let owner = stripMd(col(['負責']));
    let update = col(['更新', '備註']);
    let next = col(['下一步']);
    let latest;
    if (!owner) {
      // 等產品的事：項目 | 狀態 | 備註（備註開頭寫「負責 X」，接著是最新進度）
      const note = stripMd(update);
      owner = note;
      latest = firstSeg(note.replace(/^負責[^。]*。\s*/, ''));
      next = '';
    } else {
      // 工作線：「下一步」欄其實是最新進度（新的在前，用 ‖ 分隔）；「更新」欄只有時間
      latest = firstSeg(next) || firstSeg(update);
      next = '';
    }
    if (doneRe.test(status)) { skipped.done++; continue; }
    const dm = /(\d{2})-(\d{2})\s+\d{1,2}:\d/.exec(stripMd(col(['更新', '備註', '狀態']))) || /(\d{2})-(\d{2})/.exec(stripMd(col(['更新', '備註', '狀態'])));
    const latestDate = dm ? `${dm[1]}-${dm[2]}` : '';
    live.push({ section, title: stripMd(title), owner, status, next, latest, latestDate });
  }
  return { live, skipped };
}
function guessOwner(s) {
  // Match the owner text from an old board row against the org chart (ids and tmux labels).
  const t = String(s);
  for (const n of org().nodes) {
    if (n.tmux) { const m = /「(.+?)」/.exec(n.tmux); if (m && t.includes(m[1])) return n.id; }
  }
  const ids = org().nodes.map((n) => n.id).filter(Boolean).map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  if (ids.length) {
    const m = new RegExp(`(?:^|[\\s（(：:，、/＋+])(${ids.join('|')})(?=$|[\\s）)：:，、/。（(＋+；;])`).exec(t);
    if (m) return m[1];
  }
  return (org().nodes.find((n) => n.lead) || {}).id || 'lead';
}
function parseCoordination(md) {
  const lines = md.split('\n');
  const out = [];
  const firstHeading = lines.findIndex((l) => /^## \d{4}-\d{2}-\d{2}/.test(l));
  const year = '2026';
  let cur = null;
  const push = () => { if (cur) { cur.text = cur.lines.join('\n').replace(/\s+$/, ''); delete cur.lines; if (cur.text) out.push(cur); } cur = null; };
  const pad = (n) => String(n).padStart(2, '0');
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (firstHeading < 0 || i < firstHeading) {
      const m = /^- \*\*(\d{2})-(\d{2}) (\d{1,2}):(\d{2}|\d[x])\s+([^:：*]+?)\s*[:：]/.exec(l) || /^- \*\*(\d{2})-(\d{2}) (\d{1,2}):(\d{2}|\d[x])\s+(\S+)/.exec(l);
      if (m) {
        push();
        const mm = m[4].replace('x', '0');
        cur = { at: `${year}-${m[1]}-${m[2]}T${pad(m[3])}:${mm}:00+08:00`, from: m[5].trim().split(/\s/)[0].slice(0, 20), kind: 'note', imported: true, lines: [l.replace(/^- /, '')] };
        continue;
      }
      if (cur && (l.startsWith(' ') || l.startsWith('\t'))) { cur.lines.push(l); continue; }
      if (cur && l.trim() === '') { cur.lines.push(''); continue; }
      if (cur && l.trim() !== '') { cur.lines.push(l); continue; }
      continue;
    }
    const h = /^## (\d{4})-(\d{2})-(\d{2})(?:\s+(\d{1,2}):(\d{2}))?\s*(.*)$/.exec(l);
    if (h) {
      push();
      const rest = h[6];
      const who = /^—\s*([^—]+?)\s*—/.exec(rest) || /^([A-Za-z0-9]{1,12})\s*[:：]/.exec(rest);
      cur = { at: `${h[1]}-${h[2]}-${h[3]}T${pad(h[4] || 0)}:${h[5] || '00'}:00+08:00`, from: who ? who[1].trim().slice(0, 20) : LEAD(), kind: 'note', imported: true, lines: [l.replace(/^## /, '')] };
      continue;
    }
    if (cur) cur.lines.push(l);
  }
  push();
  out.forEach((e, i) => { e.id = `c-${String(i).padStart(5, '0')}`; });
  return out;
}
function cmdMigrate(args) {
  ensureHome();
  const report = [];
  if (args.decisions) {
    const md = fs.readFileSync(String(args.decisions), 'utf8');
    fs.copyFileSync(String(args.decisions), p('archive', `decisions.${Date.now()}.md`));
    const { decisions, relations } = parseDecisions(md);
    const overrides = readJson(p('decision-overrides.json'), []) || [];
    const byId = Object.fromEntries(decisions.map((d) => [d.id, d]));
    for (const o of overrides) {
      const d = byId[o.id]; if (!d) { report.push(`  override for missing ${o.id}`); continue; }
      if (o.supersededBy) { d.status = 'superseded'; d.supersededBy = o.supersededBy; delete d.partlyBy; }
      if (o.partlyBy) d.partlyBy = o.partlyBy.length ? o.partlyBy : undefined;
    }
    let n = 0;
    for (const d of decisions) { if (!args.force && fs.existsSync(decisionFile(d.id))) continue; writeJson(decisionFile(d.id), d); n++; }
    report.push(`decisions: ${decisions.length} parsed, ${n} written`);
    const headings = (md.match(/^## D-\d+/gm) || []).map((h) => `D-${h.slice(5).padStart(2, '0')}`);
    const cards = fs.readdirSync(p('decisions')).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5)).filter((id) => id !== 'D-early');
    const onlyMd = headings.filter((h) => !cards.includes(h)); const onlyCards = cards.filter((c) => !headings.includes(c));
    const dupes = headings.filter((h, i) => headings.indexOf(h) !== i);
    report.push(`  re-sync: ${headings.length} '## D-xx' headings, ${cards.length} D-xx cards (+ D-early); only in decisions.md: ${onlyMd.join(' ') || '-'}; only as cards: ${onlyCards.join(' ') || '-'}; duplicate headings: ${dupes.join(' ') || '-'}`);
    report.push(`  without verbatim words: ${decisions.filter((d) => d.noWords).map((d) => d.id).join(' ') || '-'}`);
    report.push(`  superseded (auto): ${decisions.filter((d) => d.status === 'superseded').map((d) => `${d.id}→${d.supersededBy}`).join(' ') || '-'}`);
    report.push(`  partly changed (auto): ${decisions.filter((d) => d.partlyBy).map((d) => `${d.id}←${d.partlyBy.join('/')}`).join(' ') || '-'}`);
    report.push(`  relation hints: ${relations.length}`);
  }
  if (args.board) {
    const md = fs.readFileSync(String(args.board), 'utf8');
    fs.copyFileSync(String(args.board), p('archive', `board.${Date.now()}.md`));
    const { live: all, skipped } = parseBoard(md);
    const since = String(args.since || (() => { const d = new Date(Date.now() - 3 * 86400000); return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; })());
    const live = all.filter((r) => r.latestDate && r.latestDate >= since);
    const stale = all.length - live.length;
    let n = 0;
    for (const row of live) {
      const id = `m-${crypto.createHash('sha1').update(row.section + '\n' + row.title).digest('hex').slice(0, 8)}`;
      if (!args.force && fs.existsSync(p('board', `${id}.json`))) continue;
      const card = { id, owner: guessOwner(row.owner || row.status), ownerRaw: clip(row.owner || row.status, 60), title: clip(row.title, LIMIT.boardTitle),
        status: clip(row.status || '', LIMIT.boardStatus), now: clip(row.latest || '（舊看板沒寫）', LIMIT.boardNow), next: clip(row.next || '', LIMIT.boardNext),
        section: row.section, migrated: true, updatedAt: nowIso() };
      writeJson(p('board', `${id}.json`), card); n++;
    }
    report.push(`board: ${live.length} rows updated since ${since} kept (one card each, marked 待負責人改寫); ${stale} unfinished rows not touched since ${since} and ${skipped.done} finished rows left in the archive; ${n} written`);
  }
  if (args.coordination) {
    const md = fs.readFileSync(String(args.coordination), 'utf8');
    fs.copyFileSync(String(args.coordination), p('archive', `coordination.${Date.now()}.md`));
    const entries = parseCoordination(md);
    const file = p('log', 'imported-coordination.jsonl');
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, entries.map((e) => JSON.stringify(e)).join('\n') + '\n', { mode: 0o600 });
    fs.renameSync(tmp, file);
    const by = {}; for (const e of entries) by[e.from] = (by[e.from] || 0) + 1;
    const top = Object.entries(by).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([k, v]) => `${k} ${v}`).join(', ');
    report.push(`coordination: ${entries.length} entries imported (re-import replaces them); by author: ${top}; span ${entries.map((e) => e.at).sort()[0]} … ${entries.map((e) => e.at).sort().slice(-1)[0]}`);
  }
  logEvent({ type: 'migrated', report });
  console.log(report.join('\n'));
}

// ---------- main ----------
const HELP = `desk — 決策台（本機）
  desk serve [--port 7801]          啟動頁面（只綁 127.0.0.1）
  desk open                         在瀏覽器開頁面（不印 token）
  desk tailscale on|off             讓 Tailscale 網路裡的裝置也能連（重啟服務後生效）
  desk register [--hook] [--id …]   依專案資料夾登記這個 session（SessionStart hook 用；不屬於任何專案就不做事）
  desk pair                         產生 6 位數配對碼，給手機登入用（5 分鐘、一次）
  desk ask --from <id> --title … [--kind decide|act] [--approval] [--context … | --context-file f] [--image a.png,b.png]
           --option key=標籤[|說明] … [--recommend key] [--why …] [--notify id,id] [--id …]
  desk notify <askId> [--add id,id] [--remove id]   回覆也要送給誰
  desk wait --session <id> [--timeout 秒] [--peek]   等 owner 回覆你問的事（背景用）
  desk wait --ask <askId> [--session 你的 id]           只等這一題
  desk wait --all --as <主控 id>                       等任何回覆（主控記錄用）
  desk ask --update <askId> [--title …] [--context …] [--option …] [--recommend …] [--why …] [--image … | --image none] [--notify …]   owner 回覆前改內容
  desk withdraw <askId> --reason "…"   撤回（不用問了）
  desk close <askId> --outcome "…"
  desk list [--open] [--from id]
  desk board list | set <id> --owner id --title … --now … [--next …] [--waiting …] [--waits-on askId,…] [--status …] [--by 你的 id] | rm <id>
  desk project list | show <id> [--section 區] | set <id> --title … | section <id> <區> --title … [--owner id,id]   大項目進度表（分區，一個功能一列）
  desk project row <id> <列> [--title …] [--now …] [--target …] [--owner id,id] [--blocker …|--clear-blocker] [--status 完成|進行|等待] [--section 區] [--by 你的 id] | rm-row <id> <列>
  desk decide D-12 --title … --words … [--point …]×≤3 [--where …] [--supersedes D-x] [--partly-supersedes D-y]
  desk decision list | supersede D-x --by D-y [--partial] | reactivate D-x | note D-x --text …
  desk log --from <id> [--topic …] (--text … | --text-file f | --stdin)   寫一筆日誌（≤3000 字）
  desk log list [--from id] [--day 2026-11-17] [--q 字] [--limit 30]
  desk stale                        哪些 session 的 desk wait 沒在收（直接留言超過 5 分鐘、其他該叫醒它的事超過 30 分鐘沒送到）
  desk idle                         主控那條線多久沒有新的看板或日誌（config 的 idleAlarm；安靜太久會叫醒主控）
  desk stop-check --hook            Stop hook：組織圖上的 session 要停下來、卻沒掛 desk wait 時，擋一次叫它先掛好
  desk watch --as <id> [--kinds board,note,ask,answer,decision] [--not-from <id>] [--digest 分鐘] [--timeout 秒]   等別人更新看板／日誌（背景用；--digest 只讓提問、回覆、決定、owner 和 @<id> 立刻叫醒，其餘每隔幾分鐘一起送）
  desk export [--out 資料夾] [--auto on|off]   產生唯讀的 board.md／decisions.md／log.md
  desk freeze-md <檔案>… [--note …]   在舊檔最上面加「歷史紀錄，不再更新」
  desk backup [--setup <私人 git repo 資料夾>] [--every 分鐘]   備份到私人 GitHub repo（服務每小時自動跑）
  desk org show | node <id> [--now …] [--name …] [--tmux …] [--line engine|quality|product] [--parent id] [--lead] | load f.json
  desk migrate [--decisions decisions.md] [--board board.md] [--coordination coordination.md] [--force]
  資料夾：${HOME}`;
async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0];
  try {
    switch (cmd) {
      case 'agents': throw new UsageError("跨機通訊錄已併進 desk。找人：desk org tree；寫給對方：desk log --from <你的 id> --text '@對方的 id! 內容'；收訊息：desk wait --session <你的 id>");
      case 'serve': return serve(args);
      case 'open': return cmdOpen(args);
      case 'ask': return cmdAsk(args);
      case 'wait': process.exitCode = await cmdWait(args); return;
      case 'close': return withAsk(args._[1], () => cmdClose(args));
      case 'withdraw': return withAsk(args._[1], () => cmdWithdraw(args));
      case 'notify': return withAsk(args._[1], () => cmdNotify(args));
      case 'list': return cmdList(args);
      case 'board': return cmdBoard(args);
      case 'project': return cmdProject(args);
      case 'decide': return cmdDecide(args);
      case 'decision': return cmdDecision(args);
      case 'org': return cmdOrg(args);
      case 'log': return cmdLog(args);
      case 'stale': return cmdStale(args);
      case 'idle': return cmdIdle(args);
      case 'stop-check':
        try { let timer; await Promise.race([cmdStopCheck(), new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('timeout')), 2500); timer.unref(); })]); clearTimeout(timer); }
        catch {} // a hook must never break the session's stop
        process.exitCode = 0;
        return;
      case 'watch': process.exitCode = await cmdWatch(args); return;
      case 'export': return cmdExport(args);
      case 'freeze-md': return cmdFreeze(args);
      case 'backup': return cmdBackup(args);
      case 'register':
        try { let timer; await Promise.race([cmdRegister(args), new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('timeout')), 1500); timer.unref(); })]); clearTimeout(timer); }
        catch (e) { if (!args.hook) throw e; }
        if (args.hook) process.exitCode = 0;
        return;
      case 'tailscale': return cmdTailscale(args);
      case 'pair': return cmdPair(args);
      case 'migrate': return cmdMigrate(args);
      default: console.log(HELP); if (cmd && cmd !== 'help') process.exitCode = 2;
    }
  } catch (e) {
    if (e instanceof UsageError) { console.error(`desk: ${e.message}`); process.exitCode = 2; return; }
    throw e;
  }
}
main();
