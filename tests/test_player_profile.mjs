// Unit tests for player/player.js (profile identity + history attribution). Run: node --test tests/test_player_profile.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
const P = createRequire(import.meta.url)('../player/player.js')

test('URLs: NCAAB by ESPN athlete id; other leagues by team + exact name; unusable identities give no link', () => {
  assert.equal(P.href('../../', 'ncaab', { id: '5311504' }), '../../player/?league=NCAAB&id=5311504')
  assert.equal(P.href('../../', 'ncaab', { id: '' }), null)                         // no id: no NCAAB profile link (never by name)
  assert.equal(P.href('../', 'nfl', { team: 'KC', name: 'Patrick Mahomes' }), '../player/?league=NFL&team=KC&name=Patrick%20Mahomes')
  assert.equal(P.href('', 'nhl', { team: 'kc', name: 'X' }), null); assert.equal(P.href('', 'nba', { team: 'BOS', name: '' }), null); assert.equal(P.href('', 'xfl', { team: 'A', name: 'B' }), null)
})

test('query validation', () => {
  assert.deepEqual(P.parseQuery('?league=NCAAB&id=123'), { leagueKey: 'ncaab', label: 'NCAAB', mode: 'id', id: '123' })
  assert.deepEqual(P.parseQuery('?league=nfl&team=KC&name=Patrick%20Mahomes'), { leagueKey: 'nfl', label: 'NFL', mode: 'name', team: 'KC', name: 'Patrick Mahomes' })
  assert.ok(P.parseQuery('?league=NCAAB&name=Duke%20Guy').error)                   // NCAAB needs the id
  assert.ok(P.parseQuery('?league=NFL&name=X').error); assert.ok(P.parseQuery('?league=XFL&team=A&name=B').error)
  assert.ok(P.parseQuery('?league=NFL&team=<b>&name=X').error); assert.ok(P.parseQuery('?league=NFL&team=KC&name=' + 'x'.repeat(81)).error)
})

const ch = (ts, team, type, name, extra = {}) => ({ timestamp: ts, teamCode: team, teamName: team + ' Team', type, playerName: name, oldValue: '', newValue: '', ...extra })

test('name-based leagues: only that team, exact name; a same-name player elsewhere is never merged', () => {
  const id = { mode: 'name', team: 'KC', name: 'Josh Johnson' }
  const log = [ch('2026-11-20T08:00:00Z', 'KC', 'added', 'Josh Johnson'), ch('2026-11-21T08:00:00Z', 'NYJ', 'added', 'Josh Johnson'),
    ch('2026-11-22T08:00:00Z', 'KC', 'number changed', 'Josh Johnson'), ch('2026-11-22T08:00:00Z', 'KC', 'added', 'Josh Johnston'), ch('2026-11-22T09:00:00Z', 'KC', 'added', 'josh johnson')]
  const h = P.history(id, log, ['KC'])
  assert.deepEqual(h.map(x => [x.change.teamCode, x.change.type, x.basis]), [['KC', 'number changed', 'name'], ['KC', 'added', 'name']])
  assert.deepEqual(P.movements(h), [])                                               // name matches never produce a "movement"
  const cur = P.currentEntries(id, { KC: { players: [{ name: 'Josh Johnson' }] }, NYJ: { players: [{ name: 'Josh Johnson' }] } })
  assert.deepEqual(cur.map(e => e.teamCode), ['KC'])
})

test('NCAAB: id-matched on any team; old name-only entries only on the current team; movement wording only from ids', () => {
  const id = { mode: 'id', id: '501', name: 'Cameron Williams' }
  const log = [
    ch('2026-11-01T08:00:00Z', 'DUKE', 'added', 'Cameron Williams'),                          // legacy (no id), current team: name match
    ch('2026-11-02T08:00:00Z', 'KENT', 'added', 'Cameron Williams'),                          // legacy, other team: different person possible -> excluded
    ch('2026-11-10T08:00:00Z', 'UK', 'removed', 'Cameron Williams', { providerPlayerId: '501' }),
    ch('2026-11-12T08:00:00Z', 'DUKE', 'added', 'Cameron Williams', { providerPlayerId: '501' }),
    ch('2026-11-13T08:00:00Z', 'KENT', 'number changed', 'Cameron Williams', { providerPlayerId: '777' })]   // same name, other id: other person
  const h = P.history(id, log, ['DUKE'])
  assert.deepEqual(h.map(x => [x.change.teamCode, x.change.type, x.basis]), [['DUKE', 'added', 'id'], ['UK', 'removed', 'id'], ['DUKE', 'added', 'name']])
  assert.deepEqual(P.movements(h), [{ from: 'UK Team', to: 'DUKE Team', removedAt: '2026-11-10T08:00:00Z', appearedAt: '2026-11-12T08:00:00Z' }])
  const cur = P.currentEntries(id, { DUKE: { players: [{ name: 'Cameron Williams', providerPlayerId: '501' }] }, KENT: { players: [{ name: 'Cameron Williams', providerPlayerId: '777' }] } })
  assert.deepEqual(cur.map(e => e.teamCode), ['DUKE'])
})

test('history wording is factual (no trade / transfer / signing claims)', () => {
  const words = ['added', 'removed', 'status changed', 'position changed', 'number changed'].map(t => P.sentence(ch('t', 'BOS', t, 'X', { oldValue: 'A', newValue: 'B' })))
  assert.deepEqual(words, ['Added to the BOS Team roster (B)', 'Removed from the BOS Team roster', 'Status changed A → B', 'Position changed A → B', 'Number changed A → B'])
  assert.ok(!/trade|transfer|sign/i.test(words.join(' ')))
})
