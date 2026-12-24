// Trip Viewer - the trip math from Travel Planner 2 (tp2_engine.py + the itinerary part of tp2_app.py),
// so the phone can re-plan a trip after you change it here: fuel, automatic partial fill-ups, the fuel log,
// clock times. Input is the trip file's "data" (what the computers sync); output is the same itinerary the
// computer stores for the phone. Keep in step with the Python when either changes.
(function (root) {
  'use strict';
  const WEEKDAYS = ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN'];
  const FALLBACK_MPH = 55;
  const DEFAULT_SPEEDS = [{ name: 'Highway', mph: 65 }, { name: 'Side roads', mph: 50 }, { name: 'City', mph: 25 }];
  const PURCHASE_CATEGORIES = ['Food', 'Snacks/Drinks', 'Lodging', 'Recreation', 'Family', 'Visit', 'Parking', 'Tolls',
    'Flight', 'Rental Car', 'Supplies', 'Souvenirs', 'Other'];
  const TZ_CHOICES = { 'Auto (from state)': '', Eastern: 'America/New_York', Central: 'America/Chicago', Mountain: 'America/Denver',
    'Arizona (no DST)': 'America/Phoenix', Pacific: 'America/Los_Angeles', Alaska: 'America/Anchorage', Hawaii: 'Pacific/Honolulu' };
  const _E = 'America/New_York', _C = 'America/Chicago', _M = 'America/Denver', _P = 'America/Los_Angeles';
  const STATE_TZ = { AZ: 'America/Phoenix', AK: 'America/Anchorage', HI: 'Pacific/Honolulu' };
  'CT DE DC FL GA IN KY ME MD MA MI NH NJ NY NC OH PA RI SC VT VA WV'.split(' ').forEach(s => STATE_TZ[s] = _E);
  'AL AR IL IA KS LA MN MS MO NE ND OK SD TN TX WI'.split(' ').forEach(s => STATE_TZ[s] = _C);
  'CO ID MT NM UT WY'.split(' ').forEach(s => STATE_TZ[s] = _M);
  'CA NV OR WA'.split(' ').forEach(s => STATE_TZ[s] = _P);
  const SNAP_VERSION = 3;

  // ------------------------------------------------------------ number formatting like Python's
  function pyRound(x, places) {               // round half to even, like Python's format()
    const f = Math.pow(10, places || 0), v = x * f, r = Math.round(v);
    if (Math.abs(v % 1) === 0.5) return (r % 2 === 0 ? r : r - 1) / f;
    return r / f;
  }
  // f"{x:.{f}f}": correctly rounded from the exact binary value, exact ties to even (JS toFixed: ties up)
  function pyFixed(x, f) {
    let s = x.toFixed(f);
    const p = Math.pow(10, f), k = Math.floor(x * p), t = (k + 0.5) / p;
    if (x === t && (2 * k + 1) % Math.pow(5, f) === 0) s = ((k % 2 === 0 ? k : k + 1) / p).toFixed(f);
    return s === '-' + (0).toFixed(f) ? (0).toFixed(f) : s;
  }
  const pyRound1 = x => parseFloat(pyFixed(x, 1));
  function num(x, places) {
    if (x == null) return '';
    const p = places == null ? 1 : places, s = pyFixed(x, p), neg = s.startsWith('-');
    const [i, d] = (neg ? s.slice(1) : s).split('.');
    return (neg ? '-' : '') + i.replace(/\B(?=(\d{3})+(?!\d))/g, ',') + (d ? '.' + d : '');
  }
  function money(x) { return x == null ? '' : (x < 0 && pyRound(x, 2) !== 0 ? '$-' : '$') + num(Math.abs(x), 2); }
  const amoney = x => (x ? money(x) : '');                                   // tp2_app.money: blank for 0
  function fsum(arr) {                         // Python 3.12+ sum() of floats (compensated)
    let s = 0, c = 0;
    for (const x of arr) { const t = s + x; c += Math.abs(s) >= Math.abs(x) ? (s - t) + x : (x - t) + s; s = t; }
    return s + c;
  }
  function hours(m) { if (!m) return ''; const t = pyRound(m, 0); return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`; }
  function g(x) { return String(Number(Number(x).toPrecision(6))); }         // Python's {:g}
  const G = (o, k, d) => (o == null || o[k] == null ? d : o[k]);             // tp2_core._g

  // ------------------------------------------------------------ clock times in a time zone
  // A time is {w, z}: w = the wall-clock time in zone z, as if it were UTC (ms). Adding minutes moves the wall
  // clock, like Python's aware datetimes; the UTC offset comes from the wall time.
  const fmts = {};
  function fmt(z) {
    return fmts[z] || (fmts[z] = new Intl.DateTimeFormat('en-US', { timeZone: z, hourCycle: 'h23', year: 'numeric', month: 'numeric',
      day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric', timeZoneName: 'short' }));
  }
  function partsAt(utc, z) {
    const o = {};
    fmt(z).formatToParts(new Date(utc)).forEach(p => { o[p.type] = p.value; });
    return o;
  }
  function offsetAt(utc, z) {                  // minutes east of UTC at an instant
    const o = partsAt(utc, z);
    const wall = Date.UTC(+o.year, +o.month - 1, +o.day, +o.hour % 24, +o.minute, +o.second);
    return Math.round((wall - Math.floor(utc / 1000) * 1000) / 60000);
  }
  function offsetOfWall(w, z) {                // fold=0, like zoneinfo
    let off = offsetAt(w, z);
    const off2 = offsetAt(w - off * 60000, z);
    if (off2 !== off) { const off3 = offsetAt(w - off2 * 60000, z); off = off3 === off2 ? off2 : Math.max(off, off2); }
    return off;
  }
  const utcOf = t => t.w - offsetOfWall(t.w, t.z) * 60000;
  const at = (clock, dateISO, z) => {
    const [h, m] = clock.split(':').map(Number), [y, mo, d] = dateISO.split('-').map(Number);
    return { w: Date.UTC(y, mo - 1, d, h, m), z };
  };
  const plus = (t, min) => ({ w: t.w + min * 60000, z: t.z });
  function inZone(t, z) { const u = utcOf(t); return { w: u + offsetAt(u, z) * 60000, z }; }
  const dateOf = t => new Date(t.w).toISOString().slice(0, 10);
  function addDays(iso, n) { const d = new Date(iso + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
  const daysBetween = (a, b) => Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86400000);
  function tzName(t) { return partsAt(utcOf(t), t.z).timeZoneName || ''; }
  function fmtTime(t, dayDate, zone) {
    if (!t) return '';
    const d = new Date(t.w), h = d.getUTCHours(), m = d.getUTCMinutes();
    let txt = `${(h % 12) || 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
    if (zone !== false) { const n = tzName(t); if (n) txt += ' ' + n; }
    if (dayDate && dateOf(t) > dayDate) txt += ` +${daysBetween(dayDate, dateOf(t))}`;
    return txt;
  }
  function iso(t) {
    if (!t) return '';
    const off = offsetOfWall(t.w, t.z), a = Math.abs(off);
    return new Date(t.w).toISOString().slice(0, 16) + ':00' + (off < 0 ? '-' : '+') + String(Math.floor(a / 60)).padStart(2, '0') + ':' + String(a % 60).padStart(2, '0');
  }
  function showClock(hhmm) { if (!hhmm) return ''; const [h, m] = hhmm.split(':').map(Number); return `${(h % 12) || 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`; }
  function stopZone(s, prev) {
    return TZ_CHOICES[G(s, 'tz', '')] || STATE_TZ[(G(s, 'state', '') || '').trim().toUpperCase()] || prev || _E;
  }
  function legMinutes(miles, routed, cushion, setSpeed) {
    if (!miles) return [0, false];
    if (setSpeed) return [miles / Math.max(setSpeed, 1) * 60, false];
    let avg, est;
    if (routed) { avg = miles / (routed / 60); est = false; } else { avg = FALLBACK_MPH; est = true; }
    const speed = Math.max(avg - (cushion || 0), avg * 0.5, 5);
    return [miles / speed * 60, est];
  }
  function speedsOf(trip) {
    let out = [];
    try {
      out = JSON.parse(G(trip, 'speeds', '') || '[]').filter(x => String(x.name || '').trim() && Number(x.mph) > 0)
        .map(x => ({ name: String(x.name).trim(), mph: Number(x.mph) }));
    } catch (e) { out = []; }
    return out.length ? out : DEFAULT_SPEEDS.map(x => Object.assign({}, x));
  }

  // ------------------------------------------------------------ stops on the route
  const planOf = s => (G(s, 'plan', '') || '').toUpperCase();
  function onRoute(s, plans, flipDay) {
    const p = planOf(s);
    if (!p) return true;
    const d = G(s, 'day', 1);
    let act = (plans[d] || {}).active || 'A';
    if (flipDay != null && d === flipDay) act = act === 'A' ? 'B' : 'A';
    return p === act;
  }
  // tp2_actual.stop_keys: the key check-ins are filed under, for every stop (both plans) in stop order
  function stopKeys(stops) {
    const seen = {};
    return stops.map(s => {
      const name = (s.name || '').toLowerCase().split(/\s+/).filter(Boolean).join(' ');
      const loc = s.lat != null && s.lon != null ? `${pyFixed(s.lat, 3)},${pyFixed(s.lon, 3)}` : '-';
      const base = `${s.day}|${name}|${loc}`, n = seen[base] || 0;
      seen[base] = n + 1;
      return `${base}|${n}`;
    });
  }

  // ------------------------------------------------------------ schedule
  function schedule(trip, stops) {
    const cushion = G(trip, 'speed_cushion', 5), dayStart = G(trip, 'day_start', '08:00') || '08:00';
    const speeds = {};
    speedsOf(trip).forEach(x => { speeds[x.name] = x.mph; });
    const start = G(trip, 'start_date', '') || '2000-01-01';
    const out = [], warnings = [];
    let prevDepart = null, prevZone = null;
    stops.forEach((s, k) => {
      const d = G(s, 'day', 1), dayDate = addDays(start, d - 1), z = stopZone(s, prevZone);
      const [drive, est] = legMinutes(k === 0 ? 0 : G(s, 'miles', 0), G(s, 'drive_min', null), cushion, speeds[G(s, 'road_type', '')]);
      const stay = G(s, 'stay_min', 0) || 0, pin = G(s, 'depart_at', '') || null;
      const lastOfDay = k + 1 >= stops.length || G(stops[k + 1], 'day', 1) !== d;
      const newDay = k === 0 || G(stops[k - 1], 'day', 1) !== d;
      let arrive = null, depart = null;
      if (k === 0) depart = at(pin || dayStart, dayDate, z);
      else {
        if (newDay) {
          const p = stops[k - 1];
          const leave = at(G(p, 'depart_at', '') || dayStart, dayDate, prevZone);
          arrive = plus(leave, drive);
          out[out.length - 1].next_morning = leave;
        } else arrive = plus(prevDepart, drive);
        arrive = inZone(arrive, z);
        if (!lastOfDay) {
          depart = plus(arrive, stay);
          if (pin) {
            const planned = at(pin, dateOf(arrive), z);
            if (planned.w >= arrive.w) depart = planned;
            else warnings.push(`Day ${d}: arrives at ${s.name} ${fmtTime(arrive)}, after its planned Leave at ${showClock(pin)}.`);
          }
        }
      }
      if (lastOfDay && arrive && (dateOf(arrive) > dayDate || new Date(arrive.w).getUTCHours() >= 22))
        warnings.push(`Day ${d}: last stop (${s.name}) reached at ${fmtTime(arrive, dayDate)} - a late night.`);
      out.push({ arrive, depart, stay, drive, est, day_date: dayDate, last_of_day: lastOfDay, next_morning: null });
      prevDepart = depart || prevDepart;
      prevZone = z;
    });
    return [out, warnings];
  }

  // ------------------------------------------------------------ automatic partial fill-ups
  function legGal(trip, s) {
    const hwy = Math.max(trip.hwy_mpg || 0, 0.1), miles = G(s, 'miles', 0) || 0, mpg = G(s, 'mpg', null) || hwy;
    return mpg > 0 ? miles / mpg : 0;
  }
  function autoPartialPlan(trip, stops, k, fuelHere) {
    const s = stops[k];
    if (G(s, 'partial_gal', null) != null || !s.fuel_price) return [null, null];
    const tank = Math.max(trip.tank_gal || 0, 0.1);
    const targetPct = Math.max(G(trip, 'partial_target', 30) || 0, trip.reserve_pct || 0);
    const minSave = G(trip, 'partial_min_save', 2) || 0;
    let need = 0;
    for (let j = k + 1; j < stops.length; j++) {
      const n = stops[j];
      need += legGal(trip, n);
      if (G(n, 'full_tank', 0) && n.type !== 'Fuel') return [null, null];
      if (n.type !== 'Fuel') continue;
      if (G(n, 'partial_gal', null) != null) return [null, null];
      if (!n.fuel_price || n.fuel_price >= s.fuel_price - 0.005) return [null, null];
      const have = Math.max(fuelHere, 0), room = tank - have, target = tank * targetPct / 100;
      const buy = Math.max(need + target - have, 0);
      if (buy >= room - 0.25) return [null, null];
      const shifted = room - buy, save = shifted * (s.fuel_price - n.fuel_price);
      if (save < minSave) return [null, null];
      return [buy, { to: n.name, to_id: n.id, to_price: n.fuel_price, save, arrive_pct: targetPct, shifted }];
    }
    return [null, null];
  }

  // ------------------------------------------------------------ fuel log
  function mpgStats(trip, stops, out) {
    const log = trip._fuel || {};
    let started = (trip.start_fuel_pct != null ? trip.start_fuel_pct : 100) >= 99.5;
    const rows = [];
    let accMi = 0, accGal = 0, planMi = 0, planGal = 0, sinceMi = 0;
    const tot = { mi: 0, gal: 0, plan_mi: 0, plan_gal: 0 };
    stops.forEach((s, i) => {
      const o = out[i];
      planMi += o.leg_miles; planGal += o.leg_gal; sinceMi += o.leg_miles;
      const f = log[s.id];
      if (!f || !f.gal) return;
      const gal = Number(f.gal), miles = f.miles ? Number(f.miles) : null, usedMi = miles != null ? miles : sinceMi;
      const row = { id: s.id, gal, miles, full: f.full !== false && f.full !== 0, price: f.price, plan_price: s.fuel_price, planned_gal: o.refuel };
      if (started) { accMi += usedMi; accGal += gal; }
      if (row.full) {
        if (started && accGal > 0) { tot.mi += accMi; tot.gal += accGal; tot.plan_mi += planMi; tot.plan_gal += planGal; }
        started = true; accMi = accGal = planMi = planGal = 0;
      }
      sinceMi = 0;
      rows.push(row);
    });
    const measured = tot.gal ? tot.mi / tot.gal : null, planned = tot.plan_gal ? tot.plan_mi / tot.plan_gal : null;
    const factor = measured && planned ? Math.min(Math.max(measured / planned, 0.5), 1.5) : null;
    return { rows, measured, planned, factor, applied: false };
  }
  function compute(trip, stops, extras, auto) {
    const log = trip._fuel;
    if (!log || !Object.keys(log).length) return computePlan(trip, stops, extras, auto);
    let use = G(trip, 'use_fuel_log', 1);
    const base = _compute(Object.assign({}, trip, { _mpg_factor: 1, _fuel: use ? log : {} }), stops, extras, false, new Set());
    const stats = mpgStats(trip, stops, base.stops);
    const t2 = Object.assign({}, trip, { _mpg_factor: use ? (stats.factor || 1) : 1, _fuel: use ? log : {} });
    const res = computePlan(t2, stops, extras, auto);
    stats.applied = !!(use && stats.factor);
    stats.use = !!use;
    res.fuel_log = stats;
    return res;
  }
  function computePlan(trip, stops, extras, auto) {
    if (auto == null) auto = !!G(trip, 'auto_partial', 0);
    if (!auto) return _compute(trip, stops, extras, false, new Set());
    const base = _compute(trip, stops, extras, false, new Set());
    const okBefore = new Set(base.stops.filter(o => !o.status).map(o => o.id));
    const blocked = new Set();
    for (let i = 0; i <= stops.length; i++) {
      const run = _compute(trip, stops, extras, true, blocked);
      const worse = run.stops.findIndex(o => o.status && okBefore.has(o.id));
      if (worse < 0) return run;
      let culprit = null;
      for (let k = worse - 1; k >= 0; k--) if (run.stops[k].auto) { culprit = run.stops[k].id; break; }
      if (culprit == null) return run;
      blocked.add(culprit);
    }
    return base;
  }
  function stopItems(s, extras, fuelCost, refuel) {
    const items = [];
    if (fuelCost != null) items.push({ category: 'Fuel', amount: fuelCost, note: refuel != null ? `${pyFixed(refuel, 2)} gal @ $${pyFixed(s.fuel_price || 0, 2)}` : '', main: true });
    (extras || []).forEach(e => { if (e.amount) items.push({ category: e.category, amount: e.amount, note: e.note || '', main: false }); });
    return items;
  }
  function _compute(trip, stops, extras, auto, blocked) {
    const log = trip._fuel || {}, factor = trip._mpg_factor || 1;
    const tank = Math.max(trip.tank_gal || 0, 0.1), hwy = Math.max(trip.hwy_mpg || 0, 0.1);
    const reserveGal = tank * (trip.reserve_pct || 0) / 100;
    let fuel = tank * (trip.start_fuel_pct != null ? trip.start_fuel_pct : 100) / 100;
    const start = trip.start_date || null;
    extras = extras || {};
    const out = [], days = {}, warnings = [];
    let doneUpto = -1;
    stops.forEach((s, k) => { if (log[s.id] && log[s.id].gal) doneUpto = k; });
    let milesSinceFuel = 0, odometer = 0, running = 0, lastFuelName = 'the start';
    const byType = {};
    stops.forEach((s, k) => {
      const miles = k === 0 ? 0 : (s.miles || 0);
      const mpg = (s.mpg ? s.mpg : hwy) * factor;
      const lg = mpg > 0 ? miles / mpg : 0;
      const before = fuel;
      fuel -= lg; milesSinceFuel += miles; odometer += miles;
      let status = '';
      if (k <= doneUpto) { /* already driven */ }
      else if (fuel < 0) {
        status = 'OUT';
        warnings.push(`Day ${s.day}: runs OUT of fuel before ${s.name} (${num(milesSinceFuel, 0)} mi since ${lastFuelName}). Add a fuel stop.`);
      } else if (fuel < reserveGal - 1e-9) {
        status = 'LOW';
        if (before >= reserveGal - 1e-9) {
          const into = (before - reserveGal) * mpg;
          warnings.push(`Day ${s.day}: tank reaches reserve about ${num(into, 0)} mi into the ${num(miles, 0)}-mi leg to ${s.name} - fuel before then.`);
        }
      }
      let arriveFuel = fuel, refuel = null, fuelCost = null, autoInfo = null, sinceAt;
      const logged = log[s.id] && log[s.id].gal ? log[s.id] : null;
      if (logged) {
        refuel = Number(logged.gal);
        fuelCost = refuel * (logged.price || s.fuel_price || 0);
        const full = logged.full !== false && logged.full !== 0;
        if (full) { arriveFuel = Math.max(tank - refuel, 0); fuel = tank; }
        else fuel = Math.min(Math.max(fuel, 0) + refuel, tank);
        sinceAt = milesSinceFuel; milesSinceFuel = 0; lastFuelName = s.name;
        if (status && full) status = '';
      } else if (s.type === 'Fuel') {
        const room = fuel >= 0 ? tank - Math.max(fuel, 0) : tank;
        let part = G(s, 'partial_gal', null);
        if (part == null && auto && !blocked.has(s.id)) {
          const [buy, info] = autoPartialPlan(trip, stops, k, fuel);
          if (buy != null) { part = buy; autoInfo = info; }
        }
        if (part != null) {
          refuel = Math.max(Math.min(Number(part), room), 0);
          if (!autoInfo && part > room + 0.05) warnings.push(`Day ${s.day}: only room for ${pyFixed(room, 1)} gal at ${s.name} - partial fill-up of ${g(part)} gal capped.`);
        } else refuel = room;
        fuelCost = refuel * (s.fuel_price || 0);
        if (!s.fuel_price) warnings.push(`Day ${s.day}: no fuel price at ${s.name} - cost counted as $0.`);
        fuel = Math.max(fuel, 0) + refuel;
        sinceAt = milesSinceFuel; milesSinceFuel = 0; lastFuelName = s.name;
      } else {
        sinceAt = milesSinceFuel;
        if (G(s, 'full_tank', 0)) { fuel = tank; milesSinceFuel = 0; lastFuelName = s.name; }
      }
      const items = stopItems(s, extras[s.id], fuelCost, refuel);
      const other = fsum(items.filter(i => i.category !== 'Fuel').map(i => i.amount));
      const total = other + (fuelCost || 0);
      running += total;
      const d = s.day || 1;
      const day = days[d] || (days[d] = { day: d, miles: 0, gallons: 0, fuel_cost: 0, other_cost: 0, total: 0, stops: 0, cats: {}, date: start ? addDays(start, d - 1) : null });
      day.miles += miles; day.gallons += lg; day.fuel_cost += fuelCost || 0; day.other_cost += other; day.total += total; day.stops += 1; day.running = running;
      items.forEach(i => { byType[i.category] = (byType[i.category] || 0) + i.amount; day.cats[i.category] = (day.cats[i.category] || 0) + i.amount; });
      out.push({ id: s.id, day: d, leg_gal: lg, mpg_used: mpg, since_fuel: sinceAt, arrive_gal: arriveFuel, arrive_pct: arriveFuel / tank * 100,
        refuel, fuel_cost: fuelCost, other_cost: other, total, running, odometer, to_reserve: Math.max(fuel - reserveGal, 0) * hwy,
        status, items, leg_miles: miles, auto: autoInfo, leave_gal: fuel, logged: !!logged, leave_pct: fuel / tank * 100 });
    });
    const [sched, sw] = schedule(trip, stops);
    warnings.push(...sw);
    out.forEach((o, i) => Object.assign(o, sched[i]));
    Object.values(days).forEach(d => { d.drive_min = 0; d.start = d.end = null; });
    out.forEach(o => {
      const d = days[o.day];
      d.drive_min += o.drive;
      if (o.arrive) d.end = o.arrive;
      if (d.start == null) d.start = o.arrive ? plus(o.arrive, -o.drive) : o.depart;
    });
    const milesTotal = fsum(out.map(o => o.leg_miles)), galUsed = fsum(out.map(o => o.leg_gal));
    const fuelSpend = fsum(out.map(o => o.fuel_cost || 0));
    const totals = { miles: milesTotal, gallons_used: galUsed, gallons_bought: fsum(out.map(o => o.refuel || 0)), fuel_cost: fuelSpend,
      by_type: byType, grand: running, nights: stops.filter(s => s.type === 'Lodging').length, days: Object.keys(days).length,
      per_mile: milesTotal ? running / milesTotal : null, fuel_per_mile: milesTotal ? fuelSpend / milesTotal : null,
      avg_mpg: galUsed ? milesTotal / galUsed : null, drive_min: fsum(out.map(o => o.drive)), max_stint: 0,
      auto_count: out.filter(o => o.auto).length };
    let stint = 0;
    stops.forEach((s, i) => { stint += out[i].leg_miles; totals.max_stint = Math.max(totals.max_stint, stint); if (s.type === 'Fuel' || G(s, 'full_tank', 0)) stint = 0; });
    return { stops: out, days: Object.keys(days).map(Number).sort((a, b) => a - b).map(k => days[k]), totals, warnings };
  }

  // ------------------------------------------------------------ Top Tier brands (tp2_toptier.py)
  const TT_BRANDS = ['76', 'Agua Caliente Fuel', 'Aloha', 'Amoco', 'Angel of the Winds', 'ARCO', 'Beacon', 'Belmont Car Wash', 'BP', 'Cenex', 'Chevron',
    'Chukchansi Crossing', 'Chumash Gas Station', 'CITGO', 'Conoco', 'Costco', 'Kirkland Signature', 'CountryMark', 'Coyote Valley', 'Dash In',
    'Diamond Shamrock', 'DSV', 'Eagle Feather Trading Post', 'Express Mart', 'Exxon', 'Fast Fuel', 'Feather Falls Mini Mart', 'Fort Independence Travel Plaza',
    'Fuel Depot', 'Fuel Up', 'Go Happy', 'Gold Medal Gasoline', 'Harmons Fuel Stop', 'Hele', 'HFN', 'Holiday', 'Horizon Fuel Center', 'J&E Wendy',
    'Maidu Mart', 'Marathon', 'Mega Saver', 'Meijer Express', 'Members Carwash and Fuel', 'Mobil', 'Morongo Travel Center', 'Mountain Sky Travel Center',
    'Nooksack Market', 'Ohana Fuels', 'Pahvant Travel Plaza', 'Paiute Palace Gas Station', 'Pala Casino Gas Station', 'Pechanga Gas Station', 'Phillips 66',
    'QuikTrip', 'Reeders', 'Rutters', 'Santa Rosa Pit Stop', 'Santa Ysabel Roadside', 'Shamrock', 'Shelees Travel Center', 'Shell', 'Shivwits Fuel Station',
    'Simonson Station Stores', 'Sinclair', 'Sunoco', 'Sycuan Market', 'Texaco', 'Torres Martinez Travel Center', 'Tulalip Market', 'Uncle Buddys Pumps',
    'Valero', 'Viejas Pit Stop', 'Waterway Fuels', 'Win Win', 'Wintun Mini Mart', 'WOW', 'Yokut Gas Station', 'Yuhubi Nobi Gas Station', 'River Rock Tobacco & Fuel'];
  const TT_ALIASES = { exxonmobil: 'Exxon', 'exxon mobil': 'Exxon', conocophillips: 'Conoco', kirkland: 'Costco', 'costco gasoline': 'Costco', 'costco gas': 'Costco',
    qt: 'QuikTrip', 'quik trip': 'QuikTrip', 'rutter s': 'Rutters', phillips66: 'Phillips 66', p66: 'Phillips 66', 'arco ampm': 'ARCO', 'union 76': '76',
    'bp amoco': 'BP', 'sinclair oil': 'Sinclair', 'citgo petroleum': 'CITGO' };
  const ttNorm = t => ' ' + (t || '').toLowerCase().replace(/&/g, ' and ').replace(/['\u2019]/g, '').replace(/[^a-z0-9]+/g, ' ').trim() + ' ';
  const TT_KEYS = TT_BRANDS.map(b => [ttNorm(b), b]).concat(Object.entries(TT_ALIASES).map(([a, b]) => [ttNorm(a), b])).sort((a, b) => b[0].length - a[0].length);
  function brandOf(name) {
    const n = ttNorm(name);
    if (!n.trim() || n.includes(' holiday inn ') || n.includes(' shell beach ')) return null;
    for (const [k, b] of TT_KEYS) if (n.includes(k) && (b !== '76' || n.startsWith(k))) return b;
    return null;
  }
  function stopBrand(s) { return brandOf(s.name) || (ttNorm(s.notes || '').includes(' top tier ') ? 'marked in notes' : null); }

  // ------------------------------------------------------------ the itinerary (tp2_app.view + snapshot)
  // data: the trip file's "data". opts.fuel: {stop key: fuel record} from the check-in file;
  // opts.legs: {"<from key>><to key>": {mi, drive_min, line}} remembered from the computer's copy.
  function itinerary(data, opts) {
    opts = opts || {};
    const trip = Object.assign({}, data.trip), plans = {};
    (data.plans || []).forEach(p => { plans[p.day] = p; });
    const all = data.stops.map((s, i) => Object.assign({}, s, { id: i }));
    const keys = stopKeys(all);
    const legsMemo = opts.legs || {};
    const rt = all.filter(s => onRoute(s, plans)).map(s => Object.assign({}, s));
    let prev = null;
    rt.forEach((s, k) => {
      s.leg_est = false;
      if (k && !s.no_route && prev && s.from != null && s.from !== prev.id) {
        const m = legsMemo[keys[prev.id] + '>' + keys[s.id]];
        if (m && m.mi != null) { s.miles = m.mi; s.drive_min = m.drive_min; }
        else s.leg_est = true;
      }
      if (!s.no_route) prev = s;
    });
    const fuel = {};
    Object.entries(opts.fuel || {}).forEach(([k, f]) => { const i = keys.indexOf(k); if (i >= 0) fuel[i] = f; });
    if (Object.keys(fuel).length) trip._fuel = fuel;
    const extras = {};
    all.forEach(s => { extras[s.id] = (s.purchases || []).map(p => ({ category: p.category, amount: p.amount, note: p.note || '' })); });
    const calc = compute(trip, rt, extras);
    const days = calc.days.map(d => {
      const label = d.date ? `${WEEKDAYS[(new Date(d.date + 'T00:00:00Z').getUTCDay() + 6) % 7]} ${+d.date.slice(5, 7)}/${+d.date.slice(8, 10)}` : '';
      const span = d.start && d.end ? `${fmtTime(d.start, null, false)} – ${fmtTime(d.end, d.date)}` : '';
      const x = { day: d.day, date: label, span, stops: d.stops, miles: num(d.miles, 0), drive: hours(d.drive_min), gallons: num(d.gallons, 1), total: amoney(d.total), running: amoney(d.running) };
      const p = plans[d.day];
      if (p) x.plan = p.active === 'A' ? p.name_a : p.name_b;
      return x;
    });
    Object.values(plans).forEach(p => {
      if (!days.some(x => x.day === p.day)) days.push({ day: p.day, date: '', span: '', stops: 0, miles: '0', drive: '', gallons: '', total: '', running: '', plan: p.active === 'A' ? p.name_a : p.name_b });
    });
    days.sort((a, b) => a.day - b.day);
    const firstId = rt.length ? rt[0].id : null;
    const stops = rt.map((s, i) => {
      const c = calc.stops[i], cats = [];
      c.items.forEach(it => { if (it.category !== s.type && !cats.includes(it.category) && !(it.main && [s.type, 'Other'].includes(it.category))) cats.push(it.category); });
      const tag = c.status || (s.type === 'Fuel' ? 'fuel' : s.type === 'Lodging' ? 'lodging' : '');
      const leave = c.depart ? fmtTime(c.depart, c.day_date, false) : c.next_morning ? 'next ' + fmtTime(c.next_morning, null, false) : '';
      return { id: s.id, day: s.day, name: s.name, type: s.type, type_txt: [s.type].concat(cats).join(' + '), address: s.address, city: s.city, state: s.state,
        leg: s.id === firstId ? '' : num(c.leg_miles, 0), drive_txt: (c.est ? '~' : '') + hours(c.drive), arrive: fmtTime(c.arrive, c.day_date),
        stay_txt: c.stay && !c.last_of_day ? g(c.stay) : '', leave,
        tank: c.status === 'OUT' ? 'EMPTY' : `${pyFixed(Math.max(c.arrive_gal, 0), 1)} gal · ${num(Math.max(c.arrive_pct, 0), 0)}%`,
        refuel: num(c.refuel, 2), cost_txt: amoney(c.total), running: amoney(c.running), notes: s.notes, tag, lat: s.lat, lon: s.lon, approx: s.approx,
        no_route: s.no_route, partial_gal: s.partial_gal, purchases: extras[s.id], depart_at: s.depart_at, stay_min: s.stay_min, plan: s.plan,
        pkey: keys[s.id], arrive_iso: iso(c.arrive), leave_iso: iso(c.depart), next_iso: iso(c.next_morning), last_of_day: c.last_of_day,
        first: s.id === firstId, fuel_price: s.fuel_price, fuel_logged: !!c.logged, leg_mi: pyRound1(c.leg_miles),
        // phone-only extras
        auto: c.auto ? { to: c.auto.to, save: c.auto.save } : null, refuel_gal: c.refuel, est: !!s.leg_est };
    });
    const t = calc.totals, lodging = t.by_type.Lodging || 0, food = t.by_type.Food || 0;
    const totals = { grand: amoney(t.grand) || '$0.00', fuel: amoney(t.fuel_cost) || '$0.00', lodging: amoney(lodging) || '$0.00', food: amoney(food) || '$0.00',
      other: amoney(t.grand - t.fuel_cost - lodging - food) || '$0.00', miles: num(t.miles, 0), days: t.days, nights: t.nights, drive: hours(t.drive_min) || '0:00',
      gal_used: num(t.gallons_used, 1), gal_bought: num(t.gallons_bought, 1), avg_mpg: num(t.avg_mpg, 1), fuel_mi: amoney(t.fuel_per_mile),
      trip_mi: amoney(t.per_mile), max_stint: num(t.max_stint, 0) };
    const warnings = calc.warnings.slice();
    if (opts.topTier !== false) {
      const nt = rt.filter(s => s.type === 'Fuel' && !fuel[s.id] && !stopBrand(s)).map(s => `${s.name} (Day ${s.day})`);
      if (nt.length) warnings.push('Not Top Tier gas: ' + nt.slice(0, 6).join(', ') + (nt.length > 6 ? ` and ${nt.length - 6} more` : '') + ' - Fuel tab › Top Tier stations nearby.');
    }
    const legs = [];
    let p2 = null;
    stops.forEach(s => {
      if (s.lat == null || s.no_route) return;
      if (p2) {
        const m = legsMemo[p2.pkey + '>' + s.pkey];
        legs.push({ to: s.pkey, day: s.day, road: !!(m && m.line), line: m && m.line ? m.line : encodeLine([[p2.lat, p2.lon], [s.lat, s.lon]]) });
      }
      p2 = s;
    });
    const fl = calc.fuel_log || {};
    const spd = speedsOf(trip);
    return { v: SNAP_VERSION, by_phone: true,
      trip: { name: trip.name, start_date: trip.start_date, vehicle: trip.vehicle, range: num((trip.tank_gal || 0) * (trip.hwy_mpg || 0), 0), archived: trip.archived,
        plan_mpg: trip.hwy_mpg, start_full: (trip.start_fuel_pct != null ? trip.start_fuel_pct : 100) >= 99.5,
        measured_mpg: fl.measured == null ? null : fl.measured, planned_mpg: fl.planned == null ? null : fl.planned, fuel_log_applied: fl.applied == null ? null : fl.applied,
        auto_partial: !!trip.auto_partial, speeds: spd.map(x => x.name) },
      days, totals, warnings, legs, stops };
  }

  // Google encoded polyline (precision 5)
  function encodeLine(pts) {
    let out = '', plat = 0, plon = 0;
    pts.forEach(([la, lo]) => {
      const ilat = pyRound(la * 1e5, 0), ilon = pyRound(lo * 1e5, 0);
      [ilat - plat, ilon - plon].forEach(v0 => {
        let v = v0 < 0 ? ~(v0 << 1) : v0 << 1;
        while (v >= 0x20) { out += String.fromCharCode((0x20 | (v & 0x1f)) + 63); v >>= 5; }
        out += String.fromCharCode(v + 63);
      });
      plat = ilat; plon = ilon;
    });
    return out;
  }

  root.TPEngine = { pyFixed, itinerary, stopKeys, onRoute, brandOf, stopBrand, encodeLine, speedsOf, num, money, hours, pyRound, legMinutes, G, FALLBACK_MPH, TZ_CHOICES, STATE_TZ };
})(typeof window !== 'undefined' ? window : globalThis);
