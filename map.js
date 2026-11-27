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

  const fx = Math.min(w - 1, Math.max(0, (lon - truth.bbox.lon_min) / (truth.bbox.lon_max - truth.bbox.lon_min) * w));
  const fy = Math.min(h - 1, Math.max(0, (truth.bbox.lat_max - lat) / (truth.bbox.lat_max - truth.bbox.lat_min) * h));
  let sum = 0, cnt = 0;
  for (let dy = -3; dy <= 3; dy++) {
    for (let dx = -3; dx <= 3; dx++) {
      const pxi = Math.min(w - 1, Math.max(0, Math.round(fx) + dx));
      const pyi = Math.min(h - 1, Math.max(0, Math.round(fy) + dy));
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

  const map = new maplibregl.Map({
    container: 'map',
    style: STYLE_URL,
    center: [truth.hermon.lon, truth.hermon.lat],
    zoom: 11.4,
    maxZoom: 15,
    minZoom: 8,
    maxBounds: [truth.bbox.lon_min - 0.6, truth.bbox.lat_min - 0.6,
                truth.bbox.lon_max + 0.6, truth.bbox.lat_max + 0.6],
    attributionControl: false,
    pitch: 55,
  });
  window.map = map;
  window.maplibregl = maplibregl;
  state.truth = truth;

  map.on('error', (e) => {
    state.errors.push('maperror: ' + (e && e.error ? e.error.message : String(e)));
  });
  map.on('load', () => {
    state.loaded = true;
    setText('state', '地圖已載入');
    refreshElevation();
  });
  map.on('idle', () => { state.idleCount = (state.idleCount || 0) + 1; });

  function refreshElevation() {
    const c = map.getCenter();
    let elev = null;
    try { elev = map.queryTerrainElevation(c); } catch (err) { state.errors.push('queryTerrainElevation: ' + err.message); }
    if (elev === null || elev === undefined) { setText('hud-elev', 'n/a'); return; }
    const raw = elev / (map.getTerrain()?.exaggeration ?? 1);
    setText('hud-elev', `${raw.toFixed(1)} m`);
    const diff = raw - decoded.mean;
    setText('hud-diff', `${diff.toFixed(1)} m`);
    state.lastElevation = elev;
    state.lastRawElevation = raw;
  }
  window.refreshElevation = refreshElevation;

  map.on('move', refreshElevation);
  map.on('click', (e) => {
    const q = map.queryRenderedFeatures(e.point, {layers: ['sites-circle']});
    if (q.length) {
      const p = q[0].properties;
      setText('hud-site', `${p.label || ''} ${p.en || ''}`.trim());
      map.setCenter(q[0].geometry.coordinates);
    }
    const elev = map.queryTerrainElevation(e.lngLat);
    new maplibregl.Marker({element: (() => {
      const d = document.createElement('div');
      d.style.cssText = 'width:10px;height:10px;border-radius:50%;background:#f4d06f;border:2px solid #10151c';
      return d;
    })()}).setLngLat(e.lngLat).addTo(map)
      .setPopup(new maplibregl.Popup({offset: 12})
        .setText(`${(elev / (map.getTerrain()?.exaggeration ?? 1)).toFixed(0)} m`));
    refreshElevation();
  });

  map.addControl(new maplibregl.NavigationControl({showCompass: true}), 'top-right');
  map.addControl(new maplibregl.ScaleControl({maxWidth: 120, unit: 'metric'}), 'bottom-left');

  // --- controls -----------------------------------------------------------
  const toggle = (id, onToggle) => {
    const btn = document.getElementById(id);
    if (!btn) return;
    btn.addEventListener('click', () => {
      const next = btn.getAttribute('aria-pressed') !== 'true';
      btn.setAttribute('aria-pressed', String(next));
      onToggle(next, btn);
    });
  };

  toggle('btn-terrain', (on, btn) => {
    if (on) map.setTerrain({source: 'dem', exaggeration: truth.terrain_exaggeration});
    else map.setTerrain(null);
    btn.textContent = on ? `地形 exaggeration ${truth.terrain_exaggeration}` : '地形：關';
    refreshElevation();
  });
  toggle('btn-hillshade', (on) => {
    map.setLayoutProperty('hillshade', 'visibility', on ? 'visible' : 'none');
  });
  toggle('btn-relief', (on) => {
    map.setLayoutProperty('relief', 'visibility', on ? 'visible' : 'none');
  });
  toggle('btn-projection', (on, btn) => {
    map.setProjection({type: on ? 'globe' : 'mercator'});
    btn.textContent = on ? 'mercator 投影' : '地球投影';
  });
  const reset = document.getElementById('btn-reset');
  if (reset) reset.addEventListener('click', () => {
    map.easeTo({center: [truth.hermon.lon, truth.hermon.lat], zoom: 11.4, pitch: 55, bearing: 0});
  });

  state.map = map;
  return map;
}

boot().catch((e) => {
  state.errors.push('boot: ' + (e && e.stack || String(e)));
  setText('state', '初始化失敗');
});
