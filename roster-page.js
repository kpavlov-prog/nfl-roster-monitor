/*
 * League-page add-ons shared by all seven roster dashboards (loaded after the page's own script).
 *
 *   Watch star   ☆ / ★ next to the selected team's title (RosterWatch, watchlist.js). The page re-renders its
 *                title on every selection; a MutationObserver puts the star back, so the pages need no edits.
 *   Severity     All / High / Important / Info filter above Latest Changes (RosterSeverity, severity.js); the page
 *                filters its own list before slicing it, so the unchecked total and "Checked" buttons stay correct.
 *
 * The pages keep their own globals (selectedCode, statusRows); they are read here, never replaced.
 */
(function () {
  'use strict'
  var W = window.RosterWatch, key = document.body && document.body.getAttribute('data-sport')
  var label = W && W.leagueLabel(key), title = document.getElementById('selectedTitle')
  if (!W || !label || !title) return

  var css = '.watch-star{display:inline-flex;align-items:center;justify-content:center;width:44px;height:44px;margin:0 0 0 8px;padding:0;border-radius:12px;' +
    'border:1px solid #cbd5e1;background:#fff;color:#64748b;font-size:24px;line-height:1;cursor:pointer;vertical-align:middle}' +
    '.watch-star:hover{background:#f8fafc}.watch-star[aria-pressed="true"]{color:#d97706;border-color:#f59e0b;background:#fffbeb}' +
    '.watch-star:focus-visible{outline:3px solid #2563eb;outline-offset:2px}'
  var style = document.createElement('style'); style.textContent = css; document.head.appendChild(style)

  // the page's own top-level `let` bindings (classic scripts share them); undefined until the page has them
  function code() { try { return typeof selectedCode === 'string' ? selectedCode : null } catch (e) { return null } }   // eslint-disable-line no-undef
  function row(c) { try { return (Array.isArray(statusRows) ? statusRows : []).filter(function (r) { return r && r.teamCode === c })[0] || null } catch (e) { return null } }   // eslint-disable-line no-undef

  function mount() {
    var c = code(), r = c && row(c), old = title.querySelector('.watch-star')
    if (!r) { if (old) old.remove(); return }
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

  // ------------------------------------------------------------------ severity filter for Latest Changes
  // The page filters its own list before it slices it (so "High" means the latest High changes), through
  // RosterSeverity.pass; its "Checked" buttons index that same filtered list. The unchecked total stays unfiltered.
  var list = document.getElementById('latestChanges')
  if (list && window.RosterSeverity) {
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
      var b = document.createElement('button'); b.type = 'button'; b.dataset.sev = f[0]; b.textContent = f[1]; b.setAttribute('aria-pressed', String(f[0] === RosterSeverity.getFilter()))
      b.addEventListener('click', function () {
        RosterSeverity.setFilter(f[0])
        bar.querySelectorAll('button').forEach(function (x) { x.setAttribute('aria-pressed', String(x.dataset.sev === RosterSeverity.getFilter())) })
        rerender()
      })
      bar.appendChild(b)
    })
    note.className = 'sev-note'; note.setAttribute('aria-live', 'polite'); bar.appendChild(note)
    list.parentNode.insertBefore(bar, list)
    var describe = function () { var f = RosterSeverity.getFilter(); note.textContent = f === 'all' ? '' : RosterSeverity.label(f) + ' only: ' + list.querySelectorAll('.change-item').length + ' shown' }
    new MutationObserver(describe).observe(list, { childList: true })
  }
})()
