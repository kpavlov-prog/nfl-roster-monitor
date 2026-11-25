"""
Compact recent-changes file for the Sports Hub's Operations section.

    python scripts/build_recent_changes.py <league>

Reads the league's authoritative change log (logs/<league>/all_changes.json) and writes
data/<league>/recent_changes.json: the newest changes of the last WINDOW_DAYS days, at most MAX_CHANGES,
newest first, with the log's own fields unchanged. It is derived data only (never a second source of
truth): the Hub uses it so it does not have to download multi-megabyte logs (NCAAF's is ~20 MB).

Deterministic: the reference time is the league's own summary.json lastRunFinished (not the clock), the
order is fixed (timestamp desc, then team, type, player, values), and the file is rewritten atomically and
only when its content changes. Each league's workflow runs this after its checker, so the file lands in the
same commit as the data it summarises and the seven leagues never write the same file.
"""

import json
import os
import sys
import tempfile
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
LEAGUES = ("nfl", "ncaaf", "nba", "wnba", "ncaab", "mlb", "nhl")
WINDOW_DAYS = 14
MAX_CHANGES = 200
KEEP = ("timestamp", "teamCode", "teamName", "type", "playerName", "position", "oldValue", "newValue", "severity", "confirmedAfterHold", "providerPlayerId")


def parse_time(value):
    try:
        dt = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
        return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)
    except ValueError:
        return None


def load_json(path):
    try:
        return json.loads(Path(path).read_text(encoding="utf-8"))
    except FileNotFoundError:
        return None


def build(league, root=ROOT):
    """The recent-changes document for one league (pure: reads files, writes nothing)."""
    summary = load_json(root / "data" / league / "summary.json") or {}
    reference = parse_time(summary.get("lastRunFinished"))
    log = load_json(root / "logs" / league / "all_changes.json")
    if not isinstance(log, list):
        log = []
    changes = []
    if reference is not None:
        start = reference - timedelta(days=WINDOW_DAYS)
        for c in log:
            if not isinstance(c, dict):
                continue
            t = parse_time(c.get("timestamp"))
            if t is None or not (start <= t <= reference + timedelta(minutes=5)):
                continue
            changes.append({k: c[k] for k in KEEP if k in c})
    changes.sort(key=lambda c: (c.get("timestamp", ""), c.get("teamCode", ""), c.get("type", ""), c.get("playerName", ""), str(c.get("oldValue", "")), str(c.get("newValue", ""))), reverse=True)
    return {
        "league": league,
        "generatedAt": summary.get("lastRunFinished"),   # the data's own time, so the output is reproducible
        "windowDays": WINDOW_DAYS,
        "inWindow": len(changes),
        "truncated": len(changes) > MAX_CHANGES,
        "changes": changes[:MAX_CHANGES],
    }


def write_if_changed(path, doc):
    path = Path(path)
    text = json.dumps(doc, indent=1, ensure_ascii=False) + "\n"
    if path.exists() and path.read_text(encoding="utf-8") == text:
        return False
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}.", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(text)
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except FileNotFoundError:
            pass
        raise
    return True


def main(argv):
    if len(argv) != 2 or argv[1] not in LEAGUES:
        print(f"usage: build_recent_changes.py <{'|'.join(LEAGUES)}>")
        return 2
    league = argv[1]
    doc = build(league)
    changed = write_if_changed(ROOT / "data" / league / "recent_changes.json", doc)
    print(f"{league}: {len(doc['changes'])} recent changes ({doc['inWindow']} in {WINDOW_DAYS} days){' written' if changed else ', unchanged'}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
