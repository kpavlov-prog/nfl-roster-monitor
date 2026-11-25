/*
 * Player profiles: identity rules and history attribution (pure functions; used by player/index.html and for
 * the profile links on the league pages, Player Lookup and the Hub).
 *
 * Identity, per what the data really provides (investigated across all seven leagues):
 *   NCAAB            every roster player has providerPlayerId (ESPN athlete id, unique). Profile URL:
 *                      player/?league=NCAAB&id=<providerPlayerId>
 *                    History: changes carrying that id (logged since the id was added to NCAAB changes) are
 *                    matched by id on any team; older changes have names only and are used only from the
 *                    player's current team's log, labelled "name match".
 *   NFL, NCAAF, NBA, WNBA, MLB, NHL
 *                    no stable player id in the roster sources; logs have names only, and the same name is often
 *                    on several teams (e.g. 164 NFL names, 212 NCAAF names). Profile URL is team-scoped:
 *                      player/?league=NFL&team=KC&name=Patrick%20Mahomes
 *                    It shows that team's roster entry and that team's log entries under that exact name, and
 *                    says plainly that moves between teams are not tracked. Same-name players on other teams
 *                    are separate profiles - never merged.
 * Wording: a removal followed by an addition elsewhere is only "appeared on B after removal from A", and only
 * when both carry the same provider id. Never "traded", "transferred" or "signed".
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory()
  else root.RosterPlayer = factory()
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict'
  var LEAGUES = { NFL: 'nfl', NCAAF: 'ncaaf', NBA: 'nba', WNBA: 'wnba', NCAAB: 'ncaab', MLB: 'mlb', NHL: 'nhl' }
  var ID_LEAGUES = { ncaab: true }
  var CODE = /^[A-Z0-9_]{1,12}$/, PID = /^\d{1,15}$/

  function labelOf(key) { for (var k in LEAGUES) if (LEAGUES[k] === key) return k; return null }
  /** Profile link (relative to `base`, e.g. '../../'), or null when the identity is not usable. */
  function href(base, leagueKey, opts) {
    var L = labelOf(leagueKey); if (!L || !opts) return null
    if (ID_LEAGUES[leagueKey]) return opts.id && PID.test(String(opts.id)) ? base + 'player/?league=' + L + '&id=' + encodeURIComponent(opts.id) : null
    var name = String(opts.name || '').trim()
    return CODE.test(opts.team || '') && name && name.length <= 80 ? base + 'player/?league=' + L + '&team=' + encodeURIComponent(opts.team) + '&name=' + encodeURIComponent(name) : null
  }
  /** { leagueKey, label, mode: 'id'|'name', id?, team?, name? } or { error }. */
  function parseQuery(search) {
    var q = {}; try { new URLSearchParams(search).forEach(function (v, k) { q[k] = v }) } catch (e) { /* none */ }
    var L = String(q.league || '').toUpperCase(), key = LEAGUES[L]
    if (!key) return { error: 'Unknown or missing league.' }
    if (ID_LEAGUES[key]) {
      if (!PID.test(String(q.id || ''))) return { error: L + ' profiles are identified by the ESPN athlete id (?league=' + L + '&id=...).' }
      return { leagueKey: key, label: L, mode: 'id', id: String(q.id) }
    }
    var name = String(q.name || '').trim()
    if (!CODE.test(q.team || '') || !name || name.length > 80) return { error: L + ' profiles need a team code and the exact roster name (?league=' + L + '&team=...&name=...).' }
    return { leagueKey: key, label: L, mode: 'name', team: q.team, name: name }
  }
  /** The roster entries that are this player (by id, or by exact name on the given team). */
  function currentEntries(identity, rosterByTeam) {
    var out = []
    Object.keys(rosterByTeam || {}).forEach(function (code) {
      var r = rosterByTeam[code]; if (!r || !Array.isArray(r.players)) return
      if (identity.mode === 'name' && code !== identity.team) return
      r.players.forEach(function (p) {
        if (identity.mode === 'id' ? String(p.providerPlayerId || '') === identity.id : p.name === identity.name) out.push({ teamCode: code, player: p, roster: r })
      })
    })
    return out
  }
  /**
   * History entries with how each one was attributed:
   *   'id'    the change carries this provider id (any team)
   *   'name'  exact name on the identity's team (name-based leagues), or - for NCAAB changes logged before
   *           ids were recorded - exact name on the player's current team only
   * Newest first. Never matches a different team by name.
   */
  function history(identity, changes, nameTeams) {
    var out = [], seen = {}
    ;(changes || []).forEach(function (c) {
      if (!c || typeof c !== 'object') return
      var key = [c.timestamp, c.teamCode, c.type, c.playerName, c.oldValue, c.newValue].join('|'); if (seen[key]) return
      var basis = null
      if (identity.mode === 'id') {
        if (c.providerPlayerId) basis = String(c.providerPlayerId) === identity.id ? 'id' : null
        else if (nameTeams && nameTeams.indexOf(c.teamCode) >= 0 && c.playerName === identity.name) basis = 'name'
      } else if (c.teamCode === identity.team && c.playerName === identity.name) basis = 'name'
      if (basis) { seen[key] = 1; out.push({ change: c, basis: basis }) }
    })
    return out.sort(function (a, b) { return a.change.timestamp < b.change.timestamp ? 1 : a.change.timestamp > b.change.timestamp ? -1 : 0 })
  }
  /** "Appeared on B after removal from A": only from id-matched entries (oldest to newest), never a trade claim. */
  function movements(hist) {
    var byId = hist.filter(function (h) { return h.basis === 'id' }).map(function (h) { return h.change }).slice().reverse(), out = [], lastRemoval = null
    byId.forEach(function (c) {
      if (c.type === 'removed') lastRemoval = c
      else if (c.type === 'added' && lastRemoval && lastRemoval.teamCode !== c.teamCode) {
        out.push({ from: lastRemoval.teamName || lastRemoval.teamCode, to: c.teamName || c.teamCode, removedAt: lastRemoval.timestamp, appearedAt: c.timestamp }); lastRemoval = null
      }
    })
    return out
  }
  function sentence(c) {
    var t = String(c.type || '')
    if (t === 'added') return 'Added to the ' + (c.teamName || c.teamCode) + ' roster' + (c.newValue ? ' (' + c.newValue + ')' : '')
    if (t === 'removed') return 'Removed from the ' + (c.teamName || c.teamCode) + ' roster'
    if (t === 'status changed') return 'Status changed ' + (c.oldValue || '-') + ' → ' + (c.newValue || '-')
    if (t === 'position changed') return 'Position changed ' + (c.oldValue || '-') + ' → ' + (c.newValue || '-')
    if (t === 'number changed') return 'Number changed ' + (c.oldValue || '-') + ' → ' + (c.newValue || '-')
    return t + ': ' + (c.oldValue || '-') + ' → ' + (c.newValue || '-')
  }
  return { LEAGUES: LEAGUES, ID_LEAGUES: ID_LEAGUES, labelOf: labelOf, href: href, parseQuery: parseQuery, currentEntries: currentEntries, history: history, movements: movements, sentence: sentence }
})
