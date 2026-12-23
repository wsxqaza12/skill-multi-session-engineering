#!/usr/bin/env node
// desk remote gateway: sessions on another machine use THIS machine's desk.
//
//   this machine  ── ssh (opened from here) ──►  other machine
//   in.sock       ◄── reverse unix socket ─────  gw.sock  ◄── `desk …` (remote-client.py)
//   status, convo ◄── what is open there, and the conversations of its desk sessions (remote-reporter.py)
//
// - The other machine gets no key, no shell and no file access here. A request is only "please run this desk command";
//   check() below decides, and the command runs as `node desk.mjs …` with rebuilt arguments, never through a shell.
// - Over there one can only speak and listen as ids with the configured prefix (e.g. "g-"), so ids never collide with
//   local sessions and nobody can post as, or take messages from, somebody else.
// - A request carries its own id. Its output goes to a file first and is deleted only after the client confirms it.
//   After a broken link the client asks again with the same id: nothing runs twice, nothing is lost.
//
// usage: remote-gateway.mjs run <name>        (settings: "remotes" in DESK_HOME/config.json)
//        remote-gateway.mjs install <name>    copy the client to the other machine (only its own files)
//        remote-gateway.mjs status <name>
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const APP = path.dirname(fileURLToPath(import.meta.url));
const SELF = fileURLToPath(import.meta.url);
const DESK = path.join(APP, 'desk.mjs');
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const REQ_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const IMG_RE = /\d{8}-[0-9a-f]{12}\.(?:png|jpg|webp|gif)/;
const MAX_REQUEST = 512 * 1024;
const MAX_OUTPUT = 4 * 1024 * 1024;
const MAX_IMAGES = 30 * 1024 * 1024;

export class Denied extends Error {}
const UNSURE = 'desk: 主機的連線程式中途重開，不確定這個指令有沒有執行。先用 desk log list 或 desk list 確認，再決定要不要重送。\n';
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };

// ---------- settings, and what the desk server and page need ----------
// config.json: "remotes": [{ "name": "lab", "prefix": "g-", "label": "…", "ssh": "user@host", "home": "/home/user" }]
const SKILL_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/; // a folder name under ~/.claude/skills
export function remotesOf(home) {
  const list = readJson(path.join(home, 'config.json'))?.remotes; if (!Array.isArray(list)) return [];
  return list.filter((r) => r && /^[a-z][a-z0-9-]{0,19}$/.test(r.name) && /^[a-z][a-z0-9]{0,7}-$/.test(r.prefix)
    && (!r.ssh || (/^[A-Za-z0-9_][A-Za-z0-9._@:-]*$/.test(r.ssh) && /^\/[A-Za-z0-9._/-]+$/.test(r.home))))
    .map((r) => ({ name: r.name, prefix: r.prefix, ssh: r.ssh, home: r.home, label: String(r.label || r.name).slice(0, 30), sync: (Array.isArray(r.sync) ? r.sync : []).filter((x) => SKILL_RE.test(x)), state: process.env.DESK_REMOTE_STATE || path.join(os.homedir(), '.local', 'state', 'desk-remote', r.name) }));
}
// { up, open: { session id: status } }; a gateway that stopped writing counts as down.
export function remoteStatus(remote) {
  const s = readJson(path.join(remote.state, 'status.json')) || {};
  return { up: s.up === true && Date.now() - Date.parse(s.at) < 45000, open: s.open || {} };
}
// Run one program over there (used to wake a Codex session). argv is quoted for the shell on that side.
export const runThere = (remote, argv) => spawn('ssh', ['-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=8', remote.ssh, `PATH="$HOME/.local/bin:$PATH"; export PATH; exec ${argv.map((x) => `'${String(x).replace(/'/g, `'\\''`)}'`).join(' ')}`], { stdio: ['ignore', 'pipe', 'pipe'] });
// The desk server keeps one gateway per remote running and takes them down with it.
export function startRemotes(home) {
  const kids = new Map(); let stopped = false;
  const tick = () => {
    for (const r of remotesOf(home)) {
      if (!r.ssh || kids.has(r.name)) continue;
      const c = spawn(process.execPath, [SELF, 'run', r.name, '--with-parent'], { env: { ...process.env, DESK_HOME: home }, stdio: 'ignore' });
      kids.set(r.name, c); const again = (ms) => setTimeout(() => { if (!stopped) kids.delete(r.name); }, ms).unref();
      c.once('error', () => again(30000)); c.once('exit', (code) => { console.error(`[desk] remote ${r.name} stopped (${code})`); again(code === 3 ? 60000 : 5000); });
    }
  };
  tick(); const t = setInterval(tick, 3000); t.unref();
  return () => { stopped = true; clearInterval(t); for (const c of kids.values()) c.kill('SIGTERM'); };
}

// ---------- what the other machine may do ----------
export const HELP = `desk（遠端）— 指令會送回主機執行，資料只有主機一份
  desk log --from <你的 id> [--topic …] (--text … | --text-file f | --stdin)      寫日誌；@id 通知、@id! 立刻叫醒
  desk log list [--from id] [--day 2026-12-23] [--q 字] [--limit 30]
  desk wait --session <你的 id>          等回覆和 @你的訊息（背景用；斷線會自己接回去）
  desk ask --from <你的 id> --title … (--context … | --context-file f) --option key=標籤[|說明] … [--recommend key] [--why …] [--kind decide|act] [--notify id,id]
  desk ask --update <askId> …｜desk withdraw <askId> --reason …｜desk close <askId> --outcome …｜desk notify <askId> [--add id] [--remove id]
  desk list [--open] [--from id]
  desk board list | set <卡片 id> --owner <你的 id> --title … --now … [--next …] [--waiting …] [--waits-on askId] [--status …] | rm <卡片 id>
  desk org tree | me <你的 id> | node <你的 id> --name … --now …
  desk project list | show <id>｜desk decision list
  desk register                          登記這個 session｜desk guide  完整說明`;

// The same reading of arguments as desk.mjs, kept in a Map; the command is rebuilt from it, so both sides agree.
export function parse(argv) {
  const pos = []; const opt = new Map();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { pos.push(a); continue; }
    const eq = a.indexOf('='); let k; let v;
    if (eq > 0) { k = a.slice(2, eq); v = a.slice(eq + 1); }
    else { k = a.slice(2); const nx = argv[i + 1]; if (nx === undefined || nx.startsWith('--')) v = true; else { v = nx; i++; } }
    opt.set(k, [...(opt.get(k) || []), v]);
  }
  return { pos, opt };
}
const rebuild = (pos, opt) => [...pos, ...[...opt].flatMap(([k, vs]) => vs.map((v) => (v === true ? `--${k}` : `--${k}=${v}`)))];

const plainText = (x) => String(x ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');

// req: { argv, stdin, meta: { sid, name, cwd } }; remote: { name, prefix, label }; home: DESK_HOME
// → { args, stdin, kind: 'wait'|'run', session } or { text } (answered here) — throws Denied otherwise.
export function check(req, remote, home) {
  const argv = req.argv;
  if (!Array.isArray(argv) || argv.length > 80 || !argv.every((x) => typeof x === 'string' && !x.includes('\0'))) throw new Denied('請求格式不對');
  const { pos, opt } = parse(argv); const [cmd, sub, id] = pos;
  // One line stays one line, so a title or a name cannot fake a message; a single argument also has to fit in a command line.
  for (const [k, vs] of opt) opt.set(k, vs.map((v) => (v === true ? v : k === 'text' || k === 'context' ? plainText(v) : v.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' '))));
  if ([...pos, ...[...opt.values()].flat()].some((x) => Buffer.byteLength(String(x)) > 100000)) throw new Denied('內容太長');
  const allow = (n, ...keys) => {
    if (pos.length > n) throw new Denied(`多了參數：${pos.slice(n).join(' ').slice(0, 80)}`);
    for (const k of opt.keys()) if (!keys.includes(k)) throw new Denied(`遠端不能用 --${k.slice(0, 40)}`);
  };
  const one = (k) => { const v = opt.get(k); if (!v) return undefined; if (v.length > 1) throw new Denied(`--${k} 只能給一次`); return v[0]; };
  const isMine = (x) => typeof x === 'string' && x.startsWith(remote.prefix) && x.length > remote.prefix.length && ID_RE.test(x);
  const mine = (x, what) => { if (!isMine(x)) throw new Denied(`${what} 只能用 ${remote.prefix} 開頭的 id（這台的 session）`); return x; };
  const myAsk = (x) => {
    if (typeof x !== 'string' || !ID_RE.test(x)) throw new Denied('題目 id 不對');
    const a = readJson(path.join(home, 'asks', `${x}.json`));
    if (!a) throw new Denied(`找不到 ${x}`);
    if (!isMine(a.from)) throw new Denied(`${x} 不是這台的 session 問的`);
  };
  const codex = REQ_RE.test(req.meta?.codex || '') ? req.meta.codex : null; // a Codex session: the desk notes which conversation to wake
  const run = (extra = {}) => ({ args: rebuild(pos, opt), stdin: null, kind: 'run', codex, ...extra });
  switch (cmd) {
    case undefined: case 'help': return { text: HELP };
    case 'guide': allow(1); return { text: fs.readFileSync(path.join(APP, '..', '..', 'reference', 'desk.md'), 'utf8') };
    case 'log':
      if (sub === 'list') { allow(2, 'from', 'day', 'q', 'limit'); return run(); }
      allow(1, 'from', 'topic', 'text', 'stdin'); mine(one('from'), '--from');
      return run({ stdin: one('stdin') === true ? plainText(req.stdin) : null });
    case 'wait': {
      allow(1, 'session', 'ask', 'timeout', 'peek');
      const ask = one('ask'); const session = one('session');
      if (ask !== undefined) myAsk(ask);
      if (ask === undefined || session !== undefined) mine(session, '--session');
      const t = one('timeout'); if (t !== undefined && !/^\d{1,7}$/.test(String(t))) throw new Denied('--timeout 要是秒數');
      return run({ kind: opt.has('peek') && t === undefined ? 'run' : 'wait', session: session || `w-${ask}` }); // the same name desk.mjs keeps its deliveries under
    }
    case 'ask':
      allow(1, 'from', 'title', 'kind', 'approval', 'context', 'option', 'recommend', 'why', 'notify', 'update');
      if (opt.has('update')) { myAsk(one('update')); if (opt.has('from')) mine(one('from'), '--from'); } else mine(one('from'), '--from');
      return run();
    case 'withdraw': allow(2, 'reason'); myAsk(sub); return run();
    case 'close': allow(2, 'outcome'); myAsk(sub); return run();
    case 'notify': allow(2, 'add', 'remove'); myAsk(sub); return run();
    case 'list': allow(1, 'open', 'from'); return run();
    case 'board': {
      if (sub === undefined || sub === 'list') { allow(2); return run(); }
      if (sub !== 'set' && sub !== 'rm') throw new Denied('desk board list | set | rm');
      allow(3, ...(sub === 'set' ? ['owner', 'title', 'now', 'next', 'waiting', 'waits-on', 'status', 'by', 'clear-waiting'] : []));
      if (typeof id !== 'string' || !ID_RE.test(id)) throw new Denied('卡片 id 不對');
      const old = readJson(path.join(home, 'board', `${id}.json`));
      if (old ? !isMine(old.owner) : sub === 'rm') throw new Denied(old ? `看板卡 ${id} 不是這台的` : `找不到看板卡 ${id}`);
      for (const k of ['owner', 'by']) if (opt.has(k)) mine(one(k), `--${k}`);
      return run();
    }
    case 'project': if (sub !== 'list' && sub !== 'show') throw new Denied('遠端只能看：desk project list | show <id>'); allow(3); return run();
    case 'decision': if (sub !== 'list') throw new Denied('遠端只能看：desk decision list'); allow(2); return run();
    case 'org':
      if (sub === 'tree') { allow(2); return run(); }
      if (sub === 'me') { allow(3); mine(id, 'id'); return run(); }
      if (sub === 'node') { allow(3, 'name', 'now'); mine(id, 'id'); if (typeof one('name') === 'string') opt.set('name', [one('name').replace(/[「」［］]/g, '').trim()]); return run(); }
      throw new Denied('遠端可以用：desk org tree | me <你的 id> | node <你的 id> --name … --now …');
    case 'register': case 'stop-check': {
      allow(1, 'hook');
      let input = {}; if (typeof req.stdin === 'string' && req.stdin.trim()) { try { input = JSON.parse(req.stdin) || {}; } catch { input = {}; } }
      const m = req.meta || {}; const sid = [input.session_id, m.sid].find((x) => REQ_RE.test(String(x || '')));
      if (cmd === 'stop-check') return { args: ['stop-check', '--hook'], stdin: JSON.stringify({ session_id: sid || '', stop_hook_active: input.stop_hook_active === true }), kind: 'run' };
      const name = String(m.name || '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029「」［］]/g, '').trim().slice(0, 24);
      const tail = /^[A-Za-z0-9][A-Za-z0-9_-]{0,23}$/.test(name) ? name : (sid || crypto.randomUUID()).slice(0, 6);
      const cwd = String(input.cwd || m.cwd || '').replace(/[\u0000-\u001f]/g, '').slice(0, 300);
      return { args: ['register', '--hook', `--id=${remote.prefix}${tail}`, ...(name ? [`--where=${remote.name}「${name}」`] : []), `--cwd=${remote.name}:${cwd}`],
        stdin: JSON.stringify({ session_id: sid || '' }), kind: 'run', register: true };
    }
    default: throw new Denied(`這條連線只能用 desk 指令，沒有「${String(cmd).slice(0, 40)}」。可以用的：desk help`);
  }
}

// ---------- running gateway ----------
function gateway(remote, home, state, tune) {
  const spool = path.join(state, 'spool'); const sock = path.join(state, 'in.sock'); const convos = path.join(state, 'convo');
  for (const d of [state, spool, convos]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  const f = (id, ext) => path.join(spool, `${id}.${ext}`);
  const note = (o) => {
    const file = path.join(state, 'gateway.log');
    try { if (fs.statSync(file).size > 2e6) fs.renameSync(file, `${file}.1`); } catch {}
    try { fs.appendFileSync(file, JSON.stringify({ at: new Date().toISOString(), ...o }) + '\n', { mode: 0o600 }); } catch {}
  };
  const env = { HOME: os.homedir(), PATH: process.env.PATH, LANG: process.env.LANG || 'C.UTF-8', DESK_HOME: home };
  const live = new Map(); // request id → { child, socks, timer, session }
  const offered = new Map(); // unread result → the connection it was just sent to
  const conns = new Set();
  // Records are replaced whole: after a crash there is the old one or the new one, never half of one.
  const put = (id, o) => { const t = f(id, 'tmp'); fs.writeFileSync(t, JSON.stringify(o), { mode: 0o600 }); fs.renameSync(t, f(id, 'json')); };
  const drop = (id) => { for (const e of ['out', 'err', 'json']) fs.rmSync(f(id, e), { force: true }); };
  const size = (file) => { try { return fs.statSync(file).size; } catch { return 0; } };

  function result(id) {
    const meta = readJson(f(id, 'json')); if (!meta || meta.rc === undefined) return null;
    const text = (e) => { let b; try { b = fs.readFileSync(f(id, e)); } catch { return ''; } return b.length > MAX_OUTPUT ? `${b.subarray(0, MAX_OUTPUT).toString('utf8')}\n（太長，只列前面）\n` : b.toString('utf8'); };
    let out = text('out'); const files = []; let total = 0; let left = 0;
    const dir = path.join(home, 'images') + path.sep;
    if (meta.kind === 'wait') for (const m of new Set(out.split(dir).slice(1).map((x) => IMG_RE.exec(x)).filter((x) => x && x.index === 0).map((x) => x[0]))) {
      try { const b = fs.readFileSync(dir + m); if (total + b.length > MAX_IMAGES) { left++; continue; } total += b.length; files.push({ name: m, b64: b.toString('base64') }); } catch {}
    }
    if (left) out += `（有 ${left} 張圖太大，沒有傳過來。請她重傳小一點的。）\n`;
    if (meta.register) {
      const doc = '說明：~/.claude/skills/multi-session-engineering/reference/desk.md';
      out = out.split(doc).join('說明：desk guide');
      if (out.trim()) out += `你在 ${remote.label} 這台。desk 指令會送回主機執行，斷線會自己接回去。兩台之間沒有 SendMessage 和 ListAgents，聯絡一律用 desk log 的 @id 和 @id!。檔案不共用：對方看不到這台的路徑，要給的內容寫進日誌，程式碼走 git。\n`;
    }
    return { id, rc: meta.rc, out, err: text('err') + (meta.unsure ? UNSURE : ''), images: dir, files };
  }
  // What clients have not read yet stays in memory, so there is a limit for all of them together. Whoever has been slowest is cut off; its result is kept and it asks again.
  const reply = (s, o) => {
    if (s.destroyed) return; const text = JSON.stringify(o) + '\n'; let held = 0; for (const c of conns) held += c.writableLength;
    if (held > 64e6 && text.length > 1e6) { s.destroy(); return; } // a large one waits for its turn, small ones always pass
    s.write(text);
  };
  const pass = (id, session) => { for (const x of live.values()) { const s = x.meta.kind === 'wait' && x.meta.session === session && [...x.socks].find((c) => !c.destroyed); if (s) { offer(id, s); return; } } };
  const finish = (id) => {
    const r = result(id); const l = live.get(id); live.delete(id); clearTimeout(l?.timer); const here = [...(l?.socks || [])].filter((s) => !s.destroyed); for (const s of here) { s.gave = id; reply(s, r); }
    if (!here.length && l?.meta.kind === 'wait' && size(f(id, 'out'))) pass(id, l.meta.session);
  };
  // An earlier result, given to another connection of that session, under its own id, which the client then confirms.
  const offer = (old, s) => { note({ ev: 'handed-over', from: old }); offered.set(old, s); s.once('close', () => { if (offered.get(old) === s) offered.delete(old); }); reply(s, result(old)); };

  // Results of this session's earlier waits that nobody confirmed (their client was killed), oldest first.
  const unread = (session) => fs.readdirSync(spool).filter((n) => n.endsWith('.json')).map((n) => { const id = n.slice(0, -5); return { id, m: readJson(f(id, 'json')) }; })
    .filter(({ id, m }) => m && m.kind === 'wait' && m.session === session && m.rc !== undefined && !live.has(id) && !offered.has(id) && size(f(id, 'out'))).sort((a, b) => a.m.done - b.m.done)[0]?.id;

  function start(id, plan) {
    const meta = { kind: plan.kind, session: plan.session, register: plan.register, cmd: plan.args.slice(0, 2).filter((x) => !x.startsWith('--')).join(' '), at: Date.now() };
    put(id, meta); // before anything runs: after a crash it is known that this one had been taken
    const fds = []; let child;
    try {
      for (const e of ['out', 'err']) fds.push(fs.openSync(f(id, e), 'w', 0o600));
      child = spawn(process.execPath, [DESK, ...plan.args], { cwd: os.homedir(), env: plan.codex ? { ...env, CODEX_THREAD_ID: plan.codex } : env, stdio: [plan.stdin === null ? 'ignore' : 'pipe', ...fds] });
    } catch (e) { drop(id); throw e; } finally { fds.forEach((x) => fs.closeSync(x)); }
    if (plan.stdin !== null) { child.stdin.on('error', () => {}); child.stdin.end(plan.stdin); }
    const l = { child, socks: new Set(), timer: null, meta }; live.set(id, l);
    const kill = plan.kind === 'run' ? setTimeout(() => child.kill('SIGKILL'), 60000) : null;
    let over = false;
    const end = (rc) => {
      if (over) return; over = true; clearTimeout(kill);
      try {
        // A waiter stopped here because its client went away, with nothing delivered: leave no trace, and let anyone who came back meanwhile ask again.
        if (l.stopped && !size(f(id, 'out'))) { live.delete(id); clearTimeout(l.timer); drop(id); for (const s of l.socks) s.destroy(); return; }
        put(id, { ...meta, rc: l.stopped ? 0 : rc, done: Date.now() });
        note({ ev: 'done', id, cmd: meta.cmd, session: meta.session, rc, ms: Date.now() - meta.at }); finish(id);
      } catch (e) { live.delete(id); note({ ev: 'error', why: String(e.message).slice(0, 200) }); for (const s of l.socks) s.destroy(); }
    };
    child.on('error', () => end(1)); child.on('exit', (code, sig) => end(code ?? (sig ? 1 : 0)));
  }
  function attach(id, s) {
    const l = live.get(id); if (!l) return; clearTimeout(l.timer); l.timer = null; l.socks.add(s);
    s.once('close', () => {
      l.socks.delete(s);
      if (l.socks.size || !live.has(id) || l.meta.kind !== 'wait') return;
      l.timer = setTimeout(() => { l.stopped = true; note({ ev: 'client-gone', id, session: l.meta.session }); l.child.kill('SIGTERM'); }, tune.graceMs);
    });
  }
  function handle(s, line) {
    let r; try { r = JSON.parse(line); } catch { r = null; }
    if (r && typeof r.ack === 'string' && REQ_RE.test(r.ack)) { if (!live.has(r.ack)) drop(r.ack); offered.delete(r.ack); s.end(); return; }
    if (s.used) { s.destroy(); return; } s.used = true; // one connection, one request
    if (!r || r.v !== 1 || typeof r.id !== 'string' || !REQ_RE.test(r.id)) { reply(s, { rc: 2, err: 'desk: 請求格式不對\n' }); s.end(); return; }
    if (live.has(r.id)) { attach(r.id, s); return; }
    const done = result(r.id); if (done) { s.gave = r.id; reply(s, done); return; }
    let plan;
    try { plan = check(r, remote, home); } catch (e) {
      if (!(e instanceof Denied)) throw e;
      note({ ev: 'denied', id: r.id, cmd: String(r.argv?.[0] ?? '').replace(/[^A-Za-z0-9-]/g, '').slice(0, 20) }); reply(s, { id: r.id, rc: 2, out: '', err: `desk: ${e.message}\n` }); return;
    }
    if (plan.text !== undefined) { reply(s, { id: r.id, rc: 0, out: plan.text.replace(/\n*$/, '\n'), err: '' }); return; }
    if (plan.kind === 'run' && readJson(f(r.id, 'json'))) { reply(s, { id: r.id, rc: 1, out: '', err: UNSURE }); return; } // taken before, and nobody saw how it ended
    if (live.size >= 80) { reply(s, { id: r.id, rc: 1, out: '', err: 'desk: 同時的請求太多，稍後再試\n' }); return; }
    const begin = () => {
      if (s.destroyed) return;
      try {
        const old = plan.kind === 'wait' && unread(plan.session);
        if (old) { offer(old, s); return; }
        if (live.has(r.id)) { attach(r.id, s); return; } // the same request came twice meanwhile
        start(r.id, plan); attach(r.id, s);
      } catch (e) { broken(s, e); }
    };
    // An older waiter of this session whose client is gone could take the next message unseen: end it first. What it already has is handed over.
    const left = plan.kind === 'wait' ? [...live.values()].filter((l) => l.meta.kind === 'wait' && l.meta.session === plan.session && !l.socks.size) : [];
    if (left.length) Promise.all(left.map((l) => new Promise((ok) => { l.child.once('close', ok); l.stopped = true; l.child.kill('SIGTERM'); }))).then(begin); else begin();
  }
  const broken = (s, e) => { note({ ev: 'error', why: String(e.message).slice(0, 200) }); reply(s, { rc: 1, err: 'desk: 主機處理失敗\n' }); s.end(); };

  // What a previous gateway left unfinished (it was killed). Runs only once it is certain that no other gateway is up.
  function recover() {
    const holder = (id) => fs.readdirSync('/proc').find((x) => { try { return /^\d+$/.test(x) && fs.readlinkSync(`/proc/${x}/fd/1`) === f(id, 'out'); } catch { return false; } });
    for (const n of fs.readdirSync(spool)) {
      const id = n.replace(/\.[a-z]+$/, '');
      if (!n.endsWith('.json')) { if (n.endsWith('.tmp') || !fs.existsSync(f(id, 'json'))) fs.rmSync(path.join(spool, n), { force: true }); continue; }
      const m = readJson(f(id, 'json')); if (!m) { drop(id); continue; }
      if (m.rc !== undefined) continue;
      for (let i = 0; i < 100; i++) { // let it end by itself; a waiter is told to
        const pid = holder(id); if (!pid) break;
        try { process.kill(Number(pid), i > 60 ? 'SIGKILL' : m.kind === 'wait' ? 'SIGTERM' : 0); } catch {} spawnSync('sleep', ['0.05']);
      }
      if (size(f(id, 'out'))) put(id, { ...m, rc: 0, done: Date.now() });
      else if (m.kind === 'wait') drop(id);
      else put(id, { ...m, rc: 1, done: Date.now(), unsure: true }); // it may have run: say so instead of running it twice
    }
  }
  const server = net.createServer((s) => {
    if (conns.size >= 120) { s.destroy(); return; }
    conns.add(s); let buf = ''; s.setEncoding('utf8');
    // A client that takes nothing for two heartbeats is dropped; one that takes a large answer slowly is not (the timer runs on what was really sent).
    s.setTimeout(2 * tune.heartbeatMs, () => s.destroy());
    setTimeout(() => { if (!s.used) s.destroy(); }, 30000).unref(); // connected and asked nothing
    const hb = setInterval(() => { if (!s.writableLength) s.write('{"hb":1}\n'); }, tune.heartbeatMs);
    s.on('error', () => {}); s.on('close', () => { conns.delete(s); clearInterval(hb); });
    s.on('data', (d) => {
      buf += d; if (buf.length > MAX_REQUEST) { reply(s, { rc: 2, err: 'desk: 內容太長\n' }); s.destroy(); return; }
      let i; while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); if (s.destroyed) return; try { handle(s, line); } catch (e) { broken(s, e); } }
    });
  });
  const housekeeping = setInterval(() => {
    for (const n of fs.readdirSync(spool)) {
      if (!n.endsWith('.json')) continue; const id = n.slice(0, -5); if (live.has(id)) continue;
      const m = readJson(f(id, 'json')); const age = Date.now() - (m?.done || m?.at || 0);
      if (!m || (m.kind !== 'wait' && age > 86400e3) || age > 14 * 86400e3) { drop(id); continue; }
      if (m.kind === 'wait' && m.rc !== undefined && age > tune.graceMs && size(f(id, 'out')) && !offered.has(id) && ![...conns].some((c) => c.gave === id)) pass(id, m.session);
      if (m.kind === 'wait' && m.rc !== undefined && !m.told && age > 6 * tune.houseMs && size(f(id, 'out'))) { // the desk counts it as delivered, so its own alarm stays quiet
        put(id, { ...m, told: true });
        const who = String(m.session); const to = (readJson(path.join(home, 'config.json'))?.staleWaiterNotify || []).filter((x) => ID_RE.test(x));
        if (to.length) spawn(process.execPath, [DESK, 'log', '--from=desk-watch', '--topic=waiter', `--text=${to.map((x) => `@${x}!`).join(' ')} ${remote.label} 的 ${who} 有一則訊息已經送到主機的暫存，但那台還沒收走（超過 30 分鐘）。它再掛一次 desk wait 就會收到。`], { env, stdio: 'ignore' }).on('error', () => {});
      }
    }
  }, tune.houseMs); housekeeping.unref();

  // ---------- the link ----------
  const st = { name: remote.name, pid: process.pid, up: false, since: null, tries: 0, lastError: '', open: {} };
  // The conversations of its desk sessions are copied here as they grow, for the desk page only.
  const convoFile = (sid) => path.join(convos, `${sid}.jsonl`); let asked = '';
  const tail = (file, n) => { if (!n) return ''; const k = Math.min(1024, n); const b = Buffer.alloc(k); const fd = fs.openSync(file, 'r'); try { fs.readSync(fd, b, 0, k, n - k); } finally { fs.closeSync(fd); } return crypto.createHash('sha256').update(b).digest('hex'); };
  let copied = null; const full = new Set(); // bytes of all copies together
  const room = (sid, more) => {
    if (copied === null) copied = fs.readdirSync(convos).reduce((n, x) => n + size(path.join(convos, x)), 0);
    if (size(convoFile(sid)) + more <= tune.convoMax && copied + more <= 3 * tune.convoMax) return true;
    if (!full.has(sid)) { full.add(sid); note({ ev: 'convo-too-big', sid }); } return false;
  };
  const mySids = () => (readJson(path.join(home, 'org.json'))?.nodes || []).filter((n) => String(n.id).startsWith(remote.prefix)).map((n) => (n.sessionIds || [])[0]).filter((x) => REQ_RE.test(x || ''));
  function want(again = false) {
    const sids = mySids(); const key = sids.join(); if (!st.up || (key === asked && !again)) return;
    asked = key; ssh.stdin.write(JSON.stringify(Object.fromEntries(sids.filter((s) => !full.has(s)).map((s) => { const n = size(convoFile(s)); return [s, [n, tail(convoFile(s), n)]]; }))) + '\n');
  }
  function report(m) {
    if (m.open && typeof m.open === 'object') { st.open = Object.fromEntries(Object.entries(m.open).filter(([s]) => REQ_RE.test(s)).map(([s, v]) => [s, String(v).slice(0, 20)])); save(); return; }
    if (!REQ_RE.test(m.sid || '') || !asked.includes(m.sid) || !Number.isInteger(m.at)) return;
    const file = convoFile(m.sid); const have = size(file); const data = Buffer.from(String(m.data), 'base64');
    if (full.has(m.sid)) return; if (!room(m.sid, data.length)) { want(true); return; }
    if (m.fresh) { copied += data.length - have; fs.writeFileSync(file, data, { mode: 0o600 }); }
    else if (m.at > have) want(true); // a part is missing: ask again from what is here
    else if (m.at + data.length > have) { copied += m.at + data.length - have; fs.appendFileSync(file, data.subarray(have - m.at), { mode: 0o600 }); }
  }
  setInterval(want, 3000).unref();
  // Skills listed in config `sync` are kept the same over there: this machine's copy wins. Whatever that replaces or removes there is kept under skills-old.
  let syncing = false; const sent = {};
  function syncSkills() {
    if (!st.up || syncing || !remote.sync.length) return;
    const todo = remote.sync.map((name) => ({ name, from: skillDir(name) })).filter((x) => x.from).map((x) => ({ ...x, mark: treeMark(x.from) })).filter((x) => sent[x.name] !== x.mark);
    const next = () => {
      const x = todo.shift(); if (!x || !st.up) { syncing = false; save(); return; }
      const old = `${remote.home}/.local/state/${tune.remoteDir}/skills-old/${x.name}/${new Date().toISOString().replace(/[^0-9]/g, '').slice(0, 14)}`;
      const c = spawn('rsync', ['-a', '--checksum', '--delete', '--exclude=.git', '--exclude=__pycache__', '--exclude=node_modules', '--backup', `--backup-dir=${old}`, '--timeout=30', '-e', 'ssh -T -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=8', `${x.from}/`, `${remote.ssh}:${remote.home}/.claude/skills/${x.name}/`], { stdio: ['ignore', 'ignore', 'pipe'], timeout: 120000 });
      let why = ''; let over = false; c.stderr.on('data', (d) => { why = (why + d).slice(-200); });
      const end = (ok) => { if (over) return; over = true; if (ok) sent[x.name] = x.mark; st.skills = { ...st.skills, [x.name]: { ok, at: new Date().toISOString(), ...(ok ? {} : { why: why.trim() }) } }; note({ ev: ok ? 'skill-synced' : 'skill-failed', skill: x.name, ...(ok ? {} : { why: why.trim() }) }); next(); };
      c.on('error', (e) => { why = e.message; end(false); }); c.on('close', (code) => end(code === 0));
    };
    if (todo.length) { syncing = true; next(); }
  }
  setInterval(syncSkills, tune.syncMs).unref();
  const save = () => { try { fs.writeFileSync(path.join(state, 'status.json'), JSON.stringify({ ...st, waits: [...live.values()].filter((l) => l.meta.kind === 'wait').map((l) => ({ session: l.meta.session, attached: l.socks.size > 0 })), at: new Date().toISOString() }), { mode: 0o600 }); } catch {} };
  setInterval(save, 10000).unref();
  let ssh = null; let stopping = false; let delay = 2000;
  function connect() {
    if (stopping || !remote.ssh) return;
    const rnd = crypto.randomBytes(5).toString('hex'); const dir = `${remote.home}/.local/state/${tune.remoteDir}`; const mineSock = `gw.${rnd}.sock`; st.tries++;
    const cmd = `umask 077; cd ${dir} && ln -sfn ${mineSock} next.${rnd} && mv -Tf next.${rnd} gw.sock && for s in gw.*.sock; do [ "$s" = ${mineSock} ] || rm -f -- "$s"; done; printf 'ready\\n'; exec python3 -I -c "$(printf 'f=open(0,"rb",0)\\nn=int(f.readline())\\nb=b""\\nwhile len(b)<n:\\n c=f.read(n-len(b))\\n if not c: raise SystemExit\\n b+=c\\nexec(b)')"`;
    ssh = spawn('ssh', ['-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=8', '-o', 'ServerAliveInterval=10', '-o', 'ServerAliveCountMax=3',
      '-o', 'ExitOnForwardFailure=yes', '-o', 'ClearAllForwardings=no', '-R', `${dir}/${mineSock}:${sock}`, remote.ssh, cmd], { stdio: ['pipe', 'pipe', 'pipe'] });
    let err = ''; let text = ''; asked = '';
    const code = fs.readFileSync(path.join(APP, 'remote-reporter.py')); ssh.stdin.write(`${code.length}\n`); ssh.stdin.write(code);
    ssh.stdin.on('error', () => {}); ssh.stderr.on('data', (d) => { err = (err + d).slice(-300); });
    ssh.stdout.setEncoding('utf8');
    ssh.stdout.on('data', (d) => {
      text += d; let i;
      while ((i = text.indexOf('\n')) >= 0) {
        const line = text.slice(0, i); text = text.slice(i + 1);
        if (!st.up) { if (line === 'ready') { st.up = true; st.since = new Date().toISOString(); st.lastError = ''; delay = 2000; note({ ev: 'link-up' }); save(); want(); syncSkills(); } continue; }
        try { report(JSON.parse(line)); } catch (e) { note({ ev: 'report-error', why: String(e.message).slice(0, 120) }); }
      }
      if (text.length > 2e6) ssh.kill('SIGTERM');
    });
    ssh.on('error', (e) => { err = e.message; });
    ssh.on('close', (code) => {
      if (st.up || !st.lastError) note({ ev: 'link-down', code, why: err.trim().slice(-200) });
      st.up = false; st.open = {}; st.since = new Date().toISOString(); st.lastError = err.trim().slice(-200) || `ssh ${code}`; save();
      if (!stopping) { setTimeout(connect, delay); delay = Math.min(30000, delay * 2); }
    });
  }
  process.on('uncaughtException', (e) => { note({ ev: 'crash', why: String(e.stack).slice(0, 600) }); console.error(e); process.exit(1); }); // the desk server starts it again
  const parent = process.ppid;
  const quit = () => { if (stopping) return; stopping = true; ssh?.kill('SIGTERM'); for (const l of live.values()) if (l.meta.kind === 'wait') { l.stopped = true; l.child.kill('SIGTERM'); } server.close(); setTimeout(() => process.exit(0), 700); };
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, quit);
  if (tune.withParent) setInterval(() => { if (process.ppid !== parent) quit(); }, 2000).unref();
  if (Buffer.byteLength(sock) > 100) { console.error(`desk remote ${remote.name}: 路徑太長，socket 開不了：${sock}`); process.exit(2); }
  server.on('error', (e) => { console.error(`desk remote ${remote.name}: ${e.message}`); process.exit(1); });
  const probe = net.createConnection(sock);
  probe.once('connect', () => { probe.destroy(); console.error(`desk remote ${remote.name}: 已經有一個在跑`); process.exit(3); });
  probe.once('error', () => { recover(); fs.rmSync(sock, { force: true }); process.umask(0o077); server.listen(sock, () => { fs.chmodSync(sock, 0o600); console.log(`desk remote ${remote.name}: 等待連線`); save(); connect(); }); });
}

// ---------- skills kept in step ----------
// Only a real skill folder: one that is empty or missing for a moment here must not empty the one over there.
function skillDir(name) { try { const d = fs.realpathSync(path.join(os.homedir(), '.claude', 'skills', name)); return fs.statSync(path.join(d, 'SKILL.md')).isFile() ? d : null; } catch { return null; } }
function treeMark(dir) {
  const h = crypto.createHash('sha256');
  const walk = (d, rel) => { for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) { if (['.git', '__pycache__', 'node_modules'].includes(e.name)) continue; const p = path.join(d, e.name); const r = `${rel}/${e.name}`; if (e.isDirectory()) walk(p, r); else { const s = fs.lstatSync(p); h.update(`${r}\0${s.size}\0${s.mtimeMs}\0${s.mode}\n`); } } };
  try { walk(dir, ''); } catch {} return h.digest('hex');
}

// ---------- command line ----------
function settings(name) {
  const home = process.env.DESK_HOME || path.join(os.homedir(), '.local', 'share', 'desk');
  const r = remotesOf(home).find((x) => x.name === name);
  if (!r) throw new Error(`config.json 的 remotes 沒有 ${name}，或 name、prefix、ssh、home 格式不對`);
  const e = process.env; const n = (k, d) => (Number(e[k]) > 0 ? Number(e[k]) : d);
  return { remote: r, home: fs.realpathSync(home), state: r.state,
    tune: { graceMs: n('DESK_REMOTE_GRACE_MS', 120000), syncMs: n('DESK_REMOTE_SYNC_MS', 60000), houseMs: n('DESK_REMOTE_HOUSE_MS', 300000), convoMax: n('DESK_REMOTE_CONVO_MAX', 2e9), heartbeatMs: n('DESK_REMOTE_HEARTBEAT_MS', 15000), remoteDir: /^[a-z0-9-]{1,40}$/.test(e.DESK_REMOTE_DIR_NAME || '') ? e.DESK_REMOTE_DIR_NAME : 'desk-remote', withParent: process.argv.includes('--with-parent') } };
}
function main() {
  const [, , cmd, name] = process.argv; const s = settings(String(name || ''));
  if (cmd === 'run') return gateway(s.remote, s.home, s.state, s.tune);
  if (cmd === 'status') { console.log(fs.readFileSync(path.join(s.state, 'status.json'), 'utf8')); return undefined; }
  if (cmd === 'install') {
    const put = (local, dest, mode) => {
      const r = spawnSync('ssh', ['-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=8', s.remote.ssh,
        `umask 077; mkdir -p ~/.local/bin ~/.local/state/${s.tune.remoteDir} ~/.local/share/desk-remote ~/.claude/skills && chmod 700 ~/.local/state/${s.tune.remoteDir} && t=${dest}.new.$$ && cat > "$t" && chmod ${mode} "$t" && { [ ! -e ${dest} ] || cmp -s "$t" ${dest} || cp -p ${dest} ${dest}.bak-$(date +%Y%m%d%H%M%S); } && mv -f "$t" ${dest} && sha256sum ${dest} | cut -c1-16`],
      { input: fs.readFileSync(path.join(APP, local)), encoding: 'utf8' });
      if (r.status !== 0) throw new Error(`${dest}：${(r.stderr || '').trim().slice(-200)}`);
      console.log(`${dest} ${r.stdout.trim()} (${crypto.createHash('sha256').update(fs.readFileSync(path.join(APP, local))).digest('hex').slice(0, 16)})`);
    };
    put('remote-client.py', '~/.local/bin/desk', '700'); put('remote-claude.json', '~/.local/share/desk-remote/claude.json', '600'); put('remote-claude.sh', '~/.local/bin/desk-claude', '700');
    return undefined;
  }
  throw new Error('remote-gateway.mjs run | install | status <name>');
}
if (process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === SELF) {
  try { main(); } catch (e) { console.error(`desk remote: ${e.message}`); process.exit(2); }
}
