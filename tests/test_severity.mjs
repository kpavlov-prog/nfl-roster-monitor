// Unit tests for severity.js (display-level roster-change severity). Run: node --test tests/test_severity.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { readFileSync, existsSync } from 'node:fs'
const S = createRequire(import.meta.url)('../severity.js')

test('type mapping: removed HIGH, added/status IMPORTANT, number/position INFO', () => {
  assert.equal(S.level({ type: 'removed', severity: 'medium' }), 'high')
  assert.equal(S.level({ type: 'added', severity: 'low' }), 'important')
  assert.equal(S.level({ type: 'status changed', severity: 'medium' }), 'important')
  assert.equal(S.level({ type: 'number changed', severity: 'low' }), 'info')
  assert.equal(S.level({ type: 'position changed', severity: 'low' }), 'info')
})

test('a checker-flagged change is never shown lower than the checker said', () => {
  assert.equal(S.level({ type: 'status changed', severity: 'high' }), 'high')      // NFL weighted model (e.g. QB to IR)
  assert.equal(S.level({ type: 'number changed', severity: 'medium' }), 'important')
  assert.equal(S.level({ type: 'added', severity: 'high' }), 'high')
  assert.equal(S.level({ type: 'removed', severity: 'low', confirmedAfterHold: true }), 'high')   // safety-guard confirmed removal
})

test('unknown or missing fields degrade safely; filter and counts', () => {
  assert.equal(S.level({}), 'info'); assert.equal(S.level(null), 'info'); assert.equal(S.level({ type: 'renamed', severity: 'medium' }), 'important')
  assert.equal(S.badge({ type: 'removed' }), '<span class="sev sev-high" data-level="high">HIGH</span>')
  const cs = [{ type: 'removed' }, { type: 'added' }, { type: 'number changed' }, { type: 'added' }]
  assert.deepEqual(S.counts(cs), { high: 1, important: 2, info: 1 })
  assert.deepEqual(cs.filter(c => S.matches(c, 'important')).length, 2); assert.equal(cs.filter(c => S.matches(c, 'all')).length, 4)
})

test('every change type actually present in the league logs maps to a defined level', () => {
  const seen = new Set()
  for (const lg of ['nfl', 'ncaaf', 'nba', 'wnba', 'mlb', 'nhl', 'ncaab']) {
    const p = new URL(`../logs/${lg}/all_changes.json`, import.meta.url)
    if (!existsSync(p)) continue
    for (const c of JSON.parse(readFileSync(p, 'utf8')).slice(0, 20000)) seen.add(c.type)
  }
  for (const t of seen) assert.ok(['removed', 'added', 'status changed', 'number changed', 'position changed'].includes(t), t)
})
