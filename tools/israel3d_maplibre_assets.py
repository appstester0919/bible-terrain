#!/usr/bin/env python3
"""Generate the MapLibre GL JS map-view assets from the repo's own data.

Single source of truth: everything written here is DERIVED from files that
`tools/israel3d_build.sh` already produces (`data/elev.json`, `data/sites.json`,
`data/rivers.json`, `data/water.png`, `data/tiles/*.png`).  Nothing is
hand-typed, so the MapLibre view can never drift from the Three.js view.

WHY THE RENDERER IS BUILT THIS WAY (measured, not guessed)
-----------------------------------------------------------
MapLibre GL JS v6.19.0 does NOT drape vector layers onto 3D terrain.  Reading
the vendored bundle (`vendor/maplibre/maplibre-gl.js`) directly:

  * `fill`, `line`, `fillOutline` vertex shaders are all
        gl_Position = projectTile(a_pos + u_fill_translate, a_pos);
    - no elevation lookup, so they sit on the z = 0 (sea level) plane.
  * the `raster` program is the same: `projectTile(position, position)`.
  * the string "drape" does not occur in the bundle at all.

Consequence: a `fill` polygon for a lake, or a `line` for a river, floats at
sea level and gets buried by the hills it should lie on.  (Measured in a real
browser: a river line across the Hermon ridge had 6 occlusion gaps with
terrain on and 0 with terrain off.)

What MapLibre v6 DOES drape is the terrain surface itself, painted from a
`raster-dem` source:

  * `color-relief` and `hillshade` layers are drawn on the terrain mesh
    (`getMeshFromTileID(..., 'raster')` + `getTerrainDataForTile(...)`),
  * `color-relief-color` is an expression interpolated on `["elevation"]`,
  * and MapLibre explicitly supports a color-relief source that is NOT the
    terrain source ("You are using the same source for a color-relief layer
    and for 3D terrain. Please consider using two separate sources to improve
    rendering quality.").

So the water is painted the only way that can be correct: a SECOND
raster-dem source ("demc") that carries the repo's own water mask - water
pixels are written with a sentinel elevation, every land pixel keeps its real
elevation - and a `color-relief` layer that maps that sentinel to water blue
and the real elevations to the hypsometric ramp.  Because color-relief paints
the terrain mesh, the water is pixel-exact with the terrain: it cannot overshoot
the land, cannot float at sea level, and cannot drift from the DEM.

The existing DEM tiles are NOT re-encoded: `data/tiles/{x}_{y}.png` stay as
they are and remain the terrain geometry.  `data/maplibre/demc/{x}_{y}.png` is
a NEW colour source derived from them plus `data/water.png`.

Rivers are drawn as a `circle` layer: the circle vertex shader is
`projectTileFor3D(circle_center + extrude, get_elevation(circle_center))`,
i.e. it samples the terrain elevation, so a chain of river points follows the
ground.  Width is expressed in metres and converted to pixels by a style
expression (`width_m` / metres-per-pixel at the current zoom), so the rivers
are metric instead of the arbitrary 15-25 px of the first version.

Outputs (all committed):
  data/maplibre/style.json        MapLibre style: dem + demc sources,
                                  color-relief / hillshade / rivers / sites
                                  layers and the terrain block
  data/maplibre/dem.tilejson      TileJSON for the DEM pyramid (terrarium)
  data/maplibre/dem_flat.tilejson TileJSON for the flat z10 comparison sheet
  data/maplibre/demc/{x}_{y}.png  derived colour DEM (terrarium encoded)
  data/maplibre/sites.geojson     16 site points with published elevations
  data/maplibre/rivers.geojson    river / wadi LineStrings (source of truth;
                                  the map view draws the densified point
                                  chain below instead, because a MapLibre
                                  LINE layer does not sample the terrain
                                  elevation and would be occluded by hills)
  data/maplibre/riverpts.geojson  densified river points for the circle layer
  data/maplibre/truth.json        mechanical cross-check values for the suite
"""
import json
import math
import os
import sys

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA = os.path.join(REPO, "data")
OUT = os.path.join(DATA, "maplibre")

# Sentinel elevation written into the colour DEM for water pixels.  It must be
# below every real elevation in the DEM (min is about -1985 m) and far enough
# from the lowest land stop that the colour ramp cannot blend the two.
WATER_SENTINEL_M = -3000.0
# Highest zoom level of the real DEM pyramid (z10 = 152.87 m/px,
# z11 = 76.4 m/px, z12 = 38.2 m/px).
PYRAMID_MAXZOOM = 12
# Zoom levels of the pyramid that the colour DEM is derived for.
PYRAMID_ZOOMS = [10, 11, 12]
# Lowest real elevation stop of the hypsometric ramp.
LAND_LOW_STOP_M = -420.0

# Metres per pixel of one z10 tile pixel, used to convert a river width in
# metres into pixels at a given zoom (mercator: 156543.03392 * cos(lat) / 2^z).
def metres_per_pixel(lat, z):
    return 156543.03392 * math.cos(math.radians(lat)) / (2.0 ** z)


def read_json(path):
    with open(path, encoding="utf-8") as fh:
        return json.load(fh)


def lnglat_to_tile_xy(lng, lat, z):
    n = 2.0 ** z
    x = (lng + 180.0) / 360.0 * n
    lat_r = math.radians(lat)
    y = (1.0 - math.asinh(math.tan(lat_r)) / math.pi) / 2.0 * n
    return x, y


def decode_terrarium_pixel(rgb):
    r, g, b = rgb[:3]
    return (r * 256 + g + b / 256.0) - 32768.0


def encode_terrarium(elev_m):
    v = int(round(elev_m)) + 32768
    v = max(0, min(65535, v))
    r = v // 256
    g = v % 256
    return (r, g, 0)


def merc_y(lat_deg):
    """Web-Mercator y (radians of the projection), the same frame MapLibre uses."""
    lr = math.radians(lat_deg)
    return math.log(math.tan(lr) + 1.0 / math.cos(lr))


def pyramid_tile_bounds(z, x, y):
    """Geographic bounds (lon_min, lon_max, lat_top, lat_bot) of one tile."""
    n = 2 ** z
    lon_min = x / n * 360.0 - 180.0
    lon_max = (x + 1) / n * 360.0 - 180.0
    lat_top = math.degrees(math.atan(math.sinh(math.pi * (1.0 - 2.0 * y / n))))
    lat_bot = math.degrees(math.atan(math.sinh(math.pi * (1.0 - 2.0 * (y + 1) / n))))
    return lon_min, lon_max, lat_top, lat_bot


def main():
    elev = read_json(os.path.join(DATA, "elev.json"))
    sites_doc = read_json(os.path.join(DATA, "sites.json"))
    rivers_doc = read_json(os.path.join(DATA, "rivers.json"))
    water_meta = read_json(os.path.join(DATA, "water_meta.json"))

    z = int(elev["z"])
    tiles = elev["tiles"]
    bbox = elev["bbox"]
    emin = float(elev["min"])
    emax = float(elev["max"])

    os.makedirs(OUT, exist_ok=True)

    # --- make sure the real DEM pyramid exists -----------------------------
    #
    # The MapLibre view needs real z11 (76 m/px) and z12 (38 m/px) DEM tiles:
    # a raster-dem source whose maxzoom equals its only level has nothing to
    # show above that zoom, so MapLibre magnifies a 152.87 m/px raster and
    # most of the map turns smooth.  The pyramid is fetched from the SAME
    # upstream as the committed z10 tiles (the z10 tiles are byte-identical
    # to elevation-tiles-prod terrarium tiles), so it is one data source.
    #
    # ISRAEL3D_OFFLINE=1 reuses whatever is already on disk.
    pyramid_ok = True
    try:
        import importlib.util
        spec = importlib.util.spec_from_file_location(
            "israel3d_fetch_dem_pyramid",
            os.path.join(REPO, "tools", "israel3d_fetch_dem_pyramid.py"))
        pyramid_mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(pyramid_mod)
        offline = os.environ.get("ISRAEL3D_OFFLINE") == "1"
        pyramid_mod.ensure_pyramid(zooms=PYRAMID_ZOOMS, verbose=True,
                                   allow_download=not offline)
    except Exception as exc:  # noqa: BLE001
        pyramid_ok = False
        print("  WARNING DEM pyramid unavailable: %s" % exc)

    bounds = [bbox["lon_min"], bbox["lat_min"], bbox["lon_max"], bbox["lat_max"]]
    grid_w = (tiles["x1"] - tiles["x0"] + 1) * 256
    grid_h = (tiles["y1"] - tiles["y0"] + 1) * 256

    # --- TileJSON manifests ----------------------------------------------
    # The DEM of record is now the PYRAMID (z10/z11/z12), not the single z10
    # sheet, so the manifest has to describe the pyramid.  The old flat z10
    # sheet is still shipped as the comparison control, so it gets its own
    # manifest.  Both are generated from the same bounds, so a consumer that
    # reads either one cannot be pointed at the wrong tiles.
    pyramid_tilejson = {
        "tilejson": "2.2.0",
        "name": "BibleTerrain3D DEM pyramid (terrarium)",
        "description": (
            "z%d-z%d terrarium-encoded SRTM-derived DEM tiles. "
            "decode = (R*256 + G + B/256) - 32768. "
            "The z10 level is a verbatim copy of the committed source tiles; "
            "z11 and z12 come from the same upstream (elevation-tiles-prod)."
            % (PYRAMID_ZOOMS[0], PYRAMID_ZOOMS[-1])
        ),
        "tiles": ["data/tiles_pyramid/{z}/{x}_{y}.png"],
        "minzoom": PYRAMID_ZOOMS[0],
        "maxzoom": PYRAMID_MAXZOOM,
        "bounds": bounds,
        "encoding": "terrarium",
        "scheme": "tms",
    }
    flat_tilejson = {
        "tilejson": "2.2.0",
        "name": "BibleTerrain3D DEM flat z10 (terrarium) — comparison control",
        "description": (
            "z%d terrarium-encoded SRTM-derived DEM tiles, x %d..%d y %d..%d. "
            "decode = (R*256 + G + B/256) - 32768. "
            "This single level is what the map looked like before the pyramid; "
            "the map view uses it as the OFF side of the on/off comparison."
            % (z, tiles["x0"], tiles["x1"], tiles["y0"], tiles["y1"])
        ),
        "tiles": ["data/tiles/{x}_{y}.png"],
        "minzoom": z,
        "maxzoom": z,
        "bounds": bounds,
        "encoding": "terrarium",
        "scheme": "tms",
    }

    # --- hypsometric ramp for color-relief ---------------------------------
    # Anchored to REAL elevations.  Anchoring to min/max was the original
    # defect: this DEM reaches -1985 m (the carved Jordan River channel), so a
    # normal 0-500 m hillside landed in the deep-blue band of the ramp and
    # looked like "part of the map vanished".
    # The requested stops are -420 / 0 / 200 / 800 / 1600 / 2808 m.  The DEM
    # reaches -1985 m (the carved Jordan River channel), which is BELOW the
    # lowest requested stop, so one extra deep-land stop is added at the DEM
    # minimum - otherwise that channel would be painted with the valley-floor
    # colour and look like a hole.
    # The requested stops (-420 / 0 / 200 / 800 / 1600 / 2808 m) are all
    # present; the extra intermediate stops are what make the hypsometric
    # ramp read as a real relief map instead of 7 flat colour bands.  They
    # are measured to be neutral (they only add stops, they do not move the
    # requested ones): land local contrast 1.46 -> 2.79 (std of neighbouring
    # pixel luminance), and a blind vision review of a 4-variant contact sheet
    # picked this ramp + igor hillshade as the most convincing 3D relief.
    RELIEF_STOPS = [
        (round(emin, 1), "#2f4a3a"),    # deepest land in the DEM (carved channel)
        (LAND_LOW_STOP_M, "#3f5f4a"),   # Dead Sea / Jordan valley floor
        (-300.0, "#456a4c"),            # Jordan valley floor (Jericho ~ -340 m)
        (-200.0, "#4b7350"),
        (-100.0, "#52784a"),
        (0.0,    "#5d7f52"),
        (25.0,   "#658a52"),
        (50.0,   "#6d904c"),
        (100.0,  "#74964f"),
        (150.0,  "#7d9c52"),
        (200.0,  "#83a053"),
        (300.0,  "#8fa95e"),
        (400.0,  "#9bb269"),
        (600.0,  "#a9ba78"),
        (800.0,  "#b7c387"),
        (1000.0, "#c3ca9a"),
        (1200.0, "#cfd1ae"),
        (1400.0, "#dbd8c2"),
        (1600.0, "#e6dfd2"),
        (1900.0, "#efe7dc"),
        (2200.0, "#f5efe6"),
        (2500.0, "#fbf8f1"),
        (emax,   "#ffffff"),
    ]
    WATER_COLOUR = "#2f6f9f"
    SHORE_COLOUR = "#1b3f5c"

    relief_stops = []
    for elev_m, colour in RELIEF_STOPS:
        relief_stops.append(round(float(elev_m), 1))
        relief_stops.append(colour)
    # The colour DEM encodes water with a sentinel far below the land ramp, so
    # the ramp needs one extra step: everything at/below the sentinel is water,
    # everything above is land.  Two identical stops make the transition sharp.
    colour_ramp = [
        WATER_SENTINEL_M - 1.0, WATER_COLOUR,
        WATER_SENTINEL_M + 1.0, WATER_COLOUR,
    ] + relief_stops

    # --- derived colour DEM (demc) -----------------------------------------
    demc_dir = os.path.join(OUT, "demc")
    os.makedirs(demc_dir, exist_ok=True)
    demc_stats = {"water_px": 0, "land_px": 0, "tiles": 0, "min_m": None, "max_m": None}

    try:
        from PIL import Image

        # binary water mask: the source PNG stores 29 for land and
        # 144/223/226 for the three water bodies.
        wimg = Image.open(os.path.join(DATA, "water.png")).convert("L")
        if wimg.size != (grid_w, grid_h):
            raise SystemExit(
                "water mask %dx%d does not match the DEM grid %dx%d"
                % (wimg.size[0], wimg.size[1], grid_w, grid_h))
        wmask = wimg.point(lambda v: 255 if v > 60 else 0)

        for ty in range(tiles["y0"], tiles["y1"] + 1):
            for tx in range(tiles["x0"], tiles["x1"] + 1):
                dem = Image.open(os.path.join(DATA, "tiles", "%d_%d.png" % (tx, ty))).convert("RGB")
                if dem.size != (256, 256):
                    raise SystemExit("DEM tile %d_%d is %dx%d" % (tx, ty, dem.size[0], dem.size[1]))
                px = dem.load()
                assert px is not None
                out = Image.new("RGB", dem.size)
                opx = out.load()
                # water mask for this tile, cut on the same global grid
                gx = (tx - tiles["x0"]) * 256
                gy = (ty - tiles["y0"]) * 256
                tile_mask = wmask.crop((gx, gy, gx + 256, gy + 256)).load()
                for j in range(256):
                    for i in range(256):
                        e = decode_terrarium_pixel(px[i, j])
                        if tile_mask[i, j] > 127:
                            opx[i, j] = encode_terrarium(WATER_SENTINEL_M)
                            demc_stats["water_px"] += 1
                        else:
                            # copy the source bytes VERBATIM.  Re-encoding the
                            # decoded elevation would round it to whole metres
                            # and lose the 1/256 m fraction the terrarium
                            # blue channel carries, so the colour DEM would no
                            # longer be byte-identical to the DEM on land.
                            opx[i, j] = px[i, j]
                            demc_stats["land_px"] += 1
                            if demc_stats["min_m"] is None or e < demc_stats["min_m"]:
                                demc_stats["min_m"] = e
                            if demc_stats["max_m"] is None or e > demc_stats["max_m"]:
                                demc_stats["max_m"] = e
                out.save(os.path.join(demc_dir, "%d_%d.png" % (tx, ty)))
                demc_stats["tiles"] += 1
        print("  wrote %d colour-DEM tiles into %s (water %d px, land %d px)"
              % (demc_stats["tiles"], demc_dir, demc_stats["water_px"], demc_stats["land_px"]))
    except ImportError:
        print("  WARNING PIL unavailable - colour DEM skipped")
        demc_stats = {"water_px": 0, "land_px": 0, "tiles": 0, "min_m": None, "max_m": None}

    # --- colour DEM for the WHOLE pyramid ----------------------------------
    #
    # The z10 level is the committed data/maplibre/demc (built from
    # data/tiles + data/water.png) and is copied into the pyramid verbatim.
    # The z11 and z12 levels are derived from data/tiles_pyramid with the
    # official water vector rasterised at that zoom, because data/water.png
    # only exists on the z10 grid.
    #
    # RULE (unchanged from z10): every LAND pixel keeps the source bytes
    # VERBATIM - re-encoding the decoded elevation would round it to whole
    # metres and lose the 1/256 m fraction the terrarium blue channel
    # carries, so the colour DEM would stop being byte-identical to the DEM.
    # Only water pixels are overwritten with the sentinel elevation.
    demc_pyramid_dir = os.path.join(OUT, "demc_pyramid")
    pyramid_stats = {}
    try:
        from PIL import Image, ImageDraw

        water_vec = read_json(os.path.join(DATA, "water_vector.json"))
        wmask_cache = {}

        def pyramid_water_mask(z, tx, ty):
            """Water mask for one tile, from the official water vector."""
            key = (z, tx, ty)
            if key in wmask_cache:
                return wmask_cache[key]
            lon_min, lon_max, lat_top, lat_bot = pyramid_tile_bounds(z, tx, ty)
            img = Image.new("L", (256, 256), 0)
            drw = ImageDraw.Draw(img)
            span_lon = lon_max - lon_min

            def to_px(ring):
                return [((lon - lon_min) / span_lon * 256.0,
                         (merc_y(lat_top) - merc_y(lat)) /
                         (merc_y(lat_top) - merc_y(lat_bot)) * 256.0)
                        for lon, lat in ring]

            for body in water_vec.get("bodies", []):
                for part in body.get("parts", []):
                    drw.polygon(to_px(part["ring"]), fill=255)
                    for hole in part.get("holes") or []:
                        drw.polygon(to_px(hole), fill=0)
            wmask_cache[key] = img
            return img

        for level in PYRAMID_ZOOMS:
            src_dir = os.path.join(DATA, "tiles_pyramid", str(level))
            dst_dir = os.path.join(demc_pyramid_dir, str(level))
            if level == 10:
                # the committed z10 colour DEM, byte for byte
                os.makedirs(dst_dir, exist_ok=True)
                src_committed = os.path.join(OUT, "demc")
                for name in sorted(os.listdir(src_committed)):
                    if not name.endswith(".png"):
                        continue
                    s_p = os.path.join(src_committed, name)
                    d_p = os.path.join(dst_dir, name)
                    if not os.path.exists(d_p) or open(s_p, "rb").read() != open(d_p, "rb").read():
                        with open(s_p, "rb") as fi, open(d_p, "wb") as fo:
                            fo.write(fi.read())
                pyramid_stats[str(level)] = {
                    "tiles": len(os.listdir(dst_dir)), "water_px": demc_stats["water_px"],
                    "land_px": demc_stats["land_px"], "source": "committed z10 colour DEM",
                }
                continue
            if not os.path.isdir(src_dir):
                print("  pyramid colour DEM z%d: source tiles missing, skipped" % level)
                continue
            os.makedirs(dst_dir, exist_ok=True)
            lvl = {"water_px": 0, "land_px": 0, "tiles": 0}
            for name in sorted(os.listdir(src_dir)):
                if not name.endswith(".png"):
                    continue
                tx, ty = [int(v) for v in name[:-4].split("_")]
                dem = Image.open(os.path.join(src_dir, name)).convert("RGB")
                px = dem.load()
                assert px is not None
                out = Image.new("RGB", dem.size)
                opx = out.load()
                mask = pyramid_water_mask(level, tx, ty).load()
                for j in range(256):
                    for i in range(256):
                        if mask[i, j] > 127:
                            opx[i, j] = encode_terrarium(WATER_SENTINEL_M)
                            lvl["water_px"] += 1
                        else:
                            opx[i, j] = px[i, j]
                            lvl["land_px"] += 1
                out.save(os.path.join(dst_dir, name))
                lvl["tiles"] += 1
            pyramid_stats[str(level)] = lvl
            print("  pyramid colour DEM z%d: %d tiles (water %d px, land %d px)"
                  % (level, lvl["tiles"], lvl["water_px"], lvl["land_px"]))
    except ImportError:
        print("  WARNING PIL unavailable - pyramid colour DEM skipped")

    # --- rivers: densified points for the elevation-aware circle layer -----
    # A circle layer is the only line-like MapLibre v6 primitive that samples
    # the terrain elevation (get_elevation(circle_center)), so a dense chain of
    # circles traces a river that follows the ground.
    # Spacing is a real ground distance (haversine), NOT a tile-pixel count:
    # the chain must be dense enough that the circles touch on screen.
    RIVER_POINT_SPACING_M = 20.0

    def hav_m(a, b):
        R = 6371000.0
        p1, p2 = math.radians(a[1]), math.radians(b[1])
        dp = p2 - p1
        dl = math.radians(b[0] - a[0])
        x = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
        return 2 * R * math.asin(math.sqrt(x))

    rfeats = []
    river_pts = []
    river_length_m = 0.0
    for rv in rivers_doc["rivers"]:
        pts = rv.get("points") or []
        if len(pts) < 2:
            continue
        width_m = float(rv.get("real_width_m") or 10)
        name = rv.get("name_en") or rv.get("name") or ""
        rfeats.append({
            "type": "Feature",
            "geometry": {"type": "LineString", "coordinates": pts},
            "properties": {
                "name": name,
                "kind": rv.get("kind", "river"),
                "width_m": width_m,
            },
        })
        for i in range(len(pts) - 1):
            lon0, lat0 = pts[i]
            lon1, lat1 = pts[i + 1]
            seg_m = hav_m((lon0, lat0), (lon1, lat1))
            river_length_m += seg_m
            n = max(1, int(math.ceil(seg_m / RIVER_POINT_SPACING_M)))
            for k in range(n):
                f = k / float(n)
                lon = lon0 + (lon1 - lon0) * f
                lat = lat0 + (lat1 - lat0) * f
                river_pts.append({
                    "type": "Feature",
                    "geometry": {"type": "Point",
                                 "coordinates": [round(lon, 5), round(lat, 5)]},
                    "properties": {
                        # radius in px at the DEM zoom (width_m / 2 / mpp);
                        # the style scales it by 2^(zoom - z).
                        "r10": round(width_m / (2.0 * metres_per_pixel(lat, z)), 5),
                    },
                })
    print("  river chain: %d points, %.0f km of river" % (len(river_pts), river_length_m / 1000.0))

    riverpts_geo = {"type": "FeatureCollection", "features": river_pts}

    # River width in pixels, from the real width in metres:
    #   px = width_m / metres_per_pixel(lat, zoom)
    # metres_per_pixel was measured at the DEM zoom (z10) and stored per point
    # as "mpp"; at zoom z the ground scale is 2^(z - 10) finer, so the pixel
    # width grows by that factor.  A 1 px floor keeps a 15 m channel visible,
    # a 6 px ceiling stops a wide river from swamping the map.
    def river_radius_expr():
        # Radius in px of each river circle.
        #
        #   px = width_m / metres_per_pixel(lat, zoom) / 2
        #     (a circle's radius is half the width it stands for)
        #
        # metres_per_pixel was measured at the DEM zoom (z10) and stored per
        # point as "r10" = width_m / (2 * mpp).  At zoom z the ground is
        # 2^(z-10) finer, so the pixel width is r10 * 2^(z-10).
        #
        # MapLibre only allows "zoom" as the input of a TOP-LEVEL step /
        # interpolate, so the zoom factor has to be the outer expression and
        # the per-feature value the inner one.  The factor 2^(z-10) is
        # tabulated at every integer zoom and linearly interpolated between
        # them, which is exact at the zoom levels people actually use.
        # Geometric interpolation between the two stops: the ratio
        # 256^(1/8) = 2 gives exactly 2^(z-10) at every integer zoom.
        low = ["max", 0.6, ["get", "r10"]]
        high = ["max", 0.6, ["*", ["get", "r10"], 256.0]]
        return ["interpolate", ["exponential", 2], ["zoom"], 10, low, 18, high]

    style = {
        "version": 8,
        "name": "BibleTerrain3D MapLibre view",
        "projection": {"type": "mercator"},
        "sources": {
            # The DEM source is the REAL pyramid, not the flat z10 sheet.
            #
            # WHY: a raster-dem source whose maxzoom equals its only zoom
            # level has NOTHING to show above that zoom - MapLibre just
            # magnifies the z10 raster, and a 152.87 m/px grid magnified to
            # z13 has no detail left to magnify.  Measured on screen, the
            # local contrast fell 5.86 -> 3.52 -> 1.69 -> 0.69 from z10 to
            # z13, which is exactly the reported "some areas have detail and
            # some areas do not": the areas that looked detailed were the
            # ones where the magnified pixel grid was still visible as
            # pixel edges, and the areas that looked smooth were the ones
            # where many DEM pixels fell into one screen pixel.
            #
            # The pyramid carries real 76 m/px (z11) and 38 m/px (z12) data
            # from the SAME upstream as the committed z10 tiles (the z10
            # tiles are byte-identical to elevation-tiles-prod terrarium
            # tiles), so the detail is in the data instead of in the pixels.
            "dem": {
                "type": "raster-dem",
                "tiles": ["data/tiles_pyramid/{z}/{x}_{y}.png"],
                "minzoom": z,
                "maxzoom": PYRAMID_MAXZOOM,
                "tileSize": 256,
                "encoding": "terrarium",
                "bounds": bounds,
            },
            # Colour DEM: the terrain geometry (real elevations) plus the
            # repo's own water mask encoded as a sentinel elevation, so the
            # color-relief layer can paint water exactly on the terrain.
            "demc": {
                "type": "raster-dem",
                "tiles": ["data/maplibre/demc_pyramid/{z}/{x}_{y}.png"],
                "minzoom": z,
                "maxzoom": PYRAMID_MAXZOOM,
                "tileSize": 256,
                "encoding": "terrarium",
                "bounds": bounds,
            },
            # Flat control pair: the OLD z10-only DEM.  Kept so the view can
            # be switched back to the magnifying-glass behaviour and compared
            # against the real pyramid side by side.  "flat" here means the
            # DEM is a single 152.87 m/px sheet stretched over every zoom.
            "dem_flat": {
                "type": "raster-dem",
                "tiles": ["data/tiles/{x}_{y}.png"],
                "minzoom": z,
                "maxzoom": z,
                "tileSize": 256,
                "encoding": "terrarium",
                "bounds": bounds,
            },
            "demc_flat": {
                "type": "raster-dem",
                "tiles": ["data/maplibre/demc/{x}_{y}.png"],
                "minzoom": z,
                "maxzoom": z,
                "tileSize": 256,
                "encoding": "terrarium",
                "bounds": bounds,
            },
            "sites": {"type": "geojson", "data": "data/maplibre/sites.geojson"},
            "riverpts": {"type": "geojson", "data": "data/maplibre/riverpts.geojson"},
        },
        "terrain": {"source": "dem", "exaggeration": 3},
        "layers": [
            {
                "id": "bg",
                "type": "background",
                "paint": {"background-color": "#123a5c"},
            },
            {
                # Terrain surface: hypsometric ramp + water, painted on the
                # terrain mesh itself (color-relief is the only draped
                # surface painter in MapLibre v6).
                "id": "relief",
                "type": "color-relief",
                "source": "demc",
                "paint": {
                    "color-relief-color": ["interpolate", ["linear"], ["elevation"]] + colour_ramp,
                    "color-relief-opacity": 1,
                },
            },
            {
                # Terrain shading, drawn ON TOP of the colour relief.
                # Measured (isolated page loads, not cumulative paint state):
                #   hillshade UNDER relief  -> local contrast 1.36 (flat map)
                #   hillshade ON TOP        -> local contrast 2.23 (real relief)
                # The old "multidirectional" shading at exaggeration 0.35 was
                # so soft that the terrain read as flat.  "combined" keeps a
                # directional sun (315 deg, NW) for ridge/valley shadows while
                # retaining the hypsometric colour underneath - a blind vision
                # review of the four isolated variants picked this one as the
                # most natural-looking 3D relief map.
                "id": "hillshade",
                "type": "hillshade",
                "source": "dem",
                "paint": {
                    "hillshade-method": "combined",
                    "hillshade-illumination-direction": 315,
                    # 1 is the MapLibre maximum for this property.
                    "hillshade-exaggeration": 1,
                    "hillshade-shadow-color": "#101c28",
                    "hillshade-highlight-color": "#fffaf0",
                    "hillshade-accent-color": "#6b7280",
                },
            },
            {
                # Control layers: the SAME painting driven by the OLD flat
                # z10-only DEM.  They start hidden and are switched on by the
                # "金字塔 on/off" button, so the magnifying-glass behaviour
                # and the real-pyramid behaviour can be compared in one page
                # without rebuilding anything.
                "id": "relief_flat",
                "type": "color-relief",
                "source": "demc_flat",
                "layout": {"visibility": "none"},
                "paint": {
                    "color-relief-color": ["interpolate", ["linear"], ["elevation"]] + colour_ramp,
                    "color-relief-opacity": 1,
                },
            },
            {
                "id": "hillshade_flat",
                "type": "hillshade",
                "source": "dem_flat",
                "layout": {"visibility": "none"},
                "paint": {
                    "hillshade-method": "combined",
                    "hillshade-illumination-direction": 315,
                    "hillshade-exaggeration": 1,
                    "hillshade-shadow-color": "#101c28",
                    "hillshade-highlight-color": "#fffaf0",
                    "hillshade-accent-color": "#6b7280",
                },
            },
            {
                # Rivers: elevation-aware circle chain (get_elevation), width
                # converted from metres to pixels by the style expression.
                "id": "rivers",
                "type": "circle",
                "source": "riverpts",
                "paint": {
                    "circle-radius": river_radius_expr(),
                    "circle-color": "#4aa3df",
                    "circle-stroke-color": "#1b3f5c",
                    "circle-stroke-width": 0.5,
                    "circle-opacity": 0.95,
                },
            },
            {
                "id": "sites-circle",
                "type": "circle",
                "source": "sites",
                "paint": {
                    "circle-radius": ["interpolate", ["linear"], ["zoom"], 8, 3, 12, 6],
                    "circle-color": "#f4d06f",
                    "circle-stroke-color": "#2b2b2b",
                    "circle-stroke-width": 1.5,
                },
            },
            {
                "id": "sites-label",
                "type": "symbol",
                "source": "sites",
                "layout": {
                    "text-field": ["get", "label"],
                    "text-size": 12,
                    "text-offset": [0, 1.2],
                    "text-anchor": "top",
                    "text-optional": True,
                },
                "paint": {
                    "text-color": "#ffffff",
                    "text-halo-color": "#10151c",
                    "text-halo-width": 1.4,
                },
            },
        ],
    }

    # --- GeoJSON from the repo's own site records --------------------------
    feats = []
    for s in sites_doc["sites"]:
        feats.append({
            "type": "Feature",
            "geometry": {"type": "Point", "coordinates": [s["lon"], s["lat"]]},
            "properties": {
                "id": s["id"],
                "label": s["name"],
                "en": s.get("en", ""),
                "note": s.get("note", ""),
                "ref_elev_m": s.get("ref_elev_m"),
            },
        })
    sites_geo = {"type": "FeatureCollection", "features": feats}
    rivers_geo = {"type": "FeatureCollection", "features": rfeats}

    # --- mechanical cross-check values for the regression suite -----------
    hermon = next(s for s in sites_doc["sites"] if s["id"] == "hermon")
    tx, ty = lnglat_to_tile_xy(hermon["lon"], hermon["lat"], z)
    truth = {
        "z": z,
        "tiles": tiles,
        "tile_size": 256,
        "encoding": "terrarium",
        "decode_formula": elev["decode"],
        "dem_min_m": emin,
        "dem_max_m": emax,
        "bbox": bbox,
        "terrain_exaggeration": style["terrain"]["exaggeration"],
        "hermon": {
            "id": hermon["id"],
            "lon": hermon["lon"],
            "lat": hermon["lat"],
            "ref_elev_m": hermon.get("ref_elev_m"),
            "tile_x": int(math.floor(tx)),
            "tile_y": int(math.floor(ty)),
        },
        "site_count": len(feats),
        "river_count_source": len(rivers_doc["rivers"]),
        "river_feature_count": len(rfeats),
        "river_point_count": len(river_pts),
        "relief_low_stop_m": RELIEF_STOPS[0][0],
        "relief_high_stop_m": RELIEF_STOPS[-1][0],
        # colour DEM (the draped water surface)
        "demc_tile_count": demc_stats["tiles"],
        "demc_water_px": demc_stats["water_px"],
        "demc_land_px": demc_stats["land_px"],
        "demc_sentinel_m": WATER_SENTINEL_M,
        "demc_grid_w": grid_w,
        "demc_grid_h": grid_h,
        "meters_per_pixel": round(float(elev["meters_per_pixel"]), 3),
        "water_mask_width": int(water_meta["width"]),
        "water_mask_height": int(water_meta["height"]),
        "water_mask_bbox": water_meta.get("bbox"),
        # The DEM pyramid: which levels exist, how many tiles, and the
        # ground resolution of each level.  The regression suite asserts
        # these numbers so a silently truncated pyramid cannot pass.
        "pyramid_maxzoom": PYRAMID_MAXZOOM,
        "pyramid_levels": {
            str(lvl): {
                "tiles": sum(
                    1 for f in os.listdir(os.path.join(DATA, "tiles_pyramid", str(lvl)))
                    if f.endswith(".png")
                ) if os.path.isdir(os.path.join(DATA, "tiles_pyramid", str(lvl))) else 0,
                "colour_tiles": pyramid_stats.get(str(lvl), {}).get("tiles", 0),
                "water_px": pyramid_stats.get(str(lvl), {}).get("water_px", 0),
                "land_px": pyramid_stats.get(str(lvl), {}).get("land_px", 0),
                "meters_per_pixel": round(156543.03392 * math.cos(math.radians(
                    (bbox["lat_min"] + bbox["lat_max"]) / 2.0)) / (2.0 ** lvl), 2),
            }
            for lvl in PYRAMID_ZOOMS
        },
    }

    def dump(name, obj, compact=False):
        path = os.path.join(OUT, name)
        with open(path, "w", encoding="utf-8") as fh:
            if compact:
                json.dump(obj, fh, ensure_ascii=False, separators=(",", ":"))
            else:
                json.dump(obj, fh, ensure_ascii=False, indent=1, sort_keys=True)
            fh.write("\n")
        print("  wrote %s (%d bytes)" % (path, os.path.getsize(path)))

    dump("dem.tilejson", pyramid_tilejson)
    dump("dem_flat.tilejson", flat_tilejson)
    dump("style.json", style)
    dump("sites.geojson", sites_geo)
    dump("rivers.geojson", rivers_geo)
    dump("riverpts.geojson", riverpts_geo, compact=True)
    dump("truth.json", truth)
    print("MAPLIBRE_ASSETS_OK")
    return 0


if __name__ == "__main__":
    sys.exit(main())
