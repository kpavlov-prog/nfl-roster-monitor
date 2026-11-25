/*
 * Team watchlist (☆ / ★) shared by the league pages and the Sports Hub.
 *
 * Stored in localStorage "roster-monitor-watched-teams" as a list of stable identifiers only:
 *     [{ "league": "NBA", "teamCode": "BOS", "addedAt": 1795600000000 }, ...]
 * teamCode is the roster monitor's own code (the file name in data/<league>/latest/), the one key every
 * league already uses. No team names / logos are stored: they always come from the current data.
 * A watched code that is not in a league's current team list is kept but ignored (never re-mapped to
 * another team by name similarity). Corrupted storage recovers to an empty list.
 *
 * aggregate() builds the "My Teams" rows from data the page already has (league status/summary,
 * the Games schedule, and team change logs) - it never fetches anything itself.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory()
  else root.RosterWatch = factory()
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict'
  var KEY = 'roster-monitor-watched-teams'
  var LEAGUES = { NFL: 'nfl', NCAAF: 'ncaaf', NBA: 'nba', WNBA: 'wnba', NCAAB: 'ncaab', MLB: 'mlb', NHL: 'nhl' }
  var CODE = /^[A-Z0-9_]{1,12}$/

  function valid(e) { return !!e && typeof e === 'object' && Object.prototype.hasOwnProperty.call(LEAGUES, e.league) && typeof e.teamCode === 'string' && CODE.test(e.teamCode) }
  function same(a, b) { return a.league === b.league && a.teamCode === b.teamCode }

  /** Watched teams, validated and de-duplicated. Never throws. */
  function read(storage) {
    var out = []
    try {
      var v = JSON.parse(storage.getItem(KEY) || '[]')
      if (!Array.isArray(v)) return []
      v.forEach(function (e) {
        if (!valid(e) || out.some(function (x) { return same(x, e) })) return
        out.push({ league: e.league, teamCode: e.teamCode, addedAt: typeof e.addedAt === 'number' && isFinite(e.addedAt) ? e.addedAt : 0 })
      })
    } catch (err) { return [] }
    return out
  }
  function write(storage, list) { try { storage.setItem(KEY, JSON.stringify(list)); return true } catch (e) { return false } }
  function has(list, league, teamCode) { return list.some(function (e) { return e.league === league && e.teamCode === teamCode }) }
  /** New list with the team added (if absent) or removed (if present). Invalid input leaves the list unchanged. */
  function toggle(list, league, teamCode, nowMs) {
    var e = { league: league, teamCode: teamCode }
    if (!valid(e)) return list.slice()
    if (has(list, league, teamCode)) return list.filter(function (x) { return !same(x, e) })
    return list.concat([{ league: league, teamCode: teamCode, addedAt: nowMs || 0 }])
  }
  function leagueKey(label) { return LEAGUES[label] || null }
  function leagueLabel(key) { for (var k in LEAGUES) if (LEAGUES[k] === key) return k; return null }

  /**
   * "My Teams" rows. data = {
   *   status:  { nfl: [statusRow, ...], ... }       data/<league>/status.json (teamCode, teamName, checkedAt, sourceIssue, lastError, logo?)
   *   summary: { nfl: {lastRunFinished, ...}, ... } data/<league>/summary.json
   *   events:  [validated Games events]             with home/away .rosterCode (the monitored team's code)
   *   changes: { "NBA|BOS": [change, ...] }         that team's log, if loaded
   *   checked: { nba: Set(changeId) }               the league page's "Checked" marks
   *   nowMs
   * }
   * A watched team missing from its league's current list is returned with found:false (shown as "not in the current list").
   */
  function aggregate(watched, data) {
    var now = data.nowMs
    return watched.map(function (w) {
      var key = LEAGUES[w.league], rows = (data.status || {})[key]
      var row = Array.isArray(rows) ? rows.filter(function (r) { return r && r.teamCode === w.teamCode })[0] : null
      var out = { league: w.league, leagueKey: key, teamCode: w.teamCode, found: !!row, teamName: row ? row.teamName || w.teamCode : w.teamCode,
        logo: row && /^https:\/\//.test(row.logo || '') ? row.logo : '', checkedAt: row ? row.checkedAt || null : null,
        sourceIssue: row ? (row.sourceIssue || (row.lastError ? 'source_issue' : '')) : '', lastError: row ? row.lastError || '' : '',
        unchecked: null, liveGame: null, nextGame: null }
      if (!row) return out
      var log = (data.changes || {})[w.league + '|' + w.teamCode], checked = (data.checked || {})[key]
      if (Array.isArray(log)) out.unchecked = log.filter(function (c) { return !(checked && checked.has(changeId(c))) }).length
      var mine = (data.events || []).filter(function (ev) { return ev.leagueKey === key && ((ev.home && ev.home.rosterCode === w.teamCode) || (ev.away && ev.away.rosterCode === w.teamCode)) })
        .sort(function (a, b) { return a.startMs - b.startMs })
      out.liveGame = mine.filter(function (ev) { return ev.state === 'in' && !ev.postponed && !ev.cancelled })[0] || null
      out.nextGame = mine.filter(function (ev) { return ev.state === 'pre' && !ev.postponed && !ev.cancelled && ev.startMs >= now - 3 * 3600e3 })[0] || null
      return out
    })
  }
  /** The league pages' change identity (same formula on every page). */
  function changeId(c) { return [c.timestamp || '', c.teamCode || '', c.type || '', c.playerName || '', c.oldValue || '', c.newValue || ''].join('|') }
  /** The league pages' "Checked" storage key. */
  function checkedKey(key) { return key === 'nfl' ? 'checkedChanges' : key + '_checked_changes' }
  function readChecked(storage, key) { try { var v = JSON.parse(storage.getItem(checkedKey(key)) || '[]'); return new Set(Array.isArray(v) ? v : []) } catch (e) { return new Set() } }

  return { KEY: KEY, LEAGUES: LEAGUES, read: read, write: write, has: has, toggle: toggle, leagueKey: leagueKey, leagueLabel: leagueLabel,
           aggregate: aggregate, changeId: changeId, checkedKey: checkedKey, readChecked: readChecked }
})
