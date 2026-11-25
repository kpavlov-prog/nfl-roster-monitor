"""Tests for scripts/build_recent_changes.py (the Hub's compact recent-changes files)."""
import importlib.util
import json
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("build_recent_changes_under_test", ROOT / "scripts" / "build_recent_changes.py")
B = importlib.util.module_from_spec(spec); spec.loader.exec_module(B)


def change(ts, code="BOS", typ="added", name="A Player", **extra):
    return {"timestamp": ts, "teamCode": code, "teamName": code + " Team", "type": typ, "playerName": name, "position": "G", "oldValue": "", "newValue": "ACTIVE", "severity": "low", "source": "x", **extra}


class Build(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(); self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)

    def write(self, league, summary, log):
        (self.root / "data" / league).mkdir(parents=True, exist_ok=True); (self.root / "logs" / league).mkdir(parents=True, exist_ok=True)
        (self.root / "data" / league / "summary.json").write_text(json.dumps(summary), encoding="utf-8")
        if log is not None:
            (self.root / "logs" / league / "all_changes.json").write_text(json.dumps(log), encoding="utf-8")

    def test_window_order_fields_and_reference_time_from_the_data(self):
        log = [change("2026-11-01T08:00:00+00:00", name="Too Old"), change("2026-11-20T08:00:00+00:00", code="NY", typ="removed", name="B"),
               change("2026-11-24T08:00:00+00:00", name="C", confirmedAfterHold=True), change("2026-11-24T08:00:00+00:00", code="ATL", name="D"),
               change("2026-12-30T08:00:00+00:00", name="Future glitch"), "not a dict", {"timestamp": "bad"}]
        self.write("nba", {"lastRunFinished": "2026-11-24T08:45:00+00:00"}, log)
        d = B.build("nba", self.root)
        self.assertEqual([c["playerName"] for c in d["changes"]], ["C", "D", "B"])        # newest first; ties in a fixed order
        self.assertEqual((d["generatedAt"], d["windowDays"], d["inWindow"], d["truncated"]), ("2026-11-24T08:45:00+00:00", 14, 3, False))
        self.assertNotIn("source", d["changes"][0]); self.assertTrue(d["changes"][0]["confirmedAfterHold"])

    def test_cap_and_truncation_flag(self):
        log = [change(f"2026-11-24T{h:02d}:{m:02d}:00+00:00", name=f"P{h}{m}") for h in range(8) for m in range(60)]
        self.write("ncaaf", {"lastRunFinished": "2026-11-24T09:00:00+00:00"}, log)
        d = B.build("ncaaf", self.root)
        self.assertEqual((len(d["changes"]), d["inWindow"], d["truncated"]), (200, 480, True))
        self.assertEqual(d["changes"][0]["timestamp"], "2026-11-24T07:59:00+00:00")

    def test_missing_log_or_summary_gives_an_empty_valid_document(self):
        self.write("ncaab", {"lastRunFinished": "2026-11-25T12:15:19+00:00"}, None)
        self.assertEqual(B.build("ncaab", self.root)["changes"], [])
        self.write("wnba", {}, [change("2026-11-24T08:00:00+00:00")])
        self.assertEqual(B.build("wnba", self.root)["changes"], [])          # no reference time: nothing claimed as recent

    def test_deterministic_and_written_only_when_changed(self):
        self.write("nhl", {"lastRunFinished": "2026-11-24T08:45:00+00:00"}, [change("2026-11-24T08:00:00+00:00")])
        out = self.root / "data" / "nhl" / "recent_changes.json"
        self.assertTrue(B.write_if_changed(out, B.build("nhl", self.root)))
        first = out.read_bytes()
        self.assertFalse(B.write_if_changed(out, B.build("nhl", self.root)))
        self.assertEqual(out.read_bytes(), first)

    def test_failed_write_keeps_the_old_file(self):
        self.write("mlb", {"lastRunFinished": "2026-11-24T08:45:00+00:00"}, [change("2026-11-24T08:00:00+00:00")])
        out = self.root / "data" / "mlb" / "recent_changes.json"; out.write_text("old", encoding="utf-8")
        with mock.patch.object(B.os, "replace", side_effect=OSError("disk full")):
            with self.assertRaises(OSError):
                B.write_if_changed(out, B.build("mlb", self.root))
        self.assertEqual(out.read_text(encoding="utf-8"), "old")
        self.assertEqual([p.name for p in out.parent.iterdir() if p.suffix == ".tmp"], [])

    def test_cli_rejects_unknown_league(self):
        with mock.patch("builtins.print"):
            self.assertEqual(B.main(["x", "xfl"]), 2)


if __name__ == "__main__":
    unittest.main()
