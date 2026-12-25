// Checks for rules that live in plain page code: route suggestions, warranty lead days, one crew route, and running
// server functions next to the database.
import { createRequire } from 'node:module'; import { readFileSync } from 'node:fs'; import vm from 'node:vm';
const need = createRequire(import.meta.url), { suggest, timeline, judge } = need('../../schedule/suggest.js');
const read = (f) => readFileSync(new URL('../../' + f, import.meta.url), 'utf8');
let pass = 0, bad = 0; const ok = (n, c, saw) => { if (c) pass++; else { bad++; console.log('FAIL', n, saw === undefined ? '' : JSON.stringify(saw)); } };

// ---------- route suggestions ----------
const H = 3600e3, MIN = 60e3, day = 0;   // the day starts at 9:00
const stop = (key, idx, h, group, more = {}) => ({ key, idx, start: day + (h - 9) * H, winStart: day + (h - 9) * H, winEnd: day + (h - 7) * H, onsite: 45, group, pinned: false, ...more });
const line = (...x) => x.map((a) => x.map((b) => Math.abs(a - b)));                          // places on one straight road, in minutes from the shop
const ctx = (matrix, events = []) => ({ matrix, dayStart: 0, leaveLead: 30, events, fallbackDrive: 15 }), order = (r) => r.best.legs.map((l) => l.s.key).join('');
let r = suggest([stop('a', 3, 9, 'AM'), stop('b', 1, 10, 'AM'), stop('c', 2, 11, 'AM')], ctx(line(0, 10, 20, 30)));
ok('a shorter order is found', r.changed && r.best.total < r.current.total && order(r) !== 'abc', order(r));
const allDay = { winStart: 0, winEnd: 12 * H };   // windows wide open, so only the half-day rule can hold them back
r = suggest([stop('a', 1, 9, 'AM', allDay), stop('b', 2, 10, 'AM', allDay), stop('c', 3, 13, 'PM', allDay), stop('d', 4, 14, 'PM', allDay)], ctx(line(0, 30, -30, 31, -31)));
ok('morning stops stay in the morning, afternoon in the afternoon', /^[ab]{2}[cd]{2}$/.test(order(r)), order(r));
r = suggest([stop('a', 3, 9, 'AM'), stop('b', 1, 11, 'AM', { pinned: true }), stop('c', 2, 12, 'AM')], ctx(line(0, 10, 20, 30)));
ok('a pinned stop keeps its place and is not reached before its time', order(r)[1] === 'b' && r.best.legs[1].eta >= 2 * H, order(r));
const wall = { start: 0.5 * H, end: 3 * H }, t = timeline([stop('a', 1, 9, 'AM')], ctx(line(0, 10), [wall]), false);
ok('no stop is worked during a calendar block', t.legs[0].eta >= wall.end || t.legs[0].eta + 45 * MIN <= wall.start, t.legs[0].eta / H);
ok('a stop after the window the customer was told says so', judge(timeline([stop('a', 1, 9, 'AM')], ctx(line(0, 10), [{ start: 0, end: 5 * H }]), false)).legs[0].flag === 'late');
ok('nothing is suggested for a saving of a minute or two', !suggest([stop('a', 1, 9, 'AM'), stop('b', 2, 10, 'AM')], ctx([[0, 10, 10], [10, 0, 7], [10, 5, 0]])).changed);

// ---------- server functions run next to the database ----------
const seen = [], win = { fetch: async (u) => { seen.push(typeof u === 'string' ? u : u.url); } }; vm.runInNewContext(read('config.js'), { window: win, URL, Request });
const base = win.COACH_CONFIG.supabaseUrl;
await win.fetch(base + '/functions/v1/hcp'); await win.fetch(new URL(base + '/functions/v1/hcp?x=1')); await win.fetch(new Request(base + '/functions/v1/hcp', { method: 'POST', body: '{}' })); await win.fetch(base + '/rest/v1/jobs');
ok('every way of calling a function is sent to us-east-2, and nothing else is', seen.slice(0, 3).every((u) => /forceFunctionRegion=us-east-2/.test(u)) && !/Region/.test(seen[3]), seen);
console.log(bad ? `behaviour: FAILED ${bad} of ${pass + bad}` : `behaviour: ${pass} of ${pass} pass`); process.exit(bad ? 1 : 0);
