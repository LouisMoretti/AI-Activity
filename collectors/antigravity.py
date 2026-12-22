#!/usr/bin/env python3
"""Read Antigravity generation metadata, never conversation content.

The SQLite/protobuf layout is undocumented. Field evidence:
https://github.com/junhoyeo/tokscale/blob/62ca1eb1677556972ba963fdfa3a41ab23c1eb4b/crates/tokscale-core/src/sessions/antigravity_cli.rs
plus CLI 1.2.12 (Gemini): response id in 1.4.7 or request_id in chat.20
(1.2.16 and 1.5.26 also repeat the response id in 1.4.11),
uncached input in 1.4.2, cached in 1.4.5, thinking in 1.4.9, text in 1.4.10;
1.4.1 is a constant, 1.4.3 repeats total output, both ignored.
Only standard protobuf timestamps are accepted; opaque timestamp layouts
are skipped with a diagnostic, never dated using file mtime or import time.
"""
import os
from pathlib import Path
import subprocess
import sys

MAX_BLOB = 1024 * 1024


def launch_worker():
    options = {"start_new_session": True}
    if os.name == "nt":
        options = {"creationflags": subprocess.DETACHED_PROCESS | subprocess.CREATE_NEW_PROCESS_GROUP
                   | subprocess.CREATE_BREAKAWAY_FROM_JOB}
    args = [sys.executable, str(Path(__file__).resolve()), "--hook-worker"]
    streams = dict(stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        subprocess.Popen(args, **streams, **options)
    except OSError as error:
        # Some Windows jobs forbid breakaway. Keep console/group detachment;
        # scheduled/manual retries cover hosts that terminate their entire job.
        if os.name != "nt" or getattr(error, "winerror", None) != 5:
            raise
        options["creationflags"] &= ~subprocess.CREATE_BREAKAWAY_FROM_JOB
        subprocess.Popen(args, **streams, **options)


def hook():
    # Consume the hook payload locally, never forward transcript/workspace paths.
    try:
        sys.stdin.read(MAX_BLOB)
    except Exception:
        pass
    if os.environ.get("AI_ACTIVITY_ANTIGRAVITY_QUOTA_PROBE") != "1":
        try:
            launch_worker()
        except OSError:
            # A process limit or missing interpreter must not break the
            # app's hook protocol. A manual/scheduled pass can retry.
            print("ai-activity antigravity: worker launch failed; retry manually or on next hook",
                  file=sys.stderr)
    # PostInvocation must not inject steps or change execution flow.
    # Antigravity's Stop contract requires a decision; only "continue"
    # re-enters the loop, and every other value permits the normal stop:
    # https://antigravity.google/docs/hooks/#stop
    print('{}' if "--post-invocation" in sys.argv else '{"decision":"stop"}')


# The hooks block the app, so they answer before the imports below (urllib,
# sqlite3, ssl... about two thirds of the startup time, issue #244). Everything
# they need is above; the worker, which does the collecting, imports the rest.
if __name__ == "__main__" and ("--hook" in sys.argv or "--post-invocation" in sys.argv):
    hook()
    sys.exit(0)

import base64
import contextlib
import datetime
import errno
import hashlib
import json
import re
import shutil
import sqlite3
import time
import tempfile
import threading
import urllib.error
import urllib.parse
import urllib.request
from email.utils import parsedate_to_datetime

# Bump on every change to this file, with COLLECTOR_VERSIONS in
# shared/collectors.ts: the server flags older copies as outdated.
VERSION = 7
COLLECTOR = {"name": "antigravity", "version": VERSION}
SERVER = os.environ.get("AI_ACTIVITY_URL", "<server>")
KEY = os.environ.get("AI_ACTIVITY_KEY", "<device key>")
ID = re.compile(r"^[A-Za-z0-9_-]{1,200}$")
MIN_AGY = (1, 1, 11)  # first agy with a print-mode /usage command
MIN_AGY_USAGE = (1, 5, 22)  # first agy with `agy usage --json` (no prompt, no model)
MAX_USAGE_JSON = 256 * 1024
# Mirror shared/quota-pools.ts: bucket id prefix -> account_ref (QUOTA_POOLS),
# suffix (or the bucket's window) -> limit type and window length in seconds
# (QUOTA_WINDOW_SEC). A bucket whose id names no pool takes its group's.
POOLS = {"gemini": "gemini", "3p": "claude-gpt"}
GROUPS = {"Gemini": "gemini", "Claude/GPT": "3p"}
WINDOWS = {"5h": ("five_hour", 5 * 3600), "weekly": ("seven_day", 7 * 86400)}
# An unused window resets a full window length after the probe; allow for the
# probe's own duration (up to 95 s, 30 s for `agy usage --json`) and clock skew.
NOT_STARTED_SLACK = 300


def fields(blob):
    """Bounded protobuf wire reader; repeated message fields merge."""
    if not isinstance(blob, bytes) or len(blob) > MAX_BLOB:
        raise ValueError("unsupported metadata size/type")
    pos = 0

    def varint():
        nonlocal pos
        value = 0
        for i in range(10):
            if pos >= len(blob):
                break
            b = blob[pos]
            pos += 1
            if i == 9 and b > 1:
                break
            value |= (b & 127) << (7 * i)
            if b < 128:
                return value
        raise ValueError("invalid metadata varint")

    out = {}
    while pos < len(blob):
        tag = varint()
        number, wire = tag >> 3, tag & 7
        if not 0 < number <= 536870911:
            raise ValueError("invalid metadata field")
        if wire == 0:
            value = varint()
        else:
            length = varint() if wire == 2 else {1: 8, 5: 4}.get(wire)
            if length is None or length > len(blob) - pos:
                raise ValueError("invalid metadata wire/length")
            value = blob[pos:pos + length]
            pos += length
        out.setdefault(number, []).append((wire, value))
    return out


def scalar(obj, key, wire, default=None):
    values = obj.get(key, [])
    if any(w != wire for w, _ in values):
        raise ValueError("unexpected metadata field type")
    return values[-1][1] if values else default


def message(obj, key):
    values = obj.get(key, [])
    if any(w != 2 for w, _ in values):
        raise ValueError("unexpected metadata message type")
    return fields(b"".join(v for _, v in values))


def text(obj, key):
    value = scalar(obj, key, 2)
    if value is None:
        return None
    value = value.decode("utf-8")
    return value if value.strip() else None


class FutureStamp(ValueError):
    """A date ahead of this clock: the one failure that time alone can fix."""


def stamp(obj):
    seconds = scalar(obj, 1, 0)
    nanos = scalar(obj, 2, 0, 0)
    if seconds is None:
        return None
    if not 0 < seconds or not 0 <= nanos < 1000000000:
        raise ValueError("invalid metadata timestamp")
    if seconds > time.time() + 300:
        raise FutureStamp("metadata timestamp in the future")
    return seconds


def request_id(chat):
    """Stable per-turn id of CLI 1.2.12 rows without a usage response id.

    The repeated chat.20 key/value metadata carries
    request_id = <trajectory UUID>-<turn index>. Only metrics identifiers are
    read; never prompts or content.
    """
    for wire, value in chat.get(20, []):
        if wire != 2:
            continue
        try:
            entry = fields(value)
        except ValueError:
            continue
        try:
            if text(entry, 1) == "request_id":
                value = text(entry, 2)
                if value is not None:
                    return value
        except (ValueError, UnicodeError):
            continue
    return None


def parse(blob):
    root = fields(blob)
    chat = message(root, 1)
    usage = message(chat, 4)
    legacy_id = text(usage, 11)
    req = request_id(chat)
    # Legacy rows carry usage.11 (usage.7 is their bot id). CLI 1.2.16 and
    # 1.5.26 write usage.11 again, equal to usage.7, next to a request_id, with
    # the newer meanings: usage.1 there is a per-model constant (1016, 1026,
    # 1322...: chat.3 repeats it), never input. Only that pair (request_id,
    # and usage.7 absent or repeating usage.11) leaves the legacy rules.
    if legacy_id is not None and (req is None or text(usage, 7) not in (None, legacy_id)):
        counts = [scalar(usage, k, 0, 0) for k in (1, 2, 5, 9, 10)]
        if any(n > 9007199254740991 for n in counts) or sum(counts) > 9007199254740991:
            raise ValueError("metadata token count overflow")
        return {
            "response_id": legacy_id, "model": text(chat, 19),
            "step": text(root, 4), "bot": text(usage, 7), "legacy": True,
            "occurred_at": stamp(message(message(chat, 9), 4)),
            "usage": {"input_tokens": counts[0] + counts[1],
                      "cache_read_tokens": counts[2], "output_tokens": counts[3] + counts[4]},
        }
    # Antigravity CLI 1.2.12 (Gemini provider): usage.1 is a constant that is
    # not an input counter, usage.3 repeats the total output, the response id
    # moved to usage.7, and the generation timestamp left chat.9.4 (only an
    # unset sentinel and opaque bytes remain). Input is the uncached tokens in
    # usage.2, cached input in usage.5, thinking in usage.9, text in usage.10.
    # Without a usage id, fall back to the chat.20 request_id; the timestamp
    # comes from the matching steps row (step_times), never from import time.
    # The request_id gates the new layout: old rows without a legacy id (bot
    # only, no request_id) stay skipped instead of gaining a bot-as-id event.
    # Scope: verified against the CLI 1.2.12 Gemini layout only. A non-Gemini
    # provider emitting chat.20 request_id with different 1.4.x semantics
    # would be misreported rather than skipped; those rows stay skipped
    # instead of having their input guessed (missing data is Unavailable,
    # never interpolated).
    model = text(chat, 19)
    if model and ("claude" in model.lower() or "gpt" in model.lower()):
        raise ValueError("unsupported provider layout")
    counts = [scalar(usage, k, 0, 0) for k in (2, 5, 9, 10)]
    if any(n > 9007199254740991 for n in counts) or sum(counts) > 9007199254740991:
        raise ValueError("metadata token count overflow")
    uid = text(usage, 7) or legacy_id
    # A corrupt usage.7 must not block the valid request_id fallback.
    uid = uid if uid and ID.fullmatch(uid) else None
    response_id = (uid or req) if req is not None else None
    try:
        occurred_at = stamp(message(message(chat, 9), 4))
    except (ValueError, UnicodeError):
        occurred_at = None
    return {
        "response_id": response_id, "model": model,
        "step": text(root, 4), "bot": uid, "legacy": False,
        "occurred_at": occurred_at,
        "usage": {"input_tokens": counts[0],
                  "cache_read_tokens": counts[1], "output_tokens": counts[2] + counts[3]},
    }


def schema(db, table, columns):
    entry = db.execute("SELECT type, sql FROM sqlite_master WHERE name = ?", (table,)).fetchone()
    if entry is None:
        return False
    if entry[0] != "table" or "VIRTUAL TABLE" in (entry[1] or "").upper():
        raise ValueError("unsupported metadata table")
    info = {row[1]: row for row in db.execute('PRAGMA table_xinfo("%s")' % table)}
    if any(c not in info or info[c][6] != 0 for c in columns):
        raise ValueError("unsupported metadata columns")
    return True


MAX_STEP_FILTER = 20  # above this many step ids, decoding every row is cheaper than searching it


def mentions(blobs, steps):
    """The blobs that can hold one of these step ids: those containing its
    bytes (a substring search, far cheaper than decoding the protobuf). It
    may let others through, never drops one that holds the id."""
    needles = [step.encode() for step in steps]
    if len(needles) > MAX_STEP_FILTER:
        return blobs
    return (b for b in blobs if isinstance(b, bytes) and any(n in b for n in needles))


def step_times(db, wanted):
    """Dates of generations without their own: their step's, if unique."""
    if not wanted or not schema(db, "steps", ("idx", "metadata")):
        return {}
    times = {key: set() for key in wanted}
    rows = db.execute("SELECT CASE WHEN length(metadata) <= ? THEN metadata END FROM steps", (MAX_BLOB,))
    for blob in mentions((blob for (blob,) in rows), {step for step, _ in wanted}):
        try:
            meta = fields(blob)
            key = (text(meta, 12), text(message(meta, 9), 7))
            if key in times:
                when = stamp(message(meta, 1))
                if when:
                    times[key].add(when)
        except (ValueError, UnicodeError):
            pass
    return {key: next(iter(v)) for key, v in times.items() if len(v) == 1}


DIGEST = 9  # bytes per settled row: 72 bits, 12 base64 characters


def row_digest(blob):
    return hashlib.blake2b(blob, digest_size=DIGEST).digest()


def load_digests(value):
    """The settled rows of a checkpoint; malformed: none, so every row is read again."""
    try:
        raw = base64.b64decode(value, validate=True)
    except (TypeError, ValueError):
        return frozenset()
    return frozenset(raw[i:i + DIGEST] for i in range(0, len(raw), DIGEST)) if len(raw) % DIGEST == 0 else frozenset()


BUSY_WAIT = 5  # seconds one pass spends waiting for busy databases, all together


def begin(db, budget):
    """Open the read snapshot. A database locked by a writer is waited for,
    but only for what is left of the pass's budget; once it is spent, a busy
    database fails at once. Only the waiting counts, never the reading."""
    first = "SELECT 1 FROM sqlite_master LIMIT 1"  # BEGIN alone takes no lock
    db.execute("BEGIN")
    try:
        db.execute(first).fetchone()
        return
    except sqlite3.OperationalError as error:
        if not transient(error) or budget["busy"] <= 0:
            raise
    started = time.monotonic()
    try:
        db.execute("PRAGMA busy_timeout = %d" % max(1, int(budget["busy"] * 1000)))
        db.execute(first).fetchone()
    finally:
        budget["busy"] -= time.monotonic() - started


def read_database(path, known=frozenset(), budget=None):
    """Read the generations of one conversation from a consistent snapshot.

    `known` holds the digests of rows an earlier pass settled: these are not
    parsed again. A digest covers the row's whole content, so a row rewritten
    in place is read like a new one, wherever it is in the table. Returns the
    dated rows, how many are unavailable, and the digests settled once these
    rows are accepted.

    A row is settled when no later change elsewhere can make it count: it was
    accepted, it has no usage, or it can never be read. A row without a date
    is not: its step may still come.
    """
    db = sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True, timeout=0)
    try:
        db.execute("PRAGMA query_only = ON")
        begin(db, budget or {"busy": BUSY_WAIT})
        if not schema(db, "gen_metadata", ("idx", "data")):
            return [], 0, []
        rows, skipped, uses = [], 0, {}
        settled = {}  # digests, in row order
        unchanged = False
        generations = "SELECT CASE WHEN length(data) <= ? THEN data END FROM gen_metadata"

        def used(row):
            valid = row["response_id"] and ID.fullmatch(row["response_id"])
            if valid:
                uses.setdefault((row["step"], row["bot"]), set()).add(row["response_id"])
            return valid

        for (blob,) in db.execute(generations, (MAX_BLOB,)):
            if not isinstance(blob, bytes):  # over the limit, or not a blob
                skipped += 1
                continue
            digest = row_digest(blob)
            if digest in known:
                settled[digest] = unchanged = True
                continue
            try:
                row = parse(blob)
            except FutureStamp:
                skipped += 1
                continue
            except (ValueError, UnicodeError):
                skipped += 1
                settled[digest] = True
                continue
            valid = used(row)
            if not any(row["usage"].values()):
                settled[digest] = True
                continue
            if not valid:
                skipped += 1
                settled[digest] = True
                continue
            row["digest"] = digest
            rows.append(row)
        # A step/bot key shared by two responses cannot tell which one a
        # step's timestamp belongs to: those stay undated (skipped). The other
        # response may be in a row not parsed above: look its step up there.
        undated = {r["step"] for r in rows if r["occurred_at"] is None and r["step"]}
        if undated and unchanged:
            for blob in mentions((blob for (blob,) in db.execute(generations, (MAX_BLOB,))), undated):
                with contextlib.suppress(ValueError, UnicodeError):
                    if row_digest(blob) in known:
                        used(parse(blob))
        # Legacy rows still need their bot id; CLI 1.2.12 rows dated via
        # request_id use the key (step, None), matching steps rows without a
        # usage id. Req-only steps observed in real 1.2.12 databases carry no
        # 9.7, but cover (step, request_id) too in case a variant stores it there.
        wanted = set()
        for r in rows:
            if r["occurred_at"] is not None or not r["step"]:
                continue
            if r["legacy"] and not r["bot"]:
                continue
            if len(uses[(r["step"], r["bot"])]) != 1:
                continue
            wanted.add((r["step"], r["bot"]))
            if not r["legacy"] and r["bot"] is None and r["response_id"]:
                wanted.add((r["step"], r["response_id"]))
        times = step_times(db, wanted)
        out = []
        for row in rows:
            when = row["occurred_at"] or times.get((row["step"], row["bot"]))
            if when is None and not row["legacy"] and row["bot"] is None and row["response_id"]:
                when = times.get((row["step"], row["response_id"]))
            if when is None:
                skipped += 1
                continue
            settled[row["digest"]] = True
            # Never substitute a hook's current model for historical model IDs.
            model = None if row["model"] == "gemini-default" else row["model"]
            offset = datetime.datetime.fromtimestamp(when).astimezone().utcoffset()
            out.append({"response_id": row["response_id"], "session_id": path.stem,
                        "model": model, "occurred_at": when,
                        "utc_offset_min": int(offset.total_seconds() // 60), "usage": row["usage"]})
        return out, skipped, list(settled)
    finally:
        db.close()


def databases():
    home = Path(os.environ.get("GEMINI_CLI_HOME") or Path.home() / ".gemini")
    seen = set()
    for app in ("antigravity", "antigravity-cli", "antigravity-ide"):
        for path in sorted((home / app / "conversations").glob("*.db")):
            resolved = path.resolve()
            if resolved not in seen and ID.fullmatch(path.stem):
                seen.add(resolved)
                yield path


@contextlib.contextmanager
def locked(path, wait=True):
    # Append mode ignores seek() for writes on Windows. Never truncate a
    # lock file another worker may hold. Waiting happens in the detached
    # worker, so an overlapping final-turn hook is not silently discarded.
    with os.fdopen(os.open(path, os.O_RDWR | os.O_CREAT, 0o600), "r+b") as lock:
        if os.name == "nt":
            import msvcrt
        else:
            import fcntl
        while True:
            try:
                if os.name == "nt":
                    lock.seek(0)
                    msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
                else:
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except OSError as error:
                if error.errno not in (errno.EACCES, errno.EAGAIN, errno.EDEADLK):
                    raise
                if not wait:
                    yield False
                    return
                time.sleep(0.1)
        try:
            # Windows permits locking beyond EOF; initialize only while
            # holding the lock, avoiding a racing write to a locked byte.
            if os.name == "nt" and lock.seek(0, os.SEEK_END) == 0:
                lock.seek(0)
                lock.write(b"0")
                lock.flush()
            yield True
        finally:
            if os.name == "nt":
                lock.seek(0)
                msvcrt.locking(lock.fileno(), msvcrt.LK_UNLCK, 1)


def save_state(path, state):
    text = json.dumps(state)
    with contextlib.suppress(OSError, ValueError):
        if path.read_text() == text:
            return  # an idle pass changes nothing
    temp = path.with_suffix(".tmp")
    temp.write_text(text)
    os.replace(temp, path)


KEPT_TARGETS = 8  # most recently used servers / keys whose checkpoints are kept


def target():
    """Which server and key the checkpoints belong to, as a fingerprint: the
    state file is not secret, so it never holds the key or a part of it."""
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
    """The state file to write back, this target's checkpoints in it, and
    whether it held them already.

    Checkpoints are kept per server and key: a new one starts empty, so its
    first run sends the whole local history (the server stores each response
    once), and switching back to an earlier one resumes where it was. The
    single-target shape from before ({"scope": ...}) is carried over when it
    is this target's, else dropped."""
    targets = saved.get("targets") if isinstance(saved, dict) else None
    targets = {k: v for k, v in targets.items() if isinstance(v, dict)} if isinstance(targets, dict) else {}
    fp = target()
    if isinstance(saved, dict) and saved.get("scope") == hashlib.sha256((SERVER.rstrip("/") + "\n" + KEY).encode()).hexdigest():
        targets[fp] = {k: v for k, v in saved.items() if k != "scope"}
    known = fp in targets
    entry = targets.pop(fp, {})
    targets[fp] = entry  # most recently used last
    return {"targets": dict(list(targets.items())[-KEPT_TARGETS:])}, entry, known


def load_state(path):
    """Saved state, or None when missing or malformed (starting over is safe)."""
    try:
        state = json.loads(path.read_text())
    except (OSError, ValueError):
        return None
    return state if isinstance(state, dict) else None


def quota_reports(report, measured_at):
    """Allowlist measured CLI quota buckets, keeping model pools separate.

    JSON schema/print command evidence:
    https://github.com/steipete/CodexBar/tree/main/Sources/CodexBarCore/Providers/Antigravity
    `agy usage --json` prints the same document; its buckets carry `window`
    ("5h", "weekly"; any other is dropped) and groups are named "Gemini" and
    "Claude/GPT". Each pool is its own quota, never summed.
    No account identity, descriptions, model configuration or credentials leave
    this function. Unknown/disabled buckets and out-of-range fractions are absent.
    """
    if not isinstance(report, dict) or report.get("status") != "SUCCESS":
        return []
    command = report.get("command", {})
    if not isinstance(command, dict) or command.get("name") != "usage":
        return []
    data = command.get("data", {})
    groups = data.get("groups", []) if isinstance(data, dict) else []
    if not isinstance(groups, list):
        return []
    pools, seen, ambiguous = {}, set(), set()
    for group in groups:
        buckets = group.get("buckets", []) if isinstance(group, dict) else []
        if not isinstance(buckets, list):
            continue
        name = group.get("name")
        group_pool = GROUPS.get(name) if isinstance(name, str) else None
        for bucket in buckets:
            if not isinstance(bucket, dict):
                continue
            # agy 1.2.11 prints "id"; older reports used bucketId / bucket_id.
            ident = bucket.get("id", bucket.get("bucketId", bucket.get("bucket_id")))
            pool, _, cadence = ident.partition("-") if isinstance(ident, str) else ("", "", "")
            # `window` (agy usage --json, also in 1.2.11's /usage) is the
            # bucket's own window; an id suffix naming another one conflicts.
            window = bucket.get("window", cadence if cadence in WINDOWS else None)
            conflict = cadence in WINDOWS and cadence != window
            if not isinstance(window, str) or window not in WINDOWS or conflict:
                continue
            if pool not in POOLS:
                pool = group_pool
            elif group_pool not in (None, pool):
                continue
            if pool is None:
                continue
            limit, span = WINDOWS[window]
            # Two buckets for one pool and window: which one applies is unknown.
            if (pool, limit) in seen:
                ambiguous.add((pool, limit))
            seen.add((pool, limit))
            if bucket.get("disabled", False) is not False:
                continue
            remaining = bucket.get("remaining", {})
            fraction = bucket.get("remainingFraction", bucket.get("remaining_fraction"))
            if fraction is None and isinstance(remaining, dict):
                fraction = remaining.get("remainingFraction", remaining.get("remaining_fraction"))
                if fraction is None and remaining.get("case") in ("remainingFraction", "remaining_fraction"):
                    fraction = remaining.get("value")
            if type(fraction) not in (int, float) or not 0 <= fraction <= 1:
                continue
            reset = bucket.get("resetTime", bucket.get("reset_time"))
            if reset is not None:
                try:
                    parsed = datetime.datetime.fromisoformat(reset.replace("Z", "+00:00"))
                    if parsed.tzinfo is None:
                        continue
                    reset = parsed.timestamp()
                except (AttributeError, ValueError, OverflowError):
                    continue
            if reset is not None and not measured_at < reset <= measured_at + span + 600:
                continue
            # A window nobody has used yet: agy reports it untouched, resetting
            # a full window length from now (or never). That is not a measured
            # window, so the pool stays Unavailable instead of showing a window
            # that has not started.
            if fraction == 1 and (reset is None or reset >= measured_at + span - NOT_STARTED_SLACK):
                continue
            pools.setdefault(pool, {})[limit] = {
                "used_percentage": round((1 - fraction) * 100, 8), "resets_at": reset}
    for pool, limit in ambiguous:
        pools.get(pool, {}).pop(limit, None)
    return [{"messages": [], "account_ref": POOLS[pool], "occurred_at": measured_at, "rate_limits": limits}
            for pool, limits in sorted(pools.items()) if limits]


class QuotaUnavailable(Exception):
    pass


def read_quotas():
    """Ask the signed-in CLI for its quota usage, never read provider credential files.

    agy 1.5.22 and later: `agy usage --json`, a subcommand that sends no
    prompt and calls no model. 1.1.11 to 1.5.21: print-mode `/usage`. Older
    versions could interpret an unsupported slash command as a model prompt,
    so they are never probed. An empty working directory avoids project
    instructions/hooks. The marker also prevents recursion through this
    collector's global hooks.
    """
    binary = shutil.which("agy")
    if binary is None:
        raise QuotaUnavailable("agy CLI not found on PATH")
    env = {k: v for k, v in os.environ.items() if k not in ("AI_ACTIVITY_KEY", "AI_ACTIVITY_URL")}
    env["AI_ACTIVITY_ANTIGRAVITY_QUOTA_PROBE"] = "1"
    flags = {"creationflags": subprocess.CREATE_NO_WINDOW} if os.name == "nt" else {}
    with tempfile.TemporaryDirectory(prefix="ai-activity-agy-quota-") as directory:
        def run(args, timeout, limit=MAX_BLOB, extra_env=None):
            # Keep raw stdout off the collector's logs and bound the parsed size.
            try:
                with tempfile.TemporaryFile() as output:
                    result = subprocess.run([binary, *args], cwd=directory, env={**env, **(extra_env or {})},
                        timeout=timeout, stdin=subprocess.DEVNULL, stdout=output, stderr=subprocess.DEVNULL, **flags)
                    if result.returncode == 0 and output.tell() <= limit:
                        output.seek(0)
                        return output.read().decode("utf-8")
            except (OSError, subprocess.SubprocessError, UnicodeError):
                pass
            raise QuotaUnavailable("agy %s failed" % " ".join(args[:2]))
        found = re.search(r"(\d+)\.(\d+)\.(\d+)", run(["--version"], 3))
        version = tuple(map(int, found.groups())) if found else None
        if version is None or version < MIN_AGY:
            raise QuotaUnavailable("agy version %s; %s or later required" % (
                found.group(0) if found else "unrecognized", ".".join(map(str, MIN_AGY))))
        if version >= MIN_AGY_USAGE:
            command = "usage --json"
            output = run(["usage", "--json"], 30, MAX_USAGE_JSON, {"AGY_CLI_DISABLE_AUTO_UPDATE": "true"})
        else:
            command = "/usage"
            output = run(["-p", "/usage", "--output-format", "json", "--print-timeout", "90s"], 95)
        try:
            report = json.loads(output)
        except ValueError:
            raise QuotaUnavailable("agy %s printed invalid JSON" % command) from None
    reports = quota_reports(report, int(time.time()))
    if not reports:
        raise QuotaUnavailable("no supported quota bucket in agy %s" % command)
    return reports


def file_stamp(path):
    # WAL-only commits and edits to old rows invalidate the whole snapshot.
    # Identity/ctime detect replacements; the database header's change
    # counter and the WAL header's salts catch a same-size rewrite.
    def stat(p, offset, length):
        try:
            v = p.stat()
            with p.open("rb") as f:
                f.seek(offset)
                return [v.st_mtime_ns, v.st_size, v.st_ctime_ns, v.st_ino, f.read(length).hex()]
        except FileNotFoundError:
            return None
    return [stat(path, 24, 4), stat(Path(str(path) + "-wal"), 16, 8)]


class NoRedirect(urllib.request.HTTPRedirectHandler):
    # Never redirect a device bearer key to a different destination.
    def redirect_request(self, *args, **kwargs):
        return None


_opener = None


def opener():
    # build_opener() loads the system CA certificates (about 30 ms of CPU and a
    # 200+ KB read, even for an http URL): build it once per process (issue #244).
    global _opener
    if _opener is None:
        _opener = urllib.request.build_opener(NoRedirect)
    return _opener


# One request stays below the server's 256 KB body limit. A response takes about
# 200 bytes, so 100,000 of them fit in the server's burst of 300 requests.
MAX_BATCH_ROWS = 1000
MAX_BATCH_BYTES = 200 * 1024


SOCKET_TIMEOUT = 30  # seconds without any progress on the connection
UPLOAD_DEADLINE = 60  # seconds for one whole request, name lookup to last byte


def post(request):
    """Send one request within UPLOAD_DEADLINE. Returns the body, the HTTP
    error answer (or None) and, for a 426, that answer's body.

    The socket timeout restarts at every byte received and does not cover the
    name lookup, so a server answering a byte at a time could hold the
    collection lock for ever. The exchange runs in a thread that is given up
    at the deadline: that ends the pass, and the process with it. Should the
    server accept the request after all, the next run's replay changes nothing.
    """
    done = {}

    def exchange():
        try:
            try:
                with opener().open(request, timeout=SOCKET_TIMEOUT) as response:
                    done["answer"] = response.read(MAX_BLOB + 1), None, b""
            except urllib.error.HTTPError as error:
                hint = b""
                try:
                    if error.code == 426:
                        with contextlib.suppress(OSError):
                            hint = error.read(1 << 16)
                finally:
                    error.close()
                done["answer"] = b"", error, hint
        except Exception as error:
            done["failure"] = error

    thread = threading.Thread(target=exchange, daemon=True)
    thread.start()
    thread.join(UPLOAD_DEADLINE)
    if "failure" in done:
        raise done["failure"]
    if "answer" not in done:
        raise TimeoutError("no complete answer within %d seconds" % UPLOAD_DEADLINE)
    return done["answer"]


def upload(payload):
    """POST one batch; raises unless the server accepted all of it."""
    request = urllib.request.Request(SERVER.rstrip("/") + "/api/ingest/antigravity",
        data=json.dumps(dict(payload, collector=COLLECTOR)).encode(),
        headers={"Authorization": "Bearer " + KEY, "Content-Type": "application/json"})
    body, error, hint = post(request)
    if error is not None:
        if error.code == 426:  # too old for this server: nothing is accepted until updated
            with contextlib.suppress(ValueError):
                report_update(json.loads(hint))
        raise error
    result = json.loads(body)
    if not isinstance(result, dict) or result.get("ok") is not True \
            or result.get("messages") != len(payload["messages"]):
        raise ValueError("server did not accept every metadata entry")
    report_update(result)


RETRY_MIN = 30  # seconds without token uploads after a first failure, doubled by each one in a row
RETRY_MAX = 900
RETRY_AFTER_MAX = 86400  # a longer Retry-After from the server counts as this


def retry_after(error):
    """The seconds an HTTP refusal asks to wait (Retry-After: seconds or a
    date), at most RETRY_AFTER_MAX; None without a valid one."""
    headers = getattr(error, "headers", None)
    value = str(headers.get("Retry-After", "") if headers else "").strip()
    try:
        delay = float(value) if value.isdigit() else parsedate_to_datetime(value).timestamp() - time.time()
    except (ValueError, TypeError, OverflowError, OSError):
        return None
    return max(0, min(RETRY_AFTER_MAX, delay))


def back_off(state, error):
    """Note a failed token upload in this target's state: until when runs stop
    before reading any database."""
    retry = state.get("retry")
    failures = retry.get("failures") if isinstance(retry, dict) else 0
    failures = min(failures, 10) if type(failures) is int and failures > 0 else 0
    now = time.time()
    delay = max(min(RETRY_MAX, RETRY_MIN * 2 ** failures), retry_after(error) or 0)
    state["retry"] = {"failures": failures + 1, "failed_at": now, "retry_at": now + delay}


def backing_off(state):
    """Seconds left of this target's back-off, 0 if none. One that cannot be
    right is ignored: a failure in the future (the clock moved back), or a wait
    longer than any this collector sets."""
    retry = state.get("retry")
    if not isinstance(retry, dict):
        return 0
    failed, until, now = retry.get("failed_at"), retry.get("retry_at"), time.time()
    if type(failed) not in (int, float) or type(until) not in (int, float):
        return 0
    return until - now if failed <= now < until <= now + RETRY_AFTER_MAX else 0


class Uploads:
    """Pending responses of any number of databases, sent in shared requests.

    A database's stamp and row digests are recorded by the request that holds
    its last pending response, so only once all of them were accepted. The
    responses accepted before that are recorded one by one ("sent"), as a
    refusal midway must not send them again.
    """

    def __init__(self, state):
        self.state = state
        self.queue = []  # (checkpoint entry, row, what to record in the entry with it)
        self.size = 0
        self.accepted = False
        self.refused = False

    def add(self, entry, rows, done):
        if not rows:
            entry.update(done)
        for i, row in enumerate(rows, 1):
            size = len(json.dumps(row)) + 2  # ASCII, plus the separator
            if self.queue and (len(self.queue) >= MAX_BATCH_ROWS or self.size + size > MAX_BATCH_BYTES):
                self.flush()
            self.queue.append((entry, row, done if i == len(rows) else None))
            self.size += size

    def flush(self):
        if not self.queue:
            return
        self.refused = True  # until accepted: whatever goes wrong ends the pass
        try:
            upload({"messages": [row for _, row, _ in self.queue]})
        except Exception as error:
            back_off(self.state, error)
            raise
        self.state.pop("retry", None)
        self.refused, self.accepted = False, True
        for entry, row, done in self.queue:
            entry["sent"][row["response_id"]] = row["usage"]["output_tokens"]
            if done:
                entry.update(done)
        self.queue, self.size = [], 0


def report_update(answer):
    """The server's answer says when a newer collector exists ("update"): tell
    it on stderr and in ~/.cache/ai-activity/update-available-antigravity,
    which goes away once this copy is up to date."""
    path = Path.home() / ".cache" / "ai-activity" / "update-available-antigravity"
    update = answer.get("update") if isinstance(answer, dict) else None
    if isinstance(update, dict):
        latest = update.get("latest")
        text = ("ai-activity antigravity collector v%d is outdated (latest v%s): run the install command "
                "again (Settings > Devices)\n" % (VERSION, latest if type(latest) is int else "?"))
        sys.stderr.write(text)
        path.write_text(text)
    else:
        with contextlib.suppress(FileNotFoundError):
            path.unlink()


def transient(error):
    """Busy/locked SQLite clears up; any other failure only changes with the file."""
    text = str(error).lower()
    return isinstance(error, sqlite3.OperationalError) and ("locked" in text or "busy" in text)


def collect_tokens(state_path):
    """Upload new or grown responses of changed databases; True if one was busy."""
    stored, state, can_save = for_target(load_state(state_path))
    # A new target is only saved once this run achieved something, or failed to upload.
    state.pop("upload_retry_at", None)  # up to v6: only a 429 or 503 was noted, without its time
    wait = backing_off(state)
    if wait:
        print("ai-activity antigravity: the last upload failed; next try in %d s (nothing is lost)"
              % (wait + 1), file=sys.stderr)
        raise RuntimeError("backing off after a failed upload")
    sources = [(hashlib.sha256(str(p.resolve()).encode()).hexdigest(), p) for p in databases()]
    # hashed path -> {"stamp": stamp once all of it was accepted,
    #                 "sent": {response id: output tokens accepted},
    #                 "rows": digests of the rows settled by then (base64),
    #                 "version": collector VERSION that wrote stamp and rows}.
    # A changed database is read again, but only rows without a digest in
    # "rows" (new, rewritten in place, or still undated) are parsed.
    # A parser upgrade re-reads every database once: rows an older collector
    # skipped as unavailable may be supported now. The sent map still prevents
    # re-uploads (only new or grown responses are pending).
    # Entries of deleted databases and malformed ones are dropped.
    files = state.get("files") if isinstance(state.get("files"), dict) else {}
    state["files"] = files = {name: files[name] for name, _ in sources if isinstance(files.get(name), dict)
                              and isinstance(files[name].get("sent"), dict)
                              and all(type(n) is int for n in files[name]["sent"].values())}
    failed = False
    uploads = Uploads(state)
    budget = {"busy": BUSY_WAIT}

    def scan():
        nonlocal failed
        for name, path in sources:
            # A stamp taken before the read and stored once all of it was
            # accepted: a write during the read makes the next run read again.
            before = file_stamp(path)
            entry = files.setdefault(name, {"sent": {}})
            current = entry.get("version", 0) == VERSION
            if entry.get("stamp") == before and current:
                continue
            known = load_digests(entry.get("rows")) if current else frozenset()
            try:
                entries, skipped, settled = read_database(path, known, budget)
            except (sqlite3.DatabaseError, ValueError, UnicodeError) as error:
                if transient(error):
                    print("ai-activity antigravity: conversation database busy; retry on next run",
                          file=sys.stderr)
                    failed = True
                else:
                    print("ai-activity antigravity: unsupported or unreadable conversation database skipped "
                          "until it changes", file=sys.stderr)
                    if not current:
                        entry.pop("rows", None)  # another version's digests
                    entry.update(stamp=before, version=VERSION)
                continue
            if skipped:
                print("ai-activity antigravity: %d metadata rows unavailable; skipped "
                      "(unsupported or incomplete)" % skipped, file=sys.stderr)
            # A response written twice (partial, then final) is sent once, with its final counts.
            # Rows without a per-response id share their turn's request_id, so a
            # turn with several model calls but no API response ids counts once
            # (its largest response) instead of once per call.
            best = {}
            for row in entries:
                digest = hashlib.sha256(json.dumps(row, sort_keys=True).encode()).hexdigest()
                rank = (row["usage"]["output_tokens"], sum(row["usage"].values()), row["occurred_at"], digest)
                if row["response_id"] not in best or rank > best[row["response_id"]][0]:
                    best[row["response_id"]] = (rank, row)
            # Only new responses, or ones with more output (the server's update rule).
            sent = entry["sent"]
            pending = [row for _, row in best.values()
                       if row["usage"]["output_tokens"] > sent.get(row["response_id"], -1)]
            # A full read forgets the responses that are gone; otherwise the
            # rows not parsed keep theirs.
            if not known:
                entry["sent"] = {rid: sent[rid] for rid in best if rid in sent}
            # Network/HTTP/acceptance errors end the pass; what was not
            # accepted is sent again next run.
            uploads.add(entry, pending, {"stamp": before, "version": VERSION,
                                         "rows": base64.b64encode(b"".join(settled)).decode()})

    try:
        try:
            scan()
        except Exception:
            # One unreadable source must not hold back what the others had pending.
            if not uploads.refused:
                uploads.flush()
            raise
        uploads.flush()
    finally:
        if can_save or uploads.accepted or "retry" in state:
            save_state(state_path, stored)
    return failed


def collect_quotas(state_path):
    """Probe agy once a minute, five after a failure, or after the server's Retry-After."""
    state = load_state(state_path) or {}
    tried = state.get("tried_at", 0)
    if type(tried) not in (int, float) or not 0 <= tried <= time.time():
        tried = 0
    retry = state.get("retry_at", 0)
    deferred = type(retry) in (int, float) and time.time() < retry <= time.time() + RETRY_AFTER_MAX
    if deferred or time.time() - tried < (300 if state.get("failed") else 60):
        return
    state.update(tried_at=int(time.time()), failed=True)
    save_state(state_path, state)  # a killed probe keeps its throttle
    try:
        for report in read_quotas():
            upload(report)
            state.pop("retry_at", None)
        state["failed"] = False
    except urllib.error.HTTPError as error:
        if error.code in (429, 503):
            delay = retry_after(error)
            state["retry_at"] = int(time.time() + max(1, 60 if delay is None else delay))
        raise
    except QuotaUnavailable as error:
        print("ai-activity antigravity: quota report unavailable (%s); usage collection continues" % error,
              file=sys.stderr)
    finally:
        save_state(state_path, state)


def collect(on_locked=None):
    url = urllib.parse.urlsplit(SERVER)
    try:
        port = url.port  # raises on a malformed or out-of-range port
    except ValueError:
        port = 0
    if port == 0 or url.scheme not in ("http", "https") or not url.hostname or url.username \
            or url.password or url.query or url.fragment or "<" in SERVER:
        raise ValueError("configure AI_ACTIVITY_URL before collecting")
    if not KEY.strip() or "<" in KEY or any(ord(c) < 32 for c in KEY):
        raise ValueError("configure AI_ACTIVITY_KEY before collecting")
    cache = Path.home() / ".cache" / "ai-activity"
    cache.mkdir(parents=True, exist_ok=True)
    with locked(cache / "antigravity.lock"):
        if on_locked is not None:
            on_locked()
        failed = collect_tokens(cache / "antigravity.json")
    # Probe after releasing the collection lock, so a queued hook worker never
    # waits for agy; a probe already running elsewhere makes this one skip.
    # Opt-in: the probe drives the signed-in agy CLI, which contacts Google's
    # backend; Antigravity's terms restrict third-party tools using the service.
    if os.environ.get("AI_ACTIVITY_ANTIGRAVITY_QUOTAS") == "1":
        with locked(cache / "antigravity-quota.lock", wait=False) as mine:
            if mine:
                collect_quotas(cache / "antigravity-quota.json")
    if failed:
        raise RuntimeError("collection failed")


def hook_worker():
    cache = Path.home() / ".cache" / "ai-activity"
    cache.mkdir(parents=True, exist_ok=True)
    # One active worker and at most one waiting worker. A hook coalesced into
    # a waiter is safe: that waiter has not taken its database snapshot yet.
    # Release the queue lock only after acquiring the collection lock, so a
    # hook during collection can schedule the next pass (including Stop).
    with contextlib.ExitStack() as waiting:
        if not waiting.enter_context(locked(cache / "antigravity-waiter.lock", wait=False)):
            return
        def ready():
            waiting.close()
            # Delay after acquiring the main lock, including for a long-lived
            # waiter, to let the app persist final metadata after its hook.
            time.sleep(2)
        collect(on_locked=ready)


if __name__ == "__main__":
    try:
        if "--hook-worker" in sys.argv:
            hook_worker()
        else:
            collect()
    except Exception:
        print("ai-activity antigravity: collector did not complete; retry on next run", file=sys.stderr)
        sys.exit(1)
