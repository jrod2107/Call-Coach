/* ============ Route suggestions ============
   Pure functions, no page access: used by the Schedule page's Route view, and testable on their own.
   Finds a shorter order for one technician's day without breaking the office's rules:
   - stops only move inside their own half of the day (morning stays morning, afternoon stays afternoon)
   - a pinned stop keeps its place in the order and is never reached before its booked time
   - calendar blocks (time off, meetings) are walls: no stop is worked during one
   - every stop is checked against the arrival window the customer was told (not the 1-hour calendar block)
   - a stop that would be reached after its window says "confirm with the customer"
   - if nothing beats the current order by a few minutes, it says so and suggests nothing
   Times are milliseconds. Drive times come from a matrix of minutes, index 0 = the shop. */
(function (root) {
  const MIN = 60000;

  /* stop: { key, start, winStart, winEnd, onsite (min), group 'AM'|'PM', pinned, idx (matrix index or null) }
     ctx:  { matrix (minutes[][]), dayStart (ms, first customer time), leaveLead (min before dayStart the tech
             leaves the shop), events [{start,end}], fallbackDrive (min, for stops with no map position) }
     wait: true = the tech waits for each customer's window to open (the booked order as promised to customers);
           false = no waiting except for pinned stops (a new order, where windows can be offered again). */
  function timeline(order, ctx, wait) {
    const M = ctx.matrix, fb = ctx.fallbackDrive ?? 15;
    const drive = (a, b) => {
      if (a == null || b == null) return fb;
      const v = M[a] && M[a][b];
      return typeof v === "number" && isFinite(v) ? v : fb;
    };
    let t = ctx.dayStart - (ctx.leaveLead ?? 30) * MIN, pos = 0, total = 0;
    const legs = [];
    for (const s of order) {
      const d = drive(pos, s.idx);
      total += d;
      let arrive = Math.max(t + d * MIN, ctx.dayStart);
      if (s.pinned || wait) arrive = Math.max(arrive, s.pinned ? s.start : s.winStart);
      // Calendar blocks are walls: if the visit would overlap one, it starts when the block ends.
      for (let guard = 0; guard < 10; guard++) {
        const hit = (ctx.events || []).find((e) => e.start < arrive + s.onsite * MIN && e.end > arrive);
        if (!hit) break;
        arrive = hit.end;
      }
      legs.push({ s, drive: d, eta: arrive });
      t = arrive + s.onsite * MIN;
      pos = s.idx;
    }
    const back = order.length ? drive(pos, 0) : 0;
    return { legs, drive: total, back, total: total + back, end: t };
  }

  const GRACE = 5 * MIN; // a few minutes past the window still counts as on time
  function judge(tl) {
    let late = 0, lateMin = 0, early = 0;
    for (const l of tl.legs) {
      l.flag = l.eta > l.s.winEnd + GRACE ? "late" : l.eta < l.s.winStart - GRACE ? "early" : "ok";
      if (l.flag === "late") { late++; lateMin += (l.eta - l.s.winEnd) / MIN; }
      if (l.flag === "early") early++;
    }
    tl.late = late; tl.early = early;
    // Driving counts minute for minute; every customer pushed past their window costs much more.
    tl.cost = tl.total + late * 40 + lateMin * 0.5 + early * 4;
    return tl;
  }

  function* perms(a) {
    if (a.length <= 1) { yield a.slice(); return; }
    for (let i = 0; i < a.length; i++) {
      const rest = a.slice(0, i).concat(a.slice(i + 1));
      for (const p of perms(rest)) yield [a[i]].concat(p);
    }
  }

  // Put free stops into the open places of a group, around the pinned ones.
  function fill(group, free) {
    let k = 0;
    return group.map((s) => (s.pinned ? s : free[k++]));
  }

  /* Best order for one group, with the rest of the day held as it is.
     Up to 7 free stops: every order is tried. More: start from the nearest stop each time, then swap pairs. */
  function bestGroup(day, gi, ctx) {
    const group = day[gi], free = group.filter((s) => !s.pinned);
    const score = (g) => judge(timeline(day.map((x, i) => (i === gi ? g : x)).flat(), ctx, false)).cost;
    if (free.length < 2) return group;
    let best = group, bestCost = score(group);
    if (free.length <= 7) {
      for (const p of perms(free)) {
        const g = fill(group, p), c = score(g);
        if (c < bestCost - 1e-9) { best = g; bestCost = c; }
      }
      return best;
    }
    let cur = free.slice(), improved = true, rounds = 0;
    while (improved && rounds++ < 50) {
      improved = false;
      for (let i = 0; i < cur.length; i++) for (let j = i + 1; j < cur.length; j++) {
        const next = cur.slice(); next[i] = cur[j]; next[j] = cur[i];
        const g = fill(group, next), c = score(g);
        if (c < bestCost - 1e-9) { best = g; bestCost = c; cur = next; improved = true; }
      }
    }
    return best;
  }

  /* stops: in booked order. Returns { current, best, changed, saved } where current and best are judged timelines. */
  function suggest(stops, ctx, opts) {
    const o = Object.assign({ minSaving: 5 }, opts || {});
    const current = judge(timeline(stops, ctx, true));
    const day = [stops.filter((s) => s.group === "AM"), stops.filter((s) => s.group !== "AM")];
    day[0] = bestGroup(day, 0, ctx);
    day[1] = bestGroup(day, 1, ctx);
    const best = judge(timeline(day.flat(), ctx, false));
    const sameOrder = best.legs.every((l, i) => l.s.key === stops[i].key);
    const saved = current.total - best.total;
    const changed = !sameOrder && (saved >= o.minSaving || best.late < current.late);
    return { current, best, changed, saved };
  }

  // A window offered again from the new arrival time: starts on the half hour at or before it, same length as before.
  function newWindow(leg) {
    const len = Math.max(30 * MIN, leg.s.winEnd - leg.s.winStart);
    const start = Math.floor(leg.eta / (30 * MIN)) * 30 * MIN;
    return { start, end: start + len };
  }

  // Notes that tie a visit to a time of day: such a stop is pinned until someone unpins it.
  const TIMED = /first thing|early|morning|afternoon|evening|noon|lunch|\b(before|after|by|around|until|till|not until|between)\s+\d|\b\d{1,2}(:\d\d)?\s*(a\.?m\.?|p\.?m\.?)(?![a-z])|\bhome\s+(at|by|after|around|from|until)|\bleaves?\s+(at|by)|\bworks?\s+(until|till|late)/i;
  const timedNote = (notes) => (notes || []).some((n) => TIMED.test(n));

  const api = { timeline, judge, suggest, newWindow, timedNote };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.RouteSuggest = api;
})(typeof window !== "undefined" ? window : globalThis);
