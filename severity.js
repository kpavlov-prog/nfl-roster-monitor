/*
 * Roster-change severity for display: HIGH / IMPORTANT / INFO. Derived at render time; logs are never rewritten.
 *
 * Every logged change already has a checker-assigned `severity` (low / medium / high): NFL scores position and
 * status, the other leagues use medium for removed / status changed, and the safety guard sets high on
 * removals it confirmed after holding a suspicious drop. The display level is the higher of
 *   by type:    removed -> HIGH;  added, status changed -> IMPORTANT;  number / position changed -> INFO
 *   by checker: high -> HIGH;  medium -> IMPORTANT;  low -> INFO
 * so nothing a checker flagged is ever shown lower than before. Source issues are not roster changes and
 * never pass through here. Unknown change types fall back to the checker's level (INFO if none).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory()
  else root.RosterSeverity = factory()
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict'
  var RANK = { info: 0, important: 1, high: 2 }
  var BY_TYPE = { 'removed': 'high', 'added': 'important', 'status changed': 'important', 'number changed': 'info', 'position changed': 'info' }
  var BY_CHECKER = { high: 'high', medium: 'important', low: 'info' }
  var LABEL = { high: 'HIGH', important: 'IMPORTANT', info: 'INFO' }

  function level(c) {
    if (!c || typeof c !== 'object') return 'info'
    var t = BY_TYPE[String(c.type || '').toLowerCase()] || 'info'
    var s = BY_CHECKER[String(c.severity || '').toLowerCase()] || 'info'
    if (c.confirmedAfterHold === true && String(c.type || '').toLowerCase() === 'removed') return 'high'
    return RANK[s] > RANK[t] ? s : t
  }
  function matches(c, filter) { return !filter || filter === 'all' || level(c) === filter }
  // the Latest Changes filter of the current page (session only; starts at All so nothing is hidden by default)
  var current = 'all'
  function setFilter(f) { current = f === 'high' || f === 'important' || f === 'info' ? f : 'all' }
  function getFilter() { return current }
  function pass(c) { return matches(c, current) }
  function label(lv) { return LABEL[lv] || 'INFO' }
  /** Badge markup (fixed strings only, safe in innerHTML templates). */
  function badge(c) { var lv = level(c); return '<span class="sev sev-' + lv + '" data-level="' + lv + '">' + LABEL[lv] + '</span>' }
  function counts(changes) { var o = { high: 0, important: 0, info: 0 }; (changes || []).forEach(function (c) { o[level(c)]++ }); return o }

  if (typeof document !== 'undefined' && document.head && !document.getElementById('sev-style')) {
    var st = document.createElement('style'); st.id = 'sev-style'
    // its own palette: not the error red / warning amber used for source issues (text label always present)
    st.textContent = '.sev{display:inline-block;padding:2px 7px;border-radius:6px;font:900 11px/1.35 Arial,sans-serif;letter-spacing:.04em;vertical-align:1px;border:1px solid}' +
      '.sev-high{color:#9f1239;background:#fff1f2;border-color:#fda4af}.sev-important{color:#92400e;background:#fffbeb;border-color:#fcd34d}.sev-info{color:#1e40af;background:#eff6ff;border-color:#bfdbfe}'
    document.head.appendChild(st)
  }
  return { level: level, matches: matches, label: label, badge: badge, counts: counts, RANK: RANK, setFilter: setFilter, getFilter: getFilter, pass: pass }
})
