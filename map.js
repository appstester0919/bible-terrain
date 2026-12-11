// BibleTerrain3D — MapLibre GL JS map-view (parallel to the Three.js flight app).
//
// Everything here is derived from the artifacts that `tools/israel3d_build.sh`
// generates under data/maplibre/.  The DEM tiles themselves are reused in place:
// data/tiles/{x}_{y}.png are z10 terrarium PNGs, which MapLibre decodes natively.

// Bare specifiers in import() are resolved relative to the *importing module*,
// not the page - so they must be './'-prefixed to mean "relative to this file".
const LIB = 'vendor/maplibre/maplibre-gl.js';
const WORKER = 'vendor/maplibre/maplibre-gl-worker.js';
const STYLE_URL = 'data/maplibre/style.json';
const TRUTH_URL = 'data/maplibre/truth.json';

export const state = {errors: [], loaded: false, idleCount: 0, tileRequests: []};
window.__mlview = state;

window.addEventListener('error', (e) => {
  state.errors.push('onerror: ' + String(e && e.message || e));
});

// The vendored library is served as .js so every host (GitHub Pages included)
// sends a JavaScript MIME type for both the module and its module worker.
async function loadMapLibre() {
  // resolve against the PAGE so the same code works from repo root and a
  // GitHub Pages subpath; bare specifiers would resolve against map.js instead.
  const mod = await import(new URL(LIB, document.baseURI).href);
  const maplibregl = mod.default || mod;
  if (typeof maplibregl.setWorkerUrl === 'function') {
    maplibregl.setWorkerUrl(new URL(WORKER, document.baseURI).href);
  }
  return maplibregl;
}

// Independent cross-check: decode the terrarium PNG tile ourselves, through a
// real <img> + canvas (no hand-rolled PNG parser).  The tiles are opaque RGB so
// no premultiplication can corrupt the terrarium bytes.
async function decodeTileElevation(truth, lon, lat) {
  const z = truth.z, n = 2 ** z;
  const tx = Math.floor((lon + 180) / 360 * n);
  const latR = lat * Math.PI / 180;
  const ty = Math.floor((1 - Math.asinh(Math.tan(latR)) / Math.PI) / 2 * n);
  const url = `data/tiles/${tx}_${ty}.png`;

  const img = new Image();
  await new Promise((res, rej) => {
    img.onload = res;
    img.onerror = () => rej(new Error('tile load failed ' + url));
    img.decoding = 'sync';
    img.src = url;
  });
  const w = img.naturalWidth, h = img.naturalHeight;
  const cv = document.createElement('canvas');
  cv.width = w; cv.height = h;
  const ctx = cv.getContext('2d', {willReadFrequently: true});
  ctx.drawImage(img, 0, 0);
  const px = ctx.getImageData(0, 0, w, h).data;

  // The DEM tiles are cut from ONE global grid (truth.demc_grid_w x
  // truth.demc_grid_h) that spans the whole bbox, so a lon/lat must first be
  // converted into GLOBAL grid pixels and only then into the tile-local
  // pixel of the tile that carries it.  Doing the bbox fraction straight
  // against the 256 px tile image (the old code) read the wrong pixel and
  // reported 1591.8 m for the Hermon summit instead of ~2668 m.
  const gx = (lon - truth.bbox.lon_min) / (truth.bbox.lon_max - truth.bbox.lon_min) * truth.demc_grid_w;
  const gy = (truth.bbox.lat_max - lat) / (truth.bbox.lat_max - truth.bbox.lat_min) * truth.demc_grid_h;
  const lx = Math.min(w - 1, Math.max(0, Math.round(gx) % 256));
  const ly = Math.min(h - 1, Math.max(0, Math.round(gy) % 256));
  let sum = 0, cnt = 0;
  for (let dy = -3; dy <= 3; dy++) {
    for (let dx = -3; dx <= 3; dx++) {
      const pxi = Math.min(w - 1, Math.max(0, lx + dx));
      const pyi = Math.min(h - 1, Math.max(0, ly + dy));
      const i = (pyi * w + pxi) * 4;
      sum += (px[i] * 256 + px[i + 1] + px[i + 2] / 256) - 32768;
      cnt++;
    }
  }
  return {url, mean: sum / cnt, tile: `${tx}_${ty}`, width: w, height: h};
}

function setText(id, value) {
  const el = document.getElementById(id);
  if (el) el.textContent = value;
}

export async function boot() {
  const maplibregl = await loadMapLibre();
  const truth = await (await fetch(TRUTH_URL)).json();
  setText('hud-ref', `${truth.hermon.ref_elev_m} m`);

  const decoded = await decodeTileElevation(truth, truth.hermon.lon, truth.hermon.lat);
  setText('hud-truth', `${decoded.mean.toFixed(1)} m`);

  // The 3D flight app links here with ?lat=&lon= so the map opens on the
  // place you were just looking at.  Without the parameters the map opens
  // on Hermon, as before.
  const q = new URLSearchParams(location.search);
  const qLat = parseFloat(q.get('lat'));
  const qLon = parseFloat(q.get('lon'));
  const haveSpot = isFinite(qLat) && isFinite(qLon) &&
                   qLat > truth.bbox.lat_min - 0.2 && qLat < truth.bbox.lat_max + 0.2 &&
                   qLon > truth.bbox.lon_min - 0.2 && qLon < truth.bbox.lon_max + 0.2;
  // Clamp to the real bbox: maxBounds is bbox +-0.08, so an unclamped
  // coordinate would open the map there and then snap back a moment later.
  const clLat = Math.max(truth.bbox.lat_min, Math.min(truth.bbox.lat_max, qLat));
  const clLon = Math.max(truth.bbox.lon_min, Math.min(truth.bbox.lon_max, qLon));
  const startCenter = haveSpot ? [clLon, clLat] : [truth.hermon.lon, truth.hermon.lat];

  const map = new maplibregl.Map({
    container: 'map',
    style: STYLE_URL,
    center: startCenter,
    zoom: 11.4,
    maxZoom: 15,
    minZoom: 10,
    maxBounds: [truth.bbox.lon_min - 0.08, truth.bbox.lat_min - 0.08,
                truth.bbox.lon_max + 0.08, truth.bbox.lat_max + 0.08],
    attributionControl: false,
    pitch: 55,
  });
  window.map = map;
  window.maplibregl = maplibregl;
  state.truth = truth;

  map.on('error', (e) => {
    const msg = (e && e.error ? e.error.message : String(e)) || '';
    state.errors.push('maperror: ' + msg);
    // A missing tile leaves a hole in the terrain with no visible sign.  Count
    // them so the HUD can say so, instead of the user thinking the map is broken.
    if (/tile|404|Failed to load/i.test(msg)) {
      state.tileErrors = (state.tileErrors || 0) + 1;
      setText('state', `地圖已載入（${state.tileErrors} 張圖磚失敗）`);
    }
    // A STYLE that will not load is fatal, and it does NOT reject boot() -
    // MapLibre fetches the style itself, so the promise resolves normally and
    // the user would stare at an empty canvas with no explanation.  Show the
    // real message instead.
    if (/style/i.test(msg) && !state.styleFailed) {
      state.styleFailed = true;
      setText('state', '初始化失敗');
      showFatal('載入失敗（地圖樣式未能載入）', msg);
    }
  });
  map.on('load', () => {
    state.loaded = true;
    setText('state', '地圖已載入');
    // Now that the style exists, apply the toggle state saved from a previous
    // visit (the pyramid/terrain/projection switches).
    for (const fn of restoreQueue) {
      try { fn(); } catch (e) { state.errors.push('restore: ' + (e && e.message || e)); }
    }
    restoreQueue.length = 0;
    refreshElevation();
  });
  map.on('idle', () => { state.idleCount = (state.idleCount || 0) + 1; });

  // Keep the "back to the 3D flight view" link pointing at the place the map
  // is currently showing, so the round trip never loses the view.
  function refreshBackLink() {
    const el = document.getElementById('link-3d');
    if (!el) return;
    const c = map.getCenter();
    el.href = 'index.html?lat=' + c.lat.toFixed(5) + '&lon=' + c.lng.toFixed(5);
  }
  map.on('moveend', refreshBackLink);
  map.on('load', refreshBackLink);

  // MapLibre's queryTerrainElevation() only answers for DEM tiles that are
  // actually loaded; everywhere else it returns 0, which is NOT an elevation.
  // So the HUD reports the map value only when the map really has a value and
  // falls back to the repo's own terrarium decode otherwise.
  function refreshElevation() {
    const c = map.getCenter();
    let elev = null;
    try { elev = map.queryTerrainElevation(c); } catch (err) { state.errors.push('queryTerrainElevation: ' + err.message); }
    const ex = map.getTerrain()?.exaggeration ?? 1;
    const mapRaw = (elev === null || elev === undefined || elev === 0) ? null : elev / ex;
    setText('hud-elev', mapRaw === null ? 'n/a（該點 DEM 未載入）' : `${mapRaw.toFixed(1)} m`);
    setText('hud-diff', mapRaw === null ? '—' : `${(mapRaw - decoded.mean).toFixed(1)} m`);
    state.lastElevation = elev;
    state.lastRawElevation = mapRaw;
  }
  window.refreshElevation = refreshElevation;

  map.on('move', refreshElevation);
  map.on('click', async (e) => {
    const q = map.queryRenderedFeatures(e.point, {layers: ['sites-circle']});
    if (q.length) {
      const p = q[0].properties;
      setText('hud-site', `${p.label || ''} ${p.en || ''}`.trim());
      map.setCenter(q[0].geometry.coordinates);
    }
    // Popup elevation: prefer MapLibre's own terrain query, but fall back to
    // the repo's terrarium decode when that tile is not loaded.
    let elevText;
    let qElev = null;
    try { qElev = map.queryTerrainElevation(e.lngLat); } catch (err) { qElev = null; }
    if (qElev) {
      elevText = `${(qElev / (map.getTerrain()?.exaggeration ?? 1)).toFixed(0)} m`;
    } else {
      const d = await decodeTileElevation(truth, e.lngLat.lng, e.lngLat.lat);
      elevText = `${d.mean.toFixed(0)} m`;
    }
    const dot = document.createElement('div');
    dot.style.cssText = 'width:10px;height:10px;border-radius:50%;background:#f4d06f;border:2px solid #10151c';
    const marker = new maplibregl.Marker({element: dot})
      .setLngLat(e.lngLat)
      .setPopup(new maplibregl.Popup({offset: 12}).setText(elevText))
      .addTo(map);
    refreshElevation();
  });

  map.addControl(new maplibregl.NavigationControl({showCompass: true}), 'top-right');
  map.addControl(new maplibregl.ScaleControl({maxWidth: 120, unit: 'metric'}), 'bottom-left');

  // --- controls -----------------------------------------------------------
  // Toggle state is remembered across reloads: a user who deliberately turned
  // the pyramid OFF (or the globe ON) expects that view to still be there.
  const LS_KEY = 'bible-terrain-map-view';
  function loadSaved() {
    try { return JSON.parse(localStorage.getItem(LS_KEY) || '{}') || {}; }
    catch (e) { return {}; }
  }
  function saveToggles(v) {
    try { localStorage.setItem(LS_KEY, JSON.stringify(v)); } catch (e) { /* private mode */ }
  }
  const saved = loadSaved();
  // Restoring a toggle calls setTerrain()/setLayoutProperty(), and MapLibre
  // throws if the style is not loaded yet — so the restore is QUEUED and run
  // after the 'load' event, not applied inline here.
  const restoreQueue = [];
  const toggle = (id, onToggle) => {
    const btn = document.getElementById(id);
    if (!btn) return;
    btn.addEventListener('click', () => {
      const next = btn.getAttribute('aria-pressed') !== 'true';
      btn.setAttribute('aria-pressed', String(next));
      onToggle(next, btn);
      const v = loadSaved();
      v[id] = next;
      saveToggles(v);
    });
    if (Object.prototype.hasOwnProperty.call(saved, id)) {
      const want = !!saved[id];
      if (btn.getAttribute('aria-pressed') !== String(want)) {
        btn.setAttribute('aria-pressed', String(want));
        restoreQueue.push(() => onToggle(want, btn));
      }
    }
  };

  toggle('btn-terrain', (on, btn) => {
    if (on) map.setTerrain({source: 'dem', exaggeration: truth.terrain_exaggeration});
    else map.setTerrain(null);
    btn.textContent = on ? `地形 exaggeration ${truth.terrain_exaggeration}` : '地形：關';
    refreshElevation();
  });
  // 金字塔 on/off: swap the whole terrain+relief+hillshade between the REAL
  // DEM pyramid (z11 = 76 m/px, z12 = 38 m/px) and the OLD flat z10 sheet
  // (152.87 m/px stretched over every zoom).  The flat side is the
  // "magnifying glass" behaviour that made most of the map look smooth.
  toggle('btn-pyramid', (on, btn) => {
    const terr = map.getTerrain();
    const exag = terr && terr.exaggeration ? terr.exaggeration : truth.terrain_exaggeration;
    if (on) {
      map.setTerrain({source: 'dem', exaggeration: exag});
      map.setLayoutProperty('relief', 'visibility', 'visible');
      map.setLayoutProperty('hillshade', 'visibility', 'visible');
      map.setLayoutProperty('relief_flat', 'visibility', 'none');
      map.setLayoutProperty('hillshade_flat', 'visibility', 'none');
    } else {
      map.setTerrain({source: 'dem_flat', exaggeration: exag});
      map.setLayoutProperty('relief', 'visibility', 'none');
      map.setLayoutProperty('hillshade', 'visibility', 'none');
      map.setLayoutProperty('relief_flat', 'visibility', 'visible');
      map.setLayoutProperty('hillshade_flat', 'visibility', 'visible');
    }
    btn.textContent = on ? '金字塔：開（真 z11/z12）' : '金字塔：關（只有 z10）';
    // The new terrain source is not loaded yet, so queryTerrainElevation()
    // would answer from the OLD tiles (or 0).  Re-read once the map is idle.
    map.once('idle', refreshElevation);
    refreshElevation();
  });

  toggle('btn-hillshade', (on) => {
    map.setLayoutProperty('hillshade', 'visibility', on ? 'visible' : 'none');
  });
  toggle('btn-relief', (on) => {
    map.setLayoutProperty('relief', 'visibility', on ? 'visible' : 'none');
  });
  // The globe projection in MapLibre v6 can draw a real atmosphere.  It is
  // only rendered in globe mode (measured: setSky() in mercator changed 0
  // pixels), so the sky and the sun are set when the globe is switched on and
  // cleared when it is switched off.
  const SKY = {
    'sky-color': '#5b93c9',
    'horizon-color': '#dfe9f2',
    'fog-color': '#c3d6e6',
    'horizon-fog-blend': 0.6,
    'sky-horizon-blend': 0.5,
    'atmosphere-blend': 0.6,
    'fog-ground-blend': 0.3,
  };
  const LIGHT = {
    anchor: 'viewport',
    position: [1.9, 205, 42],   // sun azimuth/altitude, NW like the hillshade
    color: '#fff3e0',
    intensity: 0.55,
  };
  toggle('btn-projection', (on, btn) => {
    map.setProjection({type: on ? 'globe' : 'mercator'});
    btn.textContent = on ? 'mercator 投影' : '地球投影';
    if (on) {
      map.setSky(SKY);
      map.setLight(LIGHT);
    } else {
      map.setSky({});
      map.setLight({});
    }
  });
  const reset = document.getElementById('btn-reset');
  if (reset) reset.addEventListener('click', () => {
    map.easeTo({center: [truth.hermon.lon, truth.hermon.lat], zoom: 11.4, pitch: 55, bearing: 0});
  });

  state.map = map;
  return map;
}

// A blank map with the words "初始化失敗" tells the user nothing about what
// went wrong, and the failure is usually a 404 or a CORS/MIME problem on one
// asset — exactly the things that need to be visible to be fixable.
function showFatal(title, detail) {
  const box = document.createElement('div');
  box.id = 'fatal-box';
  box.style.cssText = 'position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);' +
    'background:#2a1a1a;color:#ff9a9a;border:1px solid #6b3030;border-radius:10px;' +
    'padding:16px 18px;max-width:min(760px,88vw);max-height:70vh;overflow:auto;' +
    'font:12.5px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;z-index:999;white-space:pre-wrap';
  box.textContent = title + '\n\n' + detail;
  document.body.appendChild(box);
}

boot().catch((e) => {
  const detail = (e && e.stack) || String(e);
  state.errors.push('boot: ' + detail);
  setText('state', '初始化失敗');
  showFatal('載入失敗（地圖未能初始化）', detail);
});
