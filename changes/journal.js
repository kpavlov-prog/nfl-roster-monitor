/*
 * Roster Quest Journal: pure logic for /changes/ (no DOM, no storage, no requests), unit-tested in
 * tests/test_journal.mjs.
 *
 * A "quest" is exactly one logged roster change from data/<league>/recent_changes.json. Its identity is the league
 * pages' change id (RosterWatch.changeId) and "completed" means that id is in the league's existing "Checked" storage
 * (RosterWatch.checkedKey) - the journal keeps no state of its own, so checking here is checking everywhere.
 * Severity is the existing RosterSeverity level (HIGH / IMPORTANT / INFO); "quest" wording is presentation only.
 *
 * Attention reasons (only what the data really says), in review priority:
 *   unverified    the team's last check is held as a suspicious drop (status.json sourceIssue "suspicious_drop")
 *   sourceIssue   the team's last check reported another source issue / error (status.json sourceIssue / lastError)
 *   availability  the player's roster status moved into / out of a non-active status (e.g. NFL RES, SUS); the data
 *                 has no injury field, so this is never called an injury
 *   statusMissing the source gave no status for the player (NFL "LISTED", or an empty status on an addition / status change)
 *   new           the change is an addition (type "added")
 *   high          HIGH severity
 *   watched       the team is on the operator's watch list
 * A quest "needs attention" when it has any of these reasons; it is ranked by its most important one.
 *
 * Sources: the only recorded URLs are team-level (data/<league>/latest/<TEAM>.json "url" - the roster the team was
 * checked against); none is a player page. A recorded URL that is a human-readable page (today: NFL.com team rosters)
 * is the review link ("Official roster"); a machine-readable feed (MLB / NHL / ESPN APIs) is only ever offered as
 * "Raw source" (raw roster data). No URL is built or guessed.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory()
  else root.RosterJournal = factory()
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict'
  var KEYS = ['nfl', 'ncaaf', 'nba', 'wnba', 'ncaab', 'mlb', 'nhl']
  var LABEL = { nfl: 'NFL', ncaaf: 'NCAAF', nba: 'NBA', wnba: 'WNBA', ncaab: 'NCAAB', mlb: 'MLB', nhl: 'NHL' }
  var RANK = { high: 0, important: 1, info: 2 }
  var MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
  var CODE = /^[A-Z0-9_]{1,12}$/
  var ACTIVE = { ACT: 1, ACTIVE: 1, A: 1 }
  var REASONS = ['unverified', 'sourceIssue', 'availability', 'statusMissing', 'new', 'high', 'watched']
  var REASON_LABEL = { new: 'NEW', availability: 'AVAILABILITY', statusMissing: 'STATUS MISSING', unverified: 'UNVERIFIED', sourceIssue: 'SOURCE ISSUE', high: 'HIGH', watched: 'WATCHED' }
  /** Recorded team roster sources (latest/<TEAM>.json "url") by host: [host, provider, raw data feed?]; anything else is not shown. */
  var SOURCE_HOSTS = [[/^(www\.)?nfl\.com$/, 'Official', false], [/^statsapi\.mlb\.com$/, 'Official', true], [/^api-web\.nhle\.com$/, 'Official', true],
    [/^(site\.api|sports\.core\.api|site\.web\.api)\.espn\.com$/, 'ESPN', true], [/^([a-z0-9-]+\.)*espn\.com$/, 'ESPN', false]]
  var SOURCE_LABEL = { Official: 'Official roster', ESPN: 'ESPN team' }

  function str(v, max) { return v === null || v === undefined ? '' : String(v).slice(0, max || 120) }

  /** One line describing the change, from the logged type and values (plain text). */
  function describe(c) {
    var t = str(c.type, 40).toLowerCase(), o = str(c.oldValue, 40), n = str(c.newValue, 40)
    if (t === 'added') return 'Added to roster' + (n && !ACTIVE[n.toUpperCase()] ? ' · ' + n : '')
    if (t === 'removed') return 'Removed from roster' + (o && !ACTIVE[o.toUpperCase()] ? ' (was ' + o + ')' : '')
    if (t === 'status changed') return 'Status: ' + (o || '–') + ' → ' + (n || '–')
    if (t === 'number changed') return 'Number: ' + (o ? '#' + o : '–') + ' → ' + (n ? '#' + n : '–')
    if (t === 'position changed') return 'Position: ' + (o || '–') + ' → ' + (n || '–')
    return (t ? t.charAt(0).toUpperCase() + t.slice(1) : 'Change') + (o || n ? ': ' + (o || '–') + ' → ' + (n || '–') : '')
  }

  /** Attention reasons for one change (codes from REASONS, most important first). team: its status row; watched: bool */
  function reasons(c, level, team, watched) {
    var t = str(c.type, 40).toLowerCase(), o = str(c.oldValue, 40).toUpperCase(), n = str(c.newValue, 40).toUpperCase(), out = []
    var issue = team && (str(team.sourceIssue, 60) || (str(team.lastError, 200) ? 'error' : ''))
    if (issue === 'suspicious_drop') out.push('unverified'); else if (issue) out.push('sourceIssue')
    if (t === 'status changed' && o && n && (!ACTIVE[o] || !ACTIVE[n]) && o !== 'LISTED' && n !== 'LISTED') out.push('availability')
    if ((t === 'added' || t === 'status changed') && (n === 'LISTED' || !n)) out.push('statusMissing')
    if (t === 'added') out.push('new')
    if (level === 'high') out.push('high')
    if (watched) out.push('watched')
    return out
  }

  /**
   * Quests from the leagues' recent-changes docs.
   *   docs:    { key: recent_changes doc }       checked: { key: Set(changeId) }       status: { key: [status rows] }
   *   deps:    { level(change) -> high|important|info, changeId(change) }
   * The same change id twice in one league's file is shown once (it is one change).
   */
  function build(docs, checked, status, deps, watched) {
    var out = [], seen = {}, W = watched || []
    KEYS.forEach(function (k) {
      var doc = docs && docs[k]; if (!doc || !Array.isArray(doc.changes)) return
      var teams = {}; (Array.isArray(status && status[k]) ? status[k] : []).forEach(function (r) { if (r && r.teamCode) teams[r.teamCode] = r })
      var done = (checked && checked[k]) || new Set()
      doc.changes.forEach(function (c) {
        if (!c || typeof c !== 'object') return
        var id = deps.changeId(c), key = k + '|' + id
        if (seen[key]) return
        seen[key] = true
        var code = str(c.teamCode, 12), row = teams[code] || {}, t = Date.parse(c.timestamp), lv = deps.level(c)
        var isWatched = W.some(function (w) { return w.league === LABEL[k] && w.teamCode === code })
        var rs = reasons(c, lv, teams[code], isWatched)
        out.push({ key: key, id: id, league: k, leagueLabel: LABEL[k], teamCode: CODE.test(code) ? code : '', teamName: str(c.teamName || row.teamName || code, 80),
          logo: /^https:\/\//.test(str(row.logo, 300)) ? str(row.logo, 300) : '', player: str(c.playerName, 80), position: str(c.position, 12),
          type: str(c.type, 40).toLowerCase(), level: lv, ms: isNaN(t) ? 0 : t, desc: describe(c), checked: done.has(id),
          providerPlayerId: str(c.providerPlayerId, 20), reasons: rs, attention: rs.length > 0, rank: rs.length ? REASONS.indexOf(rs[0]) : REASONS.length })
      })
    })
    out.sort(order)
    return out
  }

  /** Attention first (by its most important reason), then HIGH, then newest; completed quests after all open ones. */
  function order(a, b) {
    return ((a.checked ? 1 : 0) - (b.checked ? 1 : 0)) || (a.rank - b.rank) || (RANK[a.level] - RANK[b.level]) || (b.ms - a.ms) || (a.key < b.key ? -1 : 1)
  }

  /** Quests matching the filters other than the status (the progress scope). f: { league, level, team, type, watchedOnly, watched } */
  function scope(quests, f) {
    f = f || {}
    var watched = f.watchedOnly ? (f.watched || []) : null
    return quests.filter(function (q) {
      if (f.league && q.league !== f.league) return false
      if (f.level && q.level !== f.level) return false
      if (f.team && q.teamCode !== f.team) return false
      if (f.type && q.type !== f.type) return false
      if (f.fromMs && q.ms < f.fromMs) return false
      if (watched && !watched.some(function (w) { return LABEL[q.league] === w.league && w.teamCode === q.teamCode })) return false
      return true
    })
  }
  function filtersActive(f) { return !!(f && (f.league || f.level || f.team || f.type || f.watchedOnly || f.fromMs)) }

  /** { total, done, remaining, pct } over the scope (pct floored, so 100 only when everything is reviewed). */
  function progress(list) {
    var done = list.filter(function (q) { return q.checked }).length, total = list.length
    return { total: total, done: done, remaining: total - done, pct: total ? Math.floor(done * 100 / total) : 0 }
  }

  /** The journal groups of a scoped list, in display order: priority = open quests that need attention. */
  function groups(list) {
    var l = list.slice().sort(order)
    return { priority: l.filter(function (q) { return !q.checked && q.attention }),
      active: l.filter(function (q) { return !q.checked && !q.attention }),
      completed: l.filter(function (q) { return q.checked }) }
  }

  /** The quests a status mode shows, in display order. attention (default) | unchecked | completed | all */
  function visible(list, status) {
    var g = groups(list)
    if (status === 'attention') return g.priority
    if (status === 'completed') return g.completed
    if (status === 'all') return g.priority.concat(g.active, g.completed)
    return g.priority.concat(g.active)
  }

  /** Per-team progress over a list: [{ key, league, leagueLabel, teamCode, teamName, logo, total, done, open, attention, pct, complete }],
   *  teams with open attention first, then lowest completion, then name (completed teams sink to the end). */
  function teamProgress(list) {
    var by = {}
    list.forEach(function (q) {
      if (!q.teamCode) return
      var k = q.league + '|' + q.teamCode, t = by[k] || (by[k] = { key: k, league: q.league, leagueLabel: q.leagueLabel, teamCode: q.teamCode, teamName: q.teamName, logo: q.logo, total: 0, done: 0, attention: 0 })
      t.total++; if (q.checked) t.done++; else if (q.attention) t.attention++
    })
    return Object.keys(by).map(function (k) { var t = by[k]; t.open = t.total - t.done; t.pct = t.total ? Math.floor(t.done * 100 / t.total) : 0; t.complete = t.open === 0; return t })
      .sort(function (a, b) { return ((b.attention ? 1 : 0) - (a.attention ? 1 : 0)) || (a.done / a.total - b.done / b.total) || a.teamName.localeCompare(b.teamName) })
  }

  /** A team's recorded roster source as { url, provider: Official|ESPN, level: 'team', raw, label }, or null when it is not
   *  an https URL on a known source host. raw = machine-readable feed (label "Raw source"); otherwise a human page
   *  ("Official roster" / "ESPN team"). Never built from names: the URL is used exactly as recorded. */
  function source(url) {
    var u = str(url, 400), m = /^https:\/\/([a-z0-9.-]+)(\/[^\s"'<>\\`]*)?$/i.exec(u)
    if (!m) return null
    var host = m[1].toLowerCase()
    for (var i = 0; i < SOURCE_HOSTS.length; i++) if (SOURCE_HOSTS[i][0].test(host)) return { url: u, provider: SOURCE_HOSTS[i][1], level: 'team', raw: SOURCE_HOSTS[i][2], label: SOURCE_HOSTS[i][2] ? 'Raw source' : SOURCE_LABEL[SOURCE_HOSTS[i][1]] }
    return null
  }
  /** Start of "today" in a fixed-offset zone, as UTC ms. */
  function todayStart(nowMs, offsetMin) { var d = new Date(nowMs + (offsetMin || 0) * 60000); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - (offsetMin || 0) * 60000 }

  /** Keyboard / Complete & Next navigation over the unchecked visible quests: the next one after `fromKey` (wrapping). */
  function nextUnchecked(order, fromKey) {
    var open = order.filter(function (q) { return !q.checked })
    if (!open.length) return null
    var i = order.findIndex(function (q) { return q.key === fromKey })
    for (var j = 1; j <= order.length; j++) { var q = order[(i + j + order.length) % order.length]; if (!q.checked && q.key !== fromKey) return q.key }
    return open[0].key === fromKey ? null : open[0].key
  }
  function step(order, fromKey, delta) {
    if (!order.length) return null
    var i = order.findIndex(function (q) { return q.key === fromKey })
    if (i < 0) return order[0].key
    return order[Math.max(0, Math.min(order.length - 1, i + delta))].key
  }

  /** "02 Dec 07:10 GMT" in a fixed-offset zone. */
  function when(ms, offsetMin, zone) {
    if (!ms) return '–'
    var d = new Date(ms + (offsetMin || 0) * 60000), p = function (n) { return (n < 10 ? '0' : '') + n }
    return p(d.getUTCDate()) + ' ' + MON[d.getUTCMonth()] + ' ' + p(d.getUTCHours()) + ':' + p(d.getUTCMinutes()) + ' ' + (zone || 'GMT')
  }

  /** Player Lookup, prefilled (league / team are context for the lookup page; it searches every league). */
  function lookupHref(base, q) {
    return base + 'lookup/?name=' + encodeURIComponent(q.player) + '&league=' + encodeURIComponent(q.leagueLabel) + (q.teamCode ? '&team=' + encodeURIComponent(q.teamCode) : '')
  }
  /** The team's roster on its league page (the existing ?team= deep link). */
  function rosterHref(base, q) { return q.teamCode ? base + 'leagues/' + q.league + '/?team=' + encodeURIComponent(q.teamCode) : base + 'leagues/' + q.league + '/' }

  /** Filters <-> URL query (kept while navigating; survive Investigate / back). */
  function readFilters(search) {
    var p = {}; try { new URLSearchParams(search).forEach(function (v, k) { p[k] = v }) } catch (e) { /* none */ }
    return { status: ['attention', 'unchecked', 'completed', 'all'].indexOf(p.status) >= 0 ? p.status : 'attention', board: p.board === '14d' ? '14d' : '', league: KEYS.indexOf(p.league) >= 0 ? p.league : '',
      level: RANK.hasOwnProperty(p.level) ? p.level : '', team: CODE.test(p.team || '') ? p.team : '', type: /^[a-z ]{1,40}$/.test(p.type || '') ? p.type : '', watchedOnly: p.watched === '1' }
  }
  function writeFilters(f) {
    var q = []
    if (f.status && f.status !== 'attention') q.push('status=' + f.status)
    if (f.board === '14d') q.push('board=14d')                       // team board scope (default: today)
    ;['league', 'level', 'team', 'type'].forEach(function (k) { if (f[k]) q.push(k + '=' + encodeURIComponent(f[k])) })
    if (f.watchedOnly) q.push('watched=1')
    return q.length ? '?' + q.join('&') : ''
  }

  return { KEYS: KEYS, LABEL: LABEL, REASONS: REASONS, REASON_LABEL: REASON_LABEL, reasons: reasons, order: order, teamProgress: teamProgress, source: source, todayStart: todayStart, describe: describe, build: build, scope: scope, filtersActive: filtersActive, progress: progress, groups: groups,
    visible: visible, nextUnchecked: nextUnchecked, step: step, when: when, lookupHref: lookupHref, rosterHref: rosterHref, readFilters: readFilters, writeFilters: writeFilters }
})
