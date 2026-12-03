/*
 * Sports Hub summary: the KPI cards and "Needs attention" list, computed only from data the Hub already loads
 * (league status / summary / recent_changes, the Games schedule, the watch list). No requests, no DOM: pure
 * functions, so the numbers are unit-tested (tests/test_ops_metrics.mjs).
 *
 * A metric that cannot be computed reliably is left out (null) rather than guessed:
 *   - "Roster changes today" needs at least one league's recent_changes.json; when a league's file is truncated
 *     and its oldest kept change is from today, that league's count may be incomplete -> shown as "N+".
 *   - "High severity" counts unchecked HIGH changes in the recent-changes window (the same set as the Hub's
 *     "Latest important changes" card with the High filter).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory()
  else root.RosterOpsMetrics = factory()
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict'
  var KEYS = ['nfl', 'ncaaf', 'nba', 'wnba', 'ncaab', 'mlb', 'nhl']
  var LABEL = { nfl: 'NFL', ncaaf: 'NCAAF', nba: 'NBA', wnba: 'WNBA', ncaab: 'NCAAB', mlb: 'MLB', nhl: 'NHL' }
  var RANK = { high: 0, warn: 1, info: 2 }

  /**
   * in:   { events, eventsDoc, recent: {key: doc}, summary: {key: doc}, status: {key: rows}, watched: [{league, teamCode}],
   *         checked: {key: Set of change ids}, teamRows (RosterWatch.aggregate output), failed: [names], now, offset }
   * deps: { dayKey(ms, offsetMin), section(ev), level(change), changeId(change), fresh(iso, kind, now) -> {state, ageMs} }
   */
  function compute(input, deps) {
    var now = input.now, off = input.offset || 0, today = deps.dayKey(now, off)
    var events = input.events || [], kpis = [], attention = []

    // ---- games (only when the schedule loaded)
    if (input.eventsDoc) {
      var live = events.filter(function (e) { return deps.section(e) === 'live' })
      var todays = events.filter(function (e) { return deps.dayKey(e.startMs, off) === today })
      var by = { live: 0, upcoming: 0, finished: 0, off: 0 }; todays.forEach(function (e) { by[deps.section(e)]++ })
      var lgs = {}; live.forEach(function (e) { lgs[e.league] = 1 })
      kpis.push({ id: 'live', label: 'Live games', value: String(live.length), level: live.length ? 'live' : 'none',
        sub: live.length ? Object.keys(lgs).sort().join(' · ') : 'None in progress', href: 'events/?filter=live' })
      kpis.push({ id: 'today', label: "Today's games", value: String(todays.length), level: 'none',
        sub: by.live + ' live · ' + by.upcoming + ' upcoming · ' + by.finished + ' final' + (by.off ? ' · ' + by.off + ' off' : ''), href: 'events/?date=' + today })
    }

    // ---- roster changes (only leagues whose recent_changes.json loaded)
    var docs = KEYS.filter(function (k) { return input.recent[k] && Array.isArray(input.recent[k].changes) })
    if (docs.length) {
      var dayStart = Date.parse(today + 'T00:00:00Z') - off * 60000, nToday = 0, exact = true, nHigh = 0, windowDays = null
      docs.forEach(function (k) {
        var doc = input.recent[k], checked = (input.checked && input.checked[k]) || new Set(), oldest = Infinity
        if (typeof doc.windowDays === 'number') windowDays = windowDays === null ? doc.windowDays : Math.max(windowDays, doc.windowDays)
        doc.changes.forEach(function (c) {
          var t = Date.parse(c.timestamp); if (isNaN(t)) return
          oldest = Math.min(oldest, t)
          if (deps.dayKey(t, off) === today) nToday++
          if (deps.level(c) === 'high' && !checked.has(deps.changeId(c))) nHigh++
        })
        if (doc.truncated && oldest >= dayStart) exact = false          // today's changes may continue past the cap
      })
      var partial = docs.length < KEYS.length ? docs.length + ' of ' + KEYS.length + ' leagues reporting' : 'All leagues'
      kpis.push({ id: 'changes', label: 'Roster changes today', value: nToday + (exact ? '' : '+'), level: 'none', sub: partial, href: '#opsChanges' })
      kpis.push({ id: 'high', label: 'High severity', value: String(nHigh), level: nHigh ? 'high' : 'none',
        sub: 'Unchecked' + (windowDays ? ' · last ' + windowDays + ' days' : ''), href: '#opsChanges' })
      if (nHigh) attention.push({ level: 'high', text: nHigh + ' unchecked high-severity roster change' + (nHigh === 1 ? '' : 's'), href: 'changes/?level=high', action: 'Review' })
    }

    // ---- watched teams
    var watched = input.watched || [], rows = input.teamRows || []
    var withChanges = rows.filter(function (r) { return r.found && typeof r.unchecked === 'number' && r.unchecked > 0 })
    kpis.push({ id: 'watched', label: 'Watched teams', value: String(watched.length), level: 'none',
      sub: !watched.length ? 'None yet' : withChanges.length + ' with unchecked changes', href: '#opsTeams' })
    withChanges.forEach(function (r) {
      attention.push({ level: 'info', text: r.teamName + ' (' + r.league + '): ' + r.unchecked + ' unchecked change' + (r.unchecked === 1 ? '' : 's'), href: 'leagues/' + r.leagueKey + '/?team=' + encodeURIComponent(r.teamCode), action: 'Open' })
    })
    if (input.eventsDoc && watched.length) {
      events.forEach(function (e) {
        if (!(e.postponed || e.cancelled)) return
        var mine = watched.some(function (w) { return LABEL[e.leagueKey] === w.league && (e.home.rosterCode === w.teamCode || e.away.rosterCode === w.teamCode) })
        if (mine) attention.push({ level: 'warn', text: (e.cancelled ? 'Cancelled: ' : 'Postponed: ') + e.away.name + (e.neutralSite ? ' vs ' : ' @ ') + e.home.name + ' (' + e.league + ')', href: 'events/?league=' + e.league + '&date=' + deps.dayKey(e.startMs, off), action: 'Open' })
      })
    }

    // ---- data health (the same freshness rule as the Data health table)
    var feeds = KEYS.map(function (k) { return { name: LABEL[k] + ' rosters', iso: (input.summary[k] || {}).lastRunFinished, kind: 'roster', missing: !input.summary[k] } })
    feeds.push({ name: 'Games schedule', iso: input.eventsDoc && input.eventsDoc.generatedAt, kind: 'events', missing: !input.eventsDoc })
    var n = { ok: 0, late: 0, overdue: 0, unknown: 0 }
    feeds.forEach(function (f) {
      var s = f.missing ? { state: 'unknown' } : deps.fresh(f.iso, f.kind, now)
      n[s.state] = (n[s.state] || 0) + 1
      if (s.state === 'overdue') attention.push({ level: 'warn', text: f.name + ': scheduled refresh overdue', href: '#opsHealth', action: 'Details' })
      else if (s.state === 'late') attention.push({ level: 'info', text: f.name + ': scheduled refresh late', href: '#opsHealth', action: 'Details' })
      else if (s.state === 'unknown') attention.push({ level: 'warn', text: f.name + (f.missing ? ': could not be loaded' : ': last refresh time unknown'), href: '#opsHealth', action: 'Details' })
    })
    kpis.push({ id: 'health', label: 'Data health', value: n.ok + '/' + feeds.length, level: n.ok === feeds.length ? 'ok' : (n.overdue || n.unknown) ? 'warn' : 'late',
      sub: n.ok === feeds.length ? 'All feeds up to date' : [n.late && n.late + ' late', n.overdue && n.overdue + ' overdue', n.unknown && n.unknown + ' unknown'].filter(Boolean).join(' · '), href: '#opsHealth' })

    // ---- source issues reported by the last roster checks
    var issues = 0; KEYS.forEach(function (k) { (Array.isArray(input.status[k]) ? input.status[k] : []).forEach(function (r) { if (r && (r.sourceIssue || r.lastError)) issues++ }) })
    if (issues) attention.push({ level: 'warn', text: issues + ' team' + (issues === 1 ? '' : 's') + ' with a source issue in the last roster check', href: '#opsIssues', action: 'Inspect' })
    // postgame reports (Games' Control Center items, passed in already counted); only when some are unresolved
    var pg = input.postgame
    if (pg && pg.attention > 0) attention.push({ level: 'warn', text: pg.attention + ' postgame report' + (pg.attention === 1 ? ' needs' : 's need') + ' attention', href: 'events/#pgc', action: 'Open' })
    ;(input.failed || []).forEach(function (f) { attention.push({ level: 'warn', text: 'Could not load: ' + f }) })

    attention.sort(function (a, b) { return RANK[a.level] - RANK[b.level] })
    return { kpis: kpis, attention: attention }
  }

  /**
   * Per-sport context for the Hub's sport cards, from the same inputs as compute(). Only what the data says:
   *   changesToday: roster changes timestamped today (null when no league of the sport reported; exact=false -> "N+")
   *   feeds: { ok, total, notOk: [{ league, state }] }   roster feeds only (the shared freshness rule)
   *   issues: teams with a source issue; postgame: [{ league, ready, total }] for NBA / NFL when reports exist
   * groups: [{ id, leagues: [key, ...] }]
   */
  function sports(input, deps, groups) {
    var now = input.now, off = input.offset || 0, today = deps.dayKey(now, off), dayStart = Date.parse(today + 'T00:00:00Z') - off * 60000
    var pgl = (input.postgame && input.postgame.leagues) || {}
    return groups.map(function (g) {
      var n = 0, exact = true, have = false, feeds = { ok: 0, total: 0, notOk: [] }, issues = 0, postgame = []
      g.leagues.forEach(function (k) {
        var doc = input.recent[k]
        if (doc && Array.isArray(doc.changes)) {
          have = true; var oldest = Infinity
          doc.changes.forEach(function (c) { var t = Date.parse(c.timestamp); if (isNaN(t)) return; oldest = Math.min(oldest, t); if (deps.dayKey(t, off) === today) n++ })
          if (doc.truncated && oldest >= dayStart) exact = false
        }
        var s = input.summary[k] ? deps.fresh(input.summary[k].lastRunFinished, 'roster', now) : { state: 'unknown' }
        feeds.total++; if (s.state === 'ok') feeds.ok++; else feeds.notOk.push({ league: LABEL[k], state: s.state })
        ;(Array.isArray(input.status[k]) ? input.status[k] : []).forEach(function (r) { if (r && (r.sourceIssue || r.lastError)) issues++ })
        if (pgl[k] && pgl[k].total) postgame.push({ league: LABEL[k], ready: pgl[k].ready, total: pgl[k].total })
      })
      return { id: g.id, changesToday: have ? n : null, exact: exact, feeds: feeds, issues: issues, postgame: postgame }
    })
  }
  return { compute: compute, sports: sports, KEYS: KEYS }
})
