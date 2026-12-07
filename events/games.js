/*
 * Games page logic: schedule data -> days -> filtered rows, pins, and live overlays from ESPN.
 *
 * Data paths
 *   schedule  data/events/upcoming.json (written by scripts/check_upcoming_events.py every 6 hours)
 *   live      the browser asks ESPN's league scoreboard directly (CORS: *), one request per live league
 *             and ESPN date - never one request per game - and only while games are live or about to start.
 *
 * Times: stored as UTC; shown in the site's zone (RosterTime: GMT, or fixed EST = UTC-5). Days are
 * cut in that zone, so a 01:00 UTC game belongs to the previous day in EST. Never the browser's zone.
 *
 * Everything that comes from ESPN is treated as untrusted text: rows are built with createElement /
 * textContent, never innerHTML.
 *
 * NBA postgame Game Books (data/events/postgame_reports.json, written by scripts/nba_postgame.py from official NBA
 * sources only): the page only reads the stored, verified result - it never looks anything up on NBA.com, and nothing
 * in this part uses ESPN. Every stored link is re-checked here (the NBA.com id route for that exact NBA game id; the
 * statsdmz.nba.com Game Book path for that game's date and teams); anything else is dropped.
 *
 * Pure parts (validate, dayKey, filters, pins, live merge, poll planning, postgame state) are exported for Node tests.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory()
  else root.Games = factory()
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict'

  var SITE = 'https://site.api.espn.com/apis/site/v2/sports'
  var LEAGUE_API = {
    nfl: { path: 'football/nfl', params: '' }, ncaaf: { path: 'football/college-football', params: '&groups=80&limit=400' },
    nba: { path: 'basketball/nba', params: '' }, wnba: { path: 'basketball/wnba', params: '' },
    ncaab: { path: 'basketball/mens-college-basketball', params: '&groups=50&limit=500' },
    mlb: { path: 'baseball/mlb', params: '' }, nhl: { path: 'hockey/nhl', params: '' }
  }
  var PIN_KEY = 'roster-monitor-pinned-events'
  var EVENT_ID = /^\d{1,15}$/
  var DAY = 86400000

  // polling (one controller for the page). A failed league is retried at the normal interval (no backoff yet;
  // future work: back off after repeated failures of the same league).
  var POLL = {
    pinnedLiveMs: 15000,     // a pinned game is live
    liveMs: 25000,           // some game is live / about to start
    idleCheckMs: 60000,      // nothing live: re-check the plan locally (no network)
    hiddenMs: 300000,        // tab hidden: at most one refresh every 5 minutes
    soonMs: 10 * 60000,      // a game starting within 10 minutes counts as about to start
    lateMs: 8 * 3600000,     // a "pre" game up to 8 hours past its start may still begin / be live
    staleAfterMs: 90000      // a live league not refreshed for this long is marked "may be stale"
  }

  // ---------------------------------------------------------------- validation
  function str(v, max) { return v === null || v === undefined ? '' : String(v).slice(0, max || 120) }
  function num(v) { return typeof v === 'number' && isFinite(v) && v >= 0 && v < 1000 ? Math.round(v) : null }
  function team(t) {
    if (!t || typeof t !== 'object') return null
    return { id: str(t.id, 12), code: str(t.code, 10), name: str(t.name, 80) || str(t.code, 10) || 'TBD', shortName: str(t.shortName, 40) || str(t.name, 40),
             logo: /^https:\/\//.test(str(t.logo, 300)) ? str(t.logo, 300) : '', monitored: t.monitored === true,
             rosterCode: /^[A-Z0-9_]{1,12}$/.test(str(t.rosterCode, 12)) ? str(t.rosterCode, 12) : null }
  }
  // external pages for an event: https only, allow-listed hosts, and for ESPN the game page of this exact event id
  var ESPN_PATH = { nfl: 'nfl', ncaaf: 'college-football', nba: 'nba', wnba: 'wnba', ncaab: 'mens-college-basketball', mlb: 'mlb', nhl: 'nhl' }
  var LINK_LABEL = { espn: 'Open on ESPN', statbroadcast: 'Live stats on StatBroadcast' }
  function safeLinks(list, leagueKey, eventId) {
    var out = []
    ;(Array.isArray(list) ? list : []).forEach(function (l) {
      if (!l || typeof l !== 'object' || l.verified !== true) return
      var url = str(l.url, 300), ok = false
      if (l.type === 'espn') {
        var m = /^https:\/\/www\.espn\.com\/([a-z-]+)\/game\/_\/gameId\/(\d{1,15})(\/[A-Za-z0-9-]*)?$/.exec(url)
        ok = !!m && m[1] === ESPN_PATH[leagueKey] && m[2] === eventId
      } else if (l.type === 'statbroadcast') {     // college games only; same rule as the generator (an exact page, not the site root)
        ok = SB_LEAGUES.indexOf(leagueKey) >= 0 && typeof l.url === 'string' && l.url === url && SB_URL.test(url)
      }
      if (ok && !out.some(function (x) { return x.type === l.type })) out.push({ type: l.type, label: LINK_LABEL[l.type], url: url })
    })
    return out.sort(function (a, b) { return LINK_ORDER.indexOf(a.type) - LINK_ORDER.indexOf(b.type) })   // ESPN first
  }
  var SB_LEAGUES = ['ncaaf', 'ncaab'], LINK_ORDER = ['espn', 'statbroadcast']
  // ---------------------------------------------------------------- official NHL.com Gamecenter (stored by the Events workflow)
  // Re-checked here: NHL events only; a 10-digit NHL game id; the URL is exactly this game's Gamecenter path on
  // www.nhl.com (teams, date and id agree with the stored identity), and the stored teams are this event's teams.
  var NHL_GAME_ID = /^20\d{2}0[1-4]\d{4}$/
  var NHL_URL = /^https:\/\/www\.nhl\.com\/gamecenter\/([a-z]{3})-vs-([a-z]{3})\/(\d{4})\/(\d{2})\/(\d{2})\/(\d{10})$/
  function safeNhl(raw, e, home, away) {
    var n = e.leagueKey === 'nhl' && raw && typeof raw === 'object' && raw.nhl && typeof raw.nhl === 'object' ? raw.nhl : null
    if (!n || typeof n.url !== 'string' || !NHL_GAME_ID.test(str(n.gameId, 12))) return null
    var m = NHL_URL.exec(n.url), d = str(n.date, 10), a = str(n.away, 3), h = str(n.home, 3)
    if (!m || !/^[A-Z]{3}$/.test(a) || !/^[A-Z]{3}$/.test(h) || a === h) return null
    if (m[1] !== a.toLowerCase() || m[2] !== h.toLowerCase() || m[3] + '-' + m[4] + '-' + m[5] !== d || m[6] !== n.gameId) return null
    if (away.rosterCode !== a || home.rosterCode !== h) return null          // the stored game is this event's matchup
    return { gameId: n.gameId, url: n.url }
  }
  // https; statbroadcast.com or one subdomain label (no userinfo, port or look-alike host); a path beyond "/"
  var SB_URL = /^https:\/\/([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)?statbroadcast\.com\/[^\s"'<>\\`\x00-\x1f\x7f]+$/
  /** A stored event, checked field by field; null if it cannot be shown safely (one bad event never breaks the page). */
  function validate(e) {
    if (!e || typeof e !== 'object') return null
    var id = str(e.eventId, 20), ms = Date.parse(e.startTimeUTC)
    if (!EVENT_ID.test(id) || isNaN(ms) || !LEAGUE_API[e.leagueKey]) return null
    var home = team(e.homeTeam), away = team(e.awayTeam), st = e.status || {}
    if (!home || !away || ['pre', 'in', 'post'].indexOf(st.state) < 0) return null
    var gs = e.gameState || {}, sc = e.score || {}
    return {
      eventId: id, leagueKey: e.leagueKey, league: str(e.league, 10), sport: str(e.sport, 20), startMs: ms, espnDate: /^\d{8}$/.test(e.espnDate) ? e.espnDate : '',
      home: home, away: away, venue: str(e.venue, 100), neutralSite: e.neutralSite === true,
      state: st.state, detail: str(st.detail, 60), completed: st.completed === true, postponed: st.postponed === true, cancelled: st.cancelled === true, delayed: st.delayed === true,
      score: { home: num(sc.home), away: num(sc.away) },
      period: num(gs.period), clock: gs.clock ? str(gs.clock, 10) : null, display: gs.display ? str(gs.display, 60) : null,
      links: safeLinks(e.externalLinks, e.leagueKey, id),
      nhl: safeNhl(e.officialLinks, e, home, away),
      live: null     // set by the live overlay: { at: ms }
    }
  }
  /** The schedule's StatBroadcast university shortcuts, re-checked: {ESPN team id: url} (anything bad dropped). */
  function safeSchoolMap(raw) {
    var safe = Object.create(null)
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) Object.keys(raw).forEach(function (id) {
      var url = raw[id]
      if (/^[1-9]\d{0,9}$/.test(id) && typeof url === 'string' && url.length <= 300 && SB_URL.test(url)) safe[id] = url
    })
    return safe
  }
  /** University shortcuts for one game: NCAAF / NCAAB only, and only when there is no exact StatBroadcast game link.
   *  Away then home (the row's order), matched by the ESPN team id (shared by a university's football and basketball
   *  teams), never by name; the same URL appears once. */
  function schoolLinks(ev, schools) {
    if (SB_LEAGUES.indexOf(ev.leagueKey) < 0 || ev.links.some(function (l) { return l.type === 'statbroadcast' })) return []
    var map = schools || {}, out = []
    ;[['away', ev.away], ['home', ev.home]].forEach(function (p) {
      var t = p[1], url = /^[1-9]\d{0,9}$/.test(t.id) && Object.prototype.hasOwnProperty.call(map, t.id) ? map[t.id] : null, name = t.shortName || t.name
      if (url && !out.some(function (x) { return x.url === url }))
        out.push({ type: 'statbroadcast-school', label: 'StatBroadcast — ' + name, team: name, side: p[0], url: url })
    })
    return out
  }
  /** Each side's verified university page from the map, or null (college games only). */
  function mappedSides(ev, schools) {
    var map = schools || {}, at = function (t) { return /^[1-9]\d{0,9}$/.test(t.id) && Object.prototype.hasOwnProperty.call(map, t.id) ? map[t.id] : null }
    return SB_LEAGUES.indexOf(ev.leagueKey) < 0 ? { away: null, home: null } : { away: at(ev.away), home: at(ev.home) }
  }
  /** The compact row's quick links. Live, upcoming and finished NCAAF / NCAAB games: an SB link only for a team whose
   *  university has a verified direct StatBroadcast page (never a generic page), plus the ESPN game page. An exact
   *  StatBroadcast game link replaces both SB links. Postponed / cancelled games and other leagues: ESPN only.
   *  away / home: { url } or null. */
  function quickLinks(ev) {
    var find = function (type) { var l = ev.links.filter(function (x) { return x.type === type })[0]; return l ? l.url : null }
    var sec = section(ev), active = sec === 'live' || sec === 'upcoming' || sec === 'finished', out = { away: null, home: null, exact: null, espn: find('espn') }
    if (!active || SB_LEAGUES.indexOf(ev.leagueKey) < 0) return out
    out.exact = find('statbroadcast')
    if (out.exact) return out
    var m = ev.sbSides || {}
    ;['away', 'home'].forEach(function (s) { if (m[s]) out[s] = { url: m[s] } })
    return out
  }
  // ---------------------------------------------------------------- NBA official postgame Game Books (read-only here)
  var NBA_GAME_ID = /^00\d{8}$/
  var NBA_PAGE = /^https:\/\/www\.nba\.com\/game\/(00\d{8})$/
  var GAMEBOOK = /^https:\/\/statsdmz\.nba\.com\/pdfs\/(\d{8})\/\1_([A-Z]{3})([A-Z]{3})_book\.pdf$/
  var REPORT_STATUS = ['not_applicable', 'waiting', 'pending', 'available', 'error']
  /** One stored report, re-checked for this event (null if it is not safe to show). The Game Book is kept only when
   *  its URL is the statsdmz path of this report's own date and teams; otherwise the report shows as pending. */
  // timing + audit history as stored by the backend (scripts/postgame_audit.py): real ISO times only, known events only
  var HIST_EVENTS = ['final_detected', 'identity_confirmed', 'waiting', 'pending', 'available', 'error', 'not_matched']
  function isoMs(v) { if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(v)) return null; var t = Date.parse(v); return isNaN(t) ? null : t }
  function timing(raw) {
    var h = (Array.isArray(raw.history) ? raw.history : []).slice(-12).filter(function (x) { return x && HIST_EVENTS.indexOf(x.event) >= 0 && isoMs(x.at) !== null })
      .map(function (x) { return { ms: isoMs(x.at), event: x.event } })
    return { finalMs: isoMs(raw.finalDetectedAt), lookupMs: isoMs(raw.firstLookupAt), resolvedMs: isoMs(raw.resolvedAt), fileMs: isoMs(raw.gameBookLastModified), history: h }
  }
  function safeReport(raw, eventId) {
    if (!raw || typeof raw !== 'object' || raw.eventId !== eventId) return null
    return nbaCore(raw)
  }
  /** An NBA report's official identity and links, re-checked (no event-id check: also used for official-only reports). */
  function nbaCore(raw) {
    if (!raw || typeof raw !== 'object' || raw.league !== 'NBA') return null
    var gid = str(raw.nbaGameId, 12), page = typeof raw.officialGameUrl === 'string' ? raw.officialGameUrl : '', m = NBA_PAGE.exec(page)
    if (!NBA_GAME_ID.test(gid) || !m || m[1] !== gid) return null
    var status = REPORT_STATUS.indexOf(raw.status) >= 0 ? raw.status : 'waiting', book = null
    if (status === 'available') {
      var g = GAMEBOOK.exec(typeof raw.gameBookUrl === 'string' ? raw.gameBookUrl : '')
      if (g && g[1] === str(raw.date, 10).replace(/-/g, '') && g[2] === raw.away && g[3] === raw.home) book = raw.gameBookUrl
      else status = 'pending'
    }
    var checked = Date.parse(raw.lastCheckedAt)
    return { gameId: gid, page: page, status: status, book: book, checkedMs: isNaN(checked) ? null : checked, timing: timing(raw), site: 'NBA.com' }
  }
  // NFL (keys "nfl:<event id>"): the Game Center is www.nfl.com/games/<slug>; the Game Book is on static.www.nfl.com
  // and its file name is the game's own official UUID - a link for any other UUID is never shown.
  var NFL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
  var NFL_PAGE = /^https:\/\/www\.nfl\.com\/games\/[a-z0-9]+-at-[a-z0-9]+-\d{4}-(pre|reg|post)-\d{1,2}$/
  var NFL_BOOK = /^https:\/\/static\.www\.nfl\.com\/image\/upload\/v\d{1,12}\/gamecenter\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.pdf$/
  function safeNflReport(raw, eventId) {
    if (!raw || typeof raw !== 'object' || raw.eventId !== eventId) return null
    return nflCore(raw)
  }
  function nflCore(raw) {
    if (!raw || typeof raw !== 'object' || raw.league !== 'NFL' || raw.status === 'not_matched') return null
    var gid = str(raw.nflGameId, 40), page = typeof raw.gameCenterUrl === 'string' ? raw.gameCenterUrl : ''
    if (!NFL_UUID.test(gid) || !NFL_PAGE.test(page)) return null
    var status = REPORT_STATUS.indexOf(raw.status) >= 0 ? raw.status : 'waiting', book = null
    if (status === 'available') {
      var g = NFL_BOOK.exec(typeof raw.gameBookUrl === 'string' ? raw.gameBookUrl : '')
      if (g && g[1] === gid) book = raw.gameBookUrl
      else status = 'pending'
    }
    var checked = Date.parse(raw.lastCheckedAt)
    return { gameId: gid, page: page, status: status, book: book, checkedMs: isNaN(checked) ? null : checked, timing: timing(raw), site: 'NFL.com' }
  }
  var POSTGAME_LEAGUES = ['nba', 'nfl']
  /** What a row shows for its official postgame report, or null (not NBA / NFL, not Final, or no reports file loaded):
   *  { state: waiting | pending | available | error | unmatched, page, book, league }. unmatched = no official game is
   *  known for this Final: no NBA.com / NFL.com page and nothing to watch. A Final game stays Final whatever this says. */
  function postgame(ev) {
    if (!ev || POSTGAME_LEAGUES.indexOf(ev.leagueKey) < 0 || section(ev) !== 'finished') return null
    if (!ev.report) return ev.reportsLoaded ? { state: 'unmatched', page: null, book: null, checkedMs: null, league: ev.leagueKey } : null
    var r = ev.report
    if (r.book) return { state: 'available', page: r.page, book: r.book, checkedMs: r.checkedMs, league: ev.leagueKey }
    return { state: r.status === 'error' ? 'error' : r.status === 'pending' ? 'pending' : 'waiting', page: r.page, book: null, checkedMs: r.checkedMs, league: ev.leagueKey }
  }
  /** "Postgame reports: ready / total" over the visible rows: NBA and NFL Finals only; null when there are none. */
  function postgameSummary(rows) {
    var finals = rows.filter(function (ev) { return POSTGAME_LEAGUES.indexOf(ev.leagueKey) >= 0 && section(ev) === 'finished' })
    if (!finals.length) return null
    var p = finals.map(postgame)
    return { total: finals.length, ready: p.filter(function (x) { return x && x.state === 'available' }).length, unmatched: p.filter(function (x) { return !x || x.state === 'unmatched' }).length }
  }

  // ---------------------------------------------------------------- Postgame Control Center (read-only, from the stored reports)
  var PG_STATES = ['error', 'not_matched', 'pending', 'ready']          // attention-first order
  var PG_DAYS = 30
  /** Every Final NBA / NFL report the backend knows in the rolling window (today + the previous 30 days, US Eastern
   *  dates), plus Finals of our schedule that have no report at all (not matched). One item per game:
   *  { key, league, state: ready | pending | not_matched | error, date, away, home, eventId, page, book, timing }.
   *  Links are re-checked exactly as on the rows; a report that claims a Game Book with a bad link is "pending". */
  function reportList(reportsDoc, events, nowMs) {
    var reports = reportsDoc && reportsDoc.reports && typeof reportsDoc.reports === 'object' && !Array.isArray(reportsDoc.reports) ? reportsDoc.reports : null
    if (!reports) return []
    var cutoff = addDays(dayKey(nowMs, -300), -PG_DAYS), out = [], seen = {}
    var byId = {}; (events || []).forEach(function (ev) { byId[ev.leagueKey + ':' + ev.eventId] = ev })
    Object.keys(reports).forEach(function (key) {
      var raw = reports[key]; if (!raw || typeof raw !== 'object') return
      var league = raw.league === 'NBA' ? 'nba' : raw.league === 'NFL' ? 'nfl' : null
      if (!league || raw.status === 'not_applicable' || ['waiting', 'pending', 'available', 'error', 'unmatched', 'not_matched'].indexOf(raw.status) < 0) return
      if (league === 'nfl' ? key.indexOf('nfl:') !== 0 : key.indexOf('nfl:') === 0) return
      var date = /^\d{4}-\d{2}-\d{2}$/.test(raw.date) ? raw.date : null
      if (!date || date < cutoff) return
      var eid = typeof raw.eventId === 'string' && EVENT_ID.test(raw.eventId) ? raw.eventId : null
      var core = raw.status === 'unmatched' || raw.status === 'not_matched' ? null : league === 'nba' ? nbaCore(raw) : nflCore(raw)
      var state = !core ? 'not_matched' : core.book ? 'ready' : core.status === 'error' ? 'error' : 'pending'
      var ev = eid ? byId[league + ':' + eid] : null
      var tc = function (v) { return /^[A-Z]{2,4}$/.test(v) ? v : '' }
      out.push({ key: key, league: league, state: state, date: date, eventId: eid, away: ev ? ev.away.name : tc(raw.away), home: ev ? ev.home.name : tc(raw.home),
                 page: core ? core.page : null, book: core ? core.book : null, gameId: core ? core.gameId : null, timing: core ? core.timing : timing(raw) })
      if (eid) seen[league + ':' + eid] = true
    })
    ;(events || []).forEach(function (ev) {                          // Finals with no report at all
      if (POSTGAME_LEAGUES.indexOf(ev.leagueKey) < 0 || section(ev) !== 'finished' || seen[ev.leagueKey + ':' + ev.eventId]) return
      var date = dayKey(ev.startMs, -300); if (date < cutoff) return
      out.push({ key: ev.leagueKey + ':' + ev.eventId, league: ev.leagueKey, state: 'not_matched', date: date, eventId: ev.eventId, away: ev.away.name, home: ev.home.name, page: null, book: null, gameId: null, timing: timing({}) })
    })
    return orderReports(out)
  }
  /** Attention first: error, not matched, pending - oldest first; then ready, newest first. */
  function orderReports(items) {
    return items.slice().sort(function (a, b) {
      var r = PG_STATES.indexOf(a.state) - PG_STATES.indexOf(b.state); if (r) return r
      if (a.state === 'ready') return a.date < b.date ? 1 : a.date > b.date ? -1 : (a.key < b.key ? -1 : 1)
      return a.date < b.date ? -1 : a.date > b.date ? 1 : (a.key < b.key ? -1 : 1)
    })
  }
  /** { leagues: { nba: {total, ready, pending, not_matched, error}, nfl: ... }, all: {...}, attention } - leagues without Finals omitted. */
  function reportCounts(items) {
    var z = function () { return { total: 0, ready: 0, pending: 0, not_matched: 0, error: 0 } }, leagues = {}, all = z()
    items.forEach(function (it) { var l = leagues[it.league] || (leagues[it.league] = z()); l.total++; l[it.state]++; all.total++; all[it.state]++ })
    return { leagues: leagues, all: all, attention: all.total - all.ready }
  }
  function filterReports(items, f) {
    return items.filter(function (it) {
      if (f.league && it.league !== f.league) return false
      if (f.state === 'attention') return it.state !== 'ready'
      if (f.state && f.state !== 'all') return it.state === f.state
      return true
    })
  }
  /** Real publication delays only: reports whose Final was observed (finalDetectedAt) and later verified. */
  function delayStats(items) {
    var d = items.map(function (it) { var t = it.timing || {}; return t.finalMs !== null && t.resolvedMs !== null && t.resolvedMs >= t.finalMs ? t.resolvedMs - t.finalMs : null })
      .filter(function (x) { return x !== null })
    return d.length ? { n: d.length, avgMs: Math.round(d.reduce(function (a, b) { return a + b }, 0) / d.length) } : null
  }
  function readyToday(items, nowMs, offsetMin) {
    var today = dayKey(nowMs, offsetMin)
    return items.filter(function (it) { return it.state === 'ready' && it.timing && it.timing.resolvedMs !== null && dayKey(it.timing.resolvedMs, offsetMin) === today }).length
  }
  function durationLabel(ms) {
    if (ms === null || ms === undefined || ms < 0) return null
    var s = Math.round(ms / 1000), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60
    return h ? h + 'h ' + m + 'm' : m ? m + 'm' + (x ? ' ' + x + 's' : '') : x + 's'
  }

  function load(doc, reportsDoc) {
    var out = [], bad = 0, seen = {}
    var reports = reportsDoc && reportsDoc.reports && typeof reportsDoc.reports === 'object' && !Array.isArray(reportsDoc.reports) ? reportsDoc.reports : {}
    var list = doc && Array.isArray(doc.events) ? doc.events : []
    var schools = safeSchoolMap(doc && doc.statbroadcastSchools)
    for (var i = 0; i < list.length; i++) {
      var ev = validate(list[i])
      if (!ev) { bad++; continue }
      if (seen[ev.eventId]) continue           // event id is the identity: never two rows for one game
      ev.schoolLinks = schoolLinks(ev, schools)
      ev.sbSides = mappedSides(ev, schools)
      ev.report = ev.leagueKey === 'nba' && Object.prototype.hasOwnProperty.call(reports, ev.eventId) ? safeReport(reports[ev.eventId], ev.eventId)
        : ev.leagueKey === 'nfl' && Object.prototype.hasOwnProperty.call(reports, 'nfl:' + ev.eventId) ? safeNflReport(reports['nfl:' + ev.eventId], ev.eventId) : null
      ev.reportsLoaded = !!(reportsDoc && reportsDoc.reports)        // the reports file was read: no entry means "not matched"
      seen[ev.eventId] = true; out.push(ev)
    }
    return { events: out, skipped: bad }
  }

  // ---------------------------------------------------------------- days and times in the chosen zone
  function pad(n) { return (n < 10 ? '0' : '') + n }
  function shifted(ms, offsetMin) { return new Date(ms + offsetMin * 60000) }
  /** "YYYY-MM-DD" of instant `ms` in a fixed-offset zone. */
  function dayKey(ms, offsetMin) { var d = shifted(ms, offsetMin); return d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate()) }
  function timeLabel(ms, offsetMin) { var d = shifted(ms, offsetMin); return pad(d.getUTCHours()) + ':' + pad(d.getUTCMinutes()) }
  function addDays(key, n) { var p = key.split('-'); var d = new Date(Date.UTC(+p[0], +p[1] - 1, +p[2]) + n * DAY); return d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate()) }
  var WD = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'], MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
  function dayParts(key) { var p = key.split('-'); var d = new Date(Date.UTC(+p[0], +p[1] - 1, +p[2])); return { weekday: WD[d.getUTCDay()], day: d.getUTCDate(), month: MON[d.getUTCMonth()] } }
  /** The 9 days the page offers: yesterday .. today+7, in the chosen zone. */
  function dayList(nowMs, offsetMin) { var t = dayKey(nowMs, offsetMin), out = []; for (var i = -1; i <= 7; i++) out.push(addDays(t, i)); return out }

  // ---------------------------------------------------------------- classification, filters, order
  /** live | upcoming | finished | off (postponed / cancelled) */
  function section(ev) {
    if (ev.postponed || ev.cancelled) return 'off'
    if (ev.state === 'in') return 'live'
    if (ev.state === 'post') return 'finished'
    return 'upcoming'
  }
  var SECTION_ORDER = ['live', 'upcoming', 'finished', 'off']
  function byTime(a, b) { return a.startMs - b.startMs || (a.league < b.league ? -1 : a.league > b.league ? 1 : 0) || (a.eventId < b.eventId ? -1 : a.eventId > b.eventId ? 1 : 0) }
  function sportOfLeague(groups, key) { for (var i = 0; i < groups.length; i++) for (var j = 0; j < groups[i].leagues.length; j++) if (groups[i].leagues[j].key === key) return groups[i].id; return null }
  /**
   * Rows for the current view.
   * f = { day, offset, sport ('all' | group id), league ('all' | league key), mode ('all' | 'live' | 'pinned'), pins: {id:true}, groups }
   * 'all' mode: the selected day only. 'live' / 'pinned' modes: every loaded day (few rows), grouped by day.
   */
  function select(events, f) {
    var out = []
    for (var i = 0; i < events.length; i++) {
      var ev = events[i]
      if (f.league !== 'all' && ev.leagueKey !== f.league) continue
      if (f.sport !== 'all' && sportOfLeague(f.groups, ev.leagueKey) !== f.sport) continue
      if (f.mode === 'live' && section(ev) !== 'live') continue
      if (f.mode === 'pinned' && !f.pins[ev.eventId]) continue
      if (f.mode === 'all' && dayKey(ev.startMs, f.offset) !== f.day) continue
      out.push(ev)
    }
    return out.sort(byTime)
  }
  /** [{section, events}] in the order LIVE, UPCOMING, FINISHED, POSTPONED/CANCELLED; chronological inside. */
  function sections(rows) {
    var buckets = { live: [], upcoming: [], finished: [], off: [] }
    rows.forEach(function (ev) { buckets[section(ev)].push(ev) })
    return SECTION_ORDER.filter(function (s) { return buckets[s].length }).map(function (s) { return { section: s, events: buckets[s] } })
  }
  function countsByDay(events, f, days) {
    var c = {}; days.forEach(function (d) { c[d] = 0 })
    var g = { day: null, offset: f.offset, sport: f.sport, league: f.league, mode: 'any', pins: f.pins, groups: f.groups }
    for (var i = 0; i < events.length; i++) {
      var ev = events[i], k = dayKey(ev.startMs, f.offset)
      if (!(k in c)) continue
      if (f.league !== 'all' && ev.leagueKey !== f.league) continue
      if (f.sport !== 'all' && sportOfLeague(f.groups, ev.leagueKey) !== f.sport) continue
      c[k]++
    }
    return c
  }

  // ---------------------------------------------------------------- pins (localStorage, ids only)
  /** {eventId: pinnedAtMs}. Corrupted or foreign values recover to {} (never throws). */
  function readPins(storage) {
    try {
      var raw = storage.getItem(PIN_KEY)
      if (!raw) return {}
      var v = JSON.parse(raw), out = {}
      if (!v || typeof v !== 'object' || Array.isArray(v)) return {}
      Object.keys(v).forEach(function (k) { if (EVENT_ID.test(k) && typeof v[k] === 'number' && isFinite(v[k])) out[k] = v[k] })
      return out
    } catch (e) { return {} }
  }
  function writePins(storage, pins) { try { storage.setItem(PIN_KEY, JSON.stringify(pins)); return true } catch (e) { return false } }
  function togglePin(pins, id, nowMs) { var p = Object.assign({}, pins); if (p[id]) delete p[id]; else p[id] = nowMs; return p }
  /** Drop pins that are no longer in the loaded schedule AND were pinned more than 21 days ago (a finished pinned game stays pinned). */
  function prunePins(pins, events, nowMs) {
    var present = {}; events.forEach(function (e) { present[e.eventId] = true })
    var out = {}; Object.keys(pins).forEach(function (k) { if (present[k] || nowMs - pins[k] < 21 * DAY) out[k] = pins[k] })
    return out
  }

  // ---------------------------------------------------------------- live overlay
  function scoreboardUrl(leagueKey, espnDate) { var a = LEAGUE_API[leagueKey]; return SITE + '/' + a.path + '/scoreboard?dates=' + espnDate + a.params }
  /** Live fields of one raw ESPN scoreboard event, validated; null if unusable. */
  function liveFields(raw) {
    if (!raw || typeof raw !== 'object' || !EVENT_ID.test(str(raw.id, 20))) return null
    var comp = (raw.competitions || [])[0] || {}, cs = comp.competitors || []
    var st = raw.status || comp.status || {}, typ = st.type || {}
    if (['pre', 'in', 'post'].indexOf(typ.state) < 0) return null
    var sides = {}; cs.forEach(function (c) { if (c && (c.homeAway === 'home' || c.homeAway === 'away')) sides[c.homeAway] = c })
    if (cs.length !== 2 || !sides.home || !sides.away) return null                  // home/away only from ESPN's flags
    var name = str(typ.name, 40).toUpperCase()
    function sc(c) { if (typ.state === 'pre') return null; var n = parseFloat(c.score && typeof c.score === 'object' ? c.score.value : c.score); return isFinite(n) && n >= 0 && n < 1000 ? Math.round(n) : null }
    return {
      id: str(raw.id, 20), state: typ.state, detail: str(typ.shortDetail || typ.detail, 60),
      postponed: name.indexOf('POSTPONED') >= 0, cancelled: name.indexOf('CANCEL') >= 0, delayed: name.indexOf('DELAY') >= 0 || name.indexOf('RAIN') >= 0,
      completed: typ.completed === true, homeId: str((sides.home.team || {}).id, 12), awayId: str((sides.away.team || {}).id, 12),
      score: { home: sc(sides.home), away: sc(sides.away) },
      period: typeof st.period === 'number' && st.period >= 0 && st.period < 50 ? st.period : null,
      clock: typ.state === 'in' ? str(st.displayClock, 10) || null : null
    }
  }
  /**
   * Overlay live values onto a stored event (matched by event id). Stable fields (teams, start, venue) are
   * kept. A live answer that names other teams for this id is ignored. Returns true if anything changed.
   */
  function merge(ev, live, atMs) {
    if (!live || live.id !== ev.eventId) return false
    if ((ev.home.id && live.homeId && ev.home.id !== live.homeId) || (ev.away.id && live.awayId && ev.away.id !== live.awayId)) return false
    var before = JSON.stringify([ev.state, ev.detail, ev.score, ev.period, ev.clock, ev.postponed, ev.cancelled, ev.delayed])
    if (ev.state === 'in' && live.state === 'post') ev.finalAt = atMs          // seen going Final by this page (Recent finals)
    ev.state = live.state; ev.detail = live.detail || ev.detail; ev.completed = live.completed
    ev.postponed = live.postponed; ev.cancelled = live.cancelled; ev.delayed = live.delayed
    // a missing score in the live answer never blanks a score we already show
    ev.score = { home: live.score.home !== null ? live.score.home : ev.score.home, away: live.score.away !== null ? live.score.away : ev.score.away }
    ev.period = live.period !== null ? live.period : ev.period
    ev.clock = live.clock; ev.display = live.detail || ev.display
    ev.live = { at: atMs }
    return JSON.stringify([ev.state, ev.detail, ev.score, ev.period, ev.clock, ev.postponed, ev.cancelled, ev.delayed]) !== before
  }
  /** Is this game live now or about to start (so its league scoreboard is worth asking)? */
  function relevant(ev, nowMs) {
    if (ev.postponed || ev.cancelled) return false
    if (ev.state === 'in') return true
    if (ev.state === 'pre') return ev.startMs <= nowMs + POLL.soonMs && ev.startMs >= nowMs - POLL.lateMs
    return false
  }
  /** { leagueKey: [espnDate, ...] } to request, and the interval to use. One request per league per ESPN date. */
  function plan(events, nowMs, pins) {
    var leagues = {}, anyPinnedLive = false, count = 0
    events.forEach(function (ev) {
      if (!relevant(ev, nowMs) || !ev.espnDate) return
      var l = leagues[ev.leagueKey] || (leagues[ev.leagueKey] = [])
      if (l.indexOf(ev.espnDate) < 0) l.push(ev.espnDate)
      if (pins && pins[ev.eventId] && ev.state === 'in') anyPinnedLive = true
      count++
    })
    Object.keys(leagues).forEach(function (k) { leagues[k].sort() })
    var any = Object.keys(leagues).length > 0
    return { leagues: leagues, relevantGames: count, intervalMs: !any ? null : anyPinnedLive ? POLL.pinnedLiveMs : POLL.liveMs }
  }

  /**
   * One polling controller for the page (no timer per game).
   * deps: { now(), fetchJson(url) -> Promise, setTimer(fn, ms) -> handle, clearTimer(handle), hidden() -> bool,
   *         events() -> current events, pins() -> pins, onUpdate(info) }
   */
  function Poller(deps) {
    this.d = deps; this.timer = null; this.running = false; this.inFlight = false
    this.leagueState = {}          // key -> { lastOk, lastError, failures }
    this.requests = 0
  }
  Poller.prototype.start = function () { this.running = true; this.schedule(0) }
  Poller.prototype.stop = function () { this.running = false; if (this.timer !== null) this.d.clearTimer(this.timer); this.timer = null }
  Poller.prototype.schedule = function (ms) {
    var self = this
    if (this.timer !== null) this.d.clearTimer(this.timer)
    this.timer = this.d.setTimer(function () { self.timer = null; self.tick() }, ms)
  }
  /** Visible again: refresh live leagues at once. */
  Poller.prototype.wake = function () { if (this.running) this.schedule(0) }
  Poller.prototype.tick = function () {
    var self = this
    if (!this.running) return Promise.resolve()
    var now = this.d.now(), p = plan(this.d.events(), now, this.d.pins())
    if (!p.intervalMs) { this.d.onUpdate({ plan: p, changed: 0 }); this.schedule(POLL.idleCheckMs); return Promise.resolve() }
    if (this.d.hidden()) {                          // hidden tab: no rapid polling
      var lastAny = Math.max.apply(null, [0].concat(Object.keys(this.leagueState).map(function (k) { return self.leagueState[k].lastOk || 0 })))
      if (now - lastAny < POLL.hiddenMs) { this.schedule(POLL.hiddenMs); return Promise.resolve() }
    }
    if (this.inFlight) { this.schedule(p.intervalMs); return Promise.resolve() }
    this.inFlight = true
    var jobs = []
    Object.keys(p.leagues).forEach(function (key) {
      p.leagues[key].forEach(function (date) {
        self.requests++
        jobs.push(self.d.fetchJson(scoreboardUrl(key, date)).then(function (data) {
          var byId = {}, list = data && Array.isArray(data.events) ? data.events : null
          if (!list) throw new Error('no events list')
          list.forEach(function (raw) { var l = liveFields(raw); if (l) byId[l.id] = l })
          var at = self.d.now(), changed = 0
          self.d.events().forEach(function (ev) { if (ev.leagueKey === key && byId[ev.eventId] && merge(ev, byId[ev.eventId], at)) changed++ })
          var s = self.leagueState[key] || (self.leagueState[key] = {}); s.lastOk = at; s.lastError = null; s.failures = 0
          return changed
        }).catch(function (err) {
          var s = self.leagueState[key] || (self.leagueState[key] = {}); s.lastError = String(err && err.message || err).slice(0, 120); s.failures = (s.failures || 0) + 1
          return 0                                   // keep every value already shown
        }))
      })
    })
    return Promise.all(jobs).then(function (changes) {
      self.inFlight = false
      var changed = changes.reduce(function (a, b) { return a + b }, 0)
      self.d.onUpdate({ plan: plan(self.d.events(), self.d.now(), self.d.pins()), changed: changed })
      var next = plan(self.d.events(), self.d.now(), self.d.pins())
      self.schedule(next.intervalMs || POLL.idleCheckMs)
    })
  }
  /** Leagues polled now whose last good answer is older than staleAfterMs (or never came). */
  Poller.prototype.stale = function (nowMs, p) {
    var self = this
    return Object.keys(p.leagues).filter(function (k) { var s = self.leagueState[k]; return s && s.failures > 0 && (!s.lastOk || nowMs - s.lastOk > POLL.staleAfterMs) })
  }

  // ---------------------------------------------------------------- game details (from data already on the page)
  var PERIOD = { nfl: 'Quarter', ncaaf: 'Quarter', nba: 'Quarter', wnba: 'Quarter', ncaab: 'Half', nhl: 'Period', mlb: 'Inning' }
  var REGULATION = { nfl: 4, ncaaf: 4, nba: 4, wnba: 4, ncaab: 2, nhl: 3, mlb: 9 }
  function ordinal(n) { var s = ['th', 'st', 'nd', 'rd'], v = n % 100; return n + (s[(v - 20) % 10] || s[v] || s[0]) }
  /** "Quarter 3", "2nd half", "Overtime 1", "Top 5th" (baseball: top/bottom only when ESPN's status text says so). */
  function periodLabel(ev) {
    if (ev.state === 'pre' || ev.period === null || ev.period === 0) return null
    var p = ev.period, k = ev.leagueKey
    if (k === 'mlb') {
      var m = /^(Top|Bot|Bottom|Mid|Middle|End)\b/i.exec(ev.detail || '')
      var half = m ? ({ top: 'Top', bot: 'Bottom', bottom: 'Bottom', mid: 'Middle', middle: 'Middle', end: 'End' })[m[1].toLowerCase()] : null
      return (half ? half + ' of the ' : 'Inning: ') + ordinal(p) + (p > REGULATION.mlb ? ' (extra innings)' : '')
    }
    if (p > REGULATION[k]) return 'Overtime' + (p - REGULATION[k] > 1 ? ' ' + (p - REGULATION[k]) : '')
    return k === 'ncaab' ? ordinal(p) + ' half' : PERIOD[k] + ' ' + p
  }
  function stateLabel(ev) {
    if (ev.cancelled) return 'Cancelled'; if (ev.postponed) return 'Postponed'
    if (ev.state === 'in') return 'Live'; if (ev.state === 'post') return 'Final'
    return ev.delayed ? 'Delayed' : 'Scheduled'
  }
  function stamp(ms, off) {
    var d = shifted(ms, off), p = dayParts(dayKey(ms, off))
    return p.weekday + ' ' + p.day + ' ' + p.month + ' ' + d.getUTCFullYear() + ', ' + pad(d.getUTCHours()) + ':' + pad(d.getUTCMinutes())
  }
  /**
   * [label, value] rows for the detail panel. Only fields the stored event / live overlay actually have; a
   * missing value says so instead of being guessed. ctx = { offset, zone, scheduleAt (ISO), pinned }
   */
  function details(ev, ctx) {
    var NA = 'Not provided by the scoreboard', live = ev.state === 'in', played = ev.state === 'in' || ev.state === 'post'
    var rows = [
      ['League', ev.league],
      ['Status', stateLabel(ev) + (ev.detail && ev.state !== 'pre' && ev.detail.toLowerCase() !== stateLabel(ev).toLowerCase() ? ' · ' + ev.detail : '')],   // never "Final · Final"
      [PERIOD[ev.leagueKey] || 'Period', periodLabel(ev) || (played ? NA : 'Not started')],
      ['Clock', live ? (ev.clock || NA) : played ? 'Game over' : 'Not started'],
      ['Score', played ? ev.away.name + ' ' + (ev.score.away === null ? '–' : ev.score.away) + ', ' + ev.home.name + ' ' + (ev.score.home === null ? '–' : ev.score.home) : 'No score yet'],
      ['Away team', ev.away.name],
      ['Home team', ev.home.name + (ev.neutralSite ? ' (listed home; neutral site)' : '')],
      ['Venue', (ev.venue || NA) + (ev.neutralSite ? ' · neutral site' : '')],
      ['Scheduled start', stamp(ev.startMs, ctx.offset) + ' ' + ctx.zone + ' (' + (ctx.zone === 'GMT' ? stamp(ev.startMs, -300) + ' EST' : stamp(ev.startMs, 0) + ' GMT') + ')'],
      ['Data', ev.live ? 'Live scoreboard, refreshed ' + timeLabel(ev.live.at, ctx.offset) + ' ' + ctx.zone : 'Schedule' + (ctx.scheduleAt ? ' (updated ' + stamp(Date.parse(ctx.scheduleAt), ctx.offset) + ' ' + ctx.zone + ')' : '')],
      ['My Games', ctx.pinned ? 'Pinned ★' : 'Not pinned'],
      ['ESPN event', ev.eventId]
    ]
    return rows
  }

  // ---------------------------------------------------------------- live monitor (derived from the same event objects; no new data)
  var VIEW_KEY = 'roster-monitor-games-view', DENSITY_KEY = 'roster-monitor-games-density'
  var VIEWS = ['schedule', 'monitor'], DENSITIES = ['comfortable', 'compact']
  var MONITOR = {
    soonMs: 60 * 60000,           // Starting soon: within the next hour
    overdueMs: 15 * 60000,        // a "pre" game up to 15 minutes past its start still counts as starting (< 15 min)
    recentFinalMs: 2 * 3600000,   // Recent finals: seen going Final by this page within 2 hours, or ...
    recentStartMs: 5 * 3600000,   // ... (no end time in the feed) Final and started within the last 5 hours
    maxFinals: 6, groupAt: 6,     // Live now is grouped by league from 6 live games in 2+ leagues
    flashMs: 1600, badgeMs: 6000  // row highlight / change badge after a real change
  }
  var LEAGUE_ORDER = Object.keys(LEAGUE_API)
  var MLB_HALF = { top: 'Top', bot: 'Bottom', bottom: 'Bottom', mid: 'Middle', middle: 'Middle', end: 'End' }
  /** Compact live status from fields the feed actually has: "2nd · 8:42", "Q3 · 4:18", "Top 6th", "Halftime";
   *  ESPN's own status text when there is no period; "Live" when nothing else is known. null for games not live. */
  function liveStatus(ev) {
    if (ev.state !== 'in') return null
    var p = ev.period, k = ev.leagueKey, d = ev.detail || '', clock = ev.clock && /\d/.test(ev.clock) ? ev.clock : null
    if (/^half/i.test(d)) return 'Halftime'
    if (k === 'mlb') {
      var m = /^(Top|Bot|Bottom|Mid|Middle|End)\b/i.exec(d)
      return p ? (m ? MLB_HALF[m[1].toLowerCase()] + ' ' : '') + ordinal(p) : (ev.display || d || 'Live')
    }
    if (/^end\b/i.test(d)) return d                                           // "End of 2nd": ESPN's words
    if (!p) return ev.display || d || 'Live'
    var reg = REGULATION[k], name
    if (p > reg) name = k === 'nhl' && /\bSO\b|shootout/i.test(d) ? 'SO' : (p - reg > 1 ? p - reg : '') + 'OT'
    else name = k === 'nba' || k === 'wnba' ? 'Q' + p : k === 'ncaab' ? ordinal(p) + ' half' : ordinal(p)
    return clock && name !== 'SO' ? name + ' · ' + clock : name
  }
  /** 15 | 30 | 60 (minutes) for a scheduled game starting within the hour (or up to 15 min late); null otherwise. */
  function soonBucket(ev, nowMs) {
    if (section(ev) !== 'upcoming') return null
    var d = ev.startMs - nowMs
    if (d < -MONITOR.overdueMs || d > MONITOR.soonMs) return null
    return d <= 15 * 60000 ? 15 : d <= 30 * 60000 ? 30 : 60
  }
  /** The feed has no end time: a Final this page saw happen counts for 2 hours; otherwise a Final that started within 5 hours. */
  function recentFinal(ev, nowMs) {
    if (section(ev) !== 'finished') return false
    if (ev.finalAt) return nowMs - ev.finalAt <= MONITOR.recentFinalMs
    return ev.startMs <= nowMs && nowMs - ev.startMs <= MONITOR.recentStartMs
  }
  /**
   * The Live Monitor's sections over every loaded day (sport / league filters apply; the date does not).
   * f = { sport, league, groups, pins }. Each game lands in at most one section:
   * myLive (pinned + live) | live (live, not pinned) | soon (by bucket) | finals (recent). shown = {eventId: true}.
   */
  function monitor(events, f, nowMs) {
    var myLive = [], live = [], soon = { 15: [], 30: [], 60: [] }, finals = [], pins = f.pins || {}
    events.forEach(function (ev) {
      if (f.league !== 'all' && ev.leagueKey !== f.league) return
      if (f.sport !== 'all' && sportOfLeague(f.groups, ev.leagueKey) !== f.sport) return
      if (section(ev) === 'live') { (pins[ev.eventId] ? myLive : live).push(ev); return }
      var b = soonBucket(ev, nowMs)
      if (b) soon[b].push(ev); else if (recentFinal(ev, nowMs)) finals.push(ev)
    })
    myLive.sort(byTime); live.sort(byTime)
    var endKey = function (e) { return e.finalAt || e.startMs }
    finals = finals.sort(function (a, b) { return endKey(b) - endKey(a) || byTime(a, b) }).slice(0, MONITOR.maxFinals)
    var byLeague = {}; live.forEach(function (e) { (byLeague[e.leagueKey] = byLeague[e.leagueKey] || []).push(e) })
    var groups = live.length >= MONITOR.groupAt && Object.keys(byLeague).length > 1
      ? LEAGUE_ORDER.filter(function (k) { return byLeague[k] }).map(function (k) { return { leagueKey: k, league: byLeague[k][0].league, events: byLeague[k] } }) : null
    var soonList = [15, 30, 60].filter(function (b) { return soon[b].length }).map(function (b) { return { bucket: b, events: soon[b].sort(byTime) } })
    var shown = {}, mark = function (e) { shown[e.eventId] = true }
    myLive.forEach(mark); live.forEach(mark); finals.forEach(mark); soonList.forEach(function (s) { s.events.forEach(mark) })
    return { myLive: myLive, live: live, liveGroups: groups, soon: soonList, soonCount: soonList.reduce(function (a, s) { return a + s.events.length }, 0), finals: finals, shown: shown }
  }
  /** What a viewer sees change: section, score and period (the running clock alone is not a change worth flagging). */
  function snapshot(ev) { return { sec: section(ev), home: ev.score.home, away: ev.score.away, period: ev.period } }
  /** Real changes since a snapshot: 'live' (became live), 'final', 'status' (other section change), 'score', 'period'. */
  function changeKinds(prev, ev) {
    if (!prev) return []
    var cur = snapshot(ev), out = []
    if (prev.sec !== cur.sec) out.push(cur.sec === 'live' ? 'live' : cur.sec === 'finished' ? 'final' : 'status')
    if (prev.home !== null && prev.away !== null && (prev.home !== cur.home || prev.away !== cur.away)) out.push('score')
    if (prev.sec === 'live' && cur.sec === 'live' && prev.period !== null && cur.period !== null && prev.period !== cur.period) out.push('period')
    return out
  }
  /** The sides whose score changed since the snapshot ("SCORE UPDATED" goes next to them - the feed does not say how
   *  the points were scored, so never GOAL / TD / 3PT from the amount). */
  function scoredSides(prev, ev) {
    if (!prev || prev.home === null || prev.away === null) return []
    return ['away', 'home'].filter(function (s) { return ev.score[s] !== null && ev.score[s] !== prev[s] })
  }
  /**
   * Freshness of the live data for the leagues being polled now: null (nothing polled), { state: 'pending' } (no answer
   * yet), { state: 'delayed' } (the latest attempt for a polled league failed), { state: 'ok', ageMs } (oldest good answer).
   */
  function liveFreshness(leagueState, p, nowMs) {
    var keys = Object.keys((p && p.leagues) || {}); if (!keys.length) return null
    var st = keys.map(function (k) { return (leagueState || {})[k] || {} })
    if (st.some(function (s) { return s.failures > 0 })) return { state: 'delayed' }
    if (st.some(function (s) { return !s.lastOk })) return { state: 'pending' }
    return { state: 'ok', ageMs: Math.max(0, nowMs - Math.min.apply(null, st.map(function (s) { return s.lastOk }))) }
  }
  function agoLabel(ms) { var s = Math.max(0, Math.round(ms / 1000)); return s < 60 ? s + ' sec ago' : Math.floor(s / 60) + ' min ago' }
  /** A saved choice from a fixed list (first value when missing, foreign or storage is unavailable). */
  function readChoice(storage, key, allowed) { try { var v = storage.getItem(key); return allowed.indexOf(v) >= 0 ? v : allowed[0] } catch (e) { return allowed[0] } }
  function writeChoice(storage, key, v) { try { storage.setItem(key, v); return true } catch (e) { return false } }

  // ---------------------------------------------------------------- query parameters
  function parseQuery(search, groups, days) {
    var q = {}; try { new URLSearchParams(search).forEach(function (v, k) { q[k.toLowerCase()] = v }) } catch (e) { /* ignore */ }
    var out = { sport: 'all', league: 'all', mode: 'all', day: null }
    var leagues = {}; groups.forEach(function (g) { g.leagues.forEach(function (l) { leagues[l.key] = g.id; leagues[l.label.toLowerCase()] = g.id }) })
    var lg = (q.league || '').toLowerCase()
    if (leagues[lg]) { out.league = groups.reduce(function (a, g) { return a || g.leagues.filter(function (l) { return l.key === lg || l.label.toLowerCase() === lg }).map(function (l) { return l.key })[0] }, null); out.sport = leagues[lg] }
    else if (groups.some(function (g) { return g.id === (q.sport || '').toLowerCase() })) out.sport = q.sport.toLowerCase()
    if (q.filter === 'live' || q.filter === 'pinned') out.mode = q.filter
    if (/^\d{4}-\d{2}-\d{2}$/.test(q.date || '') && days.indexOf(q.date) >= 0) out.day = q.date
    return out
  }

  return {
    POLL: POLL, PIN_KEY: PIN_KEY, LEAGUE_API: LEAGUE_API, validate: validate, load: load, dayKey: dayKey, timeLabel: timeLabel, addDays: addDays,
    dayParts: dayParts, dayList: dayList, section: section, select: select, sections: sections, countsByDay: countsByDay,
    readPins: readPins, writePins: writePins, togglePin: togglePin, prunePins: prunePins,
    scoreboardUrl: scoreboardUrl, liveFields: liveFields, merge: merge, relevant: relevant, plan: plan, Poller: Poller, parseQuery: parseQuery,
    periodLabel: periodLabel, stateLabel: stateLabel, details: details, safeLinks: safeLinks, safeSchoolMap: safeSchoolMap, schoolLinks: schoolLinks, quickLinks: quickLinks, safeNhl: safeNhl,
    safeReport: safeReport, safeNflReport: safeNflReport, postgame: postgame, reportList: reportList, orderReports: orderReports, reportCounts: reportCounts,
    filterReports: filterReports, delayStats: delayStats, readyToday: readyToday, durationLabel: durationLabel, postgameSummary: postgameSummary,
    MONITOR: MONITOR, VIEW_KEY: VIEW_KEY, DENSITY_KEY: DENSITY_KEY, VIEWS: VIEWS, DENSITIES: DENSITIES, liveStatus: liveStatus, soonBucket: soonBucket,
    recentFinal: recentFinal, monitor: monitor, snapshot: snapshot, changeKinds: changeKinds, scoredSides: scoredSides, liveFreshness: liveFreshness,
    agoLabel: agoLabel, readChoice: readChoice, writeChoice: writeChoice
  }
})
