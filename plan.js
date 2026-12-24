// Trip Viewer - changing the plan on the phone: fuel prices, fuel-plan settings, and editing, adding and removing stops.
//
// How it reaches your computers: the phone keeps the trip file's "data" (what the computers sync with each other).
// A change made here is saved on the phone as a list of changes, re-planned here right away (engine.js), and when
// there's signal the trip file in Dropbox is rewritten with the changed data - the same way your other computer
// would. Travel Planner on each computer sees a newer file and takes it in. If the file changed in Dropbox since
// the phone last saw it, the phone takes the new one and applies its changes on top before saving.
// Uses the page's globals: store, S, dbx, dbxDownload, accessToken, DBX_CONTENT, cachedTrips, prog, saveProg, fuelRecs,
// render, esc, nowISO.
(function () {
  'use strict';
  const E = window.TPEngine;
  const STOP_TYPES = ['Home', 'Fuel', 'Food', 'Lodging', 'Recreation', 'Family', 'Visit', 'Waypoint', 'Parking', 'Flight', 'Rental Car', 'Other'];
  const ROUTERS = ['https://routing.openstreetmap.de/routed-car/route/v1/driving/', 'https://router.project-osrm.org/route/v1/driving/'];
  const M_PER_MI = 1609.344;
  const clone = o => JSON.parse(JSON.stringify(o));

  // ------------------------------------------------------------ what the phone keeps per trip
  // doc.<uid>   = { rev, path, data, memo, topTier, extra }   the trip file as last seen in Dropbox
  // edits.<uid> = { ops: [...], err }                         changes made here, not saved to Dropbox yet
  const docOf = uid => store.get('doc.' + uid, null);
  const editsOf = uid => Object.assign({ ops: [] }, store.get('edits.' + uid, {}));
  const saveEdits = (uid, e) => store.set('edits.' + uid, e);
  const hasEdits = uid => editsOf(uid).ops.length > 0;

  // Legs the computer already worked out (road miles when a stop is reached from another plan's stop, and
  // the road lines for the map), keyed "<from stop key>><to stop key>". Read from the computer's itinerary.
  function memoFrom(it, data) {
    const m = {};
    if (!it || !it.stops) return m;
    const cush = (data.trip && data.trip.speed_cushion) || 0, lines = {};
    (it.legs || []).forEach(l => { if (l.road) lines[l.to] = l.line; });
    let prev = null;
    it.stops.forEach(s => {
      if (s.lat == null || s.no_route) return;
      if (prev) {
        const t = (s.drive_txt || '').replace('~', ''), est = (s.drive_txt || '').startsWith('~');
        let dm = null;
        if (t && !est && s.leg_mi) { const [h, mm] = t.split(':').map(Number), drive = h * 60 + mm; if (drive > 0) dm = s.leg_mi / (s.leg_mi / (drive / 60) + cush) * 60; }
        m[prev.pkey + '>' + s.pkey] = { mi: s.leg_mi, drive_min: dm, line: lines[s.pkey] || null };
      }
      prev = s;
    });
    return m;
  }
  // a trip file from Dropbox (called by refresh); a newer file replaces the phone's copy, changes made here stay
  function setBase(uid, fileDoc, rev, path) {
    if (!fileDoc || !fileDoc.data || fileDoc.format !== 'travel-planner-2') return;
    const old = docOf(uid);
    const it = fileDoc.itinerary;
    // the computer's own copy keeps the leg memo; a copy saved by a phone carries the memo it had
    const memo = it && !it.by_phone ? memoFrom(it, fileDoc.data) : (old && old.memo) || (it && it.memo) || {};
    const topTier = it && !it.by_phone ? (it.warnings || []).some(w => /^Not Top Tier gas:/.test(w)) : old ? old.topTier : true;
    const extra = {}; ['format', 'version', 'uid', 'name'].forEach(k => { extra[k] = fileDoc[k]; });
    store.set('doc.' + uid, { rev, path, data: fileDoc.data, memo, topTier, extra, saved_at: fileDoc.saved_at, saved_by: fileDoc.saved_by });
    cache.sig = null;
  }

  // ------------------------------------------------------------ changes, applied to the trip data
  function link(stops) { stops.forEach(s => { s._from = s.from != null && stops[s.from] ? stops[s.from] : null; }); }
  function unlink(stops) {
    stops.forEach(s => { const i = s._from ? stops.indexOf(s._from) : -1; s.from = i >= 0 ? i : null; delete s._from; delete s._line; });
  }
  function replay(base, ops, memoIn) {
    const d = clone(base), stops = d.stops, failed = [];
    link(stops);
    // remember the computer's legs by stop (keys can change as stops are renamed, added or removed)
    const k0 = E.stopKeys(stops), byKey = {}; k0.forEach((k, i) => { byKey[k] = stops[i]; });
    const memoRefs = [];
    Object.entries(memoIn || {}).forEach(([k, v]) => { const [a, b] = k.split('>'); if (byKey[a] && byKey[b]) memoRefs.push([byKey[a], byKey[b], v]); });
    const phoneLegs = [];
    ops.forEach(op => {
      const keys = E.stopKeys(d.stops), at = k => (k == null ? -1 : keys.indexOf(k)), obj = k => (at(k) >= 0 ? d.stops[at(k)] : null);
      if (op.t === 'set') {
        const s = obj(op.key);
        if (!s) return failed.push(op);
        Object.entries(op.f).forEach(([k, v]) => {
          if (k === 'fuel_price' && v !== s.fuel_price) {
            s.price_history = (s.price_history || []).concat([{ price: v, at: op.stamp || '', by: op.by || 'phone' }]);
          }
          s[k] = v;
        });
      } else if (op.t === 'add') {
        const a = at(op.after);
        if (a < 0) return failed.push(op);
        const ns = clone(op.stop);
        ns._from = obj(op.from) || d.stops[a];
        const nx = obj(op.next);
        d.stops.splice(a + 1, 0, ns);
        if (op.legIn) phoneLegs.push([ns._from, ns, op.legIn.line]);
        if (nx && op.legOut) {
          nx._from = ns; nx.miles = op.legOut.miles; nx.drive_min = op.legOut.drive_min;
          phoneLegs.push([ns, nx, op.legOut.line]);
        }
      } else if (op.t === 'del') {
        const i = at(op.key);
        if (i < 0) return failed.push(op);
        const gone = d.stops[i], pv = obj(op.prev), nx = obj(op.next);
        d.stops.splice(i, 1);
        d.stops.forEach(s => { if (s._from === gone) s._from = pv; });
        if (nx && op.bridge) {
          nx._from = pv; nx.miles = op.bridge.miles; nx.drive_min = op.bridge.drive_min;
          if (pv) phoneLegs.push([pv, nx, op.bridge.line]);
        }
      } else if (op.t === 'trip') Object.assign(d.trip, op.f);
    });
    // rebuild the memo with the stops' keys as they are now
    const kf = E.stopKeys(d.stops), keyOf = new Map(d.stops.map((s, i) => [s, kf[i]])), memo = {};
    memoRefs.forEach(([a, b, v]) => { if (keyOf.has(a) && keyOf.has(b)) memo[keyOf.get(a) + '>' + keyOf.get(b)] = v; });
    phoneLegs.forEach(([a, b, line]) => {
      if (a && keyOf.has(a) && keyOf.has(b)) memo[keyOf.get(a) + '>' + keyOf.get(b)] = { mi: b.miles, drive_min: b.drive_min, line: line || null };
    });
    unlink(d.stops);
    return { data: d, failed, memo };
  }

  // ------------------------------------------------------------ the itinerary shown on the phone
  const cache = { sig: null, it: null };
  function itinerary(t) {
    const doc = docOf(t.uid);
    if (!doc || !doc.data) return t.itinerary;
    const ed = editsOf(t.uid), fuel = fuelRecs(prog(t.uid));
    const sig = [t.uid, doc.rev, JSON.stringify(ed.ops), JSON.stringify(fuel)].join('|');
    if (cache.sig === sig) return cache.it;
    let it;
    try {
      const w = replay(doc.data, ed.ops, doc.memo);
      it = E.itinerary(w.data, { fuel, legs: w.memo, topTier: doc.topTier });
      it.failed = w.failed.length;
    } catch (e) {
      console.error(e);
      it = t.itinerary;                          // never leave the trip blank because of a bug here
    }
    cache.sig = sig; cache.it = it;
    return it;
  }
  function working(uid) {
    const doc = docOf(uid);
    return doc ? replay(doc.data, editsOf(uid).ops, doc.memo) : null;
  }

  // ------------------------------------------------------------ saving to Dropbox
  const stampNow = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
  const isoLocal = () => { const d = new Date(); return stampNow().replace(' ', 'T') + ':' + String(d.getSeconds()).padStart(2, '0'); };
  const device = () => (store.get('device', '') || 'phone');
  const apiArg = o => JSON.stringify(o).replace(/[\u007f-\uffff]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
  async function uploadRev(path, obj, rev) {
    const tok = await accessToken();
    const r = await fetch(DBX_CONTENT + '/files/upload', { method: 'POST',
      headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/octet-stream',
        'Dropbox-API-Arg': apiArg({ path, mode: { '.tag': 'update', update: rev }, autorename: false, mute: true }) },
      body: JSON.stringify(obj, null, 1) });
    if (r.status === 409) { const t = await r.text().catch(() => ''); if (/conflict/.test(t)) return null; throw new Error(`Dropbox refused the plan change (${t.slice(0, 120)}).`); }
    if (!r.ok) {
      const t = await r.text().catch(() => '');
      if (/missing_scope|files\.content\.write/.test(t)) throw new Error('Plan changes need Dropbox write permission (files.content.write) - they stay on this phone until then.');
      if (r.status === 401) { store.del('token'); throw new Error('Dropbox sign-in expired - tap Connect Dropbox again. Plan changes are kept on this phone.'); }
      throw new Error(`Couldn't save the plan change to Dropbox (${r.status}). It's kept on this phone and sent next time.`);
    }
    return r.json();
  }
  async function push(uid) {
    const ed = editsOf(uid);
    if (!ed.ops.length || !navigator.onLine || !store.get('token', null)) return false;
    const t = cachedTrips()[uid];
    let doc = docOf(uid);
    if (!t || !doc) return false;
    const path = t.display || doc.path || t.path;
    for (let attempt = 0; attempt < 4; attempt++) {
      const meta = await dbx('/files/get_metadata', { path });
      if (meta.rev !== doc.rev) {                     // changed in Dropbox since: take it, re-apply our changes on top
        const fresh = await dbxDownload(path);
        setBase(uid, fresh, meta.rev, path);
        doc = docOf(uid);
      }
      const w = replay(doc.data, ed.ops, doc.memo);
      const fuel = fuelRecs(prog(uid));
      const it = E.itinerary(w.data, { fuel, legs: w.memo, topTier: doc.topTier });
      it.memo = w.memo;
      const out = Object.assign({}, doc.extra, { name: w.data.trip.name, saved_at: isoLocal(), saved_by: device() + ' (Trip Viewer)', hash: '', data: w.data, itinerary: it });
      const res = await uploadRev(path, out, meta.rev);
      if (!res) continue;                               // someone saved in between - try again
      store.set('doc.' + uid, Object.assign({}, doc, { rev: res.rev, data: w.data, memo: w.memo, saved_at: out.saved_at, saved_by: out.saved_by }));
      saveEdits(uid, { ops: [], err: w.failed.length ? `${w.failed.length} change${w.failed.length === 1 ? '' : 's'} couldn't be applied - the stop was changed on the computer.` : '' });
      const all = cachedTrips();
      if (all[uid]) { Object.assign(all[uid], { rev: res.rev, itinerary: it, saved_at: out.saved_at, saved_by: out.saved_by, name: out.name }); store.set('trips', all); }
      cache.sig = null;
      return true;
    }
    throw new Error('The trip kept changing in Dropbox while saving - your plan changes are kept on this phone and sent next time.');
  }
  async function pushAllPlans() {
    for (const uid of Object.keys(cachedTrips())) if (hasEdits(uid)) await push(uid);
  }

  // ------------------------------------------------------------ maps: places and road miles
  async function getJSON(url) {
    const r = await fetch(url, { headers: { Accept: 'application/json' } });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return r.json();
  }
  function placeOf(hit) {                                     // same fields as Travel Planner's _place()
    const a = hit.address || {};
    const city = a.city || a.town || a.village || a.hamlet || a.municipality || a.county || '';
    const iso = a['ISO3166-2-lvl4'] || '', state = iso.startsWith('US-') ? iso.slice(3) : (a.state || '');
    const street = [a.house_number, a.road].filter(Boolean).join(' ');
    const line = [street, city, [state, a.postcode].filter(Boolean).join(' ')].filter(Boolean).join(', ');
    return { lat: +hit.lat, lon: +hit.lon, city, state, address: line || hit.display_name || '', name: hit.name || '', label: hit.display_name || line };
  }
  async function searchPlaces(q) {
    const us = q.split(/\s+/).slice(-3).some(x => /^[A-Za-z]{2}$/.test(x.replace(/[ ,]/g, '')));
    const url = 'https://nominatim.openstreetmap.org/search?format=jsonv2&addressdetails=1&limit=6' + (us ? '&countrycodes=us' : '') + '&q=' + encodeURIComponent(q);
    return (await getJSON(url)).map(placeOf);
  }
  async function reversePlace(lat, lon) {
    return placeOf(await getJSON(`https://nominatim.openstreetmap.org/reverse?format=jsonv2&addressdetails=1&zoom=18&lat=${lat.toFixed(6)}&lon=${lon.toFixed(6)}`));
  }
  function decode(str) {
    const pts = []; let i = 0, lat = 0, lon = 0;
    while (i < str.length) {
      for (let w = 0; w < 2; w++) {
        let shift = 0, result = 0, b;
        do { b = str.charCodeAt(i++) - 63; result |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20);
        const dl = result & 1 ? ~(result >> 1) : result >> 1;
        if (w === 0) lat += dl; else lon += dl;
      }
      pts.push([lat / 1e5, lon / 1e5]);
    }
    return pts;
  }
  function thin(pts, keep) { if (pts.length <= keep) return pts; const step = pts.length / (keep - 1), o = []; for (let i = 0; i < keep - 1; i++) o.push(pts[Math.floor(i * step)]); o.push(pts[pts.length - 1]); return o; }
  // road legs through points [[lat, lon], ...]: [{miles, drive_min, line}] (miles rounded like the computer stores them)
  async function roadLegs(points) {
    const coords = points.map(([la, lo]) => `${lo.toFixed(6)},${la.toFixed(6)}`).join(';');
    let last = null;
    for (const base of ROUTERS) {
      try {
        const d = await getJSON(base + coords + '?overview=false&steps=true&geometries=polyline');
        if (d.code !== 'Ok') { last = d.message || d.code; continue; }
        return d.routes[0].legs.map(leg => {
          let line = [];
          (leg.steps || []).forEach(st => { const seg = decode(st.geometry || ''); line = line.length ? line.concat(seg.slice(1)) : seg; });
          return { miles: Math.round(leg.distance / M_PER_MI * 10) / 10, drive_min: leg.duration / 60, line: E.encodeLine(thin(line, 220)) };
        });
      } catch (e) { last = e.message; }
    }
    // no signal or the route services are down: a straight-line estimate the computer can fix with Get Road Miles
    const out = [];
    for (let i = 0; i + 1 < points.length; i++) {
      const [a, b] = [points[i], points[i + 1]], R = 3958.8, rad = Math.PI / 180;
      const h = Math.sin((b[0] - a[0]) * rad / 2) ** 2 + Math.cos(a[0] * rad) * Math.cos(b[0] * rad) * Math.sin((b[1] - a[1]) * rad / 2) ** 2;
      out.push({ miles: Math.round(2 * R * Math.asin(Math.sqrt(h)) * 1.25 * 10) / 10, drive_min: null, line: null, est: true, why: last });
    }
    return out;
  }

  // ------------------------------------------------------------ the route around a stop
  function around(it, s) {
    const rs = it.stops.filter(x => !x.no_route && x.lat != null);
    const i = rs.findIndex(x => x.pkey === s.pkey);
    if (i < 0) return { prev: null, next: null };
    return { prev: rs[i - 1] || null, next: rs[i + 1] || null };
  }
  function addOp(uid, op) {
    const ed = editsOf(uid);
    op.stamp = stampNow(); op.by = device();
    ed.ops.push(op); ed.err = '';
    saveEdits(uid, ed);
    cache.sig = null;
    render();
    if (typeof schedulePush === 'function') schedulePush();
  }
  // a renamed stop keeps its check-ins and fuel log (they're filed under the stop's name)
  function moveRecords(uid, oldKey, newKey) {
    if (!oldKey || !newKey || oldKey === newKey) return;
    const p = prog(uid), r = p.records[oldKey];
    if (!r) return;
    p.records[newKey] = Object.assign({}, r, { at: nowISO() });
    p.pending = true;
    saveProg(uid, p);
  }

  // ------------------------------------------------------------ sheets
  function sheet(html) {
    const box = document.createElement('div');
    box.className = 'sheet';
    box.innerHTML = `<div>${html}</div>`;
    document.body.appendChild(box);
    box.onclick = e => { if (e.target === box) box.remove(); };
    return { box, q: id => box.querySelector('#' + id), close: () => box.remove() };
  }
  const numIn = v => { const x = String(v == null ? '' : v).replace(/[$,]/g, '').trim(); return x === '' ? null : Number(x); };
  function needDoc(uid) {
    if (docOf(uid)) return true;
    alert('To change the plan here, the phone needs the full trip once: get signal and tap ⟳, then try again.');
    return false;
  }

  function priceSheet(t, s) {
    if (!needDoc(t.uid)) return;
    const { q, close } = sheet(`<h3>⛽ ${esc(s.name)}</h3><div class="tiny muted">Price per gallon for the grade you buy. The fill-ups are re-planned with it.</div>
      <label>Price per gallon</label><input id="pP" inputmode="decimal" value="${s.fuel_price != null ? (+s.fuel_price).toFixed(s.fuel_price * 100 % 1 ? 3 : 2) : ''}" placeholder="0.00">
      <div class="foot">${s.fuel_price != null ? '<button class="btn" id="pClr">No price</button>' : ''}<span class="sp"></span><button class="btn" id="pCancel">Cancel</button><button class="btn primary" id="pSave">Save</button></div>`);
    setTimeout(() => { q('pP').focus(); q('pP').select(); }, 50);
    q('pCancel').onclick = close;
    if (q('pClr')) q('pClr').onclick = () => { close(); addOp(t.uid, { t: 'set', key: s.pkey, f: { fuel_price: null } }); };
    q('pSave').onclick = () => {
      const v = numIn(q('pP').value);
      if (v == null || isNaN(v) || v <= 0 || v > 20) { q('pP').focus(); return; }
      close();
      addOp(t.uid, { t: 'set', key: s.pkey, f: { fuel_price: Math.round(v * 1000) / 1000 } });
    };
  }

  function fuelPlanSheet(t) {
    if (!needDoc(t.uid)) return;
    const tr = working(t.uid).data.trip;
    const { q, close } = sheet(`<h3>⛽ Fuel plan</h3><div class="tiny muted">For this trip. Saved to your computers like any other plan change.</div>
      <label style="display:flex;align-items:center;gap:8px;color:var(--ink);font-size:15px;margin-top:14px"><input type="checkbox" id="fA" style="width:20px;height:20px"${tr.auto_partial ? ' checked' : ''}> Automatic partial fill-ups</label>
      <div class="tiny muted" style="margin-top:4px">When the next fuel stop is cheaper, buy only enough to reach it and fill up there.</div>
      <label>Arrive at the cheaper stop with (% of the tank)</label><input id="fT" inputmode="decimal" value="${tr.partial_target != null ? tr.partial_target : ''}" placeholder="0">
      <label>Only when it saves at least ($)</label><input id="fM" inputmode="decimal" value="${tr.partial_min_save != null ? tr.partial_min_save : ''}" placeholder="0.00">
      <label>Reserve - warn below (% of the tank)</label><input id="fR" inputmode="decimal" value="${tr.reserve_pct != null ? tr.reserve_pct : ''}" placeholder="0">
      <div class="foot"><span class="sp"></span><button class="btn" id="fCancel">Cancel</button><button class="btn primary" id="fSave">Save</button></div>`);
    q('fCancel').onclick = close;
    q('fSave').onclick = () => {
      const tg = numIn(q('fT').value), ms = numIn(q('fM').value), rs = numIn(q('fR').value);
      if ([tg, ms, rs].some(v => v != null && (isNaN(v) || v < 0)) || (tg != null && tg > 100) || (rs != null && rs > 100)) { alert('Use numbers: percentages 0-100, dollars 0 or more.'); return; }
      const f = { auto_partial: q('fA').checked ? 1 : 0 };
      if (tg != null) f.partial_target = tg;
      if (ms != null) f.partial_min_save = ms;
      if (rs != null) f.reserve_pct = rs;
      close();
      addOp(t.uid, { t: 'trip', f });
    };
  }

  // Edit a stop (s given) or add one after s (adding = true)
  function stopSheet(t, s, adding) {
    if (!needDoc(t.uid)) return;
    const it = itinerary(t), w = working(t.uid), src = adding ? null : w.data.stops[s.id];
    const v = src || { name: '', type: 'Fuel', fuel_price: null, partial_gal: null, stay_min: 10, depart_at: '', notes: '' };
    const sameDay = it.stops.filter(x => x.day === s.day), lastOfDay = sameDay[sameDay.length - 1] === s;
    const days = adding ? [s.day].concat(lastOfDay && it.days.some(d => d.day === s.day + 1) ? [s.day + 1] : []) : [];
    let place = null;
    const { q, close, box } = sheet(`<h3>${adding ? `Add a stop after ${esc(s.name)}` : `Edit ${esc(s.name)}`}</h3>
      ${adding ? `<label>Where</label><div class="trow"><input id="sQ" placeholder="Search for a place"><button class="btn" id="sGo">Search</button></div>
        <button class="btn" id="sMe" style="margin-top:8px;width:100%">◎ Use where I am now</button><div id="sRes"></div><div id="sPick" class="tiny" style="margin-top:6px"></div>` : ''}
      <label>Name</label><input id="sN" value="${esc(v.name || '')}" placeholder="Name">
      <label>Type</label><select id="sT">${STOP_TYPES.map(x => `<option${x === v.type ? ' selected' : ''}>${x}</option>`).join('')}</select>
      ${days.length > 1 ? `<label>Day</label><select id="sD">${days.map(dn => `<option value="${dn}">Day ${dn}${dn === s.day ? ' (after this stop)' : ' (start of the day)'}</option>`).join('')}</select>` : ''}
      <div id="sFuel"><label>Fuel price per gallon</label><input id="sP" inputmode="decimal" value="${v.fuel_price != null ? v.fuel_price : ''}" placeholder="0.00">
        <label>Fill</label><div class="trow"><select id="sF"><option value="full"${v.partial_gal == null ? ' selected' : ''}>Fill up (or automatic partial)</option><option value="part"${v.partial_gal != null ? ' selected' : ''}>Partial - gallons:</option></select>
        <input id="sG" inputmode="decimal" value="${v.partial_gal != null ? v.partial_gal : ''}" placeholder="0.0" style="max-width:90px"></div></div>
      <label>Stay (minutes)</label><input id="sS" inputmode="numeric" value="${v.stay_min != null ? v.stay_min : ''}" placeholder="0">
      <label>Leave at (optional)</label><input id="sL" type="time" value="${esc(v.depart_at || '')}">
      <label>Notes</label><textarea id="sNo" rows="2" placeholder="Notes">${esc(v.notes || '')}</textarea>
      <div class="foot"><span class="sp"></span><button class="btn" id="sCancel">Cancel</button><button class="btn primary" id="sSave">${adding ? 'Add stop' : 'Save'}</button></div>`);
    const showFuel = () => { q('sFuel').style.display = q('sT').value === 'Fuel' ? '' : 'none'; q('sG').style.visibility = q('sF').value === 'part' ? 'visible' : 'hidden'; };
    q('sT').onchange = showFuel; q('sF').onchange = showFuel; showFuel();
    q('sCancel').onclick = close;
    if (adding) {
      const pick = p => {
        place = p;
        q('sPick').innerHTML = `📍 <b>${esc(p.address || p.label)}</b>`;
        q('sRes').innerHTML = '';
        if (!q('sN').value.trim()) q('sN').value = p.name || p.address.split(',')[0] || '';
      };
      const go = async () => {
        const text = q('sQ').value.trim(); if (!text) return;
        q('sRes').innerHTML = '<div class="tiny muted" style="margin-top:6px">Searching…</div>';
        try {
          const res = await searchPlaces(text);
          q('sRes').innerHTML = res.length ? res.map((p, i) => `<button class="btn res" data-i="${i}" style="display:block;width:100%;text-align:left;margin-top:6px;white-space:normal">${esc(p.name ? p.name + ' - ' : '')}${esc(p.address || p.label)}</button>`).join('')
            : '<div class="tiny muted" style="margin-top:6px">Nothing found - try adding the city and state.</div>';
          box.querySelectorAll('.res').forEach(b => b.onclick = () => pick(res[+b.dataset.i]));
        } catch (e) { q('sRes').innerHTML = `<div class="tiny" style="color:var(--red);margin-top:6px">Couldn't search (${esc(e.message)}). Check the signal and try again.</div>`; }
      };
      q('sGo').onclick = go;
      q('sQ').onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); go(); } };
      q('sMe').onclick = () => {
        q('sPick').textContent = 'Finding where you are…';
        navigator.geolocation.getCurrentPosition(async pos => {
          const la = pos.coords.latitude, lo = pos.coords.longitude;
          try { pick(await reversePlace(la, lo)); } catch (e) { pick({ lat: la, lon: lo, city: '', state: '', address: `${la.toFixed(5)}, ${lo.toFixed(5)}`, name: '' }); }
          place.lat = la; place.lon = lo;
        }, err => { q('sPick').textContent = 'Location not available (' + err.message + ').'; }, { enableHighAccuracy: true, timeout: 15000 });
      };
    }
    q('sSave').onclick = async () => {
      const name = q('sN').value.trim(), type = q('sT').value;
      if (!name) { q('sN').focus(); return; }
      const price = type === 'Fuel' ? numIn(q('sP').value) : (src ? src.fuel_price : null);
      const part = type === 'Fuel' && q('sF').value === 'part' ? numIn(q('sG').value) : null;
      const stay = numIn(q('sS').value);
      if ([price, part, stay].some(x => x != null && (isNaN(x) || x < 0))) { alert('Price, gallons and stay must be numbers.'); return; }
      if (type === 'Fuel' && q('sF').value === 'part' && !part) { q('sG').focus(); return; }
      const f = { name, type, stay_min: stay == null ? 0 : stay, depart_at: q('sL').value || '', notes: q('sNo').value.trim() };
      if (type === 'Fuel') { f.fuel_price = price == null ? null : Math.round(price * 1000) / 1000; f.partial_gal = part; }
      else f.partial_gal = null;
      if (!adding) {
        const ch = {};
        Object.entries(f).forEach(([k, x]) => { if ((src[k] == null ? null : src[k]) !== (x == null ? null : x) && !(k === 'depart_at' && !src[k] && !x) && !(k === 'notes' && !src[k] && !x)) ch[k] = x; });
        close();
        if (!Object.keys(ch).length) return;
        if (ch.name) moveRecords(t.uid, s.pkey, E.stopKeys(w.data.stops.map((x, i) => (i === s.id ? Object.assign({}, x, { name: name }) : x)))[s.id]);
        addOp(t.uid, { t: 'set', key: s.pkey, f: ch });
        return;
      }
      if (!place) { alert('Pick where the stop is first: search for it, or use where you are now.'); return; }
      q('sSave').disabled = true; q('sSave').textContent = 'Getting road miles…';
      const day = q('sD') ? +q('sD').value : s.day;
      const { prev, next } = around(it, s);
      const from = s.no_route || s.lat == null ? prev : s;
      const pts = [[from.lat, from.lon], [place.lat, place.lon]].concat(next ? [[next.lat, next.lon]] : []);
      const legs = from ? await roadLegs(pts) : [];
      const anchor = w.data.stops[s.id];
      const stop = { day, plan: anchor.plan || '', name, address: place.address || '', city: place.city || '', state: place.state || '', type,
        miles: legs[0] ? legs[0].miles : 0, mpg: null, fuel_price: f.fuel_price != null ? f.fuel_price : null, notes: f.notes,
        lat: place.lat, lon: place.lon, approx: 0, drive_min: legs[0] ? legs[0].drive_min : null, stay_min: f.stay_min, depart_at: f.depart_at,
        tz: '', full_tank: 0, road_type: '', no_route: 0, partial_gal: f.partial_gal != null ? f.partial_gal : null, from: null, purchases: [],
        price_history: f.fuel_price != null ? [{ price: f.fuel_price, at: stampNow(), by: device() }] : [] };
      close();
      addOp(t.uid, { t: 'add', after: s.pkey, from: from ? from.pkey : null, next: next ? next.pkey : null, stop,
        legIn: legs[0] || null, legOut: next && legs[1] ? { miles: legs[1].miles, drive_min: legs[1].drive_min, line: legs[1].line } : null });
      if (legs.some(l => l.est)) alert('Couldn\'t reach the road-route service, so the miles are a straight-line estimate. On the computer, Get Road Miles fixes them.');
    };
  }

  async function removeStop(t, s) {
    if (!needDoc(t.uid)) return;
    const it = itinerary(t);
    if (s.first) { alert('The trip\'s first stop can\'t be removed here.'); return; }
    if (!confirm(`Remove ${s.name} from the plan?\n\nIt's removed on your computers too when they sync. Tip: Skip keeps it in the plan.`)) return;
    const { prev, next } = around(it, s);
    let bridge = null;
    if (prev && next && !s.no_route) {
      const legs = await roadLegs([[prev.lat, prev.lon], [next.lat, next.lon]]);
      bridge = legs[0];
    }
    addOp(t.uid, { t: 'del', key: s.pkey, prev: prev ? prev.pkey : null, next: next ? next.pkey : null, bridge });
  }

  function discard(uid) {
    if (!confirm('Throw away the plan changes made on this phone that haven\'t been saved to Dropbox yet?')) return;
    saveEdits(uid, { ops: [] });
    cache.sig = null;
    render();
  }

  window.TVPlan = { setBase, itinerary, working, push, pushAllPlans, hasEdits, editsOf, docOf, priceSheet, fuelPlanSheet, stopSheet, removeStop, discard, replay, memoFrom, roadLegs, searchPlaces };
})();
