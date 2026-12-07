"""Tests for scripts/nhl_gamecenter.py (official NHL.com Gamecenter links) and its use in check_upcoming_events.py.
Synthetic, frozen NHL Web API schedule fixtures only: no network (the getter is always a fake)."""
import copy
import importlib.util
import json
import os
import tempfile
import unittest
from datetime import date
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]


def load(name, file):
    spec = importlib.util.spec_from_file_location(name, ROOT / "scripts" / file)
    m = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m)
    return m


N = load("nhl_gamecenter_under_test", "nhl_gamecenter.py")

# ESPN side of an event, as check_upcoming_events.normalize writes it (ESPN id, ESPN abbreviation, our roster code)
ESPN = {"TBL": ("20", "TB"), "OTT": ("14", "OTT"), "COL": ("17", "COL"), "NYR": ("13", "NYR"), "LAK": ("8", "LA"),
        "NJD": ("11", "NJ"), "SJS": ("18", "SJ"), "UTA": ("129764", "UTA"), "TOR": ("21", "TOR"), "CAR": ("7", "CAR"),
        "BOS": ("1", "BOS"), "VGK": ("37", "VGK"), "WPG": ("28", "WPG")}


def side(tri):
    tid, code = ESPN[tri]
    return {"id": tid, "code": code, "name": tri, "shortName": tri, "logo": "", "rosterCode": tri, "monitored": True}


def ev(eid, espn_date, away, home, start, state="pre"):
    return {"eventId": str(eid), "league": "NHL", "leagueKey": "nhl", "sport": "hockey", "startTimeUTC": start, "espnDate": espn_date,
            "homeTeam": side(home), "awayTeam": side(away), "status": {"state": state}, "externalLinks": []}


def game(gid, d, away, home, start, state="FUT", link=True):
    y, m, dd = d.split("-")
    g = {"id": gid, "season": 20262027, "gameType": 2, "gameDate": d, "startTimeUTC": start, "gameState": state,
         "awayTeam": {"id": 1, "abbrev": away}, "homeTeam": {"id": 2, "abbrev": home}}
    if link:
        g["gameCenterLink"] = f"/gamecenter/{away.lower()}-vs-{home.lower()}/{y}/{m}/{dd}/{gid}"
    return g


def week(*days):
    return {"nextStartDate": "2026-12-14", "previousStartDate": "2026-11-30", "gameWeek": [{"date": d, "dayAbbrev": "X", "numberOfGames": len(gs), "games": gs} for d, gs in days]}


# frozen fixture: one schedule response covering 5-7 Dec (Final, live, scheduled games)
FIXTURE = week(
    ("2026-12-05", [game(2026020412, "2026-12-05", "TBL", "OTT", "2026-12-06T00:00:00Z", "OFF"),
                    game(2026020413, "2026-12-05", "COL", "NYR", "2026-12-06T00:00:00Z", "FINAL"),
                    game(2026020414, "2026-12-05", "TOR", "CAR", "2026-12-06T00:00:00Z", "OFF")]),
    ("2026-12-06", [game(2026020420, "2026-12-06", "LAK", "NJD", "2026-12-06T23:00:00Z", "LIVE"),
                    game(2026020421, "2026-12-06", "SJS", "UTA", "2026-12-07T02:00:00Z", "CRIT")]),
    ("2026-12-07", [game(2026020430, "2026-12-07", "BOS", "VGK", "2026-12-08T03:00:00Z", "FUT"),
                    game(2026020431, "2026-12-07", "WPG", "TOR", "2026-12-08T00:00:00Z", "PRE")]),
)
for g in FIXTURE["gameWeek"]:
    for x in g["games"]:
        x["id"] = int(x["id"])          # the API gives numeric ids

EVENTS = [
    ev(401, "20261205", "TBL", "OTT", "2026-12-06T00:00:00Z", "post"),
    ev(402, "20261205", "COL", "NYR", "2026-12-06T00:00:00Z", "post"),
    ev(403, "20261205", "TOR", "CAR", "2026-12-06T00:00:00Z", "post"),
    ev(404, "20261206", "LAK", "NJD", "2026-12-06T23:00:00Z", "in"),
    ev(405, "20261206", "SJS", "UTA", "2026-12-07T02:00:00Z", "in"),
    ev(406, "20261207", "BOS", "VGK", "2026-12-08T03:00:00Z", "pre"),
    ev(407, "20261207", "WPG", "TOR", "2026-12-08T00:00:00Z", "pre"),
]


class FakeNHL:
    def __init__(self, answer=FIXTURE, fail=False):
        self.answer, self.fail, self.calls = answer, fail, []

    def __call__(self, url):
        self.calls.append(url)
        assert url.startswith("https://api-web.nhle.com/v1/schedule/"), url
        if self.fail:
            raise ConnectionError("synthetic outage")
        return copy.deepcopy(self.answer(url) if callable(self.answer) else self.answer)


def resolve(events, prev=None, fake=None, **kw):
    fake = fake or FakeNHL()
    out, rep = N.resolve(copy.deepcopy(events), prev or {}, fake, sleep=lambda s: None, **kw)
    return out, rep, fake


def nhl(e):
    return (e.get("officialLinks") or {}).get("nhl")


class TeamTable(unittest.TestCase):
    def test_all_32_clubs_once(self):
        self.assertEqual(len(N.TEAMS), 32)
        self.assertEqual(len(N.TRICODES), 32)
        status = json.loads((ROOT / "data" / "nhl" / "status.json").read_text(encoding="utf-8"))
        self.assertEqual(sorted(N.TRICODES), sorted(r["teamCode"] for r in status))        # = the roster monitor's NHL list

    def test_every_team_maps_from_its_espn_id_and_abbreviation(self):
        expected = {"25": "ANA", "1": "BOS", "2": "BUF", "3": "CGY", "7": "CAR", "4": "CHI", "17": "COL", "29": "CBJ", "9": "DAL", "5": "DET",
                    "6": "EDM", "26": "FLA", "8": "LAK", "30": "MIN", "10": "MTL", "27": "NSH", "11": "NJD", "12": "NYI", "13": "NYR", "14": "OTT",
                    "15": "PHI", "16": "PIT", "124292": "SEA", "18": "SJS", "19": "STL", "20": "TBL", "21": "TOR", "129764": "UTA", "22": "VAN",
                    "37": "VGK", "23": "WSH", "28": "WPG"}
        for tid, tri in expected.items():
            for abbr in N.TEAMS[tid][0]:
                with self.subTest(team=tri, espn=abbr):
                    self.assertEqual(N.tricode({"id": tid, "code": abbr, "rosterCode": tri}), tri)
                    self.assertEqual(N.tricode({"id": tid, "code": abbr}), tri)                 # roster code optional

    def test_known_espn_differences_explicit(self):
        self.assertEqual({N.TEAMS[i][1]: N.TEAMS[i][0] for i in ("8", "11", "18", "20", "129764")},
                         {"LAK": ("LA",), "NJD": ("NJ",), "SJS": ("SJ",), "TBL": ("TB",), "UTA": ("UTA", "UTAH")})

    def test_mismatches_rejected(self):
        self.assertIsNone(N.tricode({"id": "20", "code": "TBL"}))                    # NHL code under an ESPN id: not ESPN's
        self.assertIsNone(N.tricode({"id": "8", "code": "TB"}))                      # id and abbreviation disagree
        self.assertIsNone(N.tricode({"id": "20", "code": "TB", "rosterCode": "OTT"}))   # roster code disagrees
        self.assertIsNone(N.tricode({"id": "999", "code": "XXX"}))
        self.assertIsNone(N.tricode({"id": "", "code": "TBD"}))


class Matching(unittest.TestCase):
    def test_scheduled_live_final_all_matched_from_one_request(self):
        out, rep, fake = resolve(EVENTS)
        self.assertEqual(len(fake.calls), 1, fake.calls)                       # one response lists 5, 6 and 7 Dec
        self.assertEqual(fake.calls[0], "https://api-web.nhle.com/v1/schedule/2026-12-05")
        want = {"401": "2026020412", "402": "2026020413", "403": "2026020414", "404": "2026020420", "405": "2026020421", "406": "2026020430", "407": "2026020431"}
        self.assertEqual({e["eventId"]: nhl(e)["gameId"] for e in out}, want)
        self.assertEqual(rep["counts"], {"matched": 7})

    def test_stored_fields_exact(self):
        out, _, _ = resolve(EVENTS[:1])
        self.assertEqual(nhl(out[0]), {"gameId": "2026020412", "url": "https://www.nhl.com/gamecenter/tbl-vs-ott/2026/12/05/2026020412",
                                       "date": "2026-12-05", "away": "TBL", "home": "OTT"})
        live, _, _ = resolve([EVENTS[3]])
        self.assertEqual(nhl(live[0])["url"], "https://www.nhl.com/gamecenter/lak-vs-njd/2026/12/06/2026020420")
        sched, _, _ = resolve([EVENTS[5]])
        self.assertEqual(nhl(sched[0])["url"], "https://www.nhl.com/gamecenter/bos-vs-vgk/2026/12/07/2026020430")

    def test_espn_event_id_plays_no_part(self):
        a, _, _ = resolve([EVENTS[0]])
        b = copy.deepcopy(EVENTS[0]); b["eventId"] = "2026020412"
        c, _, _ = resolve([b])
        self.assertEqual(nhl(a[0])["gameId"], nhl(c[0])["gameId"])
        d = copy.deepcopy(EVENTS[0]); d["eventId"] = "2026020999"            # an id that looks like another NHL game
        e, _, _ = resolve([d])
        self.assertEqual(nhl(e[0])["gameId"], "2026020412")

    def test_zero_match_unmatched(self):
        e = ev(500, "20261205", "BOS", "VGK", "2026-12-06T00:00:00Z")       # BOS-VGK is on the 7th, not the 5th
        out, rep, _ = resolve([e])
        self.assertIsNone(nhl(out[0])); self.assertEqual(rep["rows"][0]["status"], "unmatched")

    def test_swapped_teams_rejected(self):
        e = ev(501, "20261205", "OTT", "TBL", "2026-12-06T00:00:00Z")
        out, rep, _ = resolve([e])
        self.assertIsNone(nhl(out[0])); self.assertEqual(rep["rows"][0]["status"], "unmatched")

    def test_wrong_date_rejected(self):
        e = ev(502, "20261206", "TBL", "OTT", "2026-12-06T00:00:00Z")       # same pair, the next day
        out, rep, _ = resolve([e])
        self.assertIsNone(nhl(out[0])); self.assertEqual(rep["rows"][0]["status"], "unmatched")

    def test_two_nhl_games_same_pair_same_day_ambiguous(self):
        dup = copy.deepcopy(FIXTURE)
        dup["gameWeek"][0]["games"].append(game(2026020499, "2026-12-05", "TBL", "OTT", "2026-12-06T18:00:00Z"))
        out, rep, _ = resolve([EVENTS[0]], fake=FakeNHL(dup))
        self.assertIsNone(nhl(out[0])); self.assertEqual(rep["rows"][0]["status"], "ambiguous")

    def test_two_events_claiming_one_nhl_game_ambiguous(self):
        twin = copy.deepcopy(EVENTS[0]); twin["eventId"] = "999"
        out, rep, _ = resolve([EVENTS[0], twin])
        self.assertTrue(all(nhl(e) is None for e in out)); self.assertEqual(rep["counts"], {"ambiguous": 2})

    def test_bad_or_missing_official_id_or_link_rejected(self):
        for mutate, why in [(lambda g: g.update(id="12345"), "no official game id"), (lambda g: g.pop("gameCenterLink"), "no exact gameCenterLink"),
                            (lambda g: g.update(gameCenterLink="/gamecenter/ott-vs-tbl/2026/12/05/2026020412"), "no exact gameCenterLink"),
                            (lambda g: g.update(gameCenterLink="/gamecenter/tbl-vs-ott/2026/12/06/2026020412"), "no exact gameCenterLink"),
                            (lambda g: g.update(gameCenterLink="/gamecenter/tbl-vs-ott/2026/12/05/2026020413"), "no exact gameCenterLink"),
                            (lambda g: g.update(gameCenterLink="https://evil.example/gamecenter/tbl-vs-ott/2026/12/05/2026020412"), "no exact gameCenterLink"),
                            (lambda g: g.update(startTimeUTC="2026-12-06T18:00:00Z"), "start time differs")]:
            fx = copy.deepcopy(FIXTURE); mutate(fx["gameWeek"][0]["games"][0])
            out, rep, _ = resolve([EVENTS[0]], fake=FakeNHL(fx))
            with self.subTest(why=why, game=fx["gameWeek"][0]["games"][0]):
                self.assertIsNone(nhl(out[0])); self.assertEqual(rep["rows"][0]["status"], "rejected:" + why)

    def test_game_listed_under_another_day_not_trusted(self):
        fx = copy.deepcopy(FIXTURE); fx["gameWeek"][0]["games"][0]["gameDate"] = "2026-12-04"
        out, rep, _ = resolve([EVENTS[0]], fake=FakeNHL(fx))
        self.assertIsNone(nhl(out[0])); self.assertEqual(rep["rows"][0]["status"], "unmatched")

    def test_unknown_team_skipped_without_request(self):
        e = copy.deepcopy(EVENTS[0]); e["awayTeam"] = {"id": "-1", "code": "TBD", "name": "TBD", "rosterCode": None}
        out, rep, fake = resolve([e])
        self.assertIsNone(nhl(out[0])); self.assertEqual(fake.calls, []); self.assertTrue(rep["rows"][0]["status"].startswith("skipped"))

    def test_url_never_built_from_names_or_dates(self):
        self.assertIsNone(N.gamecenter_url(None, "2026020412", "2026-12-05", "TBL", "OTT"))
        self.assertIsNone(N.gamecenter_url("/gamecenter/tbl-vs-ott/2026/12/05/2026020412/extra", "2026020412", "2026-12-05", "TBL", "OTT"))
        self.assertEqual(N.gamecenter_url(" /gamecenter/tbl-vs-ott/2026/12/05/2026020412 ", "2026020412", "2026-12-05", "TBL", "OTT"),
                         "https://www.nhl.com/gamecenter/tbl-vs-ott/2026/12/05/2026020412")


class TrafficAndFailures(unittest.TestCase):
    def test_verified_links_reused_without_requests(self):
        first, _, _ = resolve(EVENTS)
        prev = {e["eventId"]: e for e in first}
        out, rep, fake = resolve(EVENTS, prev)
        self.assertEqual(fake.calls, []); self.assertEqual(rep["counts"], {"reused": 7})
        self.assertEqual([nhl(e) for e in out], [nhl(e) for e in first])

    def test_only_new_games_fetched(self):
        first, _, _ = resolve(EVENTS[:3])
        prev = {e["eventId"]: e for e in first}
        _, rep, fake = resolve(EVENTS, prev)
        self.assertEqual(fake.calls, ["https://api-web.nhle.com/v1/schedule/2026-12-06"]); self.assertEqual(rep["counts"], {"reused": 3, "matched": 4})

    def test_changed_identity_not_reused(self):
        first, _, _ = resolve([EVENTS[5]])
        moved = copy.deepcopy(EVENTS[5]); moved["espnDate"] = "20261208"; moved["startTimeUTC"] = "2026-12-09T03:00:00Z"   # rescheduled
        nxt = copy.deepcopy(FIXTURE); nxt["gameWeek"].append({"date": "2026-12-08", "games": []})   # the new date, no such game listed
        out, rep, fake = resolve([moved], {"406": first[0]}, fake=FakeNHL(nxt))
        self.assertIsNone(nhl(out[0])); self.assertEqual(rep["rows"][0]["status"], "unmatched")
        self.assertEqual(fake.calls, ["https://api-web.nhle.com/v1/schedule/2026-12-08"])        # not reused: re-checked

    def test_tampered_previous_link_not_reused(self):
        first, _, _ = resolve([EVENTS[0]])
        bad = copy.deepcopy(first[0]); bad["officialLinks"]["nhl"]["url"] = "https://www.nhl.com/gamecenter/tbl-vs-ott/2026/12/05/2026020999"
        out, rep, fake = resolve([EVENTS[0]], {"401": bad})
        self.assertEqual(len(fake.calls), 1); self.assertEqual(nhl(out[0])["gameId"], "2026020412")

    def test_api_failure_keeps_verified_links_and_adds_none(self):
        first, _, _ = resolve(EVENTS[:3])
        prev = {e["eventId"]: e for e in first}
        out, rep, fake = resolve(EVENTS, prev, fake=FakeNHL(fail=True))
        self.assertEqual([bool(nhl(e)) for e in out], [True, True, True, False, False, False, False])
        self.assertEqual(rep["counts"], {"reused": 3, "not checked": 4}); self.assertTrue(rep["errors"])
        self.assertLessEqual(len(fake.calls), N.MAX_REQUESTS)

    def test_bad_response_shape_is_a_failure_not_a_match(self):
        out, rep, _ = resolve(EVENTS[:1], fake=FakeNHL({"games": []}))
        self.assertIsNone(nhl(out[0])); self.assertEqual(rep["rows"][0]["status"], "not checked:schedule unavailable")

    def test_request_cap(self):
        def day_only(url):
            d = url.rsplit("/", 1)[1]
            return week((d, []))                                                 # each answer lists only its own date
        evs = [ev(600 + i, f"202612{10 + i:02d}", "TBL", "OTT", f"2026-12-{11 + i:02d}T00:00:00Z") for i in range(6)]
        _, rep, fake = resolve(evs, fake=FakeNHL(day_only))
        self.assertEqual(len(fake.calls), N.MAX_REQUESTS); self.assertEqual(rep["counts"], {"unmatched": 3, "not checked": 3})

    def test_probe_mode_changes_nothing(self):
        before = copy.deepcopy(EVENTS)
        out, rep, _ = resolve(EVENTS, persist=False)
        self.assertEqual(out, before); self.assertEqual(rep["counts"], {"matched": 7})
        self.assertTrue(all(r["url"].startswith("https://www.nhl.com/gamecenter/") for r in rep["rows"]))


class Probe(unittest.TestCase):
    def test_probe_prints_table_and_writes_nothing(self):
        P = load("nhl_gamecenter_probe_under_test", "nhl_gamecenter_probe.py")
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "nhl.json"
            path.write_text(json.dumps({"window": {"fromUTC": "a", "toUTC": "b"}, "events": EVENTS}), encoding="utf-8")
            before = path.read_bytes(); lines = []
            with mock.patch.dict(os.environ, {"GITHUB_STEP_SUMMARY": ""}):
                rep = P.probe(path, FakeNHL(), out=lines.append)
            self.assertEqual(path.read_bytes(), before)
            self.assertEqual(rep["counts"], {"matched": 7})
            self.assertIn("| 401 | 2026-12-05 | TBL @ OTT | post | matched | 2026020412 | /gamecenter/tbl-vs-ott/2026/12/05/2026020412 | https://www.nhl.com/gamecenter/tbl-vs-ott/2026/12/05/2026020412 |", lines[0])
            self.assertIn("validated URL == https://www.nhl.com + raw gameCenterLink: 7 of 7 matched", lines[0])

    def test_probe_prints_raw_link_exactly_as_returned(self):
        P = load("nhl_gamecenter_probe_raw_under_test", "nhl_gamecenter_probe.py")
        nhl = FakeNHL()
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "nhl.json"
            path.write_text(json.dumps({"window": {}, "events": EVENTS}), encoding="utf-8")
            lines = []
            with mock.patch.dict(os.environ, {"GITHUB_STEP_SUMMARY": ""}):
                rep = P.probe(path, nhl, out=lines.append)
        raw = {r["eventId"]: r["nhlLink"] for r in rep["rows"]}
        self.assertTrue(all(raw.values()))
        for eid, link in raw.items():
            self.assertIn(f" | {link} | https://www.nhl.com{link} |", lines[0])


class EventsIntegration(unittest.TestCase):
    """check_upcoming_events.run with a fake ESPN + fake NHL: links stored only with NHL_GAMECENTER=on; failures keep them."""

    def setUp(self):
        self.C = load("check_upcoming_events_nhl_under_test", "check_upcoming_events.py")
        self.tmp = tempfile.TemporaryDirectory()
        data = Path(self.tmp.name) / "data"
        (data / "events").mkdir(parents=True)
        for k in self.C.LEAGUES:
            (data / k).mkdir(exist_ok=True)
            codes = ["TBL", "OTT", "COL", "NYR"] if k == "nhl" else ["BOS"]
            (data / k / "status.json").write_text(json.dumps([{"teamCode": c, "teamId": "1"} for c in codes]), encoding="utf-8")
        self.C.DATA, self.C.OUT = data, data / "events"
        self.C.REQUEST_PAUSE = 0
        self.C.nba_postgame_step = lambda doc: None
        self.C.nfl_postgame_step = lambda doc: None
        self.espn_calls = []

        def espn(url):
            self.espn_calls.append(url)
            if "/hockey/nhl/" in url and "dates=20261205" in url:
                return {"events": [self.espn_event("401", "20", "TB", "Tampa Bay Lightning", "14", "OTT", "Ottawa Senators"),
                                   self.espn_event("402", "17", "COL", "Colorado Avalanche", "13", "NYR", "New York Rangers")]}
            return {"events": []}
        self.C.get_json = espn
        self.nhl = FakeNHL()
        self.C.NHL_GET = self.nhl

    def tearDown(self):
        self.tmp.cleanup()

    @staticmethod
    def espn_event(eid, aid, aab, aname, hid, hab, hname):
        t = lambda i, a, n: {"id": i, "abbreviation": a, "displayName": n, "shortDisplayName": n.split()[-1]}
        return {"id": eid, "date": "2026-12-06T00:00Z", "status": {"period": 3, "type": {"name": "STATUS_FINAL", "state": "post", "completed": True, "shortDetail": "Final"}},
                "competitions": [{"competitors": [{"homeAway": "home", "team": t(hid, hab, hname), "score": "4"}, {"homeAway": "away", "team": t(aid, aab, aname), "score": "0"}]}]}

    def events(self):
        return {e["eventId"]: e for e in json.loads((self.C.OUT / "nhl.json").read_text(encoding="utf-8"))["events"]}

    def test_off_by_default_no_nhl_request_no_field(self):
        with mock.patch.dict(os.environ, {"NHL_GAMECENTER": ""}):
            self.C.run(today=date(2026, 12, 6))
        self.assertEqual(self.nhl.calls, [])
        self.assertTrue(all("officialLinks" not in e for e in self.events().values()))

    def test_on_stores_links_then_reuses_then_survives_outage(self):
        with mock.patch.dict(os.environ, {"NHL_GAMECENTER": "on"}):
            self.C.run(today=date(2026, 12, 6))
            e = self.events()
            self.assertEqual(e["401"]["officialLinks"]["nhl"]["url"], "https://www.nhl.com/gamecenter/tbl-vs-ott/2026/12/05/2026020412")
            self.assertEqual(e["402"]["officialLinks"]["nhl"]["gameId"], "2026020413")
            self.assertEqual(e["401"]["externalLinks"], [])                       # ESPN links untouched (none in this fake)
            self.assertEqual(len(self.nhl.calls), 1)
            up = json.loads((self.C.OUT / "upcoming.json").read_text(encoding="utf-8"))
            self.assertEqual(sum(1 for x in up["events"] if x.get("officialLinks")), 2)
            st = json.loads((self.C.OUT / "status.json").read_text(encoding="utf-8"))
            self.assertEqual(st["nhlGamecenter"]["counts"], {"matched": 2})
            self.C.run(today=date(2026, 12, 6))                                   # second run: reused, no NHL request
            self.assertEqual(len(self.nhl.calls), 1)
            self.C.NHL_GET = FakeNHL(fail=True)                                   # outage: links kept
            self.C.run(today=date(2026, 12, 6))
            self.assertEqual(self.events()["401"]["officialLinks"]["nhl"]["gameId"], "2026020412")

    def test_other_leagues_never_get_nhl_links(self):
        with mock.patch.dict(os.environ, {"NHL_GAMECENTER": "on"}):
            self.C.run(today=date(2026, 12, 6))
        for k in self.C.LEAGUES:
            if k != "nhl":
                doc = json.loads((self.C.OUT / f"{k}.json").read_text(encoding="utf-8"))
                self.assertTrue(all("officialLinks" not in e for e in doc["events"]), k)


if __name__ == "__main__":
    unittest.main()
