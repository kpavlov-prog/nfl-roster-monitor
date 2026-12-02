"""Tests for scripts/check_upcoming_events.py (Games page schedule data). No network: a fake ESPN."""
import importlib.util
import json
import os
import sys
import tempfile
import unittest
from datetime import date
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
TODAY = date(2026, 11, 25)


def load_checker():
    spec = importlib.util.spec_from_file_location("check_upcoming_events_under_test", ROOT / "scripts" / "check_upcoming_events.py")
    m = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m)
    return m


def team(tid, abbr, name):
    return {"id": str(tid), "abbreviation": abbr, "displayName": name, "shortDisplayName": name.split()[-1], "logo": f"https://a.espncdn.com/{abbr}.png"}


def event(eid, when, home, away, state="pre", status_name=None, home_score="0", away_score="0", period=0, clock="0:00",
          neutral=False, detail=None, away_first=False):
    names = {"pre": "STATUS_SCHEDULED", "in": "STATUS_IN_PROGRESS", "post": "STATUS_FINAL"}
    comps = [{"homeAway": "home", "team": home, "score": home_score}, {"homeAway": "away", "team": away, "score": away_score}]
    if away_first:
        comps.reverse()
    return {"id": str(eid), "date": when, "name": f"{away['displayName']} at {home['displayName']}",
            "status": {"period": period, "displayClock": clock,
                       "type": {"name": status_name or names[state], "state": state, "completed": state == "post",
                                "shortDetail": detail or {"pre": "11/25 - 7:00 PM EST", "in": f"Q{period} {clock}", "post": "Final"}[state]}},
            "season": {"year": 2027, "type": 2}, "week": {"number": 12},
            "competitions": [{"competitors": comps, "neutralSite": neutral, "venue": {"fullName": "Arena"}}]}


DUKE, KU, UK = team(150, "DUKE", "Duke Blue Devils"), team(2305, "KU", "Kansas Jayhawks"), team(96, "UK", "Kentucky Wildcats")
NOND1, NOND1B = team(99001, "DII", "Division Two College"), team(99002, "DII2", "Another Small College")
BAMA, FCS1, FCS2 = team(333, "ALA", "Alabama Crimson Tide"), team(2534, "SAM", "Sam Houston FCS"), team(2535, "FCS", "Other FCS")
BOS, NYK = team(2, "BOS", "Boston Celtics"), team(18, "NY", "New York Knicks")
LAK, NJD = team(8, "LA", "Los Angeles Kings"), team(11, "NJ", "New Jersey Devils")
WSH, DAL = team(28, "WSH", "Washington Commanders"), team(6, "DAL", "Dallas Cowboys")
TBD = {"id": "-1", "abbreviation": "TBD", "displayName": "TBD"}


class FakeESPN:
    """Scoreboard answers keyed by (league path, ESPN date). Unknown -> empty slate."""
    def __init__(self):
        self.boards, self.fail, self.calls = {}, set(), []

    def set(self, league, ds, events):
        self.boards[(league, ds)] = events

    def get(self, url):
        self.calls.append(url)
        path = url.split("/sports/")[1].split("/scoreboard")[0]
        ds = url.split("dates=")[1][:8]
        if (path, ds) in self.fail:
            raise RuntimeError("HTTP 503")
        value = self.boards.get((path, ds), [])
        if value == "malformed":
            return {"no": "events"}
        return {"events": json.loads(json.dumps(value))}


P = {"nfl": "football/nfl", "ncaaf": "football/college-football", "nba": "basketball/nba", "wnba": "basketball/wnba",
     "ncaab": "basketball/mens-college-basketball", "mlb": "baseball/mlb", "nhl": "hockey/nhl"}


class Site:
    def __init__(self, tmp):
        self.m = m = load_checker()
        root = Path(tmp)
        m.DATA, m.OUT = root / "data", root / "data" / "events"
        m.REQUEST_PAUSE = 0
        self.espn = FakeESPN()
        m.get_json = self.espn.get
        self.postgame_calls = []
        def no_network(*a, **k):                     # the postgame steps must never reach NBA / NFL from a unit test
            self.postgame_calls.append(a[0] if a else None)
            raise RuntimeError("postgame network is disabled in tests")
        m.POSTGAME_FETCH = m.NFL_POSTGAME_GET = no_network
        teams = {"nfl": [("teamCode", c) for c in ("WAS", "DAL")], "nba": [("teamCode", c) for c in ("BOS", "NY")],
                 "wnba": [("teamCode", "LV")], "mlb": [("teamCode", "NYY")], "nhl": [("teamCode", c) for c in ("LAK", "NJD")],
                 "ncaaf": [("teamId", "333", "ALA")], "ncaab": [("teamId", "150", "DUKE"), ("teamId", "2305", "KU"), ("teamId", "96", "UK")]}
        for lg, rows in teams.items():
            (m.DATA / lg).mkdir(parents=True, exist_ok=True)
            status = [{"teamCode": r[1]} if r[0] == "teamCode" else {"teamId": r[1], "teamCode": r[2]} for r in rows]
            (m.DATA / lg / "status.json").write_text(json.dumps(status), encoding="utf-8")

    def run(self, today=TODAY):
        with mock.patch("builtins.print"):
            return self.m.run(today)

    def read(self, name):
        p = self.m.OUT / name
        return json.loads(p.read_text(encoding="utf-8")) if p.exists() else None

    def events(self, league=None):
        evs = (self.read("upcoming.json") or {}).get("events", [])
        return [e for e in evs if league is None or e["leagueKey"] == league]


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(); self.addCleanup(self.tmp.cleanup)
        self.s = Site(self.tmp.name)


class Schedule(Base):
    def test_all_seven_leagues_normalised_into_one_schema(self):
        e = self.s.espn
        e.set(P["nfl"], "20261126", [event(1, "2026-11-26T21:30Z", DAL, WSH)])
        e.set(P["ncaaf"], "20261128", [event(2, "2026-11-28T17:00Z", BAMA, FCS1)])
        e.set(P["nba"], "20261125", [event(3, "2026-11-26T00:30Z", NYK, BOS)])
        e.set(P["wnba"], "20261125", [])
        e.set(P["ncaab"], "20261125", [event(4, "2026-11-25T23:00Z", DUKE, KU)])
        e.set(P["mlb"], "20261125", [])
        e.set(P["nhl"], "20261125", [event(5, "2026-11-26T00:00Z", NJD, LAK)])
        self.s.run()
        u = self.s.read("upcoming.json")
        self.assertEqual(sorted(e["leagueKey"] for e in u["events"]), ["nba", "ncaab", "ncaaf", "nfl", "nhl"])
        self.assertEqual(u["window"], {"fromUTC": "2026-11-24T00:00:00Z", "toUTC": "2026-12-03T05:00:00Z"})
        for name in ("nfl", "ncaaf", "nba", "wnba", "ncaab", "mlb", "nhl"):
            self.assertIsNotNone(self.s.read(f"{name}.json"), name)
        nba = self.s.events("nba")[0]
        self.assertEqual(set(nba), {"eventId", "league", "leagueKey", "sport", "startTimeUTC", "espnDate", "homeTeam", "awayTeam", "venue",
                                    "neutralSite", "status", "score", "gameState", "externalLinks", "seasonType", "week", "source", "updatedAt"})
        self.assertEqual((nba["startTimeUTC"], nba["espnDate"], nba["league"], nba["sport"]), ("2026-11-26T00:30:00Z", "20261125", "NBA", "basketball"))
        self.assertEqual(nba["score"], {"home": None, "away": None})       # no score before the game
        self.assertEqual(len(self.s.espn.calls), 70)                      # 7 leagues x 10 ESPN dates, one request each

    def test_home_and_away_come_from_espn_flags_never_from_order(self):
        self.s.espn.set(P["nba"], "20261125", [event(3, "2026-11-26T00:30Z", NYK, BOS, state="post", home_score="101", away_score="99", away_first=True)])
        self.s.run()
        ev = self.s.events("nba")[0]
        self.assertEqual((ev["homeTeam"]["code"], ev["awayTeam"]["code"], ev["score"]), ("NY", "BOS", {"home": 101, "away": 99}))

    def test_event_without_one_home_and_one_away_is_skipped(self):
        bad = event(9, "2026-11-25T23:00Z", DUKE, KU); bad["competitions"][0]["competitors"][1]["homeAway"] = "home"
        self.s.espn.set(P["ncaab"], "20261125", [bad, event(10, "2026-11-25T23:30Z", UK, KU)])
        self.s.run()
        self.assertEqual([e["eventId"] for e in self.s.events("ncaab")], ["10"])
        self.assertEqual(self.s.read("ncaab.json")["dates"]["20261125"]["skipped"], 1)

    def test_neutral_site(self):
        self.s.espn.set(P["ncaab"], "20261126", [event(4, "2026-11-26T17:00Z", DUKE, UK, neutral=True)])
        self.s.run()
        self.assertTrue(self.s.events("ncaab")[0]["neutralSite"])

    def test_week_and_season_type(self):
        self.s.espn.set(P["nfl"], "20261126", [event(1, "2026-11-26T21:30Z", DAL, WSH)])
        self.s.run()
        ev = self.s.events("nfl")[0]
        self.assertEqual((ev["seasonType"], ev["week"]), (2, 12))


PATHS = {"nfl": "nfl", "ncaaf": "college-football", "nba": "nba", "wnba": "wnba", "ncaab": "mens-college-basketball", "mlb": "mlb", "nhl": "nhl"}


def with_link(ev, href, rel=("summary", "desktop", "event")):
    ev["links"] = [{"rel": ["pbp", "desktop"], "href": "https://www.espn.com/x/playbyplay/_/gameId/" + ev["id"]}, {"rel": list(rel), "href": href}]
    return ev


class ExternalLinks(Base):
    def test_espn_game_page_for_every_league(self):
        teams = {"nfl": (DAL, WSH), "ncaaf": (BAMA, FCS1), "nba": (NYK, BOS), "wnba": (team(17, "LV", "Las Vegas Aces"), team(18, "NYL", "New York Liberty")),
                 "ncaab": (DUKE, KU), "mlb": (team(10, "NYY", "New York Yankees"), team(2, "BOS", "Boston Red Sox")), "nhl": (NJD, LAK)}
        for i, (lg, (h, a)) in enumerate(teams.items()):
            ev = event(5000 + i, "2026-11-26T00:30Z", h, a, state=["pre", "in", "post"][i % 3])
            self.s.espn.set(P[lg], "20261125", [with_link(ev, f"https://www.espn.com/{PATHS[lg]}/game/_/gameId/{5000 + i}/away-home")])
        self.s.run()
        for i, lg in enumerate(teams):
            ev = self.s.events(lg)[0]
            self.assertEqual(ev["externalLinks"], [{"type": "espn", "label": "ESPN", "url": f"https://www.espn.com/{PATHS[lg]}/game/_/gameId/{5000 + i}/away-home", "verified": True}], lg)

    def test_unsafe_or_mismatched_links_are_dropped(self):
        bad = ["https://www.espn.com/nba/game/_/gameId/999/other-game",          # other event id
               "https://www.espn.com/nhl/game/_/gameId/7",                       # other league's path
               "https://evil.example/nba/game/_/gameId/7", "https://www.espn.com.evil.example/nba/game/_/gameId/7",
               "javascript:alert(1)", "data:text/html,x", "http://www.espn.com/nba/game/_/gameId/7", "not a url", ""]
        for j, href in enumerate(bad):
            ev = with_link(event(7, "2026-11-26T00:30Z", NYK, BOS), href)
            self.s.espn.set(P["nba"], "20261125", [ev]); self.s.run()
            self.assertEqual(self.s.events("nba")[0]["externalLinks"], [], href)

    def test_missing_links_or_wrong_rel_give_no_link_and_no_issue(self):
        ev = with_link(event(7, "2026-11-26T00:30Z", NYK, BOS), "https://www.espn.com/nba/game/_/gameId/7", rel=("boxscore", "desktop"))
        self.s.espn.set(P["nba"], "20261125", [ev, event(8, "2026-11-26T01:30Z", BOS, NYK)]); self.s.run()
        self.assertEqual([e["externalLinks"] for e in self.s.events("nba")], [[], []])
        self.assertEqual(self.s.read("source_issues.json"), [])
        self.assertEqual(self.s.read("nba.json")["dates"]["20261125"]["status"], "ok")


SB = "https://stats.statbroadcast.com/broadcast/?id=123456"


class StatBroadcastLinks(Base):
    """StatBroadcast links come only from the hand-maintained mapping, keyed by ESPN event id; never fetched."""
    def mapping(self, data):
        self.s.m.OUT.mkdir(parents=True, exist_ok=True)
        (self.s.m.OUT / "statbroadcast_links.json").write_text(data if isinstance(data, str) else json.dumps(data), encoding="utf-8")

    def college(self, eid=7001):
        self.s.espn.set(P["ncaab"], "20261125", [with_link(event(eid, "2026-11-26T00:30Z", DUKE, KU), f"https://www.espn.com/mens-college-basketball/game/_/gameId/{eid}/ku-duke")])
        self.s.espn.set(P["ncaaf"], "20261125", [with_link(event(eid + 1, "2026-11-26T01:30Z", BAMA, FCS1), f"https://www.espn.com/college-football/game/_/gameId/{eid + 1}/sam-ala")])

    def links(self, lg):
        return self.s.events(lg)[0]["externalLinks"]

    def types(self, lg):
        return [l["type"] for l in self.links(lg)]

    def assert_clean_run(self):
        self.assertEqual(self.s.read("source_issues.json"), [])
        self.assertTrue(all(i["status"] == "ok" for lg in ("ncaab", "ncaaf") for i in self.s.read(f"{lg}.json")["dates"].values()))

    def test_valid_ncaab_and_ncaaf_mappings_append_after_espn(self):
        self.college(); self.mapping({"7001": {"url": SB, "label": "StatBroadcast"}, "7002": {"url": "https://statbroadcast.com/events/game.php?id=9"}})
        self.s.run()
        self.assertEqual(self.links("ncaab"), [{"type": "espn", "label": "ESPN", "url": "https://www.espn.com/mens-college-basketball/game/_/gameId/7001/ku-duke", "verified": True},
                                               {"type": "statbroadcast", "label": "StatBroadcast", "url": SB, "verified": True}])
        self.assertEqual(self.types("ncaaf"), ["espn", "statbroadcast"])
        self.assertEqual(self.links("ncaaf")[1]["url"], "https://statbroadcast.com/events/game.php?id=9")
        self.assert_clean_run()

    def test_bare_www_and_subdomain_hosts_accepted(self):
        for url in ("https://www.statbroadcast.com/broadcast/?id=1", "https://stats.statbroadcast.com/broadcast/?id=2", "https://statbroadcast.com/x"):
            self.assertEqual(self.s.m.statbroadcast_url(url), url)

    def test_missing_file_or_missing_entry_gives_espn_only_and_no_issue(self):
        self.college(); self.s.run()
        self.assertEqual(self.types("ncaab"), ["espn"])
        self.mapping({"7002": {"url": SB}}); self.s.run()                     # only the football game is mapped
        self.assertEqual(self.types("ncaab"), ["espn"])
        self.assert_clean_run()

    def test_wrong_espn_event_id_is_never_matched(self):
        self.college(); self.mapping({"9999999": {"url": SB}, "7001x": {"url": SB}, " 7001": {"url": SB}}); self.s.run()
        self.assertEqual(self.types("ncaab"), ["espn"])
        self.assert_clean_run()

    def test_invalid_urls_are_rejected(self):
        bad = ["http://stats.statbroadcast.com/broadcast/?id=1", "javascript:alert(1)", "data:text/html,x", "file:///etc/passwd",
               "https://statbroadcast.com.evil.io/broadcast/?id=1", "https://evilstatbroadcast.com/x", "https://evil.io/statbroadcast.com/x",
               "https://user@statbroadcast.com/x", "https://statbroadcast.com:8443/x", "https://a.b.statbroadcast.com/x", "https://statbroadcast.com/",
               "https://statbroadcast.com", "not a url", "", "https://statbroadcast.com/x y", "https://statbroadcast.com/x\n", "https://statbroadcast.com/\"><script>",
               "https://STATBROADCAST.COM/x", "https://statbroadcast.com/" + "a" * 300, None, 42, ["https://statbroadcast.com/x"]]
        for url in bad:
            self.assertIsNone(self.s.m.statbroadcast_url(url), repr(url))
        self.college(); self.mapping({"7001": {"url": "javascript:alert(1)"}, "7002": {"url": "http://statbroadcast.com/x"}}); self.s.run()
        self.assertEqual([self.types(lg) for lg in ("ncaab", "ncaaf")], [["espn"], ["espn"]])
        self.assert_clean_run()

    def test_malformed_mapping_file_or_entries_never_fail_the_run(self):
        for data in ("{not json", "[1, 2]", "null", json.dumps({"7001": "https://statbroadcast.com/x"}), json.dumps({"7001": {"href": SB}}), json.dumps({"7001": None})):
            self.college(); self.mapping(data); self.s.run()
            self.assertEqual(self.types("ncaab"), ["espn"], data)
            self.assertEqual(len(self.s.events()), 2)
            self.assert_clean_run()

    def test_one_link_per_event_and_mapping_edits_replace_it(self):
        self.college(); self.mapping({"7001": {"url": SB}}); self.s.run(); self.s.run()
        self.assertEqual(self.types("ncaab"), ["espn", "statbroadcast"])                               # re-runs do not duplicate
        self.mapping({"7001": {"url": "https://stats.statbroadcast.com/broadcast/?id=777"}}); self.s.run()
        self.assertEqual([l["url"] for l in self.links("ncaab") if l["type"] == "statbroadcast"], ["https://stats.statbroadcast.com/broadcast/?id=777"])
        self.mapping({}); self.s.run()
        self.assertEqual(self.types("ncaab"), ["espn"])                                                # removed from the mapping -> removed

    def test_mapping_applies_to_kept_events_when_espn_fails(self):
        self.college(); self.s.run()
        self.s.espn.fail.add((P["ncaab"], "20261125")); self.mapping({"7001": {"url": SB}}); self.s.run()
        self.assertEqual(self.types("ncaab"), ["espn", "statbroadcast"])

    def test_statbroadcast_without_an_espn_link_is_still_allowed(self):
        self.s.espn.set(P["ncaab"], "20261125", [event(7001, "2026-11-26T00:30Z", DUKE, KU)])           # scoreboard gives no ESPN link
        self.mapping({"7001": {"url": SB}}); self.s.run()
        self.assertEqual(self.types("ncaab"), ["statbroadcast"])

    def test_never_for_pro_leagues(self):
        teams = {"nfl": (DAL, WSH), "nba": (NYK, BOS), "wnba": (team(17, "LV", "Las Vegas Aces"), team(18, "NYL", "New York Liberty")),
                 "mlb": (team(10, "NYY", "New York Yankees"), team(2, "BOS", "Boston Red Sox")), "nhl": (NJD, LAK)}
        for i, (lg, (h, a)) in enumerate(teams.items()):
            self.s.espn.set(P[lg], "20261125", [with_link(event(6000 + i, "2026-11-26T00:30Z", h, a), f"https://www.espn.com/{PATHS[lg]}/game/_/gameId/{6000 + i}/x")])
        self.mapping({str(6000 + i): {"url": SB} for i in range(len(teams))}); self.s.run()
        for lg in teams:
            self.assertEqual(self.types(lg), ["espn"], lg)

    def test_statbroadcast_is_never_requested(self):
        self.college(); self.mapping({"7001": {"url": SB}}); self.s.run()
        self.assertTrue(self.s.espn.calls and all(u.startswith("https://site.api.espn.com/") for u in self.s.espn.calls))


SCHOOL = "https://www.statbroadcast.com/events/statmonitr.php?gid=duke"
KAN = "https://www.statbroadcast.com/events/statmonitr.php?gid=kan"


class StatBroadcastUniversities(Base):
    """University shortcuts: hand-maintained, one entry per ESPN team id, written once into upcoming.json."""
    def teams(self, data):
        self.s.m.OUT.mkdir(parents=True, exist_ok=True)
        (self.s.m.OUT / "statbroadcast_teams.json").write_text(data if isinstance(data, str) else json.dumps(data), encoding="utf-8")

    def setUp(self):
        super().setUp()
        # Kansas plays both sports here under different roster codes (NCAAF KAN, NCAAB KU); same ESPN id 2305
        (self.s.m.DATA / "ncaaf" / "status.json").write_text(json.dumps([{"teamId": "333", "teamCode": "ALA", "teamName": "Alabama Crimson Tide"},
                                                                          {"teamId": "2305", "teamCode": "KAN", "teamName": "Kansas Jayhawks"}]), encoding="utf-8")
        self.s.espn.set(P["ncaab"], "20261125", [with_link(event(7001, "2026-11-26T00:30Z", DUKE, KU), "https://www.espn.com/mens-college-basketball/game/_/gameId/7001/ku-duke")])
        self.s.espn.set(P["ncaaf"], "20261125", [with_link(event(7002, "2026-11-26T01:30Z", BAMA, KU), "https://www.espn.com/college-football/game/_/gameId/7002/ku-ala")])

    def schools(self):
        return self.s.read("upcoming.json")["statbroadcastSchools"]

    def test_one_entry_per_university_written_once_and_not_into_events(self):
        self.teams({"2305": {"name": "Kansas", "url": KAN}, "150": {"name": "Duke", "url": SCHOOL}, "333": {"name": "Alabama", "url": "https://statbroadcast.com/events/statmonitr.php?gid=ala"}})
        self.s.run()
        self.assertEqual(self.schools(), {"150": SCHOOL, "333": "https://statbroadcast.com/events/statmonitr.php?gid=ala", "2305": KAN})
        self.assertEqual(list(self.schools()), ["150", "333", "2305"])                                   # stable order
        for lg in ("ncaab", "ncaaf"):
            self.assertEqual([l["type"] for l in self.s.events(lg)[0]["externalLinks"]], ["espn"], lg)  # not copied into events
            self.assertNotIn("statbroadcastSchools", self.s.read(f"{lg}.json"))
        self.assertEqual(self.s.read("source_issues.json"), [])

    def test_ncaaf_only_and_ncaab_only_universities_are_known(self):
        known = self.s.m.college_universities()
        self.assertEqual((known["333"]["ncaaf"], known["333"]["ncaab"]), ("ALA", None))                 # NCAAF only
        self.assertEqual((known["150"]["ncaaf"], known["150"]["ncaab"]), (None, "DUKE"))                # NCAAB only
        self.assertEqual((known["2305"]["ncaaf"], known["2305"]["ncaab"]), ("KAN", "KU"))               # both, different codes
        self.teams({"333": {"url": SCHOOL}, "150": {"url": KAN}}); self.s.run()
        self.assertEqual(set(self.schools()), {"333", "150"})

    def test_bad_entries_are_ignored_and_never_fail_the_run(self):
        self.teams({"2305": {"url": "http://www.statbroadcast.com/events/statmonitr.php?gid=kan"},      # http
                    "150": {"url": "https://evil.example/events/statmonitr.php?gid=duke"},               # other host
                    "96": {"url": "javascript:alert(1)"},
                    "999999": {"url": SCHOOL},                                                           # unknown ESPN id
                    "KU": {"url": SCHOOL}, "Duke": {"url": SCHOOL}, "0150": {"url": SCHOOL}, "-1": {"url": SCHOOL},   # not ids
                    "333": SCHOOL})                                                                      # not an object
        self.s.run()
        self.assertEqual(self.schools(), {})
        self.assertEqual(len(self.s.events()), 2)
        self.assertEqual(self.s.read("source_issues.json"), [])
        self.assertEqual(len(self.s.m.load_statbroadcast_teams()[1]), 9)

    def test_an_id_written_twice_is_rejected_not_last_one_wins(self):
        self.teams('{"150": {"url": "%s"}, "2305": {"url": "%s"}, "150": {"url": "%s"}}' % (SCHOOL, KAN, KAN))
        accepted, rejected = self.s.m.load_statbroadcast_teams()
        self.assertEqual((accepted, rejected), ({"2305": KAN}, [("150", "written more than once in the file")]))

    def test_missing_or_malformed_file_gives_no_shortcuts(self):
        for data in (None, "{not json", "[1]", "null", json.dumps({"NCAAB": {"DUKE": {"url": SCHOOL}}})):   # incl. the old nested format
            p = self.s.m.OUT / "statbroadcast_teams.json"
            if data is None:
                p.unlink(missing_ok=True)
            else:
                self.teams(data)
            self.s.run()
            self.assertEqual(self.schools(), {}, data)
            self.assertEqual(self.s.read("source_issues.json"), [])

    def test_a_shortcut_edit_alone_rewrites_upcoming_and_unchanged_writes_nothing(self):
        self.s.run()
        self.assertFalse(self.s.run()["changed"])
        self.teams({"150": {"url": SCHOOL}})
        self.assertTrue(self.s.run()["changed"])
        self.assertEqual(self.schools(), {"150": SCHOOL})
        self.assertFalse(self.s.run()["changed"])
        self.teams({})
        self.assertTrue(self.s.run()["changed"])
        self.assertEqual(self.schools(), {})

    def test_real_mapping_file_is_valid_and_keeps_the_first_mappings(self):
        raw = (ROOT / "data" / "events" / "statbroadcast_teams.json").read_text(encoding="utf-8")
        real = json.loads(raw)
        first = {"84": ("Indiana", "https://www.statbroadcast.com/events/statmonitr.php?gid=ind"),
                 "228": ("Clemson", "https://www.statbroadcast.com/events/statmonitr.php?gid=clem"),
                 "251": ("Texas", "https://www.statbroadcast.com/events/statmonitr.php?gid=tex"),
                 "290": ("Georgia Southern", "https://www.statbroadcast.com/events/statmonitr.php?gid=geos")}
        self.assertEqual({k: (real[k]["name"], real[k]["url"]) for k in first}, first)                 # never lost or changed
        names = {}                                                                                       # ESPN name for each id, from both team lists
        for lg in ("ncaaf", "ncaab"):
            for r in json.loads((ROOT / "data" / lg / "status.json").read_text(encoding="utf-8")):
                self.assertEqual(names.setdefault(str(r["teamId"]), r["teamName"]), r["teamName"], r)   # same id, same university in both sports
        self.assertEqual(raw.count('": {'), len(real))                                                  # no id written twice in the file
        for tid, v in real.items():
            self.assertIn(tid, names, tid)                                                               # a university in our team lists
            self.assertTrue(names[tid].startswith(v["name"]), (tid, v["name"], names[tid]))             # the name matches ESPN's for that id
            self.assertEqual(self.s.m.statbroadcast_url(v["url"]), v["url"], tid)                       # passes the URL rule
        self.assertEqual(len(set(v["url"] for v in real.values())), len(real))                          # one page per university
        # each committed id is exactly this ESPN university (e.g. Oregon 2483, not Oregon State 204; Virginia 258, not Virginia Tech 259)
        self.assertEqual({tid: names[tid] for tid in real}, {
            "2": "Auburn Tigers", "5": "UAB Blazers", "6": "South Alabama Jaguars", "8": "Arkansas Razorbacks", "9": "Arizona State Sun Devils",
            "12": "Arizona Wildcats", "13": "Cal Poly Mustangs", "16": "Sacramento State Hornets", "23": "San José State Spartans",
            "24": "Stanford Cardinal", "26": "UCLA Bruins", "28": "UC San Diego Tritons", "30": "USC Trojans", "36": "Colorado State Rams",
            "41": "UConn Huskies", "46": "Georgetown Hoyas", "48": "Delaware Blue Hens", "52": "Florida State Seminoles",
            "55": "Jacksonville State Gamecocks", "58": "South Florida Bulls", "59": "Georgia Tech Yellow Jackets", "62": "Hawai'i Rainbow Warriors",
            "66": "Iowa State Cyclones", "68": "Boise State Broncos", "71": "Bradley Braves", "77": "Northwestern Wildcats", "82": "UIC Flames",
            "84": "Indiana Hoosiers", "87": "Notre Dame Fighting Irish", "93": "Murray State Racers", "96": "Kentucky Wildcats",
            "97": "Louisville Cardinals", "99": "LSU Tigers", "103": "Boston College Eagles", "111": "Northeastern Huskies", "119": "Towson Tigers",
            "120": "Maryland Terrapins", "127": "Michigan State Spartans", "135": "Minnesota Golden Gophers", "139": "Saint Louis Billikens",
            "142": "Missouri Tigers", "145": "Ole Miss Rebels", "147": "Montana State Bobcats", "149": "Montana Grizzlies",
            "150": "Duke Blue Devils", "152": "NC State Wolfpack", "153": "North Carolina Tar Heels", "154": "Wake Forest Demon Deacons",
            "156": "Creighton Bluejays", "158": "Nebraska Cornhuskers", "164": "Rutgers Scarlet Knights", "166": "New Mexico State Aggies",
            "167": "New Mexico Lobos", "171": "Columbia Lions", "183": "Syracuse Orange", "194": "Ohio State Buckeyes", "195": "Ohio Bobcats",
            "197": "Oklahoma State Cowboys", "201": "Oklahoma Sooners", "202": "Tulsa Golden Hurricane", "204": "Oregon State Beavers",
            "213": "Penn State Nittany Lions", "218": "Temple Owls", "222": "Villanova Wildcats", "227": "Rhode Island Rams",
            "228": "Clemson Tigers", "231": "Furman Paladins", "232": "Charleston Cougars", "233": "South Dakota Coyotes", "235": "Memphis Tigers",
            "236": "Chattanooga Mocs", "238": "Vanderbilt Commodores", "239": "Baylor Bears", "242": "Rice Owls", "245": "Texas A&M Aggies",
            "249": "North Texas Mean Green", "250": "UT Arlington Mavericks", "251": "Texas Longhorns", "252": "BYU Cougars",
            "253": "Southern Utah Thunderbirds", "254": "Utah Utes", "256": "James Madison Dukes", "257": "Richmond Spiders",
            "258": "Virginia Cavaliers", "259": "Virginia Tech Hokies", "264": "Washington Huskies", "265": "Washington State Cougars",
            "270": "Milwaukee Panthers", "275": "Wisconsin Badgers", "276": "Marshall Thundering Herd", "277": "West Virginia Mountaineers",
            "278": "Fresno State Bulldogs", "282": "Indiana State Sycamores", "288": "Lipscomb Bisons", "290": "Georgia Southern Eagles",
            "295": "Old Dominion Monarchs", "301": "San Diego Toreros", "302": "UC Davis Aggies", "304": "Idaho State Bengals",
            "305": "DePaul Blue Demons", "324": "Coastal Carolina Chanticleers", "326": "Texas State Bobcats", "328": "Utah State Aggies",
            "338": "Kennesaw State Owls", "339": "Evansville Purple Aces", "344": "Mississippi State Bulldogs", "350": "UNC Wilmington Seahawks",
            "357": "Texas A&M-Corpus Christi Islanders", "2000": "Abilene Christian Wildcats", "2005": "Air Force Falcons",
            "2010": "Alabama A&M Bulldogs", "2011": "Alabama State Hornets", "2026": "App State Mountaineers", "2031": "Little Rock Trojans",
            "2032": "Arkansas State Red Wolves", "2046": "Austin Peay Governors", "2050": "Ball State Cardinals", "2057": "Belmont Bruins",
            "2086": "Butler Bulldogs", "2097": "Campbell Fighting Camels", "2116": "UCF Knights", "2130": "Chicago State Cougars",
            "2132": "Cincinnati Bearcats", "2168": "Dayton Flyers", "2181": "Drake Bulldogs", "2182": "Drexel Dragons",
            "2199": "Eastern Michigan Eagles", "2210": "Elon Phoenix", "2217": "Fairfield Stags", "2226": "Florida Atlantic Owls",
            "2241": "Gardner-Webb Runnin' Bulldogs", "2244": "George Mason Patriots", "2247": "Georgia State Panthers", "2250": "Gonzaga Bulldogs",
            "2261": "Hampton Pirates", "2275": "Hofstra Pride", "2277": "Houston Christian Huskies", "2287": "Illinois State Redbirds",
            "2296": "Jackson State Tigers", "2305": "Kansas Jayhawks", "2306": "Kansas State Wildcats", "2320": "Lamar Cardinals",
            "2335": "Liberty Flames", "2348": "Louisiana Tech Bulldogs", "2349": "UMass Lowell River Hawks", "2350": "Loyola Chicago Ramblers",
            "2351": "Loyola Marymount Lions", "2377": "McNeese Cowboys", "2382": "Mercer Bears", "2390": "Miami Hurricanes",
            "2405": "Monmouth Hawks", "2413": "Morehead State Eagles", "2426": "Navy Midshipmen", "2428": "North Carolina Central Eagles",
            "2429": "Charlotte 49ers", "2430": "UNC Greensboro Spartans", "2433": "UL Monroe Warhawks", "2437": "Omaha Mavericks",
            "2439": "UNLV Rebels", "2440": "Nevada Wolf Pack", "2447": "Nicholls Colonels", "2448": "North Carolina A&T Aggies",
            "2449": "North Dakota State Bison", "2453": "North Alabama Lions", "2466": "Northwestern State Demons",
            "2473": "Oakland Golden Grizzlies", "2483": "Oregon Ducks", "2492": "Pepperdine Waves", "2501": "Portland Pilots",
            "2502": "Portland State Vikings", "2504": "Prairie View A&M Panthers", "2506": "Presbyterian Blue Hose", "2507": "Providence Friars",
            "2509": "Purdue Boilermakers", "2511": "Queens University Royals", "2534": "Sam Houston Bearkats", "2535": "Samford Bulldogs",
            "2539": "San Francisco Dons", "2541": "Santa Clara Broncos", "2545": "SE Louisiana Lions", "2547": "Seattle U Redhawks",
            "2550": "Seton Hall Pirates", "2565": "SIU Edwardsville Cougars", "2571": "South Dakota State Jackrabbits",
            "2572": "Southern Miss Golden Eagles", "2579": "South Carolina Gamecocks", "2599": "St. John's Red Storm", "2608": "Saint Mary's Gaels",
            "2617": "Stephen F. Austin Lumberjacks", "2619": "Stony Brook Seawolves", "2623": "Missouri State Bears",
            "2627": "Tarleton State Texans", "2628": "TCU Horned Frogs", "2630": "UT Martin Skyhawks", "2633": "Tennessee Volunteers",
            "2635": "Tennessee Tech Golden Eagles", "2636": "UTSA Roadrunners", "2638": "UTEP Miners", "2641": "Texas Tech Red Raiders",
            "2649": "Toledo Rockets", "2653": "Troy Trojans", "2655": "Tulane Green Wave", "2670": "VCU Rams", "2711": "Western Michigan Broncos",
            "2717": "Western Carolina Catamounts", "2724": "Wichita State Shockers", "2729": "William & Mary Tribe", "2737": "Winthrop Eagles",
            "2751": "Wyoming Cowboys", "2752": "Xavier Musketeers", "2837": "East Texas A&M Lions", "2856": "California Baptist Lancers",
            "3084": "Utah Valley Wolverines"})

    def test_never_requested(self):
        self.teams({"150": {"url": SCHOOL}}); self.s.run()
        self.assertTrue(self.s.espn.calls and all(u.startswith("https://site.api.espn.com/") for u in self.s.espn.calls))


class StatBroadcastChecklist(Base):
    """scripts/statbroadcast_teams_report.py: one row per university, coverage per league and combined."""
    def setUp(self):
        super().setUp()
        spec = importlib.util.spec_from_file_location("sb_report_under_test", ROOT / "scripts" / "statbroadcast_teams_report.py")
        self.r = importlib.util.module_from_spec(spec); spec.loader.exec_module(self.r)
        self.r.E = self.s.m
        (self.s.m.DATA / "ncaaf" / "status.json").write_text(json.dumps([{"teamId": "333", "teamCode": "ALA", "teamName": "Alabama Crimson Tide"},
                                                                          {"teamId": "2305", "teamCode": "KAN", "teamName": "Kansas Jayhawks"}]), encoding="utf-8")
        (self.s.m.DATA / "ncaab" / "status.json").write_text(json.dumps([{"teamId": i, "teamCode": c, "teamName": n} for i, c, n in
                                                                          (("150", "DUKE", "Duke Blue Devils"), ("2305", "KU", "Kansas Jayhawks"), ("96", "UK", "Kentucky Wildcats"))]), encoding="utf-8")
        self.s.espn.set(P["ncaab"], "20261125", [event(7001, "2026-11-26T00:30Z", DUKE, KU), event(7002, "2026-11-26T02:30Z", UK, DUKE),
                                                 event(7003, "2026-11-26T03:30Z", KU, NOND1)])                    # non-D1 opponent: no row
        self.s.espn.set(P["ncaaf"], "20261125", [event(7004, "2026-11-26T01:30Z", BAMA, KU), event(7005, "2026-11-26T04:30Z", BAMA, FCS1)])
        self.s.espn.set(P["nba"], "20261125", [event(7006, "2026-11-26T01:30Z", NYK, BOS)])                       # pro league: not counted

    def teams(self, data):
        self.s.m.OUT.mkdir(parents=True, exist_ok=True)
        (self.s.m.OUT / "statbroadcast_teams.json").write_text(data if isinstance(data, str) else json.dumps(data), encoding="utf-8")

    def run_report(self, *args):
        self.s.run(); lines = []
        return self.r.main(list(args), out=lines.append), lines

    def test_one_row_per_university_across_both_sports(self):
        self.teams({"2305": {"name": "Kansas", "url": KAN}})
        csv_path = Path(self.tmp.name) / "checklist.csv"
        code, lines = self.run_report("--current-games", "--csv", str(csv_path))
        self.assertEqual(code, 0)
        rows = csv_path.read_text(encoding="utf-8-sig").splitlines()
        self.assertEqual(rows, ["ESPN team ID,University,NCAAF code,NCAAB code,NCAAF games,NCAAB games,StatBroadcast URL,Status,Notes",
                                f"2305,Kansas Jayhawks,KAN,KU,1,2,{KAN},mapped,",                               # once, both codes
                                "333,Alabama Crimson Tide,ALA,,2,0,,missing,", "150,Duke Blue Devils,,DUKE,0,2,,missing,",
                                "96,Kentucky Wildcats,,UK,0,1,,missing,"])
        self.assertIn("Mapped universities: 1 of 4 in our NCAAF / NCAAB team lists", lines)
        self.assertIn("  Monitored universities in the window: 4; mapped 1, still missing 3", lines)

    def test_coverage_per_league_and_combined(self):
        self.teams({"2305": {"url": KAN}, "150": {"url": SCHOOL}})
        _, lines = self.run_report("--current-games")
        self.assertIn("  NCAAF games: 2; both university shortcuts 0, one 1, none 1", lines)       # ALA-KAN one; ALA-FCS none
        self.assertIn("  NCAAB games: 3; both university shortcuts 1, one 2, none 0", lines)       # DUKE-KU both; UK-DUKE, KU-NOND1 one
        self.assertIn("  Combined games: 5; both university shortcuts 1, one 3, none 1", lines)

    def test_worksheet_selection_and_missing_list(self):
        ws = Path(self.tmp.name) / "batch.csv"
        code, lines = self.run_report("--current-games", "--worksheet", str(ws), "--min-games", "NCAAF=1", "--min-games", "NCAAB=2")
        self.assertEqual([l.split(",")[1] for l in ws.read_text(encoding="utf-8-sig").splitlines()[1:]],
                         ["Alabama Crimson Tide", "Duke Blue Devils", "Kansas Jayhawks"])                  # A-Z; Kentucky has 1 NCAAB game
        _, lines = self.run_report("--missing")
        self.assertEqual(len([l for l in lines if l.startswith("  missing ")]), 4)
        with self.assertRaises(SystemExit):
            with mock.patch("sys.stderr"):
                self.r.main(["--current-games", "--worksheet", str(ws)])                                  # a worksheet needs a selection

    def test_conflicts_name_mismatch_and_ignored_entries_are_reported(self):
        self.teams({"150": {"name": "Duke", "url": SCHOOL}, "96": {"name": "Kentucky", "url": SCHOOL},   # one URL, two universities
                    "2305": {"name": "Kentucky", "url": KAN},                                             # wrong id for that name
                    "77": {"url": KAN}})                                                                  # unknown id
        code, lines = self.run_report()
        self.assertEqual(code, 1)
        self.assertIn(f"CONFLICT {SCHOOL} is mapped to more than one university: 96 Kentucky Wildcats, 150 Duke Blue Devils", lines)
        self.assertIn("WARNING 2305: name in the file 'Kentucky' does not match ESPN's 'Kansas Jayhawks'; check the id", lines)
        self.assertIn("IGNORED 77: not in our NCAAF or NCAAB team list", lines)


class Relevance(Base):
    def test_ncaab_d1_vs_d1_and_d1_vs_non_d1_included_non_d1_pair_excluded(self):
        self.s.espn.set(P["ncaab"], "20261125", [event(1, "2026-11-25T23:00Z", DUKE, KU), event(2, "2026-11-25T23:00Z", UK, NOND1),
                                                  event(3, "2026-11-25T23:00Z", NOND1, NOND1B)])
        self.s.run()
        evs = {e["eventId"]: e for e in self.s.events("ncaab")}
        self.assertEqual(sorted(evs), ["1", "2"])
        self.assertEqual((evs["2"]["homeTeam"]["monitored"], evs["2"]["awayTeam"]["monitored"]), (True, False))

    def test_ncaaf_fbs_vs_fcs_included_fcs_pair_excluded(self):
        self.s.espn.set(P["ncaaf"], "20261128", [event(1, "2026-11-28T17:00Z", BAMA, FCS1), event(2, "2026-11-28T17:00Z", FCS1, FCS2)])
        self.s.run()
        self.assertEqual([e["eventId"] for e in self.s.events("ncaaf")], ["1"])

    def test_pro_abbreviations_that_differ_from_our_codes_still_match(self):
        self.s.espn.set(P["nhl"], "20261125", [event(5, "2026-11-26T00:00Z", NJD, LAK)])
        self.s.espn.set(P["nfl"], "20261126", [event(1, "2026-11-26T21:30Z", DAL, WSH)])
        self.s.run()
        nhl, nfl = self.s.events("nhl")[0], self.s.events("nfl")[0]
        self.assertTrue(nhl["homeTeam"]["monitored"] and nhl["awayTeam"]["monitored"])
        self.assertEqual(nhl["homeTeam"]["code"], "NJ")                   # ESPN's code is kept as-is
        self.assertEqual((nhl["homeTeam"]["rosterCode"], nhl["awayTeam"]["rosterCode"]), ("NJD", "LAK"))   # our code, for links
        self.assertTrue(nfl["awayTeam"]["monitored"])
        self.assertEqual(nfl["awayTeam"]["rosterCode"], "WAS")

    def test_roster_code_by_espn_id_for_college_and_none_for_unmonitored(self):
        self.s.espn.set(P["ncaab"], "20261125", [event(2, "2026-11-25T23:00Z", UK, NOND1)])
        self.s.run()
        ev = self.s.events("ncaab")[0]
        self.assertEqual((ev["homeTeam"]["rosterCode"], ev["awayTeam"]["rosterCode"], ev["awayTeam"]["monitored"]), ("UK", None, False))

    def test_tbd_bracket_slots(self):
        self.s.espn.set(P["ncaab"], "20261127", [event(1, "2026-11-27T17:00Z", TBD, dict(TBD, id="-2")), event(2, "2026-11-27T19:00Z", DUKE, TBD)])
        self.s.run()
        evs = self.s.events("ncaab")
        self.assertEqual([e["eventId"] for e in evs], ["2"])               # TBD vs TBD: no monitored team yet
        self.assertEqual((evs[0]["awayTeam"]["name"], evs[0]["awayTeam"]["monitored"]), ("TBD", False))
        self.assertEqual(self.s.read("ncaab.json")["dates"]["20261127"]["skipped"], 0)   # placeholders are not "malformed"

    def test_large_ncaab_slate_is_kept_whole_and_requested_with_groups_50(self):
        slate = [event(1000 + i, "2026-11-25T23:00Z", DUKE if i % 3 == 0 else UK if i % 3 == 1 else KU, team(50000 + i, f"T{i}", f"Team {i}")) for i in range(450)]
        self.s.espn.set(P["ncaab"], "20261125", slate)
        self.s.run()
        self.assertEqual(len(self.s.events("ncaab")), 450)
        self.assertTrue(all("groups=50&limit=500" in u for u in self.s.espn.calls if "mens-college" in u))
        self.assertTrue(all("groups=80&limit=400" in u for u in self.s.espn.calls if "college-football" in u))


class Identity(Base):
    def test_same_event_on_two_espn_dates_appears_once(self):
        ev = event(7, "2026-11-26T02:00Z", DUKE, KU)
        self.s.espn.set(P["ncaab"], "20261125", [ev]); self.s.espn.set(P["ncaab"], "20261126", [ev])
        self.s.run()
        self.assertEqual([e["eventId"] for e in self.s.events("ncaab")], ["7"])

    def test_rescheduled_event_updates_the_same_id(self):
        self.s.espn.set(P["nba"], "20261127", [event(3, "2026-11-28T00:30Z", NYK, BOS)]); self.s.run()
        self.s.espn.set(P["nba"], "20261127", []); self.s.espn.set(P["nba"], "20261129", [event(3, "2026-11-30T00:30Z", NYK, BOS)]); self.s.run()
        evs = self.s.events("nba")
        self.assertEqual([(e["eventId"], e["startTimeUTC"]) for e in evs], [("3", "2026-11-30T00:30:00Z")])

    def test_moved_event_while_old_date_fails_keeps_only_the_fresh_copy(self):
        self.s.espn.set(P["nba"], "20261127", [event(3, "2026-11-28T00:30Z", NYK, BOS)]); self.s.run()
        self.s.espn.fail.add((P["nba"], "20261127")); self.s.espn.set(P["nba"], "20261129", [event(3, "2026-11-30T00:30Z", NYK, BOS)]); self.s.run()
        self.assertEqual([e["startTimeUTC"] for e in self.s.events("nba")], ["2026-11-30T00:30:00Z"])

    def test_postponed_and_cancelled_stay_visible_with_their_status(self):
        self.s.espn.set(P["nhl"], "20261126", [event(5, "2026-11-27T00:00Z", NJD, LAK, status_name="STATUS_POSTPONED", detail="Postponed"),
                                                event(6, "2026-11-27T00:30Z", LAK, NJD, status_name="STATUS_CANCELED", detail="Canceled")])
        self.s.run()
        st = {e["eventId"]: e["status"] for e in self.s.events("nhl")}
        self.assertEqual((st["5"]["postponed"], st["5"]["cancelled"], st["5"]["completed"]), (True, False, False))
        self.assertEqual((st["6"]["cancelled"], st["6"]["detail"]), (True, "Canceled"))

    def test_live_and_final_values(self):
        self.s.espn.set(P["nba"], "20261125", [event(3, "2026-11-26T00:30Z", NYK, BOS, state="in", home_score="78", away_score="74", period=3, clock="4:21"),
                                                event(4, "2026-11-25T22:00Z", BOS, NYK, state="post", home_score="x", away_score="99")])
        self.s.run()
        ev = {e["eventId"]: e for e in self.s.events("nba")}
        self.assertEqual((ev["3"]["score"], ev["3"]["gameState"]), ({"home": 78, "away": 74}, {"period": 3, "clock": "4:21", "display": "Q3 4:21"}))
        self.assertEqual(ev["4"]["score"], {"home": None, "away": 99})    # an unreadable score is shown as unknown, never invented
        self.assertIsNone(ev["4"]["gameState"]["clock"])


class Safety(Base):
    def seed(self):
        self.s.espn.set(P["nba"], "20261125", [event(3, "2026-11-26T00:30Z", NYK, BOS), event(31, "2026-11-26T01:00Z", BOS, NYK), event(32, "2026-11-26T02:00Z", NYK, BOS)])
        self.s.espn.set(P["nba"], "20261126", [event(4, "2026-11-27T00:30Z", BOS, NYK)])
        self.s.run()

    def test_failed_date_keeps_known_good_and_other_dates_update(self):
        self.seed()
        self.s.espn.fail.add((P["nba"], "20261125"))
        self.s.espn.set(P["nba"], "20261126", [event(4, "2026-11-27T00:30Z", BOS, NYK), event(5, "2026-11-27T01:00Z", NYK, BOS)])
        self.s.run()
        self.assertEqual(sorted(e["eventId"] for e in self.s.events("nba")), ["3", "31", "32", "4", "5"])
        d = self.s.read("nba.json")["dates"]
        self.assertEqual((d["20261125"]["status"], d["20261126"]["status"]), ("preserved", "ok"))
        self.assertIn("HTTP 503", d["20261125"]["error"])
        self.assertEqual(self.s.read("source_issues.json")[0]["kind"], "fetch_error")

    def test_malformed_response_keeps_known_good(self):
        self.seed()
        self.s.espn.set(P["nba"], "20261125", "malformed"); self.s.run()
        self.assertEqual(len(self.s.events("nba")), 4)
        self.assertEqual(self.s.read("nba.json")["dates"]["20261125"]["status"], "preserved")

    def test_every_event_malformed_counts_as_a_failed_date(self):
        self.seed()
        self.s.espn.set(P["nba"], "20261125", [{"id": "x"}, {"id": "y"}]); self.s.run()
        self.assertEqual(len(self.s.events("nba")), 4)

    def test_suspicious_empty_is_held_once_then_accepted(self):
        self.seed()
        self.s.espn.set(P["nba"], "20261125", []); self.s.run()
        self.assertEqual(len(self.s.events("nba")), 4)
        self.assertEqual(self.s.read("nba.json")["dates"]["20261125"]["status"], "held_empty")
        self.s.run()                                                    # confirmed empty on the next run
        self.assertEqual([e["eventId"] for e in self.s.events("nba")], ["4"])
        self.assertEqual(self.s.read("status.json")["pendingEmpty"], {})

    def test_legitimate_empty_schedule_is_fine(self):
        self.s.run()
        self.assertEqual(self.s.read("upcoming.json")["eventCount"], 0)
        self.assertEqual(self.s.read("source_issues.json"), [])
        self.assertTrue(all(i["status"] == "ok" for i in self.s.read("mlb.json")["dates"].values()))

    def test_missing_team_list_keeps_known_good_and_reports(self):
        self.seed()
        (self.s.m.DATA / "nba" / "status.json").unlink(); self.s.run()
        self.assertEqual(len(self.s.events("nba")), 4)
        self.assertEqual({i["kind"] for i in self.s.read("source_issues.json")}, {"no_team_list"})

    def test_rolling_window_expires_old_events(self):
        self.s.espn.set(P["nba"], "20261123", [event(1, "2026-11-24T00:30Z", NYK, BOS)])
        self.s.espn.set(P["nba"], "20261125", [event(2, "2026-11-26T00:30Z", NYK, BOS)])
        self.s.run()
        self.assertEqual(sorted(e["eventId"] for e in self.s.events("nba")), ["1", "2"])
        self.s.run(date(2026, 11, 26))                                    # D-1 is now 25/11: the 24/11 game leaves
        self.assertEqual([e["eventId"] for e in self.s.events("nba")], ["2"])

    def test_window_edges(self):
        self.s.espn.set(P["nba"], "20261123", [event(1, "2026-11-23T23:59Z", NYK, BOS), event(2, "2026-11-24T00:00Z", NYK, BOS)])
        self.s.espn.set(P["nba"], "20261202", [event(3, "2026-12-03T04:59Z", NYK, BOS), event(4, "2026-12-03T05:00Z", NYK, BOS)])
        self.s.run()
        self.assertEqual(sorted(e["eventId"] for e in self.s.events("nba")), ["2", "3"])


class Writing(Base):
    def test_output_is_deterministic_and_unchanged_runs_write_nothing(self):
        self.s.espn.set(P["ncaab"], "20261125", [event(4, "2026-11-25T23:00Z", DUKE, KU), event(5, "2026-11-25T23:00Z", UK, KU)])
        self.assertTrue(self.s.run()["changed"])
        before = {p.name: p.read_bytes() for p in self.s.m.OUT.iterdir()}
        self.assertFalse(self.s.run()["changed"])
        self.assertEqual({p.name: p.read_bytes() for p in self.s.m.OUT.iterdir()}, before)

    def test_unchanged_event_keeps_its_updated_time(self):
        self.s.espn.set(P["ncaab"], "20261125", [event(4, "2026-11-25T23:00Z", DUKE, KU)]); self.s.run()
        first = self.s.events("ncaab")[0]["updatedAt"]
        self.s.espn.set(P["ncaab"], "20261126", [event(5, "2026-11-26T23:00Z", UK, KU)])
        with mock.patch.object(self.s.m, "now_iso", return_value="2026-11-25T20:00:00Z"):
            self.s.run()
        evs = {e["eventId"]: e for e in self.s.events("ncaab")}
        self.assertEqual((evs["4"]["updatedAt"], evs["5"]["updatedAt"]), (first, "2026-11-25T20:00:00Z"))

    def test_recurring_issue_does_not_rewrite_files(self):
        self.s.espn.fail.add((P["nba"], "20261125")); self.s.run()
        before = {p.name: p.read_bytes() for p in self.s.m.OUT.iterdir()}
        self.assertFalse(self.s.run()["changed"])
        self.assertEqual({p.name: p.read_bytes() for p in self.s.m.OUT.iterdir()}, before)

    def test_a_failed_write_leaves_the_old_file_and_no_temp_file(self):
        self.s.espn.set(P["nba"], "20261125", [event(3, "2026-11-26T00:30Z", NYK, BOS)]); self.s.run()
        old = (self.s.m.OUT / "nba.json").read_bytes()
        self.s.espn.set(P["nba"], "20261126", [event(4, "2026-11-27T00:30Z", BOS, NYK)])
        with mock.patch.object(self.s.m.os, "replace", side_effect=OSError("disk full")):
            with self.assertRaises(OSError):
                self.s.run()
        self.assertEqual((self.s.m.OUT / "nba.json").read_bytes(), old)
        self.assertEqual([p.name for p in self.s.m.OUT.iterdir() if p.name.endswith(".tmp")], [])

    def test_untrusted_strings_are_bounded_plain_text(self):
        evil = team(150, "DUKE", "Duke <img src=x onerror=alert(1)>\u0000\u001b" + "x" * 500)
        evil["logo"] = "javascript:alert(1)"
        self.s.espn.set(P["ncaab"], "20261125", [event(4, "2026-11-25T23:00Z", evil, KU)]); self.s.run()
        home = self.s.events("ncaab")[0]["homeTeam"]
        self.assertLessEqual(len(home["name"]), 80)
        self.assertNotIn("\u0000", home["name"])
        self.assertEqual(home["logo"], "")                                # only https logos are kept


if __name__ == "__main__":
    unittest.main()
