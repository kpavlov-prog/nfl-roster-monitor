/*
 * League-page add-ons shared by all seven roster dashboards. Loaded in <head> (after watchlist.js and
 * severity.js) so window.RosterPage exists before the page's data arrives; the DOM parts start on
 * DOMContentLoaded, when the page's own script and globals (selectedCode, statusRows) exist.
 *
 *   Deep links   leagues/<league>/?team=<CODE>  opens that team. CODE is the roster monitor's own team code
 *                (the data file name, e.g. KC, BOS, TA_M, L_MD). Matching is exact (letter case aside); an
 *                unknown code shows a notice and the page's default team - never a "similar" team. Selecting
 *                another team updates the URL with history.replaceState (no extra back-button entries).
 *                The page calls RosterPage.initialTeam(statusRows, selectedCode) once its team list is loaded.
 *   Watch star   ☆ / ★ next to the selected team's title (RosterWatch, watchlist.js). The page re-renders its
 *                title on every selection; a MutationObserver puts the star back, so the pages need no edits.
 *   Players      roster names in the selected-team panel link to the player profile (player/player.js rules:
 *                NCAAB by ESPN athlete id from data-pid, other leagues by team + exact name).
 *   Freshness    next to the status line: "⚠ Scheduled refresh late / overdue" when the league's last successful run
 *                (summary.lastRunFinished) is older than the cadence allows (freshness.js). Shown only when late.
 *   Severity     All / High / Important / Info filter above Latest Changes (RosterSeverity, severity.js); the page
 *                filters its own list before slicing it, so the unchecked total and "Checked" buttons stay correct.
 *
 * The pages' globals are read here, never replaced.
 */
(function () {
  'use strict'
  var requested = null
  try { requested = new URLSearchParams(location.search).get('team') } catch (e) { /* no query */ }
  var used = false, notice = null

  function setTeamParam(code) {
    try {
      var q = new URLSearchParams(location.search)
      if (code) q.set('team', code); else q.delete('team')
      var s = q.toString(), url = location.pathname + (s ? '?' + s : '') + location.hash
      if (url !== location.pathname + location.search + location.hash) history.replaceState(history.state, '', url)
    } catch (e) { /* URL stays as it was */ }
  }
  /** The team the page should open first: ?team=CODE if that exact code is in the list, else the page's own default. */
  function initialTeam(rows, current) {
    if (used) return current
    used = true
    if (!requested || !Array.isArray(rows)) return current
    var want = String(requested).trim()
    var hit = rows.filter(function (r) { return r && r.teamCode === want })[0] ||
              rows.filter(function (r) { return r && String(r.teamCode).toUpperCase() === want.toUpperCase() })[0]    // letter case only
    if (hit) { if (hit.teamCode !== requested) setTeamParam(hit.teamCode); return hit.teamCode }
    notice = 'Team "' + want.slice(0, 20) + '" is not in the current team list, so the default team is shown.'
    setTeamParam(null)
    return current
  }
  window.RosterPage = { initialTeam: initialTeam, requestedTeam: function () { return requested } }

  function start() {
    var W = window.RosterWatch, key = document.body && document.body.getAttribute('data-sport')
    var label = W && W.leagueLabel(key), title = document.getElementById('selectedTitle')
    if (!W || !label || !title) return

    var css = '.watch-star{display:inline-flex;align-items:center;justify-content:center;width:44px;height:44px;margin:0 0 0 8px;padding:0;border-radius:12px;' +
      'border:1px solid #cbd5e1;background:#fff;color:#64748b;font-size:24px;line-height:1;cursor:pointer;vertical-align:middle}' +
      '.watch-star:hover{background:#f8fafc}.watch-star[aria-pressed="true"]{color:#d97706;border-color:#f59e0b;background:#fffbeb}' +
      '.watch-star:focus-visible{outline:3px solid #2563eb;outline-offset:2px}' +
      '.rp-notice{margin-top:10px;padding:9px 12px;border-radius:12px;background:#fef3c7;color:#92400e;font-size:13px;font-weight:700}'
    var style = document.createElement('style'); style.textContent = css; document.head.appendChild(style)

    // the page's own top-level `let` bindings (classic scripts share them)
    function code() { try { return typeof selectedCode === 'string' ? selectedCode : null } catch (e) { return null } }   // eslint-disable-line no-undef
    function row(c) { try { return (Array.isArray(statusRows) ? statusRows : []).filter(function (r) { return r && r.teamCode === c })[0] || null } catch (e) { return null } }   // eslint-disable-line no-undef

    var lastCode = null
    function mount() {
      var c = code(), r = c && row(c), old = title.querySelector('.watch-star')
      if (!r) { if (old) old.remove(); return }
      // the URL follows the selection (the first render keeps whatever the visitor opened)
      if (lastCode !== null && c !== lastCode) setTeamParam(c)
      lastCode = c
      if (notice) {
        var n = document.createElement('div'); n.className = 'rp-notice'; n.setAttribute('role', 'status'); n.textContent = notice
        var anchor = document.querySelector('.status-row') || title; anchor.parentNode.insertBefore(n, anchor.nextSibling); notice = null
      }
      var on = W.has(W.read(localStorage), label, c), name = r.teamName || c
      var b = old || document.createElement('button')
      b.type = 'button'; b.className = 'watch-star'; b.dataset.team = c
      b.textContent = on ? '★' : '☆'
      b.setAttribute('aria-pressed', String(on))
      b.setAttribute('aria-label', (on ? 'Stop watching ' : 'Watch ') + name)
      b.title = on ? 'Watching ' + name + ' (shown in My Teams on the Sports Hub)' : 'Watch ' + name
      if (!old) {
        b.addEventListener('click', function (e) {
          e.stopPropagation()
          var t = b.dataset.team; W.write(localStorage, W.toggle(W.read(localStorage), label, t, Date.now())); mount()
        })
        title.appendChild(b)
      }
    }
    new MutationObserver(function () { if (!title.querySelector('.watch-star') || title.querySelector('.watch-star').dataset.team !== code()) mount() })
      .observe(title, { childList: true, subtree: true, characterData: true })
    window.addEventListener('storage', function (e) { if (e.key === W.KEY) mount() })
    mount()

    // ---------------------------------------------------------------- freshness (derived, never stored)
    var statusEl = document.getElementById('status')
    if (statusEl && window.RosterFreshness) {
      var fs = document.createElement('style'); fs.textContent = '.rp-fresh{display:inline-block;margin-left:10px;padding:2px 9px;border-radius:999px;background:#fef3c7;color:#92400e;font-size:12px;font-weight:800}'; document.head.appendChild(fs)
      var fresh = function () {
        var iso = null; try { iso = typeof summary === 'object' && summary ? summary.lastRunFinished : null } catch (e) { iso = null }   // eslint-disable-line no-undef
        var old = statusEl.parentNode.querySelector('.rp-fresh')
        if (!iso) { if (old) old.remove(); return }
        var f = window.RosterFreshness.state(iso, 'roster', Date.now())
        if (f.state === 'ok') { if (old) old.remove(); return }
        var chip = old || document.createElement('span'); chip.className = 'rp-fresh'; chip.setAttribute('role', 'status')
        chip.textContent = window.RosterFreshness.notice(f)
        chip.title = 'Last successful check ' + window.RosterFreshness.ageText(f.ageMs) + '. The data shown is from that check; the scheduled refresh has not landed yet.'
        if (!old) statusEl.parentNode.insertBefore(chip, statusEl.nextSibling)
      }
      new MutationObserver(fresh).observe(statusEl, { childList: true, characterData: true, subtree: true })
      setInterval(fresh, 5 * 60e3); fresh()
    }

    // ---------------------------------------------------------------- player profile links
    var teamBox = document.getElementById('selectedTeam')
    if (teamBox && window.RosterPlayer) {
      var linkify = function () {
        teamBox.querySelectorAll('.player-name:not([data-linked])').forEach(function (n) {
          n.setAttribute('data-linked', '1')
          var text = n.textContent, h = window.RosterPlayer.href('../../', key, key === 'ncaab' ? { id: n.getAttribute('data-pid') } : { team: code(), name: text.trim() })
          if (!h) return
          var a = document.createElement('a'); a.href = h; a.className = 'player-link'; a.textContent = text; n.textContent = ''; n.appendChild(a)
        })
      }
      var ps = document.createElement('style'); ps.textContent = 'a.player-link{color:inherit;text-decoration:none}a.player-link:hover{text-decoration:underline}a.player-link:focus-visible{outline:3px solid #2563eb;outline-offset:2px;border-radius:4px}'; document.head.appendChild(ps)
      new MutationObserver(linkify).observe(teamBox, { childList: true, subtree: true })
      linkify()
    }

    // ---------------------------------------------------------------- severity filter for Latest Changes
    // The page filters its own list before it slices it (so "High" means the latest High changes), through
    // RosterSeverity.pass; its "Checked" buttons index that same filtered list. The unchecked total stays unfiltered.
    var list = document.getElementById('latestChanges')
    if (list && window.RosterSeverity) {
      var RS = window.RosterSeverity
      var sevCss = '.sev-filter{display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin:0 0 10px}' +
        '.sev-filter button{min-height:36px;padding:6px 12px;border-radius:999px;border:1px solid #cbd5e1;background:#fff;color:#334155;font:800 12px Arial,sans-serif;cursor:pointer}' +
        '.sev-filter button[aria-pressed="true"]{background:#0f172a;border-color:#0f172a;color:#fff}' +
        '.sev-filter button:focus-visible{outline:3px solid #2563eb;outline-offset:2px}.sev-filter .sev-note{color:#64748b;font-size:12px}'
      var s2 = document.createElement('style'); s2.textContent = sevCss; document.head.appendChild(s2)
      var bar = document.createElement('div'), note = document.createElement('span')
      bar.className = 'sev-filter'; bar.setAttribute('role', 'group'); bar.setAttribute('aria-label', 'Filter changes by severity')
      var rerender = function () {
        try { if (typeof renderChangePanels === 'function') renderChangePanels(); else if (typeof renderChanges === 'function') renderChanges() } catch (e) { /* page not loaded yet */ }   // eslint-disable-line no-undef
      }
      ;[['all', 'All'], ['high', 'High'], ['important', 'Important'], ['info', 'Info']].forEach(function (f) {
        var btn = document.createElement('button'); btn.type = 'button'; btn.dataset.sev = f[0]; btn.textContent = f[1]; btn.setAttribute('aria-pressed', String(f[0] === RS.getFilter()))
        btn.addEventListener('click', function () {
          RS.setFilter(f[0])
          bar.querySelectorAll('button').forEach(function (x) { x.setAttribute('aria-pressed', String(x.dataset.sev === RS.getFilter())) })
          rerender()
        })
        bar.appendChild(btn)
      })
      note.className = 'sev-note'; note.setAttribute('aria-live', 'polite'); bar.appendChild(note)
      list.parentNode.insertBefore(bar, list)
      var describe = function () { var f = RS.getFilter(); note.textContent = f === 'all' ? '' : RS.label(f) + ' only: ' + list.querySelectorAll('.change-item').length + ' shown' }
      new MutationObserver(describe).observe(list, { childList: true })
    }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start()
})()
