#!/usr/bin/env python3
"""desk on another machine: sends one desk command to the main machine and prints its answer.

The main machine opens the link and decides what is allowed (remote-gateway.mjs). Nothing here can run anything else there.
Each request has its own id. If the link breaks, the same request is asked again, so nothing runs twice or gets lost,
and the answer is confirmed only after it was printed.
"""
import base64
import json
import os
import re
import socket
import subprocess
import sys
import time
import uuid

STATE = os.environ.get("DESK_REMOTE_DIR") or os.path.expanduser("~/.local/state/desk-remote")
SOCK = STATE + "/gw.sock"
QUIET = 45  # seconds without a heartbeat: treat the link as dead


class ReaderGone(Exception):
    """Whoever reads our output has gone away."""


def program():
    """The Claude session this command belongs to, as (pid, start time). A waiting command has nobody to tell once that is gone."""
    pid = os.getpid()
    for _ in range(15):
        try:
            with open("/proc/%d/stat" % pid) as f:
                st = f.read().rsplit(")", 1)[1].split()
        except (OSError, IndexError):
            return None
        if os.path.exists(os.path.expanduser("~/.claude/sessions/%d.json" % pid)):
            return pid, st[19]
        pid = int(st[1])
        if pid <= 1:
            return None
    return None


def still_there(who):
    try:
        with open("/proc/%d/stat" % who[0]) as f:
            return f.read().rsplit(")", 1)[1].split()[19] == who[1]
    except (OSError, IndexError):
        return False


def tmux_name():
    """The tmux session name; with several windows add the window name, with split panes nothing."""
    pane = os.environ.get("TMUX_PANE")
    if not pane:
        return ""
    try:
        r = subprocess.run(
            ["tmux", "-u", "display-message", "-p", "-t", pane, "#{session_windows}\t#{window_panes}\t#{session_name}\t#{window_name}"],
            capture_output=True, timeout=2, env={**os.environ, "LANG": "C.UTF-8", "LC_ALL": "C.UTF-8"})
        n, panes, session, window = r.stdout.decode("utf8", "replace").rstrip("\n").split("\t")
    except (OSError, ValueError, subprocess.SubprocessError):
        return ""
    return "" if panes != "1" else session if n == "1" else session + "." + window


def codex_thread():
    """The Codex conversation this command belongs to, for the desk to wake later. Not for sub-agents and `codex exec` workers."""
    t = "" if os.environ.get("CLAUDECODE") else os.environ.get("CODEX_THREAD_ID", "")
    if not re.fullmatch(r"[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}", t):
        return ""
    for off in (0, -86400, 86400):  # the id itself says which day the conversation began
        day = os.path.expanduser("~/.codex/sessions/") + time.strftime("%Y/%m/%d", time.localtime(int(t[:8] + t[9:13], 16) / 1000 + off))
        try:
            for f in os.listdir(day):
                if f.startswith("rollout-") and f.find(t) == 28:  # rollout-<date>T<time>-<conversation>
                    with open(os.path.join(day, f), encoding="utf8", errors="replace") as h:
                        return "" if re.search(r'"source":\s*(?:\{\s*"sub|"exec")', h.read(8192)) else t
        except OSError:
            pass
    return t


def inline_files(argv):
    """--context-file f and friends: the file is on this machine, so send its text."""
    out, i = [], 0
    while i < len(argv):
        m = re.match(r"--([a-z][a-z-]*)-file(?:=(.*))?$", argv[i], re.S)
        if not m:
            out.append(argv[i])
        else:
            name = m[2]
            if name is None:
                i += 1
                if i >= len(argv):
                    sys.exit("desk: --%s-file 後面要接檔名" % m[1])
                name = argv[i]
            try:
                with open(os.path.expanduser(name), encoding="utf8") as f:
                    text = f.read(262145)
            except (OSError, UnicodeDecodeError) as e:
                sys.exit("desk: 讀不到 %s（%s）" % (name, getattr(e, "strerror", None) or "不是文字檔"))
            if len(text) > 262144:
                sys.exit("desk: %s 太大" % name)
            out.append("--%s=%s" % (m[1], text.rstrip()))
        i += 1
    return out


def show(a):
    out = a.get("out") or ""
    if a.get("files"):
        d = STATE + "/images"
        os.makedirs(d, mode=0o700, exist_ok=True)
        for x in a["files"]:
            if re.fullmatch(r"\d{8}-[0-9a-f]{12}\.(png|jpg|webp|gif)", x["name"]):
                with open(os.path.join(d, x["name"]), "wb") as f:
                    f.write(base64.b64decode(x["b64"]))
                out = out.replace(a["images"] + x["name"], os.path.join(d, x["name"]))
    try:
        sys.stdout.buffer.write(out.encode("utf8", "replace"))
        sys.stdout.buffer.flush()
    except BrokenPipeError:
        os.dup2(os.open(os.devnull, os.O_WRONLY), 1)  # so that Python's own flush at exit stays quiet
        raise ReaderGone from None
    sys.stderr.write(a.get("err") or "")
    sys.stderr.flush()


def ask(line, rid, end, who):
    """One connection. Returns the answer, or None when the link broke first. `end`: when to give up (None = never)."""
    def limit(s):
        left = QUIET if end is None else end - time.monotonic()
        if left <= 0:
            raise TimeoutError
        s.settimeout(min(QUIET, left))

    with socket.socket(socket.AF_UNIX) as s:
        limit(s)
        s.connect(SOCK)
        s.sendall(line)
        buf = b""
        while True:
            limit(s)
            d = s.recv(1 << 16)
            if not d:
                return None
            buf += d
            while b"\n" in buf:
                one, buf = buf.split(b"\n", 1)
                a = json.loads(one)
                if "hb" in a:
                    if who and not still_there(who):
                        raise ReaderGone
                    continue
                if who and not still_there(who):
                    raise ReaderGone  # nobody would see it: leave it for the next wait
                gone = False
                try:
                    show(a)
                except ReaderGone:
                    if end is None:
                        raise  # a waiting command: not confirmed, so the message is handed over next time
                    gone = True
                try:
                    s.sendall(json.dumps({"ack": a.get("id") or rid}).encode() + b"\n")  # it can be an earlier answer nobody had confirmed
                    s.settimeout(1)
                    if not gone:
                        s.recv(1)
                except OSError:
                    pass
                return a


def main():
    argv = sys.argv[1:]
    if argv[:1] == ["agents"]:
        sys.exit("跨機通訊錄已併進 desk。找人：desk org tree；寫給對方：desk log --from <你的 id> --text '@對方的 id! 內容'；收訊息：desk wait --session <你的 id>")
    hook = "--hook" in argv
    waiting = argv[:1] == ["wait"]
    argv = inline_files(argv)
    stdin = None
    if "--stdin" in argv or hook:
        stdin = "" if sys.stdin.isatty() else sys.stdin.buffer.read(262145).decode("utf8", "replace")
        if len(stdin) > 262144:
            sys.exit("desk: 輸入太長")
        if hook:  # only what the desk needs; hook input can carry the last message
            try:
                h = json.loads(stdin)
                stdin = json.dumps({k: h[k] for k in ("session_id", "cwd", "stop_hook_active") if k in h})
            except (ValueError, TypeError):
                stdin = "{}"
    rid = str(uuid.uuid4())
    meta = {"sid": os.environ.get("CLAUDE_CODE_SESSION_ID", ""), "codex": codex_thread(), "cwd": os.getcwd(), "name": tmux_name() if argv[:1] == ["register"] else ""}
    line = json.dumps({"v": 1, "id": rid, "argv": argv, "stdin": stdin, "meta": meta}).encode() + b"\n"
    end = None if waiting else time.monotonic() + (4 if hook else 60)
    who = program() if waiting else None
    pause = 0.3
    while True:
        try:
            a = ask(line, rid, end, who)
            if a:
                return int(a.get("rc") or 0)
            pause = 0.3
        except ReaderGone:
            return 1
        except (OSError, ValueError):
            pass
        if who and not still_there(who):
            return 1
        if end is not None and time.monotonic() + pause > end:
            if argv[:1] == ["register"]:
                print("desk：現在連不上主機。恢復後先跑 desk register，再用 run_in_background 掛 desk wait。")
            elif not hook:
                print("desk: 連不上主機（那台可能沒開，或網路斷了）。沒有收到結果；稍後先用 desk log list 確認有沒有寫進去，再決定要不要重送。", file=sys.stderr)
            return 0 if hook else 1
        time.sleep(pause)
        pause = min(15 if waiting else 2, pause * 2)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        sys.exit(130)
