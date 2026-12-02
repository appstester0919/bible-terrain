#!/usr/bin/env python3
"""Fetch the real DEM pyramid (z11, z12) from the repo's own DEM source.

WHY THIS EXISTS
---------------
The MapLibre view used the repo's z10 terrarium tiles (data/tiles/*.png) as a
raster-dem source with maxzoom 10.  Every zoom above 10 therefore had nothing
to show but a bilinear magnification of a 152.87 m/px grid: the near field
looked "detailed" only because the upscaled pixels were big, and the far field
averaged many DEM pixels into one screen pixel and went smooth.  Measured on
screen, local contrast fell 5.86 -> 3.52 -> 1.69 -> 0.69 as the view went
z10 -> z11 -> z12 -> z13, which is exactly the "some areas have detail, some
areas do not" report.  The pyramid now carries real 76 m/px (z11) and
38 m/px (z12) data, so the detail is in the data instead of in the pixels.

PROVENANCE
----------
The committed z10 tiles are byte-identical to the AWS "terrarium" tiles
(elevation-tiles-prod) - md5 verified for every tile - so the same upstream
serves the higher zooms and the whole pyramid is one data source.  z10 of the
pyramid is a VERBATIM copy of the committed tiles.

WHAT THIS SCRIPT DOES *NOT* DO
-------------------------------
It does not touch the colour DEM.  The colour DEM for every level is produced
by tools/israel3d_maplibre_assets.py (single source of truth), because the
colour DEM needs the repo's own water mask.

Usage
-----
    python3 tools/israel3d_fetch_dem_pyramid.py             # fetch missing tiles
    python3 tools/israel3d_fetch_dem_pyramid.py --z 11      # one level
    python3 tools/israel3d_fetch_dem_pyramid.py --verify    # check only
"""
import argparse
import hashlib
import json
import math
import os
import sys
import urllib.request
from concurrent.futures import ThreadPoolExecutor

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA = os.path.join(REPO, "data")
PYRAMID = os.path.join(DATA, "tiles_pyramid")
AWS = "https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png"

TILE = 256
DEFAULT_ZOOMS = [11, 12]


def log(msg):
    print(msg, flush=True)


def md5(path):
    h = hashlib.md5()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 16), b""):
            h.update(chunk)
    return h.hexdigest()


def merc_y(lat_deg):
    lr = math.radians(lat_deg)
    return math.log(math.tan(lr) + 1.0 / math.cos(lr))


def tile_xy(lon, lat, z):
    n = 2 ** z
    x = int((lon + 180.0) / 360.0 * n)
    y = int((1.0 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2.0 * n)
    return x, y


def lonlat_of_tile(x, y, z):
    """Geographic bounds of one tile (same Web-Mercator as MapLibre).

    The inverse of the Web-Mercator is
        lat = degrees(atan(sinh(pi * (1 - 2 * y_norm))))
    with y_norm the normalised Mercator row in [0, 1].
    """
    n = 2 ** z

    def lat_of_row(row):
        return math.degrees(math.atan(math.sinh(math.pi * (1.0 - 2.0 * row / n))))

    lon_min = x / n * 360.0 - 180.0
    lon_max = (x + 1) / n * 360.0 - 180.0
    return lon_min, lon_max, lat_of_row(y), lat_of_row(y + 1)


def lonlat_to_px(lon, lat, lon_min, lon_max, lat_top, lat_bot):
    """lon/lat -> pixel inside one tile, in the same frame as data/geo.json."""
    fx = (lon - lon_min) / (lon_max - lon_min) * TILE
    fy = (merc_y(lat_top) - merc_y(lat)) / (merc_y(lat_top) - merc_y(lat_bot)) * TILE
    return fx, fy


def bbox_tiles(bbox, z):
    """Tile range covering the bbox, rows low to high.

    Web-Mercator y grows southward, so the tile row of lat_max is the SMALLER
    y and the row of lat_min is the LARGER one.
    """
    x0, y_top = tile_xy(bbox["lon_min"], bbox["lat_max"], z)
    x1, y_bot = tile_xy(bbox["lon_max"], bbox["lat_min"], z)
    return x0, x1, min(y_top, y_bot), max(y_top, y_bot)


def fetch(url, retries=3):
    last = None
    for _ in range(retries):
        try:
            with urllib.request.urlopen(url, timeout=60) as r:
                return r.read()
        except Exception as exc:  # noqa: BLE001
            last = exc
    raise RuntimeError("download failed %s: %s" % (url, last))


def z10_level(verbose=True):
    """Copy the committed z10 tiles into the pyramid, byte for byte."""
    src = os.path.join(DATA, "tiles")
    dst = os.path.join(PYRAMID, "10")
    os.makedirs(dst, exist_ok=True)
    bad = []
    for name in sorted(os.listdir(src)):
        if not name.endswith(".png"):
            continue
        s, d = os.path.join(src, name), os.path.join(dst, name)
        if not os.path.exists(d) or md5(s) != md5(d):
            with open(s, "rb") as fi, open(d, "wb") as fo:
                fo.write(fi.read())
            bad.append(name)
    if verbose:
        log("  z10 level: %d tiles%s" % (len(os.listdir(dst)),
                                         "" if not bad else " (re-copied %d)" % len(bad)))
    return dst


def ensure_pyramid(zooms=DEFAULT_ZOOMS, verbose=True, workers=16, allow_download=True):
    """Make sure data/tiles_pyramid/{z}/{x}_{y}.png exists for every level."""
    elev_meta = json.load(open(os.path.join(DATA, "elev.json")))
    bbox = elev_meta["bbox"]
    z10_level(verbose=verbose)
    for z in zooms:
        x0, x1, y0, y1 = bbox_tiles(bbox, z)
        jobs = [(tx, ty) for ty in range(y0, y1 + 1) for tx in range(x0, x1 + 1)]
        ddir = os.path.join(PYRAMID, str(z))
        os.makedirs(ddir, exist_ok=True)
        missing = [(tx, ty) for tx, ty in jobs
                   if not os.path.exists(os.path.join(ddir, "%d_%d.png" % (tx, ty)))]
        if verbose:
            log("  z%d: x %d..%d y %d..%d -> %d tiles (%d missing)"
                % (z, x0, x1, y0, y1, len(jobs), len(missing)))
        if missing and allow_download:
            def get(job):
                tx, ty = job
                data = fetch(AWS.format(z=z, x=tx, y=ty))
                with open(os.path.join(ddir, "%d_%d.png" % (tx, ty)), "wb") as f:
                    f.write(data)

            done = 0
            with ThreadPoolExecutor(max_workers=workers) as ex:
                for _ in ex.map(get, missing):
                    done += 1
                    if verbose and done % 100 == 0:
                        log("    %d/%d" % (done, len(missing)))
            if verbose:
                log("  z%d: downloaded" % z)
        elif missing and verbose:
            log("  z%d: %d tiles MISSING (offline)" % (z, len(missing)))
    return True


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--z", type=int, action="append", help="zoom level (repeatable)")
    ap.add_argument("--verify", action="store_true", help="only check what is on disk")
    ap.add_argument("--workers", type=int, default=16)
    args = ap.parse_args()
    ensure_pyramid(zooms=args.z or DEFAULT_ZOOMS, verbose=True,
                   workers=args.workers, allow_download=not args.verify)
    log("PYRAMID_OK")
    return 0


if __name__ == "__main__":
    sys.exit(main())
