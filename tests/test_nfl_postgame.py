"""NFL official postgame Game Books (scripts/nfl_postgame.py). No network: every NFL.com answer is a fake.

Fixture provenance
    tests/fixtures/nfl/*.html are byte-for-byte EXCERPTS of the official NFL.com pages fetched on 2026-12-02 (five
    Game Centers and the /schedules page, which showed the current week, 13): title, canonical link, the Game Book
    section, the site-wide "Record & Fact Book" link and the embedded official game records. The Game Book PDFs
    answered a ranged GET on static.www.nfl.com with 206 application/pdf, "%PDF-", no redirect.
"""
import importlib.util
import json
import re
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
FX = ROOT / "tests" / "fixtures" / "nfl"
UTC = timezone.utc


def load(name, file):
    spec = importlib.util.spec_from_file_location(name, ROOT / "scripts" / file)
    m = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m)
    return m


N = load("nfl_postgame_t", "nfl_postgame.py")

# the five investigation games: slug -> (away, home, week, official game UUID, Game Book)
KNOWN = {
    "patriots-at-seahawks-2026-reg-1": ("NE", "SEA", 1, "a8fb0d78-4feb-11f1-abca-2c54536568a9",
                                        "https://static.www.nfl.com/image/upload/v1789038923/gamecenter/a8fb0d78-4feb-11f1-abca-2c54536568a9.pdf"),
    "bills-at-texans-2026-reg-1": ("BUF", "HOU", 1, "a8fc1393-4feb-11f1-abca-2c54536568a9",
                                   "https://static.www.nfl.com/image/upload/v1789384526/gamecenter/a8fc1393-4feb-11f1-abca-2c54536568a9.pdf"),
    "cowboys-at-giants-2026-reg-1": ("DAL", "NYG", 1, "a9a88d52-4feb-11f1-abca-2c54536568a9",
                                     "https://static.www.nfl.com/image/upload/v1789384530/gamecenter/a9a88d52-4feb-11f1-abca-2c54536568a9.pdf"),
    "dolphins-at-bills-2026-reg-11": ("MIA", "BUF", 11, "ab998769-4feb-11f1-abca-2c54536568a9",
                                      "https://static.www.nfl.com/image/upload/v1795434524/gamecenter/ab998769-4feb-11f1-abca-2c54536568a9.pdf"),
    "panthers-at-buccaneers-2026-reg-12": ("CAR", "TB", 12, "abdfe629-4feb-11f1-abca-2c54536568a9",
                                           "https://static.www.nfl.com/image/upload/v1796125728/gamecenter/abdfe629-4feb-11f1-abca-2c54536568a9.pdf"),
}
BOOKS = {v[4] for v in KNOWN.values()}


def page(slug):
    return (FX / f"{slug}.html").read_text(encoding="utf-8")


class Fake:
    """NFL.com as it answered (fixtures); counts every request. books: Game Book hrefs that answer as PDFs."""

    def __init__(self, books=None, pages=None, schedule=True, overrides=None):
        self.calls, self.books = [], BOOKS if books is None else set(books)
        self.pages = set(KNOWN) if pages is None else set(pages)
        self.schedule, self.overrides = schedule, overrides or {}

    def __call__(self, url, ranged=False):
        self.calls.append(url)
        if url in self.overrides:
            return self.overrides[url]
        if url == N.SCHEDULE_URL:
            return (200, {}, (FX / "schedules.html").read_bytes(), url) if self.schedule else (403, {}, b"Access Denied", url)
        if url == N.WEEK_URL.format(season=2026, token="week-12") and self.schedule:
            return 200, {}, (FX / "week-12.html").read_bytes(), url
        m = re.match(r"^https://www\.nfl\.com/games/([a-z0-9-]+)$", url)
        if m:
            if m.group(1) in self.pages:
                return 200, {"content-type": "text/html"}, page(m.group(1)).encode("utf-8"), url
            return 404, {"content-type": "text/html"}, b"<html>404</html>", url
        if url in self.books:
            return 206, {"content-type": "application/pdf", "last-modified": "Tue, 01 Dec 2026 11:48:50 GMT"}, b"%PDF-1.7\n" + b"x" * 1000, url
        return 404, {}, b"", url


def ev(eid, start, away, home, week, state="post", season_type=2):
    return {"eventId": eid, "leagueKey": "nfl", "league": "NFL", "startTimeUTC": start, "awayTeam": {"code": away}, "homeTeam": {"code": home},
            "status": {"state": state, "completed": state == "post", "postponed": False, "cancelled": False},
            "score": {"away": None, "home": None}, "week": week, "seasonType": season_type}


CAR_TB = ev("401873094", "2026-12-01T01:15:00Z", "CAR", "TB", 12)                      # the real final in our window
KC_LAR = ev("401873096", "2026-12-04T01:15:00Z", "KC", "LAR", 13, state="pre")
NOW = datetime(2026, 12, 2, 12, tzinfo=UTC)


def upd(events, prev=None, now=NOW, fake=None, history=False, **kw):
    """history=False keeps a test on its own subject; the History tests read the official past-week pages."""
    fake = fake or Fake()
    r, s = N.update(events, prev or {}, now=now, get=fake, pause=0, log=lambda *a: None, history=history, **kw)
    return r, s, fake


class Teams(unittest.TestCase):
    def test_all_32_team_slugs_and_names_are_explicit_and_audited(self):
        self.assertEqual(len(N.TEAMS), 32)
        self.assertEqual(N.TEAM_SLUG, {
            "ARI": "cardinals", "ATL": "falcons", "BAL": "ravens", "BUF": "bills", "CAR": "panthers", "CHI": "bears", "CIN": "bengals", "CLE": "browns",
            "DAL": "cowboys", "DEN": "broncos", "DET": "lions", "GB": "packers", "HOU": "texans", "IND": "colts", "JAX": "jaguars", "KC": "chiefs",
            "LV": "raiders", "LAC": "chargers", "LAR": "rams", "MIA": "dolphins", "MIN": "vikings", "NE": "patriots", "NO": "saints", "NYG": "giants",
            "NYJ": "jets", "PHI": "eagles", "PIT": "steelers", "SF": "49ers", "SEA": "seahawks", "TB": "buccaneers", "TEN": "titans", "WSH": "commanders"})
        self.assertEqual(len(set(N.TEAM_SLUG.values())), 32)                             # one slug word per team
        self.assertEqual(len(set(N.TEAM_NAME.values())), 32)
        for code, (slug, name) in N.TEAMS.items():
            self.assertTrue(re.match(r"^[a-z0-9]+$", slug) and name.split()[-1].lower() == slug, code)

    def test_slugs_seen_on_the_official_schedule_agree_with_the_table(self):
        s = N.parse_schedule((FX / "schedules.html").read_text(encoding="utf-8"))
        for v in s.values():
            self.assertEqual(v["slug"], f"{N.TEAM_SLUG[v['away']]}-at-{N.TEAM_SLUG[v['home']]}-2026-reg-13")


class Identity(unittest.TestCase):
    def test_expected_identity_from_our_event(self):
        self.assertEqual(N.expected_identity(CAR_TB), ({"away": "CAR", "home": "TB", "season": 2026, "stage": "REG", "week": 12, "slug": "panthers-at-buccaneers-2026-reg-12"}, None))
        self.assertEqual(N.expected_identity(dict(CAR_TB, seasonType=1))[0]["slug"], "panthers-at-buccaneers-2026-pre-12")
        self.assertEqual(N.expected_identity(dict(CAR_TB, seasonType=3, startTimeUTC="2027-01-17T21:00:00Z", week=2))[0]["slug"], "panthers-at-buccaneers-2026-post-2")   # January belongs to the 2026 season
        for bad, why in [(dict(CAR_TB, seasonType=4), "season stage unknown"), (dict(CAR_TB, seasonType=None), "season stage unknown"),
                         (dict(CAR_TB, week=None), "week unknown"), (dict(CAR_TB, week="12"), "week unknown"),
                         (dict(CAR_TB, awayTeam={"code": "XXX"}), "team not recognised")]:
            self.assertEqual(N.expected_identity(bad), (None, why))

    def test_schedule_identity_capture(self):
        s = N.parse_schedule((FX / "schedules.html").read_text(encoding="utf-8"))
        self.assertEqual(len(s), 14)
        k = s["chiefs-at-rams-2026-reg-13"]
        self.assertEqual({x: k[x] for x in ("gameId", "url", "season", "stage", "week", "away", "home")},
                         {"gameId": "abdfe9fb-4feb-11f1-abca-2c54536568a9", "url": "https://www.nfl.com/games/chiefs-at-rams-2026-reg-13", "season": 2026, "stage": "REG", "week": 13, "away": "KC", "home": "LAR"})
        self.assertIn("Thursday, December 3rd", k["label"])

    def test_schedule_contradictions_and_junk_are_dropped(self):
        a = '<a data-analytics="{&quot;linkModule&quot;:&quot;Game Card&quot;,&quot;gameId&quot;:&quot;{gid}&quot;}" href="/games/{slug}">'
        html_ = (a.replace("{gid}", "11111111-1111-1111-1111-111111111111").replace("{slug}", "chiefs-at-rams-2026-reg-13")
                 + a.replace("{gid}", "22222222-2222-2222-2222-222222222222").replace("{slug}", "chiefs-at-rams-2026-reg-13")
                 + a.replace("{gid}", "33333333-3333-3333-3333-333333333333").replace("{slug}", "xfl-at-rams-2026-reg-13")
                 + a.replace("{gid}", "not-a-uuid").replace("{slug}", "jets-at-bills-2026-reg-13")
                 + '<a data-analytics="{&quot;linkModule&quot;:&quot;Game Book&quot;,&quot;gameId&quot;:&quot;44444444-4444-4444-4444-444444444444&quot;}" href="/games/jets-at-bills-2026-reg-13">')
        self.assertEqual(N.parse_schedule(html_), {})
        self.assertEqual(N.parse_schedule("<html>malformed <a data-analytics=\"{broken\" href=\"/games/x\">"), {})


class GameCenter(unittest.TestCase):
    def exp(self, slug, **o):
        a, h, w, _, _ = KNOWN[slug]
        return dict({"away": a, "home": h, "season": 2026, "stage": "REG", "week": w, "slug": slug}, **o)

    def test_all_five_known_games_validate_with_their_exact_uuid_and_game_book(self):
        for slug, (a, h, w, gid, book) in KNOWN.items():
            got, why = N.validate_game_center(page(slug), N.GAME_CENTER.format(slug=slug), self.exp(slug))
            self.assertEqual((got["gameId"], got["url"], why), (gid, "https://www.nfl.com/games/" + slug, None), slug)
            self.assertEqual(N.find_game_book(page(slug), gid), (book, None), slug)

    def test_wrong_week_stage_season_or_orientation_is_rejected(self):
        slug = "panthers-at-buccaneers-2026-reg-12"
        url = N.GAME_CENTER.format(slug=slug)
        for bad in [dict(week=13), dict(stage="PRE"), dict(stage="POST"), dict(season=2025), dict(away="TB", home="CAR"), dict(home="NO")]:
            self.assertIsNone(N.validate_game_center(page(slug), url, self.exp(slug, **bad))[0], bad)

    def test_canonical_final_url_uuid_and_malformed_pages_are_rejected(self):
        slug = "panthers-at-buccaneers-2026-reg-12"
        p, url = page(slug), N.GAME_CENTER.format(slug=slug)
        self.assertEqual(N.validate_game_center(p, url + "x", self.exp(slug))[1], "final URL is not the candidate")
        self.assertEqual(N.validate_game_center(p.replace('rel="canonical" href="https://www.nfl.com/games/' + slug, 'rel="canonical" href="https://www.nfl.com/games/other'), url, self.exp(slug))[1], "canonical URL does not match")
        self.assertEqual(N.validate_game_center(re.sub(r'\\"gameId\\":\\"abdfe629[^\\]+', r'\\"gameId\\":\\"none', p), url, self.exp(slug))[1], "no single official game record for this page")
        twin = p.replace("</script>", "</script><script>" + '{\\"gameId\\":\\"99999999-9999-9999-9999-999999999999\\",\\"title\\":\\"Carolina Panthers at Tampa Bay Buccaneers (2026-REG-12)\\",\\"slug\\":\\"' + slug + '\\",\\"externalSourceName\\":\\"games\\"}' + "</script>", 1)
        self.assertEqual(N.validate_game_center(twin, url, self.exp(slug))[1], "conflicting game records")
        self.assertEqual(N.validate_game_center(p, url, self.exp(slug), uuid="99999999-9999-9999-9999-999999999999")[1], "game UUID differs from the official schedule")
        for junk in ["", "<html>", "<title>x</title>", None]:
            self.assertIsNone(N.validate_game_center(junk, url, self.exp(slug))[0])

    def test_game_book_section_only_and_uuid_binding(self):
        p, gid = page("panthers-at-buccaneers-2026-reg-12"), KNOWN["panthers-at-buccaneers-2026-reg-12"][3]
        self.assertIn("Record-and-Fact-Book.pdf", p)                                        # the site-wide PDF is on the page ...
        self.assertNotIn("Record", N.find_game_book(p, gid)[0])                             # ... and never chosen
        self.assertEqual(N.find_game_book(p, "a8fb0d78-4feb-11f1-abca-2c54536568a9")[1], "Game Book UUID differs from the game UUID")
        no_section = re.sub(r'<section[^>]*data-testid="GameBook-\d+".*?</section>', "", p, flags=re.S)
        self.assertEqual(N.find_game_book(no_section, gid), (None, "none"))                 # not published yet
        foreign = p.replace("https://static.www.nfl.com/image/upload/v1796125728/gamecenter/", "https://evil.example/gamecenter/")
        self.assertEqual(N.find_game_book(foreign, gid)[1], "Game Book link is not on the official Game Book path")

    def test_pdf_validation(self):
        gid, book = KNOWN["panthers-at-buccaneers-2026-reg-12"][3], KNOWN["panthers-at-buccaneers-2026-reg-12"][4]
        ok = lambda u, r=False: (206, {"content-type": "application/pdf"}, b"%PDF-1.7", u)
        self.assertEqual(N.verify_pdf(book, gid, ok), ("available", book))
        self.assertEqual(N.verify_pdf(book, gid, lambda u, r=False: (404, {}, b"", u)), ("pending", None))
        for name, get in {"html": lambda u, r=False: (200, {"content-type": "text/html"}, b"<html>", u), "no signature": lambda u, r=False: (206, {"content-type": "application/pdf"}, b"<html>", u),
                          "elsewhere": lambda u, r=False: (206, {"content-type": "application/pdf"}, b"%PDF-", "https://static.www.nfl.com/other.pdf"),
                          "server": lambda u, r=False: (500, {}, b"", u)}.items():
            self.assertEqual(N.verify_pdf(book, gid, get)[0], "error", name)
        for bad in [book.replace("https://", "http://"), book.replace("static.www.nfl.com", "static.www.nfl.com.evil.io"), book.replace(gid, "a8fb0d78-4feb-11f1-abca-2c54536568a9")]:
            self.assertEqual(N.verify_pdf(bad, gid, ok)[0], "error", bad)

    def test_http_layer_refuses_other_hosts_and_plain_http(self):
        for bad in ["http://www.nfl.com/games/x", "https://www.nfl.com.evil.io/games/x", "https://site.api.espn.com/x", "https://nfl.com/games/x"]:
            with self.assertRaises(ValueError):
                N.http_get(bad)
        self.assertEqual(N.ALLOWED_HOSTS, {"www.nfl.com", "static.www.nfl.com"})

    def test_redirect_to_untrusted_host_is_refused(self):
        class R:
            def __init__(self, status, headers): self.status_code, self.headers = status, headers
            def __enter__(self): return self
            def __exit__(self, *a): return False
            def iter_content(self, n): return iter([b"%PDF-1.7"])
        seq = [R(302, {"Location": "https://evil.example/book.pdf"})]
        fake_requests = mock.MagicMock(get=lambda *a, **k: seq.pop(0))
        with mock.patch.dict("sys.modules", {"requests": fake_requests}):
            with self.assertRaises(ValueError):
                N.http_get(KNOWN["panthers-at-buccaneers-2026-reg-12"][4], ranged=True)


class States(unittest.TestCase):
    def test_scheduled_game_gets_its_official_identity_but_no_postgame(self):
        r, s, fake = upd([KC_LAR], days_back=2)
        e = r["nfl:401873096"]
        self.assertEqual((e["status"], e["nflGameId"], e["gameCenterUrl"], e["identitySource"]), ("not_applicable", "abdfe9fb-4feb-11f1-abca-2c54536568a9", "https://www.nfl.com/games/chiefs-at-rams-2026-reg-13", "schedule"))
        self.assertNotIn("gameBookUrl", e)
        self.assertEqual((fake.calls, s["health"]["schedule"], s["finals"]), ([N.SCHEDULE_URL], "success", 0))
        live = dict(KC_LAR, status={"state": "in", "completed": False})
        r2, _, fake2 = upd([live], prev=r, days_back=2)
        self.assertEqual((r2["nfl:401873096"]["status"], fake2.calls), ("not_applicable", []))      # identity stored: no schedule request

    def test_schedule_identity_flows_to_available_without_reconstruction(self):
        r, _, _ = upd([KC_LAR], days_back=2)
        final = dict(KC_LAR, status={"state": "post", "completed": True})
        ident = r["nfl:401873096"]
        fake = Fake(overrides={ident["gameCenterUrl"]: (404, {}, b"", ident["gameCenterUrl"])})
        r2, s2, fake = upd([final], prev=r, now=datetime(2026, 12, 4, 12, tzinfo=UTC), fake=fake, days_back=2)
        self.assertEqual(fake.calls, ["https://www.nfl.com/games/chiefs-at-rams-2026-reg-13"])        # stored URL, no schedule request
        self.assertEqual((r2["nfl:401873096"]["status"], r2["nfl:401873096"]["lastError"]), ("error", "Game Center HTTP 404"))   # official identity: 404 is temporary

    def test_final_waits_then_becomes_available_from_a_validated_historical_slug(self):
        t0 = datetime(2026, 12, 1, 4, 30, tzinfo=UTC)                                    # 3h15 after kick-off: inside the grace period
        r, s, fake = upd([CAR_TB], now=t0)
        self.assertEqual((r["nfl:401873094"]["status"], fake.calls), ("waiting", [N.SCHEDULE_URL]))
        r, s, fake = upd([CAR_TB], prev=r, now=datetime(2026, 12, 1, 4, 33, tzinfo=UTC))
        e = r["nfl:401873094"]
        self.assertEqual((e["status"], e["nflGameId"], e["gameCenterUrl"], e["identitySource"], e["gameBookUrl"]),
                         ("available", KNOWN["panthers-at-buccaneers-2026-reg-12"][3], "https://www.nfl.com/games/panthers-at-buccaneers-2026-reg-12", "validated_historical_slug", KNOWN["panthers-at-buccaneers-2026-reg-12"][4]))
        self.assertEqual(s["health"]["historical"], {"validated": 1, "rejected": 0})

    def test_pending_when_identity_is_known_but_no_game_book_yet(self):
        slug = "panthers-at-buccaneers-2026-reg-12"
        no_book = re.sub(r'<section[^>]*data-testid="GameBook-\d+".*?</section>', "", page(slug), flags=re.S)
        fake = Fake(overrides={N.GAME_CENTER.format(slug=slug): (200, {}, no_book.encode(), N.GAME_CENTER.format(slug=slug))})
        r, s, fake = upd([CAR_TB], fake=fake, days_back=2)
        e = r["nfl:401873094"]
        self.assertEqual((e["status"], e["nflGameId"], "gameBookUrl" in e), ("pending", KNOWN[slug][3], False))
        r2, _, fake2 = upd([CAR_TB], prev=r, now=datetime(2026, 12, 2, 12, 2, tzinfo=UTC), days_back=2)
        self.assertEqual(fake2.calls, [])                                                  # identity kept; next retry not due yet

    def test_not_matched_for_a_wrong_week_and_no_neighbouring_week_is_tried(self):
        wrong = dict(CAR_TB, week=13)
        r, s, fake = upd([wrong])
        e = r["nfl:401873094"]
        self.assertEqual((e["status"], e["reason"], "nflGameId" in e, "gameCenterUrl" in e), ("not_matched", "no Game Center at the candidate (HTTP 404)", False, False))
        self.assertEqual(fake.calls, [N.SCHEDULE_URL, "https://www.nfl.com/games/panthers-at-buccaneers-2026-reg-13"])     # exactly one candidate

    def test_not_matched_for_an_unknown_stage_without_any_request(self):
        r, s, fake = upd([dict(CAR_TB, seasonType=4)])
        self.assertEqual((r["nfl:401873094"]["status"], r["nfl:401873094"]["reason"]), ("not_matched", "season stage unknown"))
        self.assertNotIn("games/", " ".join(fake.calls))

    def test_transient_error_never_removes_a_result(self):
        r, _, _ = upd([CAR_TB])
        def down(url, ranged=False):
            raise TimeoutError()
        r2, _ = N.update([CAR_TB], r, now=datetime(2026, 12, 3, tzinfo=UTC), get=down, pause=0, log=lambda *a: None)
        self.assertEqual(r2, r)                                                            # AVAILABLE: not even requested
        r3, _ = N.update([CAR_TB], {}, now=NOW, get=down, pause=0, log=lambda *a: None)
        self.assertEqual((r3["nfl:401873094"]["status"], r3["nfl:401873094"]["lastError"]), ("error", "network: TimeoutError"))
        self.assertNotIn("gameBookUrl", r3["nfl:401873094"])

    def test_available_is_skipped_without_network_and_backfill_is_idempotent(self):
        r1, s1, f1 = upd([CAR_TB, KC_LAR], days_back=2)
        r2, s2, f2 = upd([CAR_TB, KC_LAR], prev=r1, days_back=2)
        r3, s3, f3 = upd([CAR_TB, KC_LAR], prev=r2, days_back=2)
        self.assertEqual((len(f1.calls), f2.calls, f3.calls, r2, r3), (3, [], [], r1, r1))                    # schedule + page + PDF, then nothing
        self.assertEqual((s2["available"], s2["skippedResolved"]), (1, 1))

    def test_30_day_boundary_and_retention(self):
        inside = ev("1", "2026-11-03T01:00:00Z", "CAR", "TB", 12)                          # 2 Nov (US Eastern) = today - 30
        outside = ev("2", "2026-11-02T01:00:00Z", "CAR", "TB", 12)                         # 1 Nov = today - 31
        r, s, fake = upd([inside, outside])
        self.assertIn("nfl:1", r); self.assertNotIn("nfl:2", r)
        r1, _, _ = upd([CAR_TB])
        r2, s2, f2 = upd([], prev=r1, now=datetime(2027, 1, 20, tzinfo=UTC))
        self.assertEqual((r2, f2.calls, s2["keptOutsideWindow"]), (r1, [], 1))

    def test_unresolved_entries_drop_once_their_event_is_gone_and_others_league_untouched(self):
        r, s, _ = upd([dict(CAR_TB, week=13)])
        r2, s2, f2 = upd([], prev=r)
        self.assertEqual((r2, f2.calls), ({}, []))

    def test_no_network_zero_requests(self):
        def boom(url, ranged=False):
            raise AssertionError("network used")
        r, s = N.update([CAR_TB, KC_LAR], {}, now=NOW, get=boom, pause=0, log=lambda *a: None, network=False)
        self.assertEqual((r["nfl:401873094"]["status"], "nfl:401873096" in r), ("waiting", False))     # no schedule read without network


class History(unittest.TestCase):
    """Official past-week pages: every official Final of the window, each validated through its own Game Center."""

    def test_past_week_finals_are_enumerated_from_the_official_week_page(self):
        r, s, fake = upd([CAR_TB], max_lookups=40, history=True)
        self.assertIn(N.WEEK_URL.format(season=2026, token="week-12"), fake.calls)
        self.assertEqual(s["health"]["weeks"][12], "success (16 games)")
        self.assertTrue(s["health"]["weeks"][11].startswith("refused"))                  # the fake has no week 11: the walk stops
        off = {k: v for k, v in r.items() if k.startswith("nfl:official:")}
        self.assertEqual(len(off), 15)                                                     # week 12's other 15 Finals; CAR @ TB is our event
        den = r["nfl:official:abbf352d-4feb-11f1-abca-2c54536568a9"]
        self.assertEqual({k: den[k] for k in ("away", "home", "week", "stage", "season", "date", "identitySource", "gameCenterUrl")},
                         {"away": "DEN", "home": "PIT", "week": 12, "stage": "REG", "season": 2026, "date": "2026-11-27", "identitySource": "official_week",
                          "gameCenterUrl": "https://www.nfl.com/games/broncos-at-steelers-2026-reg-12"})
        self.assertEqual(den["status"], "error")                                           # the fake has no page for it: temporary, retried
        self.assertEqual(r["nfl:401873094"]["status"], "available")
        self.assertNotIn("nfl:official:" + KNOWN["panthers-at-buccaneers-2026-reg-12"][3], r)  # never stored twice

    def test_a_read_week_is_not_fetched_again_and_resolved_reports_stay_quiet(self):
        r, s, f = upd([CAR_TB], max_lookups=40, history=True)
        r2, s2, f2 = upd([CAR_TB], prev=r, now=datetime(2026, 12, 2, 12, 1, tzinfo=UTC), max_lookups=40, history=True)
        self.assertNotIn(N.WEEK_URL.format(season=2026, token="week-12"), f2.calls)          # week 12 is stored
        self.assertNotIn("https://www.nfl.com/games/panthers-at-buccaneers-2026-reg-12", f2.calls)

    def test_official_score_disagreeing_with_our_schedule_is_not_matched(self):
        bad = dict(CAR_TB, score={"away": 20, "home": 38})
        r, s, fake = upd([bad], days_back=4, history=True)
        self.assertEqual((r["nfl:401873094"]["status"], r["nfl:401873094"]["reason"]), ("not_matched", "official final score differs from our schedule"))
        good = dict(CAR_TB, score={"away": 38, "home": 20})
        self.assertEqual(upd([good], days_back=4, history=True)[0]["nfl:401873094"]["status"], "available")

    def test_history_plan_bounds(self):
        prev = {"a": {"season": 2026, "stage": "REG", "week": 12, "date": "2026-11-26", "identitySource": "official_week"}}
        # an entry from our own schedule in week 12 does not mean week 12's official page was read
        self.assertEqual(N.history_plan({"b": {"season": 2026, "stage": "REG", "week": 12, "date": "2026-11-30", "identitySource": "validated_historical_slug"}}, 2026, "REG", 13, "2026-11-02")[0], 12)
        self.assertEqual(N.history_plan(prev, 2026, "REG", 13, "2026-11-02"), [11, 10, 9, 8])      # week 8 may still end on 2 Nov
        self.assertEqual(N.history_plan(prev, 2026, "REG", 13, "2026-11-29"), [])
        self.assertEqual(N.history_plan({}, 2026, "REG", 3, "2026-01-01"), [2, 1])


class Timing(unittest.TestCase):
    def test_observed_final_gets_a_detection_time_and_one_history_per_change(self):
        pre = dict(CAR_TB, status={"state": "pre", "completed": False})
        r, _, _ = upd([pre], now=datetime(2026, 12, 1, 0, 0, tzinfo=UTC), days_back=0, history=True)     # identity from the official week page
        self.assertEqual(r["nfl:401873094"]["status"], "not_applicable")
        r1, _, _ = upd([CAR_TB], prev=r, now=datetime(2026, 12, 1, 4, 30, tzinfo=UTC), days_back=0, history=True)
        e1 = r1["nfl:401873094"]
        self.assertEqual((e1["status"], e1["finalDetectedAt"], e1.get("firstLookupAt")), ("waiting", "2026-12-01T04:30:00Z", None))
        r2, _, _ = upd([CAR_TB], prev=r1, now=datetime(2026, 12, 1, 4, 33, tzinfo=UTC), days_back=0, history=True)
        e2 = r2["nfl:401873094"]
        self.assertEqual((e2["status"], e2["finalDetectedAt"], e2["firstLookupAt"], e2["resolvedAt"], e2["gameBookLastModified"]),
                         ("available", "2026-12-01T04:30:00Z", "2026-12-01T04:33:00Z", "2026-12-01T04:33:00Z", "2026-12-01T11:48:50Z"))
        self.assertEqual([h["event"] for h in e2["history"]], ["final_detected", "identity_confirmed", "waiting", "available"])
        r3, _, f3 = upd([CAR_TB], prev=r2, now=datetime(2026, 12, 1, 9, tzinfo=UTC), days_back=0, history=True)
        self.assertEqual((r3, f3.calls), (r2, []))                                         # idempotent: no growth, no request

    def test_first_seen_already_final_has_no_detection_time(self):
        r, _, _ = upd([CAR_TB], days_back=2)
        e = r["nfl:401873094"]
        self.assertNotIn("finalDetectedAt", e)
        self.assertEqual((e["firstLookupAt"], e["resolvedAt"]), ("2026-12-02T12:00:00Z", "2026-12-02T12:00:00Z"))

    def test_pending_to_available_keeps_first_lookup_and_updates_last_check(self):
        slug = "panthers-at-buccaneers-2026-reg-12"
        no_book = re.sub(r'<section[^>]*data-testid="GameBook-\d+".*?</section>', "", page(slug), flags=re.S)
        r, _, _ = upd([CAR_TB], fake=Fake(overrides={N.GAME_CENTER.format(slug=slug): (200, {}, no_book.encode(), N.GAME_CENTER.format(slug=slug))}), days_back=2)
        r2, _, _ = upd([CAR_TB], prev=r, now=datetime(2026, 12, 2, 12, 10, tzinfo=UTC), days_back=2)
        e = r2["nfl:401873094"]
        self.assertEqual((e["firstLookupAt"], e["lastCheckedAt"], e["resolvedAt"], e["attempts"]), ("2026-12-02T12:00:00Z", "2026-12-02T12:10:00Z", "2026-12-02T12:10:00Z", 2))
        self.assertEqual([h["event"] for h in e["history"]], ["identity_confirmed", "pending", "available"])

    def test_audit_helper_dedupes_and_caps(self):
        A = N.AUDIT
        e = {}
        for i, ev_ in enumerate(["pending", "pending", "error", "error", "pending"] * 5):
            A.note(e, ev_, f"2026-12-01T00:{i:02d}:00Z")
        self.assertLessEqual(len(e["history"]), A.MAX_HISTORY)
        self.assertTrue(all(a["event"] != b["event"] for a, b in zip(e["history"], e["history"][1:])))
        A.note(e, "bogus", "2026-12-01T01:00:00Z")
        self.assertNotIn("bogus", [h["event"] for h in e["history"]])
        self.assertIsNone(A.last_modified_iso({"last-modified": "not a date"}))


class Files(unittest.TestCase):
    def test_shared_reports_file_keeps_nba_entries_and_cli_modes(self):
        with tempfile.TemporaryDirectory() as d:
            out = Path(d)
            nba_entry = {"league": "NBA", "eventId": "401910068", "nbaGameId": "0022600319", "status": "available", "gameBookUrl": "https://statsdmz.nba.com/pdfs/20261201/20261201_INDCLE_book.pdf"}
            (out / N.REPORTS_FILE).write_text(json.dumps({"reports": {"401910068": nba_entry}}), encoding="utf-8")
            (out / "nfl.json").write_text(json.dumps({"events": [CAR_TB, KC_LAR]}), encoding="utf-8")
            before = (out / N.REPORTS_FILE).read_bytes()
            fake = Fake()
            res = N.run(now=NOW, get=fake, dry_run=True, log=lambda *a: None, out_dir=out, history=False)
            self.assertEqual((res["written"], (out / N.REPORTS_FILE).read_bytes(), res["summary"]["requests"]), (False, before, {"schedule": 1, "page": 1, "pdf": 1}))
            res = N.run(now=NOW, get=lambda u, r=False: (_ for _ in ()).throw(AssertionError("network")), network=False, log=lambda *a: None, out_dir=out)
            self.assertEqual((res["written"], res["summary"]["requests"]), (False, {"schedule": 0, "page": 0, "pdf": 0}))
            res = N.run(now=NOW, get=Fake(), log=lambda *a: None, out_dir=out, history=False)
            doc = json.loads((out / N.REPORTS_FILE).read_text(encoding="utf-8"))
            self.assertEqual(doc["reports"]["401910068"], nba_entry)                       # NBA entry untouched
            self.assertEqual((doc["reports"]["nfl:401873094"]["status"], doc["reports"]["nfl:401873096"]["status"]), ("available", "not_applicable"))
            # the NBA run keeps the NFL entries exactly as well
            P = load("nba_for_nfl_t", "nba_postgame.py")
            (out / "nba.json").write_text(json.dumps({"events": []}), encoding="utf-8")
            P.run(now=NOW, fetch=lambda u: (404, {}, b""), log=lambda *a: None, out_dir=out, resolver=P.FixtureScheduleResolver(ROOT / "data" / "events" / P.FIXTURE_FILE))
            doc2 = json.loads((out / N.REPORTS_FILE).read_text(encoding="utf-8"))
            self.assertEqual({k: v for k, v in doc2["reports"].items() if k.startswith("nfl:")}, {k: v for k, v in doc["reports"].items() if k.startswith("nfl:")})

    def test_no_espn_anywhere_in_the_nfl_postgame_code(self):
        src = (ROOT / "scripts" / "nfl_postgame.py").read_text(encoding="utf-8").lower()
        self.assertNotIn("espn.com", src); self.assertNotIn("espncdn", src)


if __name__ == "__main__":
    unittest.main()
