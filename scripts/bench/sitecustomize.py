"""Benchmark hook (scripts/bench/process-meter.py puts this directory on PYTHONPATH).

Records /proc/self/io when a Python process exits, because /proc/<pid>/io of
an exited process is gone before its parent can read it. Only counters: no
file names, no data. Does nothing unless BENCH_IO_DIR is set.
"""
import atexit
import os

directory = os.environ.get("BENCH_IO_DIR")
if directory:
    def record():
        try:
            with open("/proc/self/io") as f:
                counters = {k: int(v) for k, _, v in (line.partition(":") for line in f)}
            with open(os.path.join(directory, "%d.io" % os.getpid()), "w") as out:
                out.write(repr(counters))
        except Exception:
            pass
    atexit.register(record)
