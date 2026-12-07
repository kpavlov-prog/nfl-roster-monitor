"""
Official NHL.com Gamecenter links for the Games page's NHL events (used by scripts/check_upcoming_events.py and the
read-only probe scripts/nhl_gamecenter_probe.py).

Identity authority: the official NHL Web API schedule (https://api-web.nhle.com/v1/schedule/<YYYY-MM-DD>), read by
our GitHub Actions workflow. ESPN (the Events schedule source) is never used as NHL identity: the ESPN event id plays
no part in the match.

Matching (all must hold, otherwise no link - fail closed):
    - both teams are in the audited TEAMS table below (ESPN team id AND ESPN abbreviation agree; the roster code the
      Events checker attached, when present, equals the NHL tricode)
    - the NHL game is listed on exactly the event's game date (ESPN's scoreboard date `espnDate`, the US Eastern game
      day; the NHL schedule groups games by the same game day)
    - NHL away tricode == event away, NHL home tricode == event home (swapped teams never match)
    - exactly ONE NHL game on that date has that away/home pair, and exactly one event claims that NHL game
    - the NHL game id is a 10-digit NHL id (season + game type + number)
    - when both start times are known, they are within START_TOLERANCE of each other
    - the URL is the gameCenterLink given by the NHL schedule itself, accepted only as
      /gamecenter/<away>-vs-<home>/<YYYY>/<MM>/<DD>/<gameId> with that game's teams, date and id; a URL is never built
      from team names or dates, and a game without an acceptable gameCenterLink gets no link

Stored on the event (only the fields needed to re-check it):
    "officialLinks": {"nhl": {"gameId": "2026020412", "url": "https://www.nhl.com/gamecenter/tbl-vs-ott/2026/12/05/2026020412",
                              "date": "2026-12-05", "away": "TBL", "home": "OTT"}}

Traffic: a verified link is reused while the event keeps the same date / away / home, so normally only new games
need the API. Dates still unresolved are read with as few schedule requests as possible (one response covers every
date it lists; at most MAX_REQUESTS per run). A failed request never removes a verified link and never creates one.
"""

import re
import time
from datetime import datetime, timezone

API = "https://api-web.nhle.com/v1/schedule/"
SITE = "https://www.nhl.com"
MAX_REQUESTS = 3
REQUEST_PAUSE = 0.5
START_TOLERANCE_S = 6 * 3600

# Audited team table: ESPN team id -> (ESPN abbreviations accepted, official NHL tricode). All 32 current clubs; the
# tricodes are the codes of data/nhl/status.json (the roster monitor's list, itself read from the NHL Web API).
# ESPN differs from the NHL for LA/LAK, NJ/NJD, SJ/SJS, TB/TBL and (older ESPN data) UTAH/UTA.
TEAMS = {
    "25": (("ANA",), "ANA"), "1": (("BOS",), "BOS"), "2": (("BUF",), "BUF"), "3": (("CGY",), "CGY"),
    "7": (("CAR",), "CAR"), "4": (("CHI",), "CHI"), "17": (("COL",), "COL"), "29": (("CBJ",), "CBJ"),
    "9": (("DAL",), "DAL"), "5": (("DET",), "DET"), "6": (("EDM",), "EDM"), "26": (("FLA",), "FLA"),
    "8": (("LA",), "LAK"), "30": (("MIN",), "MIN"), "10": (("MTL",), "MTL"), "27": (("NSH",), "NSH"),
    "11": (("NJ",), "NJD"), "12": (("NYI",), "NYI"), "13": (("NYR",), "NYR"), "14": (("OTT",), "OTT"),
    "15": (("PHI",), "PHI"), "16": (("PIT",), "PIT"), "124292": (("SEA",), "SEA"), "18": (("SJ",), "SJS"),
    "19": (("STL",), "STL"), "20": (("TB",), "TBL"), "21": (("TOR",), "TOR"), "129764": (("UTA", "UTAH"), "UTA"),
    "22": (("VAN",), "VAN"), "37": (("VGK",), "VGK"), "23": (("WSH",), "WSH"), "28": (("WPG",), "WPG"),
}
TRICODES = frozenset(t for _, t in TEAMS.values())
GAME_ID = re.compile(r"20\d{2}0[1-4]\d{4}")
DATE = re.compile(r"\d{4}-\d{2}-\d{2}")
LINK = re.compile(r"/gamecenter/([a-z]{3})-vs-([a-z]{3})/(\d{4})/(\d{2})/(\d{2})/(\d{10})")


class ScheduleError(Exception):
    """A schedule response that cannot be used."""


def tricode(team):
    """Official NHL tricode for an event side, or None when it is not an audited NHL club."""
    if not isinstance(team, dict):
        return None
    entry = TEAMS.get(str(team.get("id") or ""))
    if not entry or team.get("code") not in entry[0]:
        return None
    rc = team.get("rosterCode")
    if rc is not None and rc != entry[1]:
        return None
    return entry[1]


def event_date(ev):
    """The event's game day as YYYY-MM-DD (from ESPN's scoreboard date), or None."""
    ds = str(ev.get("espnDate") or "")
    return f"{ds[:4]}-{ds[4:6]}-{ds[6:]}" if re.fullmatch(r"\d{8}", ds) else None


def identity(ev):
    """(date, away, home) for an NHL event, or None when it cannot be identified."""
    d, a, h = event_date(ev), tricode(ev.get("awayTeam")), tricode(ev.get("homeTeam"))
    return (d, a, h) if d and a and h and a != h else None


def gamecenter_url(link, game_id, date, away, home):
    """The full NHL.com URL when `link` is exactly this game's official Gamecenter path, else None."""
    if not isinstance(link, str):
        return None
    m = LINK.fullmatch(link.strip())
    if not m:
        return None
    if (m.group(1), m.group(2)) != (away.lower(), home.lower()) or f"{m.group(3)}-{m.group(4)}-{m.group(5)}" != date or m.group(6) != game_id:
        return None
    return SITE + m.group(0)


def parse_time(value):
    try:
        return datetime.fromisoformat(str(value).replace("Z", "+00:00")).astimezone(timezone.utc)
    except (TypeError, ValueError):
        return None


def parse_schedule(data):
    """{date: [game, ...]} from one schedule response; each game {id, away, home, start, link, state}.
    Raises ScheduleError when the response has no usable gameWeek."""
    if not isinstance(data, dict) or not isinstance(data.get("gameWeek"), list):
        raise ScheduleError("response has no gameWeek list")
    out = {}
    for day in data["gameWeek"]:
        if not isinstance(day, dict) or not DATE.fullmatch(str(day.get("date") or "")) or not isinstance(day.get("games"), list):
            continue
        games = out.setdefault(day["date"], [])
        for g in day["games"]:
            if not isinstance(g, dict):
                continue
            gid = str(g.get("id") or "")
            away = (g.get("awayTeam") or {}).get("abbrev") if isinstance(g.get("awayTeam"), dict) else None
            home = (g.get("homeTeam") or {}).get("abbrev") if isinstance(g.get("homeTeam"), dict) else None
            if g.get("gameDate") not in (None, day["date"]):
                continue                                 # a game listed under another day: never trusted
            games.append({"id": gid, "away": away, "home": home, "start": parse_time(g.get("startTimeUTC")),
                          "link": g.get("gameCenterLink"), "state": str(g.get("gameState") or "")})
    if not out:
        raise ScheduleError("gameWeek lists no dates")
    return out


def match(ev, ident, games):
    """(status, game) for one event against the NHL games of its date: status matched / unmatched / ambiguous /
    rejected:<reason>."""
    d, away, home = ident
    hits = [g for g in games if g["away"] == away and g["home"] == home]
    if not hits:
        return "unmatched", None
    if len(hits) > 1:
        return "ambiguous", None
    g = hits[0]
    if not GAME_ID.fullmatch(g["id"]):
        return "rejected:no official game id", g
    start = parse_time(ev.get("startTimeUTC"))
    if g["start"] and start and abs((g["start"] - start).total_seconds()) > START_TOLERANCE_S:
        return "rejected:start time differs", g
    if not gamecenter_url(g["link"], g["id"], d, away, home):
        return "rejected:no exact gameCenterLink", g
    return "matched", g


def reusable(ev, previous):
    """The previous event's verified link when its identity still matches this event, else None."""
    old = ((previous or {}).get("officialLinks") or {}).get("nhl") if isinstance(previous, dict) else None
    ident = identity(ev)
    if not isinstance(old, dict) or not ident or (old.get("date"), old.get("away"), old.get("home")) != ident:
        return None
    gid, url = str(old.get("gameId") or ""), old.get("url")
    if not GAME_ID.fullmatch(gid) or not isinstance(url, str) or not url.startswith(SITE):
        return None
    if gamecenter_url(url[len(SITE):], gid, *ident) != url:
        return None
    return {"gameId": gid, "url": url, "date": ident[0], "away": ident[1], "home": ident[2]}


def resolve(events, previous_by_id, get_json, persist=True, sleep=time.sleep):
    """Attach officialLinks.nhl to NHL events. Returns (events, report).
    persist=False (probe): the events are returned unchanged; the report says what would be stored.
    report = {requests, errors, rows: [{eventId, date, away, home, status, gameId, url, nhlLink}], counts}"""
    rows, need, by_date = [], {}, {}
    prepared = []
    for ev in events:
        ident = identity(ev)
        reuse = reusable(ev, previous_by_id.get(ev.get("eventId")))
        prepared.append((ev, ident, reuse))
        if ident and not reuse:
            need.setdefault(ident[0], []).append(ev.get("eventId"))
    requests, errors = 0, []
    pending = sorted(need)
    while pending and requests < MAX_REQUESTS:
        first = pending[0]
        requests += 1
        try:
            got = parse_schedule(get_json(API + first))
        except Exception as exc:                             # network, HTTP status, JSON, shape
            errors.append(f"{first}: {type(exc).__name__}: {str(exc)[:160]}")
            got = {}
        by_date.update(got)
        covered = set(got)
        if first not in covered:
            by_date.setdefault(first, None)                  # this date failed or was not listed: give up on it this run
        pending = [d for d in pending if d not in covered and d != first]
        if pending and requests < MAX_REQUESTS:
            sleep(REQUEST_PAUSE)
    # one NHL game may be claimed by one event only
    claims, results = {}, {}
    for ev, ident, reuse in prepared:
        if reuse:
            results[id(ev)] = ("reused", {"id": reuse["gameId"], "link": reuse["url"][len(SITE):]}, reuse)
            continue
        if not ident:
            results[id(ev)] = ("skipped:unknown team or date", None, None)
            continue
        games = by_date.get(ident[0])
        if games is None:
            results[id(ev)] = ("not checked:schedule unavailable", None, None)
            continue
        status, g = match(ev, ident, games)
        results[id(ev)] = (status, g, None)
        if status == "matched":
            claims.setdefault(g["id"], []).append(id(ev))
    for gid, evs in claims.items():
        if len(evs) > 1:
            for k in evs:
                results[k] = ("ambiguous", results[k][1], None)
    out = []
    for ev, ident, reuse in prepared:
        status, g, kept = results[id(ev)]
        link = None
        if status == "reused":
            link = kept
        elif status == "matched":
            link = {"gameId": g["id"], "url": gamecenter_url(g["link"], g["id"], *ident), "date": ident[0], "away": ident[1], "home": ident[2]}
        rows.append({"eventId": ev.get("eventId"), "date": ident[0] if ident else event_date(ev),
                     "away": ident[1] if ident else (ev.get("awayTeam") or {}).get("code"),
                     "home": ident[2] if ident else (ev.get("homeTeam") or {}).get("code"),
                     "state": (ev.get("status") or {}).get("state"), "status": status,
                     "gameId": g["id"] if g else None, "url": link["url"] if link else None,
                     "nhlLink": g.get("link") if g else None})
        if not persist:
            out.append(ev)
            continue
        new = dict(ev)
        links = dict(new.get("officialLinks") or {}) if isinstance(new.get("officialLinks"), dict) else {}
        links.pop("nhl", None)
        if link:
            links["nhl"] = link
        if links:
            new["officialLinks"] = links
        else:
            new.pop("officialLinks", None)
        out.append(new)
    counts = {}
    for r in rows:
        k = r["status"].split(":")[0]
        counts[k] = counts.get(k, 0) + 1
    return out, {"requests": requests, "errors": errors, "rows": rows, "counts": counts}
