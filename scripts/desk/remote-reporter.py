"""Runs on the other machine for as long as the link is up (the main machine sends it over ssh; nothing is installed).

It prints which Claude Code and Codex sessions are open there and, for sessions the main machine asks about, the new part of their
conversation file, so the desk page can show them like local ones. It only reads.
"""
import base64
import glob
import hashlib
import json
import os
import re
import select
import time

HOME = os.path.expanduser("~")
SID = re.compile(r"[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}")
CODEX = re.compile(r"/(?:sessions/.*/rollout-|thread-writer-locks/)([^/]+)\.(?:jsonl|lock)$")
CHUNK = 384 * 1024


def say(o):
    data = (json.dumps(o) + "\n").encode()
    while data:
        data = data[os.write(1, data):]


def open_sessions():
    """A session counts as open while its process runs; the start time guards against a reused process number."""
    out = {}
    for f in glob.glob(HOME + "/.claude/sessions/*.json"):
        try:
            with open(f) as h:
                j = json.load(h)
            with open("/proc/%d/stat" % j["pid"]) as h:
                start = h.read().rsplit(")", 1)[1].split()[19]
            if start == str(j["procStart"]) and SID.fullmatch(j["sessionId"]):
                out[j["sessionId"]] = str(j.get("status") or "")
        except (OSError, ValueError, KeyError, IndexError, TypeError):
            pass
    for t in open_codex():
        out[t] = "codex"
    return out


metas = {}


def codex_meta(t):
    """(folder, is a sub-agent or a worker) from the first line of the conversation's file; the id itself says which day it began."""
    if t not in metas:
        for off in (0, -86400, 86400):
            day = time.strftime("%Y/%m/%d", time.localtime(int(t[:8] + t[9:13], 16) / 1000 + off))
            for f in glob.glob(HOME + "/.codex/sessions/" + day + "/rollout-*" + t + "*.jsonl"):
                if SID.search(os.path.basename(f))[0] != t:
                    continue
                with open(f, encoding="utf8", errors="replace") as h:
                    head = h.read(8192)
                cwd = re.search(r'"cwd":("(?:[^"\\]|\\.)*")', head)
                metas[t] = (json.loads(cwd[1]).lower() if cwd else "", bool(re.search(r'"source":\s*(?:\{\s*"sub|"exec")', head)))
                return metas[t]
        return "", False
    return metas[t]


def open_codex():
    """Conversations open in a window: a codex program on a terminal names it, or runs in the folder of one that Codex holds."""
    named, held, dirs = set(), set(), set()
    for p in filter(str.isdigit, os.listdir("/proc")):
        try:
            with open("/proc/%s/comm" % p) as h:
                if h.read().strip() != "codex":
                    continue
            with open("/proc/%s/stat" % p) as h:
                tty = int(h.read().rsplit(")", 1)[1].split()[4])
            if tty:
                dirs.add(os.readlink("/proc/%s/cwd" % p).lower())
                with open("/proc/%s/cmdline" % p, "rb") as h:
                    named.update(x for x in h.read().decode("utf8", "replace").split("\0")[1:] if SID.fullmatch(x))
            for fd in os.listdir("/proc/%s/fd" % p):
                try:
                    m = CODEX.search(os.readlink("/proc/%s/fd/%s" % (p, fd)))
                except OSError:
                    continue
                t = m and SID.search(m[1])
                if t:
                    held.add(t[0])
        except (OSError, ValueError, IndexError):
            pass
    for t in held:
        try:
            cwd, helper = codex_meta(t)
        except (OSError, ValueError):
            cwd, helper = "", False
        if not helper and (cwd in dirs if cwd else dirs):
            named.add(t)
    return named


def tail(h, n):
    """What the file looks like just before byte n; the main machine compares its copy the same way."""
    if not n:
        return ""
    k = min(1024, n)
    h.seek(n - k)
    return hashlib.sha256(h.read(k)).hexdigest()


def main():
    want, files, buf, last, said, more = {}, {}, b"", None, 0, False
    while True:
        if select.select([0], [], [], 0 if more else 3)[0]:
            d = os.read(0, 65536)
            if not d:
                return  # the link is gone
            buf += d
            while b"\n" in buf:
                line, buf = buf.split(b"\n", 1)
                want = {s: (int(v[0]), str(v[1])) for s, v in json.loads(line).items() if SID.fullmatch(s)}
        now = open_sessions()
        if now != last or time.monotonic() - said > 20:
            say({"open": now})
            last, said = now, time.monotonic()
        more = False
        for sid, (have, mark) in want.items():
            f = files.get(sid) or next(iter(glob.glob(HOME + "/.claude/projects/*/" + sid + ".jsonl")), None)
            if not f:
                continue
            files[sid] = f
            try:
                with open(f, "rb") as h:
                    size = os.fstat(h.fileno()).st_size
                    fresh = size < have or tail(h, have) != mark  # rewritten: start over
                    have = 0 if fresh else have
                    h.seek(have)
                    data = h.read(CHUNK)
                    mark = tail(h, have + len(data)) if data or fresh else mark
            except OSError:
                files.pop(sid)
                continue
            if data or fresh:
                say({"sid": sid, "at": have, "fresh": fresh, "data": base64.b64encode(data).decode()})
            want[sid] = (have + len(data), mark)
            more = more or want[sid][0] < size


main()
