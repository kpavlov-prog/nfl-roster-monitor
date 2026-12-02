"""NBA official postgame Game Books (scripts/nba_postgame.py). No network: every NBA answer is a fake.

Fixture provenance
    Official records: the four games in data/events/nba_schedule_fixture.json (operator-verified NBA.com pages,
    2026-12-02). Game Book answers below copy what statsdmz.nba.com really returned to a ranged GET on 2026-12-02:
    HTTP 206, Content-Type application/pdf, Content-Range bytes 0-1023/<size>, body starting "%PDF-", no redirect;
    a Game Book that does not exist answered 404 text/html.
"""
import importlib.util
import json
import re
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))


def load(name, file):
    spec = importlib.util.spec_from_file_location(name, ROOT / "scripts" / file)
    m = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m)
    return m


P = load("nba_postgame_t", "nba_postgame.py")
FIXTURE = ROOT / "data" / "events" / P.FIXTURE_FILE
UTC = timezone.utc
PDF_SIZES = {"20261127_MIANYK": 144529, "20261130_OKCBKN": 141961, "20261201_INDCLE": 143598, "20261201_MEMPHI": 150272}
# the seven games added to the fixture later (operator-verified NBA ids); their Game Books answered 206 application/pdf on 2026-12-02
NEW7 = {"401910061": ("0022600312", "2026-11-30", "WAS", "CHA", (103, 115)), "401910062": ("0022600313", "2026-11-30", "DEN", "DET", (99, 112)),
        "401910064": ("0022600315", "2026-11-30", "LAL", "HOU", (105, 110)), "401910065": ("0022600316", "2026-11-30", "BOS", "DAL", (125, 101)),
        "401910066": ("0022600317", "2026-11-30", "SAS", "MIL", (125, 132)), "401910067": ("0022600318", "2026-11-30", "NOP", "SAC", (113, 105)),
        "401910070": ("0022600321", "2026-12-01", "ATL", "MIA", (100, 105))}
PDF_SIZES.update({v[1].replace("-", "") + "_" + v[2] + v[3]: 140000 for v in NEW7.values()})


def statsdmz(published=None, calls=None):
    """Fake statsdmz: the real answers for published books, 404 text/html otherwise."""
    published = set(PDF_SIZES) if published is None else set(published)

    def fetch(url):
        if calls is not None:
            calls.append(url)
        m = re.match(r"^https://statsdmz\.nba\.com/pdfs/\d{8}/(\d{8}_[A-Z]{6})_book\.pdf$", url)
        if m and m.group(1) in published:
            return 206, {"content-type": "application/pdf", "content-range": f"bytes 0-1023/{PDF_SIZES.get(m.group(1), 140000)}"}, b"%PDF-1.4\n" + b"x" * 1000
        return 404, {"content-type": "text/html"}, b"<!DOCTYPE html>"
    return fetch


def event(eid, start, away, home, state="post", score=None, completed=None, league="nba"):
    return {"eventId": eid, "leagueKey": league, "league": league.upper(), "startTimeUTC": start, "awayTeam": {"code": away, "name": away}, "homeTeam": {"code": home, "name": home},
            "status": {"state": state, "completed": state == "post" if completed is None else completed, "postponed": False, "cancelled": False},
            "score": {"away": (score or (None, None))[0], "home": (score or (None, None))[1]}}


# the real games in our window (ESPN-side codes as our schedule has them) and their official records
OKC_BKN = event("401910063", "2026-12-01T00:30:00Z", "OKC", "BKN", score=(109, 101))
IND_CLE = event("401910068", "2026-12-02T00:00:00Z", "IND", "CLE", score=(124, 107))
MEM_PHI = event("401910069", "2026-12-02T00:00:00Z", "MEM", "PHI", score=(97, 103))
ATL_MIA = event("401910070", "2026-12-02T00:30:00Z", "ATL", "MIA", score=(100, 105))          # no official record in the fixture


def fixture():
    return P.FixtureScheduleResolver(FIXTURE)


class Resolver(unittest.TestCase):
    def test_fixture_records_are_the_verified_official_games(self):
        r = fixture().records()
        got = {(x["gameId"], x["date"], x["away"], x["home"]) for x in r}
        first4 = {("0022600064", "2026-11-27", "MIA", "NYK"), ("0022600314", "2026-11-30", "OKC", "BKN"), ("0022600319", "2026-12-01", "IND", "CLE"), ("0022600320", "2026-12-01", "MEM", "PHI")}
        self.assertEqual(got, first4 | {(v[0], v[1], v[2], v[3]) for v in NEW7.values()})          # the original 4 kept, the 7 added
        self.assertEqual(len(r), 11)

    def test_exact_match_only(self):
        rec, why = fixture().resolve("2026-12-01", "IND", "CLE")
        self.assertEqual((rec["gameId"], why), ("0022600319", None))
        self.assertEqual(fixture().resolve("2026-11-30", "IND", "CLE"), (None, "no official record"))       # wrong date
        self.assertEqual(fixture().resolve("2026-12-01", "CLE", "IND"), (None, "home/away do not match"))   # swapped
        self.assertEqual(fixture().resolve("2026-12-01", "IND", "PHI"), (None, "no official record"))       # wrong opponent

    def test_ambiguous_and_bad_records_fail_closed(self):
        with tempfile.TemporaryDirectory() as d:
            f = Path(d) / "f.json"
            f.write_text(json.dumps({"games": [
                {"gameId": "0022600501", "date": "2026-12-05", "away": "BOS", "home": "NYK"}, {"gameId": "0022600502", "date": "2026-12-05", "away": "BOS", "home": "NYK"},
                {"gameId": "0022600503", "date": "2026-12-06", "away": "LAL", "home": "GSW"}, {"gameId": "0022600503", "date": "2026-12-06", "away": "LAL", "home": "GSW"},   # duplicated id: dropped
                {"gameId": "401910063", "date": "2026-12-06", "away": "LAL", "home": "PHX"},      # an ESPN id is not an NBA id
                {"gameId": "0022600504", "date": "2026-12-06", "away": "XXX", "home": "PHX"}, {"gameId": "0022600505", "date": "12/06/2026", "away": "LAL", "home": "PHX"}, "junk"]}))
            r = P.FixtureScheduleResolver(f)
            self.assertEqual(r.resolve("2026-12-05", "BOS", "NYK"), (None, "ambiguous"))
            self.assertEqual(r.records(), [x for x in r.records() if x["gameId"] in ("0022600501", "0022600502")])
            self.assertEqual(P.FixtureScheduleResolver(Path(d) / "missing.json").records(), [])

    def test_live_schedule_parser_and_refusal(self):
        # shape of NBA's scheduleLeagueV2.json (leagueSchedule.gameDates[].games[]); values from the verified IND @ CLE game
        doc = {"leagueSchedule": {"gameDates": [{"gameDate": "12/01/2026 00:00:00", "games": [
            {"gameId": "0022600319", "gameCode": "20261201/INDCLE", "gameStatus": 3, "gameStatusText": "Final", "gameDateEst": "2026-12-01T00:00:00Z",
             "awayTeam": {"teamTricode": "IND", "score": 124}, "homeTeam": {"teamTricode": "CLE", "score": 107}},
            {"gameId": "0022600399", "gameCode": "20261201/CLEIND", "gameStatus": 3, "awayTeam": {"teamTricode": "IND"}, "homeTeam": {"teamTricode": "CLE"}},   # code disagrees: dropped
            {"gameId": "0022600398", "gameCode": "20261202/BOSNYK", "gameStatus": 1, "gameDateEst": "2026-12-02T00:00:00Z", "awayTeam": {"teamTricode": "BOS"}, "homeTeam": {"teamTricode": "NYK"}}]}]}}
        recs = P.records_from_league_schedule(doc)
        self.assertEqual([(r["gameId"], r["date"], r["finalScore"]) for r in recs], [("0022600319", "2026-12-01", (124, 107)), ("0022600398", "2026-12-02", None)])
        def refused(url):
            raise RuntimeError("403 Client Error: Forbidden")
        live = P.LiveScheduleResolver(refused)
        self.assertEqual((live.records(), live.resolve("2026-12-01", "IND", "CLE")[0]), ([], None))
        self.assertIn("403", live.error)

    def test_fetch_json_only_to_allowed_hosts(self):
        for bad in ["http://cdn.nba.com/x.json", "https://cdn.nba.com.evil.io/x.json", "https://site.api.espn.com/x"]:
            with self.assertRaises(ValueError):
                P.fetch_json(bad)


class GameBook(unittest.TestCase):
    rec = {"gameId": "0022600319", "date": "2026-12-01", "away": "IND", "home": "CLE"}

    def test_official_page_is_the_id_route(self):
        self.assertEqual(P.official_page("0022600319"), "https://www.nba.com/game/0022600319")
        self.assertIsNone(P.official_page("401910068"))

    def test_candidate_comes_from_the_official_record(self):
        self.assertEqual(P.gamebook_candidate(self.rec), "https://statsdmz.nba.com/pdfs/20261201/20261201_INDCLE_book.pdf")
        self.assertIsNone(P.gamebook_candidate(None))

    def test_verified_pdf_is_available_and_404_is_pending(self):
        url = P.gamebook_candidate(self.rec)
        self.assertEqual(P.verify_gamebook(url, self.rec, statsdmz()), ("available", url))
        self.assertEqual(P.verify_gamebook(url, self.rec, statsdmz(published=[])), ("pending", None))

    def test_rejections(self):
        url = P.gamebook_candidate(self.rec)
        ok = lambda u: (206, {"content-type": "application/pdf"}, b"%PDF-1.7")
        for bad in ["http://statsdmz.nba.com/pdfs/20261201/20261201_INDCLE_book.pdf", "https://statsdmz.nba.com.evil.io/pdfs/20261201/20261201_INDCLE_book.pdf",
                    "https://evil.io/pdfs/20261201/20261201_INDCLE_book.pdf", "https://statsdmz.nba.com/pdfs/20261130/20261130_INDCLE_book.pdf",   # other date
                    "https://statsdmz.nba.com/pdfs/20261201/20261201_CLEIND_book.pdf", "https://statsdmz.nba.com/pdfs/20261201/20261201_INDCLE_book.pdf?x=1"]:
            self.assertEqual(P.verify_gamebook(bad, self.rec, ok)[0], "error", bad)
        cases = {
            "html, not pdf": lambda u: (200, {"content-type": "text/html"}, b"<html>"),
            "pdf type, no signature": lambda u: (206, {"content-type": "application/pdf"}, b"<html>"),
            "server error": lambda u: (500, {}, b""),
            "forbidden": lambda u: (403, {}, b""),
            "redirect off NBA": lambda u: (302, {"location": "https://evil.io/book.pdf"}, b""),
            "redirect to http": lambda u: (302, {"location": "http://statsdmz.nba.com/pdfs/20261201/20261201_INDCLE_book.pdf"}, b""),
            "redirect loop": lambda u: (302, {"location": url}, b""),
        }
        for name, fetch in cases.items():
            self.assertEqual(P.verify_gamebook(url, self.rec, fetch)[0], "error", name)
        def boom(u):
            raise ConnectionError("x")
        self.assertEqual(P.verify_gamebook(url, self.rec, boom), ("error", "network: ConnectionError"))

    def test_redirects_stay_on_allowed_hosts_and_must_end_on_statsdmz(self):
        url = P.gamebook_candidate(self.rec)
        hops = {url: (302, {"location": "https://www.nba.com/x"}, b""), "https://www.nba.com/x": (200, {"content-type": "application/pdf"}, b"%PDF-1.4")}
        self.assertEqual(P.verify_gamebook(url, self.rec, lambda u: hops[u]), ("error", "resolved outside the Game Book host"))
        same = {url: (301, {"location": url.replace("_book", "_book")}, b"")}
        n = {"i": 0}
        def once(u):
            n["i"] += 1
            return same[url] if n["i"] == 1 else (206, {"content-type": "application/pdf"}, b"%PDF-1.4")
        self.assertEqual(P.verify_gamebook(url, self.rec, once), ("available", url))

    def test_no_espn_anywhere_in_the_postgame_code(self):
        src = (ROOT / "scripts" / "nba_postgame.py").read_text(encoding="utf-8").lower()
        self.assertNotIn("espn.com", src)
        self.assertNotIn("espncdn", src)
        self.assertEqual(P.ALLOWED_HOSTS, {"www.nba.com", "cdn.nba.com", "statsdmz.nba.com"})


class Only(P.ScheduleResolver):
    """The fixture's official records, limited to the given NBA game ids (isolates one behaviour per test)."""
    source = "fixture"

    def __init__(self, *gids, extra=()):
        self._r = [r for r in fixture().records() if r["gameId"] in gids] + list(extra)

    def records(self):
        return self._r


def at(s):
    return datetime.fromisoformat(s.replace("Z", "+00:00"))


class States(unittest.TestCase):
    def run_update(self, events, prev=None, now="2026-12-02T12:00:00Z", published=None, calls=None, resolver=None, **kw):
        calls = [] if calls is None else calls
        return P.update(events, prev or {}, now=at(now), resolver=resolver or fixture(), fetch=statsdmz(published, calls), pause=0, log=lambda *a: None, **kw) + (calls,)

    def test_other_leagues_ignored_and_an_unmatched_final_is_stored_as_unmatched(self):
        r, s, calls = self.run_update([event("1", "2026-12-02T00:00:00Z", "BOS", "NYK", league="nhl"), ATL_MIA], resolver=Only("0022600319"))
        self.assertEqual(set(r), {"401910070", "nba-official:0022600319"})                 # NHL ignored; IND @ CLE comes from the official record
        self.assertEqual({k: r["401910070"][k] for k in ("status", "date", "away", "home", "reason")},
                         {"status": "unmatched", "date": "2026-12-01", "away": "ATL", "home": "MIA", "reason": "no official record"})
        self.assertNotIn("nbaGameId", r["401910070"]); self.assertNotIn("officialGameUrl", r["401910070"])
        self.assertEqual(s["unmatchedGames"], ["2026-12-01 ATL@MIA: no official record"])

    def test_scheduled_and_live_games_are_mapped_without_a_lookup_and_not_duplicated(self):
        pre = dict(IND_CLE, status={"state": "pre", "completed": False}, score={"away": None, "home": None})
        live = dict(MEM_PHI, status={"state": "in", "completed": False})
        r, s, calls = self.run_update([pre, live], now="2026-12-01T20:00:00Z", resolver=Only("0022600319", "0022600320"))
        self.assertEqual(calls, [])
        self.assertEqual({k: (v["status"], v["nbaGameId"], v["officialGameUrl"]) for k, v in r.items()},
                         {"401910068": ("not_applicable", "0022600319", "https://www.nba.com/game/0022600319"), "401910069": ("not_applicable", "0022600320", "https://www.nba.com/game/0022600320")})
        self.assertEqual(s["finals"], 0)

    def test_nba_game_id_is_stored_apart_from_our_event_id(self):
        r, _, _ = self.run_update([IND_CLE], resolver=Only("0022600319"))
        self.assertEqual((r["401910068"]["eventId"], r["401910068"]["nbaGameId"]), ("401910068", "0022600319"))

    def test_grace_then_pending_then_retries_then_available(self):
        only = Only("0022600319")
        t0 = "2026-12-02T02:20:00Z"                                           # 2h20 after a 00:00 GMT start: within grace
        r, s, calls = self.run_update([IND_CLE], now=t0, published=[], resolver=only)
        self.assertEqual((r["401910068"]["status"], r["401910068"]["firstFinalAt"], calls), ("waiting", t0, []))
        r, s, calls = self.run_update([IND_CLE], prev=r, now="2026-12-02T02:22:00Z", published=[], resolver=only)
        self.assertEqual((r["401910068"]["status"], r["401910068"]["attempts"], len(calls)), ("pending", 1, 1))
        r, s, calls = self.run_update([IND_CLE], prev=r, now="2026-12-02T02:24:00Z", published=[], resolver=only)
        self.assertEqual((r["401910068"]["status"], len(calls)), ("pending", 0))       # next try at +5 min
        r, s, calls = self.run_update([IND_CLE], prev=r, now="2026-12-02T02:25:00Z", published=[], resolver=only)
        self.assertEqual((r["401910068"]["attempts"], len(calls)), (2, 1))
        r, s, calls = self.run_update([IND_CLE], prev=r, now="2026-12-02T02:30:00Z", resolver=only)
        e = r["401910068"]
        self.assertEqual((e["status"], e["gameBookUrl"], e["resolvedAt"], len(calls)), ("available", "https://statsdmz.nba.com/pdfs/20261201/20261201_INDCLE_book.pdf", "2026-12-02T02:30:00Z", 1))

    def test_after_72_hours_unresolved_games_are_still_retried_but_slowly(self):
        prev = {"401910068": {"league": "NBA", "eventId": "401910068", "nbaGameId": "0022600319", "date": "2026-12-01", "away": "IND", "home": "CLE",
                              "status": "pending", "firstFinalAt": "2026-12-02T02:20:00Z", "attempts": 9, "lastCheckedAt": "2026-12-04T23:00:00Z"}}
        r, _, calls = self.run_update([IND_CLE], prev=prev, now="2026-12-05T03:00:00Z", published=[], resolver=Only("0022600319"))
        self.assertEqual((r["401910068"]["status"], calls), ("pending", []))          # 4 h after the last check: not yet
        r, _, calls = self.run_update([IND_CLE], prev=prev, now="2026-12-05T11:30:00Z", published=[], resolver=Only("0022600319"))
        self.assertEqual(len(calls), 1)                                                 # 12.5 h: checked again

    def test_lookups_are_bounded_per_run(self):
        many = [dict(IND_CLE, eventId=str(500 + i)) for i in range(25)]
        _, s, calls = self.run_update(many, resolver=Only("0022600319"), max_lookups=4, published=[])
        self.assertEqual((len(calls), s["lookups"]), (4, 4))

    def test_available_games_are_skipped_without_network_and_kept(self):
        r, s, calls = self.run_update([IND_CLE, MEM_PHI, OKC_BKN])
        self.assertEqual(len(calls), 11)                                                # the 3 events + the 8 other official Finals in the window
        for later in ("2026-12-02T13:00:00Z", "2026-12-20T12:00:00Z"):
            r2, s2, calls = self.run_update([IND_CLE, MEM_PHI, OKC_BKN], prev=r, now=later, published=[])
            self.assertEqual((calls, r2, s2["skippedResolved"], s2["available"]), ([], r, 11, 11))

    def test_transient_failure_never_removes_a_result(self):
        r, _, _ = self.run_update([IND_CLE, MEM_PHI], published=["20261201_INDCLE"], resolver=Only("0022600319", "0022600320"))
        self.assertEqual((r["401910068"]["status"], r["401910069"]["status"]), ("available", "pending"))
        def boom(u):
            raise TimeoutError()
        r2, _ = P.update([IND_CLE, MEM_PHI], r, now=at("2026-12-02T13:00:00Z"), resolver=Only("0022600319", "0022600320"), fetch=boom, pause=0, log=lambda *a: None)
        self.assertEqual(r2["401910068"], r["401910068"])
        self.assertEqual((r2["401910069"]["status"], r2["401910069"]["lastError"]), ("error", "network: TimeoutError"))
        self.assertNotIn("gameBookUrl", r2["401910069"])

    def test_error_is_retried_on_the_retry_schedule(self):
        prev = {"401910069": {"league": "NBA", "eventId": "401910069", "nbaGameId": "0022600320", "date": "2026-12-01", "away": "MEM", "home": "PHI", "status": "error",
                              "lastError": "network: TimeoutError", "firstFinalAt": "2026-12-02T12:00:00Z", "attempts": 1, "lastCheckedAt": "2026-12-02T12:00:00Z"}}
        r, _, calls = self.run_update([MEM_PHI], prev=prev, now="2026-12-02T12:03:00Z", resolver=Only("0022600320"))
        self.assertEqual((r["401910069"]["status"], calls), ("error", []))             # second try is due at +5 min
        r, _, calls = self.run_update([MEM_PHI], prev=prev, now="2026-12-02T12:05:00Z", resolver=Only("0022600320"))
        self.assertEqual((r["401910069"]["status"], len(calls)), ("available", 1))
        self.assertNotIn("lastError", r["401910069"])

    def test_schedule_source_down_keeps_entries_and_records_nothing_new(self):
        r, _, _ = self.run_update([IND_CLE], resolver=Only("0022600319"))
        r2, s, calls = self.run_update([IND_CLE, ATL_MIA], prev=r, resolver=P.ScheduleResolver())
        self.assertEqual((r2, calls, s["sourceDown"]), (r, [], True))                   # ATL @ MIA is not stored as "unmatched"

    def test_score_mismatch_rejects_the_match(self):
        wrong = dict(IND_CLE, score={"away": 107, "home": 124})
        r, s, calls = self.run_update([wrong], resolver=Only("0022600319"))
        self.assertEqual((r["401910068"]["status"], calls), ("unmatched", ["https://statsdmz.nba.com/pdfs/20261201/20261201_INDCLE_book.pdf"][:0]))
        self.assertIn("final score differs", r["401910068"]["reason"])
        self.assertNotIn("nba-official:0022600319", r)                                  # the record is not re-attached under another key

    def test_postponed_or_unfinished_post_is_not_final(self):
        pp = dict(IND_CLE, status={"state": "post", "completed": False, "postponed": True})
        r, _, calls = self.run_update([pp], resolver=Only("0022600319"))
        self.assertEqual((r["401910068"]["status"], calls), ("not_applicable", []))


class Window(unittest.TestCase):
    """Rolling discovery window: today and the previous N calendar days (US Eastern NBA game dates)."""

    def go(self, events, prev=None, now="2026-12-02T12:00:00Z", days_back=30, resolver=None, published=None):
        calls = []
        r, s = P.update(events, prev or {}, now=at(now), resolver=resolver or Only("0022600319"), fetch=statsdmz(published, calls), pause=0, log=lambda *a: None, days_back=days_back)
        return r, s, calls

    def test_window_dates(self):
        self.assertEqual(P.window(at("2026-12-02T12:00:00Z"), 30), ("2026-11-02", "2026-12-02"))
        self.assertEqual(P.window(at("2026-12-02T12:00:00Z"), 0), ("2026-12-02", "2026-12-02"))
        self.assertEqual(P.window(at("2026-12-02T03:00:00Z"), 30), ("2026-11-01", "2026-12-01"))   # 03:00 GMT is still 1 Dec in the US East

    def test_today_minus_30_included_minus_31_excluded(self):
        inside = event("8001", "2026-11-03T00:00:00Z", "BOS", "NYK", score=(100, 99))         # 2 Nov 19:00 EST = today - 30
        outside = event("8002", "2026-11-02T00:00:00Z", "BOS", "NYK", score=(100, 99))        # 1 Nov = today - 31
        r, s, _ = self.go([inside, outside])
        self.assertEqual((r["8001"]["status"], "8002" in r), ("unmatched", False))
        self.assertEqual(s["window"], ["2026-11-02", "2026-12-02"])

    def test_days_back_zero_is_today_only(self):
        today = event("8003", "2026-12-02T17:00:00Z", "BOS", "NYK", score=(100, 99))
        r, s, calls = self.go([today, IND_CLE], days_back=0, now="2026-12-02T22:00:00Z")
        self.assertEqual(set(r), {"8003"})                                                     # IND @ CLE (1 Dec) is outside
        self.assertEqual(calls, [])

    def test_official_final_without_an_event_is_backfilled(self):
        r, s, calls = self.go([], resolver=Only("0022600064"))
        e = r["nba-official:0022600064"]
        self.assertEqual((e["status"], e["gameBookUrl"], e["eventId"], e["officialGameUrl"]), ("available", "https://statsdmz.nba.com/pdfs/20261127/20261127_MIANYK_book.pdf", None, "https://www.nba.com/game/0022600064"))
        r, s, calls = self.go([], resolver=Only("0022600064"), days_back=4)                     # 27 Nov is outside 28 Nov .. 2 Dec
        self.assertEqual((r, calls), ({}, []))

    def test_pending_is_retried_from_its_stored_record_after_the_event_left_the_schedule(self):
        prev = {"401910063": {"league": "NBA", "eventId": "401910063", "nbaGameId": "0022600314", "date": "2026-11-30", "away": "OKC", "home": "BKN", "status": "pending",
                              "firstFinalAt": "2026-12-01T03:00:00Z", "attempts": 6, "lastCheckedAt": "2026-12-01T12:00:00Z"}}
        r, s, calls = self.go([], prev=prev, resolver=Only("0022600314"))
        self.assertEqual((r["401910063"]["status"], len(calls)), ("available", 1))
        self.assertNotIn("nba-official:0022600314", r)

    def test_not_matched_is_retried_and_maps_once_an_official_record_exists(self):
        prev = {"401910070": {"league": "NBA", "eventId": "401910070", "date": "2026-12-01", "away": "ATL", "home": "MIA", "status": "unmatched", "reason": "no official record", "firstSeenAt": "2026-12-02T03:30:00Z"}}
        r, s, calls = self.go([ATL_MIA], prev=prev, resolver=Only())                            # still no record: stays unmatched, unchanged
        self.assertEqual((r["401910070"], calls), (prev["401910070"], []))
        test_only = {"gameId": "0022699901", "date": "2026-12-01", "away": "ATL", "home": "MIA", "status": "Final", "finalScore": (100, 105)}   # synthetic test id
        r, s, calls = self.go([ATL_MIA], prev=prev, resolver=Only(extra=[test_only]), published=["20261201_ATLMIA"])
        self.assertEqual((r["401910070"]["status"], r["401910070"]["nbaGameId"], len(calls)), ("available", "0022699901", 1))

    def test_repeated_backfill_is_idempotent(self):
        evs = [IND_CLE, MEM_PHI, OKC_BKN, ATL_MIA]
        r1, s1, c1 = self.go(evs, resolver=fixture())
        r2, s2, c2 = self.go(evs, prev=r1, resolver=fixture())
        r3, s3, c3 = self.go(evs, prev=r2, resolver=fixture())
        self.assertEqual((len(c1), c2, c3, r2, r3), (11, [], [], r1, r1))
        self.assertEqual((s2["finals"], s2["available"], s2["skippedResolved"], s2["unmatched"]), (11, 11, 11, 0))

    def test_resolved_game_book_stays_after_leaving_the_window(self):
        r, _, _ = self.go([IND_CLE])
        r2, s, calls = self.go([], prev=r, now="2027-01-15T12:00:00Z")                         # window 16 Dec .. 15 Jan
        self.assertEqual((r2["401910068"], calls, s["keptOutsideWindow"], s["finals"]), (r["401910068"], [], 1, 0))

    def test_unresolved_entries_outside_the_window_are_dropped(self):
        prev = {"401910070": {"league": "NBA", "eventId": "401910070", "date": "2026-12-01", "away": "ATL", "home": "MIA", "status": "unmatched", "firstSeenAt": "2026-12-02T03:30:00Z"}}
        r, s, calls = self.go([], prev=prev, now="2027-01-15T12:00:00Z")
        self.assertEqual((r, calls), ({}, []))


class Files(unittest.TestCase):
    def setUp(self):
        self.d = tempfile.TemporaryDirectory()
        self.out = Path(self.d.name)
        (self.out / "nba.json").write_text(json.dumps({"events": [IND_CLE, ATL_MIA]}), encoding="utf-8")

    def tearDown(self):
        self.d.cleanup()

    def go(self, **kw):
        return P.run(now=datetime(2026, 12, 2, 12, tzinfo=UTC), fetch=statsdmz(), log=lambda *a: None, out_dir=self.out, **kw)

    def test_no_fixture_no_file(self):
        self.assertFalse(self.go()["changed"])
        self.assertFalse((self.out / P.REPORTS_FILE).exists())

    def test_written_once_then_unchanged(self):
        (self.out / P.FIXTURE_FILE).write_text(FIXTURE.read_text(encoding="utf-8"), encoding="utf-8")
        self.assertTrue(self.go(dry_run=True)["changed"])
        self.assertFalse((self.out / P.REPORTS_FILE).exists())
        res = self.go()
        self.assertEqual((res["changed"], res["summary"]["requests"]), (True, {"statsdmz": 11, "schedule": 0}))
        doc = json.loads((self.out / P.REPORTS_FILE).read_text(encoding="utf-8"))
        self.assertEqual(sorted(doc["reports"]), sorted(["401910068", "401910070"] + ["nba-official:" + g for g in
                         ("0022600064", "0022600312", "0022600313", "0022600314", "0022600315", "0022600316", "0022600317", "0022600318", "0022600320")]))
        self.assertEqual(doc["reports"]["401910068"]["gameBookUrl"], "https://statsdmz.nba.com/pdfs/20261201/20261201_INDCLE_book.pdf")
        self.assertEqual((doc["reports"]["401910070"]["status"], doc["reports"]["401910070"]["nbaGameId"]), ("available", "0022600321"))
        before = (self.out / P.REPORTS_FILE).read_bytes()
        res = self.go()
        self.assertEqual((res["changed"], res["summary"]["requests"]["statsdmz"]), (False, 0))
        self.assertEqual((self.out / P.REPORTS_FILE).read_bytes(), before)
        self.assertFalse(any(p.suffix == ".pdf" for p in self.out.rglob("*")))                 # no PDF is ever stored


class Cli(unittest.TestCase):
    """--dry-run = real discovery (network allowed) but no write; --no-network = zero external calls (no write unless --write)."""

    def setUp(self):
        self.d = tempfile.TemporaryDirectory()
        self.out = Path(self.d.name)
        (self.out / "nba.json").write_text(json.dumps({"events": [IND_CLE, MEM_PHI, OKC_BKN, ATL_MIA]}), encoding="utf-8")
        (self.out / P.FIXTURE_FILE).write_text(FIXTURE.read_text(encoding="utf-8"), encoding="utf-8")
        self.calls, self.schedule_calls, self.logs = [], [], []
        fake = statsdmz(calls=self.calls)
        self.patches = [mock.patch.object(P, "OUT", self.out), mock.patch.object(P, "http_head_bytes", lambda u: fake(u)),
                        mock.patch.object(P, "fetch_json", lambda u: self.schedule_calls.append(u) or {}), mock.patch.object(P, "REQUEST_PAUSE", 0),
                        mock.patch.object(P.time, "sleep", lambda s: None), mock.patch.object(P, "now_utc", lambda: datetime(2026, 12, 2, 12, tzinfo=UTC))]
        for x in self.patches:
            x.start()

    def tearDown(self):
        for x in self.patches:
            x.stop()
        self.d.cleanup()

    def main(self, *argv, env=None):
        with mock.patch.dict("os.environ", env or {}, clear=False):
            return P.main(list(argv), log=self.logs.append)

    def files(self):
        return sorted(p.name for p in self.out.iterdir())

    def test_dry_run_does_real_discovery_but_writes_nothing(self):
        before = self.files()
        r = self.main("--dry-run")
        self.assertEqual((len(self.calls), r["summary"]["requests"]), (11, {"statsdmz": 11, "schedule": 0}))   # mocked lookups did happen
        self.assertEqual((r["changed"], r["written"]), (True, False))
        self.assertEqual(self.files(), before)
        self.assertTrue(any("dry run: discovery with network requests, nothing written" in l for l in self.logs))

    def test_no_network_makes_zero_external_calls_and_writes_nothing(self):
        before = self.files()
        with mock.patch.object(P, "http_head_bytes", lambda u: self.fail("network used")), mock.patch.object(P, "fetch_json", lambda u: self.fail("network used")):
            r = self.main("--no-network", env={"NBA_SCHEDULE_SOURCE": "live"})   # live source is ignored without network
            self.assertEqual((r["summary"]["lookups"], r["summary"]["requests"], r["written"]), (0, {"statsdmz": 0, "schedule": 0}, False))
            self.assertEqual(self.files(), before)
            r = self.main("--no-network", "--write")                        # fixture-only output, explicitly requested
        self.assertTrue(r["written"])
        doc = json.loads((self.out / P.REPORTS_FILE).read_text(encoding="utf-8"))
        want = {k: "waiting" for k in ("401910063", "401910068", "401910069", "401910070")}
        want.update({"nba-official:" + g: "waiting" for g in ("0022600064", "0022600312", "0022600313", "0022600315", "0022600316", "0022600317", "0022600318")})
        self.assertEqual({k: v["status"] for k, v in doc["reports"].items()}, want)
        self.assertEqual((self.calls, self.schedule_calls), ([], []))

    def test_no_network_keeps_stored_game_books_untouched(self):
        self.main()
        self.assertEqual(len(self.calls), 11)
        stored = (self.out / P.REPORTS_FILE).read_bytes()
        with mock.patch.object(P, "http_head_bytes", lambda u: self.fail("network used")):
            r = self.main("--no-network", "--write")
        self.assertEqual((r["changed"], (self.out / P.REPORTS_FILE).read_bytes()), (False, stored))

    def test_normal_run_writes_and_write_needs_no_network(self):
        r = self.main()
        self.assertEqual((r["written"], len(self.calls)), (True, 11))
        for bad in (["--write"], ["--days-back", "-1"], ["--max-lookups", "-2"]):
            with self.assertRaises(SystemExit), mock.patch("sys.stderr"):
                self.main(*bad)

    def test_days_back_and_max_lookups(self):
        r = self.main("--dry-run", "--days-back", "0")
        self.assertEqual((r["summary"]["window"], r["summary"]["finals"], len(self.calls)), (["2026-12-02", "2026-12-02"], 0, 0))
        r = self.main("--dry-run", "--days-back", "30", "--max-lookups", "2")
        self.assertEqual((r["summary"]["window"], len(self.calls), r["summary"]["requests"]["statsdmz"]), (["2026-11-02", "2026-12-02"], 2, 2))

    def test_live_schedule_source_is_used_only_when_asked_and_with_network(self):
        r = self.main("--dry-run", env={"NBA_SCHEDULE_SOURCE": "live"})
        self.assertEqual((self.schedule_calls, r["summary"]["requests"]["schedule"]), ([P.SCHEDULE_URL], 1))   # mocked: empty -> nothing mapped
        self.assertEqual(self.calls, [])


class VerifiedRegressionFixtures(unittest.TestCase):
    """The recent finals verified end to end on 2026-12-02 (official id from NBA.com, Game Book answered 206
    application/pdf "%PDF-" on statsdmz). Kept as regression fixtures: these exact values must keep coming out."""
    VERIFIED = {
        "401910063": ("0022600314", "https://www.nba.com/game/bkn-vs-okc-0022600314", "https://statsdmz.nba.com/pdfs/20261130/20261130_OKCBKN_book.pdf"),
        "401910068": ("0022600319", "https://www.nba.com/game/ind-vs-cle-0022600319", "https://statsdmz.nba.com/pdfs/20261201/20261201_INDCLE_book.pdf"),
        "401910069": ("0022600320", "https://www.nba.com/game/mem-vs-phi-0022600320", "https://statsdmz.nba.com/pdfs/20261201/20261201_MEMPHI_book.pdf"),
        "nba-official:0022600064": ("0022600064", "https://www.nba.com/game/MIA-vs-NYK-0022600064", "https://statsdmz.nba.com/pdfs/20261127/20261127_MIANYK_book.pdf"),
    }

    def test_verified_cases(self):
        r, s = P.update([OKC_BKN, IND_CLE, MEM_PHI, ATL_MIA], {}, now=datetime(2026, 12, 2, 12, tzinfo=UTC), resolver=fixture(), fetch=statsdmz(), pause=0, log=lambda *a: None)
        fx = {g["gameId"]: g.get("verifiedPage") for g in json.loads(FIXTURE.read_text(encoding="utf-8"))["games"]}
        for key, (gid, page, book) in self.VERIFIED.items():
            self.assertEqual((r[key]["nbaGameId"], r[key]["officialGameUrl"], r[key]["gameBookUrl"], r[key]["status"]), (gid, P.official_page(gid), book, "available"))
            self.assertEqual(fx[gid], page)                                  # the operator-verified official page reference is kept
        self.assertEqual((s["finals"], s["mapped"], s["available"], s["unmatched"]), (11, 11, 11, 0))
        for eid, (gid, day, a, h, _) in NEW7.items():
            key = eid if eid == "401910070" else "nba-official:" + gid                   # ATL @ MIA is an event here; the others come from the record
            ymd = day.replace("-", "")
            self.assertEqual((r[key]["nbaGameId"], r[key]["status"], r[key]["gameBookUrl"], r[key]["officialGameUrl"]),
                             (gid, "available", f"https://statsdmz.nba.com/pdfs/{ymd}/{ymd}_{a}{h}_book.pdf", "https://www.nba.com/game/" + gid))


class SevenNewMappings(unittest.TestCase):
    """The seven Finals that were NOT MATCHED until their official NBA ids were added to the fixture."""

    @staticmethod
    def ev(eid):
        gid, day, a, h, score = NEW7[eid]
        nxt = (datetime.fromisoformat(day) + timedelta(days=1)).date().isoformat()
        back = {"WAS": "WSH", "SAS": "SA", "NOP": "NO"}                                    # our schedule's codes for those teams
        return event(eid, f"{nxt}T00:30:00Z", back.get(a, a), back.get(h, h), score=score)

    def update(self, events, prev=None, published=None, calls=None):
        calls = [] if calls is None else calls
        return P.update(events, prev or {}, now=datetime(2026, 12, 2, 12, tzinfo=UTC), resolver=Only(*[v[0] for v in NEW7.values()]),
                        fetch=statsdmz(published, calls), pause=0, log=lambda *a: None) + (calls,)

    def test_each_maps_to_its_exact_official_id_and_wrong_matchups_do_not(self):
        r = Only(*[v[0] for v in NEW7.values()])
        for eid, (gid, day, a, h, score) in NEW7.items():
            rec, _ = r.resolve(day, a, h)
            self.assertEqual((rec["gameId"], rec["finalScore"]), (gid, score), eid)
            self.assertIsNone(r.resolve(day, h, a)[0], "swapped " + eid)                 # wrong matchup
            other = (datetime.fromisoformat(day) - timedelta(days=1)).date().isoformat()
            self.assertIsNone(r.resolve(other, a, h)[0], "wrong date " + eid)            # wrong date
            self.assertIsNone(r.resolve(day, a, "PHX")[0], "wrong opponent " + eid)

    def test_game_book_only_after_real_pdf_validation(self):
        evs = [self.ev(e) for e in NEW7]
        r, s, calls = self.update(evs, published=[])                                       # nothing published: 404 everywhere
        self.assertEqual((len(calls), {v["status"] for v in r.values()}, any("gameBookUrl" in v for v in r.values())), (7, {"pending"}, False))
        html = lambda u: (200, {"content-type": "text/html"}, b"<html>")                    # an answer that is not a PDF
        r2, _ = P.update(evs, {}, now=datetime(2026, 12, 2, 12, tzinfo=UTC), resolver=Only(*[v[0] for v in NEW7.values()]), fetch=html, pause=0, log=lambda *a: None)
        self.assertEqual(({v["status"] for v in r2.values()}, any("gameBookUrl" in v for v in r2.values())), ({"error"}, False))

    def test_verified_and_idempotent(self):
        evs = [self.ev(e) for e in NEW7]
        r, s, calls = self.update(evs)
        self.assertEqual((len(calls), s["available"], s["unmatched"]), (7, 7, 0))
        for eid, (gid, day, a, h, _) in NEW7.items():
            ymd = day.replace("-", "")
            self.assertEqual((r[eid]["nbaGameId"], r[eid]["eventId"], r[eid]["officialGameUrl"], r[eid]["gameBookUrl"]),
                             (gid, eid, "https://www.nba.com/game/" + gid, f"https://statsdmz.nba.com/pdfs/{ymd}/{ymd}_{a}{h}_book.pdf"))
            self.assertTrue(r[eid]["gameBookUrl"].startswith("https://statsdmz.nba.com/"))
        r2, s2, calls2 = self.update(evs, prev=r)
        self.assertEqual((calls2, r2, s2["skippedResolved"]), ([], r, 7))                 # second run: no lookup at all

    def test_previously_unmatched_entries_upgrade_in_place(self):
        prev = {eid: {"league": "NBA", "eventId": eid, "date": v[1], "away": v[2], "home": v[3], "status": "unmatched", "reason": "no official record",
                      "firstSeenAt": "2026-12-02T18:19:02Z"} for eid, v in NEW7.items()}
        r, s, calls = self.update([self.ev(e) for e in NEW7], prev=prev)
        self.assertEqual((len(calls), {v["status"] for v in r.values()}, set(r)), (7, {"available"}, set(NEW7)))
        self.assertFalse(any("reason" in v for v in r.values()))


class TimingAndAudit(unittest.TestCase):
    """Observed facts only: a detection time only when the game was seen before Final; set-once lookup / resolve times."""

    def lm_fetch(self, calls):
        def f(url):
            calls.append(url)
            return 206, {"content-type": "application/pdf", "last-modified": "Wed, 02 Dec 2026 03:36:06 GMT"}, b"%PDF-1.4"
        return f

    def test_observed_final_then_available_with_server_timestamp(self):
        only = Only("0022600319")
        pre = dict(IND_CLE, status={"state": "pre", "completed": False}, score={"away": None, "home": None})
        r0, _ = P.update([pre], {}, now=at("2026-12-01T22:00:00Z"), resolver=only, fetch=self.lm_fetch([]), pause=0, log=lambda *a: None)
        self.assertEqual(r0["401910068"]["status"], "not_applicable")
        calls = []
        r1, _ = P.update([IND_CLE], r0, now=at("2026-12-02T02:20:00Z"), resolver=only, fetch=self.lm_fetch(calls), pause=0, log=lambda *a: None)
        e1 = r1["401910068"]
        self.assertEqual((e1["status"], e1["finalDetectedAt"], e1.get("firstLookupAt"), calls), ("waiting", "2026-12-02T02:20:00Z", None, []))
        r2, _ = P.update([IND_CLE], r1, now=at("2026-12-02T02:22:00Z"), resolver=only, fetch=self.lm_fetch(calls), pause=0, log=lambda *a: None)
        e2 = r2["401910068"]
        self.assertEqual((e2["status"], e2["finalDetectedAt"], e2["firstLookupAt"], e2["resolvedAt"], e2["gameBookLastModified"]),
                         ("available", "2026-12-02T02:20:00Z", "2026-12-02T02:22:00Z", "2026-12-02T02:22:00Z", "2026-12-02T03:36:06Z"))
        self.assertEqual([h["event"] for h in e2["history"]], ["final_detected", "identity_confirmed", "waiting", "available"])
        r3, _ = P.update([IND_CLE], r2, now=at("2026-12-02T08:00:00Z"), resolver=only, fetch=self.lm_fetch(calls), pause=0, log=lambda *a: None)
        self.assertEqual((r3, len(calls)), (r2, 1))                                        # idempotent: no growth, no new request

    def test_first_seen_already_final_has_no_detection_time(self):
        r, _ = P.update([IND_CLE], {}, now=at("2026-12-02T12:00:00Z"), resolver=Only("0022600319"), fetch=self.lm_fetch([]), pause=0, log=lambda *a: None)
        e = r["401910068"]
        self.assertNotIn("finalDetectedAt", e)
        self.assertEqual((e["firstLookupAt"], e["resolvedAt"]), ("2026-12-02T12:00:00Z", "2026-12-02T12:00:00Z"))

    def test_not_matched_to_available_keeps_its_history(self):
        prev = {"401910070": {"league": "NBA", "eventId": "401910070", "date": "2026-12-01", "away": "ATL", "home": "MIA", "status": "unmatched",
                              "reason": "no official record", "firstSeenAt": "2026-12-02T03:30:00Z", "history": [{"at": "2026-12-02T03:30:00Z", "event": "not_matched"}]}}
        rec = {"gameId": "0022699901", "date": "2026-12-01", "away": "ATL", "home": "MIA", "status": "Final", "finalScore": (100, 105)}   # synthetic test id
        r, _ = P.update([ATL_MIA], prev, now=at("2026-12-02T12:00:00Z"), resolver=Only(extra=[rec]), fetch=self.lm_fetch([]), pause=0, log=lambda *a: None)
        self.assertEqual([h["event"] for h in r["401910070"]["history"]], ["not_matched", "identity_confirmed", "available"])

    def test_stored_records_without_timing_stay_unknown(self):
        stored = json.loads(FIXTURE.parent.joinpath(P.REPORTS_FILE).read_text(encoding="utf-8"))["reports"]
        old = {k: v for k, v in stored.items() if not k.startswith("nfl:")}
        r, s = P.update([OKC_BKN, IND_CLE, MEM_PHI], old, now=at("2026-12-02T20:00:00Z"), resolver=fixture(), fetch=lambda u: self.fail("network"), pause=0, log=lambda *a: None)
        for k in ("401910063", "401910068", "401910069"):
            self.assertEqual(r[k], old[k])                                                  # nothing invented for records made before timing existed
            self.assertNotIn("finalDetectedAt", r[k]); self.assertNotIn("firstLookupAt", r[k])


class EventsIntegration(unittest.TestCase):
    def test_events_check_runs_the_postgame_step_and_survives_its_failure(self):
        E = load("events_t", "check_upcoming_events.py")
        with tempfile.TemporaryDirectory() as d:
            out = Path(d)
            (out / "nba.json").write_text("{}", encoding="utf-8")
            (out / P.FIXTURE_FILE).write_text(FIXTURE.read_text(encoding="utf-8"), encoding="utf-8")
            E.OUT, E.POSTGAME_FETCH = out, statsdmz()
            with mock.patch("builtins.print"):
                res = E.nba_postgame_step({"events": [IND_CLE]})
            self.assertTrue(res["changed"])
            self.assertEqual(json.loads((out / P.REPORTS_FILE).read_text(encoding="utf-8"))["reports"]["401910068"]["status"], "available")
            E.POSTGAME_FETCH = lambda u: (_ for _ in ()).throw(RuntimeError("down"))
            with mock.patch("builtins.print"):
                self.assertIsNotNone(E.nba_postgame_step({"events": [MEM_PHI]}))                # no exception escapes
            self.assertIsNone(E.nba_postgame_step(None))


if __name__ == "__main__":
    unittest.main()
