#!/usr/bin/env python3
"""Runs a command (once, or as a burst) and measures it and every process it leaves behind.

Linux only. Used by scripts/bench/claude-code.ts; prints one JSON object.

The meter makes itself the child subreaper (prctl PR_SET_CHILD_SUBREAPER), so
a detached worker started by the command (start_new_session, whose parent has
already exited) is reparented to the meter instead of init. The meter then
sees every exit; for each process it reads /proc/<pid>/stat while it is
still a zombie (waitid WNOWAIT, for its start time) and then reaps it with
wait4 to get its exact rusage (user and system CPU, peak RSS). Its I/O
counters come from sitecustomize.py (next to this file), which every Python
process of the run executes at exit. Wall clock
therefore never decides anything: CPU time and peak RSS are the figures to
compare, wall clock is for latency only.

    process-meter.py [--burst N] [--interval-ms MS] [--stdin TEXT] [--env-json JSON]
                     [--stdin-sequence-file FILE] -- command args...

Output: {"launched": [{start, exit, user, sys, rss_kb, io, status, direct}],
         "boot0": monotonic offset} with times in seconds since the first launch.
"""
import argparse
import ast
import ctypes
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time

PR_SET_CHILD_SUBREAPER = 36
TICKS = os.sysconf("SC_CLK_TCK")


HERE = os.path.dirname(os.path.abspath(__file__))


def io_of(directory, pid):
    """I/O counters /proc/<pid>/io had at exit, as written by sitecustomize.py (none if it did not run)."""
    try:
        with open(os.path.join(directory, "%d.io" % pid)) as f:
            return ast.literal_eval(f.read())
    except (OSError, ValueError, SyntaxError):
        return {}


def start_of(pid):
    """Process start in seconds of CLOCK_BOOTTIME (field 22 of /proc/pid/stat), or None."""
    try:
        with open("/proc/%d/stat" % pid) as f:
            text = f.read()
        return int(text[text.rindex(")") + 2:].split()[19]) / TICKS
    except (OSError, ValueError, IndexError):
        return None


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--burst", type=int, default=1)
    parser.add_argument("--interval-ms", type=float, default=0)
    parser.add_argument("--stdin", default="")
    parser.add_argument("--stdin-sequence-file", default=None, help="file with a JSON list: stdin of the i-th launch")
    parser.add_argument("--env-json", default="{}")
    parser.add_argument("--cwd", default=None)
    parser.add_argument("command", nargs=argparse.REMAINDER)
    args = parser.parse_args()
    command = args.command[1:] if args.command[:1] == ["--"] else args.command
    ctypes.CDLL(None).prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0)
    io_dir = tempfile.mkdtemp(prefix="bench-io-")
    env = {**os.environ, **json.loads(args.env_json), "BENCH_IO_DIR": io_dir}
    env["PYTHONPATH"] = HERE + (os.pathsep + env["PYTHONPATH"] if env.get("PYTHONPATH") else "")
    sequence = json.load(open(args.stdin_sequence_file)) if args.stdin_sequence_file else None

    boot_zero = time.clock_gettime(time.CLOCK_BOOTTIME)
    mono_zero = time.monotonic()
    direct = {}
    records = []
    popens = []  # kept alive: a Popen collected while running reaps its child itself (subprocess._cleanup), and wait4 would find nothing
    launching = threading.Event()
    launching.set()

    def reap():
        while True:
            try:
                info = os.waitid(os.P_ALL, 0, os.WEXITED | os.WNOWAIT)
            except ChildProcessError:
                if not launching.is_set():
                    return
                time.sleep(0.0005)
                continue
            exited = time.monotonic() - mono_zero
            pid = info.si_pid
            started = start_of(pid)
            try:
                _, status, usage = os.wait4(pid, 0)
            except ChildProcessError:  # reaped by someone else: the figures would be wrong
                print("process-meter: lost process %d" % pid, file=sys.stderr)
                os._exit(3)
            records.append({
                "pid": pid,
                "direct": pid in direct,
                "start": direct[pid] if pid in direct else (started - boot_zero if started is not None else None),
                "exit": exited,
                "user": usage.ru_utime, "sys": usage.ru_stime, "rss_kb": usage.ru_maxrss,
                "io": io_of(io_dir, pid),
                "status": os.waitstatus_to_exitcode(status),
            })

    reaper = threading.Thread(target=reap)
    reaper.start()
    for i in range(args.burst):
        if i and args.interval_ms:
            time.sleep(args.interval_ms / 1000)
        data = (sequence[i] if sequence else args.stdin).encode()
        began = time.monotonic() - mono_zero
        p = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL,
                             stderr=subprocess.DEVNULL, env=env, cwd=args.cwd)
        direct[p.pid] = began
        popens.append(p)
        try:
            p.stdin.write(data)
            p.stdin.close()
        except BrokenPipeError:
            pass
    launching.clear()
    reaper.join()
    records.sort(key=lambda r: (r["start"] if r["start"] is not None else 0))
    json.dump({"launched": records}, sys.stdout)
    shutil.rmtree(io_dir, ignore_errors=True)


main()
