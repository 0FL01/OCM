"""Synthetic, offline regression tests. No OpenCode installation required."""

import json
import os
import sqlite3
import tempfile
import unittest
import xml.etree.ElementTree as ET
from collections import Counter
from pathlib import Path
from unittest.mock import patch

import analyze
import render


class SessionTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.db_path = self.root / "test #1.db"
        self.db = sqlite3.connect(self.db_path)
        self.addCleanup(self.db.close)
        self.db.executescript("""
            CREATE TABLE session_v2(id, parent_id, fork_session_id, revert, time_idle, time_busy, time_compacting);
            CREATE TABLE session_message(session_id, seq, id, type, time_created, data);
            CREATE TABLE session_part(session_id, message_id, type, data);
        """)
        self.session("ses_private")

    def session(self, sid, parent=None, fork=None, revert=None, idle=2, busy=1, compacting=None):
        self.sid = sid
        self.db.execute(
            "INSERT INTO session_v2 VALUES(?,?,?,?,?,?,?)",
            (sid, parent, fork, revert, idle, busy, compacting),
        )
        self.blocks = self.root / sid / "archive/blocks"
        self.blocks.mkdir(parents=True)
        (self.root / sid / "meter.json").write_text("not parsed")

    def step(self, seq, tokens=100, kind="assistant", tool="shell", status="completed", **extra):
        start = seq * 10000
        message = {
            "time": {"created": start, "completed": start + 1000},
            "model": {"id": "local/example", "variant": "high", "providerID": "private"},
            "finish": "tool-calls",
            "tokens": {"input": tokens, "cache": {"read": 30, "write": 10}},
            "text": "private message",
            "status": status,
            **extra,
        }
        self.db.execute(
            "INSERT INTO session_message VALUES(?,?,?,?,?,?)",
            (self.sid, seq, str(seq), kind, start, json.dumps(message)),
        )
        if kind == "assistant":
            data = {"name": tool, "state": {"status": status, "input": {"command": "private command"}}}
            self.db.execute(
                "INSERT INTO session_part VALUES(?,?,?,?)", (self.sid, str(seq), "tool", json.dumps(data))
            )

    def block(self, seq, offset=50, name="test"):
        f = self.blocks / (name + ".txt")
        f.write_bytes(b"\xffprivate archive")
        ns = (seq * 10000 + 1000 + offset) * 1_000_000
        os.utime(f, ns=(ns, ns))

    def runs(self, minimum=1, model="example"):
        self.db.commit()
        return analyze.collect(self.db_path, self.root, model, minimum)

    def test_edit_identification_does_not_depend_on_drop(self):
        self.step(1, 100)
        self.step(2, 50000)
        self.block(2)
        self.block(2, 100, "second")
        self.step(3, kind="user")  # queued after the confirming request
        self.step(4, 50000)
        self.step(5, 100)
        self.block(5, 5000, "too-late")
        self.db.commit()
        before = self.db_path.read_bytes()
        report = analyze.report(self.runs())
        self.assertEqual(self.db_path.read_bytes(), before)
        self.assertNotIn("private", json.dumps(report))
        sample = report["sample"]
        self.assertEqual(sample["events"], 1)
        self.assertEqual(sample["blocks"], 2)
        self.assertEqual(sample["before_quartiles"], [140, 140, 140])
        self.assertEqual(sample["median_drop"], -49900)
        self.assertEqual(sample["other_pairs"], 1)
        self.assertEqual(sample["other_drops_over_10k"], 1)
        self.assertEqual(report["extended"]["sessions"], 0)
        self.assertEqual(report["recovery"]["cache_pct"], [])
        self.assertFalse(self.runs(5))
        self.assertFalse(self.runs(model="other/example"))

    def test_boundaries_and_model_switches(self):
        self.step(1)
        self.step(2, kind="user")
        self.step(3)
        self.step(4, kind="compaction", status="completed")
        self.step(5)
        self.step(6, error={"type": "aborted"})
        self.step(7)
        self.step(8, model={"id": "other"})
        self.step(9)
        self.step(10, model={"id": "local/example", "variant": "medium"})
        self.step(11)
        self.step(12, finish="error")
        self.step(13, tool="read")
        self.step(14, status="error")
        self.step(15)
        for k in range(1, 16):
            self.block(k, name=str(k))
        (run,) = self.runs()
        self.assertTrue(run.mixed)
        self.assertEqual(len(run.steps), 10)
        self.assertEqual(len(run.transitions), 2)
        self.assertFalse(run.events)

    def test_archive_timing_is_bounded_by_next_call_even_when_it_fails(self):
        self.step(1)
        self.step(2)
        self.block(2, 100)
        self.step(3, time={"created": 21100, "completed": 22000}, finish="error")
        self.step(4)
        self.step(5)
        self.block(5, 0, "on-boundary")
        (run,) = self.runs()
        self.assertEqual(run.events, Counter({3: 1}))

    def test_meter_files_are_required_and_archive_symlinks_are_ignored(self):
        self.step(1)
        self.step(2)
        self.block(2)
        target = self.root / "unrelated"
        self.blocks.rename(target)
        self.blocks.symlink_to(target, target_is_directory=True)
        (run,) = self.runs()
        self.assertFalse(run.events)
        (self.root / self.sid / "meter.json").unlink()
        self.assertFalse(self.runs())

    def test_scope_and_compaction(self):
        self.step(1)
        self.step(2, kind="compaction", status="completed")
        self.step(3)
        self.step(4, kind="compaction", status="failed")
        self.step(5)
        self.step(6, kind="compaction", status="completed")
        for sid, kwargs in [
            ("child", {"parent": "p"}),
            ("fork", {"fork": "f"}),
            ("busy", {"busy": 3}),
            ("revert", {"revert": "{}"}),
            ("compact", {"compacting": 1}),
            ("current", {}),
        ]:
            self.session("ses_" + sid, **kwargs)
            self.step(1)
        with patch.dict(os.environ, OPENCODE_SESSION_ID="ses_current"):
            (run,) = self.runs()
        self.assertEqual(run.compactions, Counter(completed=1, failed=1))
        self.assertEqual(run.transitions, set())


class AggregateTest(unittest.TestCase):
    def test_balanced_recovery_requires_an_uninterrupted_window(self):
        a, b = analyze.Step(10, 90, 1, 1), analyze.Step(40, 10, 1, 1)
        r = analyze.Run([a] * 20 + [b] * 20, set(range(1, 40)), Counter({20: 5}), Counter(), False)
        result = analyze.recovery([r])
        self.assertEqual(result["input"], [2000, 1000])
        self.assertEqual(result["uncached"], [200, 800])
        self.assertEqual(result["cache_pct"][:2], [[-1, 90], [0, 20]])
        r.events[30] = 1
        self.assertFalse(analyze.recovery([r])["windows"])
        del r.events[30]
        r.transitions.remove(39)
        self.assertFalse(analyze.recovery([r])["windows"])

    def test_horizon_uses_one_fixed_cohort(self):
        def run(n, t):
            return analyze.Run(
                [analyze.Step(t, 0, 1, 1)] * n, set(), Counter({499: 2, 500: 1}), Counter(), False
            )

        bins = analyze.horizon([run(2501, 10), run(2500, 30), run(2499, 999)], 500)
        self.assertEqual(bins[0], [500, 20, 30, 2])
        self.assertEqual(bins[1], [1000, 20, 30, 2])
        self.assertEqual(bins[-1], [2500, 20, 30, 0])

    def test_published_figures_match_numeric_snapshot(self):
        data = json.loads((render.HERE / "observations.json").read_text())

        def check(value):
            if isinstance(value, dict):
                for v in value.values():
                    check(v)
            elif isinstance(value, list):
                for v in value:
                    check(v)
            else:
                self.assertIsInstance(value, (float, int))

        check(data)
        self.assertEqual(sum(r[3] for r in data["horizon_100"]), sum(r[3] for r in data["horizon_500"]))
        for name, svg in render.charts().items():
            ET.fromstring(svg)
            self.assertEqual((render.ASSETS / name).read_text(), svg)
