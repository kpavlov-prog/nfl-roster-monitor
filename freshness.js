/*
 * Data freshness, derived at display time (never stored): OK / LATE / OVERDUE.
 *
 * Thresholds follow each job's cadence plus GitHub's observed scheduler delay (scheduled runs have started
 * 8-12 hours late). Daily roster checks: OK under 30 h, LATE 30-40 h, OVERDUE over 40 h. Games schedule
 * (every 6 h): OK under 10 h, LATE 10-14 h, OVERDUE over 14 h. A late state means "the scheduled refresh has
 * not landed yet" - it does not mean the data is wrong, and the wording says so.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory()
  else root.RosterFreshness = factory()
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict'
  var H = 3600e3
  var THRESHOLDS = { roster: { late: 30 * H, overdue: 40 * H }, events: { late: 10 * H, overdue: 14 * H } }
  var TEXT = { ok: 'Up to date', late: 'Scheduled refresh late', overdue: 'Scheduled refresh overdue', unknown: 'No successful check recorded', future: 'Check time is in the future' }

  /** { state: ok|late|overdue|unknown, ageMs, text } for the last successful run time `iso`. */
  function state(iso, kind, nowMs) {
    var t = THRESHOLDS[kind] || THRESHOLDS.roster, ms = typeof iso === 'string' ? Date.parse(iso) : NaN
    if (isNaN(ms)) return { state: 'unknown', ageMs: null, text: TEXT.unknown }
    var age = nowMs - ms
    if (age < -10 * 60e3) return { state: 'unknown', ageMs: age, text: TEXT.future }      // clock skew or a bad stamp: never "fresh"
    var s = age > t.overdue ? 'overdue' : age > t.late ? 'late' : 'ok'
    return { state: s, ageMs: Math.max(0, age), text: TEXT[s] }
  }
  function ageText(ms) {
    if (ms === null || ms === undefined || isNaN(ms)) return '–'
    var m = Math.floor(ms / 60e3)
    if (m < 1) return 'just now'
    if (m < 60) return m + ' min ago'
    var h = Math.floor(m / 60)
    if (h < 48) return h + 'h ' + (m % 60 ? (m % 60) + 'min ' : '') + 'ago'
    return Math.floor(h / 24) + ' days ago'
  }
  /** Short status label, never colour-only: "OK", "⚠ LATE", "⚠ OVERDUE", "? UNKNOWN". */
  function badgeText(s) { return s === 'ok' ? 'OK' : s === 'late' ? '⚠ LATE' : s === 'overdue' ? '⚠ OVERDUE' : '? UNKNOWN' }
  /** Compact one-line notice for a status line: "⚠ Scheduled refresh overdue · 45h 10min ago" ("" when OK). */
  function notice(f) {
    if (!f || f.state === 'ok') return ''
    return (f.state === 'unknown' ? '? ' : '⚠ ') + f.text + (f.state !== 'unknown' && f.ageMs !== null ? ' · ' + ageText(f.ageMs) : '')
  }
  return { THRESHOLDS: THRESHOLDS, state: state, ageText: ageText, badgeText: badgeText, notice: notice, TEXT: TEXT }
})
