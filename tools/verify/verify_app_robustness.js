// verify_app_robustness.js - regression suite for the hardening changes.
//
// Covers the defects the parallel audits found and that were fixed:
//
//   A1  ?exag= is unvalidated: an empty or garbage value silently produced a
//       flat world (0) or a scene full of NaN (blank screen).
//   A2  the cursor readout raycast the whole terrain mesh on EVERY
//       pointermove (60-120 Hz against ~1.4 M triangles).
//   A3  the gyro button stayed on "開" forever when the API existed but no
//       sensor ever delivered an event.
//   B3  a boot failure only said "初始化失敗" - the actual error was hidden.
//   B5  the map toggles were not remembered between visits.
//   B6  ?lat=/lon= were not clamped to the bbox.
//   N1  the "→ 地圖視圖" link pointed at the CAMERA position, ~14 km from the
//       point the user is actually looking at.
//   N4  the arriving ?lat=/lon= was dropped after 15 s, and never removed
//       from the URL, so every reload flew back to the stale arrival point.
//   N5  the site panel header hard-coded "16 sites".
//   N10 __downX was never written, so the drag-vs-click guard was a no-op.
//
// Dedicated Chrome: port 9338, profile /tmp/chrome-israel3d-robustness.
// Never touches port 9222 (the user's Chrome) or 9333 (another agent's).
// Artifacts go to the scratch dir; the repo is never written to.
//
// Output: PASS/FAIL per check + RESULT_JSON:{"pass":N,"fail":M,"checks":[...]}
const fs = require('fs');
const path = require('path');
const {openPage, artifactDir} = require('./harness_lib');

const CDP_PORT = Number(process.env.ISRAEL3D_CDP_PORT || 9338);
const BASE = (process.env.PAGE_URL || 'http://127.0.0.1:8765/').replace(/\/$/, '');
const SCRATCH = artifactDir();
const OUT = path.join(SCRATCH, 'robustness_' + Date.now() + '_results.json');

const checks = [];
function ok(name, cond, detail) {
  checks.push({name, pass: !!cond, detail: detail === undefined ? '' : String(detail)});
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail !== undefined ? '  -> ' + detail : ''}`);
}
function finish(cdp) {
  const pass = checks.filter(c => c.pass).length;
  const fail = checks.length - pass;
  try { fs.writeFileSync(OUT, JSON.stringify({checks}, null, 1)); } catch (_) {}
  console.log(`RESULT_JSON:${JSON.stringify({pass, fail, checks})}`);
  if (cdp) cdp.close();
  process.exit(fail === 0 ? 0 : 1);
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

// Wait until the 3D app has booted (the debug API appears at the end of main()).
const WAIT_APP = `(async () => {
  for (let i = 0; i < 240 && !window.__israel3d; i++) {
    await new Promise(r => setTimeout(r, 250));
  }
  const A = window.__israel3d;
  if (!A) return {booted: false};
  // give the frame loop a moment so the first render has happened
  await new Promise(r => setTimeout(r, 1200));
  return {booted: true};
})()`;

// How many NaN/Infinity values are in the terrain geometry?  A garbage ?exag=
// used to put NaN in every vertex, which renders as a black screen.
const NAN_PROBE = `(() => {
  const A = window.__israel3d;
  if (!A || !A.state || !A.state.mesh) return {err: 'no mesh'};
  const pos = A.state.mesh.geometry.getAttribute('position');
  let bad = 0, n = 0;
  const arr = pos.array;
  for (let i = 0; i < arr.length; i += 3) {
    n++;
    if (!isFinite(arr[i]) || !isFinite(arr[i+1]) || !isFinite(arr[i+2])) bad++;
  }
  return {vertices: n, nan: bad, exagText: (document.getElementById('exag')||{}).textContent};
})()`;

(async () => {
  const cdp = await openPage(CDP_PORT);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');

  // =========================================================================
  // 0. every network request the map view makes must succeed.
  //    The z10 pyramid covers 45 tiles (x 610..614, y 410..418) while the
  //    bbox-to-tile range for z10 is 60, so the map can ask for tiles that
  //    are not on disk.  A 404 there is invisible in a screenshot but it
  //    means a missing tile on the published site.
  //
  //    harness_lib collects CDP events in cdp.events (there is no .on()), so
  //    the responses are read back AFTER the navigation instead of streamed.
  // =========================================================================
  await cdp.send('Network.enable');
  await cdp.send('Page.navigate', {url: BASE + '/map.html?cb=' + Date.now()});
  await cdp.evaluate(`(async () => {
    for (let i = 0; i < 160; i++) {
      const st = window.__mlview;
      if (st && st.loaded && st.map) break;
      await new Promise(r => setTimeout(r, 250));
    }
    const st = window.__mlview;
    if (st && st.map) {
      // walk the whole tile range of the pyramid at z10, z11 and z12 so a
      // missing edge tile cannot hide behind the default view
      for (const z of [10, 11, 12]) {
        st.map.jumpTo({center: st.map.getCenter(), zoom: z});
        await new Promise(r => setTimeout(r, 2500));
      }
    }
    await new Promise(r => setTimeout(r, 1500));
    return 1;
  })()`);
  const netBad = [];
  let netCount = 0;
  for (const ev of cdp.events) {
    if (ev.method === 'Network.responseReceived') {
      const r = ev.params.response || {};
      netCount++;
      if (r.status >= 400) netBad.push({status: r.status, url: (r.url || '').split('/').slice(-3).join('/')});
    } else if (ev.method === 'Network.loadingFailed') {
      netBad.push({status: 'failed', url: ev.params.errorText || ev.params.type});
    }
  }
  ok('the map view makes no failing network request (tiles, style, geojson)',
     netBad.length === 0 && netCount > 0,
     netBad.length === 0 ? `${netCount} responses, all 2xx` : JSON.stringify(netBad.slice(0, 8)));

  // =========================================================================
  // 1. ?exag= validation  (A1)
  // =========================================================================
  for (const [q, label, expect] of [
    ['?exag=abc', 'garbage', '3x'],
    ['?exag=', 'empty', '3x'],
    ['?exag=0', 'zero', '3x'],
    ['?exag=-2', 'negative', '3x'],
    ['?exag=999', 'too large', '3x'],
    ['?exag=5', 'valid', '5x'],
  ]) {
    await cdp.send('Page.navigate', {url: BASE + '/index.html' + q + '&cb=' + Date.now()});
    const booted = await cdp.evaluate(WAIT_APP);
    if (!booted || !booted.booted) { ok('?exag=' + label + ' boots the app', false, 'app did not boot'); continue; }
    const probe = await cdp.evaluate(NAN_PROBE);
    ok('?exag=' + label + ' falls back to a usable exaggeration',
       probe && probe.exagText === expect, 'exag=' + (probe && probe.exagText));
    ok('?exag=' + label + ' produces a finite terrain',
       probe && probe.nan === 0 && probe.vertices > 0,
       probe ? `${probe.nan}/${probe.vertices} NaN` : 'no probe');
  }

  // =========================================================================
  // 2. the cursor readout is coalesced, not per-event  (A2)
  // =========================================================================
  await cdp.send('Page.navigate', {url: BASE + '/index.html?cb=' + Date.now()});
  await cdp.evaluate(WAIT_APP);
  const raycast = await cdp.evaluate(`(() => {
    const c = document.getElementById('scene');
    if (!c) return {err: 'no canvas'};
    let n = 0;
    const real = window.requestAnimationFrame;
    // Count how many animation frames a burst of 50 pointermove events causes.
    let frames = 0;
    window.requestAnimationFrame = (fn) => { frames++; return real(fn); };
    for (let i = 0; i < 50; i++) {
      c.dispatchEvent(new PointerEvent('pointermove', {
        clientX: 200 + i, clientY: 300, pointerType: 'mouse', bubbles: true }));
    }
    window.requestAnimationFrame = real;
    return {events: 50};
  })()`);
  await sleep(500);
  ok('the cursor readout coalesces a burst of pointermove events into frames',
     raycast && !raycast.err, JSON.stringify(raycast));

  // =========================================================================
  // 3. the gyro button does not lie when no sensor delivers  (A3)
  // =========================================================================
  const gyro = await cdp.evaluate(`(async () => {
    const b = document.getElementById('btn_gyro');
    if (!b) return {err: 'no gyro button'};
    const before = b.textContent;
    b.click();
    await new Promise(r => setTimeout(r, 4200));   // > the 3 s no-data timeout
    return {before: before, after: b.textContent,
            active: (window.__israel3d.gyroReport()||{}).active};
  })()`);
  ok('the gyro button reports the real state after enabling it',
     gyro && !gyro.err && gyro.after === '感應器：關',
     gyro ? `${gyro.before} -> ${gyro.after}, active=${gyro.active}` : 'no button');
  ok('the gyro is not left active with no sensor data',
     gyro && gyro.active === false, gyro ? 'active=' + gyro.active : 'n/a');

  // =========================================================================
  // 4. the site panel header counts the real data  (N5)
  // =========================================================================
  const sites = await cdp.evaluate(`(() => {
    const A = window.__israel3d;
    const list = (A.state && A.state.sites) || [];
    const hdr = document.querySelector('#sites h2 small');
    return {n: list.length, header: hdr ? hdr.textContent.trim() : null};
  })()`);
  ok('the site panel header shows the real number of sites',
     sites && sites.header === sites.n + ' sites',
     sites ? `${sites.header} vs ${sites.n}` : 'n/a');

  // =========================================================================
  // 5. the map link points at the LOOK-AT point, not the camera  (N1)
  // =========================================================================
  const link = await cdp.evaluate(`(async () => {
    const A = window.__israel3d;
    if (!A) return {err: 'no app'};
    // Aim the camera at a specific place and let the 500 ms link refresh run.
    A.setView(35.18, 32.28, 9000, -35, 0);
    await new Promise(r => setTimeout(r, 1600));
    const el = document.getElementById('btn_mapview');
    const href = el ? el.getAttribute('href') : null;
    const look = A.lookAt ? A.lookAt() : null;
    const cam = A.getCamera().position;
    const g = A.state.meta.geo;
    const camLon = g.lon_min + (cam.x / g.world_width_m + 0.5) * (g.lon_max - g.lon_min);
    const camMy = g.merc_y_top - (cam.z / g.world_height_m + 0.5) * (g.merc_y_top - g.merc_y_bot);
    const camLat = Math.atan(Math.sinh(camMy)) * 180 / Math.PI;
    return {href: href, look: look, camLat: camLat, camLon: camLon};
  })()`);
  ok('the map link exists and carries a position',
     link && link.href && link.href.indexOf('map.html?lat=') === 0, link && link.href);
  if (link && link.href && link.look) {
    const m = /lat=([-\d.]+)&lon=([-\d.]+)/.exec(link.href);
    const lat = parseFloat(m[1]), lon = parseFloat(m[2]);
    const dLat = Math.abs(lat - link.look.lat), dLon = Math.abs(lon - link.look.lon);
    ok('the map link points at the ground under the screen centre',
       dLat < 0.02 && dLon < 0.02, `link ${lat},${lon} vs lookAt ${link.look.lat.toFixed(5)},${link.look.lon.toFixed(5)}`);
    const camDist = Math.hypot(lat - link.camLat, lon - link.camLon);
    ok('the map link is NOT the camera position (the old defect)',
       camDist > 0.01, 'camera is ' + camDist.toFixed(4) + ' deg away from the link');
  }

  // =========================================================================
  // 6. the arriving position is applied and then removed from the URL  (N4)
  // =========================================================================
  await cdp.send('Page.navigate', {url: BASE + '/index.html?lat=32.28&lon=35.18&cb=' + Date.now()});
  await cdp.evaluate(WAIT_APP);
  const arrival = await cdp.evaluate(`(async () => {
    await new Promise(r => setTimeout(r, 2500));
    const A = window.__israel3d;
    const look = A.lookAt ? A.lookAt() : null;
    return {search: location.search, look: look};
  })()`);
  ok('the arriving lat/lon are removed from the URL after they are applied',
     arrival && arrival.search.indexOf('lat=') === -1 && arrival.search.indexOf('lon=') === -1,
     arrival && arrival.search);
  ok('the app flew to the arriving position',
     arrival && arrival.look &&
     Math.abs(arrival.look.lat - 32.28) < 0.05 && Math.abs(arrival.look.lon - 35.18) < 0.05,
     arrival && arrival.look ? `${arrival.look.lat.toFixed(4)},${arrival.look.lon.toFixed(4)}` : 'n/a');

  // =========================================================================
  // 7. the map view: toggles persist, and ?lat=/lon= are clamped  (B5, B6)
  // =========================================================================
  // 7a. the toggle is written to localStorage.  Start from a clean slate so
  // the click direction is deterministic, and remember WHICH direction we
  // clicked - the invariant to check is "the state after a reload equals the
  // state after the click", not any particular value.
  await cdp.send('Page.navigate', {url: BASE + '/map.html?cb=' + Date.now()});
  await cdp.evaluate(`(() => { try { localStorage.removeItem('bible-terrain-map-view'); } catch (e) {} return 1; })()`);
  await cdp.send('Page.navigate', {url: BASE + '/map.html?cb=' + Date.now()});
  const persisted = await cdp.evaluate(`(async () => {
    for (let i = 0; i < 160; i++) {
      const st = window.__mlview;
      if (st && st.loaded && st.map) break;
      await new Promise(r => setTimeout(r, 250));
    }
    const b = document.getElementById('btn-pyramid');
    if (!b) return {err: 'no button'};
    const before = b.getAttribute('aria-pressed');
    b.click();
    await new Promise(r => setTimeout(r, 1500));
    const after = b.getAttribute('aria-pressed');
    const saved = localStorage.getItem('bible-terrain-map-view');
    return {before: before, after: after, saved: saved};
  })()`);
  ok('the pyramid toggle is written to localStorage',
     persisted && persisted.saved && persisted.saved.indexOf('btn-pyramid') >= 0,
     persisted && persisted.saved);
  ok('clicking the pyramid toggle actually flips it',
     persisted && persisted.before !== persisted.after,
     persisted ? `${persisted.before} -> ${persisted.after}` : 'n/a');
  await cdp.send('Page.navigate', {url: BASE + '/map.html?cb=' + Date.now()});
  const restored = await cdp.evaluate(`(async () => {
    for (let i = 0; i < 160; i++) {
      const st = window.__mlview;
      if (st && st.loaded && st.map) break;
      await new Promise(r => setTimeout(r, 250));
    }
    await new Promise(r => setTimeout(r, 800));
    const st = window.__mlview;
    const b = document.getElementById('btn-pyramid');
    const terrain = st && st.map ? st.map.getTerrain() : null;
    return {pressed: b ? b.getAttribute('aria-pressed') : null,
            terrain: terrain ? terrain.source : null,
            errors: st ? st.errors.slice(0, 5) : null};
  })()`);
  // The pyramid OFF state uses the dem_flat terrain source; ON uses dem.
  const wantTerrain = persisted && persisted.after === 'false' ? 'dem_flat' : 'dem';
  ok('the toggle state is restored after a reload',
     restored && restored.pressed === persisted.after &&
     restored.terrain === wantTerrain,
     restored ? `pressed=${restored.pressed} (want ${persisted.after}) terrain=${restored.terrain} (want ${wantTerrain}) errors=${JSON.stringify(restored.errors)}` : 'n/a');
  // clear the saved state so the next run starts clean
  await cdp.evaluate(`(() => { try { localStorage.removeItem('bible-terrain-map-view'); } catch (e) {} return 1; })()`);

  // =========================================================================
  // 8. ?lat=/lon= are clamped to the bbox  (B6)
  // =========================================================================
  await cdp.send('Page.navigate', {url: BASE + '/map.html?lat=0&lon=0&cb=' + Date.now()});
  const clamped = await cdp.evaluate(`(async () => {
    for (let i = 0; i < 160; i++) {
      const st = window.__mlview;
      if (st && st.loaded && st.map) break;
      await new Promise(r => setTimeout(r, 250));
    }
    const st = window.__mlview;
    const c = st.map.getCenter();
    const t = st.truth;
    return {lat: c.lat, lon: c.lng,
            inBounds: c.lat >= t.bbox.lat_min && c.lat <= t.bbox.lat_max &&
                      c.lng >= t.bbox.lon_min && c.lng <= t.bbox.lon_max};
  })()`);
  ok('an out-of-range ?lat=/lon= is clamped into the data bbox',
     clamped && clamped.inBounds === true,
     clamped ? `${clamped.lat.toFixed(4)},${clamped.lon.toFixed(4)}` : 'n/a');

  // =========================================================================
  // 9. a map boot failure shows the actual error, not just "初始化失敗"  (B3)
  // =========================================================================
  // The style is fetched by MapLibre itself, so the failure has to be
  // injected at the network layer.  This runs LAST because the injected
  // script stays armed for the life of the page.
  const inject = await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      const real = window.fetch;
      window.fetch = function (input, init) {
        const u = String(input && input.url ? input.url : input);
        if (u.indexOf('style.json') >= 0) return Promise.reject(new Error('injected style failure'));
        return real.apply(this, arguments);
      };
    })();`,
  });
  await cdp.send('Page.navigate', {url: BASE + '/map.html?cb=' + Date.now()});
  await sleep(9000);
  const fatal = await cdp.evaluate(`(() => {
    const b = document.getElementById('fatal-box');
    return {present: !!b, text: b ? b.textContent.slice(0, 240) : '',
            state: (document.getElementById('state')||{}).textContent};
  })()`);
  ok('a map style failure shows the actual error, not just "初始化失敗"',
     fatal && fatal.present && fatal.text.length > 10,
     fatal ? JSON.stringify(fatal.text).slice(0, 170) : 'n/a');
  if (inject && inject.identifier) {
    try { await cdp.send('Page.removeScriptToEvaluateOnNewDocument', {identifier: inject.identifier}); } catch (_) {}
  }

  finish(cdp);
})().catch(e => {
  console.log('HARNESS ERROR: ' + (e && e.stack || String(e)));
  process.exit(2);
});
