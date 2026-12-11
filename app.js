// Israel 3D - real DEM terrain + free-flight camera + biblical site markers.
// No build step, no CDN: three.js is vendored under vendor/.
import * as THREE from './vendor/three.module.js';
import earcut from './vendor/earcut.module.js';

const ELEV_URL = 'data/elev.json';
// Terrain DEM. heightmap_water.png is the same DEM with the water bodies
// carved below their surface level, so the flat water plane meets the vector
// shoreline instead of intersecting a stepped DEM (which produced a staircase
// edge and stray blocks). Fall back to the raw DEM if it is missing.
const HMAP_URL = 'data/heightmap_water.png';
const HMAP_RAW_URL = 'data/heightmap.png';
const SITES_URL = 'data/sites.json';
const GEO_URL = 'data/geo.json';
const WATER_URL = 'data/water.png';
const WATER_META_URL = 'data/water_meta.json';
const RIVERS_URL = 'data/rivers.json';
const COAST_URL = 'data/coastline.json';
const HK_META_URL = 'data/hk_overlay_meta.json';
const HK_OVERLAY_URL = 'data/hk_overlay.png';
// The map frame is a Web-Mercator strip: a true ground distance d is drawn as
// d/cos(latitude) world-metres, i.e. everything on screen is stretched by
// 1/cos(lat). The Hong Kong overlay is placed with the SAME factor (divide by
// COS_IL) so that "one Hong Kong" on screen equals the real Hong Kong placed
// against the real distance between two biblical sites - and the scale bar is
// corrected by the same factor, so the two always agree.
// COS_IL is the cosine of the map's centre latitude, and it is what turns a
// screen distance into a true ground distance (the frame is Mercator, so
// ground = screen / cos(lat)). It used to be a literal, 32.09524 deg, which was
// the centre latitude of the OLD DEM window (lat 31.05..33.14). When the grid
// was extended north to include Mount Hermon the centre moved to 32.38864 deg,
// and a stale COS_IL would have silently skewed the scale bar and the Hong Kong
// overlay by ~0.4%. It is now derived from data/geo.json, which is derived
// from data/tiles/, so it can never drift away from the DEM again.
let COS_IL = Math.cos(32.09524 * Math.PI / 180);   // replaced by geo.json at load time
// water_vector.json holds the Natural Earth outlines. Their AREA is the
// published figure (Dead Sea ~850 km2 at -401 m, which includes the southern
// basin that SRTM fills at -398 m, so a DEM contour cannot draw it and comes
// out -15.6% small). The DEM-derived water_shore.json is kept for reference
// but is NOT used for the surface.
const WVEC_URL = 'data/water_vector.json';

// Terrain exaggeration. Real 1:1 over a 274 km strip makes relief invisible from
// the air, so heights are amplified for legibility while keeping metres honest.
// The ?exag= parameter is user-supplied (links get shared and truncated), so it
// must be VALIDATED, not just parsed.  `Number('')` is 0 (a flat world) and
// `Number('abc')` is NaN (a scene full of NaN positions -> a black screen),
// and `?? 3` does not protect against either because it only fires when the
// parameter is absent.
const VERT_EXAG = (() => {
  const raw = new URLSearchParams(location.search).get('exag');
  const v = parseFloat(raw);
  return (isFinite(v) && v > 0 && v <= 20) ? v : 3;
})();
const CLEARANCE = 50;          // never fly below terrain + 50 m
// Mobile GPUs cannot afford the full 640x896 terrain (574k vertices) plus a
// flat-shaded material, so the mesh is reduced on touch devices.
const MOBILE = (typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches) || innerWidth < 820;
// Terrain mesh resolution. This is a DECIMATION FACTOR of the DEM grid, not an
// absolute vertex count: the old build hardcoded 640x896 because the grid was
// 1280x1792 (half in each axis). The grid is now 1280x2304, so hardcoding 640x896
// would have covered only 39% of the map's height and left the northern third
// of the terrain flat. The factor is applied to whatever the loaded DEM is.
const MESH_DECIM = MOBILE ? 0.30 : 0.50;           // 0.30 -> ~384x691, 0.50 -> 640x1152

const state = {
  meta: null, sites: [], elev: null,
  mesh: null, sea: null, markers: [], labels: [], labelLayer: null,
  terrainMin: -Infinity,
  flyingTo: null,
  hkOverlay: null, hkMeta: null,
  view2d: { cx: 0, cz: 0, zoom: 1 },
  touch: { fwd: 0, side: 0, up: 0, boost: false },
};

// ---------------------------------------------------------------- elevation IO
async function loadElevJson() {
  const meta = await (await fetch(ELEV_URL)).json();
  // geo.json is the authoritative pixel<->world mapping (Mercator-correct).
  // If it is missing, fall back to the legacy linear-latitude mapping so the
  // app still runs (slightly misaligned) instead of failing to boot.
  try {
    meta.geo = await (await fetch(GEO_URL)).json();
    // COS_IL is the cosine of the map's centre latitude: it converts a screen
    // distance to a true ground distance (the frame is Mercator, so
    // ground = screen / cos(lat)). It is derived from geo.json so the scale bar
    // and the Hong Kong overlay always agree with the DEM that is being drawn.
    if (typeof meta.geo.centre_lat === 'number') {
      COS_IL = Math.cos(meta.geo.centre_lat * Math.PI / 180);
    }
  } catch (err) {
    console.error('geo.json missing, falling back to legacy mapping:', err);
    const b = meta.bbox;
    const mpp = meta.meters_per_pixel_x;
    meta.geo = {
      lon_min: b.lon_min, lon_max: b.lon_max,
      merc_y_top: Math.log(Math.tan(b.lat_max*Math.PI/180) + 1/Math.cos(b.lat_max*Math.PI/180)),
      merc_y_bot: Math.log(Math.tan(b.lat_min*Math.PI/180) + 1/Math.cos(b.lat_min*Math.PI/180)),
      world_width_m: meta.world_metres.width, world_height_m: meta.world_metres.height,
      fallback: true,
    };
  }
  const cv = document.createElement('canvas');
  cv.width = meta.image.width; cv.height = meta.image.height;
  let bmp;
  try {
    bmp = await createImageBitmap(await (await fetch(HMAP_URL)).blob());
  } catch (err) {
    console.error('carved heightmap missing, using raw DEM:', err);
    bmp = await createImageBitmap(await (await fetch(HMAP_RAW_URL)).blob());
  }
  const ctx = cv.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(bmp, 0, 0);
  const d = ctx.getImageData(0, 0, cv.width, cv.height).data;
  const W = cv.width, H = cv.height;
  const elev = new Float32Array(W * H);
  for (let i = 0, p = 0; i < W * H; i++, p += 4) {
    const v = (d[p] * 256 + d[p + 1]) / 65535;          // 16-bit normalised value
    elev[i] = meta.min + v * (meta.max - meta.min);      // metres
  }
  return { meta, elev, W, H };
}

// ------------------------------------------------------------- geo <-> world
// World units are metres. X = east, Z = south (so -Z is north), Y = up.
//
// IMPORTANT: the DEM grid is a Web-Mercator tile grid. Longitude is linear in
// pixel column, but latitude is NOT linear in pixel row (Mercator stretches
// toward the poles). Mapping latitude linearly onto Z (the old behaviour)
// shifted every site pin and the whole water body away from the terrain -
// visible as the Jordan Valley drifting sideways.
//
// geo.json carries the authoritative grid: lon_min/lon_max (pixel column
// edges) and lat_top/lat_bottom (pixel row edges) plus the mercator values
// used for the row mapping.
function mercY(latDeg) {
  const lr = latDeg * Math.PI / 180;
  return Math.log(Math.tan(lr) + 1 / Math.cos(lr));
}

function geoToWorld(meta, lat, lon) {
  const g = meta.geo;
  const x = ((lon - g.lon_min) / (g.lon_max - g.lon_min) - 0.5) * g.world_width_m;
  const my = mercY(lat);
  const f = (g.merc_y_top - my) / (g.merc_y_top - g.merc_y_bot);
  const z = (f - 0.5) * g.world_height_m;
  return { x, z };
}
function worldToGeo(meta, x, z) {
  const g = meta.geo;
  const lon = g.lon_min + (x / g.world_width_m + 0.5) * (g.lon_max - g.lon_min);
  const my = g.merc_y_top - (z / g.world_height_m + 0.5) * (g.merc_y_top - g.merc_y_bot);
  const lat = Math.atan(Math.sinh(my)) * 180 / Math.PI;
  return { lat, lon };
}
// bilinear sample of the full-resolution elevation grid at a world position
function elevAt(meta, elev, W, H, x, z) {
  const g = meta.geo;
  const fx = (x / g.world_width_m + 0.5) * (W - 1);
  const fz = (z / g.world_height_m + 0.5) * (H - 1);
  const x0 = Math.max(0, Math.min(W - 2, Math.floor(fx)));
  const z0 = Math.max(0, Math.min(H - 2, Math.floor(fz)));
  const tx = fx - x0, tz = fz - z0;
  const a = elev[z0 * W + x0], b2 = elev[z0 * W + x0 + 1];
  const c = elev[(z0 + 1) * W + x0], d = elev[(z0 + 1) * W + x0 + 1];
  return (a * (1 - tx) + b2 * tx) * (1 - tz) + (c * (1 - tx) + d * tx) * tz;
}

// hypsometric ramp: deep green lowland -> tan -> brown -> white above 1200 m
const RAMP = [
  [-450, [0.10, 0.26, 0.18]],
  [   0, [0.20, 0.45, 0.24]],
  [ 200, [0.45, 0.55, 0.26]],
  [ 450, [0.72, 0.63, 0.38]],
  [ 800, [0.55, 0.40, 0.24]],
  [1200, [0.44, 0.29, 0.19]],
  [1700, [0.72, 0.70, 0.68]],
  [2300, [0.98, 0.99, 1.00]],
];
function hypso(e) {
  if (e <= RAMP[0][0]) return RAMP[0][1];
  for (let i = 1; i < RAMP.length; i++) {
    if (e <= RAMP[i][0]) {
      const [e0, c0] = RAMP[i - 1], [e1, c1] = RAMP[i];
      const t = (e - e0) / (e1 - e0);
      return [c0[0] + (c1[0] - c0[0]) * t, c0[1] + (c1[1] - c0[1]) * t, c0[2] + (c1[2] - c0[2]) * t];
    }
  }
  return RAMP[RAMP.length - 1][1];
}

// ---------------------------------------------------------------- water bodies
// Water is NOT derived from the DEM alone: the Dead Sea's true surface is
// -401 m and the Sea of Galilee -209 m, and a DEM flood fill cannot know that
// (the basin floor ramps up to ~0 m at the shore, so a naive "highest pixel
// in the region" rule collapses both lakes to sea level and floods the whole
// Jordan Rift Valley).
// Instead we load a pre-computed water-surface raster:
//   R,G = 16-bit normalised surface elevation, A = 255 where there is water.
// data/water_meta.json records the authoritative levels per basin.
async function loadWaterRaster() {
  const meta = await (await fetch(WATER_META_URL)).json();
  const bmp = await createImageBitmap(await (await fetch(WATER_URL)).blob());
  const cv = document.createElement('canvas');
  cv.width = bmp.width; cv.height = bmp.height;
  const ctx = cv.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(bmp, 0, 0);
  const d = ctx.getImageData(0, 0, cv.width, cv.height).data;
  const W = cv.width, H = cv.height;
  const level = new Float32Array(W * H);
  const mask = new Uint8Array(W * H);
  for (let i = 0, p = 0; i < W * H; i++, p += 4) {
    if (d[p + 3] < 128) continue;                    // not water
    const v = (d[p] * 256 + d[p + 1]) / 65535;
    level[i] = meta.min + v * (meta.max - meta.min); // metres
    mask[i] = 1;
  }
  return { level, mask, W, H, meta };
}

// Build the water SURFACE from the vector outlines (data/water_vector.json),
// triangulated with earcut. Building it from the raster instead gives a
// staircase shoreline at 153 m/px and stray inland cells; the vector outline
// is the real boundary and gives a clean edge at any zoom.
//
// Each body sits at its own authoritative level (Dead Sea -401 m, Sea of
// Galilee -209 m, Mediterranean 0 m), scaled by the same vertical exaggeration
// as the terrain so the shore meets the ground.
async function buildWaterVectorMesh(meta) {
  let doc;
  try {
    doc = await (await fetch(WVEC_URL)).json();
  } catch (err) {
    console.error('water_vector.json missing, keeping raster surface:', err);
    return null;
  }
  const bodies = doc.bodies || [];
  if (!bodies.length) return null;

  const group = new THREE.Group();
  group.name = 'waterVector';
  const report = [];

  for (const body of bodies) {
    const level = body.level_m;
    const y = level * VERT_EXAG;
    const positions = [];
    for (const part of body.parts) {
      // earcut works in 2D. Project lon/lat to world x/z and triangulate there.
      const ring = part.ring.map(p => {
        const w = geoToWorld(meta, p[1], p[0]);
        return [w.x, w.z];
      });
      const holeRings = (part.holes || []).map(h => h.map(p => {
        const w = geoToWorld(meta, p[1], p[0]);
        return [w.x, w.z];
      }));
      const flat = [];
      const holeIdx = [];
      for (const p of ring) { flat.push(p[0], p[1]); }
      for (const hr of holeRings) {
        holeIdx.push(flat.length / 2);
        for (const p of hr) { flat.push(p[0], p[1]); }
      }
      const tris = earcut(flat, holeIdx, 2);
      for (let i = 0; i < tris.length; i += 3) {
        for (let k = 0; k < 3; k++) {
          const idx = tris[i + k];
          positions.push(flat[idx * 2], y, flat[idx * 2 + 1]);
        }
      }
      report.push({ body: body.name, part: part.name, ringPts: ring.length, tris: tris.length / 3 });
    }
    if (!positions.length) continue;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geo.computeVertexNormals();
    const mat = new THREE.MeshStandardMaterial({
      color: 0x1c5f9e, transparent: true, opacity: 0.80, roughness: 0.15,
      metalness: 0.25, side: THREE.DoubleSide,
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.name = 'water:' + body.name;
    mesh.renderOrder = 1;
    group.add(mesh);
  }
  scene.add(group);
  state.waterVector = group;
  state.waterVectorReport = report;
  return group;
}

// Build one mesh holding every water body, each at its own surface level.
function buildWaterMesh(water, meta) {
  const { level, mask, W, H } = water;
  const TW = Math.floor(W / 2), TH = Math.floor(H / 2);
  const vlev = new Float32Array(TW * TH).fill(NaN);
  const put = (gx, gy, lvl) => {
    if (gx < 0 || gy < 0 || gx >= TW || gy >= TH) return;
    const k = gy * TW + gx;
    if (Number.isNaN(vlev[k]) || lvl > vlev[k]) vlev[k] = lvl;
  };
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      if (!mask[y * W + x]) continue;
      const lvl = level[y * W + x];
      const gx = x >> 1, gy = y >> 1;
      // NOTE: no 4-neighbour dilation here. Dilating the mask painted water one
      // cell beyond the true shoreline, which is what produced the stray blue
      // rectangles floating inland of the Dead Sea shore. The vector outline
      // (water_vector.json) now defines the surface; this raster is only a
      // per-pixel LEVEL lookup.
      put(gx, gy, lvl);
    }
  }

  const positions = [];
  const wx = meta.geo.world_width_m, wz = meta.geo.world_height_m;
  const px2x = (gx) => ((gx / (TW - 1)) - 0.5) * wx;
  const px2z = (gy) => ((gy / (TH - 1)) - 0.5) * wz;

  for (let gy = 0; gy < TH - 1; gy++) {
    for (let gx = 0; gx < TW - 1; gx++) {
      const a = vlev[gy * TW + gx], b = vlev[gy * TW + gx + 1];
      const c = vlev[(gy + 1) * TW + gx], d = vlev[(gy + 1) * TW + gx + 1];
      let lvl = -Infinity;
      for (const v of [a, b, c, d]) if (Number.isFinite(v) && v > lvl) lvl = v;
      if (!Number.isFinite(lvl)) continue;   // no water in this cell
      const y = lvl * VERT_EXAG;
      const x0 = px2x(gx), x1 = px2x(gx + 1);
      const z0 = px2z(gy), z1 = px2z(gy + 1);
      positions.push(x0, y, z0, x1, y, z0, x1, y, z1);
      positions.push(x0, y, z0, x1, y, z1, x0, y, z1);
    }
  }
  if (!positions.length) return null;

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.computeVertexNormals();
  const mat = new THREE.MeshStandardMaterial({
    color: 0x1c5f9e, transparent: true, opacity: 0.72, roughness: 0.2, metalness: 0.15,
    side: THREE.DoubleSide,
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.renderOrder = 1;
  scene.add(mesh);
  state.water = mesh;
  return mesh;
}

// water surface level (m) at a world position, or null if that spot is land
function waterLevelAt(water, meta, x, z) {
  if (!water) return null;
  const { level, mask, W, H } = water;
  const g = meta.geo;
  const fx = Math.round((x / g.world_width_m + 0.5) * (W - 1));
  const fz = Math.round((z / g.world_height_m + 0.5) * (H - 1));
  if (fx < 0 || fz < 0 || fx >= W || fz >= H) return null;
  const i = fz * W + fx;
  return mask[i] ? level[i] : null;
}

// ------------------------------------------------------------- vector rivers
// A DEM raster CANNOT draw the Jordan River: one pixel is 153 m and the river
// is ~30 m wide (0.2 px). Even a perfect raster flood renders it as an
// invisible smear. Real map renderers draw rivers as VECTOR centre lines, so
// that is what we do: data/rivers.json holds OSM waterway=river centrelines,
// and we drape them on the terrain as screen-facing ribbons.
//
// The ribbon width is in WORLD metres but grows with the camera distance so a
// 30 m river stays visible from 40 km up without becoming a 30 km ribbon when
// you fly down to it. RIVER_MIN_PX is the on-screen floor.
const RIVER_MIN_PX = 2.2;

function buildRiverMesh(rivers, meta) {
  if (!rivers || !rivers.length) return null;
  const centers = [];      // centreline world position per vertex
  const offsets = [];      // perpendicular offset vector per vertex (XZ)
  const positions = [];
  const g = meta.geo;
  // project a lon/lat pair to world
  const proj = (lon, lat) => {
    const x = ((lon - g.lon_min) / (g.lon_max - g.lon_min) - 0.5) * g.world_width_m;
    const my = mercY(lat);
    const f = (g.merc_y_top - my) / (g.merc_y_top - g.merc_y_bot);
    const z = (f - 0.5) * g.world_height_m;
    return { x, z };
  };
  // resample a polyline to a fixed spacing (in source degrees) so the ribbon
  // has enough vertices to follow the terrain
  const RESAMPLE_DEG = 0.004;    // ~400 m
  let used = 0;
  for (const r of rivers) {
    const pts = r.points;
    if (!pts || pts.length < 2) continue;
    // resample
    const dense = [];
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i], b = pts[i+1];
      const dx = b[0]-a[0], dy = b[1]-a[1];
      const dist = Math.hypot(dx, dy);
      const steps = Math.max(1, Math.ceil(dist / RESAMPLE_DEG));
      for (let s = 0; s < steps; s++) {
        const t = s / steps;
        dense.push([a[0] + dx*t, a[1] + dy*t]);
      }
    }
    dense.push(pts[pts.length-1]);
    if (dense.length < 2) continue;

    // Build the ribbon as two vertices per centreline point: the centreline
    // point plus a PERPENDICULAR offset of half the river's real width.
    // The offset is stored in a separate attribute so that widening (see
    // updateRiverScale) happens in the shader around the river's OWN
    // centreline. Scaling the mesh instead would push every river radially
    // away from the middle of the map and detach it from its valley.
    const half = Math.max(r.real_width_m || 20, 30) / 2;
    const yOf = (pt) => {
      const e = elevAt(meta, elev_full, elevW, elevH, pt.x, pt.z);
      const w = waterLevelAt(state.waterAnalysis, meta, pt.x, pt.z);
      const base = (w === null ? e : Math.max(e, w)) * VERT_EXAG;
      return base + 14;               // 14 m above the surface, avoid z-fight
    };
    // perpendicular unit vector in XZ for each centreline point
    const nrm = [];
    for (let i = 0; i < dense.length; i++) {
      const p = proj(dense[i][0], dense[i][1]);
      const a = proj(dense[Math.max(0, i-1)][0], dense[Math.max(0, i-1)][1]);
      const b = proj(dense[Math.min(dense.length-1, i+1)][0], dense[Math.min(dense.length-1, i+1)][1]);
      let dx = b.x - a.x, dz = b.z - a.z;
      const len = Math.hypot(dx, dz) || 1;
      dx /= len; dz /= len;
      nrm.push({ p, nx: -dz, nz: dx });
    }
    // strip of quads between consecutive centreline points
    for (let i = 0; i < nrm.length - 1; i++) {
      const A = nrm[i], B = nrm[i+1];
      const yA = yOf(A.p), yB = yOf(B.p);
      const quad = [
        { c: A.p, o: [ A.nx*half,  A.nz*half], y: yA },
        { c: A.p, o: [-A.nx*half, -A.nz*half], y: yA },
        { c: B.p, o: [-B.nx*half, -B.nz*half], y: yB },
        { c: A.p, o: [ A.nx*half,  A.nz*half], y: yA },
        { c: B.p, o: [-B.nx*half, -B.nz*half], y: yB },
        { c: B.p, o: [ B.nx*half,  B.nz*half], y: yB },
      ];
      for (const v of quad) {
        centers.push(v.c.x, v.y, v.c.z);
        offsets.push(v.o[0], 0, v.o[1]);
        positions.push(v.c.x + v.o[0], v.y, v.c.z + v.o[1]);
      }
      used++;
    }
  }
  if (!positions.length) return null;
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('aCenter', new THREE.Float32BufferAttribute(centers, 3));
  geo.setAttribute('aOffset', new THREE.Float32BufferAttribute(offsets, 3));
  geo.computeVertexNormals();

  // Shader: the ribbon is widened around its own centreline by uScale, so
  // the river keeps its true position while gaining on-screen thickness.
  const mat = new THREE.ShaderMaterial({
    uniforms: THREE.UniformsUtils.merge([
      THREE.UniformsLib.fog,
      { uScale: { value: 1 }, uColor: { value: new THREE.Color(0x2f8fd8) } },
    ]),
    vertexShader: `
      attribute vec3 aCenter;
      attribute vec3 aOffset;
      uniform float uScale;
      varying vec3 vWorld;
      #include <fog_pars_vertex>
      void main() {
        vec3 p = aCenter + aOffset * uScale;
        vWorld = p;
        vec4 mvPosition = modelViewMatrix * vec4(p, 1.0);
        gl_Position = projectionMatrix * mvPosition;
        #include <fog_vertex>
      }`,
    fragmentShader: `
      uniform vec3 uColor;
      varying vec3 vWorld;
      #include <fog_pars_fragment>
      void main() {
        // cheap directional shading so the ribbon reads as lying on the ground
        float lit = 0.78 + 0.22 * clamp(normalize(vWorld - vec3(0.0, 1.0, 0.0)).y, 0.0, 1.0);
        gl_FragColor = vec4(uColor * lit, 1.0);
        #include <fog_fragment>
      }`,
    fog: true,
    side: THREE.DoubleSide,
    transparent: false,
    polygonOffset: true,
    polygonOffsetFactor: -6,
    polygonOffsetUnits: -6,
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.renderOrder = 4;
  mesh.frustumCulled = false;
  scene.add(mesh);
  return mesh;
}

// Keep the river ribbon at least RIVER_MIN_PX wide on screen whatever the
// altitude. The world is ~195 km across; at 40 km altitude one pixel covers
// ~50 m, so a 15 m river would be 0.3 px and vanish.
function updateRiverScale() {
  const mesh = state.riverMesh;
  if (!mesh || !mesh.material || !mesh.material.uniforms) return;
  let mPerPx;
  if (viewMode === '2d') {
    mPerPx = (orthoCam.right - orthoCam.left) / window.innerWidth;
  } else {
    const dist = Math.max(50, camera.position.y / VERT_EXAG);   // altitude in metres
    mPerPx = (2 * Math.tan(camera.fov * Math.PI / 360) * dist) / window.innerHeight;
  }
  const scale = Math.max(1, (RIVER_MIN_PX * mPerPx) / 30);
  mesh.material.uniforms.uScale.value = scale;
  mesh.userData.scale = scale;
  mesh.userData.mPerPx = mPerPx;
}

// ------------------------------------------------------------- shoreline
// data/coastline.json: sea_runs (vector coastline polylines) + lakes
// (boundary segments with their surface level).
function buildShoreline(coast, meta) {
  if (!coast) return null;
  const g = meta.geo;
  const pos = [], col = [];
  const push = (lon, lat, y, c) => {
    const x = ((lon - g.lon_min) / (g.lon_max - g.lon_min) - 0.5) * g.world_width_m;
    const my = mercY(lat);
    const f = (g.merc_y_top - my) / (g.merc_y_top - g.merc_y_bot);
    const z = (f - 0.5) * g.world_height_m;
    pos.push(x, y, z);
    col.push(((c >> 16) & 255)/255, ((c >> 8) & 255)/255, (c & 255)/255);
  };
  // sea coastline: draw at sea level, slightly raised
  for (const run of (coast.sea_runs || [])) {
    for (let i = 0; i < run.length - 1; i++) {
      const y = 6;
      push(run[i][0], run[i][1], y, 0x0d3b63);
      push(run[i+1][0], run[i+1][1], y, 0x0d3b63);
    }
  }
  // lake shorelines: at each lake's own surface level
  for (const lk of (coast.lakes || [])) {
    const y = (lk.level_m || 0) * VERT_EXAG + 6;
    for (const sg of (lk.segments || [])) {
      push(sg[0][0], sg[0][1], y, 0x0d3b63);
      push(sg[1][0], sg[1][1], y, 0x0d3b63);
    }
  }
  if (!pos.length) return null;
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  const mat = new THREE.LineBasicMaterial({ vertexColors: true, linewidth: 2 });
  const line = new THREE.LineSegments(geo, mat);
  line.renderOrder = 3;
  scene.add(line);
  return line;
}

// ---------------------------------------------------------------- three setup
let renderer, scene, camera, perspCam, orthoCam, yaw, pitch, keys = {};
let viewMode = '3d';
const MAXPITCH = Math.PI / 2 - 0.05;

function initThree() {
  const canvas = document.getElementById('scene');
  renderer = new THREE.WebGLRenderer({ canvas, antialias: !MOBILE });
  renderer.setPixelRatio(Math.min(devicePixelRatio, MOBILE ? 1.5 : 2));
  renderer.setSize(innerWidth, innerHeight);
  renderer.outputColorSpace = THREE.SRGBColorSpace;

  scene = new THREE.Scene();
  scene.background = new THREE.Color(0x9fb6c9);
  scene.fog = new THREE.Fog(0x9fb6c9, 60000, 240000);

  perspCam = new THREE.PerspectiveCamera(58, innerWidth / innerHeight, 1, 900000);
  camera = perspCam;
  // Orthographic camera for the straight-down 2D map view.
  orthoCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 1, 900000);
  orthoCam.up.set(0, 0, -1);            // north (-Z) is up on screen
  // Tilted aerial view over central Israel, looking DOWN ~57 deg.
  // SIGN NOTE: with rotation.order 'YXZ' the camera looks along -Z, so a POSITIVE
  // rotation.x tilts it UP. A downward look therefore needs a NEGATIVE pitch.
  pitch = -THREE.MathUtils.degToRad(57);
  yaw = 0;
  camera.rotation.order = 'YXZ';

  const sun = new THREE.DirectionalLight(0xfff3e0, 2.1);
  sun.position.set(-0.6, 1.0, -0.8);           // light from the NW, Israel-ish sun
  scene.add(sun);
  scene.add(new THREE.AmbientLight(0xa9c4dd, 0.85));
  scene.add(new THREE.HemisphereLight(0xcfe6ff, 0x2b3a24, 0.7));

  addEventListener('resize', () => {
    perspCam.aspect = innerWidth / innerHeight;
    perspCam.updateProjectionMatrix();
    if (viewMode === '2d') setViewMode('2d');
    renderer.setSize(innerWidth, innerHeight);
  });
}

function buildTerrain(meta, elev, W, H) {
  const g = meta.geo;
  // Mesh resolution follows the DEM grid, so the mesh always spans the whole map
  // no matter how the DEM window changes (see MESH_DECIM).
  const meshW = Math.max(2, Math.round(W * MESH_DECIM));
  const meshH = Math.max(2, Math.round(H * MESH_DECIM));
  const geo = new THREE.PlaneGeometry(g.world_width_m, g.world_height_m, meshW - 1, meshH - 1);
  geo.rotateX(-Math.PI / 2);                    // XY plane -> XZ ground plane

  const pos = geo.attributes.position;
  const colors = new Float32Array(pos.count * 3);
  let minE = Infinity, maxE = -Infinity;
  for (let i = 0; i < pos.count; i++) {
    const e = elevAt(meta, elev, W, H, pos.getX(i), pos.getZ(i));
    if (e < minE) minE = e; if (e > maxE) maxE = e;
    pos.setY(i, Math.max(e, -500) * VERT_EXAG);
    const c = hypso(e);
    colors[i * 3] = c[0]; colors[i * 3 + 1] = c[1]; colors[i * 3 + 2] = c[2];
  }
  geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  geo.computeVertexNormals();

  const mat = new THREE.MeshStandardMaterial({
    vertexColors: true, roughness: 0.96, metalness: 0.0, flatShading: true,
  });
  state.mesh = new THREE.Mesh(geo, mat);
  scene.add(state.mesh);
  state.terrainMin = minE;
}

// ------------------------------------------------------------ Hong Kong overlay
// One transparent PNG tile holds the whole Hong Kong 18-district map at true
// ground scale: the raster is aspect-correct (1024 x 742) and one pixel is
// square in ground metres, so the silhouette is NOT stretched.
//
// The tile is repeated across the ENTIRE map plane, so a listener can read
// the real size of Hong Kong against the real distance between two biblical
// sites. The tile's world size and the repeat counts come from
// data/hk_overlay_meta.json (computed from the GeoJSON bbox, never
// hard-coded), and the plane is a Web-Mercator strip, so a true ground
// distance is drawn as d/cos(lat) world-metres: the tile is placed with the
// SAME factor, which is what makes it directly comparable with the scale bar.
function buildHKOverlay() {
  const hm = state.hkMeta;
  const tex = new THREE.TextureLoader().load(HK_OVERLAY_URL);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
  if (hm) {
    tex.repeat.set(hm.repeat_x, hm.repeat_y);
    tex.offset.set(hm.offset_x, hm.offset_y);
  }
  const mat = new THREE.MeshBasicMaterial({
    map: tex, transparent: true, opacity: 0.78, depthWrite: false,
    polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
  });
  // The SAME geometry as the terrain: the overlay lies exactly on the map
  // plane, so its horizontal scale is identical to the map's.
  const mesh = new THREE.Mesh(state.mesh.geometry, mat);
  mesh.renderOrder = 3;
  mesh.visible = false;
  scene.add(mesh);
  state.hkOverlay = mesh;
  return mesh;
}
// Aerial perspective is a 3D-only effect: the flat map is viewed from far
// above, so with the 3D fog range every pixel would be washed out to the
// background colour.
function updateFog() {
  if (!scene.fog) return;
  if (viewMode === '2d') { scene.fog.near = 900000; scene.fog.far = 1200000; }
  else { scene.fog.near = 60000; scene.fog.far = 240000; }
}
async function loadHKMeta() {
  try {
    state.hkMeta = await (await fetch(HK_META_URL)).json();
  } catch (err) {
    console.error('hk_overlay_meta.json missing:', err);
    state.hkMeta = null;
  }
}
function toggleHKOverlay(on) {
  const mesh = state.hkOverlay;
  if (!mesh) return false;
  const next = (on === undefined) ? !mesh.visible : !!on;
  mesh.visible = next;
  const btn = document.getElementById('btn_hk');
  if (btn) btn.textContent = next ? '香港地圖：開' : '香港地圖：關';
  return next;
}

// Water is loaded separately (authoritative raster), see loadWaterRaster().

// --------------------------------------------------------------- site markers
function buildMarkers(meta, sites) {
  state.labelLayer = document.getElementById('labels');
  const pinGeo = new THREE.ConeGeometry(1, 2.6, 6);   // unit cone, scaled per marker
  sites.forEach((s) => {
    const { x, z } = geoToWorld(meta, s.lat, s.lon);
    let e = elevAt(meta, elev_full, elevW, elevH, x, z);
    // Authoritative elevation from the source (data/sites.json ref_elev_m).
    // Only trusted when it agrees with the rendered terrain: a 153 m DEM pixel
    // cannot resolve a lakeshore village, so Capernaum's pixel averages the
    // town with the harbour water (-207 m vs -212 m).
    const refE = (s.ref_elev_m !== undefined && s.ref_elev_m !== null) ? s.ref_elev_m : null;
    const groundE = (refE !== null && Math.abs(refE - e) <= 15) ? refE : e;
    // Ground elevation vs. the local water surface. A site inside the Dead Sea
    // (-401 m) or the Sea of Galilee (-209 m) must sit on THAT water surface,
    // not on a generic 0 m plane and not on the lake floor.
    const groundY = groundE * VERT_EXAG;
    const wLvl = waterLevelAt(state.waterAnalysis, meta, x, z);
    const surfaceY = wLvl === null ? groundY : wLvl * VERT_EXAG;
    // "In water" must be decided by the site's OWN ground vs the water level,
    // never by polygon membership: the rendered lake outline over-covers the
    // shallow shore (153 m DEM pixels), so lakeside towns fall inside the
    // water polygon while their ground is clearly above the surface.
    const inWater = wLvl !== null && groundE < wLvl;
    const shore = wLvl !== null && !inWater;          // lakeside but on dry ground
    const belowSea = groundE < 0;
    // Pin base = the surface it stands on (water surface if it is a water site,
    // otherwise the real ground).
    const pinBaseY = inWater ? surfaceY : groundY;
    // Cone head always clears the surface it stands on.
    const headY = pinBaseY + 1900 * 1.3;
    const colour = inWater ? 0x7fe3ff : 0xffd23f;

    const m = new THREE.Mesh(pinGeo, new THREE.MeshBasicMaterial({
      color: colour, depthTest: false,
    }));
    m.scale.setScalar(1900);
    m.position.set(x, headY, z);
    m.renderOrder = 5;
    scene.add(m);

    const stem = new THREE.Mesh(new THREE.CylinderGeometry(120, 120, 3800, 5),
      new THREE.MeshBasicMaterial({ color: colour, depthTest: false }));
    stem.position.set(x, pinBaseY + 1900, z);
    stem.renderOrder = 5;
    scene.add(stem);

    const el = document.createElement('div');
    el.className = 'label';
    el.innerHTML = `<b>${s.name}</b><span>${s.en} · ${s.he}</span>` +
      (inWater ? `<em>水面 ${Math.round(wLvl)} m</em>`
        : (shore ? `<em>湖岸 · 地面 ${Math.round(groundE)} m</em>`
          : (belowSea ? '<em>低於海平面</em>' : '')));
    state.labelLayer.appendChild(el);

    const rec = { site: s, mesh: m, stem, el, elev: groundE, belowSea, inWater, shore, waterLevel: wLvl,
      world: new THREE.Vector3(x, headY + 1900 * 1.3, z) };
    state.markers.push(rec);
    m.userData.rec = rec;
    m.userData.clickable = true;

    const li = document.createElement('li');
    li.innerHTML = `<b>${s.name}</b><span>${s.en}</span><em>${Math.round(groundE)} m</em>` +
      (inWater ? `<i>水面 ${Math.round(wLvl)} m</i>`
        : (shore ? `<i>湖岸 · 地面 ${Math.round(groundE)} m</i>` : ''));
    li.addEventListener('click', () => flyTo(rec));
    document.getElementById('sitelist').appendChild(li);
  });
}


// ------------------------------------------------- mobile / 6-axis gyro flight
// DeviceOrientation gives the absolute attitude (beta = front/back tilt,
// gamma = left/right roll); DeviceMotion adds the rotation rate and the
// acceleration vector, i.e. all six axes. Gyro mode flies like an arcade
// flight game: the craft always moves forward and the player steers by
// tilting the device. Devices without a usable sensor fall back to the
// on-screen pad and the keyboard.
const gyro = {
  active: false,
  beta: 0, gamma: 0,          // latest orientation angles (degrees)
  sBeta: 0, sGamma: 0,        // low-pass filtered angles (degrees)
  dBeta: 0, dGamma: 0,        // angular rate of those angles (deg/s)
  base: null,                 // the neutral pose (set by 校準)
  orientT: 0, orientB: 0, orientG: 0,   // previous orientation sample
  rate: { a: null, b: null, g: null, x: null, y: null, z: null },
                               // raw rotation-rate candidates, one per NAME
  rateAt: 0,                  // timestamp of the last devicemotion event
  lastOrientAt: 0,            // timestamp of the last deviceorientation event
  motionSeen: 0,              // number of devicemotion events seen
  accel: 0, accelRaw: 0,      // linear acceleration (m/s^2)
  corr: {},                   // per-channel moment accumulators
  corrT: 0,                   // time of the last window update
  corrSpan: 0,                // seconds of motion in the current window
  mG: 0, mGG: 0, mB: 0, mBB: 0,  // moments of the two reference signals
  turn2S: 0, pitch2S: 0,      // score of the runner-up channel
  turnCh: null, pitchCh: null,// the channels that drive turn / pitch
  turnSign: 1, pitchSign: 1,  // sign that aligns a channel with its angle
  turnCorr: 0, pitchCorr: 0,  // how strongly the channels matched (0..1)
  sRoll: 0, sPitch: 0,        // low-pass filtered rates (deg/s)
  sens: 1,
  lastTurnCmd: 0, lastPitchCmd: 0,   // last steering commands given to the camera
  mode: 'none'                // 'none' | 'tilt' | 'rate'
};

// Gyro feel, tuned the way mobile flight games do it:
//  * a DEAD ZONE, so a resting hand does not drift;
//  * a QUADRATIC response curve, so small tilts give fine control and large
//    tilts give full deflection;
//  * a LOW-PASS FILTER on the raw sensor values, so the view does not jitter;
//  * a hard CAP on the resulting turn/pitch rate.
// Absolute tilt angles are noisy and always too twitchy on their own, so the
// rotation rate (angular velocity) is preferred when the device reports it.
const GYRO = {
  deadTilt: 5,      // degrees of tilt that are ignored
  fullTilt: 30,     // tilt that reaches full deflection
  deadRate: 5,      // deg/s of rotation rate that are ignored
  fullRate: 90,     // deg/s of rotation rate that reaches full deflection
  maxTurn: 42,      // deg/s cap on the turn rate
  maxPitch: 20,     // deg/s cap on the pitch rate
  rateStaleMs: 400, // a rate reading older than this is treated as no data
  corrTau: 3.0,     // seconds; the averaging window of the detection
  corrSamples: 48,  // devicemotion events needed before a channel is trusted
  corrSpanS: 1.5,   // seconds of motion the window must span before trusting
  corrRefMin: 4,    // deg/s; below this the reference axis is not "moving"
  corrMin: 0.8,     // minimum |coherence| for a channel to be accepted
  corrMagTol: 2.3,  // log tolerance of the magnitude sanity check
  corrSdFrac: 0.05, // min sd/rms for a signal to count as "varying"
  corrTie: 0.74,    // a rival within this factor of the winner is ambiguous
  orientStaleMs: 1000 // no orientation for this long -> no gyro command
};
const GYRO_SENS = { '低': 0.6, '中': 1.0, '高': 1.5 };
let gyroSensName = '中';

function toast(msg) {
  const el = document.getElementById('toast');
  if (!el) return;
  el.textContent = msg; el.style.display = 'block';
  clearTimeout(el._t);
  el._t = setTimeout(() => { el.style.display = 'none'; }, 2600);
}
// Forget everything the runtime detection has learned and start again.
// This is what the user needs after changing the way the phone is held, and
// it is also the hook the verification harness uses between scenarios.
function gyroResetDetection() {
  gyro.corr = {}; gyro.corrT = 0; gyro.corrSpan = 0;
  gyro.mG = 0; gyro.mGG = 0; gyro.mB = 0; gyro.mBB = 0;
  gyro.turnCh = null; gyro.pitchCh = null;
  gyro.turnSign = 1; gyro.pitchSign = 1;
  gyro.turnCorr = 0; gyro.pitchCorr = 0;
  gyro.turn2S = 0; gyro.pitch2S = 0;
  gyro.rateAt = 0; gyro.motionSeen = 0;
  gyro.lastOrientAt = 0; gyro.orientT = 0;
  gyro.beta = 0; gyro.gamma = 0; gyro.sBeta = 0; gyro.sGamma = 0;
  gyro.dBeta = 0; gyro.dGamma = 0;
  gyro.sRoll = 0; gyro.sPitch = 0;
  gyro.accel = 0; gyro.accelRaw = 0;
  gyro.mode = 'none';
  for (const k in gyro.rate) gyro.rate[k] = null;
}
function gyroCalibrate() {
  gyro.base = { beta: gyro.beta, gamma: gyro.gamma };
  gyro.corr = {}; gyro.corrT = 0; gyro.corrSpan = 0;
  gyro.mG = 0; gyro.mGG = 0; gyro.mB = 0; gyro.mBB = 0;
  gyro.turnCh = null; gyro.pitchCh = null;
  gyro.turnSign = 1; gyro.pitchSign = 1;
  gyro.turnCorr = 0; gyro.pitchCorr = 0;
  gyro.turn2S = 0; gyro.pitch2S = 0;
  gyro.sBeta = gyro.beta; gyro.sGamma = gyro.gamma;
  toast('已校準：以目前姿勢為水平');
}
function gyroSetSens(name) {
  if (!GYRO_SENS[name]) return;
  gyroSensName = name;
  gyro.sens = GYRO_SENS[name];
  const b = document.getElementById('btn_sens');
  if (b) b.textContent = '靈敏度：' + name;
  toast('感應器靈敏度：' + name);
}
function enableGyro() {
  const DOE = window.DeviceOrientationEvent;
  if (!DOE) { toast('此瀏覽器不支援感應器，請用下方按鈕操縱'); return; }
  const start = () => {
    gyro.active = true;
    // The mapping between the raw sensor axes and the screen axes depends on
    // the screen orientation, so the detection starts from scratch.
    if (screen.orientation && screen.orientation.addEventListener) {
      screen.orientation.addEventListener('change', () => {
        gyro.corr = {}; gyro.corrT = 0; gyro.corrSpan = 0;
        gyro.mG = 0; gyro.mGG = 0; gyro.mB = 0; gyro.mBB = 0;
        gyro.turnCh = null; gyro.pitchCh = null;
      });
    }
    addEventListener('deviceorientation', onDeviceOrient, true);
    addEventListener('devicemotion', onDeviceMotion, true);
    document.body.classList.add('gyro-on');
    const b = document.getElementById('btn_gyro');
    if (b) b.textContent = '感應器：開';
    if (!gyro.base) gyroCalibrate();
    toast('感應器已開啟：傾斜裝置即可飛行');
    // The API can exist while no sensor ever delivers an event (some Android
    // WebViews, desktop Chrome with sensors disabled).  Without this timeout
    // the button would claim "開" for the whole session while nothing happens,
    // and the user has to guess that pressing it again is the way out.
    setTimeout(() => {
      if (!gyro.active || gyro.lastOrientAt > 0) return;
      gyro.active = false;
      document.body.classList.remove('gyro-on');
      const gb = document.getElementById('btn_gyro');
      if (gb) gb.textContent = '感應器：關';
      toast('感應器冇數據，已改用按鈕操縱');
    }, 3000);
  };
  if (typeof DOE.requestPermission === 'function') {
    DOE.requestPermission().then((r) => {
      if (r === 'granted') start(); else toast('感應器權限被拒絕，已改用按鈕操縱');
    }).catch(() => toast('感應器權限被拒絕，已改用按鈕操縱'));
  } else start();
}
function wrapDeg(d) {
  while (d > 180) d -= 360;
  while (d < -180) d += 360;
  return d;
}
function onDeviceOrient(e) {
  const b = e.beta, g = e.gamma;
  if (b === null && g === null) return;
  const t = (typeof e.timeStamp === 'number' && e.timeStamp > 0) ? e.timeStamp : performance.now();
  const hadPrev = gyro.orientT > 0;
  const prevB = gyro.orientB, prevG = gyro.orientG;
  if (typeof b === 'number' && isFinite(b)) gyro.beta = b;
  if (typeof g === 'number' && isFinite(g)) gyro.gamma = g;
  gyro.lastOrientAt = performance.now();
  // The rate of change of the orientation angles is the reference signal the
  // rotation-rate channels are compared against.
  if (hadPrev) {
    const dt = Math.max(1e-3, Math.min(0.25, (t - gyro.orientT) / 1000));
    let dB = 0, dG = 0;
    if (typeof b === 'number' && isFinite(b)) dB = wrapDeg(b - prevB) / dt;
    if (typeof g === 'number' && isFinite(g)) dG = wrapDeg(g - prevG) / dt;
    const k = 1 - Math.exp(-dt * 12);
    gyro.dBeta += (dB - gyro.dBeta) * k;
    gyro.dGamma += (dG - gyro.dGamma) * k;
  }
  gyro.orientT = t; gyro.orientB = gyro.beta; gyro.orientG = gyro.gamma;
  if (!gyro.base) gyroCalibrate();
}

// Detect which raw rotation-rate channel carries the roll (side to side)
// rate and which one carries the pitch (front to back) rate.
//
// The physical relation that makes this possible is simple: rotating the
// device about an axis at w rad/s changes the matching orientation angle at
// the same rate.  The correct channel therefore has the same magnitude as
// the derivative of that angle, while the other axes stay near zero.
//
// The score is a COHERENCE (centred Pearson correlation) between the rate
// channel and the rate of change of the matching orientation angle, with a
// magnitude match as a sanity check.  Both parts are needed: a magnitude
// match alone cannot tell two axes apart, and an UNCENTRED correlation
// would be fooled by a channel with a constant bias - the twist axis is
// noisy and often biased, and a constant signal correlates "perfectly" with
// another constant signal.
//
// The polarity comes from the same window: the sign of the mean product says
// whether the channel moves with or against the angle, so the rate path and
// the tilt path always agree on the direction.
// Detect which raw rotation-rate channel carries the roll (side to side)
// rate and which one carries the pitch (front to back) rate.
//
// Why a runtime detection at all: the attribute NAMES of
// DeviceMotionEventRotationRate are not consistent across engines and
// versions.  The current W3C spec (6.3.2) and MDN define alpha = X axis
// (front to back), beta = Y axis (side to side), gamma = Z axis (twist),
// while older engines shipped the opposite order, and Chrome for Android may
// compensate the orientation angles for the screen orientation while the
// rotation rate stays in the raw device frame.  A hard-coded alias is
// therefore wrong on some device.
//
// The detector correlates every candidate channel with the rate of change of
// the orientation angle that the tilt path already uses: the channel that
// carries the roll rate must track d(gamma)/dt, the pitch channel must track
// d(beta)/dt.
//
// The correlation is a Pearson coefficient computed from exponential moving
// averages of the raw moments.  Pearson is used rather than a plain
// normalised cross-correlation because it is immune to a constant offset: a
// channel with a constant bias (the twist axis is noisy and often biased)
// has no variance and therefore cannot correlate, while the naive
// E[xy]/sqrt(E[x^2]E[y^2]) form scores such a channel as a perfect match.
//
// The sign of the coefficient gives the polarity, so the rate path and the
// tilt path always agree on the direction as well as on the axis.
//
// The twist axis (Z) is deliberately NOT a steering source.  It has no
// orientation-angle counterpart to correlate with - turning about the world
// vertical leaves the tilt angles unchanged - and it is by far the noisiest
// axis in a one-handed grip, which is exactly what made the old build feel
// twitchy.  A twist therefore never locks the turn channel.
// Detect which raw rotation-rate channel carries the roll (side to side)
// rate and which one carries the pitch (front to back) rate.
//
// Why a runtime detection at all: the attribute NAMES of
// DeviceMotionEventRotationRate are not consistent across engines and
// versions.  The current W3C spec (6.3.2) and MDN define alpha = X axis
// (front to back), beta = Y axis (side to side), gamma = Z axis (twist),
// while older engines shipped the opposite order, and Chrome for Android
// compensates the orientation angles for the screen orientation while the
// rotation rate stays in the raw device frame.  Which raw channel ends up
// on the screen-horizontal axis therefore depends on the device, the engine
// and the way the phone is held, so a hard-coded alias is wrong somewhere.
//
// Two independent pieces of evidence are combined per channel:
//
//   MAGNITUDE MATCH - the correct channel has the same magnitude as the
//   rate of change of the orientation angle it belongs to (both are deg/s).
//   This is the axis test, and it keeps working when the signals are
//   perfectly constant, where a correlation coefficient is undefined.
//
//   COHERENCE - the two signals must actually move together.  It is a
//   Pearson coefficient when the channel has enough variance and a centred
//   cosine similarity otherwise.  This is what rejects an unrelated axis: a
//   twist signal is uncorrelated with the rate of change of a tilt angle,
//   so its coherence stays near zero even when its magnitude happens to be
//   in the same range.
//
// Magnitude alone would accept an unrelated axis; correlation alone is
// undefined for a steady rotation.  Requiring both makes the detection work
// for steady rotation as well as for noisy live motion.
//
// The sign of the score gives the polarity, so the rate path and the tilt
// path always agree on the direction as well as on the axis.
//
// The twist axis (Z) is deliberately NOT a steering source.  It has no
// orientation-angle counterpart to correlate with - turning about the world
// vertical leaves the tilt angles unchanged - and it is by far the noisiest
// axis in a one-handed grip, which is exactly what made the old build feel
// twitchy.  A twist therefore never locks the turn channel.
function updateRateCorrelation(t) {
  // The averaging window has to use the SAME timeline as the reference
  // signal, which is derived from the event timestamps.  Devices deliver
  // sensor events in bursts, and a wall-clock window would then weight the
  // burst differently from the reference and could not be compared with it.
  const now = (typeof t === 'number' && t > 0) ? t : performance.now();
  const dt = gyro.corrT > 0 ? Math.max(0.005, Math.min(0.5, (now - gyro.corrT) / 1000)) : 0.05;
  gyro.corrT = now;
  const a = 1 - Math.exp(-dt / GYRO.corrTau);
  gyro.corrSpan += dt;
  const refG = gyro.dGamma, refB = gyro.dBeta;
  // moments of the two reference signals
  gyro.mG += (refG - gyro.mG) * a;
  gyro.mGG += (refG * refG - gyro.mGG) * a;
  gyro.mB += (refB - gyro.mB) * a;
  gyro.mBB += (refB * refB - gyro.mBB) * a;
  const rmsG = Math.sqrt(Math.max(0, gyro.mGG));
  const rmsB = Math.sqrt(Math.max(0, gyro.mBB));
  const sdG = Math.sqrt(Math.max(0, gyro.mGG - gyro.mG * gyro.mG));
  const sdB = Math.sqrt(Math.max(0, gyro.mBB - gyro.mB * gyro.mB));

  const turnCands = [], pitchCands = [];
  for (const key of ['a', 'b', 'g', 'x', 'y', 'z']) {
    const v = gyro.rate[key];
    if (typeof v !== 'number' || !isFinite(v)) continue;
    let st = gyro.corr[key];
    if (!st) st = gyro.corr[key] = { m: 0, mm: 0, xyG: 0, xyB: 0 };
    st.m += (v - st.m) * a;
    st.mm += (v * v - st.mm) * a;
    st.xyG += (v * refG - st.xyG) * a;
    st.xyB += (v * refB - st.xyB) * a;

    // Score this channel against one reference signal.
    //
    // COHERENCE is the primary criterion: the correct channel is the one
    // that actually moves together with the rate of change of the tilt
    // angle.  A twist channel is uncorrelated with it, so it fails the
    // absolute threshold no matter how similar its magnitude is.
    //
    // MAGNITUDE is only a sanity check that the two are even on the same
    // scale (both are deg/s).  It cannot decide the axis on its own: an
    // unrelated axis can easily have a magnitude in the same range.
    const evalOne = (rmsRef, mRef, m2Ref, xy) => {
      if (rmsRef < GYRO.corrRefMin) return { s: 0, sign: 1 };
      const rmsCh = Math.sqrt(Math.max(0, st.mm));
      if (rmsCh < 1e-6) return { s: 0, sign: 1 };
      const lr = Math.log(rmsCh / rmsRef);
      if (Math.abs(lr) > GYRO.corrMagTol) return { s: 0, sign: 1 };
      const sdCh = Math.sqrt(Math.max(0, st.mm - st.m * st.m));
      const sdRef = Math.sqrt(Math.max(0, m2Ref - mRef * mRef));
      // A signal counts as varying when its standard deviation is a real
      // fraction of its magnitude; otherwise it is essentially a constant
      // and a centred correlation would be meaningless.
      const varies = sdCh > GYRO.corrSdFrac * rmsCh && sdRef > GYRO.corrSdFrac * rmsRef;
      const steady = sdCh <= 0.2 * rmsCh && sdRef <= 0.2 * rmsRef;
      let coh = 0;
      if (varies) {
        // Centred Pearson correlation between the channel and the reference.
        coh = (xy - st.m * mRef) / (sdCh * sdRef);
      } else if (steady) {
        // Both signals are essentially constant - a steady rotation.  A
        // centred correlation is undefined here, so the CONSTANT parts are
        // matched instead: the mean of the channel against the mean of the
        // reference.  The mean is used on purpose - a noisy channel (the
        // twist axis) has a mean near zero and cannot fake a steady match,
        // whereas an uncentred magnitude comparison would happily do so.
        const mv = Math.abs(st.m), mr = Math.abs(mRef);
        if (mv < 1e-6 || mr < 1e-6) return { s: 0, sign: 1 };
        coh = ((st.m * mRef) >= 0 ? 1 : -1) * (Math.min(mv, mr) / Math.max(mv, mr));
      } else {
        return { s: 0, sign: 1 };
      }
      if (!isFinite(coh)) coh = 0;
      return { s: Math.abs(coh), sign: coh >= 0 ? 1 : -1 };
    };

    const g = evalOne(rmsG, gyro.mG, gyro.mGG, st.xyG);
    if (g.s > 0) turnCands.push({ key: key, s: g.s, sign: g.sign });
    const pc = evalOne(rmsB, gyro.mB, gyro.mBB, st.xyB);
    if (pc.s > 0) pitchCands.push({ key: key, s: pc.s, sign: pc.sign });
  }
  // Rank the candidates; the winner is the most coherent channel.
  const rank = (list) => {
    list.sort((u, v) => v.s - u.s);
    return { best: list[0] || null, second: list[1] || null };
  };
  const rk = rank(turnCands);
  const rp = rank(pitchCands);
  gyro.turn2S = rk.second ? rk.second.s : 0;
  gyro.pitch2S = rp.second ? rp.second.s : 0;
  if (gyro.motionSeen < GYRO.corrSamples) return;
  if (gyro.corrSpan < GYRO.corrSpanS) return;
  // Accept a channel only when it is clearly coherent with the reference.
  // A rival that is almost as coherent AND has the opposite sign means the
  // mapping is ambiguous (two axes are both candidates) - then no channel is
  // accepted and the tilt path takes over, which is the safe fallback.  A
  // rival with the SAME sign is the same physical axis reported twice, so the
  // winner is accepted.
  const accept = (best, second) => {
    if (!best) return null;
    if (best.s < GYRO.corrMin) return null;
    // A rival that is almost as coherent AND has the opposite sign means the
    // mapping is ambiguous (two different axes are both candidates).  Then
    // no channel is accepted and the tilt path takes over, which is the safe
    // fallback.  A rival with the SAME sign is the same physical axis
    // reported twice, so the winner is accepted.
    if (second && second.s > best.s * GYRO.corrTie && second.sign !== best.sign) return null;
    return best;
  };
  let accTurn = accept(rk.best, rk.second);
  let accPitch = accept(rp.best, rp.second);
  // One channel cannot drive both axes: the stronger match keeps its axis.
  if (accTurn && accPitch && accTurn.key === accPitch.key) {
    if (accTurn.s >= accPitch.s) accPitch = null; else accTurn = null;
  }
  gyro.turnCh = accTurn ? accTurn.key : null;
  gyro.pitchCh = accPitch ? accPitch.key : null;
  gyro.turnSign = accTurn ? accTurn.sign : 1;
  gyro.pitchSign = accPitch ? accPitch.sign : 1;
  gyro.turnCorr = accTurn ? accTurn.s : 0;
  gyro.pitchCorr = accPitch ? accPitch.s : 0;
}

function onDeviceMotion(e) {
  const rr = e.rotationRate;
  if (rr) {
    const set = (k, v) => { if (typeof v === 'number' && isFinite(v)) gyro.rate[k] = v; };
    set('a', rr.alpha); set('b', rr.beta); set('g', rr.gamma);
    set('x', rr.x); set('y', rr.y); set('z', rr.z);
    gyro.rateAt = performance.now();
    gyro.motionSeen++;
    const mt = (typeof e.timeStamp === 'number' && e.timeStamp > 0) ? e.timeStamp : performance.now();
    updateRateCorrelation(mt);
  }
  // Linear acceleration (gravity removed) is what "shaking" actually shows
  // up in; accelerationIncludingGravity is ~9.81 m/s^2 at rest in every
  // orientation, so its magnitude is useless as a motion signal.
  const a = e.acceleration;
  if (a) gyro.accelRaw = Math.hypot(a.x || 0, a.y || 0, a.z || 0);
  else {
    const g2 = e.accelerationIncludingGravity;
    if (g2) gyro.accelRaw = Math.abs(Math.hypot(g2.x || 0, g2.y || 0, g2.z || 0) - 9.81);
  }
  const kk = 1 - Math.exp(-0.05);
  gyro.accel += (gyro.accelRaw - gyro.accel) * kk;
}

// Turn a raw input value into a normalised -1..1 command with a dead zone at
// the bottom and a quadratic ramp above it.
function deadZoneCurve(v, dead, full) {
  const s = Math.sign(v), m = Math.abs(v);
  if (m <= dead) return 0;
  const t = Math.min(1, (m - dead) / Math.max(1e-6, full - dead));
  return s * t * t;
}

// Resolve the steering commands for this frame.  Returns null when there is
// no usable sensor data at all, so that the touch pad and the keyboard stay
// in charge of the camera.
function gyroSteer(dt) {
  if (!gyro.active) return null;
  // No orientation for a while means the sensor stream died: produce no gyro
  // command at all so the touch pad and the keyboard keep full control.
  if (gyro.lastOrientAt > 0 && (performance.now() - gyro.lastOrientAt) > GYRO.orientStaleMs) {
    gyro.mode = 'none';
    return null;
  }
  // low-pass filter the raw angles (frame-rate independent)
  const k = 1 - Math.exp(-dt * 8);
  gyro.sBeta += (gyro.beta - gyro.sBeta) * k;
  gyro.sGamma += (gyro.gamma - gyro.sGamma) * k;
  const b = gyro.base || { beta: 0, gamma: 0 };
  let dGamma = wrapDeg(gyro.sGamma - b.gamma);
  let dBeta = wrapDeg(gyro.sBeta - b.beta);

  // A rotation-rate reading is used when it is FRESH and when its channel has
  // been identified at runtime.  The dead zone is applied to the SMOOTHED
  // rate below, so a device that is barely moving - or has just come to a
  // stop - produces a smooth zero command.
  //
  // The tilt path is NOT a substitute for a slow rate.  It is POSITION based
  // (the angle away from the calibrated pose), so switching to it while the
  // device is merely turning slowly makes a phone held at 30 degrees produce
  // a full-scale command and keeps the camera running after the user has
  // stopped rotating.  That switch was the "6-axis too sensitive" behaviour.
  // The tilt path is only for devices that report no usable rotation rate.
  const fresh = (performance.now() - gyro.rateAt) <= GYRO.rateStaleMs;
  const kk = 1 - Math.exp(-dt * 16);
  let turnCmd = null, pitchCmd = null;
  let usedRate = false;

  if (fresh && gyro.turnCh) {
    const rv = gyro.rate[gyro.turnCh];
    if (typeof rv === 'number' && isFinite(rv)) {
      gyro.sRoll += (gyro.turnSign * rv - gyro.sRoll) * kk;
      turnCmd = deadZoneCurve(gyro.sRoll, GYRO.deadRate, GYRO.fullRate);
      usedRate = true;
    }
  }
  if (turnCmd === null) turnCmd = deadZoneCurve(dGamma, GYRO.deadTilt, GYRO.fullTilt);

  if (fresh && gyro.pitchCh) {
    const pv = gyro.rate[gyro.pitchCh];
    if (typeof pv === 'number' && isFinite(pv)) {
      gyro.sPitch += (gyro.pitchSign * pv - gyro.sPitch) * kk;
      pitchCmd = deadZoneCurve(gyro.sPitch, GYRO.deadRate, GYRO.fullRate);
      usedRate = true;
    }
  }
  if (pitchCmd === null) pitchCmd = deadZoneCurve(dBeta, GYRO.deadTilt, GYRO.fullTilt);

  gyro.mode = usedRate ? 'rate' : (gyro.lastOrientAt > 0 ? 'tilt' : 'none');
  gyro.lastTurnCmd = turnCmd; gyro.lastPitchCmd = pitchCmd;
  return { turnCmd, pitchCmd };
}

// ------------------------------------------------------------- flight controls
const vel = new THREE.Vector3();
function flyTo(rec) {
  const p = rec.mesh.position;
  if (viewMode === '2d') {
    state.view2d.cx = p.x; state.view2d.cz = p.z;
    state.view2d.zoom = Math.max(state.view2d.zoom, 3);
    applyOrtho();
    return;
  }
  state.flyingTo = { x: p.x, z: p.z, dist: 26000 };
}
function updateFlight(dt) {
  if (viewMode === '2d') { updateFlight2D(dt); return; }

  const boost = ((keys['shiftleft'] || keys['shiftright']) ? 3 : 1) *
                (state.touch.boost ? 3 : 1);
  const speed = 9000 * boost;

  let fwd = 0, side = 0, up = 0;
  if (keys['w'] || keys['arrowup']) fwd += 1;
  if (keys['s'] || keys['arrowdown']) fwd -= 1;
  if (keys['a'] || keys['arrowleft']) side -= 1;
  if (keys['d'] || keys['arrowright']) side += 1;
  if (keys['e'] || keys['r']) up += 1;
  if (keys['q'] || keys['f']) up -= 1;
  fwd += state.touch.fwd; side += state.touch.side; up += state.touch.up;

  // Gyro steering. The rotation rate is used when the device reports a fresh
  // and reliable one, otherwise the absolute tilt angle is used; both are
  // converted to a -1..1 command with a dead zone and a quadratic ramp, then
  // to a capped rate in degrees per second. This is what stops the camera
  // from snapping around when the phone is moved slightly.
  // Gyro = VIEW ORIENTATION ONLY.
  //
  // The sensor may rotate the camera (yaw / pitch) but it must NEVER move
  // it. Movement - forward, back, strafe, climb, descend - belongs to the
  // buttons and the keyboard only. Previously the gyro branch forced
  //   fwd = 1        (arcade flight: always moving)  and
  //   fwd += accel   (shake the phone to fly faster)
  // which made the camera fly forward, climb and descend on its own and
  // left the viewer stranded mid-air with no way to stop. With the gyro
  // enabled the position is exactly the same as with it disabled: the
  // camera stays where it is and only the view turns.
  const steer = gyroSteer(dt);
  if (steer) {
    const turnRate = THREE.MathUtils.degToRad(GYRO.maxTurn * gyro.sens) * steer.turnCmd;
    const pitchRate = THREE.MathUtils.degToRad(GYRO.maxPitch * gyro.sens) * steer.pitchCmd;
    yaw += turnRate * dt;
    pitch = THREE.MathUtils.clamp(pitch + pitchRate * dt, -MAXPITCH, MAXPITCH);
  }

  const dir = new THREE.Vector3();
  camera.getWorldDirection(dir);
  const flat = new THREE.Vector3(dir.x, 0, dir.z).normalize();
  const right = new THREE.Vector3().crossVectors(flat, new THREE.Vector3(0, 1, 0)).normalize();

  const target = new THREE.Vector3()
    .addScaledVector(flat, fwd * speed)
    .addScaledVector(right, side * speed)
    .addScaledVector(new THREE.Vector3(0, 1, 0), up * speed * 0.8);

  if (state.flyingTo) {
    const f = state.flyingTo;
    const cur = camera.position;
    const dx = f.x - cur.x, dz = f.z - cur.z;
    const d = Math.hypot(dx, dz);
    if (d < 1500) state.flyingTo = null;
    else {
      target.set(dx / d * speed, 0, dz / d * speed);
      const wantPitch = -Math.atan2(cur.y - (f.dist * 0.35), d);
      pitch += (THREE.MathUtils.clamp(wantPitch, -1.2, -0.18) - pitch) * Math.min(1, dt * 2.2);
    }
  }

  // damping: exponential approach to the target velocity
  const k = 1 - Math.exp(-dt * 4.5);
  vel.lerp(target, k);
  camera.position.addScaledVector(vel, dt);

  // Reaching the edge of the map: turn back towards the centre automatically
  // so a phone player never gets stuck against an invisible wall.
  const m = state.meta;
  const hw = m.world_metres.width / 2, hh = m.world_metres.height / 2;
  const nearEdge = Math.abs(camera.position.x) > hw * 0.93 || Math.abs(camera.position.z) > hh * 0.93;
  const headingOut = (camera.position.x * vel.x + camera.position.z * vel.z) > 0;
  if (nearEdge && headingOut) {
    // The camera looks along -Z rotated by yaw, so the yaw that points at the
    // map centre is atan2(x, z).
    const want = Math.atan2(camera.position.x, camera.position.z);
    let diff = ((want - yaw + Math.PI) % (Math.PI * 2) + Math.PI * 2) % (Math.PI * 2) - Math.PI;
    yaw += diff * Math.min(1, dt * 1.8);
  }
  camera.position.x = THREE.MathUtils.clamp(camera.position.x, -hw, hw);
  camera.position.z = THREE.MathUtils.clamp(camera.position.z, -hh, hh);

  // altitude clamp: stay above the local surface (terrain OR water) + clearance
  const ground = elevAt(m, elev_full, elevW, elevH, camera.position.x, camera.position.z) * VERT_EXAG;
  const wLvl = waterLevelAt(state.waterAnalysis, m, camera.position.x, camera.position.z);
  const surf = wLvl === null ? ground : wLvl * VERT_EXAG;
  const floorY = Math.max(ground, surf) + CLEARANCE;
  if (camera.position.y < floorY) { camera.position.y = floorY; vel.y = Math.max(vel.y, 0); }
  camera.position.y = Math.min(camera.position.y, 120000);

  camera.rotation.set(pitch, yaw, 0, 'YXZ');
}


// ------------------------------------------------------------ 2D top-down view
// The 2D view REUSES the same scene and the same data (one terrain, one
// water set), and only swaps the camera for an orthographic one looking
// straight down, north up. Low-end phones therefore keep the same vertex
// count as the 3D view.
function applyOrtho() {
  const g = state.meta.geo;
  const aspect = innerWidth / innerHeight;
  const fitH = Math.max(g.world_height_m, g.world_width_m / aspect);
  const halfH = (fitH / 2) / state.view2d.zoom;
  const halfW = halfH * aspect;
  orthoCam.left = -halfW; orthoCam.right = halfW;
  orthoCam.top = halfH; orthoCam.bottom = -halfH;
  orthoCam.near = 1; orthoCam.far = 900000;
  orthoCam.up.set(0, 0, -1);              // north (-Z) is up on screen
  orthoCam.position.set(state.view2d.cx, 400000, state.view2d.cz);
  orthoCam.lookAt(state.view2d.cx, 0, state.view2d.cz);
  orthoCam.updateProjectionMatrix();
}
function setViewMode(mode) {
  viewMode = mode;
  const btn = document.getElementById('btn_view');
  if (mode === '2d') {
    // Centre the flat map on where the 3D camera is, so switching views does
    // not teleport the listener to the middle of the country.
    state.view2d.cx = perspCam.position.x;
    state.view2d.cz = perspCam.position.z;
    camera = orthoCam;
    applyOrtho();
    updateFog();
    if (btn) btn.textContent = '3D 視角';
  } else {
    camera = perspCam;
    camera.rotation.order = 'YXZ';
    updateFog();
    if (btn) btn.textContent = '2D 俯視';
  }
  document.body.classList.toggle('view2d', mode === '2d');
}
function updateFlight2D(dt) {
  const g = state.meta.geo;
  const aspect = innerWidth / innerHeight;
  const fitH = Math.max(g.world_height_m, g.world_width_m / aspect);
  const halfH = (fitH / 2) / state.view2d.zoom;
  const speed = halfH * 1.6 * dt;
  let dx = 0, dz = 0;
  if (keys['w'] || keys['arrowup']) dz -= 1;
  if (keys['s'] || keys['arrowdown']) dz += 1;
  if (keys['a'] || keys['arrowleft']) dx -= 1;
  if (keys['d'] || keys['arrowright']) dx += 1;
  dx += state.touch.side; dz -= state.touch.fwd;
  state.view2d.cx = THREE.MathUtils.clamp(state.view2d.cx + dx * speed,
    -g.world_width_m / 2, g.world_width_m / 2);
  state.view2d.cz = THREE.MathUtils.clamp(state.view2d.cz + dz * speed,
    -g.world_height_m / 2, g.world_height_m / 2);
  applyOrtho();
}

// mouse-drag look
let dragging = false, lastX = 0, lastY = 0;
function initLook(canvas) {
  canvas.addEventListener('pointerdown', (e) => {
    dragging = true; lastX = e.clientX; lastY = e.clientY;
    // Remember where the press started, so a drag that ENDS on a marker is
    // not mistaken for a click on it (the check in initClick reads this).
    window.__downX = e.clientX;
    canvas.setPointerCapture(e.pointerId);
  });
  canvas.addEventListener('pointerup', () => { dragging = false; });
  canvas.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    const dx = e.clientX - lastX, dy = e.clientY - lastY;
    lastX = e.clientX; lastY = e.clientY;
    if (viewMode === '2d') {
      // Pan the map: dragging right moves the view west, dragging down moves
      // the view south (the map does not rotate in 2D mode).
      const g = state.meta.geo;
      const wpp = (orthoCam.right - orthoCam.left) / innerWidth;
      state.view2d.cx = THREE.MathUtils.clamp(state.view2d.cx - dx * wpp,
        -g.world_width_m / 2, g.world_width_m / 2);
      state.view2d.cz = THREE.MathUtils.clamp(state.view2d.cz - dy * wpp,
        -g.world_height_m / 2, g.world_height_m / 2);
      applyOrtho();
      return;
    }
    yaw -= dx * 0.0035;
    // negative pitch = looking DOWN, so dragging the mouse DOWN must make the
    // pitch more negative (look further down at the ground).
    pitch = THREE.MathUtils.clamp(pitch - dy * 0.0030, -MAXPITCH, MAXPITCH);
  });
  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    if (viewMode === '2d') {
      state.view2d.zoom = THREE.MathUtils.clamp(
        state.view2d.zoom * (e.deltaY < 0 ? 1.15 : 0.87), 0.4, 16);
      applyOrtho();
      return;
    }
    camera.position.y = Math.max(camera.position.y - e.deltaY * 12, 200);
  }, { passive: false });
}

// click a marker -> fly there
const ray = new THREE.Raycaster();
function initClick(canvas) {
  canvas.addEventListener('click', (e) => {
    if (Math.abs(e.clientX - (window.__downX ?? e.clientX)) > 6) return;
    const ndc = new THREE.Vector2((e.clientX / innerWidth) * 2 - 1, -(e.clientY / innerHeight) * 2 + 1);
    ray.setFromCamera(ndc, camera);
    const hit = ray.intersectObjects(state.markers.map((m) => m.mesh), false)[0];
    if (hit && hit.object.userData.rec) flyTo(hit.object.userData.rec);
  });
}

// ------------------------------------------------------------------- HUD/labels
const hud = {};
function initHud() {
  ['alt', 'gps', 'speed', 'fps'].forEach((k) => hud[k] = document.getElementById(k));
}
let ndc = new THREE.Vector3();
function updateLabels() {
  const Wm = innerWidth, Hm = innerHeight;
  for (const rec of state.markers) {
    ndc.copy(rec.world).project(camera);
    const behind = ndc.z > 1;
    if (behind || Math.abs(ndc.x) > 1.25 || Math.abs(ndc.y) > 1.25) { rec.el.style.display = 'none'; continue; }
    const x = (ndc.x * 0.5 + 0.5) * Wm, y = (-ndc.y * 0.5 + 0.5) * Hm;
    const d = viewMode === '2d'
      ? Math.hypot(rec.world.x - state.view2d.cx, rec.world.z - state.view2d.cz)
      : camera.position.distanceTo(rec.world);
    rec.el.style.display = 'block';
    rec.el.style.transform = `translate(${x.toFixed(1)}px, ${y.toFixed(1)}px) translate(-50%, -130%)`;
    rec.el.style.opacity = String(Math.max(0.25, Math.min(1, 90000 / d)));
    rec.el.style.zIndex = String(1000 - Math.round(d / 100));
  }
}

let cursorGeo = { lat: NaN, lon: NaN };
// --------------------------------------------------------------- compass
// The compass must follow the direction the camera is ACTUALLY looking at,
// otherwise it always claims "north" no matter where the map is turned.
// The needle points at the current bearing on a north-up dial and the label
// spells out the cardinal point plus the bearing in degrees.
const CARDINALS = ['北', '東北', '東', '東南', '南', '西南', '西', '西北'];
const compassNeedle = document.querySelector('#north .needle');
const compassText = document.querySelector('#north .t');
const compassDir = new THREE.Vector3();
let compassLastLabel = '';
function updateCompass() {
  if (!compassNeedle || !compassText) return;
  let bearing = 0;
  if (viewMode !== '2d') {
    // world frame: +X is east, -Z is north.
    camera.getWorldDirection(compassDir);
    bearing = Math.atan2(compassDir.x, -compassDir.z) * 180 / Math.PI;
    if (bearing < 0) bearing += 360;
    if (bearing >= 360) bearing -= 360;
  }
  const deg = Math.round(bearing) % 360;
  const label = CARDINALS[Math.round(bearing / 45) % 8] + ' ' +
                String(deg).padStart(3, '0') + '°';
  if (label !== compassLastLabel) {
    compassText.textContent = label;
    compassLastLabel = label;
  }
  compassNeedle.style.transform = 'rotate(' + bearing.toFixed(1) + 'deg)';
}

function updateHud(dt) {
  const p = camera.position;
  if (viewMode === '2d') {
    const g = worldToGeo(state.meta, state.view2d.cx, state.view2d.cz);
    hud.alt.textContent = '2D 俯視';
    hud.gps.textContent = g.lat.toFixed(4) + ', ' + g.lon.toFixed(4);
    hud.speed.textContent = '-';
    hud.fps.textContent = (1 / dt).toFixed(0);
    return;
  }
  const ground = elevAt(state.meta, elev_full, elevW, elevH, p.x, p.z);
  hud.alt.textContent = Math.round(p.y / VERT_EXAG) + ' m';
  hud.gps.textContent = isFinite(cursorGeo.lat)
    ? cursorGeo.lat.toFixed(4) + ', ' + cursorGeo.lon.toFixed(4)
    : worldToGeo(state.meta, p.x, p.z).lat.toFixed(4) + ', ' + worldToGeo(state.meta, p.x, p.z).lon.toFixed(4);
  // horizontal speed in true ground metres (the world frame is stretched)
  const g2 = worldToGeo(state.meta, p.x, p.z);
  const vTrue = Math.hypot(vel.x, vel.z) * Math.cos(g2.lat * Math.PI / 180);
  hud.speed.textContent = Math.round(vTrue) + ' m/s';
  hud.fps.textContent = (1 / dt).toFixed(0);
}

// cursor -> ground lat/lon via ray against the terrain mesh
function initCursorReadout(canvas) {
  // The raycast is O(triangles) against a ~1.4 M triangle mesh, so it must not
  // run once per pointer event (60-120 Hz).  It is coalesced into one raycast
  // per animation frame instead, and skipped entirely on touch devices, where
  // there is no hover and the readout is not shown.
  let pending = null, queued = false;
  const flush = () => {
    queued = false;
    const p = pending; pending = null;
    if (!p) return;
    const n = new THREE.Vector2((p.x / innerWidth) * 2 - 1, -(p.y / innerHeight) * 2 + 1);
    ray.setFromCamera(n, camera);
    const hit = ray.intersectObject(state.mesh, false)[0];
    if (hit) cursorGeo = worldToGeo(state.meta, hit.point.x, hit.point.z);
  };
  canvas.addEventListener('pointermove', (e) => {
    if (e.pointerType === 'touch') return;
    pending = {x: e.clientX, y: e.clientY};
    if (!queued) { queued = true; requestAnimationFrame(flush); }
  });
}

// ------------------------------------------------------------------- scale bar
// The bar must report TRUE ground metres, because the Hong Kong overlay is
// drawn at true ground scale and the two have to agree.
//
// Two traps are avoided here:
//  1. The map frame is a Web-Mercator strip: world metres are NOT ground
//     metres (they are stretched by 1/cos(lat)), so a world-metre scale bar
//     would overstate every distance by ~18%.
//  2. The vertical axis is exaggerated VERT_EXAG times, and the ground under
//     the view centre is not at sea level, so "altitude / tan(pitch)" is
//     wrong as well.
//
// So the bar is measured, not derived: the view ray is marched against the
// terrain to find the ground point under the screen centre, two ground
// points either side of it are projected to screen pixels, and the TRUE
// geodesic distance between them (haversine on their lat/lon) is divided by
// their pixel distance. That is correct at any pitch, altitude, zoom or
// vertical exaggeration, and it is exactly the number a listener reads off
// the map.
function haversineM(a, b) {
  const R = 6371008.8, toRad = (x) => x * Math.PI / 180;
  const dLat = toRad(b.lat - a.lat), dLon = toRad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
function terrainSurfaceY(x, z) {
  const e = elevAt(state.meta, elev_full, elevW, elevH, x, z);
  return Math.max(e, -500) * VERT_EXAG;
}
// the ground point hit by the camera's central ray
function groundPointUnderCentre(cam) {
  const dir = new THREE.Vector3();
  cam.getWorldDirection(dir);
  if (dir.y > -0.02) return null;                 // looking up / at the horizon
  const o = cam.position;
  let tPrev = 0, t = 200;
  for (let i = 0; i < 600; i++) {
    const x = o.x + dir.x * t, y = o.y + dir.y * t, z = o.z + dir.z * t;
    if (y <= terrainSurfaceY(x, z)) {
      let lo = tPrev, hi = t;
      for (let k = 0; k < 30; k++) {
        const mid = (lo + hi) / 2;
        const mx = o.x + dir.x * mid, my = o.y + dir.y * mid, mz = o.z + dir.z * mid;
        if (my <= terrainSurfaceY(mx, mz)) hi = mid; else lo = mid;
      }
      const ft = (lo + hi) / 2;
      return new THREE.Vector3(o.x + dir.x * ft, o.y + dir.y * ft, o.z + dir.z * ft);
    }
    tPrev = t;
    t += Math.max(150, t * 0.02);
    if (t > 600000) break;
  }
  return null;
}
// true ground metres covered by one screen pixel at the centre of the view
function groundMetresPerPixel() {
  const cam = camera;
  let hit;
  if (cam.isOrthographicCamera) {
    // The flat map has no central ray to march: the ground point under the
    // middle of the screen is the map centre itself.
    hit = new THREE.Vector3(state.view2d.cx, 0, state.view2d.cz);
  } else {
    hit = groundPointUnderCentre(cam);
  }
  if (!hit) return null;
  // horizontal screen-right direction in world space
  const right = new THREE.Vector3().setFromMatrixColumn(cam.matrixWorld, 0);
  right.y = 0;
  if (right.lengthSq() < 1e-9) right.set(1, 0, 0);
  right.normalize();
  const step = 1000;                               // world metres
  const mk = (sgn) => {
    const x = hit.x + right.x * step * sgn, z = hit.z + right.z * step * sgn;
    return new THREE.Vector3(x, terrainSurfaceY(x, z), z);
  };
  const a = mk(-1), b = mk(1);
  const pa = a.clone().project(cam), pb = b.clone().project(cam);
  const px = Math.hypot((pb.x - pa.x) * innerWidth / 2, (pb.y - pa.y) * innerHeight / 2);
  if (!(px > 0.05)) return null;
  const trueM = haversineM(worldToGeo(state.meta, a.x, a.z), worldToGeo(state.meta, b.x, b.z));
  if (!(trueM > 0)) return null;
  return trueM / px;
}
function updateScaleBar() {
  const mPerPx = groundMetresPerPixel();
  if (!mPerPx || !isFinite(mPerPx) || mPerPx <= 0) return;
  const want = mPerPx * innerWidth * 0.18;
  const nice = [1, 2, 5, 10, 20, 50, 100];
  let km = 1; for (const n of nice) { if (n * 1000 <= want) km = n; }
  document.getElementById('scalebar').style.width = (km * 1000 / mPerPx).toFixed(0) + 'px';
  document.getElementById('scaletext').textContent = km + ' km';
}


// ------------------------------------------------------------------------ main
let elev_full, elevW, elevH;
async function main() {
  const { meta, elev, W, H } = await loadElevJson();
  state.meta = meta; elev_full = elev; elevW = W; elevH = H;

  initThree();
  buildTerrain(meta, elev, W, H);

  // Water bodies: authoritative per-pixel surface raster (Dead Sea -401 m,
  // Sea of Galilee -209 m, Mediterranean 0 m). Missing file must not kill the app.
  try {
    const water = await loadWaterRaster();
    state.waterAnalysis = water;          // set BEFORE building meshes: rivers need it
    // The raster surface is only a fallback. The vector outline
    // (water_vector.json, triangulated with earcut) gives a clean shoreline;
    // building the surface from the raster gives a 153 m staircase and stray
    // inland cells, so the vector mesh replaces it whenever it is available.
    const vecMesh = await buildWaterVectorMesh(meta);
    if (!vecMesh) buildWaterMesh(water, meta);
  } catch (err) {
    console.error('water raster failed:', err);
    state.waterAnalysis = null;
    const f = document.getElementById('fatal');
    if (f) {
      f.textContent = 'WARNING: water raster unavailable (' + err.message + ')';
      f.style.display = 'block';
      // The app is fully usable without the raster, so the banner must not
      // sit over the map for the whole session.  It is dismissable and it
      // fades out on its own after 8 s.
      f.style.cursor = 'pointer';
      f.title = '按一下關閉';
      const dismiss = () => { f.style.display = 'none'; f.removeEventListener('click', dismiss); };
      f.addEventListener('click', dismiss);
      setTimeout(dismiss, 8000);
    }
  }

  // Vector coastline + vector rivers. These are SEPARATE from the water raster:
  // a coastline is a vector fact, and a river is far narrower than one DEM pixel.
  try {
    const coast = await (await fetch(COAST_URL)).json();
    state.shoreline = buildShoreline(coast, meta);
    state.coastInfo = { sea_runs: (coast.sea_runs || []).length,
                        lakes: (coast.lakes || []).map(l => ({ name: l.name, level_m: l.level_m,
                                                               segments: (l.segments || []).length })) };
  } catch (err) {
    console.error('coastline failed:', err);
    state.shoreline = null; state.coastInfo = null;
  }
  try {
    const riv = await (await fetch(RIVERS_URL)).json();
    state.rivers = riv.rivers || [];
    state.riverMesh = buildRiverMesh(state.rivers, meta);
    state.riverInfo = { source: riv.source, count: state.rivers.length,
                        total_km: Math.round(state.rivers.reduce((a, r) => a + r.length_m, 0) / 1000),
                        vertices: state.riverMesh ? state.riverMesh.geometry.attributes.position.count : 0 };
  } catch (err) {
    console.error('rivers failed:', err);
    state.riverMesh = null; state.rivers = []; state.riverInfo = null;
  }

  state.sites = (await (await fetch(SITES_URL)).json()).sites;
  // The panel header used to hard-code "16 sites", which silently lies as
  // soon as a site is added or removed.
  {
    const hdr = document.querySelector('#sites h2 small');
    if (hdr) hdr.textContent = state.sites.length + ' sites';
  }
  buildMarkers(meta, state.sites);

  // Hong Kong comparison overlay (optional, toggled from the HUD).
  await loadHKMeta();
  buildHKOverlay();

  // start: tilted aerial view over central Israel (near Jerusalem/Samaria)
  const start = geoToWorld(meta, 32.05, 35.15);
  camera.position.set(start.x, 26000, start.z + 42000);
  pitch = -THREE.MathUtils.degToRad(57); yaw = 0;
  camera.rotation.set(pitch, yaw, 0, 'YXZ');

  initLook(document.getElementById('scene'));
  initClick(document.getElementById('scene'));
  initCursorReadout(document.getElementById('scene'));
  initHud();

  // HUD buttons: HK overlay / 2D-3D switch / gyroscope / calibrate / boost.
  const btnHK = document.getElementById('btn_hk');
  if (btnHK) btnHK.addEventListener('click', () => toggleHKOverlay());
  const btnView = document.getElementById('btn_view');
  if (btnView) btnView.addEventListener('click', () =>
    setViewMode(viewMode === '2d' ? '3d' : '2d'));
  const btnGyro = document.getElementById('btn_gyro');
  if (btnGyro) btnGyro.addEventListener('click', () => {
    if (gyro.active) {
      gyro.active = false;
      document.body.classList.remove('gyro-on');
      btnGyro.textContent = '感應器：關';
      toast('感應器已關閉');
    } else enableGyro();
  });
  const btnCal = document.getElementById('btn_cal');
  if (btnCal) btnCal.addEventListener('click', () => gyroCalibrate());
  const btnSens = document.getElementById('btn_sens');
  if (btnSens) {
    btnSens.textContent = '靈敏度：' + gyroSensName;
    btnSens.addEventListener('click', () => {
      const order = ['低', '中', '高'];
      gyroSetSens(order[(order.indexOf(gyroSensName) + 1) % order.length]);
    });
  }

  // Side panels are drawers on a phone: hidden by default, opened with the
  // edge handle, closed with the handle or the X inside the panel.
  const body = document.body;
  const drawer = (tab, cls, panel) => {
    const t = document.getElementById(tab), p = document.getElementById(panel);
    const toggle = () => {
      const on = body.classList.toggle(cls);
      if (p) p.classList.toggle('open', on);
    };
    if (t) t.addEventListener('click', toggle);
    return toggle;
  };
  const toggleLeft = drawer('tab_left', 'show-left', 'hud');
  drawer('tab_right', 'show-right', 'sites');
  const closeHud = document.getElementById('close_hud');
  if (closeHud) closeHud.addEventListener('click', () => {
    body.classList.remove('show-left');
  });
  const closeSites = document.getElementById('close_sites');
  if (closeSites) closeSites.addEventListener('click', () => {
    body.classList.remove('show-right');
  });
  // Tapping the map closes an open drawer (but never the one you just opened).
  // NOTE: do not name this `scene` — that would shadow the module-level three.js
  // scene inside main() and break renderer.render().
  const canvasEl = document.getElementById('scene');
  if (canvasEl) canvasEl.addEventListener('pointerdown', () => {
    body.classList.remove('show-left', 'show-right');
  });
  // ONE Boost control only.  The same button element is moved between the top
  // toolbar (pointer devices) and the right-hand thumb cluster (touch
  // devices), so "加速" can never show up twice at the same time.
  const btnBoost = document.getElementById('btn_boost');
  const padSide = document.getElementById('padside');
  const controlsEl = document.getElementById('controls');
  function placeBoost() {
    if (!btnBoost) return;
    const host = document.body.classList.contains('touch') ? padSide : controlsEl;
    if (host && btnBoost.parentElement !== host) host.appendChild(btnBoost);
  }
  const boostInPad = () => !!btnBoost && btnBoost.parentElement === padSide;
  function boostShow(on) {
    state.touch.boost = !!on;
    if (!btnBoost) return;
    btnBoost.classList.toggle('on', state.touch.boost);
    btnBoost.setAttribute('aria-pressed', state.touch.boost ? 'true' : 'false');
  }
  placeBoost();
  addEventListener('resize', placeBoost);
  if (btnBoost) {
    // In the thumb cluster the button is hold-to-boost (the finger is busy
    // steering with the other hand); in the toolbar it is a latching toggle.
    btnBoost.addEventListener('pointerdown', (e) => {
      if (!boostInPad()) return;
      e.preventDefault();
      try { btnBoost.setPointerCapture(e.pointerId); } catch (_) {}
      boostShow(true);
    });
    const release = () => { if (boostInPad()) boostShow(false); };
    btnBoost.addEventListener('pointerup', release);
    btnBoost.addEventListener('pointercancel', release);
    btnBoost.addEventListener('lostpointercapture', release);
    btnBoost.addEventListener('click', () => {
      if (boostInPad()) return;          // handled by press-and-hold
      boostShow(!state.touch.boost);
      toast(state.touch.boost ? '加速：開' : '加速：關');
    });
  }

  // Cross-shaped virtual D-pad (left of the screen).  ONE control with four
  // direction zones: the finger position inside the cross decides the axis,
  // so the finger can slide between the zones like a game pad.  The zones
  // reuse the existing forward / side flight semantics, and the axis values
  // are added to the keyboard / gyro commands, so all three can be used
  // together.
  const dpad = document.getElementById('dpad');
  if (dpad) {
    const arms = {
      u: dpad.querySelector('.arm-u'),
      d: dpad.querySelector('.arm-d'),
      l: dpad.querySelector('.arm-l'),
      r: dpad.querySelector('.arm-r'),
    };
    // The visible control is a plus: a vertical arm (forward / back) and a
    // horizontal arm (left / right) meeting in a hub.  The hit test follows
    // exactly that shape, so what the finger touches is what the pad shows.
    const ARM = 22;               // half width of one arm, in CSS px
    let dpadDown = false;
    function dpadZone(e) {
      const r = dpad.getBoundingClientRect();
      const dx = e.clientX - (r.left + r.width / 2);
      const dy = e.clientY - (r.top + r.height / 2);
      const onVertical = Math.abs(dx) <= ARM;
      const onHorizontal = Math.abs(dy) <= ARM;
      let fwd = 0, side = 0;
      if (onVertical && onHorizontal) {
        // inside the hub: neutral
      } else if (onVertical) {
        fwd = dy < 0 ? 1 : -1;                 // up = forward, down = back
      } else if (onHorizontal) {
        side = dx < 0 ? -1 : 1;                // left / right = strafe
      } else {
        // a corner of the bounding box that is not on the plus: use the
        // nearer arm, so the pad never feels dead.
        if (Math.abs(dy) >= Math.abs(dx)) fwd = dy < 0 ? 1 : -1;
        else side = dx < 0 ? -1 : 1;
      }
      return { fwd, side };
    }
    function dpadApply(e) {
      const z = dpadZone(e);
      state.touch.fwd = z.fwd;
      state.touch.side = z.side;
      for (const k in arms) {
        if (!arms[k]) continue;
        const on = (k === 'u' && z.fwd > 0) || (k === 'd' && z.fwd < 0) ||
                   (k === 'l' && z.side < 0) || (k === 'r' && z.side > 0);
        arms[k].classList.toggle('on', on);
      }
      dpad.classList.toggle('pressed', z.fwd !== 0 || z.side !== 0);
    }
    function dpadRelease() {
      dpadDown = false;
      state.touch.fwd = 0;
      state.touch.side = 0;
      for (const k in arms) if (arms[k]) arms[k].classList.remove('on');
      dpad.classList.remove('pressed');
    }
    dpad.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      dpadDown = true;
      try { dpad.setPointerCapture(e.pointerId); } catch (_) {}
      dpadApply(e);
    });
    dpad.addEventListener('pointermove', (e) => {
      if (!dpadDown) return;
      e.preventDefault();
      dpadApply(e);
    });
    dpad.addEventListener('pointerup', dpadRelease);
    dpad.addEventListener('pointercancel', dpadRelease);
    dpad.addEventListener('lostpointercapture', dpadRelease);
  }

  // Remaining touch buttons (altitude up / down): same axes as the keyboard.
  document.querySelectorAll('[data-touch]').forEach((el) => {
    const axis = el.dataset.touch;      // fwd/back/left/right/up/down/boost
    const set = (v) => {
      if (axis === 'boost') state.touch.boost = !!v;
      else if (axis === 'fwd') state.touch.fwd = v;
      else if (axis === 'back') state.touch.fwd = -v;
      else if (axis === 'left') state.touch.side = -v;
      else if (axis === 'right') state.touch.side = v;
      else if (axis === 'up') state.touch.up = v;
      else if (axis === 'down') state.touch.up = -v;
      el.classList.toggle('pressed', !!v);
    };
    el.addEventListener('pointerdown', (e) => {
      e.preventDefault(); el.setPointerCapture(e.pointerId); set(1);
    });
    el.addEventListener('pointerup', () => set(0));
    el.addEventListener('pointercancel', () => set(0));
    el.addEventListener('pointerleave', () => set(0));
  });

  addEventListener('keydown', (e) => {
    keys[e.key.toLowerCase()] = true;
    if (['arrowup','arrowdown','arrowleft','arrowright',' '].includes(e.key.toLowerCase())) e.preventDefault();
    if (e.key.toLowerCase() === 'h') document.body.classList.toggle('nohelp');
    if (e.key.toLowerCase() === 'm') toggleHKOverlay();
    if (e.key.toLowerCase() === 'v') setViewMode(viewMode === '2d' ? '3d' : '2d');
  });
  addEventListener('keyup', (e) => { keys[e.key.toLowerCase()] = false; });

  document.getElementById('legend').innerHTML = RAMP.map(([e, c]) =>
    `<li><i style="background:rgb(${c.map(v => Math.round(v * 255)).join(',')})"></i>${e} m</li>`).join('');
  document.getElementById('exag').textContent = VERT_EXAG + 'x';

  const clock = new THREE.Clock();
  let acc = 0, frames = 0;
  function loop() {
    requestAnimationFrame(loop);
    const dt = Math.min(clock.getDelta(), 0.1);
    updateFlight(dt);
    updateRiverScale();          // keep rivers >= RIVER_MIN_PX wide on screen
    renderer.render(scene, camera);
    updateCompass();
    updateLabels();
    updateScaleBar();
    acc += dt; frames++;
    if (acc > 0.25) { updateHud(acc / frames); acc = 0; frames = 0; }
  }
  loop();

  // expose a handle for automated verification
  window.__israel3d = { THREE, scene, camera, renderer, state, elevAt: () => elevAt(state.meta, elev_full, elevW, elevH, camera.position.x, camera.position.z),
    // Move the camera to a lon/lat at a given altitude and look direction.
    // The app owns pitch/yaw as module state and rewrites camera.rotation
    // every frame, so setting camera.rotation directly is silently undone.
    setView: (lon, lat, alt, pitchDeg, yawDeg) => {
      const w = geoToWorld(state.meta, lat, lon);
      state.flyingTo = null;
      if (viewMode === '2d') {
        // In the flat view there is no camera to fly: move the map centre.
        state.view2d.cx = w.x; state.view2d.cz = w.z;
        applyOrtho();
        return { x: Math.round(w.x), y: alt, z: Math.round(w.z) };
      }
      camera.position.set(w.x, alt, w.z);
      pitch = THREE.MathUtils.clamp(THREE.MathUtils.degToRad(pitchDeg), -MAXPITCH, -0.05);
      yaw = THREE.MathUtils.degToRad(yawDeg);
      camera.rotation.set(pitch, yaw, 0, 'YXZ');
      return { x: Math.round(w.x), y: alt, z: Math.round(w.z) };
    },
    setViewMode: (m) => setViewMode(m),
    // Place the camera so that the ground point under the CENTRE of the screen
    // is the given lat/lon.
    //
    // The map view links back with the point it is showing (the ground under
    // the screen centre).  If the flight app put the CAMERA at that lat/lon
    // instead, the user would be looking at a place ~38 km further on, and
    // every round trip 3D -> map -> 3D would drift further from where they
    // started.  So the arrival has to use the same convention as the link:
    // solve for the camera position whose central ray hits the target.
    setLookAtView: (lon, lat, alt, pitchDeg, yawDeg) => {
      const w = geoToWorld(state.meta, lat, lon);
      state.flyingTo = null;
      if (viewMode === '2d') {
        state.view2d.cx = w.x; state.view2d.cz = w.z;
        applyOrtho();
        return {x: Math.round(w.x), y: alt, z: Math.round(w.z)};
      }
      pitch = THREE.MathUtils.clamp(THREE.MathUtils.degToRad(pitchDeg), -MAXPITCH, -0.05);
      yaw = THREE.MathUtils.degToRad(yawDeg);
      camera.position.set(w.x, alt, w.z);
      camera.rotation.set(pitch, yaw, 0, 'YXZ');
      // Shifting the camera horizontally moves the look-at point by about the
      // same amount, so a few iterations converge on the target.
      for (let i = 0; i < 8; i++) {
        camera.updateMatrixWorld(true);
        const hit = groundPointUnderCentre(camera);
        if (!hit) break;
        const err = Math.hypot(hit.x - w.x, hit.z - w.z);
        if (err < 2) break;
        camera.position.x += (w.x - hit.x);
        camera.position.z += (w.z - hit.z);
      }
      camera.updateMatrixWorld(true);
      return {x: Math.round(camera.position.x), y: alt, z: Math.round(camera.position.z)};
    },
    // The active camera changes when the view switches between 3D and 2D, so
    // expose it through a getter instead of a snapshot taken at startup.
    getCamera: () => camera,
    // Terrain elevation (real metres, not exaggerated) at a world position.
    elevAtWorld: (x, z) => elevAt(state.meta, elev_full, elevW, elevH, x, z),
    // The ground point under the CENTRE of the screen, as {lat, lon}.
    // This is what "where am I looking at" means to a user; the camera
    // position is a different place (it is above and behind that point), and
    // at the boot altitude the two are ~14 km apart.
    lookAt: () => {
      if (viewMode === '2d') {
        const g2 = worldToGeo(state.meta, state.view2d.cx, state.view2d.cz);
        return {lat: g2.lat, lon: g2.lon};
      }
      const hit = groundPointUnderCentre(camera);
      if (!hit) return null;
      const g3 = worldToGeo(state.meta, hit.x, hit.z);
      return {lat: g3.lat, lon: g3.lon};
    },
    toggleHK: (on) => toggleHKOverlay(on),
    viewMode: () => viewMode,
    gyroReset: () => { gyroResetDetection(); return true; },
    gyroReport: () => ({
      active: gyro.active, mode: gyro.mode,
      beta: gyro.beta, gamma: gyro.gamma,
      dBeta: gyro.dBeta, dGamma: gyro.dGamma,
      turnCh: gyro.turnCh, pitchCh: gyro.pitchCh,
      turnSign: gyro.turnSign, pitchSign: gyro.pitchSign,
      turnCorr: gyro.turnCorr, pitchCorr: gyro.pitchCorr,
      turn2Score: gyro.turn2S, pitch2Score: gyro.pitch2S,
      refSdG: Math.sqrt(Math.max(0, gyro.mGG - gyro.mG * gyro.mG)),
      refSdB: Math.sqrt(Math.max(0, gyro.mBB - gyro.mB * gyro.mB)),
      rateFresh: (performance.now() - gyro.rateAt) <= GYRO.rateStaleMs,
      rate: { ...gyro.rate },
      sRoll: gyro.sRoll, sPitch: gyro.sPitch,
      accel: gyro.accel, base: gyro.base,
      sens: gyro.sens, sensName: gyroSensName,
      motionSeen: gyro.motionSeen,
      lastTurnCmd: gyro.lastTurnCmd, lastPitchCmd: gyro.lastPitchCmd,
    }),
    hkReport: () => ({
      visible: !!(state.hkOverlay && state.hkOverlay.visible),
      meta: state.hkMeta,
      repeat: state.hkOverlay
        ? [state.hkOverlay.material.map.repeat.x, state.hkOverlay.material.map.repeat.y] : null,
      offset: state.hkOverlay
        ? [state.hkOverlay.material.map.offset.x, state.hkOverlay.material.map.offset.y] : null,
      scaleText: document.getElementById('scaletext').textContent,
      scalePx: document.getElementById('scalebar').style.width,
      metresPerPixel: groundMetresPerPixel(),
    }),
    waterVectorReport: () => state.waterVectorReport || null,
    waterReport: () => state.waterAnalysis ? (state.waterAnalysis.meta.bodies || null) : null,
    riverReport: () => state.riverInfo || null,
    coastReport: () => state.coastInfo || null,
    sceneCounts: () => {
      let meshes = 0, lines = 0, verts = 0;
      scene.children.forEach(o => {
        if (o.isMesh) { meshes++; if (o.geometry && o.geometry.attributes.position) verts += o.geometry.attributes.position.count; }
        if (o.isLineSegments || o.isLine) { lines++; if (o.geometry && o.geometry.attributes.position) verts += o.geometry.attributes.position.count; }
      });
      return { meshes, lines, verts };
    } };
  document.body.classList.add('ready');
}
main().catch((err) => {
  document.getElementById('fatal').textContent = 'FATAL: ' + (err && err.stack ? err.stack : err);
  document.getElementById('fatal').style.display = 'block';
  console.error(err);
});
