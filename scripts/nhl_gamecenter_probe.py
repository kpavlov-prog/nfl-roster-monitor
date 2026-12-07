"""
READ-ONLY probe for official NHL.com Gamecenter links (run by .github/workflows/nhl-gamecenter-probe.yml, manually).

Reads the committed data/events/nhl.json (the current Events window), resolves every NHL event against the official
NHL Web API schedule with exactly the rules of scripts/nhl_gamecenter.py, and PRINTS the result (and writes it to the
GitHub job summary when available). It writes nothing to the repository and stores no mapping.

    python scripts/nhl_gamecenter_probe.py
"""

import importlib.util
import json
import os
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def load_resolver():
    spec = importlib.util.spec_from_file_location("nhl_gamecenter", Path(__file__).resolve().parent / "nhl_gamecenter.py")
    m = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m)
    return m


def get_json(url):   # replaced in tests
    import requests
    r = requests.get(url, timeout=30, headers={"User-Agent": "roster-monitor-events/1.0", "Accept": "application/json"})
    r.raise_for_status()
    return r.json()


def probe(events_path=None, get=None, out=print):
    nhl = load_resolver()
    doc = json.loads(Path(events_path or ROOT / "data" / "events" / "nhl.json").read_text(encoding="utf-8"))
    events = doc.get("events") or []
    before = json.dumps(events, sort_keys=True)
    # previous_by_id = {}: the probe re-resolves every event (it must not lean on stored links)
    result, rep = nhl.resolve(events, {}, get or get_json, persist=False)
    assert json.dumps(result, sort_keys=True) == before, "probe must not change events"
    matched = [r for r in rep["rows"] if r["status"] == "matched"]
    same = sum(1 for r in matched if isinstance(r.get("nhlLink"), str) and r["url"] == nhl.SITE + r["nhlLink"])
    lines = [f"NHL Gamecenter probe (read-only): {len(events)} NHL events in the current Events window "
             f"({doc.get('window', {}).get('fromUTC')} .. {doc.get('window', {}).get('toUTC')})",
             f"NHL schedule requests: {rep['requests']}" + (f"; errors: {' | '.join(rep['errors'])}" if rep["errors"] else ""),
             "counts: " + ", ".join(f"{k} {v}" for k, v in sorted(rep["counts"].items())),
             f"validated URL == {nhl.SITE} + raw gameCenterLink: {same} of {len(matched)} matched", "",
             "| ESPN event | date | away @ home | state | result | NHL game id | raw gameCenterLink (as returned) | proposed NHL.com Gamecenter |",
             "|---|---|---|---|---|---|---|---|"]
    for r in sorted(rep["rows"], key=lambda r: (r["date"] or "", r["eventId"] or "")):
        raw = r.get("nhlLink")   # exactly the official API value, printed as-is (not normalised or rebuilt)
        lines.append(f"| {r['eventId']} | {r['date']} | {r['away']} @ {r['home']} | {r['state']} | {r['status']} | {r['gameId'] or ''} | {'' if raw is None else raw} | {r['url'] or ''} |")
    text = "\n".join(lines)
    out(text)
    summary = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary:
        with open(summary, "a", encoding="utf-8") as f:
            f.write(text + "\n")
    return rep


if __name__ == "__main__":
    rep = probe()
    sys.exit(0)
