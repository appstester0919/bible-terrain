// verify_maplibre_view.js — regression suite for the MapLibre GL JS map-view.
//
// Proves, in a REAL headless browser, that:
//   1. the vendored library + its module worker load from repo-relative .js paths;
//   2. the generated style loads with terrain (color-relief + hillshade);
//   3. MapLibre actually requests the EXISTING data/tiles/{x}_{y}.png tiles at z10
//      and every request succeeds — no re-encoding of the DEM happened;
//   4. map.queryTerrainElevation() agrees with an independent terrarium decode of
//      the same tile pixels (cross-check against data/maplibre/truth.json);
//   5. vector site/river layers are loaded and globe projection is switchable.
//
// Dedicated Chrome: port 9337, profile /tmp/chrome-israel3d-maplibre.
// Never touches port 9222 (user's Chrome) or 9333 (another agent's).
// All artifacts under the scratch dir - never an acceptance path.
//
// Output: PASS/FAIL per check + RESULT_JSON:{"pass":N,"fail":M,"checks":[...]}
const fs = require('fs');
const path = require('path');
const {openPage, artifactDir} = require('./harness_lib');

const CDP_PORT = Number(process.env.ISRAEL3D_CDP_PORT || 9337);
const BASE = (process.env.PAGE_URL || 'http://127.0.0.1:8765/').replace(/\/$/, '');
const URL = BASE + '/map.html';
const SCRATCH = artifactDir();
const OUT = path.join(SCRATCH, 'maplibre_' + Date.now() + '_results.json');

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

(async () => {
  const cdp = await openPage(CDP_PORT);
  await cdp.send('Page.navigate', {url: URL});

  // --- boot -----------------------------------------------------------------
  const boot = await cdp.evaluate(`(async () => {
    let st = window.__mlview;
    for (let i = 0; i < 40 && !st; i++) { await new Promise(r => setTimeout(r, 250)); st = window.__mlview; }
    if (!st) return {fatal: 'window.__mlview missing (map.js did not run)'};
    const t0 = Date.now();
    while (Date.now() - t0 < 60000) {
      if (st.loaded && st.map) break;
      await new Promise(r => setTimeout(r, 250));
    }
    return {loaded: !!st.loaded, hasMap: !!st.map,
            errors: st.errors.slice(0, 8), truth: st.truth || null};
  })()`);

  ok('map.js booted', boot && boot.hasMap === true, JSON.stringify(boot && boot.errors));
  if (!boot || !boot.hasMap) finish(cdp);
  ok('style load event fired', boot.loaded === true);
  ok('no page errors during boot', boot.errors.length === 0, JSON.stringify(boot.errors));

  // --- style / sources / tiles / elevation ---------------------------------
  const core = await cdp.evaluate(`(async () => {
    const map = window.map, st = window.__mlview;
    const style = map.getStyle();
    const layers = (style.layers || []).map(l => l.id);
    const src = style.sources || {};

    // substring match avoids any escaping ambiguity inside the CDP expression
    const tiles = performance.getEntriesByType('resource')
      .filter(e => e.name.includes('/data/tiles/') && e.name.endsWith('.png'))
      .map(e => ({file: e.name.split('/').pop(), status: e.responseStatus}));

    const terrain = map.getTerrain ? map.getTerrain() : null;
    const h = st.truth.hermon;
    map.setCenter([h.lon, h.lat]);
    await new Promise(r => setTimeout(r, 2500));
    let elevRaw = null;
    try { elevRaw = map.queryTerrainElevation([h.lon, h.lat]); }
    catch (e) { st.errors.push('elev: ' + e.message); }
    const ex = (terrain && terrain.exaggeration) || 1;

    const base = new URL(document.baseURI);
    const absUrl = (u) => new URL(u, base).href;   // style URLs resolve against the page
    return {
      layers,
      siteDataIsInline: typeof src.sites.data !== 'string',
      riverDataIsInline: typeof src.rivers.data !== 'string',
      sourceTypes: Object.fromEntries(Object.entries(src).map(([k, v]) => [k, v.type])),
      tiles,
      terrainSource: terrain ? terrain.source : null,
      exaggeration: terrain ? terrain.exaggeration : null,
      elevRaw, exaggerationApplied: ex,
      truth: st.truth,
      // querySourceFeatures() only returns features inside the tiles that are
      // currently loaded, so it is not a source total.  Assert the source
      // CONTENT by fetching the generated geojson the style itself references.
      // data may be inline GeoJSON or a URL; count features either way.
      siteCount: typeof src.sites.data === 'string'
        ? (await (await fetch(absUrl(src.sites.data))).json()).features.length
        : src.sites.data.features.length,
      riverCount: typeof src.rivers.data === 'string'
        ? (await (await fetch(absUrl(src.rivers.data))).json()).features.length
        : src.rivers.data.features.length,
      visibleSites: map.querySourceFeatures('sites').length,
      projection: (map.getProjection ? map.getProjection() : {}).type,
      errors: st.errors.slice(0, 8),
    };
  })()`);

  const truth = core.truth;
  ok('style has color-relief layer', core.layers.includes('relief'), core.layers.join(','));
  ok('style has hillshade layer', core.layers.includes('hillshade'));
  ok('dem source is raster-dem', core.sourceTypes.dem === 'raster-dem', JSON.stringify(core.sourceTypes));
  ok('sites + rivers geojson sources present',
     core.sourceTypes.sites === 'geojson' && core.sourceTypes.rivers === 'geojson');

  ok('MapLibre requested the existing terrarium tiles',
     core.tiles.length > 0, core.tiles.slice(0, 6).map(t => t.file).join(','));
  ok('every DEM tile request returned 200',
     core.tiles.length > 0 && core.tiles.every(t => t.status === 200),
     core.tiles.map(t => `${t.file}:${t.status}`).join(','));

  const expectedTile = `${truth.hermon.tile_x}_${truth.hermon.tile_y}.png`;
  ok('Mount Hermon z10 tile is in the requested set',
     core.tiles.some(t => t.file === expectedTile), `expected ${expectedTile}`);

  ok('terrain enabled from the same dem source',
     core.terrainSource === 'dem' && core.exaggeration === truth.terrain_exaggeration,
     `${core.terrainSource} / exaggeration ${core.exaggeration}`);

  const elevTrue = (typeof core.elevRaw === 'number') ? core.elevRaw / core.exaggerationApplied : null;
  ok('queryTerrainElevation() agrees with the terrarium DEM',
     elevTrue !== null && Math.abs(elevTrue - truth.dem_max_m) < 120,
     `map ${elevTrue === null ? 'n/a' : elevTrue.toFixed(1)} m vs DEM max ${truth.dem_max_m} m`);

  ok('all site features present in the generated geojson',
     core.siteCount === truth.site_count, `${core.siteCount}/${truth.site_count}`);
  ok('all river features present in the generated geojson',
     core.riverCount === truth.river_feature_count, `${core.riverCount}/${truth.river_feature_count}`);
  ok('site layer is rendering into the loaded tiles',
     core.visibleSites > 0, `visible ${core.visibleSites}`);

  // --- globe projection -----------------------------------------------------
  const globe = await cdp.evaluate(`(async () => {
    const st = window.__mlview; const before = st.errors.length;
    try {
      window.map.setProjection({type: 'globe'});
      await new Promise(r => setTimeout(r, 3000));
      const t = (window.map.getProjection() || {}).type;
      window.map.setProjection({type: 'mercator'});
      await new Promise(r => setTimeout(r, 1200));
      return {type: t, newErrors: st.errors.slice(before).slice(0, 4)};
    } catch (e) { return {type: null, newErrors: [e.message]}; }
  })()`);
  ok('globe projection switch works without error',
     globe.type === 'globe' && globe.newErrors.length === 0,
     `${globe.type} ${JSON.stringify(globe.newErrors)}`);

  const finalErrors = await cdp.evaluate('window.__mlview.errors.slice(0, 10)');
  ok('no runtime errors accumulated', finalErrors.length === 0, JSON.stringify(finalErrors));

  try { fs.writeFileSync(OUT, JSON.stringify({core, globe}, null, 1)); } catch (_) {}
  console.log('diagnostics:', OUT);
  finish(cdp);
})().catch((e) => {
  console.log('HARNESS ERROR:', e && e.stack || String(e));
  process.exit(2);
});
