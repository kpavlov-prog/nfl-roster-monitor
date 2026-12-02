/*
 * Sports Hub "Operations" section: KPI cards and Needs attention (ops-metrics.js), My Teams, Live / starting soon,
 * Latest important changes, Source issues, Data health. Read-only: it only shows what the league data and the Games schedule already say.
 *
 * Requests (all network-only; the service worker never caches data/ or logs/):
 *   data/<league>/status.json + summary.json   x7   teams, source issues, last run (small; NCAAB's is ~17 KB gz)
 *   data/<league>/recent_changes.json          x7   newest changes, built by each league's workflow
 *   data/events/upcoming.json                  x1   Games schedule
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
  var st = { status: {}, summary: {}, recent: {}, events: [], eventsDoc: null, teamLogs: {}, failed: [], sevFilter: 'all', poller: null }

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
    if (!st.eventsDoc) { empty(box, 'The Games schedule could not be loaded.'); return }
    if (!rows.length) { empty(box, 'No games live or starting in the next 2 hours.'); box.appendChild(link('events/', 'Open Games →', 'ops-more')); return }
    var list = el('div', 'ops-list'); list.setAttribute('role', 'list')
    rows.slice(0, 12).forEach(function (x) {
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
    if (rows.length > 12) box.appendChild(link('events/?filter=live', 'All ' + rows.length + ' in Games →', 'ops-more'))
  }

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
    if (shown.length > 12) box.appendChild(el('div', 'ops-sub', shown.length - 12 + ' more on the league pages.'))
    if (missing.length) box.appendChild(el('div', 'ops-sub', 'Recent changes not available yet for ' + missing.map(function (k) { return LABEL[k] }).join(', ') + ' (they appear after that league\'s next roster check).'))
  }

  // ---------------------------------------------------------------- Source issues
  function renderIssues() {
    var box = body('opsIssues'), items = []
    KEYS.forEach(function (k) { (Array.isArray(st.status[k]) ? st.status[k] : []).forEach(function (r) { if (r && (r.sourceIssue || r.lastError)) items.push({ k: k, r: r }) }) })
    if (!items.length) { empty(box, 'No source issues reported by the last roster checks.'); return }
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
    var tb = el('tbody'), worst = 'ok'
    function add(name, iso, kind, missing) {
      var f = missing ? { state: 'unknown', ageMs: null, text: 'Could not be loaded' } : F.state(iso, kind, now), tr = el('tr', 'fresh-' + f.state)
      tr.appendChild(el('td', null, name)); tr.appendChild(el('td', null, stamp(iso))); tr.appendChild(el('td', null, F.ageText(f.ageMs)))
      var c = el('td'); c.appendChild(el('span', 'ops-chip ' + (f.state === 'ok' ? 'ok' : 'warn'), F.badgeText(f.state))); c.appendChild(el('span', 'ops-why', ' ' + f.text)); tr.appendChild(c)
      tb.appendChild(tr)
      if (f.state === 'overdue' || (f.state === 'late' && worst === 'ok') || (f.state === 'unknown' && worst === 'ok')) worst = f.state
    }
    KEYS.forEach(function (k) { add(LABEL[k] + ' rosters', (st.summary[k] || {}).lastRunFinished, 'roster', !st.summary[k]) })
    add('Games schedule', st.eventsDoc && st.eventsDoc.generatedAt, 'events', !st.eventsDoc)
    t.appendChild(tb); box.appendChild(t)
    box.appendChild(el('div', 'ops-sub', 'GitHub runs the checks on a schedule that can start hours late. "Late" or "overdue" means the scheduled refresh has not landed yet - the data shown is still the last successful check.'))
    return worst
  }

  // ---------------------------------------------------------------- summary: KPI cards + Needs attention
  function renderSummary() {
    var M = window.RosterOpsMetrics, kbox = document.getElementById('opsKpis'), abox = document.querySelector('#opsAttention .ops-body')
    if (!M || !kbox || !abox) return
    var checked = {}; KEYS.forEach(function (k) { checked[k] = W.readChecked(localStorage, k) })
    var out = M.compute({ events: st.events, eventsDoc: st.eventsDoc, recent: st.recent, summary: st.summary, status: st.status, watched: W.read(localStorage),
      checked: checked, teamRows: st.teamRows || [], failed: st.failed, now: Date.now(), offset: offset() },
      { dayKey: G.dayKey, section: G.section, level: S.level, changeId: W.changeId, fresh: F.state })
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
      rv.textContent = !have ? 'Quest Journal' : open ? 'Review ' + open + ' change' + (open === 1 ? '' : 's') : 'Quest Journal ✓'
      rv.className = 'ops-review' + (have && !open ? ' clear' : ''); rv.dataset.open = String(open)
      rv.setAttribute('aria-label', have ? (open ? 'Review ' + open + ' unchecked roster changes in the Quest Journal' : 'Quest Journal: all recent changes reviewed') : 'Open the Quest Journal')
    }
    abox.textContent = ''
    if (!out.attention.length) { abox.appendChild(el('div', 'ops-allclear', '✓ No operational issues detected')); return out }
    var list = el('div', 'ops-list'); list.setAttribute('role', 'list')
    out.attention.slice(0, 8).forEach(function (a) {
      var r = el('div', 'ops-alert'); r.setAttribute('role', 'listitem')
      r.appendChild(el('span', 'ui-badge ' + (a.level === 'high' ? 'high' : a.level === 'warn' ? 'warn' : 'info'), a.level === 'high' ? 'High' : a.level === 'warn' ? 'Check' : 'Note'))
      r.appendChild(a.href ? link(a.href, a.text, 'ops-alert-text') : el('span', 'ops-alert-text', a.text)); list.appendChild(r)
    })
    abox.appendChild(list)
    if (out.attention.length > 8) abox.appendChild(el('div', 'ops-sub', out.attention.length - 8 + ' more below.'))
    return out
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
  Promise.all(jobs).then(loadTeamLogs).then(function () {
    perf.opsLoadMs = (performance.now() - t0).toFixed(1)
    renderAll(); perf.opsReady = '1'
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
