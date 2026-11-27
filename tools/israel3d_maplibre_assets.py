#!/usr/bin/env python3
"""Generate the MapLibre GL JS map-view assets from the repo's own data.

Single source of truth: everything written here is DERIVED from files that
`tools/israel3d_build.sh` already produces (`data/elev.json`, `data/sites.json`,
`data/rivers.json`, `data/tiles/meta.json`).  Nothing is hand-typed, so the
MapLibre view can never drift from the Three.js view.

Outputs (all committed):
  data/maplibre/style.json        MapLibre style: dem source + color-relief + hillshade
                                  + vector rivers / sites layers + terrain block
  data/maplibre/dem.tilejson      TileJSON for the same DEM (encoding terrarium)
  data/maplibre/sites.geojson     16 site points with their published elevations
  data/maplibre/rivers.geojson    river / wadi LineStrings
  data/maplibre/truth.json        mechanical cross-check values used by the
                                  regression suite

The tiles themselves are NOT re-encoded: `data/tiles/{x}_{y}.png` z10 terrarium
PNGs are referenced in place.
"""
import json
import math
import os
import sys

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA = os.path.join(REPO, "data")
OUT = os.path.join(DATA, "maplibre")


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


def main():
    elev = read_json(os.path.join(DATA, "elev.json"))
    sites_doc = read_json(os.path.join(DATA, "sites.json"))
    rivers_doc = read_json(os.path.join(DATA, "rivers.json"))

    z = int(elev["z"])
    tiles = elev["tiles"]
    bbox = elev["bbox"]
    emin = float(elev["min"])
    emax = float(elev["max"])

    os.makedirs(OUT, exist_ok=True)

    # --- TileJSON for the existing z10 terrarium tiles -------------------
    tilejson = {
        "tilejson": "2.2.0",
        "name": "BibleTerrain3D DEM (terrarium)",
        "description": (
            "z%d terrarium-encoded SRTM-derived DEM tiles, x %d..%d y %d..%d. "
            "decode = (R*256 + G + B/256) - 32768"
            % (z, tiles["x0"], tiles["x1"], tiles["y0"], tiles["y1"])
        ),
        # repo-root-relative so any host (GitHub Pages subpath included) resolves
        "tiles": ["data/tiles/{x}_{y}.png"],
        "minzoom": z,
        "maxzoom": z,
        "bounds": [bbox["lon_min"], bbox["lat_min"], bbox["lon_max"], bbox["lat_max"]],
        "encoding": "terrarium",
        "scheme": "tms",
    }

    # --- hypsometric ramp for color-relief ---------------------------------
    def frac(t):
        return emin + t * (emax - emin)

    relief_stops = []
    for t, colour in [
        (0.00, "#123a5c"),   # below sea level (Dead Sea / Jordan valley)
        (0.45, "#1f6f4a"),
        (0.60, "#4f8f4a"),
        (0.75, "#9aa63f"),
        (0.85, "#c2a06a"),
        (0.95, "#e8dcc8"),
        (1.00, "#ffffff"),
    ]:
        relief_stops.append(round(frac(t), 1))
        relief_stops.append(colour)

    style = {
        "version": 8,
        "name": "BibleTerrain3D MapLibre view",
        "projection": {"type": "mercator"},
        "sources": {
            "dem": {
                "type": "raster-dem",
                # tile URL templates resolve relative to the PAGE (map.js loads
                # this style through MapLibre's `style` option, which accepts a
                # URL string; MapLibre normalises source URLs against the page).
                "tiles": ["data/tiles/{x}_{y}.png"],
                "minzoom": z,
                "maxzoom": z,
                "tileSize": 256,
                "encoding": "terrarium",
                "bounds": [bbox["lon_min"], bbox["lat_min"], bbox["lon_max"], bbox["lat_max"]],
            },
            # geojson `data` URLs are resolved relative to the PAGE, not the
            # style file - so they carry the full repo-relative path.
            "sites": {"type": "geojson", "data": "data/maplibre/sites.geojson"},
            "rivers": {"type": "geojson", "data": "data/maplibre/rivers.geojson"},
        },
        "terrain": {"source": "dem", "exaggeration": 3},
        "layers": [
            {
                "id": "bg",
                "type": "background",
                "paint": {"background-color": "#123a5c"},
            },
            {
                "id": "relief",
                "type": "color-relief",
                "source": "dem",
                "paint": {
                    "color-relief-color": ["interpolate", ["linear"], ["elevation"]] + relief_stops,
                    "color-relief-opacity": 0.92,
                },
            },
            {
                "id": "hillshade",
                "type": "hillshade",
                "source": "dem",
                "paint": {
                    "hillshade-method": "multidirectional",
                    "hillshade-exaggeration": 0.5,
                    "hillshade-shadow-color": "#1b2430",
                    "hillshade-highlight-color": "#ffffff",
                    "hillshade-accent-color": "#6b7280",
                },
            },
            {
                "id": "rivers-line",
                "type": "line",
                "source": "rivers",
                "paint": {
                    "line-color": "#4aa3df",
                    "line-width": [
                        "interpolate", ["linear"], ["zoom"],
                        8, ["max", 0.6, ["get", "width_m"]],
                        12, ["max", 1.4, ["*", ["get", "width_m"], 2]],
                    ],
                    "line-opacity": 0.9,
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

    # --- GeoJSON from the repo's own site / river records -----------------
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

    rfeats = []
    for rv in rivers_doc["rivers"]:
        pts = rv.get("points") or []
        if len(pts) < 2:
            continue
        rfeats.append({
            "type": "Feature",
            "geometry": {"type": "LineString", "coordinates": pts},
            "properties": {
                "name": rv.get("name_en") or rv.get("name") or "",
                "kind": rv.get("kind", "river"),
                "width_m": float(rv.get("real_width_m") or 10),
            },
        })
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
    }

    def dump(name, obj):
        path = os.path.join(OUT, name)
        with open(path, "w", encoding="utf-8") as fh:
            json.dump(obj, fh, ensure_ascii=False, indent=1, sort_keys=True)
            fh.write("\n")
        print("  wrote %s (%d bytes)" % (path, os.path.getsize(path)))

    dump("dem.tilejson", tilejson)
    dump("style.json", style)
    dump("sites.geojson", sites_geo)
    dump("rivers.geojson", rivers_geo)
    dump("truth.json", truth)
    print("MAPLIBRE_ASSETS_OK")
    return 0


if __name__ == "__main__":
    sys.exit(main())
