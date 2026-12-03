/*
 * Sports Hub "Operations" section: KPI cards and Needs attention (ops-metrics.js), My Teams, Live / starting soon,
 * Latest important changes, Source issues, Data health. Read-only: it only shows what the league data and the Games schedule already say.
 *
 * Requests (all network-only; the service worker never caches data/ or logs/):
 *   data/<league>/status.json + summary.json   x7   teams, source issues, last run (small; NCAAB's is ~17 KB gz)
 *   data/<league>/recent_changes.json          x7   newest changes, built by each league's workflow
 *   data/events/upcoming.json                  x1   Games schedule
 *   data/events/postgame_reports.json          x1   stored NBA / NFL postgame reports (counts only; never a league site)
 *   logs/<league>/<TEAM>.json                  one per watched team (its unchecked count; NCAAB only if it has a log)
 *   ESPN league scoreboard                     only while a listed game is live / about to start (Games poller)
 * Everything from the data is inserted with textContent (no innerHTML).
 */
(function () {
  'use strict'
  var W = window.RosterWatch, S = window.RosterSeverity, F = window.RosterFreshness, G = window.Games, T = window.RosterTime
  var root = document.getElementById('ops')
  if (!root || !W || !S || !F || !G) return
  var KEYS = ['nfl', 'ncaaf', 'nba', 'wnba', 'ncaab', 'mlb', 'nhl']
  var LABEL = {}; Object.keys(W.LEAGUES).forEach(function (l) { LABEL[W.LEAGUES[l]] = l })
  var SOON_MS = 2 * 3600e3          // "starting soon" = within 2 hours
  var perf = document.documentElement.dataset, requests = 0
  var st = { status: {}, summary: {}, recent: {}, events: [], eventsDoc: null, pgDoc: null, teamLogs: {}, failed: [], sevFilter: 'all', poller: null }
  var SPORTS = [{ id: 'football', leagues: ['nfl', 'ncaaf'] }, { id: 'basketball', leagues: ['nba', 'wnba', 'ncaab'] }, { id: 'baseball', leagues: ['mlb'] }, { id: 'hockey', leagues: ['nhl'] }]

  // ---------------------------------------------------------------- collapsible cards (user choice, remembered; fresh browser: closed)
  var FOLDS = { changes: { id: 'opsChanges', key: 'roster-monitor-hub-changes-open', show: 'Show changes ▾', hide: 'Hide changes ▴' },
                health: { id: 'opsHealth', key: 'roster-monitor-hub-health-open', show: 'View details ▾', hide: 'Hide details ▴' } }
  function foldStored(f) { try { return localStorage.getItem(f.key) === '1' } catch (e) { return false } }
  function setFold(name, open, remember) {
    var f = FOLDS[name], btn = document.getElementById(f.id + 'Btn'), bodyEl = document.getElementById(f.id + 'Body')
    if (!btn || !bodyEl) return
    f.open = open; bodyEl.hidden = !open; btn.setAttribute('aria-expanded', String(open)); btn.textContent = open ? f.hide : f.show
    document.getElementById(f.id).classList.toggle('is-open', open)   // not 'open': the page styles .open (the tool cards' labels)
    if (remember) { try { localStorage.setItem(f.key, open ? '1' : '0') } catch (e) { /* private mode: this visit only */ } }
    perf[name === 'changes' ? 'opsChangesOpen' : 'opsHealthOpen'] = open ? '1' : '0'
  }
  Object.keys(FOLDS).forEach(function (name) {
    var btn = document.getElementById(FOLDS[name].id + 'Btn'); if (!btn) return
    setFold(name, foldStored(FOLDS[name]), false)
    btn.addEventListener('click', function () { setFold(name, !FOLDS[name].open, true) })
  })
  // in-page links (KPI cards, Needs attention) open the card they point at for this visit, then bring it into view
  function reveal(hash) {
    var name = hash === '#opsChanges' ? 'changes' : hash === '#opsHealth' ? 'health' : null
    if (name && !FOLDS[name].open) setFold(name, true, false)
    var t = document.querySelector(hash); if (t) t.scrollIntoView({ block: 'start' })
  }
  document.addEventListener('click', function (e) {
    var a = e.target.closest && e.target.closest('a[href^="#ops"]'); if (!a) return
    e.preventDefault(); reveal(a.getAttribute('href')); if (history.replaceState) history.replaceState(null, '', a.getAttribute('href'))
  })

  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined && text !== null) e.textContent = text; return e }
  function body(id) { var b = document.querySelector('#' + id + ' .ops-body'); b.textContent = ''; return b }
  function empty(box, text) { box.appendChild(el('div', 'ops-empty', text)) }
  function getJson(path) {
    requests++
    return fetch(path + (path.indexOf('?') < 0 ? '?v=' : '&v=') + Date.now(), { cache: 'no-store' }).then(function (r) { if (!r.ok) throw new Error(path + ' ' + r.status); return r.json() })
  }
  function stamp(iso) { return iso ? (T ? T.format(iso) : iso) : '–' }      // "25/11/2026, 09:31:00 GMT": timezone.js keeps it in the chosen zone
  function offset() { return T && T.offsetMinutes ? T.offsetMinutes() : 0 }
  function zone() { return T ? T.get() : 'GMT' }
  function gameTime(ev) { var p = G.dayParts(G.dayKey(ev.startMs, offset())); return p.weekday + ' ' + p.day + ' ' + p.month + ' ' + G.timeLabel(ev.startMs, offset()) + ' ' + zone() }
  function teamHref(key, code) { return 'leagues/' + key + '/?team=' + encodeURIComponent(code) }
  function leagueTag(key) { return el('span', 'ops-lg', LABEL[key] || key.toUpperCase()) }
  function link(href, text, cls) { var a = el('a', cls || null, text); a.href = href; return a }
  function score(ev) { return (ev.score.away === null ? '–' : ev.score.away) + '–' + (ev.score.home === null ? '–' : ev.score.home) }

  // ---------------------------------------------------------------- My Teams
  function renderTeams() {
    var box = body('opsTeams'), watched = W.read(localStorage)
    document.getElementById('opsTeams').classList.toggle('ops-compact', !watched.length)
    if (!watched.length) { st.teamRows = []; empty(box, 'No watched teams yet. Open a team on any league page and tap ☆ next to its name.'); return }
    var checked = {}; KEYS.forEach(function (k) { checked[k] = W.readChecked(localStorage, k) })
    var rows = W.aggregate(watched, { status: st.status, summary: st.summary, events: st.events, changes: st.teamLogs, checked: checked, nowMs: Date.now() })
    st.teamRows = rows
    var list = el('div', 'ops-list'); list.setAttribute('role', 'list')
    rows.forEach(function (t) {
      var r = el('div', 'ops-team'); r.setAttribute('role', 'listitem')
      if (t.logo) { var img = el('img'); img.src = t.logo; img.alt = ''; img.width = 28; img.height = 28; img.loading = 'lazy'; r.appendChild(img) } else r.appendChild(el('span', 'ops-noimg'))
      var main = el('div', 'ops-main'), head = el('div', 'ops-line')
      head.appendChild(t.found ? link(teamHref(t.leagueKey, t.teamCode), t.teamName, 'ops-name') : el('span', 'ops-name', t.teamCode))
      head.appendChild(leagueTag(t.leagueKey)); main.appendChild(head)
      var facts = el('div', 'ops-facts')
      if (!t.found) facts.appendChild(el('span', 'ops-chip warn', 'Not in the current ' + t.league + ' team list'))
      else {
        facts.appendChild(el('span', 'ops-chip ' + (t.sourceIssue ? 'warn' : 'ok'), t.sourceIssue ? '⚠ Source issue' : 'Roster OK'))
        facts.appendChild(el('span', 'ops-chip', t.unchecked === null ? 'Unchecked changes: –' : t.unchecked + (t.unchecked === 1 ? ' unchecked change' : ' unchecked changes')))
        if (t.liveGame) { var lv = el('span', 'ops-chip live'); lv.appendChild(el('span', 'live-dot')); lv.appendChild(document.createTextNode('LIVE ' + score(t.liveGame) + (t.liveGame.display ? ' · ' + t.liveGame.display : ''))); facts.appendChild(lv) }
        else facts.appendChild(el('span', 'ops-chip', t.nextGame ? 'Next game: ' + gameTime(t.nextGame) : !st.eventsDoc ? 'Games schedule unavailable'
          : !linked() ? 'Next game: shown after the next Games schedule update' : 'No game in the loaded schedule'))
      }
      main.appendChild(facts)
      if (t.found) main.appendChild(el('div', 'ops-sub', 'Last roster check: ' + stamp(t.checkedAt)))
      r.appendChild(main)
      var un = el('button', 'ops-unwatch', '★'); un.type = 'button'; un.setAttribute('aria-pressed', 'true'); un.setAttribute('aria-label', 'Stop watching ' + t.teamName)
      un.addEventListener('click', function () { W.write(localStorage, W.toggle(W.read(localStorage), t.league, t.teamCode, Date.now())); renderTeams(); renderLive(); renderSummary() })
      r.appendChild(un)
      list.appendChild(r)
    })
    box.appendChild(list)
  }

  // schedules written before teams were linked to roster codes cannot say which games are a team's (never guessed by name)
  function linked() { return st.events.some(function (ev) { return ev.home.rosterCode || ev.away.rosterCode }) }

  // ---------------------------------------------------------------- Live / starting soon
  function liveRows() {
    var now = Date.now(), watched = W.read(localStorage)
    var isWatched = function (ev) { return watched.some(function (w) { return W.LEAGUES[w.league] === ev.leagueKey && (ev.home.rosterCode === w.teamCode || ev.away.rosterCode === w.teamCode) }) }
    return st.events.filter(function (ev) { return !ev.postponed && !ev.cancelled && (ev.state === 'in' || (ev.state === 'pre' && ev.startMs <= now + SOON_MS && ev.startMs >= now - 3600e3)) })
      .map(function (ev) { return { ev: ev, w: isWatched(ev) } })
      .sort(function (a, b) { return (b.w - a.w) || ((a.ev.state === 'in' ? 0 : 1) - (b.ev.state === 'in' ? 0 : 1)) || a.ev.startMs - b.ev.startMs })
  }
  function renderLive() {
    var box = body('opsLive'), rows = liveRows()
    document.getElementById('opsLive').classList.toggle('ops-compact', !rows.length)
    if (!st.eventsDoc) { empty(box, 'The Games schedule could not be loaded.'); return }
    if (!rows.length) { empty(box, 'No games live or starting in the next 2 hours.'); box.appendChild(link('events/', 'Open Games →', 'ops-more')); return }
    var list = el('div', 'ops-list'); list.setAttribute('role', 'list')
    rows.slice(0, LIVE_PREVIEW).forEach(function (x) {
      var ev = x.ev, r = el('div', 'ops-game'); r.setAttribute('role', 'listitem')
      var when = el('span', 'ops-when' + (ev.state === 'in' ? ' live' : ''))
      if (ev.state === 'in') { when.appendChild(el('span', 'live-dot')); when.appendChild(document.createTextNode(ev.display || 'LIVE')) } else when.textContent = G.timeLabel(ev.startMs, offset())
      r.appendChild(when); r.appendChild(leagueTag(ev.leagueKey))
      var teams = link('events/?league=' + encodeURIComponent(LABEL[ev.leagueKey]) + '&date=' + G.dayKey(ev.startMs, offset()), ev.away.name + (ev.neutralSite ? ' vs ' : ' @ ') + ev.home.name, 'ops-matchup')
      r.appendChild(teams)
      r.appendChild(el('span', 'ops-score', ev.state === 'in' ? score(ev) : ''))
      if (x.w) r.appendChild(el('span', 'ops-chip', '★ My team'))
      list.appendChild(r)
    })
    box.appendChild(list)
    box.appendChild(link('events/?filter=live', rows.length > LIVE_PREVIEW ? 'All ' + rows.length + ' in Games →' : 'Open Games →', 'ops-more'))
  }
  var LIVE_PREVIEW = 6        // a preview, not a second Games page

  // ---------------------------------------------------------------- Latest important changes
  function renderChanges() {
    var box = body('opsChanges'), all = []
    KEYS.forEach(function (k) {
      var doc = st.recent[k]; if (!doc || !Array.isArray(doc.changes)) return
      var checked = W.readChecked(localStorage, k)
      doc.changes.forEach(function (c) { var lv = S.level(c); if (lv !== 'info' && !checked.has(W.changeId(c))) all.push({ k: k, c: c, lv: lv }) })
    })
    var bar = el('div', 'sev-filter'); bar.setAttribute('role', 'group'); bar.setAttribute('aria-label', 'Filter changes by severity')
    ;[['all', 'High + Important'], ['high', 'High'], ['important', 'Important']].forEach(function (f) {
      var b = el('button', null, f[1]); b.type = 'button'; b.setAttribute('aria-pressed', String(st.sevFilter === f[0]))
      b.addEventListener('click', function () { st.sevFilter = f[0]; renderChanges() }); bar.appendChild(b)
    })
    box.appendChild(bar)
    var shown = all.filter(function (x) { return st.sevFilter === 'all' || x.lv === st.sevFilter }).sort(function (a, b) { return a.c.timestamp < b.c.timestamp ? 1 : a.c.timestamp > b.c.timestamp ? -1 : 0 })
    var missing = KEYS.filter(function (k) { return !st.recent[k] })
    // the summary stays visible while the card is closed: counts only, never the rows
    var sum = document.getElementById('opsChangesSum'), nH = all.filter(function (x) { return x.lv === 'high' }).length, nI = all.length - nH
    sum.textContent = ''
    if (missing.length === KEYS.length) sum.appendChild(el('span', 'ops-chip warn', 'Not available yet'))
    else if (!all.length) sum.appendChild(el('span', 'ops-chip ok', '✓ None unchecked'))
    else { sum.appendChild(el('span', null, 'Unchecked:')); if (nH) sum.appendChild(el('span', 'sev sev-high', nH + ' high')); if (nI) sum.appendChild(el('span', 'sev sev-important', nI + ' important')) }
    perf.opsChangesHigh = String(nH); perf.opsChangesImportant = String(nI)
    if (!shown.length) empty(box, 'No unchecked ' + (st.sevFilter === 'all' ? 'high or important' : st.sevFilter) + ' changes in the last 14 days.')
    var list = el('div', 'ops-list'); list.setAttribute('role', 'list')
    shown.slice(0, 12).forEach(function (x) {
      var c = x.c, r = el('div', 'ops-change'); r.setAttribute('role', 'listitem')
      var sev = el('span', 'sev sev-' + x.lv, S.label(x.lv)); r.appendChild(sev); r.appendChild(leagueTag(x.k))
      var txt = el('div', 'ops-main')
      var line = el('div', 'ops-line'); line.appendChild(link(teamHref(x.k, c.teamCode), c.teamName || c.teamCode, 'ops-name')); line.appendChild(document.createTextNode(': '))
      var ph = window.RosterPlayer && window.RosterPlayer.href('', x.k, x.k === 'ncaab' ? { id: c.providerPlayerId } : { team: c.teamCode, name: c.playerName })
      line.appendChild(ph ? link(ph, c.playerName || '', 'ops-player') : document.createTextNode(c.playerName || ''))
      txt.appendChild(line)
      txt.appendChild(el('div', 'ops-sub', (c.type || '') + ' | ' + (c.oldValue || '-') + ' → ' + (c.newValue || '-') + ' · ' + stamp(c.timestamp)))
      r.appendChild(txt); list.appendChild(r)
    })
    box.appendChild(list)
    if (shown.length > 12) box.appendChild(link('changes/' + (st.sevFilter === 'all' ? '' : '?level=' + st.sevFilter), shown.length - 12 + ' more in the Quest Journal →', 'ops-more'))
    if (missing.length) box.appendChild(el('div', 'ops-sub', 'Recent changes not available yet for ' + missing.map(function (k) { return LABEL[k] }).join(', ') + ' (they appear after that league\'s next roster check).'))
  }

  // ---------------------------------------------------------------- Source issues
  function renderIssues() {
    var box = body('opsIssues'), items = []
    KEYS.forEach(function (k) { (Array.isArray(st.status[k]) ? st.status[k] : []).forEach(function (r) { if (r && (r.sourceIssue || r.lastError)) items.push({ k: k, r: r }) }) })
    document.getElementById('opsIssues').classList.toggle('ops-compact', !items.length)
    if (!items.length) { box.appendChild(el('div', 'ops-ok', '✓ No source issues reported by the last roster checks')); return }
    var list = el('div', 'ops-list'); list.setAttribute('role', 'list')
    items.forEach(function (x) {
      var d = el('details', 'ops-issue'); d.setAttribute('role', 'listitem')
      var s = el('summary'); s.appendChild(leagueTag(x.k)); s.appendChild(link(teamHref(x.k, x.r.teamCode), x.r.teamName || x.r.teamCode, 'ops-name')); s.appendChild(el('span', 'ops-chip warn', '⚠ Source issue'))
      d.appendChild(s); d.appendChild(el('div', 'ops-sub', (x.r.sourceIssue ? x.r.sourceIssue + ': ' : '') + (x.r.lastError || 'no detail recorded')))
      list.appendChild(d)
    })
    box.appendChild(list)
  }

  // ---------------------------------------------------------------- Data health
  function renderHealth() {
    var box = body('opsHealth'), now = Date.now(), t = el('table', 'ops-health'), head = el('tr')
    ;['Data', 'Last successful check', 'Age', 'Status'].forEach(function (h) { head.appendChild(el('th', null, h)) })
    var thead = el('thead'); thead.appendChild(head); t.appendChild(thead)
    var tb = el('tbody'), worst = 'ok', cnt = { ok: 0, late: 0, overdue: 0, unknown: 0 }, total = 0
    function add(name, iso, kind, missing) {
      var f = missing ? { state: 'unknown', ageMs: null, text: 'Could not be loaded' } : F.state(iso, kind, now), tr = el('tr', 'fresh-' + f.state)
      total++; cnt[f.state] = (cnt[f.state] || 0) + 1
      tr.appendChild(el('td', null, name)); tr.appendChild(el('td', null, stamp(iso))); tr.appendChild(el('td', null, F.ageText(f.ageMs)))
      var c = el('td'); c.appendChild(el('span', 'ops-chip ' + (f.state === 'ok' ? 'ok' : 'warn'), F.badgeText(f.state))); c.appendChild(el('span', 'ops-why', ' ' + f.text)); tr.appendChild(c)
      tb.appendChild(tr)
      if (f.state === 'overdue' || (f.state === 'late' && worst === 'ok') || (f.state === 'unknown' && worst === 'ok')) worst = f.state
    }
    KEYS.forEach(function (k) { add(LABEL[k] + ' rosters', (st.summary[k] || {}).lastRunFinished, 'roster', !st.summary[k]) })
    add('Games schedule', st.eventsDoc && st.eventsDoc.generatedAt, 'events', !st.eventsDoc)
    t.appendChild(tb); box.appendChild(t)
    box.appendChild(el('div', 'ops-sub', 'GitHub runs the checks on a schedule that can start hours late. "Late" or "overdue" means the scheduled refresh has not landed yet - the data shown is still the last successful check.'))
    // closed or open, a problem is always spelled out in the summary (words, not only colour)
    var sum = document.getElementById('opsHealthSum'); sum.textContent = ''
    sum.appendChild(el('span', null, cnt.ok + ' / ' + total + (cnt.ok === total ? ' ✓' : '')))
    if (cnt.ok === total) sum.appendChild(el('span', 'ops-chip ok', 'All feeds up to date'))
    ;[['overdue', 'overdue'], ['unknown', 'unknown'], ['late', 'late']].forEach(function (p) { if (cnt[p[0]]) sum.appendChild(el('span', 'ops-chip warn', '⚠ ' + cnt[p[0]] + ' ' + p[1])) })
    perf.opsHealthOk = cnt.ok + '/' + total
    return worst
  }

  // ---------------------------------------------------------------- summary: KPI cards + Needs attention
  function renderSummary() {
    var M = window.RosterOpsMetrics, kbox = document.getElementById('opsKpis'), abox = document.querySelector('#opsAttention .ops-body')
    if (!M || !kbox || !abox) return
    var checked = {}; KEYS.forEach(function (k) { checked[k] = W.readChecked(localStorage, k) })
    var input = { events: st.events, eventsDoc: st.eventsDoc, recent: st.recent, summary: st.summary, status: st.status, watched: W.read(localStorage),
      checked: checked, teamRows: st.teamRows || [], failed: st.failed, now: Date.now(), offset: offset(), postgame: postgameCounts() }
    var deps = { dayKey: G.dayKey, section: G.section, level: S.level, changeId: W.changeId, fresh: F.state }
    var out = M.compute(input, deps)
    if (M.sports) renderSports(M.sports(input, deps, SPORTS))
    var gctx = document.getElementById('toolGamesCtx'), kl = out.kpis.filter(function (k) { return k.id === 'live' })[0], kt = out.kpis.filter(function (k) { return k.id === 'today' })[0]
    if (gctx) gctx.textContent = kl && kt ? (kl.value === '0' ? 'No games live' : kl.value + ' live now') + ' · ' + kt.value + ' games today' : ''
    kbox.textContent = ''
    out.kpis.forEach(function (k) {
      var c = link(k.href, null, 'ops-kpi kpi-' + k.level); c.dataset.kpi = k.id
      c.appendChild(el('span', 'kpi-label', k.label)); c.appendChild(el('span', 'kpi-value', k.value)); c.appendChild(el('span', 'kpi-sub', k.sub))
      c.setAttribute('aria-label', k.label + ': ' + k.value + ' (' + k.sub + ')'); kbox.appendChild(c)
    })
    // the Quest Journal entry point: every unchecked change in the recent-changes files (the journal's own set)
    var rv = document.getElementById('opsReview')
    if (rv) {
      var open = 0, have = false
      KEYS.forEach(function (k) { var d = st.recent[k]; if (!d || !Array.isArray(d.changes)) return; have = true; var seen = {}
        d.changes.forEach(function (c) { var id = W.changeId(c); if (!seen[id] && !checked[k].has(id)) open++; seen[id] = 1 }) })
      var rt = document.getElementById('opsReviewText')
      if (rt) rt.textContent = !have ? 'Recent changes not available yet' : open ? open + ' change' + (open === 1 ? '' : 's') + ' waiting for review' : '✓ All recent changes reviewed'
      rv.classList.toggle('clear', have && !open); rv.dataset.open = String(open)
      rv.setAttribute('aria-label', have ? (open ? 'Quest Journal: review ' + open + ' unchecked roster changes' : 'Quest Journal: all recent changes reviewed') : 'Open the Quest Journal')
    }
    abox.textContent = ''
    document.getElementById('opsAttention').classList.toggle('ops-compact', !out.attention.length)
    if (!out.attention.length) { abox.appendChild(el('div', 'ops-allclear', '✓ No operational issues detected')); return out }
    var list = el('div', 'ops-list'); list.setAttribute('role', 'list')
    out.attention.slice(0, 8).forEach(function (a) {
      var r = el('div', 'ops-alert'); r.setAttribute('role', 'listitem')
      r.appendChild(el('span', 'ui-badge ' + (a.level === 'high' ? 'high' : a.level === 'warn' ? 'warn' : 'info'), a.level === 'high' ? 'High' : a.level === 'warn' ? 'Check' : 'Note'))
      r.appendChild(a.href && !a.action ? link(a.href, a.text, 'ops-alert-text') : el('span', 'ops-alert-text', a.text))
      if (a.href && a.action) { var act = link(a.href, a.action, 'ops-act'); act.setAttribute('aria-label', a.action + ': ' + a.text); r.appendChild(act) }
      list.appendChild(r)
    })
    abox.appendChild(list)
    if (out.attention.length > 8) abox.appendChild(el('div', 'ops-sub', out.attention.length - 8 + ' more below.'))
    return out
  }

  // ---------------------------------------------------------------- postgame reports (the Games Control Center's own items)
  function postgameCounts() {
    if (!st.pgDoc || !st.pgDoc.reports || !G.reportList) return null
    var items = G.reportList(st.pgDoc, st.events, Date.now()); if (!items.length) return null
    var c = G.reportCounts(items), leagues = {}
    Object.keys(c.leagues).forEach(function (k) { leagues[k] = { ready: c.leagues[k].ready, total: c.leagues[k].total } })
    return { attention: c.attention, leagues: leagues }
  }

  // ---------------------------------------------------------------- sport cards: a few facts the data backs
  function renderSports(rows) {
    rows.forEach(function (x) {
      var ul = document.querySelector('[data-sport-ctx="' + x.id + '"]'); if (!ul) return
      var card = ul.closest('.sport-card'), h = card && card.querySelector('h2'); ul.setAttribute('aria-label', (h ? h.textContent : x.id) + ' status')
      ul.textContent = ''
      var li = function (cls, text) { ul.appendChild(el('li', cls, text)) }
      if (x.changesToday !== null) li(null, x.changesToday === 0 ? 'No roster changes today' : x.changesToday + (x.exact ? '' : '+') + ' roster change' + (x.changesToday === 1 ? '' : 's') + ' today')
      if (x.feeds.ok === x.feeds.total) li('ok', x.feeds.total === 1 ? 'Feed up to date ✓' : 'All feeds up to date ✓')
      else li('warn', '⚠ ' + x.feeds.notOk.map(function (f) { return f.league + ' ' + (f.state === 'unknown' ? 'status unknown' : f.state) }).join(' · '))
      if (x.issues) li('warn', '⚠ ' + x.issues + ' source issue' + (x.issues === 1 ? '' : 's'))
      x.postgame.forEach(function (p) { li(p.ready === p.total ? 'ok' : null, p.league + ' postgame ' + p.ready + '/' + p.total + ' ready' + (p.ready === p.total ? ' ✓' : '')) })
    })
  }

  function renderAll() {
    var t0 = performance.now()
    renderTeams(); renderLive(); renderChanges(); renderIssues(); var worst = renderHealth(); renderSummary()
    var s = document.getElementById('opsStatus')
    s.textContent = st.failed.length ? '⚠ Some data could not be loaded: ' + st.failed.join(', ') : worst === 'ok' ? 'All data up to date' : worst === 'overdue' ? '⚠ A scheduled refresh is overdue (see Data health)' : '⚠ A scheduled refresh is late (see Data health)'
    perf.opsRenderMs = (performance.now() - t0).toFixed(1); perf.opsRequests = String(requests)
  }

  // ---------------------------------------------------------------- load
  function loadTeamLogs() {
    var watched = W.read(localStorage), jobs = []
    watched.forEach(function (w) {
      var k = W.LEAGUES[w.league], id = w.league + '|' + w.teamCode
      if (!(st.status[k] || []).some(function (r) { return r.teamCode === w.teamCode })) return
      if (k === 'ncaab') { var hist = (st.summary.ncaab || {}).historyTeams; if (Array.isArray(hist) && hist.indexOf(w.teamCode) < 0) { st.teamLogs[id] = []; return } }   // known: no log yet
      jobs.push(getJson('logs/' + k + '/' + encodeURIComponent(w.teamCode) + '.json').then(function (log) { st.teamLogs[id] = Array.isArray(log) ? log : [] }).catch(function () { /* unknown: shown as "–" */ }))
    })
    return Promise.all(jobs)
  }
  var t0 = performance.now()
  var jobs = []
  KEYS.forEach(function (k) {
    jobs.push(getJson('data/' + k + '/status.json').then(function (d) { st.status[k] = d }).catch(function () { st.failed.push(LABEL[k] + ' status') }))
    jobs.push(getJson('data/' + k + '/summary.json').then(function (d) { st.summary[k] = d }).catch(function () { st.failed.push(LABEL[k] + ' summary') }))
    jobs.push(getJson('data/' + k + '/recent_changes.json').then(function (d) { st.recent[k] = d }).catch(function () { /* not built yet: noted in the section */ }))
  })
  jobs.push(getJson('data/events/upcoming.json').then(function (d) { st.eventsDoc = d; st.events = G.load(d).events }).catch(function () { st.failed.push('Games schedule') }))
  jobs.push(getJson('data/events/postgame_reports.json').then(function (d) { st.pgDoc = d }).catch(function () { /* no reports file: no postgame facts shown */ }))
  Promise.all(jobs).then(loadTeamLogs).then(function () {
    perf.opsLoadMs = (performance.now() - t0).toFixed(1)
    renderAll(); perf.opsReady = '1'
    if (/^#ops(Changes|Health|Issues|Teams|Live|Attention)$/.test(location.hash)) reveal(location.hash)
    // live scores for the games listed here: the Games poller (one ESPN request per live league and date)
    st.poller = new G.Poller({
      now: Date.now, fetchJson: function (u) { return fetch(u, { cache: 'no-store' }).then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json() }) },
      setTimer: function (f, ms) { return setTimeout(f, ms) }, clearTimer: function (h) { clearTimeout(h) },
      hidden: function () { return document.visibilityState === 'hidden' }, events: function () { return liveRows().map(function (x) { return x.ev }) },
      pins: function () { return {} }, onUpdate: function (info) { if (info.changed) { renderLive(); renderTeams(); renderSummary() } perf.opsLiveRequests = String(st.poller.requests) }
    })
    st.poller.start()
    document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible') st.poller.wake() })
  })
  window.addEventListener('roster-timezone-change', function () { if (perf.opsReady) renderAll() })
  window.addEventListener('storage', function (e) { if (perf.opsReady && (e.key === W.KEY || /checked/i.test(e.key || ''))) loadTeamLogs().then(renderAll) })
})()
