/*
 * League-page add-ons shared by all seven roster dashboards (loaded after the page's own script).
 *
 *   Watch star   ☆ / ★ next to the selected team's title (RosterWatch, watchlist.js). The page re-renders its
 *                title on every selection; a MutationObserver puts the star back, so the pages need no edits.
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
})()
