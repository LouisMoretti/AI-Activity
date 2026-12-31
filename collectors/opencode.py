#!/usr/bin/env python3
"""AI Activity collector for OpenCode (see README.md, "Send OpenCode usage").

Run by the OpenCode plugin (collectors/opencode-plugin.js) when OpenCode
starts and whenever a session finishes a turn (or by hand, or from cron: it
is idempotent). It reads the assistant messages changed in OpenCode's local
database since the last accepted upload and posts one entry per message
with its token counts, provider and model. Only ids, provider, model, time
and counts are selected from the database: prompts, replies and tool output
are never read.

OpenCode 1 writes its messages to the `message` table, OpenCode 2 to
`session_message` in the same database, where it also copied the older ones
with their ids. Both are read, a message in both only from `message`.

Subagent sessions are sent as their root session, so a conversation with
subagents counts once (like Claude Code's subagents).

How far each database was sent is kept in ~/.cache/ai-activity/opencode.json,
per server and device key (a new one gets the whole history), as the
`time_updated` of the last message of the last batch the server accepted, for
each of the two tables. It
is saved after every accepted batch, never before, so nothing is lost while
the server is down: the next run sends the backlog with its original times.
Messages already accepted in that last millisecond are remembered too (id and
a fingerprint of what was sent), so a run with nothing new sends nothing and
does not even load the HTTP client. Delete that file to send everything again
(the server stores each message once).

After a failed upload, runs back off: for 30 seconds, doubling with each
failure in a row up to 15 minutes (or for the server's Retry-After, when
longer), they stop before reading the database, with a line on stderr and exit
code 1. The back-off is kept next to the offsets, so it is per server and key,
the first accepted batch clears it and deleting the file does too.
"""
import _thread
import contextlib
import errno
import hashlib
import json
import os
import signal
import sqlite3
import sys
import threading
import time
import urllib.parse

if os.name == "nt":
    import msvcrt
else:
    import fcntl

# Bump on every change to this file or to opencode-plugin.js, with COLLECTOR_VERSIONS in
# shared/collectors.ts: the server flags older copies as outdated.
VERSION = 5
COLLECTOR = {"name": "opencode", "version": VERSION}
SERVER = os.environ.get("AI_ACTIVITY_URL", "<server>")
KEY = os.environ.get("AI_ACTIVITY_KEY", "<device key>")
# os.path.join, not "~/.local/share": the offset is keyed by the database's
# path, which must use one separator on Windows.
HOME = os.path.expanduser("~")
DATA = os.environ.get("XDG_DATA_HOME") or os.path.join(HOME, ".local", "share")
DB = os.environ.get("OPENCODE_DB") or os.path.join(DATA, "opencode", "opencode.db")
CACHE = os.path.join(HOME, ".cache", "ai-activity")
BATCH = 400
V2 = "v2 "  # offsets key prefix: how far OpenCode 2's table was sent
SENT = "sent "  # offsets key prefix: the messages accepted in the offset's own millisecond
SENT_KEPT = 1000  # more than that in one millisecond: none kept, they are sent again
RETRY = "retry"  # offsets key: the back-off after failed uploads (see back_off)
RETRY_MIN = 30  # seconds after a first failure, doubled by each one in a row
RETRY_MAX = 900
RETRY_AFTER_MAX = 86400  # a longer Retry-After from the server counts as this

# Numeric fields only: the message's text lives in other tables, never read.
QUERY = """
SELECT id, session_id, time_updated,
       json_extract(data, '$.providerID'), json_extract(data, '$.modelID'),
       json_extract(data, '$.time.completed'), json_extract(data, '$.time.created'),
       json_extract(data, '$.tokens.input'), json_extract(data, '$.tokens.output'),
       json_extract(data, '$.tokens.reasoning'), json_extract(data, '$.tokens.cache.read'),
       json_extract(data, '$.tokens.cache.write'), json_extract(data, '$.tokens.total')
FROM message
WHERE time_updated >= ? AND json_extract(data, '$.role') = 'assistant'
ORDER BY time_updated
"""

# The same columns from OpenCode 2 (no total: reasoning is always apart from
# output). A compaction is a model call too; OpenCode 1 stored it as an
# assistant message. A fork starts with copies of its parent's messages under
# new ids: they are older than the fork, and were counted in the parent.
QUERY_V2 = """
SELECT m.id, m.session_id, m.time_updated,
       json_extract(m.data, '$.model.providerID'), json_extract(m.data, '$.model.id'),
       json_extract(m.data, '$.time.completed'), json_extract(m.data, '$.time.created'),
       json_extract(m.data, '$.tokens.input'), json_extract(m.data, '$.tokens.output'),
       json_extract(m.data, '$.tokens.reasoning'), json_extract(m.data, '$.tokens.cache.read'),
       json_extract(m.data, '$.tokens.cache.write'), NULL
FROM session_message m JOIN session_v2 s ON s.id = m.session_id
WHERE m.time_updated >= ? AND m.type IN ('assistant', 'compaction')
  AND (s.fork_session_id IS NULL OR m.time_created >= s.time_created)
"""
NOT_IN_V1 = "  AND NOT EXISTS (SELECT 1 FROM message v1 WHERE v1.id = m.id)\n"


def utc_offset(ts):
    """This machine's UTC offset at that time, in minutes (daylight saving included)."""
    return time.localtime(ts).tm_gmtoff // 60


def fingerprint(entry):
    """What was sent for a message, short: the same entry again has the same one."""
    return hashlib.sha256(json.dumps(entry, sort_keys=True).encode()).hexdigest()[:16]


def num(v):
    return v if isinstance(v, (int, float)) and v > 0 else 0


def tables(db):
    return {name for name, in db.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}


def roots(db, table):
    """Each session's root: a subagent's session points to its parent's."""
    parent = dict(db.execute("SELECT id, parent_id FROM %s" % table))
    known = {}  # session -> root, for walks that ended at a real root (not on a cycle)

    def root(s):
        start, path, seen = s, [], set()
        while s not in known and parent.get(s) and s not in seen:
            seen.add(s)
            path.append(s)
            s = parent[s]
        if s in known:
            s = known[s]
        elif s in seen:
            return s  # a cycle (OpenCode never writes one): the same answer as before, not remembered
        for node in path:
            known[node] = s
        known[start] = s
        return s
    return root


def read(since, v2=False):
    """Assistant messages with tokens changed since `since` (ms), oldest first, as (time_updated, entry).
    From OpenCode 1's tables, or OpenCode 2's: none where the database does not have them."""
    db = sqlite3.connect("file:%s?mode=ro" % urllib.parse.quote(DB), uri=True, timeout=30)
    try:
        found = tables(db)
        # session_message alone is not OpenCode 2: late 1.x versions have an unused one.
        if not ({"session_message", "session_v2"} if v2 else {"message", "session"}) <= found:
            return []
        query = QUERY
        if v2:
            query = QUERY_V2 + (NOT_IN_V1 if "message" in found else "") + "ORDER BY m.time_updated\n"
        root = roots(db, "session_v2" if v2 else "session")
        out = []
        for (mid, session, updated, provider, model, completed, created,
             inp, output, reasoning, cread, cwrite, total) in db.execute(query, (since,)):
            when = completed or created
            usage = {"input_tokens": num(inp), "output_tokens": num(output), "reasoning_tokens": num(reasoning),
                     "cache_read_tokens": num(cread), "cache_write_tokens": num(cwrite)}
            if not isinstance(when, (int, float)) or not any(usage.values()):
                continue
            if isinstance(total, (int, float)):
                usage["total_tokens"] = total
            ts = int(when // 1000)
            out.append((updated, {
                "message_id": mid,
                "session_id": root(session),
                "provider_id": provider,
                "model_id": model,
                "occurred_at": ts,
                "utc_offset_min": utc_offset(ts),
                "usage": usage,
            }))
        return out
    finally:
        db.close()


_opener = []


def opener():
    """The one opener of this run. Building it loads the system's CA bundle
    (about 35 ms of CPU, once per opener, even for plain http), so a run makes
    it once, not once per batch. Imported here: a run with nothing to send
    never pays for http.client and ssl (about 70 ms of CPU more)."""
    if not _opener:
        import urllib.request

        class NoRedirect(urllib.request.HTTPRedirectHandler):
            # Never redirect a device bearer key to a different destination.
            def redirect_request(self, *args, **kwargs):
                return None
        _opener.append(urllib.request.build_opener(NoRedirect))
    return _opener[0]


def post(body):
    import urllib.error
    import urllib.request

    req = urllib.request.Request(
        SERVER.rstrip("/") + "/api/ingest/opencode", data=json.dumps(dict(body, collector=COLLECTOR)).encode(),
        headers={"Authorization": "Bearer " + KEY, "Content-Type": "application/json"})
    try:
        raw = opener().open(req, timeout=60).read()
    except urllib.error.HTTPError as error:
        if error.code == 426:  # too old for this server: nothing is accepted until updated
            report_update(answer_of(error.read(1 << 16)))
        raise
    report_update(answer_of(raw))


def answer_of(raw):
    try:
        answer = json.loads(raw.decode("utf-8", "replace"))
    except ValueError:
        return {}
    return answer if isinstance(answer, dict) else {}


def report_update(answer):
    """The server's answer says when a newer collector exists ("update"): tell
    it on stderr and in ~/.cache/ai-activity/update-available-opencode, which
    goes away once this copy is up to date."""
    path = os.path.join(CACHE, "update-available-opencode")
    update = answer.get("update")
    if isinstance(update, dict):
        latest = update.get("latest")
        text = ("ai-activity opencode collector v%d is outdated (latest v%s): run the install command "
                "again (Settings > Devices)\n" % (VERSION, latest if type(latest) is int else "?"))
        sys.stderr.write(text)
        with open(path, "w") as out:
            out.write(text)
    else:
        with contextlib.suppress(FileNotFoundError):
            os.remove(path)


def save(path, state):
    with open(path + ".tmp", "w") as out:
        json.dump(state, out)
    os.replace(path + ".tmp", path)

KEPT_TARGETS = 8  # most recently used servers / keys whose offsets are kept


def target():
    """Which server and key the offsets belong to, as a fingerprint: the
    offsets file is not secret, so it never holds the key or a part of it."""
    url = urllib.parse.urlsplit(SERVER.strip())
    scheme = url.scheme.lower()
    try:
        port = url.port
    except ValueError:
        port = None
    host = url.hostname or ""
    host = "[%s]" % host if ":" in host else host
    # The default port is the same server: https://h and https://h:443 are one target.
    if port is not None and (scheme, port) not in (("http", 80), ("https", 443)):
        host += ":%d" % port
    server = urllib.parse.urlunsplit((scheme, host, url.path.rstrip("/"), url.query, ""))
    return hashlib.sha256((server + "\n" + KEY.strip()).encode()).hexdigest()[:16]


def for_target(saved):
    """The offsets file to write back, and in it this target's offsets.

    Offsets are kept per server and key: a new one starts empty, so its first
    run sends the whole local history (the server stores each message once),
    and switching back to an earlier one resumes where it was. Offsets from
    before targets (at the top level) are dropped: one full resend."""
    targets = saved.get("targets") if isinstance(saved, dict) else None
    targets = {k: v for k, v in targets.items() if isinstance(v, dict)} if isinstance(targets, dict) else {}
    fp = target()
    offsets = targets.pop(fp, {})
    targets[fp] = offsets  # most recently used last
    return {"targets": dict(list(targets.items())[-KEPT_TARGETS:])}, offsets


def retry_after(error):
    """The seconds an HTTP refusal asks to wait (Retry-After: seconds or a
    date), at most RETRY_AFTER_MAX; 0 without a valid one."""
    headers = getattr(error, "headers", None)
    value = str(headers.get("Retry-After", "") if headers else "").strip()
    try:
        if value.isdigit():
            delay = float(value)
        else:
            import email.utils
            delay = email.utils.parsedate_to_datetime(value).timestamp() - time.time()
    except (ValueError, TypeError, OverflowError, OSError):
        return 0
    return max(0, min(RETRY_AFTER_MAX, delay))


def back_off(state, error):
    """Note a failed upload in this target's state: until when runs stop
    before reading the database."""
    retry = state.get(RETRY)
    failures = retry.get("failures") if isinstance(retry, dict) else 0
    failures = min(failures, 10) if type(failures) is int and failures > 0 else 0
    now = time.time()
    delay = max(min(RETRY_MAX, RETRY_MIN * 2 ** failures), retry_after(error))
    state[RETRY] = {"failures": failures + 1, "failed_at": now, "retry_at": now + delay}


def deferred(state):
    """Seconds left of this target's back-off, 0 if none. One that cannot be
    right is ignored: a failure in the future (the clock moved back), or a wait
    longer than any this collector sets."""
    retry = state.get(RETRY)
    if not isinstance(retry, dict):
        return 0
    failed, until, now = retry.get("failed_at"), retry.get("retry_at"), time.time()
    if type(failed) not in (int, float) or type(until) not in (int, float):
        return 0
    return until - now if failed <= now < until <= now + RETRY_AFTER_MAX else 0


def timeout(signum, frame):
    raise TimeoutError("time limit reached; resumes next run")


@contextlib.contextmanager
def time_limit(seconds):
    """TimeoutError in the main thread after that long, so the finally blocks
    still save. Windows has no SIGALRM: a timer interrupts the main thread
    through SIGINT instead, and Ctrl-C there still means KeyboardInterrupt."""
    if hasattr(signal, "SIGALRM"):
        previous = signal.signal(signal.SIGALRM, timeout)
        signal.alarm(seconds)
        try:
            yield
        finally:
            signal.alarm(0)
            signal.signal(signal.SIGALRM, previous)
        return
    expired = threading.Event()

    def interrupted(signum, frame):
        if expired.is_set():
            timeout(signum, frame)
        raise KeyboardInterrupt

    def expire():
        expired.set()
        _thread.interrupt_main()
    previous = signal.signal(signal.SIGINT, interrupted)
    timer = threading.Timer(seconds, expire)
    timer.daemon = True
    timer.start()
    try:
        yield
    finally:
        timer.cancel()
        signal.signal(signal.SIGINT, previous)


BUSY = (errno.EACCES, errno.EAGAIN, errno.EDEADLK)  # a lock held by another run


def lock(path, wait=True):
    """The file, holding an exclusive lock on it; None if taken and not waiting.
    flock, or on Windows msvcrt on its first byte (never truncated: another
    run may hold it). Release it with unlock()."""
    f = os.fdopen(os.open(path, os.O_RDWR | os.O_CREAT, 0o600), "r+b")
    while True:
        try:
            if os.name == "nt":
                f.seek(0)
                msvcrt.locking(f.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                fcntl.flock(f, fcntl.LOCK_EX | (0 if wait else fcntl.LOCK_NB))
            return f
        except OSError as error:
            if error.errno not in BUSY:
                f.close()
                raise
            if not wait:
                f.close()
                return None
            time.sleep(0.1)


def unlock(f):
    if os.name == "nt":
        f.seek(0)
        msvcrt.locking(f.fileno(), msvcrt.LK_UNLCK, 1)
    f.close()


def send(stored, state, path, key, v2=False):
    """Post what changed in one OpenCode version's table; its offset is state[key]."""
    # time_updated (ms) of the last message accepted, per database and table (one
    # offset for both would skip what one version wrote before the other's last
    # message). The next run starts at that same millisecond: a message updated
    # then is sent again rather than missed (the server stores it once). A message
    # still being written is sent again with its final counts once it changes.
    since = state.get(key, 0)
    # What was accepted in that millisecond (message id -> fingerprint of the
    # entry sent): the same message, unchanged, is not sent a second time.
    # Without it (older state, or more than SENT_KEPT of them) it is.
    done = state.get(SENT + key)
    done = done if isinstance(done, dict) else {}
    rows = [(updated, entry) for updated, entry in read(since, v2)
            if not (updated == since and done.get(entry["message_id"]) == fingerprint(entry))]
    for i in range(0, len(rows), BATCH):
        chunk = rows[i:i + BATCH]
        try:
            post({"messages": [e for _, e in chunk]})
        except Exception as error:
            back_off(state, error)
            save(path, stored)
            raise
        state.pop(RETRY, None)
        if chunk[-1][0] != since:
            since, done = chunk[-1][0], {}
        done.update((e["message_id"], fingerprint(e)) for u, e in chunk if u == since)
        state[key] = since
        state[SENT + key] = done if len(done) <= SENT_KEPT else {}
        save(path, stored)


def main():
    if not os.path.exists(DB):
        return
    os.makedirs(CACHE, exist_ok=True)
    held = lock(os.path.join(CACHE, "opencode.lock"))  # runs wait for each other
    try:
        path = os.path.join(CACHE, "opencode.json")
        try:
            with open(path) as f:
                stored = json.load(f)
        except (OSError, ValueError):
            stored = {}
        stored, state = for_target(stored)  # state: this target's offsets, inside stored
        # Before the read, the costly part of a run. Checked with the lock held:
        # a run that waited for one that failed stops here too.
        wait = deferred(state)
        if wait:
            raise RuntimeError("the last upload failed; next try in %d s (nothing is lost)" % (wait + 1))
        send(stored, state, path, DB)
        send(stored, state, path, V2 + DB, v2=True)
    finally:
        unlock(held)


if __name__ == "__main__":
    try:
        with time_limit(900):
            main()
    except Exception as e:  # never break OpenCode; retried next time
        print("ai-activity opencode collector: %s" % e, file=sys.stderr)
        sys.exit(1)
