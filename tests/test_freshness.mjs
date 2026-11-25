// Unit tests for freshness.js (OK / LATE / OVERDUE, derived at display time). Run: node --test tests/test_freshness.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
const F = createRequire(import.meta.url)('../freshness.js')
const NOW = Date.parse('2026-11-25T18:00:00Z'), ago = h => new Date(NOW - h * 3600e3).toISOString()

test('daily roster checks: OK under 30 h, LATE 30-40 h, OVERDUE over 40 h', () => {
  assert.equal(F.state(ago(2), 'roster', NOW).state, 'ok'); assert.equal(F.state(ago(29.9), 'roster', NOW).state, 'ok')
  assert.equal(F.state(ago(30.1), 'roster', NOW).state, 'late'); assert.equal(F.state(ago(40), 'roster', NOW).state, 'late')
  assert.equal(F.state(ago(40.1), 'roster', NOW).state, 'overdue')
  assert.equal(F.state(ago(45), 'roster', NOW).text, 'Scheduled refresh overdue')      // wording never says the data is invalid
})

test('Games schedule (every 6 h): OK under 10 h, LATE 10-14 h, OVERDUE over 14 h', () => {
  assert.equal(F.state(ago(9.9), 'events', NOW).state, 'ok'); assert.equal(F.state(ago(12), 'events', NOW).state, 'late'); assert.equal(F.state(ago(14.5), 'events', NOW).state, 'overdue')
})

test('missing, invalid and future timestamps are UNKNOWN, never fresh', () => {
  for (const bad of [undefined, null, '', 'yesterday', 42]) assert.equal(F.state(bad, 'roster', NOW).state, 'unknown')
  const fut = F.state(new Date(NOW + 3 * 3600e3).toISOString(), 'roster', NOW)
  assert.deepEqual([fut.state, fut.text], ['unknown', 'Check time is in the future'])
  assert.equal(F.state(new Date(NOW + 5 * 60e3).toISOString(), 'roster', NOW).state, 'ok')        // small clock skew tolerated
})

test('age text and non-colour badges', () => {
  assert.equal(F.ageText(30e3), 'just now'); assert.equal(F.ageText(12 * 60e3), '12 min ago'); assert.equal(F.ageText(31 * 3600e3 + 5 * 60e3), '31h 5min ago')
  assert.equal(F.ageText(3 * 86400e3), '3 days ago'); assert.equal(F.ageText(null), '–')
  assert.deepEqual(['ok', 'late', 'overdue', 'unknown'].map(F.badgeText), ['OK', '⚠ LATE', '⚠ OVERDUE', '? UNKNOWN'])
})

test('compact status-line notice', () => {
  assert.equal(F.notice(F.state(ago(2), 'roster', NOW)), '')
  assert.equal(F.notice(F.state(ago(45.5), 'roster', NOW)), '⚠ Scheduled refresh overdue · 45h 30min ago')
  assert.equal(F.notice(F.state(ago(12), 'events', NOW)), '⚠ Scheduled refresh late · 12h ago')
  assert.equal(F.notice(F.state(new Date(NOW + 3 * 3600e3).toISOString(), 'roster', NOW)), '? Check time is in the future')
})
