// Unit tests for ops-metrics.js (Sports Hub KPI cards + Needs attention). Run: node --test tests/test_ops_metrics.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
const req = createRequire(import.meta.url)
const M = req('../ops-metrics.js'), G = req('../events/games.js'), S = req('../severity.js'), W = req('../watchlist.js'), F = req('../freshness.js')
const deps = { dayKey: G.dayKey, section: G.section, level: S.level, changeId: W.changeId, fresh: F.state }
const NOW = Date.parse('2026-12-01T15:00:00Z'), H = 3600e3, iso = ms => new Date(ms).toISOString()
const team = (id, code, name) => ({ id: String(id), code, name, shortName: name, logo: '', monitored: true, rosterCode: code })
const ev = (id, lg, startMs, state, extra = {}) => ({ eventId: String(id), leagueKey: lg, league: lg.toUpperCase(), startMs, state, postponed: false, cancelled: false,
  home: team(1, 'HOM', 'Home U'), away: team(2, 'AWY', 'Away U'), neutralSite: false, ...extra })
const fresh = () => Object.fromEntries(['nfl', 'ncaaf', 'nba', 'wnba', 'ncaab', 'mlb', 'nhl'].map(k => [k, { lastRunFinished: iso(NOW - 2 * H) }]))
const base = (over = {}) => ({ events: [], eventsDoc: { generatedAt: iso(NOW - H) }, recent: {}, summary: fresh(), status: {}, watched: [], checked: {}, teamRows: [], failed: [], now: NOW, offset: 0, ...over })
const kpi = (out, id) => out.kpis.find(k => k.id === id)

test('games: live count and today split (live / upcoming / final / off), in the chosen zone', () => {
  const events = [ev(1, 'nba', NOW - H, 'in'), ev(2, 'ncaab', NOW + 2 * H, 'pre'), ev(3, 'nhl', NOW - 4 * H, 'post'),
    ev(4, 'nfl', NOW + 3 * H, 'pre', { postponed: true }), ev(5, 'nba', NOW + 30 * H, 'pre'), ev(6, 'ncaab', Date.parse('2026-12-02T03:00:00Z'), 'pre')]
  const g = M.compute(base({ events }), deps)
  assert.deepEqual([kpi(g, 'live').value, kpi(g, 'live').sub, kpi(g, 'live').level], ['1', 'NBA', 'live'])
  assert.deepEqual([kpi(g, 'today').value, kpi(g, 'today').sub], ['4', '1 live · 1 upcoming · 1 final · 1 off'])
  // EST: 03:00Z on 2 Dec is 22:00 on 1 Dec -> counted today; the zone follows the picker
  assert.equal(kpi(M.compute(base({ events, offset: -300 }), deps), 'today').value, '5')
  assert.equal(kpi(g, 'today').href, 'events/?date=2026-12-01')
})

test('no schedule: no game cards (never a fake zero) and a load problem in Needs attention', () => {
  const g = M.compute(base({ eventsDoc: null, failed: ['Games schedule'] }), deps)
  assert.equal(kpi(g, 'live'), undefined); assert.equal(kpi(g, 'today'), undefined)
  assert.ok(g.attention.some(a => a.text === 'Could not load: Games schedule'))
  assert.ok(g.attention.some(a => a.text === 'Games schedule: could not be loaded'))
})

test('roster changes today and unchecked high severity; checked changes drop out; truncated files give N+', () => {
  const high = { timestamp: iso(NOW - H), teamCode: 'BOS', playerName: 'A', type: 'removed', oldValue: 'ACTIVE', newValue: '' }
  const today = { timestamp: iso(NOW - 2 * H), teamCode: 'BOS', playerName: 'B', type: 'added', oldValue: '', newValue: 'ACTIVE', severity: 'low' }
  const old = { timestamp: iso(NOW - 3 * 24 * H), teamCode: 'NY', playerName: 'C', type: 'added', oldValue: '', newValue: 'ACTIVE', severity: 'low' }
  const recent = { nba: { windowDays: 14, truncated: false, changes: [high, today, old] } }
  assert.equal(S.level(high), 'high')
  let g = M.compute(base({ recent }), deps)
  assert.deepEqual([kpi(g, 'changes').value, kpi(g, 'changes').sub], ['2', '1 of 7 leagues reporting'])
  assert.deepEqual([kpi(g, 'high').value, kpi(g, 'high').sub, kpi(g, 'high').level], ['1', 'Unchecked · last 14 days', 'high'])
  assert.equal(g.attention[0].level, 'high'); assert.match(g.attention[0].text, /^1 unchecked high-severity roster change$/)
  g = M.compute(base({ recent, checked: { nba: new Set([W.changeId(high)]) } }), deps)
  assert.equal(kpi(g, 'high').value, '0'); assert.ok(!g.attention.some(a => a.level === 'high'))
  g = M.compute(base({ recent: { nba: { windowDays: 14, truncated: true, changes: [high, today] } } }), deps)      // all kept changes are from today
  assert.equal(kpi(g, 'changes').value, '2+')
  assert.equal(kpi(M.compute(base(), deps), 'changes'), undefined)                                                   // no recent-changes file: card left out
})

test('watched teams: count, teams with unchecked changes, their postponed / cancelled games', () => {
  const watched = [{ league: 'NBA', teamCode: 'HOM' }, { league: 'NCAAB', teamCode: 'DUKE' }]
  const teamRows = [{ found: true, league: 'NBA', leagueKey: 'nba', teamCode: 'HOM', teamName: 'Home U', unchecked: 3 }, { found: true, league: 'NCAAB', leagueKey: 'ncaab', teamCode: 'DUKE', teamName: 'Duke', unchecked: 0 }]
  const events = [ev(1, 'nba', NOW + 5 * H, 'pre', { cancelled: true }), ev(2, 'nhl', NOW + 5 * H, 'pre', { postponed: true })]   // the NHL one is not watched
  const g = M.compute(base({ watched, teamRows, events }), deps)
  assert.deepEqual([kpi(g, 'watched').value, kpi(g, 'watched').sub], ['2', '1 with unchecked changes'])
  assert.ok(g.attention.some(a => a.text === 'Home U (NBA): 3 unchecked changes' && a.href === 'leagues/nba/?team=HOM'))
  assert.deepEqual(g.attention.filter(a => /^Cancelled|^Postponed/.test(a.text)).map(a => a.text), ['Cancelled: Away U @ Home U (NBA)'])
  assert.equal(kpi(M.compute(base(), deps), 'watched').sub, 'None yet')
})

test('data health: 8 feeds with the shared freshness rule; late / overdue / missing appear in Needs attention', () => {
  let g = M.compute(base(), deps)
  assert.deepEqual([kpi(g, 'health').value, kpi(g, 'health').sub, kpi(g, 'health').level], ['8/8', 'All feeds up to date', 'ok'])
  const summary = fresh(); summary.nfl = { lastRunFinished: iso(NOW - 35 * H) }; summary.mlb = { lastRunFinished: iso(NOW - 45 * H) }; delete summary.nhl
  g = M.compute(base({ summary }), deps)
  assert.deepEqual([kpi(g, 'health').value, kpi(g, 'health').sub, kpi(g, 'health').level], ['5/8', '1 late · 1 overdue · 1 unknown', 'warn'])
  assert.deepEqual(g.attention.map(a => a.text), ['MLB rosters: scheduled refresh overdue', 'NHL rosters: could not be loaded', 'NFL rosters: scheduled refresh late'])   // warn before info
})

test('all clear: no attention items when everything is fresh, checked and issue-free', () => {
  const g = M.compute(base({ events: [ev(1, 'nba', NOW + H, 'pre')], recent: { nba: { windowDays: 14, truncated: false, changes: [] } } }), deps)
  assert.deepEqual(g.attention, [])
  assert.deepEqual(g.kpis.map(k => k.id), ['live', 'today', 'changes', 'high', 'watched', 'health'])          // the recommended order
})

test('source issues counted from the status files', () => {
  const g = M.compute(base({ status: { ncaab: [{ teamCode: 'UL', sourceIssue: 'x' }, { teamCode: 'DUKE' }], nfl: [{ teamCode: 'KC', lastError: 'HTTP 500' }] } }), deps)
  assert.ok(g.attention.some(a => a.text === '2 teams with a source issue in the last roster check' && a.href === '#opsIssues'))
})
