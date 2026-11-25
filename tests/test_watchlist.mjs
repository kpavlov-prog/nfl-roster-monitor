// Unit tests for watchlist.js (team watchlist + "My Teams" aggregation). Run: node --test tests/test_watchlist.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
const W = createRequire(import.meta.url)('../watchlist.js')
const mem = (v = null) => ({ v, getItem() { return this.v }, setItem(k, val) { this.k = k; this.v = val } })

test('star / unstar by {league, teamCode}; stored ids only; persists through storage', () => {
  const s = mem()
  let list = W.toggle(W.read(s), 'NBA', 'BOS', 1)
  list = W.toggle(list, 'NCAAB', 'TA_M', 2)
  W.write(s, list)
  assert.equal(s.k, 'roster-monitor-watched-teams')
  assert.deepEqual(JSON.parse(s.v), [{ league: 'NBA', teamCode: 'BOS', addedAt: 1 }, { league: 'NCAAB', teamCode: 'TA_M', addedAt: 2 }])
  assert.ok(W.has(W.read(s), 'NCAAB', 'TA_M'))
  assert.deepEqual(W.toggle(W.read(s), 'NBA', 'BOS', 3).map(e => e.teamCode), ['TA_M'])   // unstar
})

test('corrupted storage recovers to empty; invalid and duplicate entries are dropped', () => {
  for (const bad of ['{oops', '"str"', '{"a":1}', 'null']) assert.deepEqual(W.read(mem(bad)), [])
  assert.deepEqual(W.read({ getItem() { throw new Error('denied') } }), [])
  const v = JSON.stringify([{ league: 'NBA', teamCode: 'BOS' }, { league: 'NBA', teamCode: 'BOS', addedAt: 5 }, { league: 'XFL', teamCode: 'A' },
    { league: 'NFL', teamCode: 'kc' }, { league: 'NFL', teamCode: '<script>' }, { league: 'NFL', teamCode: 'KC', name: 'extra field ignored' }, 7])
  assert.deepEqual(W.read(mem(v)), [{ league: 'NBA', teamCode: 'BOS', addedAt: 0 }, { league: 'NFL', teamCode: 'KC', addedAt: 0 }])
  assert.deepEqual(W.toggle([], 'XFL', 'A', 1), [])                     // unknown league: unchanged
  assert.deepEqual(W.toggle([], 'NBA', 'bos', 1), [])                   // codes are exact, no case folding
})

test('league page "Checked" keys and change identity match the pages', () => {
  assert.equal(W.checkedKey('nfl'), 'checkedChanges'); assert.equal(W.checkedKey('ncaab'), 'ncaab_checked_changes')
  assert.equal(W.changeId({ timestamp: 't', teamCode: 'BOS', type: 'added', playerName: 'A B' }), 't|BOS|added|A B||')
  assert.deepEqual([...W.readChecked(mem('["x","y"]'), 'nba')], ['x', 'y']); assert.equal(W.readChecked(mem('{bad'), 'nba').size, 0)
})

const NOW = Date.parse('2026-11-25T18:00:00Z')
const data = () => ({
  nowMs: NOW,
  status: { nba: [{ teamCode: 'BOS', teamName: 'Boston Celtics', checkedAt: '2026-11-25T08:45:00Z', sourceIssue: '' }],
    ncaab: [{ teamCode: 'UL', teamName: "Louisiana Ragin' Cajuns", checkedAt: '', sourceIssue: 'fetch_error', lastError: 'Both ESPN roster APIs failed', logo: 'https://x/309.png' },
      { teamCode: 'DUKE', teamName: 'Duke Blue Devils', checkedAt: '2026-11-25T09:31:00Z', sourceIssue: '', logo: 'https://x/150.png' }] },
  events: [
    { leagueKey: 'nba', state: 'post', startMs: NOW - 20 * 3600e3, home: { rosterCode: 'BOS' }, away: { rosterCode: 'NY' } },
    { leagueKey: 'nba', state: 'pre', startMs: NOW + 26 * 3600e3, home: { rosterCode: 'MIA' }, away: { rosterCode: 'BOS' } },
    { leagueKey: 'nba', state: 'pre', startMs: NOW + 2 * 3600e3, postponed: true, home: { rosterCode: 'BOS' }, away: { rosterCode: 'NY' } },
    { leagueKey: 'ncaab', state: 'in', startMs: NOW - 3600e3, home: { rosterCode: 'DUKE' }, away: { rosterCode: null } },
    { leagueKey: 'nhl', state: 'in', startMs: NOW - 3600e3, home: { rosterCode: 'BOS' }, away: { rosterCode: 'TOR' } }],     // same code, other league: never mixed up
  changes: { 'NBA|BOS': [{ timestamp: 'a', teamCode: 'BOS', type: 'added', playerName: 'X' }, { timestamp: 'b', teamCode: 'BOS', type: 'removed', playerName: 'Y' }] },
  checked: { nba: new Set(['a|BOS|added|X||']) } })

test('My Teams: status, unchecked count, live and next game from data already loaded', () => {
  const rows = W.aggregate([{ league: 'NBA', teamCode: 'BOS' }, { league: 'NCAAB', teamCode: 'DUKE' }, { league: 'NCAAB', teamCode: 'UL' }], data())
  const [bos, duke, ul] = rows
  assert.deepEqual([bos.found, bos.teamName, bos.unchecked, bos.liveGame, bos.nextGame && bos.nextGame.startMs], [true, 'Boston Celtics', 1, null, NOW + 26 * 3600e3])
  assert.deepEqual([duke.liveGame && duke.liveGame.state, duke.logo, duke.unchecked], ['in', 'https://x/150.png', null])   // no log loaded: unknown, not 0
  assert.deepEqual([ul.sourceIssue, ul.lastError, ul.liveGame, ul.nextGame], ['fetch_error', 'Both ESPN roster APIs failed', null, null])
})

test('My Teams: a watched team no longer in the list is reported, never re-mapped', () => {
  const [con] = W.aggregate([{ league: 'WNBA', teamCode: 'CON' }], { ...data(), status: { wnba: [{ teamCode: 'HOU', teamName: 'Houston Comets' }] } })
  assert.deepEqual([con.found, con.teamName, con.liveGame, con.nextGame], [false, 'CON', null, null])
})
