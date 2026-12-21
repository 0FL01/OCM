"""Measure local OpenCode v2 sessions. Emit aggregate JSON, never individual traces."""

import argparse
import bisect
import json
import os
import re
import sqlite3
import statistics
import sys
from collections import Counter
from contextlib import closing
from dataclasses import dataclass
from itertools import pairwise
from pathlib import Path


@dataclass(frozen=True)
class Step:
    uncached: int
    cached: int
    tools: int
    shells: int

    @property
    def total(self):
        return self.uncached + self.cached


@dataclass
class Run:
    steps: list
    transitions: set
    events: Counter
    compactions: Counter
    mixed: bool


# Extract only the accounting fields, not messages, tool arguments or results.
MESSAGES = """
SELECT m.seq, m.id, m.type, coalesce(json_extract(m.data,'$.time.created'), m.time_created) AS start,
       json_extract(m.data,'$.time.completed') AS end,
       json_extract(m.data,'$.model.id') AS model,
       json_extract(m.data,'$.model.providerID') AS provider,
       json_extract(m.data,'$.model.variant') AS effort,
       json_extract(m.data,'$.finish') AS finish,
       coalesce(json_type(m.data,'$.error'),'null') != 'null' AS error,
       json_extract(m.data,'$.status') AS status,
       json_extract(m.data,'$.tokens.input') AS input,
       json_extract(m.data,'$.tokens.cache.read') AS cached,
       coalesce(json_extract(m.data,'$.tokens.cache.write'),0) AS written
FROM session_message m WHERE m.session_id=? AND m.type IN
  ('assistant','compaction','user','idle','model-switched','agent-switched','location-switched')
ORDER BY m.seq
"""
TOOLS = """
SELECT message_id, count(*), sum(json_extract(data,'$.name')='shell'),
       sum(json_extract(data,'$.name')='shell' AND json_extract(data,'$.state.status')='completed')
FROM session_part WHERE session_id=? AND type='tool' GROUP BY message_id
"""


def publication_times(directory):
    archive = directory / "archive"
    blocks = archive / "blocks"
    if archive.is_symlink() or blocks.is_symlink() or not blocks.is_dir():
        return []
    # Use only file metadata. An entire accepted edit may publish many blocks.
    return sorted(
        p.stat().st_mtime_ns // 1_000_000
        for p in blocks.glob("*.txt")
        if not p.is_symlink() and p.is_file()
    )


def measure(db, directory, model, minimum):
    messages = db.execute(MESSAGES, (directory.name,))
    selected, checkpoints = [], []
    pairs = set()
    mixed = False
    previous = None
    # The next model call bounds publication, even if it fails or changes model.
    # A user prompt arriving *after* B need not prevent B's edit from settling.
    stops = {}
    for row in messages:
        kind = row["type"]
        if kind in ("assistant", "compaction") and selected:
            stops.setdefault(len(selected) - 1, row["start"])
        if kind == "compaction":
            checkpoints.append((row["seq"], row["status"]))
        if kind != "assistant":
            previous = None
            continue
        name = row["model"] or ""
        if name != model and ("/" in model or name.rsplit("/", 1)[-1] != model):
            mixed = True
            previous = None
            continue
        if (
            row["error"]
            or not row["end"]
            or row["end"] < row["start"]
            or not row["finish"]
            or row["finish"] == "error"
            or row["input"] is None
            or row["cached"] is None
            or row["input"] + row["cached"] + row["written"] <= 0
        ):
            previous = None
            continue
        key = (name, row["provider"], row["effort"])
        if previous == key:
            pairs.add(len(selected))
        selected.append(row)
        previous = key if row["finish"] == "tool-calls" else None
    if len(selected) < minimum:
        return None

    tools = {
        mid: (count, shells or 0, done or 0)
        for mid, count, shells, done in db.execute(TOOLS, (directory.name,))
    }
    times = publication_times(directory)
    events = Counter()
    steps = []
    previous_shell = False
    for k, row in enumerate(selected):
        count, shells, done = tools.get(row["id"], (0, 0, 0))
        steps.append(Step(row["input"] + row["written"], row["cached"], count, shells))
        if k in pairs and previous_shell:
            # A writes a draft, B uses it, OCM publishes after B succeeds.
            end = row["end"]
            stop = min(end + 5000, stops.get(k, end + 5000))
            blocks = bisect.bisect_left(times, stop) - bisect.bisect_left(times, end)
            if blocks > 0:
                events[k] = blocks
        previous_shell = done > 0
    span = Counter(status for seq, status in checkpoints if selected[0]["seq"] < seq < selected[-1]["seq"])
    return Run(steps, pairs, events, span, mixed)


def collect(database, root, model, minimum):
    if root.is_symlink() or not root.is_dir():
        raise ValueError("Missing or symlinked context directory")
    runs = []
    with closing(sqlite3.connect(database.absolute().as_uri() + "?mode=ro", uri=True)) as db:
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA query_only=ON")
        db.execute("PRAGMA temp_store=MEMORY")
        db.execute("BEGIN")
        ids = db.execute("""SELECT id FROM session_v2 WHERE parent_id IS NULL
            AND fork_session_id IS NULL AND revert IS NULL AND time_idle IS NOT NULL
            AND (time_busy IS NULL OR time_busy <= time_idle) AND time_compacting IS NULL""")
        for (sid,) in ids:
            if sid == os.getenv("OPENCODE_SESSION_ID") or not re.fullmatch(r"ses_[\w-]{1,160}", sid):
                continue
            directory = root / sid
            if directory.is_symlink() or not (directory / "meter.json").is_file():
                continue
            run = measure(db, directory, model, minimum)
            if run:
                runs.append(run)
    return runs


def percentile(values, p):
    ordered = sorted(values)
    if not ordered:
        return None
    x = (len(ordered) - 1) * p / 100
    lo = int(x)
    return round(ordered[lo] + (ordered[min(lo + 1, len(ordered) - 1)] - ordered[lo]) * (x - lo), 2)


def quartiles(values):
    return [percentile(values, p) for p in (25, 50, 75)]


def summarize(runs):
    steps = [s for run in runs for s in run.steps]
    events = [(r.steps[k - 1], r.steps[k]) for r in runs for k in r.events]
    other = [r.steps[k].total - r.steps[k - 1].total for r in runs for k in r.transitions - r.events.keys()]
    gaps = []
    for run in runs:
        keys = sorted(run.events)
        if len(keys) > 1:
            gaps.append(statistics.median(b - a for a, b in pairwise(keys)))
    drops = [
        statistics.median(100 * (1 - r.steps[k].total / r.steps[k - 1].total) for k in r.events)
        for r in runs
        if r.events
    ]
    return {
        "sessions": len(runs),
        "mixed_sessions": sum(r.mixed for r in runs),
        "steps": len(steps),
        "longest": max((len(r.steps) for r in runs), default=0),
        "tools": sum(s.tools for s in steps),
        "shell": sum(s.shells for s in steps),
        "input_median": percentile([s.total for s in steps], 50),
        "input_p95": percentile([s.total for s in steps], 95),
        "cache_pct": round(100 * sum(s.cached for s in steps) / sum(s.total for s in steps), 2)
        if steps
        else None,
        "completed_compactions": sum(r.compactions["completed"] for r in runs),
        "failed_compactions": sum(r.compactions["failed"] for r in runs),
        "events": len(events),
        "sessions_with_events": len(drops),
        "blocks": sum(sum(r.events.values()) for r in runs),
        "before_quartiles": quartiles([a.total for a, b in events]),
        "after_quartiles": quartiles([b.total for a, b in events]),
        "median_drop": percentile([a.total - b.total for a, b in events], 50),
        "median_drop_pct": percentile([100 * (1 - b.total / a.total) for a, b in events], 50),
        "drops_over_10k": sum(a.total - b.total > 10000 for a, b in events),
        "other_pairs": len(other),
        "other_median_change": percentile(other, 50),
        "other_drops_over_10k": sum(x < -10000 for x in other),
        "session_median_gap_range": [min(gaps), max(gaps)] if gaps else [],
        "session_median_drop_pct_range": [round(min(drops), 2), round(max(drops), 2)] if drops else [],
    }


def horizon(runs, width):
    # Use the same cohort in every bin, not a shrinking set of survivors.
    cohort = [r for r in runs if len(r.steps) >= 2500]
    result = []
    if cohort:
        for start in range(0, 2500, width):
            values = [s.total for r in cohort for s in r.steps[start : start + width]]
            edits = sum(start <= k < start + width for r in cohort for k in r.events)
            result.append([start + width, percentile(values, 50), percentile(values, 95), edits])
    return result


def recovery(runs):
    windows = []
    contributors = 0
    for r in runs:
        previous = len(windows)
        for k in r.events:
            edges = set(range(k - 19, k + 20))
            if edges <= r.transitions and edges.intersection(r.events) == {k}:
                windows.append(r.steps[k - 20 : k + 20])
        contributors += len(windows) > previous
    return {
        "windows": len(windows),
        "sessions": contributors,
        "input": [sum(s.total for w in windows for s in w[i : i + 20]) for i in (0, 20)],
        "uncached": [sum(s.uncached for w in windows for s in w[i : i + 20]) for i in (0, 20)],
        "cache_pct": [
            [i, percentile([100 * w[i + 20].cached / w[i + 20].total for w in windows], 50)]
            for i in range(-1, 20)
        ]
        if windows
        else [],
    }


def report(runs):
    extended = [r for r in runs if len(r.steps) >= 1000]
    return {
        "sample": summarize(runs),
        "extended": summarize(extended),
        "single_model": summarize([r for r in runs if not r.mixed]),
        "horizon_sessions": sum(len(r.steps) >= 2500 for r in runs),
        "horizon_100": horizon(runs, 100),
        "horizon_500": horizon(runs, 500),
        "recovery": recovery(runs),
    }


def main():
    data = Path(os.getenv("XDG_DATA_HOME") or Path.home() / ".local/share")
    state = Path(os.getenv("XDG_STATE_HOME") or Path.home() / ".local/state")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--db", type=Path, default=data / "opencode/opencode.db")
    parser.add_argument("--context", type=Path, default=state / "opencode/context")
    parser.add_argument("--model", required=True, help="Full model ID or final component")
    parser.add_argument("--min-steps", type=int, default=100)
    args = parser.parse_args()
    if args.min_steps < 1:
        parser.error("Choose a positive minimum step count.")
    try:
        runs = collect(args.db, args.context, args.model, args.min_steps)
    except (OSError, sqlite3.Error, ValueError):
        sys.exit("Unable to read OpenCode v2 accounting data or OCM state.")
    if not runs:
        sys.exit("No eligible idle OCM sessions with recorded cache usage.")
    print(json.dumps(report(runs), indent=2, allow_nan=False))


if __name__ == "__main__":
    main()
