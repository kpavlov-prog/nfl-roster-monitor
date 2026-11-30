"""
Check data/events/statbroadcast_teams.json (StatBroadcast university shortcuts) and report its coverage.

One entry per university, keyed by ESPN team id (shared by the university's NCAAF and NCAAB teams).

    python scripts/statbroadcast_teams_report.py             # mapped universities, ignored entries, warnings
    python scripts/statbroadcast_teams_report.py --missing   # also list every university without a shortcut
    python scripts/statbroadcast_teams_report.py --current-games [--csv checklist.csv]
        # the current Games window (data/events/upcoming.json): NCAAF / NCAAB / combined games with both, one or no
        # university shortcut, then one row per monitored university in the window (most games first) with its
        # NCAAF / NCAAB codes and game counts; the CSV has blank URL / notes columns to fill in
    python scripts/statbroadcast_teams_report.py --current-games --worksheet batch.csv --min-games NCAAF=1 --min-games NCAAB=4
        # a collection batch: the universities with at least that many NCAAF or NCAAB games in the window, A-Z

Local only: reads the mapping, data/ncaaf|ncaab/status.json and upcoming.json; makes no network request
(StatBroadcast is never fetched). Entries are accepted by the same rules the Events run uses. Exit code 1 when any
entry would be ignored, so a typo is noticed before it is pushed.
"""

import argparse
import csv
import importlib.util
import re
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
_spec = importlib.util.spec_from_file_location("check_upcoming_events", HERE / "check_upcoming_events.py")
E = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(E)

COLUMNS = ["ESPN team ID", "University", "NCAAF code", "NCAAB code", "NCAAF games", "NCAAB games", "StatBroadcast URL", "Status", "Notes"]


def file_names():
    """{id: "name" as written in the mapping file} (informational; only used for the mismatch warning)."""
    raw = E.load_json(E.OUT / E.STATBROADCAST_TEAMS_FILE)
    return {k: str(v.get("name") or "") for k, v in raw.items() if isinstance(v, dict)} if isinstance(raw, dict) else {}


def norm(s):
    return re.sub(r"[^a-z0-9]+", " ", s.lower()).strip()


def warnings(accepted, universities):
    """Name mismatches (a likely mistyped id) and one URL used by two universities (a likely conflict)."""
    out, names = [], file_names()
    for tid in accepted:
        given, espn = names.get(tid, ""), (universities.get(tid) or {}).get("name", "")
        if given and espn and norm(given) not in norm(espn):
            out.append(f"WARNING {tid}: name in the file {given!r} does not match ESPN's {espn!r}; check the id")
    users = {}
    for tid, url in accepted.items():
        users.setdefault(url, []).append(tid)
    for url, ids in sorted(users.items()):
        if len(ids) > 1:
            who = ", ".join(f"{i} {(universities.get(i) or {}).get('name', '')}".strip() for i in ids)
            out.append(f"CONFLICT {url} is mapped to more than one university: {who}")
    return out


def current_window(accepted, universities):
    """(university rows, coverage per league + combined, schedule time) for the current window."""
    doc = E.load_json(E.OUT / "upcoming.json") or {}
    rows = {}
    coverage = {k: {"games": 0, "both": 0, "one": 0, "none": 0} for k in ("ncaaf", "ncaab", "all")}
    for ev in doc.get("events") or []:
        key = ev.get("leagueKey")
        if key not in E.STATBROADCAST_LEAGUES:
            continue
        mapped = 0
        for side in (ev.get("awayTeam") or {}, ev.get("homeTeam") or {}):
            tid = str(side.get("id") or "")
            mapped += tid in accepted
            if not side.get("rosterCode") or not E.TEAM_ID.fullmatch(tid):
                continue                          # only our monitored universities get a checklist row
            u = universities.get(tid) or {}
            r = rows.setdefault(tid, {"id": tid, "name": u.get("name") or side.get("name") or tid, "ncaaf": u.get("ncaaf"), "ncaab": u.get("ncaab"),
                                      "games": {"ncaaf": 0, "ncaab": 0}, "url": accepted.get(tid, "")})
            r["games"][key] += 1
        for k in (key, "all"):
            coverage[k]["games"] += 1
            coverage[k]["both" if mapped == 2 else "one" if mapped == 1 else "none"] += 1
    ordered = sorted(rows.values(), key=lambda r: (-(r["games"]["ncaaf"] + r["games"]["ncaab"]), r["name"].lower()))
    return ordered, coverage, doc.get("generatedAt")


def csv_row(r):
    return [r["id"], r["name"], r["ncaaf"] or "", r["ncaab"] or "", r["games"]["ncaaf"], r["games"]["ncaab"], r["url"],
            "mapped" if r["url"] else "missing", ""]


def write_csv(path, rows):
    with open(path, "w", newline="", encoding="utf-8-sig") as f:
        w = csv.writer(f)
        w.writerow(COLUMNS)
        for r in rows:
            w.writerow(csv_row(r))


def checklist(accepted, universities, out, csv_path=None, worksheet=None, min_games=None):
    rows, coverage, generated = current_window(accepted, universities)
    out(f"Current Games window (schedule generated {generated}):")
    for k, label in (("ncaaf", "NCAAF"), ("ncaab", "NCAAB"), ("all", "Combined")):
        c = coverage[k]
        out(f"  {label} games: {c['games']}; both university shortcuts {c['both']}, one {c['one']}, none {c['none']}")
    mapped = [r for r in rows if r["url"]]
    out(f"  Monitored universities in the window: {len(rows)}; mapped {len(mapped)}, still missing {len(rows) - len(mapped)}")
    out("")
    out(f"{'ESPN id':<8} {'University':<34} {'NCAAF':<6} {'NCAAB':<6} {'F gm':>4} {'B gm':>4}  Mapped")
    for r in rows:
        out(f"{r['id']:<8} {r['name'][:34]:<34} {r['ncaaf'] or '-':<6} {r['ncaab'] or '-':<6} {r['games']['ncaaf']:>4} {r['games']['ncaab']:>4}  {'yes' if r['url'] else 'no'}")
    if csv_path:
        write_csv(csv_path, rows)
        out(f"\nChecklist written to {csv_path}")
    if worksheet:
        picked = sorted((r for r in rows if any(r["games"][k.lower()] >= n for k, n in min_games.items())), key=lambda r: r["name"].lower())
        write_csv(worksheet, picked)
        out(f"\nWorksheet written to {worksheet}: {len(picked)} universities")
    return rows, coverage


def main(argv=None, out=print):
    ap = argparse.ArgumentParser()
    ap.add_argument("--missing", action="store_true", help="list every university in our team lists without a shortcut")
    ap.add_argument("--current-games", action="store_true", help="coverage and checklist for the current Games window")
    ap.add_argument("--csv", help="with --current-games: also write the checklist to this CSV file")
    ap.add_argument("--worksheet", help="with --current-games: write a collection batch (chosen by --min-games) to this CSV file")
    ap.add_argument("--min-games", action="append", default=[], metavar="LEAGUE=N",
                    help="worksheet selection, e.g. NCAAF=1 NCAAB=4: universities with at least N games in either")
    a = ap.parse_args(argv)
    min_games = {}
    for item in a.min_games:
        league, _, n = item.partition("=")
        if league not in ("NCAAF", "NCAAB") or not n.isdigit():
            ap.error(f"--min-games expects NCAAF=N or NCAAB=N, got {item!r}")
        min_games[league] = int(n)
    if a.worksheet and not min_games:
        ap.error("--worksheet needs at least one --min-games")
    accepted, rejected = E.load_statbroadcast_teams()
    universities = E.college_universities() or {}
    out(f"Mapped universities: {len(accepted)} of {len(universities)} in our NCAAF / NCAAB team lists")
    for line in warnings(accepted, universities):
        out(line)
    for tid, reason in rejected:
        out(f"IGNORED {tid}: {reason}")
    if a.current_games:
        out("")
        checklist(accepted, universities, out, a.csv, a.worksheet, min_games)
    elif a.missing:
        for tid, u in sorted(universities.items(), key=lambda kv: kv[1]["name"].lower()):
            if tid not in accepted:
                out(f"  missing {tid:<8} {u['name']:<34} NCAAF {u['ncaaf'] or '-':<6} NCAAB {u['ncaab'] or '-'}")
    return 1 if rejected else 0


if __name__ == "__main__":
    sys.exit(main())
