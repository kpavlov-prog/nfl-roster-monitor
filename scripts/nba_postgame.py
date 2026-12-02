"""
NBA official postgame Game Books (phase 1: NBA only).

What it does
    For each NBA game in data/events/nba.json it tries to establish the official NBA game (NBA game id) and, once the
    game is Final, the official NBA Game Book PDF. The result is written to data/events/postgame_reports.json, which
    the Games page reads. The browser never contacts NBA: discovery happens only here (Events Check, a manual run, or
    a future postgame-only job), so one auditable lookup serves every visitor.

Official sources only (never ESPN for anything in this feature)
    Game identity   an official NBA schedule record: gameId, date (US Eastern), away / home NBA tricodes, status.
                    Records come from a ScheduleResolver, so the source can be swapped without touching the rest:
                      FixtureScheduleResolver  data/events/nba_schedule_fixture.json (default; frozen official
                                               records with provenance - see that file)
                      LiveScheduleResolver     NBA's schedule feed (cdn.nba.com scheduleLeagueV2.json). Off unless
                                               NBA_SCHEDULE_SOURCE=live; any refusal (e.g. HTTP 403) means no mapping,
                                               never a guess. Never retried with other headers.
                    Our event (date + away + home) is only the lookup key: an event is matched when exactly one official
                    record has the same US Eastern date and the same away and home teams (and, for a Final game whose
                    official record has a final score, the same score). Ambiguous or missing -> no
                    mapping, nothing attached (fail closed). The NBA game id is stored apart from our event id.
    Official page   https://www.nba.com/game/<NBA game id> (the id route, confirmed by the operator to open the game's
                    official page; no team slugs are built).
    Game Book       candidate https://statsdmz.nba.com/pdfs/<YYYYMMDD>/<YYYYMMDD>_<AWAY><HOME>_book.pdf, built only from
                    the official record (its date and tricodes). A candidate is a hint, never proof: it is accepted
                    only after a ranged GET (first 1 KB, the PDF is never downloaded) that answers 200/206 with
                    Content-Type application/pdf and a body starting with "%PDF-". Redirects are followed by hand and
                    only to allow-listed NBA hosts, and the final host must be statsdmz.nba.com. 404 = not published
                    yet (pending); anything else unexpected = a retryable error that never removes a stored result.

Report states (per NBA game; the page derives what to show from these plus the game's own Final state)
    not_applicable  mapped, game not Final yet (lets the page offer NBA.com the moment the game ends)
    waiting         Final, first lookup not due yet (grace after Final)
    pending         looked up, Game Book not published yet
    available       verified Game Book stored; never looked up again
    error           lookup failed for a temporary reason (network / unexpected answer); retried later
    unmatched       Final, but no official NBA record matches it (no NBA game id, no NBA.com page, no Game Book);
                    re-checked against the official records on every run while inside the discovery window

Timing (relative to firstFinalAt, the first run that saw the game Final)
    first lookup at +2 min (no grace when the game started long enough ago that it surely ended earlier), retries at
    +5, +10, +20, +30 min, then at most every 30 min until 72 h after Final, then at most every 12 h while the game is
    inside the discovery window (default: today + the previous 30 days); after that an unresolved game is dropped.
    A verified Game Book is kept permanently and never requested again. With the current 6-hourly Events Check the first lookup happens at that run, not 2 minutes after Final:
    the 2-minute rhythm needs a frequent postgame-only job (see .github/workflows/nba-postgame.yml, manual only).

Usage (python scripts/nba_postgame.py --help)
    (no option)          normal run: discovery and validation, including network requests (statsdmz.nba.com Game
                         Book checks; NBA's schedule feed only with NBA_SCHEDULE_SOURCE=live); writes
                         data/events/postgame_reports.json when it changed
    --dry-run            the same discovery and validation, INCLUDING the network requests, but writes nothing
    --no-network         zero external requests: official records from the fixture only, stored report state only,
                         no Game Book lookups; writes nothing unless --write is given too
    --no-network --write fixture-only refresh of the mapping (new NBA games get their NBA game id / NBA.com page;
                         Game Book states are left exactly as stored)
    --days-back N        discovery window: today + the previous N calendar days (default 30; 0 = today only).
                         Resolved Game Books are kept permanently and never requested again, whatever their date.
    --max-lookups N      at most N Game Book lookups per run, one at a time (default 40)
    NBA_SCHEDULE_SOURCE=live is ignored with --no-network (the fixture is used).
"""

import json
import os
import re
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import urljoin, urlsplit
import importlib.util as _ilu

_aspec = _ilu.spec_from_file_location("postgame_audit_nba", Path(__file__).resolve().parent / "postgame_audit.py")
AUDIT = _ilu.module_from_spec(_aspec)
_aspec.loader.exec_module(AUDIT)          # timing + audit history (observed facts only; additive fields)

try:
    from zoneinfo import ZoneInfo
    EASTERN = ZoneInfo("America/New_York")
except Exception:                      # pragma: no cover - zoneinfo is in the standard library on 3.9+
    EASTERN = None

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "data" / "events"
REPORTS_FILE = "postgame_reports.json"
FIXTURE_FILE = "nba_schedule_fixture.json"
USER_AGENT = "roster-monitor-events/1.0"

# hosts this feature may talk to or follow a redirect to; the Game Book itself must be on GAMEBOOK_HOST
ALLOWED_HOSTS = frozenset({"www.nba.com", "cdn.nba.com", "statsdmz.nba.com"})
GAMEBOOK_HOST = "statsdmz.nba.com"
OFFICIAL_PAGE = "https://www.nba.com/game/{gid}"
SCHEDULE_URL = "https://cdn.nba.com/static/json/staticData/scheduleLeagueV2.json"
NBA_GAME_ID = re.compile(r"^00\d{8}$")
TRICODE = re.compile(r"^[A-Z]{3}$")
GAMEBOOK_URL = re.compile(r"^https://statsdmz\.nba\.com/pdfs/(\d{8})/\1_([A-Z]{3})([A-Z]{3})_book\.pdf$")

GRACE = timedelta(minutes=2)
RETRY_AFTER = [timedelta(minutes=m) for m in (2, 5, 10, 20, 30)]
LATER_EVERY = timedelta(minutes=30)
STOP_AFTER = timedelta(hours=72)     # after this, an unresolved game is re-checked at most every LATE_EVERY (while in the window)
LATE_EVERY = timedelta(hours=12)
DAYS_BACK = 30                        # discovery window: today + the previous 30 calendar days (US Eastern NBA game dates)
LONG_AGO = timedelta(hours=4)          # a game first seen Final this long after its start ended earlier: no grace
MAX_LOOKUPS_PER_RUN = 40              # sequential, REQUEST_PAUSE apart; a larger backfill continues on the next run
REQUEST_PAUSE = 1.0
MAX_REDIRECTS = 3

# our schedule's team codes -> NBA tricodes (30 teams; anything else is not matched). Only a lookup key for the
# official record: every URL is built from the official record's own tricodes.
TEAM_TO_NBA = {
    "ATL": "ATL", "BOS": "BOS", "BKN": "BKN", "CHA": "CHA", "CHI": "CHI", "CLE": "CLE", "DAL": "DAL", "DEN": "DEN",
    "DET": "DET", "GS": "GSW", "HOU": "HOU", "IND": "IND", "LAC": "LAC", "LAL": "LAL", "MEM": "MEM", "MIA": "MIA",
    "MIL": "MIL", "MIN": "MIN", "NO": "NOP", "NY": "NYK", "OKC": "OKC", "ORL": "ORL", "PHI": "PHI", "PHX": "PHX",
    "POR": "POR", "SAC": "SAC", "SA": "SAS", "TOR": "TOR", "UTAH": "UTA", "WSH": "WAS",
}
NBA_TRICODES = frozenset(TEAM_TO_NBA.values())


def now_utc():
    return datetime.now(timezone.utc).replace(microsecond=0)


def iso(dt):
    return dt.astimezone(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z") if dt else None


def parse_iso(value):
    try:
        return datetime.fromisoformat(str(value).replace("Z", "+00:00")).astimezone(timezone.utc)
    except (TypeError, ValueError):
        return None


def eastern_date(dt):
    """US Eastern calendar date (the NBA's game date and the Game Book folder) of a UTC time."""
    if EASTERN is not None:
        return dt.astimezone(EASTERN).date().isoformat()
    return (dt - timedelta(hours=5)).date().isoformat()         # pragma: no cover


# ---------------------------------------------------------------- official game records

def clean_record(raw):
    """An official schedule record {gameId, date, away, home, status} or None (anything malformed is dropped)."""
    if not isinstance(raw, dict):
        return None
    gid, d, a, h = str(raw.get("gameId") or ""), str(raw.get("date") or ""), str(raw.get("away") or ""), str(raw.get("home") or "")
    if not NBA_GAME_ID.match(gid) or not re.match(r"^\d{4}-\d{2}-\d{2}$", d) or a not in NBA_TRICODES or h not in NBA_TRICODES or a == h:
        return None
    fs = re.match(r"^(\d{1,3})-(\d{1,3})$", str(raw.get("finalScore") or ""))
    return {"gameId": gid, "date": d, "away": a, "home": h, "status": str(raw.get("status") or "")[:20],
            "finalScore": (int(fs.group(1)), int(fs.group(2))) if fs else None}


class ScheduleResolver:
    """Official NBA schedule records; subclasses only provide records()."""

    source = "none"

    def records(self):
        return []

    def resolve(self, date, away, home):
        """(record, None) for exactly one official game with this US Eastern date and away / home tricodes, else
        (None, reason). Never a near match: wrong date, swapped teams or two candidates all fail closed."""
        same = [r for r in self.records() if r["date"] == date and r["away"] == away and r["home"] == home]
        if len(same) == 1:
            return same[0], None
        if len(same) > 1:
            return None, "ambiguous"
        swapped = [r for r in self.records() if r["date"] == date and r["away"] == home and r["home"] == away]
        return None, ("home/away do not match" if swapped else "no official record")


class FixtureScheduleResolver(ScheduleResolver):
    """Frozen official records from data/events/nba_schedule_fixture.json ({"games": [...]}). Missing / bad file = none."""

    source = "fixture"

    def __init__(self, path):
        self.path, self._records = Path(path), None

    def records(self):
        if self._records is None:
            try:
                doc = json.loads(self.path.read_text(encoding="utf-8"))
            except (FileNotFoundError, ValueError):
                doc = {}
            games = doc.get("games") if isinstance(doc, dict) else None
            recs = [clean_record(g) for g in (games if isinstance(games, list) else [])]
            ids = [r["gameId"] for r in recs if r]
            self._records = [r for r in recs if r and ids.count(r["gameId"]) == 1]     # a duplicated id is dropped
        return self._records


def records_from_league_schedule(doc):
    """Official records from NBA's scheduleLeagueV2.json (leagueSchedule.gameDates[].games[]). A record is kept only
    when its gameCode ("YYYYMMDD/AWAYHOME") agrees with its own Eastern date and away / home tricodes."""
    out = []
    dates = (((doc or {}).get("leagueSchedule") or {}).get("gameDates")) if isinstance(doc, dict) else None
    for gd in dates if isinstance(dates, list) else []:
        for g in (gd.get("games") if isinstance(gd, dict) and isinstance(gd.get("games"), list) else []):
            if not isinstance(g, dict):
                continue
            away, home = (g.get("awayTeam") or {}).get("teamTricode"), (g.get("homeTeam") or {}).get("teamTricode")
            code = str(g.get("gameCode") or "")
            m = re.match(r"^(\d{4})(\d{2})(\d{2})/([A-Z]{3})([A-Z]{3})$", code)
            if not m or m.group(4) != away or m.group(5) != home:
                continue
            day = f"{m.group(1)}-{m.group(2)}-{m.group(3)}"
            est = str(g.get("gameDateEst") or "")[:10]
            if est and est != day:
                continue
            final = g.get("gameStatus") == 3
            score = f"{(g.get('awayTeam') or {}).get('score')}-{(g.get('homeTeam') or {}).get('score')}" if final else None
            rec = clean_record({"gameId": g.get("gameId"), "date": day, "away": away, "home": home, "status": g.get("gameStatusText"), "finalScore": score})
            if rec:
                out.append(rec)
    return out


class LiveScheduleResolver(ScheduleResolver):
    """NBA's official schedule feed. Fetched once per run with our normal client name; a refusal is not worked around."""

    source = "live"

    def __init__(self, fetch_json):
        self.fetch_json, self._records, self.error = fetch_json, None, None

    def records(self):
        if self._records is None:
            try:
                self._records = records_from_league_schedule(self.fetch_json(SCHEDULE_URL))
            except Exception as e:          # 403 / network / bad JSON: no mapping this run
                self._records, self.error = [], str(e)[:120]
        return self._records


def default_resolver():
    if os.environ.get("NBA_SCHEDULE_SOURCE") == "live":
        return LiveScheduleResolver(fetch_json)
    return FixtureScheduleResolver(OUT / FIXTURE_FILE)


def fetch_json(url):   # replaced in tests
    import requests
    host = urlsplit(url).hostname
    if urlsplit(url).scheme != "https" or host not in ALLOWED_HOSTS:
        raise ValueError("host not allowed")
    r = requests.get(url, timeout=30, allow_redirects=False, headers={"User-Agent": USER_AGENT, "Accept": "application/json"})
    r.raise_for_status()
    return r.json()


# ---------------------------------------------------------------- Game Book

def official_page(game_id):
    return OFFICIAL_PAGE.format(gid=game_id) if NBA_GAME_ID.match(str(game_id)) else None


def gamebook_candidate(record):
    """The statsdmz path for an official record (its own date and tricodes) - a hint to verify, never proof."""
    if not record:
        return None
    ymd = record["date"].replace("-", "")
    url = f"https://{GAMEBOOK_HOST}/pdfs/{ymd}/{ymd}_{record['away']}{record['home']}_book.pdf"
    return url if GAMEBOOK_URL.match(url) else None


def http_head_bytes(url):   # replaced in tests: (status, headers{lower: value}, first bytes)
    import requests
    with requests.get(url, timeout=20, stream=True, allow_redirects=False,
                      headers={"User-Agent": USER_AGENT, "Range": "bytes=0-1023", "Accept": "application/pdf"}) as r:
        body = b""
        if r.status_code in (200, 206):
            for chunk in r.iter_content(1024):
                body += chunk
                if len(body) >= 1024:
                    break
        return r.status_code, {k.lower(): v for k, v in r.headers.items()}, body[:1024]


def verify_gamebook(url, record, fetch=None, meta=None):
    """("available", url) | ("pending", None) | ("error", reason). Accepts only a real PDF on statsdmz.nba.com for
    exactly this official game (date + away + home in the path), reached without leaving the allow-listed hosts."""
    fetch = fetch or http_head_bytes
    m = GAMEBOOK_URL.match(str(url or ""))
    if not m or not record or m.group(1) != record["date"].replace("-", "") or m.group(2) != record["away"] or m.group(3) != record["home"]:
        return "error", "candidate does not match the official game"
    current = url
    for _ in range(MAX_REDIRECTS + 1):
        try:
            status, headers, body = fetch(current)
        except Exception as e:
            return "error", "network: " + type(e).__name__
        if status in (301, 302, 303, 307, 308):
            nxt = urljoin(current, headers.get("location", ""))
            p = urlsplit(nxt)
            if p.scheme != "https" or p.hostname not in ALLOWED_HOSTS or p.username or p.port:
                return "error", "redirect to a host that is not allowed"
            current = nxt
            continue
        if status in (404, 410):
            return "pending", None
        if status not in (200, 206):
            return "error", f"HTTP {status}"
        if urlsplit(current).hostname != GAMEBOOK_HOST or not GAMEBOOK_URL.match(current):
            return "error", "resolved outside the Game Book host"
        ctype = headers.get("content-type", "").split(";")[0].strip().lower()
        if ctype != "application/pdf" or not body.startswith(b"%PDF-"):
            return "error", "not a PDF"
        if meta is not None:
            meta["lastModified"] = AUDIT.last_modified_iso(headers)        # the PDF server's own timestamp
        return "available", current
    return "error", "too many redirects"


# ---------------------------------------------------------------- state

OFFICIAL_KEY = "nba-official:{gid}"     # report key for an official Final record that has no event in our schedule window


def window(now, days_back):
    """(first, last) US Eastern dates of the discovery window: today and the days_back calendar days before it."""
    last = eastern_date(now)
    first = (datetime.fromisoformat(last) - timedelta(days=max(0, int(days_back)))).date().isoformat()
    return first, last


def _is_final(ev):
    st = ev.get("status") or {}
    return st.get("state") == "post" and st.get("completed") is True and not st.get("postponed") and not st.get("cancelled")


def _due(entry, now, long_ago):
    """Is a Game Book lookup due now for a Final game? long_ago: the game surely ended well before it was first seen."""
    first = parse_iso(entry.get("firstFinalAt")) or now
    attempts = int(entry.get("attempts") or 0)
    if attempts == 0:
        return long_ago or now >= first + GRACE
    if attempts < len(RETRY_AFTER):
        return now >= first + RETRY_AFTER[attempts]
    last = parse_iso(entry.get("lastCheckedAt"))
    every = LATER_EVERY if now - first <= STOP_AFTER else LATE_EVERY
    return last is None or now - last >= every


def _resolved(e):
    return isinstance(e, dict) and e.get("status") == "available" and bool(e.get("gameBookUrl")) and bool(e.get("nbaGameId"))


def update(events, previous, now=None, resolver=None, fetch=None, pause=REQUEST_PAUSE, log=print, network=True, days_back=None, max_lookups=None):
    """New reports {key: entry} and a summary.

    Discovery window: NBA Finals whose NBA game date (US Eastern) is today or up to days_back calendar days before
    (default DAYS_BACK = 30; 0 = today only). Candidates, in that window:
      - Final NBA events in our schedule (key = our event id)
      - stored reports not resolved yet (pending / waiting / error / unmatched), retried from their stored date and teams
      - official Final records with no event in our schedule (key = "nba-official:<NBA game id>")
    A resolved Game Book (AVAILABLE) is kept forever - also after it leaves the window - and is never requested again:
    it is recognised by key or by NBA game id before any request. Mapped games that are not Final yet are stored as
    not_applicable (the page can offer NBA.com the moment they end). Unmatched Finals are stored as "unmatched" (no NBA
    game id, no NBA.com, no guessed link) and re-checked against the official records on every run. Lookups are
    sequential, paced, and at most max_lookups per run. network=False: no lookup at all (states stay as stored)."""
    now = now or now_utc()
    resolver = resolver or default_resolver()
    days_back = DAYS_BACK if days_back is None else int(days_back)
    cap = MAX_LOOKUPS_PER_RUN if max_lookups is None else int(max_lookups)
    first_day, last_day = window(now, days_back)
    in_window = lambda d: isinstance(d, str) and first_day <= d <= last_day
    prev = previous if isinstance(previous, dict) else {}
    resolved_by_gid = {e["nbaGameId"]: e for e in prev.values() if _resolved(e)}
    records = resolver.records()
    source_down = not records
    summary = {"window": [first_day, last_day], "daysBack": days_back, "sourceDown": source_down, "finals": 0, "mapped": 0, "available": 0, "pending": 0,
               "waiting": 0, "error": 0, "unmatched": 0, "skippedResolved": 0, "keptOutsideWindow": 0, "lookups": 0, "unmatchedGames": []}
    out, candidates, lookups = {}, [], 0

    # 1. our schedule's NBA events
    for ev in sorted((e for e in events if isinstance(e, dict) and e.get("leagueKey") == "nba"), key=lambda e: (str(e.get("startTimeUTC")), str(e.get("eventId")))):
        eid, start = str(ev.get("eventId") or ""), parse_iso(ev.get("startTimeUTC"))
        if not re.match(r"^\d{1,15}$", eid) or start is None:
            continue
        day = eastern_date(start)
        away = TEAM_TO_NBA.get(str((ev.get("awayTeam") or {}).get("code") or ""))
        home = TEAM_TO_NBA.get(str((ev.get("homeTeam") or {}).get("code") or ""))
        if not _is_final(ev):
            rec = resolver.resolve(day, away, home)[0] if away and home else None
            if rec:                                                     # mapped ahead of Final: NBA.com ready at the end
                out[eid] = {"league": "NBA", "eventId": eid, "nbaGameId": rec["gameId"], "date": rec["date"], "away": rec["away"], "home": rec["home"],
                            "officialGameUrl": official_page(rec["gameId"]), "mappingSource": resolver.source, "status": "not_applicable"}
            continue
        if in_window(day):
            sc = ev.get("score") or {}
            candidates.append((eid, {"eventId": eid, "date": day, "away": away, "home": home, "score": (sc.get("away"), sc.get("home")),
                                     "long_ago": now - start >= LONG_AGO, "fresh": True}))
    taken = {k for k, _ in candidates} | set(out)
    # 2. stored reports: resolved ones are kept forever; unresolved ones inside the window are retried
    for key, e in prev.items():
        if key in taken or not isinstance(e, dict):
            continue
        if _resolved(e):
            out[key] = e
            if not in_window(e.get("date")):
                summary["keptOutsideWindow"] += 1
                continue
            candidates.append((key, {"stored": e}))                 # counted below as a skipped resolved Final
        elif in_window(e.get("date")) and e.get("status") in ("pending", "waiting", "error", "unmatched") and e.get("away") in NBA_TRICODES and e.get("home") in NBA_TRICODES:
            candidates.append((key, {"eventId": e.get("eventId"), "date": e["date"], "away": e["away"], "home": e["home"], "score": None, "long_ago": True}))
    # 3. official Final records in the window that no candidate covers (needs an official source with past games)
    covered = {e["nbaGameId"] for e in out.values() if e.get("status") == "not_applicable"}     # mapped, not Final in our schedule yet
    for key, c in candidates:
        if "stored" in c:
            covered.add(c["stored"]["nbaGameId"])
        elif c.get("away") and c.get("home"):
            r = resolver.resolve(c["date"], c["away"], c["home"])[0]
            if r:
                covered.add(r["gameId"])
    for r in records:
        if r["status"].lower() == "final" and in_window(r["date"]) and r["gameId"] not in covered:
            key = OFFICIAL_KEY.format(gid=r["gameId"])
            if key not in taken:
                candidates.append((key, {"eventId": None, "date": r["date"], "away": r["away"], "home": r["home"], "score": None, "long_ago": True, "official": r}))

    for key, c in sorted(candidates, key=lambda kc: (kc[1].get("date") or kc[1].get("stored", {}).get("date", ""), kc[0])):
        summary["finals"] += 1
        if "stored" in c:                                               # AVAILABLE: no request, ever
            summary["mapped"] += 1; summary["available"] += 1; summary["skippedResolved"] += 1
            continue
        old = prev.get(key) if isinstance(prev.get(key), dict) else {}
        rec, why = (c["official"], None) if c.get("official") else (resolver.resolve(c["date"], c["away"], c["home"]) if c["away"] and c["home"] else (None, "team not recognised"))
        if rec and c.get("score") and rec.get("finalScore") and tuple(c["score"]) != rec["finalScore"]:
            rec, why = None, "final score differs from the official record"
        if rec and _resolved(resolved_by_gid.get(rec["gameId"])):       # resolved under another key: reuse, no request
            out[key] = dict(resolved_by_gid[rec["gameId"]], eventId=c.get("eventId") or resolved_by_gid[rec["gameId"]].get("eventId"))
            summary["mapped"] += 1; summary["available"] += 1; summary["skippedResolved"] += 1
            continue
        if not rec and source_down and old.get("nbaGameId"):
            out[key] = old                                              # official source unavailable: keep what we had
            summary["mapped"] += 1
            summary[old.get("status", "waiting")] = summary.get(old.get("status", "waiting"), 0) + 1
            continue
        if not rec and source_down:                                     # no official records at all: "not checked", not "not matched"
            if old:
                out[key] = old
            summary["unmatched"] += 1
            summary["unmatchedGames"].append(f"{c['date']} {c['away'] or '?'}@{c['home'] or '?'}: official schedule source unavailable")
            continue
        if not rec:
            out[key] = {"league": "NBA", "eventId": c.get("eventId"), "date": c["date"], "away": c["away"], "home": c["home"], "status": "unmatched",
                        "reason": why, "firstSeenAt": old.get("firstSeenAt") or iso(now)}
            if old.get("history"):
                out[key]["history"] = old["history"]
            AUDIT.note(out[key], "not_matched", iso(now))
            summary["unmatched"] += 1
            summary["unmatchedGames"].append(f"{c['date']} {c['away'] or '?'}@{c['home'] or '?'}: {why}")
            continue
        prior_status, prior_history = old.get("status"), old.get("history")   # e.g. a former "unmatched" entry: its history carries over
        if old.get("nbaGameId") != rec["gameId"]:
            old = {}
        entry = {"league": "NBA", "eventId": c.get("eventId"), "nbaGameId": rec["gameId"], "date": rec["date"], "away": rec["away"], "home": rec["home"],
                 "officialGameUrl": official_page(rec["gameId"]), "mappingSource": resolver.source}
        for k in ("status", "gameBookUrl", "firstFinalAt", "finalDetectedAt", "firstLookupAt", "lastCheckedAt", "resolvedAt", "gameBookLastModified", "attempts", "lastError", "history"):
            if old.get(k) is not None:
                entry[k] = old[k]
        if prior_history and "history" not in entry:
            entry["history"] = prior_history
        AUDIT.final_observed(entry, prior_status, iso(now))
        if prior_status in (None, "not_applicable", "unmatched"):
            AUDIT.note(entry, "identity_confirmed", iso(now))
        if entry.get("status") in (None, "not_applicable", "unmatched"):
            entry["status"] = "waiting"
        entry.setdefault("firstFinalAt", iso(now))
        entry.setdefault("attempts", 0)
        summary["mapped"] += 1
        if network and lookups < cap and _due(entry, now, c.get("long_ago", False)):
            if lookups and pause:
                time.sleep(pause)                                       # sequential and paced: never parallel
            lookups += 1
            AUDIT.lookup_started(entry, iso(now))
            meta = {}
            result, value = verify_gamebook(gamebook_candidate(rec), rec, fetch, meta)
            entry["attempts"] = int(entry["attempts"]) + 1
            entry["lastCheckedAt"] = iso(now)
            if result == "available":
                entry.update(status="available", gameBookUrl=value)
                entry.setdefault("resolvedAt", iso(now))
                if meta.get("lastModified"):
                    entry["gameBookLastModified"] = meta["lastModified"]
                entry.pop("lastError", None)
            elif result == "pending":
                entry["status"] = "pending"
                entry.pop("lastError", None)
            else:
                entry.update(status="error", lastError=value)
            log(f"nba postgame: {rec['date']} {rec['away']}@{rec['home']} {rec['gameId']}: {entry['status']}" + (f" ({value})" if result == "error" else ""))
        AUDIT.note(entry, {"unmatched": "not_matched"}.get(entry["status"], entry["status"]), iso(now))
        summary[entry["status"]] = summary.get(entry["status"], 0) + 1
        out[key] = entry
    summary["lookups"] = lookups
    return out, summary


def write_json_atomic(path, data):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.tmp")
    tmp.write_text(json.dumps(data, indent=1, ensure_ascii=False) + "\n", encoding="utf-8")
    os.replace(tmp, path)


def run(now=None, resolver=None, fetch=None, dry_run=False, log=print, out_dir=None, events=None, network=True, write=None, days_back=None, max_lookups=None):
    """Update <out>/postgame_reports.json (written only when it changed) for the NBA events given, or those in
    <out>/nba.json. out: data/events. Callable from Events Check, a manual run or a future postgame-only job.
      dry_run   discovery as normal (network included), nothing written
      network   False = zero external requests (fixture records, stored state, no Game Book lookups)
      write     None = write unless dry_run / no network; True = write even with network=False (fixture-only output)
      days_back discovery window (default 30: today + the previous 30 calendar days; 0 = today only)
    Every external request is counted: summary["requests"] = {"statsdmz": n, "schedule": n} (redirect hops included)."""
    out = Path(out_dir) if out_dir else OUT
    if not network:
        resolver = resolver if isinstance(resolver, FixtureScheduleResolver) else FixtureScheduleResolver(out / FIXTURE_FILE)
        fetch = _no_network
    resolver = resolver or (LiveScheduleResolver(fetch_json) if os.environ.get("NBA_SCHEDULE_SOURCE") == "live" else FixtureScheduleResolver(out / FIXTURE_FILE))
    do_write = (not dry_run and network) if write is None else (bool(write) and not dry_run)
    counts = {"statsdmz": 0, "schedule": 0}
    base_fetch = fetch or http_head_bytes
    def counted_fetch(url):
        counts["statsdmz"] += 1
        return base_fetch(url)
    if isinstance(resolver, LiveScheduleResolver):
        live_fetch = resolver.fetch_json
        def counted_schedule(url):
            counts["schedule"] += 1
            return live_fetch(url)
        resolver.fetch_json = counted_schedule
    if events is None:
        try:
            events = (json.loads((out / "nba.json").read_text(encoding="utf-8")) or {}).get("events") or []
        except (FileNotFoundError, ValueError):
            log("nba postgame: no data/events/nba.json; nothing to do")
            return {"changed": False}
    try:
        old_doc = json.loads((out / REPORTS_FILE).read_text(encoding="utf-8"))
    except (FileNotFoundError, ValueError):
        old_doc = None
    all_prev = (old_doc or {}).get("reports") if isinstance(old_doc, dict) and isinstance((old_doc or {}).get("reports"), dict) else {}
    others = {k: v for k, v in all_prev.items() if k.startswith("nfl:")}       # other leagues' entries: kept exactly as they are
    previous = {k: v for k, v in all_prev.items() if not k.startswith("nfl:")}
    reports, summary = update(events, previous, now=now, resolver=resolver, fetch=counted_fetch, log=log, network=network, days_back=days_back, max_lookups=max_lookups)
    summary["requests"] = dict(counts)
    log("nba postgame: window {w[0]} .. {w[1]} ({daysBack} days back): {finals} NBA finals, {mapped} mapped, {available} available "
        "({skippedResolved} already resolved, skipped without a request), {pending} pending, {waiting} waiting, {error} errors, {unmatched} not matched; "
        "kept outside the window: {keptOutsideWindow}; requests: statsdmz {r[statsdmz]}, schedule {r[schedule]}".format(w=summary["window"], r=counts, **summary))
    for u in summary["unmatchedGames"]:
        log("  not matched " + u)
    merged = dict(others, **reports)
    changed = merged != (all_prev or {}) and not (old_doc is None and not reports)
    if not network:
        mode = "no network: zero external requests, " + ("fixture-only output written" if do_write else "nothing written")
    elif dry_run:
        mode = "dry run: discovery with network requests, nothing written"
    else:
        mode = None
    if mode:
        log("nba postgame: " + mode + (" (would change postgame_reports.json)" if changed and not do_write else ""))
    if changed and do_write:
        write_json_atomic(out / REPORTS_FILE, {"generatedAt": iso(now or now_utc()), "leagues": ["NBA", "NFL"],
                                               "note": "Official postgame Game Books (NBA, NFL): verified links only (no PDFs stored).",
                                               "reports": merged})
    return {"changed": changed, "written": bool(changed and do_write), "summary": summary}


def _no_network(url):
    raise RuntimeError("network disabled (--no-network)")      # never reached: update(network=False) makes no lookup


def main(argv=None, log=print):
    import argparse
    ap = argparse.ArgumentParser(description="Official NBA postgame Game Books -> data/events/postgame_reports.json (NBA sources only).")
    ap.add_argument("--dry-run", action="store_true",
                    help="Run discovery and validation normally, including network requests, but do not write postgame report state.")
    ap.add_argument("--no-network", action="store_true",
                    help="Do not perform external NBA requests; operate only on the fixture and the stored report state. Writes nothing unless --write is given.")
    ap.add_argument("--write", action="store_true", help="With --no-network: write the fixture-only result (mapping refresh; Game Book states unchanged).")
    ap.add_argument("--days-back", type=int, default=DAYS_BACK, metavar="N",
                    help=f"Discovery window in calendar days before today (US Eastern NBA game dates): 0 = today only, 30 = today + the previous 30 days (default {DAYS_BACK}). "
                         "Resolved Game Books are kept whatever their date.")
    ap.add_argument("--max-lookups", type=int, default=MAX_LOOKUPS_PER_RUN, metavar="N", help=f"At most N Game Book lookups this run, made one at a time (default {MAX_LOOKUPS_PER_RUN}).")
    a = ap.parse_args(argv)
    if a.write and not a.no_network:
        ap.error("--write is only for --no-network (a normal run writes by itself)")
    if a.days_back < 0 or a.max_lookups < 0:
        ap.error("--days-back and --max-lookups must be 0 or more")
    return run(dry_run=a.dry_run, network=not a.no_network, write=True if a.write else None, log=log, days_back=a.days_back, max_lookups=a.max_lookups)


if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    main()                       # NBA_SCHEDULE_SOURCE=live tries NBA's schedule feed instead of the fixture (not with --no-network)
