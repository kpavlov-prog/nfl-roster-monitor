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
  assert.equal(rows({ ...base, state: 'post', period: 4, detail: 'Final', score: { home: 101, away: 99 } }).Status, 'Final')   // never "Final · Final"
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
  assert.deepEqual(G.postgame(nbaWith('post', null)), { state: 'unmatched', page: null, book: null, checkedMs: null, league: 'nba' })   // reports read, no official match: quiet, no NBA.com
  assert.equal(G.postgame(G.load({ events: [stored(901, 'nba', '2026-12-02T00:00:00Z', 'post')] }).events[0]), null)   // no reports file
  const ok = G.postgame(nbaWith('post', rep()))
  assert.deepEqual(ok, { state: 'available', page: 'https://www.nba.com/game/0022600319', book: 'https://statsdmz.nba.com/pdfs/20261201/20261201_INDCLE_book.pdf', checkedMs: Date.parse('2026-12-02T12:00:00Z'), league: 'nba' })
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
  assert.deepEqual([ev.report, G.postgame(ev)], [null, { state: 'unmatched', page: null, book: null, checkedMs: null, league: 'nba' }])
  // official-only entries are keyed "nba-official:<id>" and never attach to a schedule event
  const list = G.load({ events: [stored(901, 'nba', '2026-12-02T00:00:00Z', 'post')] }, { reports: { 'nba-official:0022600319': rep({ eventId: null }) } }).events
  assert.equal(G.postgame(list[0]).state, 'unmatched')
})

// ---------------------------------------------------------------- NFL official postgame Game Books (read-only on the page)
const NFL_ID = 'abdfe629-4feb-11f1-abca-2c54536568a9'
const NFL_BOOK = `https://static.www.nfl.com/image/upload/v1796125728/gamecenter/${NFL_ID}.pdf`
const nflRep = (o = {}) => ({ league: 'NFL', eventId: '701', nflGameId: NFL_ID, gameCenterUrl: 'https://www.nfl.com/games/panthers-at-buccaneers-2026-reg-12',
  identitySource: 'validated_historical_slug', status: 'available', gameBookUrl: NFL_BOOK, lastCheckedAt: '2026-12-02T12:00:00Z', ...o })
const nflWith = (state, r, key = 'nfl:701', league = 'nfl') => G.load({ events: [stored(701, league, '2026-12-01T01:15:00Z', state)] }, { reports: { [key]: r } }).events[0]

test('NFL postgame: verified Game Book + NFL.com; scheduled / live get nothing', () => {
  assert.deepEqual(G.postgame(nflWith('post', nflRep())), { state: 'available', page: 'https://www.nfl.com/games/panthers-at-buccaneers-2026-reg-12', book: NFL_BOOK, checkedMs: Date.parse('2026-12-02T12:00:00Z'), league: 'nfl' })
  assert.equal(G.postgame(nflWith('pre', nflRep({ status: 'not_applicable', gameBookUrl: undefined }))), null)
  assert.equal(G.postgame(nflWith('in', nflRep())), null)
  for (const [st, want] of [['pending', 'pending'], ['waiting', 'waiting'], ['error', 'error']])
    assert.deepEqual([G.postgame(nflWith('post', nflRep({ status: st, gameBookUrl: undefined }))).state, G.postgame(nflWith('post', nflRep({ status: st, gameBookUrl: undefined }))).book], [want, null], st)
})

test('NFL postgame: not matched / invalid identity -> quiet unmatched, never NFL.com', () => {
  const nm = G.postgame(nflWith('post', { league: 'NFL', eventId: '701', status: 'not_matched', reason: 'no Game Center at the candidate (HTTP 404)' }))
  assert.deepEqual(nm, { state: 'unmatched', page: null, book: null, checkedMs: null, league: 'nfl' })
  for (const bad of [{ nflGameId: 'abdfe629' }, { gameCenterUrl: 'http://www.nfl.com/games/panthers-at-buccaneers-2026-reg-12' }, { gameCenterUrl: 'https://www.nfl.com.evil.io/games/panthers-at-buccaneers-2026-reg-12' },
    { gameCenterUrl: 'https://www.nfl.com/games/../teams' }, { gameCenterUrl: 'https://www.espn.com/nfl/game/_/gameId/701' }, { eventId: '702' }, { league: 'NBA' }])
    assert.deepEqual([nflWith('post', nflRep(bad)).report, G.postgame(nflWith('post', nflRep(bad))).state, G.postgame(nflWith('post', nflRep(bad))).page], [null, 'unmatched', null], JSON.stringify(bad))
})

test('NFL postgame: Game Book shown only on static.www.nfl.com with the game\'s own UUID', () => {
  for (const bad of [NFL_BOOK.replace(NFL_ID, 'a8fb0d78-4feb-11f1-abca-2c54536568a9'), NFL_BOOK.replace('https://', 'http://'), NFL_BOOK.replace('static.www.nfl.com', 'static.www.nfl.com.evil.io'),
    'https://static.www.nfl.com/league/apps/league-site/media-guides/2026/2026-Record-and-Fact-Book.pdf', 'https://statsdmz.nba.com/pdfs/20261201/20261201_INDCLE_book.pdf'])
    assert.deepEqual([G.postgame(nflWith('post', nflRep({ gameBookUrl: bad }))).state, G.postgame(nflWith('post', nflRep({ gameBookUrl: bad }))).book], ['pending', null], bad)
})

test('NFL and NBA reports never cross: keys and validators are per league', () => {
  assert.equal(nflWith('post', nflRep(), '701').report, null)                                           // an NFL entry must be keyed "nfl:<id>"
  assert.equal(G.load({ events: [stored(701, 'nba', '2026-12-01T01:15:00Z', 'post')] }, { reports: { 'nfl:701': nflRep() } }).events[0].report, null)
  const mixed = G.load({ events: [stored(701, 'nfl', '2026-12-01T01:15:00Z', 'post'), stored(901, 'nba', '2026-12-02T00:00:00Z', 'post')] }, { reports: { 'nfl:701': nflRep(), '901': rep() } }).events
  assert.deepEqual(G.postgameSummary(mixed), { total: 2, ready: 2, unmatched: 0 })
  assert.equal(G.postgame(mixed[1]).league, 'nba')
})

// ---------------------------------------------------------------- Postgame Control Center (pure parts)
const NOWPG = Date.parse('2026-12-02T20:00:00Z')
const pgDoc = () => ({ reports: {
  '901': rep({ eventId: '901', date: '2026-12-01' }),                                                                   // NBA ready
  '902': rep({ eventId: '902', date: '2026-11-30', status: 'pending', gameBookUrl: undefined, nbaGameId: '0022600320', officialGameUrl: 'https://www.nba.com/game/0022600320' }),
  '903': { league: 'NBA', eventId: '903', date: '2026-11-29', away: 'ATL', home: 'MIA', status: 'unmatched' },
  'nfl:701': nflRep({ date: '2026-11-30' }),                                                                            // NFL ready
  'nfl:official:abbf352d-4feb-11f1-abca-2c54536568a9': nflRep({ eventId: null, date: '2026-11-27', away: 'DEN', home: 'PIT', status: 'error', gameBookUrl: undefined,
    nflGameId: 'abbf352d-4feb-11f1-abca-2c54536568a9', gameCenterUrl: 'https://www.nfl.com/games/broncos-at-steelers-2026-reg-12' }),
  'nfl:702': nflRep({ eventId: '702', date: '2026-12-03', status: 'not_applicable', gameBookUrl: undefined }),        // not Final: not a report
  '880': rep({ eventId: '880', date: '2026-10-20' }) } })                                                              // older than 30 days

test('control center: counts per league, combined and attention; window and not-applicable excluded', () => {
  const items = G.reportList(pgDoc(), [], NOWPG)
  const c = G.reportCounts(items)
  assert.deepEqual(c.leagues.nba, { total: 3, ready: 1, pending: 1, not_matched: 1, error: 0 })
  assert.deepEqual(c.leagues.nfl, { total: 2, ready: 1, pending: 0, not_matched: 0, error: 1 })
  assert.deepEqual([c.all.total, c.all.ready, c.attention], [5, 2, 3])
  assert.ok(!items.some(i => i.key === '880' || i.key === 'nfl:702'))
})

test('control center: attention-first order, filters, all-ready and no-finals', () => {
  const items = G.reportList(pgDoc(), [], NOWPG)
  assert.deepEqual(items.map(i => i.state), ['error', 'not_matched', 'pending', 'ready', 'ready'])
  assert.deepEqual(G.filterReports(items, { state: 'attention' }).map(i => i.key), ['nfl:official:abbf352d-4feb-11f1-abca-2c54536568a9', '903', '902'])
  assert.deepEqual(G.filterReports(items, { state: 'ready' }).map(i => i.date), ['2026-12-01', '2026-11-30'])           // newest ready first
  assert.deepEqual(G.filterReports(items, { state: 'all', league: 'nfl' }).length, 2)
  assert.deepEqual(G.filterReports(items, { state: 'error' }).length, 1)
  const ready = G.reportList({ reports: { '901': rep({ eventId: '901' }) } }, [], NOWPG)
  assert.equal(G.reportCounts(ready).attention, 0)
  assert.deepEqual(G.reportList({ reports: {} }, [], NOWPG), [])                                                        // no Finals in scope
  assert.deepEqual(G.reportList(null, [], NOWPG), [])                                                                   // no reports file
})

test('control center: links re-checked; Finals of our schedule without a report count as not matched', () => {
  const doc = pgDoc(); doc.reports['901'].gameBookUrl = 'https://evil.example/x.pdf'
  const evs = G.load({ events: [stored(901, 'nba', '2026-12-02T00:00:00Z', 'post'), stored(905, 'nfl', '2026-12-01T01:15:00Z', 'post')] }, doc).events
  const items = G.reportList(doc, evs, NOWPG)
  assert.equal(items.find(i => i.key === '901').state, 'pending')
  assert.equal(items.find(i => i.key === '901').book, null)
  assert.deepEqual(items.find(i => i.key === 'nfl:905'), { key: 'nfl:905', league: 'nfl', state: 'not_matched', date: '2026-11-30', eventId: '905', away: 'Away Team', home: 'Home Team', page: null, book: null, gameId: null, timing: { finalMs: null, lookupMs: null, resolvedMs: null, fileMs: null, history: [] } })
  assert.equal(items.find(i => i.key.startsWith('nfl:official')).page, 'https://www.nfl.com/games/broncos-at-steelers-2026-reg-12')
})

test('timing: real delay only; unknown stays unknown; audit events validated', () => {
  const timed = rep({ eventId: '901', finalDetectedAt: '2026-12-02T02:20:00Z', firstLookupAt: '2026-12-02T02:22:00Z', resolvedAt: '2026-12-02T02:24:18Z',
    gameBookLastModified: '2026-12-02T02:23:05Z', history: [{ at: '2026-12-02T02:20:00Z', event: 'final_detected' }, { at: '2026-12-02T02:24:18Z', event: 'available' }, { at: 'junk', event: 'available' }, { at: '2026-12-02T02:25:00Z', event: 'hacked' }] })
  const items = G.reportList({ reports: { '901': timed, '904': rep({ eventId: '904' }) } }, [], NOWPG)
  assert.deepEqual(G.delayStats(items), { n: 1, avgMs: 258000 })
  assert.equal(G.durationLabel(258000), '4m 18s'); assert.equal(G.durationLabel(3720000), '1h 2m'); assert.equal(G.durationLabel(null), null)
  assert.deepEqual(items.find(i => i.key === '901').timing.history.map(h => h.event), ['final_detected', 'available'])
  assert.deepEqual(items.find(i => i.key === '904').timing, { finalMs: null, lookupMs: null, resolvedMs: null, fileMs: null, history: [] })
  assert.equal(G.delayStats(items.filter(i => i.key === '904')), null)
  assert.equal(G.readyToday(items, NOWPG, 0), 1)
  assert.equal(G.safeReport(timed, '901').timing.finalMs, Date.parse('2026-12-02T02:20:00Z'))
})

// ---------------------------------------------------------------- official NHL.com Gamecenter (officialLinks.nhl)
const nhlTeam = (id, code, roster, name) => ({ id: String(id), code, name, shortName: name.split(' ').pop(), logo: '', monitored: true, rosterCode: roster })
const NHL_URL = 'https://www.nhl.com/gamecenter/tbl-vs-ott/2026/12/05/2026020412'
function nhlStored(state, link = { gameId: '2026020412', url: NHL_URL, date: '2026-12-05', away: 'TBL', home: 'OTT' }, extra = {}) {
  return stored(401892864, 'nhl', '2026-12-06T00:00:00Z', state, { espnDate: '20261205', homeTeam: nhlTeam(14, 'OTT', 'OTT', 'Ottawa Senators'),
    awayTeam: nhlTeam(20, 'TB', 'TBL', 'Tampa Bay Lightning'), ...(link ? { officialLinks: { nhl: link } } : {}), ...extra })
}

test('NHL Gamecenter: verified link kept for scheduled, live and final games', () => {
  for (const st of ['pre', 'in', 'post']) assert.deepEqual(events([nhlStored(st)])[0].nhl, { gameId: '2026020412', url: NHL_URL }, st)
  const pp = nhlStored('pre'); pp.status.postponed = true
  assert.deepEqual(events([pp])[0].nhl, { gameId: '2026020412', url: NHL_URL })        // postponed: still the official game
})

test('NHL Gamecenter: missing, malformed or mismatched identity -> no link', () => {
  const base = { gameId: '2026020412', url: NHL_URL, date: '2026-12-05', away: 'TBL', home: 'OTT' }
  const bad = [null, { ...base, gameId: '401892864' }, { ...base, url: 'http://www.nhl.com/gamecenter/tbl-vs-ott/2026/12/05/2026020412' },
    { ...base, url: 'https://nhl.com.evil.example/gamecenter/tbl-vs-ott/2026/12/05/2026020412' }, { ...base, url: NHL_URL + '?x=1' },
    { ...base, url: 'https://www.nhl.com/gamecenter/ott-vs-tbl/2026/12/05/2026020412' }, { ...base, date: '2026-12-06' },
    { ...base, gameId: '2026020413' }, { ...base, away: 'OTT', home: 'TBL' }, { ...base, away: 'COL' }, { ...base, url: 42 }]
  bad.forEach((l, i) => assert.equal(events([nhlStored('post', l)])[0].nhl, null, 'case ' + i))
  const otherTeams = nhlStored('post'); otherTeams.homeTeam = nhlTeam(13, 'NYR', 'NYR', 'New York Rangers')        // stored game is not this matchup
  assert.equal(events([otherTeams])[0].nhl, null)
})

test('NHL Gamecenter: only NHL events; other leagues and the ESPN link unchanged', () => {
  for (const lg of ['nfl', 'ncaaf', 'nba', 'wnba', 'ncaab', 'mlb']) {
    const e = stored(1, lg, '2026-12-06T00:00:00Z', 'post', { officialLinks: { nhl: { gameId: '2026020412', url: NHL_URL, date: '2026-12-05', away: 'AWY', home: 'HOM' } } })
    assert.equal(events([e])[0].nhl, null, lg)
  }
  const withEspn = nhlStored('post', undefined, { externalLinks: [{ type: 'espn', label: 'ESPN', url: 'https://www.espn.com/nhl/game/_/gameId/401892864/lightning-senators', verified: true }] })
  const ev = events([withEspn])[0]
  assert.equal(ev.links.length, 1); assert.equal(ev.links[0].type, 'espn'); assert.equal(G.quickLinks(ev).espn, ev.links[0].url)
})

// ------------------------------------------------------------- Live Monitor (pure parts; derived from the same event objects)
const M = 60000
const lv = (id, league, startMs, extra = {}) => stored(id, league, new Date(startMs).toISOString().replace(/\.\d+Z$/, 'Z'), 'in', extra)
const pre = (id, league, startMs, extra = {}) => stored(id, league, new Date(startMs).toISOString().replace(/\.\d+Z$/, 'Z'), 'pre', extra)
const fin = (id, league, startMs, extra = {}) => stored(id, league, new Date(startMs).toISOString().replace(/\.\d+Z$/, 'Z'), 'post', extra)
const F = (pins = {}) => ({ sport: 'all', league: 'all', groups: GROUPS, pins })

test('live monitor: Live now only with live games; sorted by start time; empty without', () => {
  const evs = events([pre(1, 'nba', T0 + 3 * 3600e3), lv(2, 'nhl', T0 - 30 * M), lv(3, 'nba', T0 - 90 * M), fin(4, 'nfl', T0 - 20 * 3600e3)])
  const m = G.monitor(evs, F(), T0)
  assert.deepEqual(m.live.map(e => e.eventId), ['3', '2'])
  assert.equal(m.liveGroups, null, 'two live games: no league grouping')
  assert.deepEqual(G.monitor(events([pre(1, 'nba', T0 + 3 * 3600e3)]), F(), T0).live, [])
})

test('live monitor: Starting soon - buckets < 15 / < 30 / < 60 min, nothing beyond 60 min, late "pre" up to 15 min', () => {
  const evs = events([pre(1, 'nba', T0 + 10 * M), pre(2, 'nhl', T0 + 15 * M), pre(3, 'nba', T0 + 29 * M), pre(4, 'nfl', T0 + 60 * M), pre(5, 'nfl', T0 + 61 * M),
    pre(6, 'mlb', T0 - 10 * M), pre(7, 'mlb', T0 - 20 * M), pre(8, 'nba', T0 + 20 * M, { status: { state: 'pre', postponed: true } })])
  const m = G.monitor(evs, F(), T0)
  assert.deepEqual(m.soon.map(s => [s.bucket, s.events.map(e => e.eventId)]), [[15, ['6', '1', '2']], [30, ['3']], [60, ['4']]])
  assert.equal(m.soonCount, 5)
  assert.equal(G.soonBucket(evs.find(e => e.eventId === '5'), T0), null, '61 minutes away: not shown')
  assert.equal(G.soonBucket(evs.find(e => e.eventId === '7'), T0), null, '20 minutes late: not "starting soon"')
  assert.equal(G.soonBucket(evs.find(e => e.eventId === '8'), T0), null, 'postponed: never')
  assert.deepEqual(G.monitor(events([pre(1, 'nba', T0 + 2 * 3600e3)]), F(), T0).soon, [], 'nothing within the hour: hidden')
})

test('live monitor: pinned live games go to My live games and are not repeated in Live now', () => {
  const evs = events([lv(1, 'nba', T0 - 30 * M), lv(2, 'nhl', T0 - 20 * M), lv(3, 'nba', T0 - 10 * M), pre(4, 'nba', T0 + 10 * M)])
  const m = G.monitor(evs, F({ 2: 1, 4: 1 }), T0)
  assert.deepEqual(m.myLive.map(e => e.eventId), ['2'])
  assert.deepEqual(m.live.map(e => e.eventId), ['1', '3'])
  assert.deepEqual(m.soon[0].events.map(e => e.eventId), ['4'], 'a pinned game that is not live stays in its own section')
  const all = [...m.myLive, ...m.live, ...m.soon.flatMap(s => s.events), ...m.finals].map(e => e.eventId)
  assert.equal(new Set(all).size, all.length, 'every game at most once')
  assert.deepEqual(Object.keys(m.shown).sort(), ['1', '2', '3', '4'])
  assert.strictEqual(m.myLive[0], evs[1], 'the same event object as the schedule (one source of truth)')
})

test('live monitor: Live now grouped by league from 6 live games in 2+ leagues, in league order', () => {
  const list = [lv(1, 'ncaab', T0 - 60 * M), lv(2, 'nba', T0 - 50 * M), lv(3, 'nhl', T0 - 40 * M), lv(4, 'nba', T0 - 30 * M), lv(5, 'ncaab', T0 - 20 * M)]
  assert.equal(G.monitor(events(list), F(), T0).liveGroups, null, '5 live games: flat')
  const m = G.monitor(events([...list, lv(6, 'nhl', T0 - 10 * M)]), F(), T0)
  assert.deepEqual(m.liveGroups.map(g => [g.league, g.events.map(e => e.eventId)]), [['NBA', ['2', '4']], ['NCAAB', ['1', '5']], ['NHL', ['3', '6']]])
  const one = G.monitor(events(Array.from({ length: 8 }, (_, i) => lv(10 + i, 'ncaab', T0 - i * M))), F(), T0)
  assert.equal(one.liveGroups, null, 'one league only: no grouping')
})

test('live monitor: Recent finals - seen going Final within 2 h, else started within 5 h; newest first; at most 6', () => {
  const evs = events([fin(1, 'nba', T0 - 3 * 3600e3), fin(2, 'nhl', T0 - 6 * 3600e3), fin(3, 'nfl', T0 - 4.9 * 3600e3), fin(4, 'nba', T0 - 3600e3, { status: { state: 'post', postponed: true } })])
  const m = G.monitor(evs, F(), T0)
  assert.deepEqual(m.finals.map(e => e.eventId), ['1', '3'])
  const seen = events([lv(9, 'nba', T0 - 8 * 3600e3)])[0]
  G.merge(seen, G.liveFields(espnEvent(9, 'post', 90, 80, { name: 'STATUS_FINAL', detail: 'Final' })), T0 - 30 * M)
  assert.equal(seen.finalAt, T0 - 30 * M, 'the page records when it saw the game go Final')
  assert.ok(G.recentFinal(seen, T0), 'seen Final 30 min ago: recent although it started 8 h ago')
  assert.ok(!G.recentFinal(seen, T0 + 2 * 3600e3), '2.5 h after it went Final: no longer recent')
  const many = events(Array.from({ length: 9 }, (_, i) => fin(20 + i, 'nba', T0 - (i + 1) * 20 * M)))
  assert.deepEqual(G.monitor(many, F(), T0).finals.map(e => e.eventId), ['20', '21', '22', '23', '24', '25'])
})

test('live monitor: sport / league filters apply to every section', () => {
  const evs = events([lv(1, 'nba', T0 - 30 * M), lv(2, 'nhl', T0 - 20 * M), pre(3, 'nhl', T0 + 5 * M), fin(4, 'nba', T0 - 3600e3)])
  const m = G.monitor(evs, { ...F(), league: 'nhl' }, T0)
  assert.deepEqual([m.live.map(e => e.eventId), m.soonCount, m.finals.length], [['2'], 1, 0])
  const b = G.monitor(evs, { ...F(), sport: 'basketball' }, T0)
  assert.deepEqual([b.live.map(e => e.eventId), b.soonCount, b.finals.map(e => e.eventId)], [['1'], 0, ['4']])
})

test('live status: sport-specific period and clock only from the feed; generic LIVE fallback', () => {
  const at = (league, period, clock, detail = '') => { const e = events([lv(1, league, T0 - 30 * M, { status: { state: 'in', detail }, gameState: { period, clock, display: detail || null } })])[0]; return G.liveStatus(e) }
  assert.equal(at('nhl', 2, '8:42', '8:42 - 2nd'), '2nd · 8:42')
  assert.equal(at('nba', 3, '4:18', 'Q3 4:18'), 'Q3 · 4:18')
  assert.equal(at('wnba', 4, '0:31'), 'Q4 · 0:31')
  assert.equal(at('ncaab', 2, '11:05'), '2nd half · 11:05')
  assert.equal(at('nfl', 3, '7:12', '7:12 - 3rd'), '3rd · 7:12')
  assert.equal(at('ncaaf', 1, '0:00', 'End of 1st'), 'End of 1st')
  assert.equal(at('nba', 2, '0:00', 'Halftime'), 'Halftime')
  assert.equal(at('nba', 5, '2:10'), 'OT · 2:10')
  assert.equal(at('nba', 6, '1:00'), '2OT · 1:00')
  assert.equal(at('nhl', 5, '0:00', 'Shootout'), 'SO')
  assert.equal(at('mlb', 6, null, 'Top 6th'), 'Top 6th')
  assert.equal(at('mlb', 8, null, 'Bot 8th'), 'Bottom 8th')
  assert.equal(at('mlb', 7, null, ''), '7th', 'no half in the feed: none invented')
  assert.equal(at('nhl', 2, null), '2nd', 'no clock in the feed: none invented')
  assert.equal(at('nfl', null, null, 'In Progress'), 'In Progress', 'no period: the feed\'s own text')
  assert.equal(at('nfl', null, null, ''), 'Live', 'nothing known: LIVE')
  assert.equal(G.liveStatus(events([pre(1, 'nba', T0)])[0]), null)
  assert.equal(G.liveStatus(events([fin(1, 'nba', T0)])[0]), null)
})

test('change detection: unchanged refresh -> nothing; score / live / period / final -> kinds; SCORE UPDATED sides only', () => {
  const e = events([lv(1, 'nhl', T0 - 30 * M, { gameState: { period: 1, clock: '10:00', display: null }, score: { home: 1, away: 0 } })])[0]
  let snap = G.snapshot(e)
  e.clock = '9:12'; assert.deepEqual(G.changeKinds(snap, e), [], 'the running clock alone is not a change')
  e.score = { home: 1, away: 1 }; assert.deepEqual(G.changeKinds(snap, e), ['score']); assert.deepEqual(G.scoredSides(snap, e), ['away'])
  snap = G.snapshot(e); e.period = 2; assert.deepEqual(G.changeKinds(snap, e), ['period'])
  snap = G.snapshot(e); e.state = 'post'; e.score = { home: 2, away: 1 }; assert.deepEqual(G.changeKinds(snap, e), ['final', 'score'])
  const p = events([pre(2, 'nba', T0 - M)])[0], ps = G.snapshot(p)
  p.state = 'in'; p.score = { home: 0, away: 0 }; assert.deepEqual(G.changeKinds(ps, p), ['live'], 'scheduled -> live (a first score is not a "score change")')
  assert.deepEqual(G.scoredSides(ps, p), [])
  assert.deepEqual(G.changeKinds(null, p), [], 'no earlier answer: nothing to compare')
})

test('live freshness: ok with age, delayed when the latest attempt failed, pending before the first answer, none when idle', () => {
  const p = { leagues: { nba: ['20261125'], nhl: ['20261125'] } }
  assert.equal(G.liveFreshness({}, { leagues: {} }, T0), null)
  assert.deepEqual(G.liveFreshness({}, p, T0), { state: 'pending' })
  assert.deepEqual(G.liveFreshness({ nba: { lastOk: T0 - 8000, failures: 0 }, nhl: { lastOk: T0 - 3000, failures: 0 } }, p, T0), { state: 'ok', ageMs: 8000 })
  assert.deepEqual(G.liveFreshness({ nba: { lastOk: T0 - 2000, failures: 1 }, nhl: { lastOk: T0 - 3000, failures: 0 } }, p, T0), { state: 'delayed' }, 'never claims freshness after a failure')
  assert.equal(G.agoLabel(8000), '8 sec ago'); assert.equal(G.agoLabel(125000), '2 min ago')
})

test('live freshness with the poller: a successful refresh updates the time; a failed one shows delayed, then recovers', async () => {
  let fail = false
  const h = harness([stored(1, 'nba', '2026-11-25T14:00:00Z', 'in')], () => fail ? new Error('HTTP 503') : board(espnEvent(1, 'in', 50, 40)))
  h.poller.start(); await h.advance(0)
  const f1 = G.liveFreshness(h.poller.leagueState, G.plan(h.evs, h.now, {}), h.now)
  assert.deepEqual(f1, { state: 'ok', ageMs: 0 })
  await h.advance(10000)
  assert.equal(G.liveFreshness(h.poller.leagueState, G.plan(h.evs, h.now, {}), h.now).ageMs, 10000)
  await h.advance(15000)
  assert.equal(G.liveFreshness(h.poller.leagueState, G.plan(h.evs, h.now, {}), h.now).ageMs, 0, 'the next good refresh resets the age')
  fail = true; await h.advance(G.POLL.liveMs)
  assert.deepEqual(G.liveFreshness(h.poller.leagueState, G.plan(h.evs, h.now, {}), h.now), { state: 'delayed' })
  fail = false; await h.advance(G.POLL.liveMs)
  assert.equal(G.liveFreshness(h.poller.leagueState, G.plan(h.evs, h.now, {}), h.now).state, 'ok')
  h.poller.stop()
})

test('poller: requests never overlap (a slow answer holds the next tick) and the interval is unchanged', async () => {
  let release, inFlight = 0, maxInFlight = 0
  const h = harness([stored(1, 'nba', '2026-11-25T14:00:00Z', 'in')], () => null)
  h.poller.d.fetchJson = url => { h.calls.push(url); inFlight++; maxInFlight = Math.max(maxInFlight, inFlight); return new Promise(r => { release = () => { inFlight--; r(board(espnEvent(1, 'in', 50, 40))) } }) }
  h.poller.start(); h.timers.sort((a, b) => a.at - b.at); const t = h.timers.shift(); const p = t.fn()
  assert.equal(h.calls.length, 1)
  await h.poller.tick(); await h.poller.tick()
  assert.equal(h.calls.length, 1, 'a tick while a request is in flight sends nothing')
  release(); await p
  assert.equal(maxInFlight, 1)
  assert.deepEqual([G.POLL.liveMs, G.POLL.pinnedLiveMs, G.POLL.hiddenMs], [25000, 15000, 300000])
  h.poller.stop()
})

test('display mode and density: dedicated keys, fresh browser = Schedule / Comfortable, foreign values recover', () => {
  const store = () => { const m = new Map(); return { getItem: k => m.has(k) ? m.get(k) : null, setItem: (k, v) => m.set(k, String(v)) } }
  const s = store()
  assert.equal(G.readChoice(s, G.VIEW_KEY, G.VIEWS), 'schedule'); assert.equal(G.readChoice(s, G.DENSITY_KEY, G.DENSITIES), 'comfortable')
  G.writeChoice(s, G.VIEW_KEY, 'monitor'); G.writeChoice(s, G.DENSITY_KEY, 'compact')
  assert.equal(G.readChoice(s, G.VIEW_KEY, G.VIEWS), 'monitor'); assert.equal(G.readChoice(s, G.DENSITY_KEY, G.DENSITIES), 'compact')
  s.setItem(G.VIEW_KEY, '<script>'); assert.equal(G.readChoice(s, G.VIEW_KEY, G.VIEWS), 'schedule')
  const broken = { getItem: () => { throw new Error('denied') }, setItem: () => { throw new Error('denied') } }
  assert.equal(G.readChoice(broken, G.VIEW_KEY, G.VIEWS), 'schedule'); assert.equal(G.writeChoice(broken, G.VIEW_KEY, 'monitor'), false)
  assert.deepEqual([G.VIEW_KEY, G.DENSITY_KEY], ['roster-monitor-games-view', 'roster-monitor-games-density'])
  assert.notEqual(G.VIEW_KEY, G.PIN_KEY)
})
