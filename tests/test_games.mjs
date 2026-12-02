// Unit tests for events/games.js (Games page logic). Run: node --test tests/test_games.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const G = require('../events/games.js')
const { GROUPS } = require('../nav.js')

const T0 = Date.parse('2026-11-25T15:00:00Z')
const team = (id, code, name) => ({ id: String(id), code, name, shortName: name.split(' ').pop(), logo: `https://a.espncdn.com/${code}.png`, monitored: true })
function stored(id, league, start, state = 'pre', extra = {}) {
  return { eventId: String(id), league: league.toUpperCase(), leagueKey: league, sport: 'x', startTimeUTC: start, espnDate: start.slice(0, 10).replace(/-/g, ''),
    homeTeam: team(1, 'HOM', 'Home Team'), awayTeam: team(2, 'AWY', 'Away Team'), venue: 'Arena', neutralSite: false,
    status: { state, detail: state === 'post' ? 'Final' : '', completed: state === 'post', postponed: false, cancelled: false, delayed: false },
    score: { home: state === 'pre' ? null : 10, away: state === 'pre' ? null : 7 }, gameState: { period: null, clock: null, display: null }, ...extra }
}
const events = list => G.load({ events: list }).events
function espnEvent(id, state, home, away, { period = 2, clock = '4:21', detail = 'Q2 4:21', name = 'STATUS_IN_PROGRESS', homeId = '1', awayId = '2' } = {}) {
  return { id: String(id), status: { period, displayClock: clock, type: { name, state, completed: state === 'post', shortDetail: detail } },
    competitions: [{ competitors: [{ homeAway: 'away', team: { id: awayId }, score: String(away) }, { homeAway: 'home', team: { id: homeId }, score: String(home) }] }] }
}

test('validation: one malformed event is skipped, duplicates collapse to one id', () => {
  const r = G.load({ events: [stored(1, 'nba', '2026-11-25T23:00:00Z'), { eventId: 'x' }, null, stored(1, 'nba', '2026-11-25T23:00:00Z'),
    stored(2, 'bogus', '2026-11-25T23:00:00Z'), { ...stored(3, 'nba', 'not a time') }, stored(4, 'nhl', '2026-11-25T23:30:00Z')] })
  assert.deepEqual(r.events.map(e => e.eventId), ['1', '4'])
  assert.equal(r.skipped, 4)                        // bad id, null, unknown league, bad time (the duplicate is not an error)
  assert.deepEqual(G.load(null), { events: [], skipped: 0 })
})

test('validation: unsafe logos dropped; long strings bounded', () => {
  const e = stored(1, 'nba', '2026-11-25T23:00:00Z'); e.homeTeam.logo = 'javascript:alert(1)'; e.homeTeam.name = 'x'.repeat(500)
  const v = G.validate(e)
  assert.equal(v.home.logo, ''); assert.equal(v.home.name.length, 80)
})

test('days are cut in the chosen zone: GMT vs fixed EST, previous-day, month and year boundaries', () => {
  const ms = Date.parse('2026-11-26T01:00:00Z')
  assert.equal(G.dayKey(ms, 0), '2026-11-26'); assert.equal(G.dayKey(ms, -300), '2026-11-25')
  assert.equal(G.timeLabel(ms, 0), '01:00'); assert.equal(G.timeLabel(ms, -300), '20:00')
  assert.equal(G.dayKey(Date.parse('2026-12-01T03:00:00Z'), -300), '2026-11-30')     // month boundary
  assert.equal(G.dayKey(Date.parse('2027-01-01T04:59:00Z'), -300), '2026-12-31')     // year boundary
  assert.equal(G.dayKey(Date.parse('2027-01-01T05:00:00Z'), -300), '2027-01-01')
  assert.equal(G.addDays('2026-12-31', 1), '2027-01-01'); assert.equal(G.addDays('2026-03-01', -1), '2026-02-28')
  assert.deepEqual(G.dayList(Date.parse('2026-11-25T03:00:00Z'), -300), ['2026-11-23', '2026-11-24', '2026-11-25', '2026-11-26', '2026-11-27', '2026-11-28', '2026-11-29', '2026-11-30', '2026-12-01'])
  assert.equal(G.dayList(Date.parse('2026-11-25T03:00:00Z'), 0)[1], '2026-11-25')
})

test('filters: day, sport, league, combined, live, My Games', () => {
  const evs = events([stored(1, 'nba', '2026-11-25T23:00:00Z', 'in'), stored(2, 'nhl', '2026-11-25T23:30:00Z'), stored(3, 'nfl', '2026-11-26T18:00:00Z'),
    stored(4, 'ncaab', '2026-11-26T01:00:00Z', 'post'), stored(5, 'wnba', '2026-11-25T20:00:00Z')])
  const f = o => ({ day: '2026-11-25', offset: 0, sport: 'all', league: 'all', mode: 'all', pins: {}, groups: GROUPS, ...o })
  const ids = o => G.select(evs, f(o)).map(e => e.eventId)
  assert.deepEqual(ids({}), ['5', '1', '2'])                                   // chronological on the selected day
  assert.deepEqual(ids({ offset: -300 }), ['5', '1', '2', '4'])                // 01:00 UTC is still the 25th in EST
  assert.deepEqual(ids({ sport: 'basketball' }), ['5', '1'])
  assert.deepEqual(ids({ league: 'nhl' }), ['2'])
  assert.deepEqual(ids({ sport: 'basketball', league: 'nba' }), ['1'])
  assert.deepEqual(ids({ mode: 'live' }), ['1'])
  assert.deepEqual(ids({ mode: 'pinned', pins: { 3: 1, 4: 1 } }), ['4', '3'])  // My Games spans the loaded days
  const counts = G.countsByDay(evs, f({ sport: 'basketball' }), ['2026-11-25', '2026-11-26'])
  assert.deepEqual(counts, { '2026-11-25': 2, '2026-11-26': 1 })
})

test('sections: LIVE, UPCOMING, FINISHED, then postponed/cancelled; chronological inside', () => {
  const evs = events([stored(1, 'nba', '2026-11-25T23:00:00Z', 'post'), stored(2, 'nba', '2026-11-25T21:00:00Z', 'in'), stored(3, 'nba', '2026-11-25T20:00:00Z'),
    stored(4, 'nba', '2026-11-25T19:00:00Z', 'in'), stored(5, 'nba', '2026-11-25T18:00:00Z', 'post', { status: { state: 'post', postponed: true } }),
    stored(6, 'nba', '2026-11-25T17:00:00Z', 'pre', { status: { state: 'pre', cancelled: true } }), stored(7, 'nba', '2026-11-25T16:00:00Z', 'pre', { status: { state: 'pre', delayed: true } })])
  const s = G.sections(evs.slice().sort((a, b) => a.startMs - b.startMs))
  assert.deepEqual(s.map(x => [x.section, x.events.map(e => e.eventId)]), [['live', ['4', '2']], ['upcoming', ['7', '3']], ['finished', ['1']], ['off', ['6', '5']]])
})

test('pins: by event id, survive reload, corrupted storage recovers, prune keeps finished/recent pins', () => {
  const store = { v: null, getItem() { return this.v }, setItem(k, v) { this.v = v } }
  let pins = G.togglePin({}, '401', T0); pins = G.togglePin(pins, '402', T0)
  G.writePins(store, pins)
  assert.deepEqual(Object.keys(G.readPins(store)), ['401', '402'])
  assert.deepEqual(Object.keys(G.togglePin(G.readPins(store), '401', T0)), ['402'])     // unpin
  for (const bad of ['{not json', '[1,2]', '"str"', '{"abc":1,"5":"x","7":3}']) { store.v = bad; assert.deepEqual(G.readPins(store), bad.includes('"7":3') ? { 7: 3 } : {}) }
  assert.deepEqual(G.readPins({ getItem() { throw new Error('denied') } }), {})
  const evs = events([stored(401, 'nba', '2026-11-24T23:00:00Z', 'post')])
  const pruned = G.prunePins({ 401: T0 - 40 * 86400000, 402: T0 - 40 * 86400000, 403: T0 - 2 * 86400000 }, evs, T0)
  assert.deepEqual(Object.keys(pruned).sort(), ['401', '403'])     // finished-but-loaded and recent pins stay; old unknown id goes
})

test('live overlay: matched by event id, stable fields kept, missing score never blanks, other teams ignored', () => {
  const [ev] = events([stored(9, 'nba', '2026-11-25T15:00:00Z', 'in')])
  const live = G.liveFields(espnEvent(9, 'in', 78, 74, { period: 3, clock: '4:21', detail: 'Q3 4:21' }))
  assert.equal(G.merge(ev, live, T0), true)
  assert.deepEqual([ev.score, ev.period, ev.clock, ev.display, ev.home.name], [{ home: 78, away: 74 }, 3, '4:21', 'Q3 4:21', 'Home Team'])
  const noScore = G.liveFields(espnEvent(9, 'in', 'x', '', { period: 3 }))
  G.merge(ev, noScore, T0); assert.deepEqual(ev.score, { home: 78, away: 74 })
  assert.equal(G.merge(ev, G.liveFields(espnEvent(10, 'in', 1, 1)), T0), false)            // other id
  assert.equal(G.merge(ev, G.liveFields(espnEvent(9, 'in', 1, 1, { homeId: '99' })), T0), false)   // other teams for this id
  const done = G.liveFields(espnEvent(9, 'post', 101, 99, { detail: 'Final', name: 'STATUS_FINAL' }))
  G.merge(ev, done, T0); assert.deepEqual([G.section(ev), ev.clock, ev.detail], ['finished', null, 'Final'])
  // home/away only from ESPN flags
  const flipped = espnEvent(11, 'in', 5, 3); flipped.competitions[0].competitors.forEach(c => { c.homeAway = 'home' })
  assert.equal(G.liveFields(flipped), null)
})

test('poll plan: only live / about-to-start leagues, one request per league and ESPN date', () => {
  const evs = events([stored(1, 'nba', '2026-11-25T14:00:00Z', 'in'), stored(2, 'nba', '2026-11-25T14:30:00Z', 'in'),
    stored(3, 'nhl', '2026-11-26T00:00:00Z'), stored(4, 'nfl', '2026-11-25T15:05:00Z'), stored(5, 'mlb', '2026-11-25T14:00:00Z', 'post'),
    stored(6, 'ncaab', '2026-11-25T03:00:00Z', 'pre', { status: { state: 'pre', postponed: true } })])
  const p = G.plan(evs, T0, {})
  assert.deepEqual(p.leagues, { nba: ['20261125'], nfl: ['20261125'] })     // NHL starts in 9 h; MLB is over; postponed never polls
  assert.equal(p.intervalMs, G.POLL.liveMs)
  assert.equal(G.plan(evs, T0, { 1: 1 }).intervalMs, G.POLL.pinnedLiveMs)
  assert.equal(G.plan(events([stored(3, 'nhl', '2026-11-26T00:00:00Z')]), T0, {}).intervalMs, null)
  assert.deepEqual(G.scoreboardUrl('ncaab', '20261125'), 'https://site.api.espn.com/apis/site/v2/sports/basketball/mens-college-basketball/scoreboard?dates=20261125&groups=50&limit=500')
})

// ------------------------------------------------------------- Poller with a fake clock
function harness(list, answers) {
  const h = { now: T0, timers: [], calls: [], hidden: false, updates: 0, evs: events(list), pins: {} }
  h.poller = new G.Poller({
    now: () => h.now, fetchJson: url => { h.calls.push(url); const a = answers(url); return a instanceof Error ? Promise.reject(a) : Promise.resolve(a) },
    setTimer: (fn, ms) => { const t = { fn, at: h.now + ms }; h.timers.push(t); return t }, clearTimer: t => { h.timers = h.timers.filter(x => x !== t) },
    hidden: () => h.hidden, events: () => h.evs, pins: () => h.pins, onUpdate: () => { h.updates++ }
  })
  h.advance = async ms => {                  // run due timers in order
    const end = h.now + ms
    for (;;) {
      h.timers.sort((a, b) => a.at - b.at); const t = h.timers[0]
      if (!t || t.at > end) break
      h.timers.shift(); h.now = t.at; await t.fn(); await new Promise(r => setImmediate(r))
    }
    h.now = end
  }
  return h
}
const board = (...evs) => ({ events: evs })

test('poller: no live games -> no requests; NBA live -> only NBA; NHL joins when it starts; stops when finished', async () => {
  let nbaState = 'in', nhlState = 'pre'
  const h = harness([stored(1, 'nba', '2026-11-25T14:00:00Z', 'in'), stored(2, 'nhl', '2026-11-25T16:00:00Z')], url =>
    /nba/.test(url) ? board(espnEvent(1, nbaState, 50, 40, nbaState === 'post' ? { detail: 'Final', name: 'STATUS_FINAL' } : {})) : board(espnEvent(2, nhlState, 1, 0, { detail: 'P1 12:00' })))
  h.poller.start(); await h.advance(0)
  assert.deepEqual(h.calls.map(u => u.split('/sports/')[1].split('/scoreboard')[0]), ['basketball/nba'])
  await h.advance(60000)
  assert.ok(h.calls.length >= 3 && h.calls.every(u => /nba/.test(u)), 'only NBA while NHL is hours away')
  const perMin = h.calls.length
  h.now = Date.parse('2026-11-25T15:52:00Z'); await h.advance(0)            // NHL game 8 min away: starts polling too
  await h.advance(26000)
  assert.ok(h.calls.some(u => /hockey/.test(u)))
  nbaState = 'post'; await h.advance(26000)
  assert.equal(G.section(h.evs[0]), 'finished')
  const before = h.calls.filter(u => /nba/.test(u)).length; await h.advance(120000)
  assert.equal(h.calls.filter(u => /nba/.test(u)).length, before, 'finished league is no longer polled')
  assert.ok(perMin <= 4, `about ${perMin} NBA requests per minute`)
  h.poller.stop()
})

test('poller: never one request per game; hidden tab reduces, visible wakes immediately', async () => {
  const list = Array.from({ length: 40 }, (_, i) => stored(100 + i, 'ncaab', '2026-11-25T14:30:00Z', 'in'))
  const h = harness(list, () => board(...list.map(e => espnEvent(e.eventId, 'in', 10, 8))))
  h.poller.start(); await h.advance(0)
  assert.equal(h.calls.length, 1, '40 live games, one scoreboard request')
  h.hidden = true; const n = h.calls.length; await h.advance(4 * 60000)
  assert.equal(h.calls.length, n, 'no polling for a hidden tab within 5 minutes')
  h.hidden = false; h.poller.wake(); await h.advance(0)
  assert.equal(h.calls.length, n + 1, 'visible again: refreshed at once')
  h.poller.stop()
})

test('poller: a failed live fetch keeps the shown score, marks stale, and recovery updates', async () => {
  let fail = false, score = 50
  const h = harness([stored(1, 'nba', '2026-11-25T14:00:00Z', 'in')], () => fail ? new Error('HTTP 503') : board(espnEvent(1, 'in', score, 40)))
  h.poller.start(); await h.advance(0)
  assert.equal(h.evs[0].score.home, 50)
  fail = true; score = 60; await h.advance(4 * 26000)
  assert.equal(h.evs[0].score.home, 50, 'never blanked')
  const p = G.plan(h.evs, h.now, {})
  assert.deepEqual(h.poller.stale(h.now, p), ['nba'])
  fail = false; await h.advance(26000)
  assert.equal(h.evs[0].score.home, 60); assert.deepEqual(h.poller.stale(h.now, G.plan(h.evs, h.now, {})), [])
  h.poller.stop()
})

test('query parameters: valid values applied, unknown ones fall back', () => {
  const days = G.dayList(T0, 0)
  assert.deepEqual(G.parseQuery('?league=NFL', GROUPS, days), { sport: 'football', league: 'nfl', mode: 'all', day: null })
  assert.deepEqual(G.parseQuery('?league=ncaab&filter=live', GROUPS, days), { sport: 'basketball', league: 'ncaab', mode: 'live', day: null })
  assert.deepEqual(G.parseQuery('?sport=basketball&filter=pinned&date=2026-11-27', GROUPS, days), { sport: 'basketball', league: 'all', mode: 'pinned', day: '2026-11-27' })
  assert.deepEqual(G.parseQuery('?league=XFL&sport=cricket&filter=all&date=2030-01-01', GROUPS, days), { sport: 'all', league: 'all', mode: 'all', day: null })
  assert.deepEqual(G.parseQuery('?date=2026-11-25%3Cscript%3E', GROUPS, days).day, null)
})

test('game details: sport-specific period labels, overtime, baseball top/bottom only from ESPN text', () => {
  const mk = (league, period, detail = '', state = 'in') => ({ leagueKey: league, period, detail, state })
  assert.equal(G.periodLabel(mk('nfl', 3)), 'Quarter 3'); assert.equal(G.periodLabel(mk('ncaaf', 5)), 'Overtime')
  assert.equal(G.periodLabel(mk('nba', 4)), 'Quarter 4'); assert.equal(G.periodLabel(mk('wnba', 6)), 'Overtime 2')
  assert.equal(G.periodLabel(mk('ncaab', 2)), '2nd half'); assert.equal(G.periodLabel(mk('ncaab', 3)), 'Overtime')
  assert.equal(G.periodLabel(mk('nhl', 2)), 'Period 2'); assert.equal(G.periodLabel(mk('nhl', 4)), 'Overtime')
  assert.equal(G.periodLabel(mk('mlb', 5, 'Top 5th')), 'Top of the 5th'); assert.equal(G.periodLabel(mk('mlb', 7, 'Bot 7th')), 'Bottom of the 7th')
  assert.equal(G.periodLabel(mk('mlb', 11, '')), 'Inning: 11th (extra innings)')       // no top/bottom invented
  assert.equal(G.periodLabel(mk('nba', 2, '', 'pre')), null)
})

test('game details: only fields the page has; scheduled / live / final / neutral / postponed / cancelled', () => {
  const base = { eventId: '401', leagueKey: 'nba', league: 'NBA', startMs: Date.parse('2026-11-26T01:00:00Z'), home: { name: 'Knicks' }, away: { name: 'Celtics' },
    venue: 'MSG', neutralSite: false, score: { home: null, away: null }, period: null, clock: null, detail: '', live: null }
  const rows = (ev, ctx = {}) => Object.fromEntries(G.details(ev, { offset: 0, zone: 'GMT', scheduleAt: '2026-11-25T16:03:26Z', pinned: false, ...ctx }))
  const pre = rows({ ...base, state: 'pre' })
  assert.deepEqual([pre.Status, pre.Quarter, pre.Clock, pre.Score], ['Scheduled', 'Not started', 'Not started', 'No score yet'])
  assert.equal(pre['Scheduled start'], 'Thu 26 Nov 2026, 01:00 GMT (Wed 25 Nov 2026, 20:00 EST)')
  assert.match(pre.Data, /^Schedule \(updated Wed 25 Nov 2026, 16:03 GMT\)$/)
  const est = rows({ ...base, state: 'pre' }, { offset: -300, zone: 'EST' })
  assert.equal(est['Scheduled start'], 'Wed 25 Nov 2026, 20:00 EST (Thu 26 Nov 2026, 01:00 GMT)')
  const live = rows({ ...base, state: 'in', period: 3, clock: '4:21', detail: 'Q3 4:21', score: { home: 74, away: 78 }, live: { at: Date.parse('2026-11-26T02:10:05Z') } }, { pinned: true })
  assert.deepEqual([live.Status, live.Quarter, live.Clock, live.Score, live['My Games']], ['Live · Q3 4:21', 'Quarter 3', '4:21', 'Celtics 78, Knicks 74', 'Pinned ★'])
  assert.equal(live.Data, 'Live scoreboard, refreshed 02:10 GMT')
  const noClock = rows({ ...base, state: 'in', period: 2, clock: null })
  assert.equal(noClock.Clock, 'Not provided by the scoreboard')
  const fin = rows({ ...base, state: 'post', period: 4, detail: 'Final/OT', score: { home: 101, away: 99 } })
  assert.deepEqual([fin.Status, fin.Clock], ['Final · Final/OT', 'Game over'])
  const neutral = rows({ ...base, state: 'pre', neutralSite: true, venue: 'Barclays Center' })
  assert.deepEqual([neutral['Home team'], neutral.Venue], ['Knicks (listed home; neutral site)', 'Barclays Center · neutral site'])
  assert.equal(rows({ ...base, state: 'pre', postponed: true }).Status, 'Postponed')
  assert.equal(rows({ ...base, state: 'pre', cancelled: true }).Status, 'Cancelled')
  assert.equal(rows({ ...base, state: 'pre', venue: '' }).Venue, 'Not provided by the scoreboard')
  assert.equal(rows({ ...base, leagueKey: 'mlb', league: 'MLB', state: 'in', period: 5, detail: 'Top 5th' }).Inning, 'Top of the 5th')
})

test('external links: only verified https ESPN game pages of this exact event', () => {
  const espn = (url, verified = true) => ({ type: 'espn', url, verified })
  const ok = G.safeLinks([espn('https://www.espn.com/nba/game/_/gameId/401910061/wizards-hornets')], 'nba', '401910061')
  assert.deepEqual(ok, [{ type: 'espn', label: 'Open on ESPN', url: 'https://www.espn.com/nba/game/_/gameId/401910061/wizards-hornets' }])
  for (const [lg, path] of [['nfl', 'nfl'], ['ncaaf', 'college-football'], ['wnba', 'wnba'], ['ncaab', 'mens-college-basketball'], ['mlb', 'mlb'], ['nhl', 'nhl']])
    assert.equal(G.safeLinks([espn(`https://www.espn.com/${path}/game/_/gameId/5/a-b`)], lg, '5').length, 1, lg)
  for (const bad of ['javascript:alert(1)', 'data:text/html,x', 'file:///etc/passwd', 'http://www.espn.com/nba/game/_/gameId/5', 'https://espn.com.evil.io/nba/game/_/gameId/5',
    'https://www.espn.com/nba/game/_/gameId/6', 'https://www.espn.com/nhl/game/_/gameId/5', 'not a url', 42])
    assert.deepEqual(G.safeLinks([espn(bad)], 'nba', '5'), [], String(bad))
  assert.deepEqual(G.safeLinks([espn('https://www.espn.com/nba/game/_/gameId/5', false)], 'nba', '5'), [])            // unverified: dropped
  assert.deepEqual(G.safeLinks([{ type: 'other', url: 'https://example.com', verified: true }], 'nba', '5'), [])     // unknown link type
  assert.deepEqual(G.safeLinks(null, 'nba', '5'), []); assert.deepEqual(G.validate(stored(5, 'nba', '2026-11-25T23:00:00Z')).links, [])   // events without links still load
})

test('StatBroadcast links: NCAAF / NCAAB only, exact https statbroadcast.com pages, ESPN first, one per type', () => {
  const sb = (url, verified = true) => ({ type: 'statbroadcast', url, verified })
  const espnNcaab = { type: 'espn', url: 'https://www.espn.com/mens-college-basketball/game/_/gameId/5/a-b', verified: true }
  const SBU = 'https://stats.statbroadcast.com/broadcast/?id=123456'
  assert.deepEqual(G.safeLinks([sb(SBU), espnNcaab], 'ncaab', '5'), [
    { type: 'espn', label: 'Open on ESPN', url: espnNcaab.url }, { type: 'statbroadcast', label: 'Live stats on StatBroadcast', url: SBU }])   // ESPN first whatever the order
  assert.equal(G.safeLinks([sb('https://www.statbroadcast.com/events/x?id=1')], 'ncaaf', '5').length, 1)
  assert.equal(G.safeLinks([sb('https://statbroadcast.com/x')], 'ncaaf', '5').length, 1)
  for (const lg of ['nfl', 'nba', 'wnba', 'mlb', 'nhl']) assert.deepEqual(G.safeLinks([sb(SBU)], lg, '5'), [], lg)
  for (const bad of ['http://stats.statbroadcast.com/broadcast/?id=1', 'javascript:alert(1)', 'data:text/html,x', 'file:///etc/passwd', 'not a url', '',
    'https://statbroadcast.com.evil.io/x', 'https://evilstatbroadcast.com/x', 'https://user@statbroadcast.com/x', 'https://statbroadcast.com:8443/x',
    'https://a.b.statbroadcast.com/x', 'https://statbroadcast.com/', 'https://statbroadcast.com', 'https://statbroadcast.com/x y', 'https://statbroadcast.com/x\n',
    'https://statbroadcast.com/"><script>', 'https://STATBROADCAST.COM/x', 'https://statbroadcast.com/' + 'a'.repeat(300), 42, null])
    assert.deepEqual(G.safeLinks([sb(bad)], 'ncaab', '5'), [], String(bad))
  assert.deepEqual(G.safeLinks([sb(SBU, false)], 'ncaab', '5'), [])                                                     // unverified: dropped
  assert.equal(G.safeLinks([espnNcaab, sb(SBU), sb('https://statbroadcast.com/other'), espnNcaab], 'ncaab', '5').length, 2)   // no duplicates
})

test('StatBroadcast university shortcuts: by ESPN team id in NCAAF and NCAAB, away then home, only without an exact game link', () => {
  const MEM = 'https://www.statbroadcast.com/events/statmonitr.php?gid=mem', MER = 'https://www.statbroadcast.com/events/statmonitr.php?gid=mer'
  const side = (id, code, name, short) => ({ id: String(id), code, name, shortName: short, logo: '', monitored: !!code, rosterCode: code })
  const game = (lg, extra = {}) => stored(9, lg, '2026-11-25T23:00:00Z', 'pre', {
    homeTeam: side(235, 'MEM', 'Memphis Tigers', 'Memphis'), awayTeam: side(2382, 'MER', 'Mercer Bears', 'Mercer'),
    externalLinks: [{ type: 'espn', url: `https://www.espn.com/${lg === 'ncaaf' ? 'college-football' : lg === 'ncaab' ? 'mens-college-basketball' : lg}/game/_/gameId/9/x`, verified: true }], ...extra })
  const load = (ev, schools) => G.load({ events: [ev], statbroadcastSchools: schools }).events[0]
  const both = { 235: MEM, 2382: MER }
  for (const lg of ['ncaab', 'ncaaf']) {                                                                           // one entry serves both sports
    const e = load(game(lg), both)
    assert.deepEqual(e.links.map(l => l.type), ['espn'], lg)                                                         // ESPN stays the first link
    assert.deepEqual(e.schoolLinks, [{ type: 'statbroadcast-school', label: 'StatBroadcast — Mercer', team: 'Mercer', side: 'away', url: MER },
      { type: 'statbroadcast-school', label: 'StatBroadcast — Memphis', team: 'Memphis', side: 'home', url: MEM }], lg)             // away, then home
  }
  // different roster codes in the two sports, same ESPN id: both match the one entry
  const buf = { 2084: 'https://www.statbroadcast.com/events/statmonitr.php?gid=buff' }
  for (const [lg, code] of [['ncaaf', 'BUFF'], ['ncaab', 'BUF']])
    assert.deepEqual(load(game(lg, { awayTeam: side(2084, code, 'Buffalo Bulls', 'Buffalo') }), buf).schoolLinks.map(l => l.team), ['Buffalo'], lg)
  assert.deepEqual(load(game('ncaab'), { 2382: MER }).schoolLinks.map(l => l.team), ['Mercer'])                     // only away mapped
  assert.deepEqual(load(game('ncaab'), { 235: MEM }).schoolLinks.map(l => l.team), ['Memphis'])                    // only home mapped
  assert.deepEqual(load(game('ncaab'), {}).schoolLinks, [])                                                         // neither
  assert.deepEqual(load(game('ncaab'), undefined).schoolLinks, [])                                                  // schedule without the block
  assert.equal(load(game('ncaab', { neutralSite: true }), both).schoolLinks.length, 2)                              // neutral site: both
  const exact = load(game('ncaab', { externalLinks: [...game('ncaab').externalLinks, { type: 'statbroadcast', url: 'https://stats.statbroadcast.com/broadcast/?id=1', verified: true }] }), both)
  assert.deepEqual([exact.links.map(l => l.type), exact.schoolLinks], [['espn', 'statbroadcast'], []])             // exact game link wins
  for (const lg of ['nfl', 'nba', 'wnba', 'mlb', 'nhl']) assert.deepEqual(load(game(lg), both).schoolLinks, [], lg) // college only
  // matched by id only: a non-monitored opponent with a mapped id still matches; names and codes never do
  assert.deepEqual(load(game('ncaab', { awayTeam: side(2382, null, 'Mercer Bears', 'Mercer') }), both).schoolLinks.map(l => l.team), ['Mercer', 'Memphis'])
  assert.deepEqual(load(game('ncaab'), { MER: MER, Mercer: MER, 'Mercer Bears': MER }).schoolLinks, [])
  assert.deepEqual(load(game('ncaab', { awayTeam: side(-1, null, 'TBD', 'TBD') }), { '-1': MER, 235: MEM }).schoolLinks.map(l => l.team), ['Memphis'])   // TBD slot
  assert.equal(load(game('ncaab'), { 235: MEM, 2382: MEM }).schoolLinks.length, 1)                                 // the same URL appears once
  for (const bad of ['http://www.statbroadcast.com/events/statmonitr.php?gid=mem', 'javascript:alert(1)', 'https://evil.io/events/statmonitr.php?gid=mem',
    'https://statbroadcast.com.evil.io/x', 'https://user@statbroadcast.com/x', 'https://statbroadcast.com:8443/x', 'https://statbroadcast.com/', 42, null, { url: MEM }])
    assert.deepEqual(load(game('ncaab'), { 235: bad }).schoolLinks, [], String(bad))
  const plain = m => JSON.parse(JSON.stringify(m))
  assert.deepEqual(plain(G.safeSchoolMap({ 235: MEM, '0235': MEM, ' 235': MEM, abc: MEM, constructor: MEM, ncaab: { 235: MEM } })), { 235: MEM })
  assert.deepEqual(plain(G.safeSchoolMap([MEM])), {}); assert.deepEqual(plain(G.safeSchoolMap('x')), {})
})

test('row quick links: SB only for a team with a verified direct university page (no generic fallback) on live, upcoming and finished college games; ESPN always; exact link replaces SB', () => {
  const MEM = 'https://www.statbroadcast.com/events/statmonitr.php?gid=mem', MER = 'https://www.statbroadcast.com/events/statmonitr.php?gid=mer'
  const EX = 'https://stats.statbroadcast.com/broadcast/?id=7'
  assert.equal(G.SB_DIRECTORY, undefined)                                                              // the generic directory fallback is gone
  const side = (id, code, name) => ({ id: String(id), code, name, shortName: name, logo: '', monitored: true, rosterCode: code })
  const path = lg => ({ ncaaf: 'college-football', ncaab: 'mens-college-basketball' })[lg] || lg
  const espn = lg => `https://www.espn.com/${path(lg)}/game/_/gameId/9/x`
  const game = (lg, state, extra = {}) => stored(9, lg, '2026-11-25T23:00:00Z', state, {
    homeTeam: side(235, 'MEM', 'Memphis'), awayTeam: side(2382, 'MER', 'Mercer'), externalLinks: [{ type: 'espn', url: espn(lg), verified: true }], ...extra })
  const q = (ev, schools) => G.quickLinks(G.load({ events: [ev], statbroadcastSchools: schools }).events[0])
  for (const lg of ['ncaaf', 'ncaab']) {
    for (const st of ['pre', 'in', 'post']) {
      assert.deepEqual(q(game(lg, st), { 235: MEM, 2382: MER }), { away: { url: MER }, home: { url: MEM }, exact: null, espn: espn(lg) }, lg + st + ' both mapped')
      assert.deepEqual(q(game(lg, st), { 2382: MER }), { away: { url: MER }, home: null, exact: null, espn: espn(lg) }, lg + st + ' only away mapped')
      assert.deepEqual(q(game(lg, st), { 235: MEM }), { away: null, home: { url: MEM }, exact: null, espn: espn(lg) }, lg + st + ' only home mapped')
      assert.deepEqual(q(game(lg, st), {}), { away: null, home: null, exact: null, espn: espn(lg) }, lg + st + ' neither mapped: ESPN only')
      assert.deepEqual(q(game(lg, st), undefined), { away: null, home: null, exact: null, espn: espn(lg) }, lg + st + ' schedule without the block')
    }
    const exact = game(lg, 'in', { externalLinks: [{ type: 'espn', url: espn(lg), verified: true }, { type: 'statbroadcast', url: EX, verified: true }] })
    assert.deepEqual(q(exact, { 235: MEM, 2382: MER }), { away: null, home: null, exact: EX, espn: espn(lg) }, lg + ' exact replaces both SB')
    assert.deepEqual(q({ ...exact, status: { ...exact.status, state: 'post', completed: true } }, { 235: MEM, 2382: MER }), { away: null, home: null, exact: EX, espn: espn(lg) }, lg + ' finished: exact link still replaces SB')
  }
  assert.deepEqual(q(game('ncaab', 'pre'), { 235: MEM, 2382: MEM }), { away: { url: MEM }, home: { url: MEM }, exact: null, espn: espn('ncaab') })   // same URL both sides
  assert.deepEqual(q(game('ncaab', 'pre', { awayTeam: side(-1, null, 'TBD') }), { 235: MEM, '-1': MER }), { away: null, home: { url: MEM }, exact: null, espn: espn('ncaab') })   // TBD slot
  for (const flag of ['postponed', 'cancelled'])
    assert.deepEqual(q(game('ncaab', 'pre', { status: { state: 'pre', detail: '', completed: false, postponed: flag === 'postponed', cancelled: flag === 'cancelled', delayed: false } }), { 235: MEM }),
      { away: null, home: null, exact: null, espn: espn('ncaab') }, flag)
  for (const lg of ['nfl', 'nba', 'wnba', 'mlb', 'nhl'])
    for (const st of ['pre', 'in', 'post']) assert.deepEqual(q(game(lg, st), { 235: MEM, 2382: MER }), { away: null, home: null, exact: null, espn: espn(lg) }, lg + st)
  assert.deepEqual(q(game('ncaab', 'pre', { externalLinks: [] }), {}), { away: null, home: null, exact: null, espn: null })   // nothing to show
  // never a generic page: every SB link that can appear is a mapped university page
  for (const m of [{}, { 235: MEM }, { 2382: MER }, { 235: MEM, 2382: MER }])
    for (const s of ['away', 'home']) { const x = q(game('ncaab', 'in'), m)[s]; assert.ok(x === null || Object.values(m).includes(x.url), JSON.stringify(m)) }
})

// ---------------------------------------------------------------- NBA official postgame Game Books (read-only on the page)
const rep = (o = {}) => ({ league: 'NBA', eventId: '901', nbaGameId: '0022600319', date: '2026-12-01', away: 'IND', home: 'CLE', officialGameUrl: 'https://www.nba.com/game/0022600319',
  status: 'available', gameBookUrl: 'https://statsdmz.nba.com/pdfs/20261201/20261201_INDCLE_book.pdf', lastCheckedAt: '2026-12-02T12:00:00Z', ...o })
const nbaWith = (state, r, league = 'nba') => G.load({ events: [stored(901, league, '2026-12-02T00:00:00Z', state)] }, { reports: { '901': r } }).events[0]

test('postgame: only NBA Finals with a verified official game get a report; others are untouched', () => {
  assert.equal(G.postgame(nbaWith('pre', rep({ status: 'not_applicable', gameBookUrl: undefined }))), null)         // scheduled
  assert.equal(G.postgame(nbaWith('in', rep())), null)                                                             // live: no Game Book control
  assert.equal(G.postgame(nbaWith('post', rep(), 'nhl')), null)                                                    // other league
  assert.equal(nbaWith('post', rep(), 'nhl').report, null)
  assert.deepEqual(G.postgame(nbaWith('post', null)), { state: 'unmatched', page: null, book: null, checkedMs: null })   // reports read, no official match: quiet, no NBA.com
  assert.equal(G.postgame(G.load({ events: [stored(901, 'nba', '2026-12-02T00:00:00Z', 'post')] }).events[0]), null)   // no reports file
  const ok = G.postgame(nbaWith('post', rep()))
  assert.deepEqual(ok, { state: 'available', page: 'https://www.nba.com/game/0022600319', book: 'https://statsdmz.nba.com/pdfs/20261201/20261201_INDCLE_book.pdf', checkedMs: Date.parse('2026-12-02T12:00:00Z') })
})

test('postgame: waiting / pending / error keep NBA.com and show no PDF; the game stays Final', () => {
  for (const [st, want] of [['not_applicable', 'waiting'], ['waiting', 'waiting'], ['pending', 'pending'], ['error', 'error'], ['bogus', 'waiting']]) {
    const ev = nbaWith('post', rep({ status: st, gameBookUrl: undefined }))
    const p = G.postgame(ev)
    assert.deepEqual([p.state, p.book, p.page, G.section(ev)], [want, null, 'https://www.nba.com/game/0022600319', 'finished'], st)
  }
})

test('postgame: every stored link is re-checked (no guessed, foreign, http or mismatched URL is shown)', () => {
  for (const bad of ['https://statsdmz.nba.com/pdfs/20261201/20261201_CLEIND_book.pdf', 'https://statsdmz.nba.com/pdfs/20261130/20261130_INDCLE_book.pdf',
    'https://statsdmz.nba.com/pdfs/20261201/20261130_INDCLE_book.pdf', 'http://statsdmz.nba.com/pdfs/20261201/20261201_INDCLE_book.pdf',
    'https://statsdmz.nba.com.evil.io/pdfs/20261201/20261201_INDCLE_book.pdf', 'https://www.espn.com/nba/game/_/gameId/901', 'javascript:alert(1)', 42])
    assert.deepEqual([G.postgame(nbaWith('post', rep({ gameBookUrl: bad }))).state, G.postgame(nbaWith('post', rep({ gameBookUrl: bad }))).book], ['pending', null], String(bad))
  for (const badPage of ['https://www.nba.com/game/0022600320', 'https://www.nba.com/game/ind-vs-cle-0022600319', 'http://www.nba.com/game/0022600319', 'https://nba.com/game/0022600319', 'https://www.espn.com/nba/game/_/gameId/901'])
    { const ev = nbaWith('post', rep({ officialGameUrl: badPage })); assert.deepEqual([ev.report, G.postgame(ev).state, G.postgame(ev).page], [null, 'unmatched', null], badPage) }
  assert.equal(nbaWith('post', rep({ nbaGameId: '401910068', officialGameUrl: 'https://www.nba.com/game/401910068' })).report, null)   // an ESPN id is not an NBA id
  assert.equal(nbaWith('post', rep({ eventId: '902' })).report, null)                                                // a report for another event
  assert.equal(nbaWith('post', rep({ league: 'WNBA' })).report, null)
})

test('postgame summary: NBA Finals in the view only; unmatched counted honestly; hidden without NBA Finals', () => {
  const mk = (id, state, r, lg = 'nba') => ({ ...stored(id, lg, '2026-12-02T00:00:00Z', state) })
  const list = G.load({ events: [mk(1, 'post'), mk(2, 'post'), mk(3, 'post'), mk(4, 'in'), mk(5, 'post', null, 'nhl')] },
    { reports: { 1: rep({ eventId: '1' }), 2: rep({ eventId: '2', status: 'pending', gameBookUrl: undefined }) } }).events
  assert.deepEqual(G.postgameSummary(list), { total: 3, ready: 1, unmatched: 1 })
  assert.equal(G.postgameSummary(list.filter(e => e.leagueKey === 'nhl' || e.state === 'in')), null)
  assert.deepEqual(G.postgameSummary(list.slice(0, 1)), { total: 1, ready: 1, unmatched: 0 })
})

test('postgame: a live overlay that ends the game keeps the stored report (Final first, report as stored)', () => {
  const ev = nbaWith('in', rep({ status: 'not_applicable', gameBookUrl: undefined }))
  assert.equal(G.postgame(ev), null)
  G.merge(ev, G.liveFields(espnEvent(901, 'post', 107, 124, { name: 'STATUS_FINAL', detail: 'Final' })), T0)
  assert.deepEqual([G.section(ev), G.postgame(ev).state, G.postgame(ev).page], ['finished', 'waiting', 'https://www.nba.com/game/0022600319'])
})

test('postgame code on the page uses no ESPN link and never fetches NBA', async () => {
  const fs = await import('node:fs')
  const src = fs.readFileSync(new URL('../events/games.js', import.meta.url), 'utf8')
  const block = src.slice(src.indexOf('NBA official postgame Game Books (read-only here)'), src.indexOf('function load(doc, reportsDoc)'))
  assert.ok(block.length > 500 && !/espn/i.test(block) && !/fetch\(|XMLHttpRequest/.test(block))
  const page = fs.readFileSync(new URL('../events/index.html', import.meta.url), 'utf8')
  assert.ok(!/fetch(Json)?\([^)]*nba\.com/.test(page))
})

test('postgame: a stored "unmatched" entry (no NBA game id) shows the quiet unmatched state, never NBA.com', () => {
  const ev = nbaWith('post', { league: 'NBA', eventId: '901', date: '2026-12-01', away: 'ATL', home: 'MIA', status: 'unmatched', reason: 'no official record', firstSeenAt: '2026-12-02T12:00:00Z' })
  assert.deepEqual([ev.report, G.postgame(ev)], [null, { state: 'unmatched', page: null, book: null, checkedMs: null }])
  // official-only entries are keyed "nba-official:<id>" and never attach to a schedule event
  const list = G.load({ events: [stored(901, 'nba', '2026-12-02T00:00:00Z', 'post')] }, { reports: { 'nba-official:0022600319': rep({ eventId: null }) } }).events
  assert.equal(G.postgame(list[0]).state, 'unmatched')
})
