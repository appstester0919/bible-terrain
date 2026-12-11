// probe_pyramid_delta.js - MEASURE what the 金字塔 (pyramid) toggle changes on screen.
//
// WHY THIS FILE EXISTS
// --------------------
// The user switched the pyramid button on the deployed map and reported that
// "only the number along the very bottom edge of the map changed a little".
// That report is not a proof that the toggle is broken and not a proof that it
// works: the scale readout along the bottom edge ALWAYS changes, because the
// terrain source changed (MapLibre recomputes meters-per-pixel from the DEM).
// The question that needs a measured answer is:
//     does the RENDERED TERRAIN actually change, and by how much - at which zoom?
//
// So this probe does what a human eye cannot do reliably: it screenshots the
// page with the toggle OFF, screenshots it with the toggle ON, decodes both
// PNGs in Node, and counts the pixels that differ.  It repeats that for every
// zoom in PYRAMID_PROBE_ZOOM, because "the toggle works" and "the toggle
// works WHERE YOU ARE LOOKING" are two different claims.
//
// WHY SCREENSHOTS AND NOT gl.readPixels
// -------------------------------------
// MapLibre draws into a WebGL canvas without preserveDrawingBuffer, so a
// readPixels() issued after the frame was composited returns an empty buffer.
// Page.captureScreenshot() captures the composited page, which is what the
// user actually sees.  The two PNGs are decoded in Node (tools/verify/png_diff.js)
// so no image library is needed and no megabyte-sized expression is sent back
// through Runtime.evaluate.
//
// Usage:
//   node tools/verify/probe_pyramid_delta.js
// Env:
//   PAGE_URL            base url of the server (default http://127.0.0.1:8765/)
//   ISRAEL3D_CDP_PORT   dedicated Chrome port (default 9339)
//   PYRAMID_PROBE_ZOOM  comma separated zooms (default 10,11,11.4,12,12.5)
//
// It prints RESULT_JSON:{...} and never writes into the repo.
'use strict';

const fs = require('fs');
const path = require('path');
const {openPage, artifactDir} = require('./harness_lib');
const {diffPNG} = require('./png_diff');

const CDP_PORT = Number(process.env.ISRAEL3D_CDP_PORT || 9339);
const BASE = (process.env.PAGE_URL || 'http://127.0.0.1:8765/').replace(/\/$/, '');
const URL = BASE + '/map.html';
const ZOOMS = (process.env.PYRAMID_PROBE_ZOOM || '10,11,11.4,12,12.5')
  .split(',').map(s => Number(s.trim())).filter(n => !Number.isNaN(n));
// Minimum render change that proves the toggle did something.
//
// Measured with this probe (Hermon, bearing 0, pitch 45):
//   z10    0.82% of pixels differ   <- the z10 pyramid tiles are BYTE-IDENTICAL
//                                       to the flat sheet (md5 verified), so at
//                                       z10 there is no new data to show and
//                                       the ONLY meaningful assertion is that
//                                       the source swapped.
//   z11   24.28%
//   z11.4 59.18%   <- the map's default zoom
//   z12   70.94%
//   z12.5 74.08%
//
// So: at z10 the bar is deliberately low (any change proves the render
// responded), and from z11 up the bar is 20%, which every measured zoom
// clears with a wide margin and which still fails loudly if the toggle
// silently stops swapping the source.
const MIN_PCT_BY_ZOOM = {10: 0.3};
const MIN_PCT_DEFAULT = 20;
const MIN_PCT_OVERRIDE = process.env.PYRAMID_PROBE_MIN_PCT;
function minPctFor(zoom) {
  if (MIN_PCT_OVERRIDE !== undefined && MIN_PCT_OVERRIDE !== '') return Number(MIN_PCT_OVERRIDE);
  return MIN_PCT_BY_ZOOM[zoom] !== undefined ? MIN_PCT_BY_ZOOM[zoom] : MIN_PCT_DEFAULT;
}
const SCRATCH = artifactDir();

const checks = [];
function ok(name, cond, detail) {
  checks.push({name, pass: !!cond, detail: detail === undefined ? '' : String(detail)});
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail !== undefined ? '  -> ' + detail : ''}`);
}
function finish(cdp) {
  const pass = checks.filter(c => c.pass).length;
  const fail = checks.length - pass;
  console.log(`RESULT_JSON:${JSON.stringify({pass, fail, checks})}`);
  if (cdp) cdp.close();
  process.exit(fail === 0 ? 0 : 1);
}

async function shot(cdp, file) {
  const r = await cdp.send('Page.captureScreenshot', {format: 'png'});
  const p = path.join(SCRATCH, file);
  fs.writeFileSync(p, Buffer.from(r.data, 'base64'));
  return p;  // path to the PNG on disk
}

async function settle(cdp, ms) {
  await cdp.evaluate(`(async () => { await new Promise(r => setTimeout(r, ${ms})); return true; })()`);
}

(async () => {
  const cdp = await openPage(CDP_PORT);
  await cdp.send('Page.navigate', {url: URL});

  const boot = await cdp.evaluate(`(async () => {
    let st = window.__mlview;
    for (let i = 0; i < 60 && !st; i++) { await new Promise(r => setTimeout(r, 250)); st = window.__mlview; }
    if (!st) return {fatal: 'window.__mlview missing'};
    const t0 = Date.now();
    while (Date.now() - t0 < 90000) {
      if (st.loaded && st.map) break;
      await new Promise(r => setTimeout(r, 250));
    }
    return {loaded: !!st.loaded, hasMap: !!st.map, errors: st.errors.slice(0, 8)};
  })()`);
  ok('map.js booted', boot && boot.hasMap === true, JSON.stringify(boot && boot.errors));
  if (!boot || !boot.hasMap) finish(cdp);

  const rows = [];
  for (const zoom of ZOOMS) {
    // Hermon, fixed bearing/pitch: both frames must be the same frame.
    await cdp.evaluate(`(async () => {
      const st = window.__mlview;
      st.map.jumpTo({center: [35.1800, 32.2809], zoom: ${zoom}, bearing: 0, pitch: 45});
      await new Promise(r => setTimeout(r, 1500));
      return true;
    })()`);

    // OFF frame. The button is the real control - click it, do not poke the
    // map API, so the measurement is the delta the USER gets.
    await cdp.evaluate(`(async () => {
      const btn = document.querySelector('#btn-pyramid');
      if (btn.getAttribute('aria-pressed') === 'true') btn.click();
      await new Promise(r => setTimeout(r, 9000));
      return true;
    })()`);
    const offState = await cdp.evaluate(`(async () => {
      const st = window.__mlview;
      const el = document.querySelector('.maplibregl-ctrl-scale, #scale');
      return {terrain: st.map.getTerrain() ? st.map.getTerrain().source : null,
              pressed: document.querySelector('#btn-pyramid').getAttribute('aria-pressed'),
              zoom: st.map.getZoom(),
              scale: el ? el.textContent.trim() : null};
    })()`);
    const offPng = await shot(cdp, `pyramid_off_z${zoom}.png`);

    // ON frame.
    await cdp.evaluate(`(async () => {
      document.querySelector('#btn-pyramid').click();
      await new Promise(r => setTimeout(r, 10000));
      return true;
    })()`);
    const onState = await cdp.evaluate(`(async () => {
      const st = window.__mlview;
      const el = document.querySelector('.maplibregl-ctrl-scale, #scale');
      return {terrain: st.map.getTerrain() ? st.map.getTerrain().source : null,
              pressed: document.querySelector('#btn-pyramid').getAttribute('aria-pressed'),
              zoom: st.map.getZoom(),
              scale: el ? el.textContent.trim() : null};
    })()`);
    const onPng = await shot(cdp, `pyramid_on_z${zoom}.png`);

    const d = diffPNG(offPng, onPng);
    const row = {zoom, offTerrain: offState.terrain, onTerrain: onState.terrain,
                offScale: offState.scale, onScale: onState.scale,
                pctDiff: +d.pctDiff.toFixed(2), meanDiff: +d.meanDiff.toFixed(2),
                maxDiff: d.maxDiff, diffPx: d.diffPx, totalPx: d.totalPx};
    rows.push(row);
    console.log(`MEASURE z=${zoom}: terrain ${offState.terrain} -> ${onState.terrain}, ` +
                `scale "${offState.scale}" -> "${onState.scale}", ` +
                `pixels differing ${d.diffPx}/${d.totalPx} (${d.pctDiff.toFixed(2)}%), ` +
                `mean |diff| ${d.meanDiff.toFixed(2)}, max ${d.maxDiff}`);

    ok(`z${zoom}: the button swaps the terrain source`,
       offState.terrain !== onState.terrain, `${offState.terrain} -> ${onState.terrain}`);
    const minPct = minPctFor(zoom);
    ok(`z${zoom}: the pyramid toggle changes the rendered terrain`,
       d.pctDiff >= minPct && d.meanDiff >= 0.5,
       `${d.pctDiff.toFixed(2)}% of pixels differ, mean |diff| ${d.meanDiff.toFixed(2)} (threshold ${minPct}%)`);
  }

  console.log('MEASURE_TABLE:' + JSON.stringify(rows));
  finish(cdp);
})().catch(e => { console.error('PROBE_ERROR: ' + e.stack); process.exit(3); });
