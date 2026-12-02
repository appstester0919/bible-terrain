// verify_maplibre_view.js - regression suite for the MapLibre GL JS map-view.
//
// Proves, in a REAL headless browser, that:
//   1. the vendored library + its module worker load from repo-relative .js paths;
//   2. the generated style loads with a DEM terrain + a draped colour-relief
//      surface (color-relief is the only surface painter in MapLibre v6 that
//      follows the terrain mesh - fill/line/raster do NOT);
//   3. MapLibre requests BOTH data/tiles/{x}_{y}.png (terrain geometry, the
//      existing terrarium DEM - not re-encoded) AND data/maplibre/demc/{x}_{y}.png
//      (the derived colour DEM), and every request succeeds;
//   4. map.queryTerrainElevation() agrees with an independent terrarium decode
//      of the same tile pixels (cross-check against data/maplibre/truth.json);
//   5. the derived colour DEM really carries the repo's water mask as a
//      sentinel elevation, pixel-exactly, with every land pixel untouched;
//   6. the colour ramp is anchored to real elevations (not the DEM minimum);
//   7. rivers are a metric, elevation-aware circle chain with a valid
//      top-level zoom expression;
//   8. the map refuses to zoom below z10 (the DEM only exists at z10).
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

  const truth = boot.truth;

  // --- style / sources / tiles / elevation ---------------------------------
  // A handful of real pyramid tiles per level, read from disk, so the
  // browser can prove the colour DEM is byte-identical on land.
  const PYR_TILES = (() => {
    const out = {};
    for (const lv of ['11', '12']) {
      const dir = path.join(__dirname, '..', '..', 'data', 'tiles_pyramid', lv);
      try {
        const names = fs.readdirSync(dir).filter(f => f.endsWith('.png')).sort();
        // spread the sample across the level instead of taking the first few
        const step = Math.max(1, Math.floor(names.length / 4));
        out[lv] = names.filter((_, i) => i % step === 0).slice(0, 4);
      } catch (e) { out[lv] = []; }
    }
    return out;
  })();

  const core = await cdp.evaluate(`(async () => {
    const map = window.map, st = window.__mlview;
    const PYR_TILES = ${JSON.stringify(PYR_TILES)};
    const style = map.getStyle();
    const layers = (style.layers || []).map(l => l.id);
    const src = style.sources || {};

    const res = performance.getEntriesByType('resource');
    const demTiles = res.filter(e => e.name.includes('/data/tiles/') && e.name.endsWith('.png'))
      .map(e => ({file: e.name.split('/').pop(), status: e.responseStatus}));
    const demcTiles = res.filter(e => e.name.includes('/data/maplibre/demc/') && e.name.endsWith('.png'))
      .map(e => ({file: e.name.split('/').pop(), status: e.responseStatus}));
    // The REAL DEM pyramid: data/tiles_pyramid/{z}/{x}_{y}.png.  These are the
    // requests that prove the map is no longer magnifying a single z10 sheet.
    const pyrTiles = res.filter(e => e.name.includes('/data/tiles_pyramid/') && e.name.endsWith('.png'))
      .map(e => ({url: e.name.split('/').slice(-3).join('/'), status: e.responseStatus}));
    const pyrLevels = {};
    for (const t of pyrTiles) {
      const lv = (t.url.split('/')[1] || '?');
      pyrLevels[lv] = pyrLevels[lv] || {n: 0, bad: 0};
      pyrLevels[lv].n++;
      if (t.status !== 200) pyrLevels[lv].bad++;
    }
    const pyrDemc = res.filter(e => e.name.includes('/data/maplibre/demc_pyramid/') && e.name.endsWith('.png'))
      .map(e => ({url: e.name.split('/').slice(-3).join('/'), status: e.responseStatus}));
    const pyrDemcLevels = {};
    for (const t of pyrDemc) {
      const lv = (t.url.split('/')[1] || '?');
      pyrDemcLevels[lv] = pyrDemcLevels[lv] || {n: 0, bad: 0};
      pyrDemcLevels[lv].n++;
      if (t.status !== 200) pyrDemcLevels[lv].bad++;
    }

    const terrain = map.getTerrain ? map.getTerrain() : null;
    const h = st.truth.hermon;
    map.setCenter([h.lon, h.lat]);
    await new Promise(r => setTimeout(r, 2500));
    let elevRaw = null;
    try { elevRaw = map.queryTerrainElevation([h.lon, h.lat]); }
    catch (e) { st.errors.push('elev: ' + e.message); }
    const ex = (terrain && terrain.exaggeration) || 1;

    //     // Decode the real DEM, the derived colour DEM and the repo's water mask
    // through real <img> + canvas elements (same trick as map.js) and compare
    // them PIXEL BY PIXEL.  This is the mechanical proof that the colour DEM
    // carries the water mask and nothing else.
    const loadCanvas = async (url) => {
      const img = new Image();
      await new Promise((res, rej) => {
        img.onload = res; img.onerror = () => rej(new Error('load failed ' + url));
        img.decoding = 'sync'; img.src = url;
      });
      const cv = document.createElement('canvas');
      cv.width = img.naturalWidth; cv.height = img.naturalHeight;
      const ctx = cv.getContext('2d', {willReadFrequently: true});
      ctx.drawImage(img, 0, 0);
      return {w: cv.width, h: cv.height, data: ctx.getImageData(0, 0, cv.width, cv.height).data};
    };
    const decodeElev = (d, i) => (d[i] * 256 + d[i + 1] + d[i + 2] / 256) - 32768;

    const tilesT = st.truth.tiles;
    const gx0 = (612 - tilesT.x0) * 256, gy0 = (417 - tilesT.y0) * 256;
    const waterTile = {x: 612, y: 417};   // Dead Sea
    const landTile = {x: 613, y: 415};    // dry Negev
    let tileCmp = null;
    const pyrCmp = [];
    try {
      const wm = await loadCanvas('data/water.png');
      const demW = await loadCanvas('data/tiles/' + waterTile.x + '_' + waterTile.y + '.png');
      const demcW = await loadCanvas('data/maplibre/demc/' + waterTile.x + '_' + waterTile.y + '.png');
      const demL = await loadCanvas('data/tiles/' + landTile.x + '_' + landTile.y + '.png');
      const demcL = await loadCanvas('data/maplibre/demc/' + landTile.x + '_' + landTile.y + '.png');
      let maskWater = 0, sentinelPx = 0, landIdentical = 0, landChanged = 0;
      for (let j = 0; j < 256; j++) {
        for (let i = 0; i < 256; i++) {
          const wi = ((gy0 + j) * wm.w + (gx0 + i)) * 4;
          const isWater = wm.data[wi] > 60;
          const di = (j * demW.w + i) * 4;
          const ci = (j * demcW.w + i) * 4;
          if (isWater) {
            maskWater++;
            if (Math.abs(decodeElev(demcW.data, ci) - st.truth.demc_sentinel_m) < 1.5) sentinelPx++;
          } else {
            if (demW.data[di] === demcW.data[ci] && demW.data[di + 1] === demcW.data[ci + 1] &&
                demW.data[di + 2] === demcW.data[ci + 2]) landIdentical++;
            else landChanged++;
          }
        }
      }
      let landTileIdentical = 0;
      const landTileTotal = demL.w * demL.h;
      for (let k = 0; k < landTileTotal; k++) {
        const di = k * 4;
        if (demL.data[di] === demcL.data[di] && demL.data[di + 1] === demcL.data[di + 1] &&
            demL.data[di + 2] === demcL.data[di + 2]) landTileIdentical++;
      }
      tileCmp = {waterTile, landTile, maskWater, sentinelPx, landIdentical, landChanged,
                 landTileIdentical, landTileTotal,
                 demWaterElev: decodeElev(demW.data, 0)};

      // The pyramid levels: every LAND pixel must be byte-identical to the
      // real DEM tile and every changed pixel must be exactly the water
      // sentinel.  This is the mechanical proof that the higher-resolution
      // colour DEM is the SAME data as the higher-resolution DEM.
      for (const lv of Object.keys(PYR_TILES)) {
        let changed = 0, nonSentinel = 0, tiles = 0, sentinelHits = 0;
        try {
          for (const nm of PYR_TILES[lv]) {
            const a = await loadCanvas('data/tiles_pyramid/' + lv + '/' + nm);
            const b = await loadCanvas('data/maplibre/demc_pyramid/' + lv + '/' + nm);
            tiles++;
            for (let k = 0; k < a.w * a.h; k++) {
              const i = k * 4;
              if (a.data[i] === b.data[i] && a.data[i + 1] === b.data[i + 1] &&
                  a.data[i + 2] === b.data[i + 2]) continue;
              changed++;
              const e = decodeElev(b.data, i);
              if (Math.abs(e - st.truth.demc_sentinel_m) < 1.5) sentinelHits++;
              else nonSentinel++;
            }
          }
        } catch (e) { st.errors.push('pyr cmp z' + lv + ': ' + e.message); }
        pyrCmp.push({level: lv, changed, nonSentinel, tiles, sentinelHits});
      }
    } catch (e) { st.errors.push('tile compare: ' + e.message); }

const reliefLayer = (style.layers || []).find(l => l.id === 'relief');
    const riverLayer = (style.layers || []).find(l => l.id === 'rivers');

    return {
      layers,
      layerTypes: Object.fromEntries((style.layers || []).map(l => [l.id, l.type])),
      layerSources: Object.fromEntries((style.layers || []).map(l => [l.id, l.source || null])),
      layerOrder: (style.layers || []).map(l => l.id),
      sourceTypes: Object.fromEntries(Object.entries(src).map(([k, v]) => [k, v.type])),
      demTiles, demcTiles, pyrDemcTiles: pyrDemc, pyrTiles, pyrLevels, pyrDemcLevels, pyrCmp,
      sourceDefs: (() => {
        const o = {};
        for (const [k, v] of Object.entries(src)) {
          o[k] = {type: v.type, tiles: v.tiles || null, minzoom: v.minzoom, maxzoom: v.maxzoom,
                  encoding: v.encoding || null};
        }
        return o;
      })(),
      terrainSource: terrain ? terrain.source : null,
      exaggeration: terrain ? terrain.exaggeration : null,
      elevRaw, exaggerationApplied: ex,
      minZoom: map.getMinZoom ? map.getMinZoom() : null,
      truth: st.truth,
      reliefOpacity: reliefLayer && reliefLayer.paint ? reliefLayer.paint['color-relief-opacity'] : null,
      hillshadeMethod: (() => {
        const h = (style.layers || []).find(l => l.id === 'hillshade');
        return h && h.paint ? (h.paint['hillshade-method'] || null) : null;
      })(),
      hillshadeExaggeration: (() => {
        const h = (style.layers || []).find(l => l.id === 'hillshade');
        return h && h.paint ? (h.paint['hillshade-exaggeration'] || null) : null;
      })(),
      reliefStops: (() => {
        const e = reliefLayer && reliefLayer.paint ? reliefLayer.paint['color-relief-color'] : null;
        return Array.isArray(e) ? e.filter(v => typeof v === 'number') : [];
      })(),
      riverRadiusExpr: riverLayer && riverLayer.paint ? riverLayer.paint['circle-radius'] : null,
      riverPointCount: await (async () => {
        const s = src.riverpts;
        if (!s) return 0;
        if (typeof s.data === 'string') {
          const j = await (await fetch(new URL(s.data, document.baseURI).href)).json();
          return j.features.length;
        }
        return s.data.features.length;
      })(),
      siteCount: await (async () => {
        const s = src.sites;
        if (!s) return 0;
        if (typeof s.data === 'string') {
          const j = await (await fetch(new URL(s.data, document.baseURI).href)).json();
          return j.features.length;
        }
        return s.data.features.length;
      })(),
      visibleSites: map.querySourceFeatures('sites').length,
      tileCmp,
      projection: (map.getProjection ? map.getProjection() : {}).type,
      errors: st.errors.slice(0, 8),
    };
  })()`);

  const t = core.truth || truth;

  // --- style structure ------------------------------------------------------
  ok('style has a color-relief layer', core.layers.includes('relief'), core.layers.join(','));
  ok('style has a hillshade layer', core.layers.includes('hillshade'));
  ok('relief layer is color-relief type', core.layerTypes.relief === 'color-relief', core.layerTypes.relief);
  ok('relief layer is painted from the derived colour DEM',
     core.layerSources.relief === 'demc', String(core.layerSources.relief));
  ok('hillshade layer is painted from the real DEM',
     core.layerSources.hillshade === 'dem', String(core.layerSources.hillshade));
  // The hillshade must be drawn ON TOP of the colour relief: with it
  // underneath the relief hides the shading and the terrain reads flat
  // (measured local contrast 1.36 under vs 2.23 on top).
  ok('hillshade is drawn ON TOP of the colour relief',
     core.layerOrder.indexOf('hillshade') > core.layerOrder.indexOf('relief'),
     core.layerOrder.join('>'));
  ok('the colour relief is fully opaque under the shading layer',
     typeof core.reliefOpacity === 'number' && core.reliefOpacity === 1,
     String(core.reliefOpacity));
  ok('the hillshade uses a directional sun (not the flat multidirectional default)',
     core.hillshadeMethod && core.hillshadeMethod !== 'multidirectional',
     String(core.hillshadeMethod));
  ok('the hillshade exaggeration is strong enough to model real relief',
     typeof core.hillshadeExaggeration === 'number' && core.hillshadeExaggeration >= 0.5,
     String(core.hillshadeExaggeration));

  ok('dem source is raster-dem', core.sourceTypes.dem === 'raster-dem', JSON.stringify(core.sourceTypes));
  ok('demc (colour DEM) source is raster-dem', core.sourceTypes.demc === 'raster-dem', JSON.stringify(core.sourceTypes));
  ok('sites + riverpts geojson sources present',
     core.sourceTypes.sites === 'geojson' && core.sourceTypes.riverpts === 'geojson',
     JSON.stringify(core.sourceTypes));

  // --- tiles ----------------------------------------------------------------
  ok('MapLibre requested the existing terrarium DEM tiles',
     core.demTiles.length > 0, core.demTiles.slice(0, 6).map(x => x.file).join(','));
  ok('every DEM tile request returned 200',
     core.demTiles.length > 0 && core.demTiles.every(x => x.status === 200),
     core.demTiles.map(x => `${x.file}:${x.status}`).join(','));
  // The colour DEM the map actually paints from is now the PYRAMID colour
  // DEM (data/maplibre/demc_pyramid/{z}/...), because that is what the demc
  // source points at.  The flat data/maplibre/demc/ tiles are only used by
  // the "pyramid off" control, so they are not expected to be loaded while
  // the pyramid is on.
  const pyrDemcAll = core.pyrDemcTiles || [];
  ok('MapLibre requested the derived colour-DEM tiles',
     pyrDemcAll.length > 0, pyrDemcAll.slice(0, 6).map(x => x.url).join(','));
  ok('every colour-DEM tile request returned 200',
     pyrDemcAll.length > 0 && pyrDemcAll.every(x => x.status === 200),
     pyrDemcAll.map(x => `${x.url}:${x.status}`).join(','));

  const expectedTile = `${t.hermon.tile_x}_${t.hermon.tile_y}.png`;
  ok('Mount Hermon z10 tile is in the requested set',
     core.demTiles.some(x => x.file === expectedTile), `expected ${expectedTile}`);

  // --- terrain --------------------------------------------------------------
  ok('terrain enabled from the real dem source',
     core.terrainSource === 'dem' && core.exaggeration === t.terrain_exaggeration,
     `${core.terrainSource} / exaggeration ${core.exaggeration}`);
  const elevTrue = (typeof core.elevRaw === 'number') ? core.elevRaw / core.exaggerationApplied : null;
  ok('queryTerrainElevation() agrees with the terrarium DEM',
     elevTrue !== null && Math.abs(elevTrue - t.dem_max_m) < 120,
     `map ${elevTrue === null ? 'n/a' : elevTrue.toFixed(1)} m vs DEM max ${t.dem_max_m} m`);

  // --- the map must not zoom below the only DEM zoom level ------------------
  ok('map minimum zoom is z10 (the DEM only exists at z10)',
     core.minZoom === t.z, `minZoom ${core.minZoom} vs DEM zoom ${t.z}`);

  // --- the derived colour DEM really carries the water mask ------------------
  const sentinel = t.demc_sentinel_m;
  const tc = core.tileCmp || {};
  ok('the colour DEM was decoded for comparison', !!tc && tc.maskWater > 0,
     tc ? `tile ${tc.waterTile.x}_${tc.waterTile.y}, ${tc.maskWater} water px in the mask` : 'no sample');
  ok('every water pixel of the mask carries the sentinel elevation in the colour DEM',
     tc.maskWater > 0 && tc.sentinelPx === tc.maskWater,
     `${tc.sentinelPx}/${tc.maskWater} px`);
  ok('every land pixel of the water tile is byte-identical to the real DEM',
     tc.landChanged === 0 && tc.landIdentical > 0,
     `${tc.landIdentical} identical, ${tc.landChanged} changed`);
  ok('a fully dry tile is byte-identical to the real DEM',
     tc.landTileIdentical === tc.landTileTotal,
     `${tc.landTileIdentical}/${tc.landTileTotal} px`);

  // --- the colour ramp ------------------------------------------------------
  const stops = core.reliefStops || [];
  ok('the ramp starts with the water sentinel (so water is a sharp step, not a blend)',
     stops.length >= 4 && Math.abs(stops[0] - (sentinel - 1)) < 0.5,
     `first stop ${stops[0]} m vs ${sentinel - 1} m`);
  ok('the ramp reaches the DEM maximum at the top',
     stops.length >= 4 && Math.abs(stops[stops.length - 1] - t.dem_max_m) < 1,
     `top stop ${stops[stops.length - 1]} m vs DEM max ${t.dem_max_m} m`);
  ok('the ramp is monotonically increasing',
     stops.every((v, i) => i === 0 || v > stops[i - 1]), stops.join(','));

  // --- rivers ---------------------------------------------------------------
  const expr = core.riverRadiusExpr;
  ok('rivers use a circle layer (the only line-like primitive that samples terrain elevation)',
     core.layerTypes.rivers === 'circle', core.layerTypes.rivers);
  ok('river radius is a top-level zoom expression (MapLibre requirement)',
     Array.isArray(expr) && expr[0] === 'interpolate' && Array.isArray(expr[2]) && expr[2][0] === 'zoom',
     JSON.stringify(expr).slice(0, 160));
  ok('river radius is derived from the stored metric radius',
     JSON.stringify(expr).includes('"r10"'), JSON.stringify(expr).slice(0, 160));
  ok('every river point carries the metric radius property',
     core.riverPointCount === t.river_point_count,
     `${core.riverPointCount}/${t.river_point_count}`);

  // --- sites ----------------------------------------------------------------
  ok('all site features present in the generated geojson',
     core.siteCount === t.site_count, `${core.siteCount}/${t.site_count}`);
  ok('site layer is rendering into the loaded tiles',
     core.visibleSites > 0, `visible ${core.visibleSites}`);

  // --- the real DEM pyramid -------------------------------------------------
  const sd = core.sourceDefs || {};
  ok('dem source maxzoom covers the pyramid (z12)',
     sd.dem && sd.dem.maxzoom >= 12, JSON.stringify(sd.dem));
  ok('dem source uses a {z} tile template',
     !!(sd.dem && Array.isArray(sd.dem.tiles) && sd.dem.tiles.some(t => t.includes('{z}'))),
     JSON.stringify(sd.dem && sd.dem.tiles));
  ok('demc (colour DEM) source also uses the {z} pyramid template',
     !!(sd.demc && Array.isArray(sd.demc.tiles) && sd.demc.tiles.some(t => t.includes('{z}'))),
     JSON.stringify(sd.demc && sd.demc.tiles));
  ok('the flat z10 control source is still present (for on/off comparison)',
     !!(sd.dem_flat && sd.dem_flat.maxzoom === 10) && !!(sd.demc_flat && sd.demc_flat.maxzoom === 10),
     JSON.stringify([sd.dem_flat, sd.demc_flat]));

  const lv = t.pyramid_levels || {};
  ok('pyramid levels z10/z11/z12 are recorded in truth.json',
     !!lv['10'] && !!lv['11'] && !!lv['12'], JSON.stringify(Object.keys(lv)));
  ok('z11 has a full tile set (209 tiles)', lv['11'] && lv['11'].tiles === 209,
     lv['11'] ? String(lv['11'].tiles) : 'missing');
  ok('z12 has a full tile set (777 tiles)', lv['12'] && lv['12'].tiles === 777,
     lv['12'] ? String(lv['12'].tiles) : 'missing');
  ok('z11 really is finer than z10 (about 76 m/px vs 129 m/px here)',
     lv['11'] && lv['10'] && lv['11'].meters_per_pixel < lv['10'].meters_per_pixel * 0.75,
     lv['11'] ? `${lv['11'].meters_per_pixel} vs ${lv['10'].meters_per_pixel}` : 'missing');
  ok('z12 really is finer than z11',
     lv['12'] && lv['11'] && lv['12'].meters_per_pixel < lv['11'].meters_per_pixel * 0.75,
     lv['12'] ? `${lv['12'].meters_per_pixel} vs ${lv['11'].meters_per_pixel}` : 'missing');

  // MapLibre must have ACTUALLY requested the higher levels, otherwise the
  // pyramid is on disk but the map is still magnifying the z10 sheet.
  ok('MapLibre requested z11 pyramid DEM tiles',
     !!(core.pyrLevels && core.pyrLevels['11'] && core.pyrLevels['11'].n > 0),
     JSON.stringify(core.pyrLevels));
  ok('every requested z11 pyramid DEM tile returned 200',
     !!(core.pyrLevels && core.pyrLevels['11']) && core.pyrLevels['11'].bad === 0,
     JSON.stringify(core.pyrLevels && core.pyrLevels['11']));
  ok('MapLibre requested z12 pyramid DEM tiles',
     !!(core.pyrLevels && core.pyrLevels['12'] && core.pyrLevels['12'].n > 0),
     JSON.stringify(core.pyrLevels));
  ok('every requested z12 pyramid DEM tile returned 200',
     !!(core.pyrLevels && core.pyrLevels['12']) && core.pyrLevels['12'].bad === 0,
     JSON.stringify(core.pyrLevels && core.pyrLevels['12']));
  ok('MapLibre requested the pyramid colour DEM too',
     !!(core.pyrDemcLevels && Object.keys(core.pyrDemcLevels).some(k => k !== '10' && core.pyrDemcLevels[k].n > 0)),
     JSON.stringify(core.pyrDemcLevels));

  for (const c of (core.pyrCmp || [])) {
    ok(`z${c.level} colour DEM land pixels are byte-identical to the z${c.level} DEM`,
       c.tiles > 0 && c.nonSentinel === 0,
       `${c.tiles} tiles, ${c.changed} changed px, ${c.nonSentinel} not the sentinel`);
  }

  // --- the on/off comparison control ----------------------------------------
  const ctl = await cdp.evaluate(`(async () => {
    const st = window.__mlview; const before = st.errors.length;
    const btn = document.getElementById('btn-pyramid');
    if (!btn) return {found: false};
    const readTerr = () => { const t = window.map.getTerrain(); return t ? t.source : null; };
    const readVis = (id) => {
      const l = window.map.getLayoutProperty(id, 'visibility');
      return l === undefined ? 'visible' : l;
    };
    const state = () => ({terrain: readTerr(),
                          relief: readVis('relief'), hillshade: readVis('hillshade'),
                          reliefFlat: readVis('relief_flat'), hillshadeFlat: readVis('hillshade_flat')});
    const on = state();
    btn.click();
    await new Promise(r => setTimeout(r, 2500));
    const off = state();
    btn.click();
    await new Promise(r => setTimeout(r, 2500));
    const back = state();
    return {found: true, on, off, back, label: btn.textContent,
            newErrors: st.errors.slice(before).slice(0, 4)};
  })()`);
  ok('the pyramid on/off control exists', ctl.found === true);
  ok('the control starts on the real pyramid',
     ctl.on && ctl.on.terrain === 'dem' && ctl.on.relief === 'visible' && ctl.on.reliefFlat === 'none',
     JSON.stringify(ctl.on));
  ok('switching the control off switches terrain AND painting to the flat z10 DEM',
     ctl.off && ctl.off.terrain === 'dem_flat' && ctl.off.relief === 'none' &&
     ctl.off.reliefFlat === 'visible' && ctl.off.hillshadeFlat === 'visible',
     JSON.stringify(ctl.off));
  ok('switching the control back on restores the pyramid',
     ctl.back && ctl.back.terrain === 'dem' && ctl.back.relief === 'visible' &&
     ctl.back.reliefFlat === 'none',
     JSON.stringify(ctl.back));
  ok('the on/off control raises no runtime errors',
     ctl.newErrors && ctl.newErrors.length === 0, JSON.stringify(ctl.newErrors));

  // --- the two-way link to the 3D flight app --------------------------------
  const link = await cdp.evaluate(`(async () => {
    const st = window.__mlview;
    const before = st.errors.length;
    const a = document.getElementById('link-3d');
    if (!a) return {found: false};
    window.map.jumpTo({center: [35.18, 32.28], zoom: 11.6, pitch: 0, bearing: 0});
    await new Promise(r => setTimeout(r, 2500));
    const href = a.getAttribute('href');
    const q = new URL(href, document.baseURI);
    return {found: true, href: href,
            lat: parseFloat(q.searchParams.get('lat')),
            lon: parseFloat(q.searchParams.get('lon')),
            newErrors: st.errors.slice(before).slice(0, 4)};
  })()`);
  ok('the map view has a link back to the 3D flight app', link.found === true);
  ok('the back link carries the current map position',
     isFinite(link.lat) && isFinite(link.lon) &&
     Math.abs(link.lat - 32.28) < 0.02 && Math.abs(link.lon - 35.18) < 0.02,
     link.href);
  ok('the back link raises no runtime errors',
     link.newErrors && link.newErrors.length === 0, JSON.stringify(link.newErrors));

  // --- globe projection -----------------------------------------------------
  const globe = await cdp.evaluate(`(async () => {
    const st = window.__mlview; const before = st.errors.length;
    try {
      window.map.setProjection({type: 'globe'});
      await new Promise(r => setTimeout(r, 3000));
      const p = (window.map.getProjection() || {}).type;
      window.map.setProjection({type: 'mercator'});
      await new Promise(r => setTimeout(r, 1200));
      return {type: p, newErrors: st.errors.slice(before).slice(0, 4)};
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
