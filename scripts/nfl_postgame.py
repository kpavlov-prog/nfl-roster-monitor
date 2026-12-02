"""
NFL official postgame Game Books (phase 1).

Same trust model as the NBA feature (scripts/nba_postgame.py), NFL-specific validators. Discovery happens only here
(Events Check, a manual run, or a future postgame job); the browser only reads data/events/postgame_reports.json.
NFL entries in that shared file are keyed "nfl:<our event id>"; this module rewrites only those and keeps every
other entry (NBA) exactly as it is.

Official sources only (www.nfl.com and static.www.nfl.com; never ESPN for anything in this feature)
    A. Upcoming / live games - the official schedule page https://www.nfl.com/schedules (the current week). Its
       server HTML lists every game as a "Game Card" anchor: data-analytics JSON with the official game UUID, and
       href="/games/<away>-at-<home>-<season>-<stage>-<week>". These are captured BEFORE the game is Final and stored
       (identitySource "schedule"); the Game Center URL is then never reconstructed.
    A2. Past weeks of the season - the official week pages https://www.nfl.com/schedules/<season>/by-week/week-N list
       every game of that week as the same Game Cards, with "FINAL" and the final score in their labels. They are walked
       back from the current week only until a week lies wholly before the discovery window, and a week whose official
       page was read (its entries are stored, identitySource "official_week") is not fetched again. Finals found there
       that are not in our schedule are stored as "nfl:official:<UUID>".
    B. Finals not found on any official page - a CANDIDATE Game Center slug is built from the fixed team table below
       (TEAM_SLUG), the season, the stage (from the event's season type: 1 PRE, 2 REG, 3 POST; anything else fails
       closed) and the event's week. The candidate is not trusted: it becomes a mapping (identitySource
       "validated_historical_slug") only when the returned page confirms all of it - see validate_game_center().
       No other week is ever tried; a wrong / missing week is NOT MATCHED.

Game Book
    Only the page's own Game Book section (<section data-testid="GameBook-N">), its anchor labelled
    "Download Game Book (PDF)", whose href is https://static.www.nfl.com/image/upload/v<digits>/gamecenter/<UUID>.pdf
    with <UUID> == the page's validated game UUID. (The site-wide "Record & Fact Book" PDF is never used.) The PDF is
    accepted only after a ranged GET (first 1 KB): 200/206, Content-Type application/pdf, body "%PDF-", no redirect
    off the allowed hosts, final URL == the href.

States (shared with NBA, except NOT MATCHED is stored as "not_matched")
    not_applicable  identity known (schedule), game not Final yet
    waiting         Final, inside the grace period after Final (first lookup not due yet)
    pending         official identity known, Game Book not published yet
    available       verified Game Book; kept permanently, never requested again
    not_matched     official identity could not be established (no NFL.com button, no Game Book)
    error           temporary lookup / validation problem; retried later

Usage (python scripts/nfl_postgame.py --help): same options as the NBA module: --dry-run (network discovery, no
write), --no-network (zero requests, writes only with --write), --days-back N (default 30), --max-lookups N.
"""

import html as htmllib
import importlib.util
import json
import re
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import urljoin, urlsplit

_spec = importlib.util.spec_from_file_location("nba_postgame_shared", Path(__file__).resolve().parent / "nba_postgame.py")
NBA = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(NBA)            # neutral helpers only (window, time, retry timing, atomic write)
_aspec = importlib.util.spec_from_file_location("postgame_audit_nfl", Path(__file__).resolve().parent / "postgame_audit.py")
AUDIT = importlib.util.module_from_spec(_aspec)
_aspec.loader.exec_module(AUDIT)         # timing + audit history (observed facts only)

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "data" / "events"
REPORTS_FILE = NBA.REPORTS_FILE
USER_AGENT = "roster-monitor-events/1.0"
KEY_PREFIX = "nfl:"

ALLOWED_HOSTS = frozenset({"www.nfl.com", "static.www.nfl.com"})
PAGE_HOST, PDF_HOST = "www.nfl.com", "static.www.nfl.com"
SCHEDULE_URL = "https://www.nfl.com/schedules"
GAME_CENTER = "https://www.nfl.com/games/{slug}"
UUID = r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"
UUID_RE = re.compile(r"^" + UUID + r"$")
SLUG_RE = re.compile(r"^([a-z0-9]+)-at-([a-z0-9]+)-(\d{4})-(pre|reg|post)-(\d{1,2})$")
GAME_CENTER_RE = re.compile(r"^https://www\.nfl\.com/games/([a-z0-9]+-at-[a-z0-9]+-\d{4}-(?:pre|reg|post)-\d{1,2})$")
GAMEBOOK_RE = re.compile(r"^https://static\.www\.nfl\.com/image/upload/v\d{1,12}/gamecenter/(" + UUID + r")\.pdf$")
STAGE_OF_SEASONTYPE = {1: "PRE", 2: "REG", 3: "POST"}

DAYS_BACK = NBA.DAYS_BACK
MAX_LOOKUPS_PER_RUN = 20                  # one lookup = the Game Center page (+ one ranged PDF read when it has a Game Book)
REQUEST_PAUSE = 1.5
MAX_REDIRECTS = 3

# our schedule's team codes -> (NFL.com Game Center slug word, official full name as written on NFL.com). Fixed, audited.
TEAMS = {
    "ARI": ("cardinals", "Arizona Cardinals"), "ATL": ("falcons", "Atlanta Falcons"), "BAL": ("ravens", "Baltimore Ravens"),
    "BUF": ("bills", "Buffalo Bills"), "CAR": ("panthers", "Carolina Panthers"), "CHI": ("bears", "Chicago Bears"),
    "CIN": ("bengals", "Cincinnati Bengals"), "CLE": ("browns", "Cleveland Browns"), "DAL": ("cowboys", "Dallas Cowboys"),
    "DEN": ("broncos", "Denver Broncos"), "DET": ("lions", "Detroit Lions"), "GB": ("packers", "Green Bay Packers"),
    "HOU": ("texans", "Houston Texans"), "IND": ("colts", "Indianapolis Colts"), "JAX": ("jaguars", "Jacksonville Jaguars"),
    "KC": ("chiefs", "Kansas City Chiefs"), "LV": ("raiders", "Las Vegas Raiders"), "LAC": ("chargers", "Los Angeles Chargers"),
    "LAR": ("rams", "Los Angeles Rams"), "MIA": ("dolphins", "Miami Dolphins"), "MIN": ("vikings", "Minnesota Vikings"),
    "NE": ("patriots", "New England Patriots"), "NO": ("saints", "New Orleans Saints"), "NYG": ("giants", "New York Giants"),
    "NYJ": ("jets", "New York Jets"), "PHI": ("eagles", "Philadelphia Eagles"), "PIT": ("steelers", "Pittsburgh Steelers"),
    "SF": ("49ers", "San Francisco 49ers"), "SEA": ("seahawks", "Seattle Seahawks"), "TB": ("buccaneers", "Tampa Bay Buccaneers"),
    "TEN": ("titans", "Tennessee Titans"), "WSH": ("commanders", "Washington Commanders"),
}
TEAM_SLUG = {code: v[0] for code, v in TEAMS.items()}
TEAM_NAME = {code: v[1] for code, v in TEAMS.items()}
CODE_OF_SLUG = {v[0]: code for code, v in TEAMS.items()}


# ---------------------------------------------------------------- identity helpers

def nfl_season(start):
    """The NFL season a game belongs to: its US Eastern year, or the year before for January-February (playoffs)."""
    d = datetime.fromisoformat(NBA.eastern_date(start))
    return d.year if d.month >= 3 else d.year - 1


def expected_identity(ev):
    """(identity dict, None) for an event of our schedule, or (None, reason). Lookup key only: nothing here is trusted."""
    away, home = str((ev.get("awayTeam") or {}).get("code") or ""), str((ev.get("homeTeam") or {}).get("code") or "")
    if away not in TEAMS or home not in TEAMS or away == home:
        return None, "team not recognised"
    stage = STAGE_OF_SEASONTYPE.get(ev.get("seasonType"))
    if not stage:
        return None, "season stage unknown"
    week = ev.get("week")
    if not isinstance(week, int) or isinstance(week, bool) or not 0 <= week <= 25:
        return None, "week unknown"
    start = NBA.parse_iso(ev.get("startTimeUTC"))
    if start is None:
        return None, "start time unknown"
    season = nfl_season(start)
    slug = f"{TEAM_SLUG[away]}-at-{TEAM_SLUG[home]}-{season}-{stage.lower()}-{week}"
    return {"away": away, "home": home, "season": season, "stage": stage, "week": week, "slug": slug}, None


def parse_slug(slug):
    m = SLUG_RE.match(str(slug or ""))
    if not m or m.group(1) not in CODE_OF_SLUG or m.group(2) not in CODE_OF_SLUG:
        return None
    return {"away": CODE_OF_SLUG[m.group(1)], "home": CODE_OF_SLUG[m.group(2)], "season": int(m.group(3)), "stage": m.group(4).upper(),
            "week": int(m.group(5)), "slug": slug}


# ---------------------------------------------------------------- official schedule page (current week)

def parse_schedule(page_html):
    """Official identities from the NFL schedule page: {slug: {gameId, slug, url, season, stage, week, away, home, label}}.
    Only "Game Card" anchors whose analytics name a UUID and whose href is a Game Center slug of known teams. A slug
    seen with two different UUIDs (or a UUID with two slugs) is dropped entirely (ambiguous)."""
    found, by_uuid = {}, {}
    for m in re.finditer(r"<a\b[^>]*>", page_html or ""):
        tag = m.group(0)
        da, href = re.search(r'data-analytics="([^"]*)"', tag), re.search(r'href="([^"]*)"', tag)
        if not da or not href:
            continue
        try:
            info = json.loads(htmllib.unescape(da.group(1)))
        except ValueError:
            continue
        if not isinstance(info, dict) or info.get("linkModule") != "Game Card":
            continue
        gid, link = str(info.get("gameId") or ""), href.group(1)
        sm = re.match(r"^(?:https://www\.nfl\.com)?/games/([a-z0-9-]+)$", link)
        ident = parse_slug(sm.group(1)) if sm else None
        if not UUID_RE.match(gid) or not ident:
            continue
        slug = ident["slug"]
        if (slug in found and found[slug]["gameId"] != gid) or (gid in by_uuid and by_uuid[gid] != slug):
            found[slug] = None                                    # contradictory: never used
            continue
        if slug not in found:
            found[slug] = dict(ident, gameId=gid, url=GAME_CENTER.format(slug=slug), label=str(info.get("linkName") or "")[:120])
            by_uuid[gid] = slug
    return {k: v for k, v in found.items() if v}


# ---------------------------------------------------------------- Game Center page validation

def validate_game_center(page_html, final_url, expected, uuid=None):
    """(identity, None) when the page proves it is exactly the expected game, else (None, reason).
    expected: {away, home, season, stage, week, slug}; uuid: required game UUID when it is already known (schedule)."""
    if final_url != GAME_CENTER.format(slug=expected["slug"]):
        return None, "final URL is not the candidate"
    canon = re.search(r'<link rel="canonical" href="([^"]+)"', page_html or "")
    if not canon or canon.group(1) != GAME_CENTER.format(slug=expected["slug"]):
        return None, "canonical URL does not match"
    want_title = f"{TEAM_NAME[expected['away']]} at {TEAM_NAME[expected['home']]} ({expected['season']}-{expected['stage']}-{expected['week']})"
    flat = (page_html or "").replace('\\"', '"')
    tags = set(re.findall(r'\{"gameId":"(' + UUID + r')","title":"([^"]+)","slug":"([a-z0-9-]+)","externalSourceName":"games"', flat))
    own = {g for g, t, s in tags if s == expected["slug"]}
    if len(own) != 1:
        return None, "no single official game record for this page" if not own else "conflicting game records"
    gid = own.pop()
    if not all(t == want_title for g, t, s in tags if s == expected["slug"]):
        return None, "official game record title does not match"
    title = re.search(r"<title[^>]*>(.*?)</title>", page_html or "", re.S)
    want_head = f"{TEAM_NAME[expected['away']]} at {TEAM_NAME[expected['home']]} {expected['season']} {expected['stage']} {expected['week']} - Game Center"
    if not title or not htmllib.unescape(title.group(1)).strip().startswith(want_head):
        return None, "page title does not match"
    if uuid and gid != uuid:
        return None, "game UUID differs from the official schedule"
    return dict(expected, gameId=gid, url=GAME_CENTER.format(slug=expected["slug"])), None


def find_game_book(page_html, game_id):
    """(href, None) | (None, "none") when the page has no Game Book yet | (None, reason) when it is inconsistent."""
    secs = re.findall(r'<section[^>]*data-testid="GameBook-\d+"[^>]*>(.*?)</section>', page_html or "", re.S)
    if not secs:
        return None, "none"
    hits = []
    for sec in secs:
        for m in re.finditer(r"<a\b[^>]*>", sec):
            tag = m.group(0)
            da, href = re.search(r'data-analytics="([^"]*)"', tag), re.search(r'href="([^"]*)"', tag)
            try:
                info = json.loads(htmllib.unescape(da.group(1))) if da else {}
            except ValueError:
                info = {}
            if href and isinstance(info, dict) and info.get("linkModule") == "Game Book" and info.get("linkName") == "Download Game Book (PDF)":
                hits.append(htmllib.unescape(href.group(1)))
    hits = sorted(set(hits))
    if not hits:
        return None, "none"
    if len(hits) > 1:
        return None, "more than one Game Book link"
    gm = GAMEBOOK_RE.match(hits[0])
    if not gm:
        return None, "Game Book link is not on the official Game Book path"
    if gm.group(1) != game_id:
        return None, "Game Book UUID differs from the game UUID"
    return hits[0], None


# ---------------------------------------------------------------- HTTP (replaced in tests)

def http_get(url, ranged=False):
    """(status, headers{lower}, body bytes, final_url). Redirects are followed by hand, only within ALLOWED_HOSTS."""
    import requests
    current = url
    for _ in range(MAX_REDIRECTS + 1):
        p = urlsplit(current)
        if p.scheme != "https" or p.hostname not in ALLOWED_HOSTS or p.username or p.port:
            raise ValueError("host not allowed")
        headers = {"User-Agent": USER_AGENT, "Accept": "application/pdf" if ranged else "text/html"}
        if ranged:
            headers["Range"] = "bytes=0-1023"
        with requests.get(current, timeout=30, stream=True, allow_redirects=False, headers=headers) as r:
            h = {k.lower(): v for k, v in r.headers.items()}
            if r.status_code in (301, 302, 303, 307, 308):
                current = urljoin(current, h.get("location", ""))
                continue
            body = b""
            limit = 1024 if ranged else 6_000_000
            for chunk in r.iter_content(65536):
                body += chunk
                if len(body) >= limit:
                    break
            return r.status_code, h, body[:limit], current
    raise ValueError("too many redirects")


def verify_pdf(href, game_id, get, meta=None):
    """("available", href) | ("pending", None) | ("error", reason). meta (dict, optional) receives the PDF server's
    Last-Modified time as "lastModified" when the PDF is accepted."""
    gm = GAMEBOOK_RE.match(str(href or ""))
    if not gm or gm.group(1) != game_id:
        return "error", "Game Book link does not match the game"
    try:
        status, headers, body, final = get(href, True)
    except Exception as e:
        return "error", "network: " + (type(e).__name__ if not isinstance(e, ValueError) else str(e))
    if status in (404, 410):
        return "pending", None
    if status not in (200, 206):
        return "error", f"PDF HTTP {status}"
    if final != href:
        return "error", "PDF resolved to another address"
    ctype = headers.get("content-type", "").split(";")[0].strip().lower()
    if (ctype and ctype != "application/pdf") or not body.startswith(b"%PDF-"):
        return "error", "not a PDF"
    if meta is not None:
        meta["lastModified"] = AUDIT.last_modified_iso(headers)
    return "available", href


# ---------------------------------------------------------------- state

def _final(ev):
    return NBA._is_final(ev)


def _resolved(e):
    return isinstance(e, dict) and e.get("status") == "available" and bool(e.get("gameBookUrl")) and bool(e.get("nflGameId"))


# ---------------------------------------------------------------- official week pages (past weeks of the season)

WEEK_URL = "https://www.nfl.com/schedules/{season}/by-week/{token}"
WEEK_TOKEN = {"REG": "week-{week}", "PRE": "preseason-week-{week}"}   # postseason pages are not enumerated (unverified naming)
MAX_WEEK_PAGES = 8
MONTHS = {m: i for i, m in enumerate(["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"], 1)}
FINAL_LABEL = re.compile(r"^(.+?) (\d{1,3}), (.+?) (\d{1,3}), FINAL(?: [A-Z/0-9]+)?, [A-Z][a-z]+day, ([A-Z][a-z]+) (\d{1,2})(?:st|nd|rd|th)$")
DATE_LABEL = re.compile(r", [A-Z][a-z]+day, ([A-Z][a-z]+) (\d{1,2})(?:st|nd|rd|th)(?:,|$)")


def parse_current_week(page_html):
    """(season, stage, week) the official schedule page calls current, or None."""
    flat = (page_html or "").replace('\\"', '"')
    m = re.search(r'"currentweek","keyValue":\{"value":\{"season":(\d{4}),"seasonType":"(PRE|REG|POST)","week":(\d{1,2})', flat)
    return (int(m.group(1)), m.group(2), int(m.group(3))) if m else None


def label_info(label, season):
    """From an official Game Card label: {final, score (away, home) or None, date YYYY-MM-DD or None}."""
    def day(month, d):
        mo = MONTHS.get(month)
        if not mo:
            return None
        year = season if mo >= 3 else season + 1
        try:
            return datetime(year, mo, int(d)).date().isoformat()
        except ValueError:
            return None
    m = FINAL_LABEL.match(label or "")
    if m:
        return {"final": True, "score": (int(m.group(2)), int(m.group(4))), "date": day(m.group(5), m.group(6))}
    d = DATE_LABEL.search(label or "")
    return {"final": False, "score": None, "date": day(d.group(1), d.group(2)) if d else None}


def official_records(page_html, source):
    out = {}
    for slug, r in parse_schedule(page_html).items():
        info = label_info(r.get("label"), r["season"])
        out[slug] = dict(r, source=source, **info)
    return out


def history_plan(prev, season, stage, week, first_day):
    """Past weeks (newest first) whose official page still has to be read: not stored yet and able to overlap the
    window. A stored week whose first game is before the window ends the walk; for unread weeks, stored week dates
    estimate whether the week can still reach the window (weeks are 7 days apart) - only to save a request, never
    as identity."""
    stored = {}
    for e in prev.values():
        # only entries that came from that week's own official page prove the page was read (an event that happens to
        # be in that week, e.g. a Monday game from our schedule, does not)
        if e.get("identitySource") == "official_week" and e.get("season") == season and e.get("stage") == stage and isinstance(e.get("week"), int) and e.get("date"):
            stored[e["week"]] = min(stored.get(e["week"], e["date"]), e["date"])
    anchor = max(stored.items()) if stored else None
    plan = []
    for w in range(week - 1, max(0, week - 1 - MAX_WEEK_PAGES), -1):
        if w in stored:
            if stored[w] < first_day:
                break
            continue
        if anchor:
            est_last = (datetime.fromisoformat(anchor[1]) + timedelta(days=7 * (w - anchor[0]) + 7)).date().isoformat()
            if est_last < first_day:
                break
        plan.append(w)
    return plan


# ---------------------------------------------------------------- state

def update(events, previous, now=None, get=None, pause=REQUEST_PAUSE, log=print, network=True, days_back=None, max_lookups=None, counts=None, history=True):
    """NFL reports and a summary. previous: the NFL entries of the last run ("nfl:..." keys).

    Official game lists (network only): the current-week schedule page (every run: it carries the week's identities
    before kick-off and its finals), and the official past-week pages (/schedules/<season>/by-week/week-N), walked back
    from the current week only until a week lies wholly before the discovery window, and each read once: a week
    whose finals are already stored is not fetched again. Candidates (all sequential, paced, at most max_lookups):
      - Final NFL events in our schedule window (key "nfl:<event id>")
      - official Finals in the window with no event in our schedule (key "nfl:official:<UUID>")
      - stored unresolved entries in the window
    AVAILABLE entries are kept forever and never requested again."""
    now = now or NBA.now_utc()
    now_iso = NBA.iso(now)
    get = get or http_get
    counts = counts if counts is not None else {"schedule": 0, "page": 0, "pdf": 0}
    days_back = DAYS_BACK if days_back is None else int(days_back)
    cap = MAX_LOOKUPS_PER_RUN if max_lookups is None else int(max_lookups)
    first_day, last_day = NBA.window(now, days_back)
    in_window = lambda d: isinstance(d, str) and first_day <= d <= last_day
    prev = {k: v for k, v in (previous or {}).items() if isinstance(v, dict)}
    health = {"schedule": "not_needed", "weeks": {}, "historical": {"validated": 0, "rejected": 0}}
    summary = {"window": [first_day, last_day], "daysBack": days_back, "finals": 0, "mapped": 0, "available": 0, "pending": 0, "waiting": 0, "error": 0,
               "not_matched": 0, "skippedResolved": 0, "keptOutsideWindow": 0, "scheduleCaptured": 0, "officialOnly": 0, "lookups": 0, "notMatchedGames": [], "health": health}
    nfl = [e for e in events if isinstance(e, dict) and e.get("leagueKey") == "nfl" and re.match(r"^\d{1,15}$", str(e.get("eventId") or ""))]

    def fetch_page(url):
        counts["schedule"] += 1
        status, headers, body, final = get(url, False)
        if status != 200 or urlsplit(final).hostname != PAGE_HOST:
            raise RuntimeError(f"HTTP {status}" if status != 200 else "left the NFL host")
        return body.decode("utf-8", "replace"), final

    # A + B. official game lists - only when there is work: an event without a stored identity, an unresolved Final in
    # the window, or a past week that may overlap the window and has not been read yet
    official = {}
    def work_left():
        if any(not (prev.get(KEY_PREFIX + str(e["eventId"])) or {}).get("nflGameId") for e in nfl):
            return True
        for e in nfl:
            st = NBA.parse_iso(e.get("startTimeUTC"))
            old_e = prev.get(KEY_PREFIX + str(e["eventId"])) or {}
            if _final(e) and st and in_window(NBA.eastern_date(st)) and not _resolved(old_e) and not old_e.get("nflGameId"):
                return True                                         # a Final without a stored identity (pending ones have one)
        weeks = [(expected_identity(e)[0] or {}) for e in nfl]
        reg = [x for x in weeks if x and x.get("stage") in WEEK_TOKEN]
        if not reg or not history:
            return False
        cur = max(reg, key=lambda x: (x["season"], x["week"]))
        return bool(history_plan(prev, cur["season"], cur["stage"], cur["week"], first_day))
    if network and work_left():
        try:
            page, _ = fetch_page(SCHEDULE_URL)
            official.update(official_records(page, "schedule"))
            current = parse_current_week(page)
            health["schedule"] = "success" if official else "malformed"
        except Exception as e:
            current, health["schedule"] = None, "refused (" + (str(e)[:40] if isinstance(e, RuntimeError) else type(e).__name__) + ")"
        if history and current and current[1] in WEEK_TOKEN:
            season, stage, week = current
            for w in history_plan(prev, season, stage, week, first_day):
                if pause:
                    time.sleep(pause)
                url = WEEK_URL.format(season=season, token=WEEK_TOKEN[stage].format(week=w))
                try:
                    page, final = fetch_page(url)
                    if final != url:
                        raise RuntimeError("redirected")
                    recs = {k: v for k, v in official_records(page, "official_week").items() if v["week"] == w and v["season"] == season and v["stage"] == stage}
                except Exception as e:
                    health["weeks"][w] = "refused (" + (str(e)[:40] if isinstance(e, RuntimeError) else type(e).__name__) + ")"
                    break
                health["weeks"][w] = f"success ({len(recs)} games)" if recs else "malformed"
                for k, v in recs.items():
                    official.setdefault(k, v)
                dates = [v["date"] for v in recs.values() if v.get("date")]
                if not recs or (dates and max(dates) < first_day):
                    break                                               # this week is wholly before the window: stop

    out, lookups, used_ids = {}, 0, set()
    candidates = []                                                     # (key, exp, ident, old, start, event score)

    def ident_of(rec, source=None):
        return {"nflGameId": rec["gameId"], "gameCenterUrl": rec["url"], "season": rec["season"], "stage": rec["stage"], "week": rec["week"],
                "slug": rec["slug"], "identitySource": source or rec["source"]}

    for ev in sorted(nfl, key=lambda e: (str(e.get("startTimeUTC")), str(e.get("eventId")))):
        eid = str(ev["eventId"]); key = KEY_PREFIX + eid
        start = NBA.parse_iso(ev.get("startTimeUTC"))
        day = NBA.eastern_date(start) if start else None
        old = prev.get(key) or {}
        exp, why = expected_identity(ev)
        final = _final(ev)
        if _resolved(old):                                              # AVAILABLE: no request, ever
            out[key] = old; used_ids.add(old["nflGameId"])
            if final and in_window(day):
                summary["finals"] += 1; summary["mapped"] += 1; summary["available"] += 1; summary["skippedResolved"] += 1
            continue
        ident = None
        if old.get("nflGameId") and old.get("gameCenterUrl") and exp and old.get("slug") == exp["slug"]:
            ident = {k: old[k] for k in ("nflGameId", "gameCenterUrl", "season", "stage", "week", "slug", "identitySource") if k in old}
        elif exp and exp["slug"] in official:
            ident = ident_of(official[exp["slug"]])
            summary["scheduleCaptured"] += 1
        if ident:
            used_ids.add(ident["nflGameId"])
        base = {"league": "NFL", "eventId": eid, "date": day, "away": exp["away"] if exp else None, "home": exp["home"] if exp else None}
        if not final:
            if ident:
                out[key] = dict(base, **ident, status="not_applicable")
            continue
        if not in_window(day):
            continue
        sc = ev.get("score") or {}
        rec = official.get(exp["slug"]) if exp else None
        if rec and rec.get("score") and sc.get("away") is not None and sc.get("home") is not None and (sc["away"], sc["home"]) != rec["score"]:
            ident, why, exp = None, "official final score differs from our schedule", None
        candidates.append((key, exp, ident, old, start, base, why))

    for slug, rec in official.items():                                  # official Finals with no event in our schedule
        key = KEY_PREFIX + "official:" + rec["gameId"]
        if not rec.get("final") or not in_window(rec.get("date")) or rec["gameId"] in used_ids or key in out:
            continue
        old = prev.get(key) or {}
        if _resolved(old):
            out[key] = old; used_ids.add(rec["gameId"])
            summary["finals"] += 1; summary["mapped"] += 1; summary["available"] += 1; summary["skippedResolved"] += 1; summary["officialOnly"] += 1
            continue
        exp = {k: rec[k] for k in ("away", "home", "season", "stage", "week", "slug")}
        candidates.append((key, exp, ident_of(rec), old, None, {"league": "NFL", "eventId": None, "date": rec["date"], "away": rec["away"], "home": rec["home"]}, None))
        used_ids.add(rec["gameId"]); summary["officialOnly"] += 1

    taken = {c[0] for c in candidates} | set(out)
    for key, e in prev.items():                                         # stored entries no candidate covers
        if key in taken:
            continue
        if _resolved(e):
            out[key] = e
            if in_window(e.get("date")):
                summary["finals"] += 1; summary["mapped"] += 1; summary["available"] += 1; summary["skippedResolved"] += 1
            else:
                summary["keptOutsideWindow"] += 1
        elif key.startswith(KEY_PREFIX + "official:") and in_window(e.get("date")) and e.get("nflGameId") and parse_slug(e.get("slug")):
            exp = parse_slug(e["slug"])
            ident = {k: e[k] for k in ("nflGameId", "gameCenterUrl", "season", "stage", "week", "slug", "identitySource") if k in e}
            candidates.append((key, exp, ident, e, None, {"league": "NFL", "eventId": None, "date": e["date"], "away": e.get("away"), "home": e.get("home")}, None))

    for key, exp, ident, old, start, base, why in sorted(candidates, key=lambda c: (c[5].get("date") or "", c[0])):
        summary["finals"] += 1
        if not exp:
            entry = dict(base, status="not_matched", reason=why, firstSeenAt=old.get("firstSeenAt") or now_iso)
            if old.get("history"):
                entry["history"] = old["history"]
            AUDIT.note(entry, "not_matched", now_iso)
            out[key] = entry
            summary["not_matched"] += 1; summary["notMatchedGames"].append(f"{base.get('date')} {key}: {why}")
            continue
        entry = dict(base, **(ident or {}))
        for k in ("status", "gameBookUrl", "firstFinalAt", "finalDetectedAt", "firstLookupAt", "lastCheckedAt", "resolvedAt", "gameBookLastModified",
                  "attempts", "lastError", "reason", "firstSeenAt", "history"):
            if old.get(k) is not None and k not in entry:
                entry[k] = old[k]
        prev_status = old.get("status")
        AUDIT.final_observed(entry, prev_status, now_iso)
        if entry.get("status") in (None, "not_applicable"):
            entry["status"] = "waiting"
        entry.setdefault("firstFinalAt", now_iso)
        entry.setdefault("attempts", 0)
        if ident and not (old.get("nflGameId") and prev_status not in (None, "not_applicable")):
            AUDIT.note(entry, "identity_confirmed", now_iso)
        long_ago = start is None or now - start >= NBA.LONG_AGO
        if network and lookups < cap and NBA._due(entry, now, long_ago):
            if (lookups or counts["schedule"]) and pause:
                time.sleep(pause)                                       # paced after the schedule reads / previous lookup; never parallel
            lookups += 1
            AUDIT.lookup_started(entry, now_iso)
            entry["attempts"] = int(entry["attempts"]) + 1
            entry["lastCheckedAt"] = now_iso
            had_identity = bool(entry.get("nflGameId"))
            entry = _lookup(entry, exp, ident, get, counts, health, pause)
            if entry.get("nflGameId") and not had_identity:
                AUDIT.note(entry, "identity_confirmed", now_iso)
            log(f"nfl postgame: {base.get('date')} {exp['away']}@{exp['home']} {exp['slug']}: {entry['status']}" + (f" ({entry.get('lastError') or entry.get('reason')})" if entry["status"] in ("error", "not_matched") else ""))
        st = entry["status"]
        AUDIT.note(entry, st, now_iso)
        if st == "not_matched":
            for k in ("nflGameId", "gameCenterUrl", "identitySource", "gameBookUrl"):
                entry.pop(k, None)
            summary["notMatchedGames"].append(f"{base.get('date')} {exp['away']}@{exp['home']} ({exp['slug']}): {entry.get('reason')}")
        else:
            entry.pop("reason", None)
            summary["mapped"] += 1 if entry.get("nflGameId") else 0
        summary[st] = summary.get(st, 0) + 1
        out[key] = entry
    summary["lookups"] = lookups
    return out, summary


def _lookup(entry, exp, ident, get, counts, health, pause):
    """One lookup for a Final game: its Game Center page (validated), then its Game Book PDF (ranged read)."""
    url = ident["gameCenterUrl"] if ident else GAME_CENTER.format(slug=exp["slug"])
    counts["page"] += 1
    try:
        status, headers, body, final = get(url, False)
    except Exception as e:
        entry.update(status="error", lastError="network: " + type(e).__name__)
        return entry
    if status in (404, 410):
        if ident:                                                   # official identity, page missing: temporary
            entry.update(status="error", lastError=f"Game Center HTTP {status}")
        else:
            entry.update(status="not_matched", reason=f"no Game Center at the candidate (HTTP {status})")
            health["historical"]["rejected"] += 1
        return entry
    if status != 200:
        entry.update(status="error", lastError=f"Game Center HTTP {status}")
        return entry
    page = body.decode("utf-8", "replace")
    got, why = validate_game_center(page, final, exp, uuid=ident.get("nflGameId") if ident else None)
    if not got:
        if ident:
            entry.update(status="error", lastError="Game Center does not confirm the stored identity: " + why)
        else:
            entry.update(status="not_matched", reason=why)
            health["historical"]["rejected"] += 1
        return entry
    if not ident:
        health["historical"]["validated"] += 1
        entry.update(nflGameId=got["gameId"], gameCenterUrl=got["url"], season=got["season"], stage=got["stage"], week=got["week"], slug=got["slug"],
                     identitySource="validated_historical_slug")
    entry.pop("reason", None)
    href, why = find_game_book(page, entry["nflGameId"])
    if not href:
        if why == "none":
            entry["status"] = "pending"; entry.pop("lastError", None)
        else:
            entry.update(status="error", lastError=why)
        return entry
    if pause:
        time.sleep(pause)
    counts["pdf"] += 1
    meta = {}
    result, value = verify_pdf(href, entry["nflGameId"], get, meta)
    if result == "available":
        entry.update(status="available", gameBookUrl=value); entry.setdefault("resolvedAt", entry["lastCheckedAt"]); entry.pop("lastError", None)
        if meta.get("lastModified"):
            entry["gameBookLastModified"] = meta["lastModified"]
    elif result == "pending":
        entry["status"] = "pending"; entry.pop("lastError", None)
    else:
        entry.update(status="error", lastError=value)
    return entry


def run(now=None, get=None, dry_run=False, log=print, out_dir=None, events=None, network=True, write=None, days_back=None, max_lookups=None, history=True):
    """Update the NFL entries of <out>/postgame_reports.json (other entries untouched). Same modes as the NBA run."""
    out = Path(out_dir) if out_dir else OUT
    do_write = (not dry_run and network) if write is None else (bool(write) and not dry_run)
    if events is None:
        try:
            events = (json.loads((out / "nfl.json").read_text(encoding="utf-8")) or {}).get("events") or []
        except (FileNotFoundError, ValueError):
            log("nfl postgame: no data/events/nfl.json; nothing to do")
            return {"changed": False}
    try:
        old_doc = json.loads((out / REPORTS_FILE).read_text(encoding="utf-8"))
    except (FileNotFoundError, ValueError):
        old_doc = None
    all_prev = (old_doc or {}).get("reports") if isinstance(old_doc, dict) and isinstance((old_doc or {}).get("reports"), dict) else {}
    mine = {k: v for k, v in all_prev.items() if k.startswith(KEY_PREFIX)}
    others = {k: v for k, v in all_prev.items() if not k.startswith(KEY_PREFIX)}
    counts = {"schedule": 0, "page": 0, "pdf": 0}
    getter = get or http_get
    if not network:
        def getter(url, ranged=False):
            raise RuntimeError("network disabled (--no-network)")
    reports, summary = update(events, mine, now=now, get=getter, log=log, network=network, days_back=days_back, max_lookups=max_lookups, counts=counts, history=history)
    summary["requests"] = dict(counts)
    log("nfl postgame: window {w[0]} .. {w[1]} ({daysBack} days back): {finals} NFL finals, {mapped} mapped, {available} available "
        "({skippedResolved} already resolved, skipped without a request), {pending} pending, {waiting} waiting, {error} errors, {not_matched} not matched; "
        "schedule identities captured: {scheduleCaptured}; kept outside the window: {keptOutsideWindow}; provider health: {health}; "
        "requests: schedule {r[schedule]}, Game Center {r[page]}, PDF {r[pdf]}".format(w=summary["window"], r=counts, **summary))
    for u in summary["notMatchedGames"]:
        log("  not matched " + u)
    merged = dict(others, **reports)
    changed = merged != all_prev and not (old_doc is None and not reports)
    if not network:
        log("nfl postgame: no network: zero external requests, " + ("fixture-only output written" if do_write else "nothing written"))
    elif dry_run:
        log("nfl postgame: dry run: discovery with network requests, nothing written")
    if changed and do_write:
        NBA.write_json_atomic(out / REPORTS_FILE, {"generatedAt": NBA.iso(now or NBA.now_utc()), "leagues": ["NBA", "NFL"],
                                                   "note": "Official postgame Game Books (NBA, NFL): verified links only (no PDFs stored).", "reports": merged})
    return {"changed": changed, "written": bool(changed and do_write), "summary": summary}


def main(argv=None, log=print):
    import argparse
    ap = argparse.ArgumentParser(description="Official NFL postgame Game Books -> data/events/postgame_reports.json (NFL.com sources only).")
    ap.add_argument("--dry-run", action="store_true", help="Run discovery and validation normally, including network requests, but do not write postgame report state.")
    ap.add_argument("--no-network", action="store_true", help="Do not perform external NFL requests; operate only on the stored report state. Writes nothing unless --write is given.")
    ap.add_argument("--write", action="store_true", help="With --no-network: write the result (stored state only).")
    ap.add_argument("--days-back", type=int, default=DAYS_BACK, metavar="N", help=f"Discovery window: today + the previous N calendar days (default {DAYS_BACK}; 0 = today only).")
    ap.add_argument("--max-lookups", type=int, default=MAX_LOOKUPS_PER_RUN, metavar="N", help=f"At most N Game Center lookups this run, one at a time (default {MAX_LOOKUPS_PER_RUN}).")
    a = ap.parse_args(argv)
    if a.write and not a.no_network:
        ap.error("--write is only for --no-network (a normal run writes by itself)")
    if a.days_back < 0 or a.max_lookups < 0:
        ap.error("--days-back and --max-lookups must be 0 or more")
    return run(dry_run=a.dry_run, network=not a.no_network, write=True if a.write else None, log=log, days_back=a.days_back, max_lookups=a.max_lookups)


if __name__ == "__main__":
    main()
