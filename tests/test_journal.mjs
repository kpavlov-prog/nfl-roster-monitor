// Unit tests for changes/journal.js (Roster Quest Journal logic). Run: node --test tests/test_journal.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
const req = createRequire(import.meta.url)
const J = req('../changes/journal.js'), W = req('../watchlist.js'), S = req('../severity.js')
const deps = { level: S.level, changeId: W.changeId }
const ch = (o) => ({ timestamp: '2026-12-02T07:10:18+00:00', teamCode: 'DUKE', teamName: 'Duke Blue Devils', type: 'number changed', playerName: 'A Player', position: 'G', oldValue: '3', newValue: '11', severity: 'low', ...o })
const docs = () => ({
  ncaab: { changes: [ch({ type: 'added', oldValue: '', newValue: 'ACTIVE' }), ch({ type: 'removed', playerName: 'Zoë Ångström-Øyen', oldValue: 'ACTIVE', newValue: '', severity: 'medium', timestamp: '2026-12-01T10:00:00+00:00' }),
    ch({ teamCode: 'KU', teamName: 'Kansas Jayhawks', playerName: 'B Player' })] },
  nba: { changes: [ch({ teamCode: 'BOS', teamName: 'Boston Celtics', type: 'position changed', oldValue: 'G', newValue: 'F', playerName: 'C Player' })] } })
const status = { ncaab: [{ teamCode: 'DUKE', teamName: 'Duke Blue Devils', logo: 'https://a.espncdn.com/duke.png' }, { teamCode: 'KU', logo: 'http://insecure/ku.png' }] }

test('describe: one plain line per change type', () => {
  assert.equal(J.describe(ch({ type: 'added', oldValue: '', newValue: 'ACTIVE' })), 'Added to roster')
  assert.equal(J.describe(ch({ type: 'added', oldValue: '', newValue: 'INJURED' })), 'Added to roster · INJURED')
  assert.equal(J.describe(ch({ type: 'removed', oldValue: 'ACTIVE', newValue: '' })), 'Removed from roster')
  assert.equal(J.describe(ch({ type: 'added', oldValue: '', newValue: 'A' })), 'Added to roster')                          // MLB active
  assert.equal(J.describe(ch({ type: 'added', oldValue: '', newValue: 'ACT' })), 'Added to roster')                        // NFL active
  assert.equal(J.describe(ch({ type: 'removed', oldValue: 'RES', newValue: '' })), 'Removed from roster (was RES)')
  assert.equal(J.describe(ch({ type: 'status changed', oldValue: 'ACTIVE', newValue: 'OUT' })), 'Status: ACTIVE → OUT')
  assert.equal(J.describe(ch({})), 'Number: #3 → #11')
  assert.equal(J.describe(ch({ type: 'position changed', oldValue: 'G', newValue: 'F' })), 'Position: G → F')
})

test('attention reasons come only from real data', () => {
  const r = (c, lv = S.level(c), team = null, w = false) => J.reasons(c, lv, team, w)
  assert.deepEqual(r(ch({ type: 'added', oldValue: '', newValue: 'ACT' })), ['new'])
  assert.deepEqual(r(ch({ type: 'status changed', oldValue: 'ACT', newValue: 'RES' })), ['availability'])          // NFL reserve: availability, never "injury"
  assert.deepEqual(r(ch({ type: 'status changed', oldValue: 'SUS', newValue: 'ACT' })), ['availability'])
  assert.deepEqual(r(ch({ type: 'added', oldValue: '', newValue: 'LISTED' })), ['statusMissing', 'new'])          // the source gave no status
  assert.deepEqual(r(ch({ type: 'status changed', oldValue: 'ACT', newValue: 'LISTED' })), ['statusMissing'])
  assert.deepEqual(r(ch({ type: 'removed', oldValue: 'ACTIVE', newValue: '' })), ['high'])                         // an empty status on a removal is normal
  assert.deepEqual(r(ch({}), 'info', { sourceIssue: 'suspicious_drop' }), ['unverified'])
  assert.deepEqual(r(ch({}), 'info', { sourceIssue: 'fetch_error', lastError: 'x' }), ['sourceIssue'])
  assert.deepEqual(r(ch({}), 'info', { lastError: 'HTTP 500' }), ['sourceIssue'])
  assert.deepEqual(r(ch({}), 'info', { sourceIssue: '', lastError: '' }), [])
  assert.deepEqual(r(ch({ type: 'status changed', oldValue: 'ACT', newValue: 'LISTED' }), 'high', null, true), ['statusMissing', 'high', 'watched'])   // HIGH + STATUS MISSING (real NFL case)
  assert.deepEqual(r(ch({ type: 'added', oldValue: '', newValue: 'ACT' }), 'important', { sourceIssue: 'fetch_error' }), ['sourceIssue', 'new'])
  assert.ok(!J.REASONS.includes('injury') && !J.REASON_LABEL.injury)                                                // no injury field in the data
  assert.deepEqual(r(ch({}), 'info', null, true), ['watched'])
  assert.deepEqual(r(ch({})), [])                                                                                   // ordinary informational change
  assert.ok(!J.REASONS.includes('injury'))
})

test('build: existing checked ids are completed; logos only https; reasons and attention attached; ids are the league pages\' ids', () => {
  const d = docs(), removed = d.ncaab.changes[1]
  const q = J.build(d, { ncaab: new Set([W.changeId(removed)]) }, status, deps, [{ league: 'NBA', teamCode: 'BOS' }])
  assert.equal(q.length, 4)
  const r = q.find(x => x.player === 'Zoë Ångström-Øyen')
  assert.deepEqual([r.checked, r.level, r.id, r.key, r.reasons], [true, 'high', W.changeId(removed), 'ncaab|' + W.changeId(removed), ['high']])
  assert.equal(q.find(x => x.player === 'A Player').logo, 'https://a.espncdn.com/duke.png')
  assert.equal(q.find(x => x.player === 'B Player').logo, '')
  assert.deepEqual(q.find(x => x.player === 'A Player').reasons, ['new'])
  assert.deepEqual(q.find(x => x.player === 'C Player').reasons, ['watched'])
  assert.deepEqual(q.find(x => x.player === 'B Player'), { ...q.find(x => x.player === 'B Player'), attention: false, reasons: [] })
})

test('attention order: source issue > availability > status missing > new > HIGH > watched > newest; then HIGH > IMPORTANT > INFO; completed last', () => {
  const mk = (p, o) => ch({ playerName: p, ...o })
  const d = { nfl: { changes: [mk('ordinary-info', {}), mk('high', { type: 'removed', oldValue: 'ACT', newValue: '' }), mk('avail', { type: 'status changed', oldValue: 'ACT', newValue: 'RES' }),
    mk('new-old', { type: 'added', oldValue: '', newValue: 'ACT', timestamp: '2026-11-25T10:00:00Z' }), mk('new-recent', { type: 'added', oldValue: '', newValue: 'ACT', timestamp: '2026-12-02T10:00:00Z' }),
    mk('missing', { type: 'status changed', oldValue: 'ACT', newValue: 'LISTED' }), mk('done-new', { type: 'added', oldValue: '', newValue: 'ACT', timestamp: '2026-12-02T11:00:00Z' }),
    mk('issue', { teamCode: 'BUF', teamName: 'Buffalo Bills' }), mk('watched', { teamCode: 'KC', teamName: 'Kansas City Chiefs' }),
    mk('ordinary-imp', { type: 'position changed', oldValue: 'WR', newValue: 'TE', severity: 'medium', timestamp: '2026-11-20T10:00:00Z' })] } }
  const done = new Set([W.changeId(d.nfl.changes[6])])
  const q = J.build(d, { nfl: done }, { nfl: [{ teamCode: 'BUF', lastError: 'HTTP 500' }] }, deps, [{ league: 'NFL', teamCode: 'KC' }])
  const lv = Object.fromEntries(q.map(x => [x.player, x.level]))
  assert.deepEqual(q.map(x => x.player), ['issue', 'avail', 'missing', 'new-recent', 'new-old', 'high', 'watched', ...(lv['ordinary-imp'] === 'important' ? ['ordinary-imp', 'ordinary-info'] : ['ordinary-info', 'ordinary-imp']), 'done-new'])
  const g = J.groups(q)
  assert.deepEqual([g.priority.map(x => x.player), g.completed.map(x => x.player)], [['issue', 'avail', 'missing', 'new-recent', 'new-old', 'high', 'watched'], ['done-new']])
  assert.deepEqual(J.visible(q, 'attention').map(x => x.player), g.priority.map(x => x.player))                     // the default view
  assert.deepEqual(J.visible(q, 'unchecked').map(x => x.player), [...g.priority, ...g.active].map(x => x.player))   // ordinary work still reachable
  assert.equal(J.visible(q, 'all').at(-1).player, 'done-new')                                                       // completed never pushes open work down
})

test('no duplicate identity: the same change twice in one file is one quest; a later change for the same player is separate and unchecked', () => {
  const d = docs(); d.ncaab.changes.push({ ...d.ncaab.changes[0] })
  d.ncaab.changes.push(ch({ timestamp: '2026-12-03T08:00:00+00:00', type: 'status changed', oldValue: 'ACTIVE', newValue: 'OUT' }))
  const q = J.build(d, { ncaab: new Set([W.changeId(d.ncaab.changes[0])]) }, status, deps)
  const mine = q.filter(x => x.player === 'A Player')
  assert.equal(mine.length, 2); assert.deepEqual(mine.map(x => x.checked).sort(), [false, true])
  assert.equal(new Set(q.map(x => x.key)).size, q.length)
})

test('scope and progress; filters are scoped, not global; today window', () => {
  const q = J.build(docs(), { nba: new Set([W.changeId(docs().nba.changes[0])]) }, status, deps)
  assert.deepEqual(J.progress(q), { total: 4, done: 1, remaining: 3, pct: 25 })
  assert.deepEqual(J.progress(J.scope(q, { league: 'ncaab' })), { total: 3, done: 0, remaining: 3, pct: 0 })
  assert.ok(J.filtersActive({ league: 'ncaab' })); assert.ok(J.filtersActive({ fromMs: 1 })); assert.ok(!J.filtersActive({ status: 'all' }))
  assert.equal(J.scope(q, { team: 'KU' }).length, 1); assert.equal(J.scope(q, { type: 'removed' }).length, 1); assert.equal(J.scope(q, { level: 'info' }).length, 2)
  assert.equal(J.scope(q, { watchedOnly: true, watched: [{ league: 'NBA', teamCode: 'BOS' }] }).length, 1)
  const from = J.todayStart(Date.parse('2026-12-02T15:00:00Z'), 0)
  assert.equal(from, Date.parse('2026-12-02T00:00:00Z'))
  assert.equal(J.todayStart(Date.parse('2026-12-02T03:00:00Z'), -300), Date.parse('2026-12-01T05:00:00Z'))          // EST: still 1 Dec
  assert.equal(J.scope(q, { fromMs: from }).length, 3)                                                                // the 1 Dec removal drops out
  assert.equal(J.progress([]).pct, 0)
})

test('team progress: counts, attention, completed state, ordering; updates after check / uncheck', () => {
  const d = { ncaab: { changes: [ch({ type: 'added', oldValue: '', newValue: 'ACTIVE', playerName: 'p1' }), ch({ playerName: 'p2' }), ch({ type: 'added', oldValue: '', newValue: 'ACTIVE', playerName: 'p3' }),
    ch({ teamCode: 'KU', teamName: 'Kansas Jayhawks', playerName: 'k1' }), ch({ teamCode: 'UK', teamName: 'Kentucky Wildcats', type: 'removed', oldValue: 'ACTIVE', newValue: '', playerName: 'u1' })] } }
  const ids = d.ncaab.changes.map(W.changeId)
  let t = J.teamProgress(J.build(d, { ncaab: new Set([ids[0], ids[3]]) }, status, deps))
  const by = Object.fromEntries(t.map(x => [x.teamCode, x]))
  assert.deepEqual([by.DUKE.total, by.DUKE.done, by.DUKE.open, by.DUKE.attention, by.DUKE.pct, by.DUKE.complete], [3, 1, 2, 1, 33, false])
  assert.deepEqual([by.KU.done, by.KU.total, by.KU.pct, by.KU.complete], [1, 1, 100, true])
  assert.deepEqual([by.UK.attention, by.UK.open], [1, 1])
  assert.deepEqual(t.map(x => x.teamCode), ['UK', 'DUKE', 'KU'])                                                      // attention (UK 0 %, DUKE 33 %), then lowest %, then name; complete last
  t = J.teamProgress(J.build(d, { ncaab: new Set(ids) }, status, deps))
  assert.ok(t.every(x => x.complete && x.pct === 100 && x.attention === 0))
  t = J.teamProgress(J.build(d, { ncaab: new Set(ids.slice(1)) }, status, deps))                                    // p1 unchecked again
  assert.deepEqual([t.find(x => x.teamCode === 'DUKE').done, t.find(x => x.teamCode === 'DUKE').attention], [2, 1])
})

test('source: human pages are review links; machine-readable feeds are only "Raw source"; nothing invented', () => {
  assert.deepEqual(J.source('https://www.nfl.com/teams/arizona-cardinals/roster'), { url: 'https://www.nfl.com/teams/arizona-cardinals/roster', provider: 'Official', level: 'team', raw: false, label: 'Official roster' })
  for (const feed of ['https://statsapi.mlb.com/api/v1/teams/109/roster?rosterType=active', 'https://api-web.nhle.com/v1/roster/ANA/current',
    'https://site.api.espn.com/apis/site/v2/sports/basketball/nba/teams/ATL/roster', 'https://sports.core.api.espn.com/v2/sports/football/leagues/college-football/teams/333/athletes'])
    assert.deepEqual([J.source(feed).raw, J.source(feed).label], [true, 'Raw source'], feed)                              // JSON is never "Official roster" / "ESPN team"
  assert.deepEqual([J.source('https://www.espn.com/nba/team/roster/_/name/atl').label, J.source('https://www.espn.com/nba/team/roster/_/name/atl').raw], ['ESPN team', false])
  for (const u of ['https://www.nfl.com/teams/x/roster', 'https://site.api.espn.com/y']) assert.equal(J.source(u).url, u)              // used exactly as recorded
  assert.ok(Object.values(J).every(v => typeof v !== 'function' || !/playerUrl|profileUrl/.test(v.name)))
  for (const bad of [null, '', 'http://www.nfl.com/x', 'javascript:alert(1)', 'https://espn.com.evil.io/x', 'https://evilnfl.com/x', 'https://www.nfl.com/x y', 'https://example.org/roster', 42])
    assert.equal(J.source(bad), null, String(bad))
})

test('daily team progress is independent of the 14-day journal scope', () => {
  const d = { ncaab: { changes: [ch({ playerName: 't1', timestamp: '2026-12-02T08:00:00Z', type: 'added', oldValue: '', newValue: 'ACTIVE' }), ch({ playerName: 't2', timestamp: '2026-12-02T01:00:00Z' }),
    ch({ playerName: 'old', timestamp: '2026-11-24T08:00:00Z' })] } }
  const q = J.build(d, { ncaab: new Set([W.changeId(d.ncaab.changes[2])]) }, status, deps)
  const today = J.scope(q, { fromMs: J.todayStart(Date.parse('2026-12-02T15:00:00Z'), 0) }), est = J.scope(q, { fromMs: J.todayStart(Date.parse('2026-12-02T15:00:00Z'), -300) })
  assert.deepEqual(J.teamProgress(today).map(t => [t.total, t.done, t.attention]), [[2, 0, 1]])      // today: the checked 24 Nov change is not in today's card
  assert.deepEqual(J.teamProgress(q).map(t => [t.total, t.done]), [[3, 1]])                         // the 14-day journal still has all three
  assert.equal(est.length, 1)                                                                          // EST "today" starts 05:00 GMT: the 01:00 GMT change is yesterday
  assert.deepEqual(J.progress(q), { total: 3, done: 1, remaining: 2, pct: 33 })
})

test('navigation: next unchecked wraps and skips completed; step clamps', () => {
  const o = [{ key: 'a', checked: false }, { key: 'b', checked: true }, { key: 'c', checked: false }]
  assert.equal(J.nextUnchecked(o, 'a'), 'c'); assert.equal(J.nextUnchecked(o, 'c'), 'a'); assert.equal(J.nextUnchecked(o, 'b'), 'c')
  assert.equal(J.nextUnchecked([{ key: 'a', checked: false }], 'a'), null); assert.equal(J.nextUnchecked([{ key: 'a', checked: true }], 'a'), null)
  assert.equal(J.step(o, 'a', 1), 'b'); assert.equal(J.step(o, 'c', 1), 'c'); assert.equal(J.step(o, 'a', -1), 'a'); assert.equal(J.step(o, 'zz', 1), 'a')
})

test('links: Player Lookup prefilled; Team Roster is the existing ?team= deep link', () => {
  const q = J.build(docs(), {}, status, deps).find(x => x.player === 'Zoë Ångström-Øyen')
  assert.equal(J.lookupHref('../', q), '../lookup/?name=Zo%C3%AB%20%C3%85ngstr%C3%B6m-%C3%98yen&league=NCAAB&team=DUKE')
  assert.equal(J.rosterHref('../', q), '../leagues/ncaab/?team=DUKE')
})

test('filters round-trip through the URL (default Needs attention); junk is ignored', () => {
  const f = { status: 'all', board: '14d', league: 'ncaab', level: 'high', team: 'DUKE', type: 'removed', watchedOnly: true }
  assert.deepEqual(J.readFilters(J.writeFilters(f)), f)
  assert.equal(J.writeFilters({ status: 'attention' }), ''); assert.equal(J.readFilters('').status, 'attention')
  assert.equal(J.readFilters('?status=unchecked').status, 'unchecked')
  assert.deepEqual(J.readFilters('?status=bad&league=xfl&level=urgent&team=<b>&type=DROP%20TABLE;&board=week'), { status: 'attention', board: '', league: '', level: '', team: '', type: '', watchedOnly: false })
})

test('when: compact time in the chosen zone', () => {
  const ms = Date.parse('2026-12-02T07:10:18Z')
  assert.equal(J.when(ms, 0, 'GMT'), '02 Dec 07:10 GMT'); assert.equal(J.when(ms, -300, 'EST'), '02 Dec 02:10 EST'); assert.equal(J.when(0), '–')
})
