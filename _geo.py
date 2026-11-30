"""The quick-look engine: profile every file and layer of a folder, and build a small map preview.

No `main` here (quicklook.py calls it). It only READS the folder it is given. Archives (.zip, .kmz) are
unpacked into the cache, never beside the original, and anything a reader leaves behind in the folder
(SQLite -wal/-shm files, for example) is removed again so input/ stays exactly as it was dropped.
"""
from __future__ import annotations

import json
import os
import re
import shutil
import zipfile

import _common as c

MAX_FEATURES_PER_LAYER = 4000      # features of one layer drawn on the preview map
MAX_FEATURES_TOTAL = 16000
MAX_COORDS_PER_LAYER = 250_000     # past this the preview geometry is simplified (the profile is not)
MAX_PROPS = 40
MAX_TEXT = 200
MAX_UNZIP_BYTES = 8 * 1024 ** 3

FORMATS = {"GPKG": "GeoPackage", "ESRI Shapefile": "Shapefile", "LIBKML": "KML", "KML": "KML", "GPX": "GPX",
           "GeoJSON": "GeoJSON", "GeoJSONSeq": "GeoJSON (newline-delimited)", "FlatGeobuf": "FlatGeobuf",
           "Parquet": "GeoParquet", "CSV": "CSV"}
VECTOR_EXT = {".geojson", ".geojsonl", ".ndjson", ".gpkg", ".shp", ".kml", ".gpx", ".fgb", ".gml", ".sqlite"}
CSV_EXT = {".csv", ".tsv"}
PARQUET_EXT = {".parquet", ".geoparquet"}
SIDE_EXT = {".shx", ".dbf", ".prj", ".cpg", ".sbn", ".sbx", ".qix", ".qmd", ".qpj", ".xml", ".fix"}
LON_NAMES = ("lon", "lng", "long", "longitude", "x", "lon_dd", "x_coord", "xcoord", "point_x", "lon_wgs84")
LAT_NAMES = ("lat", "latitude", "y", "lat_dd", "y_coord", "ycoord", "point_y", "lat_wgs84")
WKT_NAMES = ("wkt", "geometry", "geom", "the_geom", "wkt_geom", "shape")


class Cancelled(Exception):
    pass


# ------------------------------------------------------------------ discovery ---
def _safe_extract(archive: str, dest: str) -> list[str]:
    """Unpack `archive` into `dest` (inside the cache). Members that would land outside `dest` are skipped."""
    notes = []
    if os.path.isdir(dest):
        shutil.rmtree(dest, ignore_errors=True)
    os.makedirs(dest, exist_ok=True)
    root = os.path.realpath(dest)
    with zipfile.ZipFile(archive) as z:
        total = sum(i.file_size for i in z.infolist())
        if total > MAX_UNZIP_BYTES:
            raise ValueError(f"unpacks to {total / 1024 ** 3:.1f} GB, more than the quick look opens")
        for info in z.infolist():
            if info.is_dir():
                continue
            target = os.path.realpath(os.path.join(root, info.filename))
            if not (target == root or target.startswith(root + os.sep)):
                notes.append(f"skipped an entry with an unsafe path: {info.filename}")
                continue
            os.makedirs(os.path.dirname(target), exist_ok=True)
            with z.open(info) as src, open(target, "wb") as out:
                shutil.copyfileobj(src, out, 4 * 1024 * 1024)
    return notes


def _looks_geojson(path: str) -> bool:
    try:
        with open(path, "rb") as fh:
            head = fh.read(65536)
    except OSError:
        return False
    return any(k in head for k in (b"FeatureCollection", b'"Feature"', b'"coordinates"', b'"geometry"'))


def discover(folder: str, unzip_root: str, label: str = "", exclude=None, out=None) -> dict:
    """What there is to open under `folder`: `{sources, warnings, notes, skipped}`.
    A source is `{file, path, kind}`; `file` is the name the user sees (`a.zip > roads.shp`)."""
    out = out if out is not None else {"sources": [], "warnings": [], "notes": [], "skipped": []}
    for base, dirs, files in os.walk(folder):
        dirs[:] = sorted(d for d in dirs if not d.startswith((".", "_")) and d != "__MACOSX")
        files = sorted(f for f in files if not f.startswith("."))
        rel_dir = os.path.relpath(base, folder).replace(os.sep, "/")
        rel_dir = "" if rel_dir == "." else rel_dir
        where = " > ".join(x for x in (label, rel_dir) if x)
        w, n = c.sidecar_report(files, where)
        out["warnings"] += w
        out["notes"] += n
        for f in files:
            path = os.path.join(base, f)
            shown = " > ".join(x for x in (label, "/".join(x for x in (rel_dir, f) if x)) if x)
            ext = os.path.splitext(f)[1].lower()
            if exclude and exclude(f):
                continue
            if ext in (".zip", ".kmz"):
                dest = os.path.join(unzip_root, re.sub(r"[^A-Za-z0-9._-]+", "_", shown))
                try:
                    out["notes"] += [f"{shown}: {x}" for x in _safe_extract(path, dest)]
                except (zipfile.BadZipFile, ValueError, OSError) as e:
                    out["warnings"].append(f"{shown} could not be opened as an archive: {e}")
                    continue
                before = len(out["sources"])
                discover(dest, unzip_root, shown, exclude, out)
                if len(out["sources"]) == before:
                    out["notes"].append(f"{shown}: no geodata found inside.")
            elif ext in VECTOR_EXT:
                out["sources"].append({"file": shown, "path": path, "kind": "ogr"})
            elif ext == ".json":
                if _looks_geojson(path):
                    out["sources"].append({"file": shown, "path": path, "kind": "ogr"})
                else:
                    out["skipped"].append(shown)
            elif ext in CSV_EXT:
                out["sources"].append({"file": shown, "path": path, "kind": "csv"})
            elif ext in PARQUET_EXT:
                out["sources"].append({"file": shown, "path": path, "kind": "parquet"})
            elif ext in SIDE_EXT:
                pass
            else:
                out["skipped"].append(shown)
    return out


# ------------------------------------------------------------------- profiling ---
def _crs_fields(crs) -> dict:
    if crs is None:
        return {"crs": "", "crs_name": ""}
    try:
        auth = crs.to_authority(min_confidence=70)
    except Exception:  # noqa: BLE001
        auth = None
    return {"crs": ":".join(auth) if auth else "", "crs_name": str(getattr(crs, "name", "") or "")}


def _finite_bounds(b) -> list | None:
    import math
    b = [float(x) for x in b]
    return b if all(math.isfinite(x) for x in b) else None


def _is_lonlat(bounds) -> bool:
    return bool(bounds) and -180.5 <= bounds[0] and bounds[2] <= 180.5 and -90.5 <= bounds[1] and bounds[3] <= 90.5


def _geojson_crs_note(path: str) -> str:
    try:
        size = os.path.getsize(path)
        with open(path, "rb") as fh:
            blob = fh.read(131072)
            if size > 131072:
                fh.seek(max(0, size - 131072))
                blob += fh.read()
    except OSError:
        return ""
    if re.search(rb'"crs"\s*:\s*\{', blob):
        return 'Declared by a "crs" member in the file.'
    return 'No "crs" member in the file; GeoJSON then means WGS 84 (RFC 7946).'


def _parquet_crs_note(path: str) -> str:
    try:
        import pyarrow.parquet as pq
        meta = pq.read_schema(path).metadata or {}
        geo = json.loads(meta.get(b"geo", b"null"))
    except Exception:  # noqa: BLE001
        return ""
    if not isinstance(geo, dict):
        return "No GeoParquet metadata in the file."
    col = (geo.get("columns") or {}).get(geo.get("primary_column") or "geometry") or {}
    if "crs" not in col:
        return "No CRS in the GeoParquet metadata; the format then means OGC:CRS84 (WGS 84)."
    if col["crs"] is None:
        return "The GeoParquet metadata says the CRS is unknown."
    return "Declared in the GeoParquet metadata."


def _layer_profile(gdf, base: dict) -> dict:
    """Counts, geometry types, CRS, extent and columns of one layer, exactly as stored."""
    geom_col = getattr(gdf, "_geometry_column_name", None)
    has_geom = geom_col is not None and geom_col in gdf.columns
    cols = [{"name": str(n), "type": str(t)} for n, t in gdf.dtypes.items() if not has_geom or n != geom_col]
    prof = {**base, "rows": int(len(gdf)), "columns": cols, "geom_types": {}, "empty": 0,
            "extent": None, "crs": "", "crs_name": ""}
    if not has_geom:
        prof["no_geometry"] = True
        return prof
    g = gdf.geometry
    empty = g.isna() | g.is_empty
    prof["empty"] = int(empty.sum())
    prof["geom_types"] = {str(k): int(v) for k, v in g[~empty].geom_type.value_counts().items()}
    prof.update(_crs_fields(gdf.crs))
    if len(g) - prof["empty"] > 0:
        prof["extent"] = _finite_bounds(g[~empty].total_bounds)
    return prof


def _clean(v):
    if v is None:
        return None
    try:
        import pandas as pd
        if pd.isna(v):
            return None
    except (TypeError, ValueError):
        pass
    if isinstance(v, (bool, int)):
        return v
    if isinstance(v, float):
        return v
    s = str(v)
    return s if len(s) <= MAX_TEXT else s[:MAX_TEXT] + "…"


def _preview(gdf, prof: dict, lid: str, budget: int) -> tuple[list, dict]:
    """Up to `budget` features of the layer as WGS 84 GeoJSON, for the map only. The stored data is not
    changed; a layer with no usable CRS is not drawn rather than guessed onto the wrong place."""
    import numpy as np
    import shapely

    info = {"shown": 0, "note": ""}
    if prof.get("no_geometry") or not prof.get("extent"):
        info["note"] = "Nothing to draw: no geometry."
        return [], info
    g = gdf.geometry
    keep = ~(g.isna() | g.is_empty)
    sub = gdf[keep]
    crs = sub.crs
    if crs is None:
        if not _is_lonlat(prof["extent"]):
            info["note"] = "Not drawn: no CRS is stored and the coordinates are not longitude/latitude."
            return [], info
        info["note"] = "No CRS stored; drawn as if WGS 84 because the coordinates look like degrees."
    n = len(sub)
    limit = max(0, min(MAX_FEATURES_PER_LAYER, budget))
    if limit == 0:
        info["note"] = "Not drawn: the preview is already full."
        return [], info
    rows = np.flatnonzero(keep.to_numpy())
    if n > limit:
        pick = np.unique(np.linspace(0, n - 1, limit).astype(int))
        sub, rows = sub.iloc[pick], rows[pick]
        info["note"] = (info["note"] + " " if info["note"] else "") + f"Showing {len(pick):,} of {n:,} features."
    geoms = sub.geometry
    if crs is not None:
        try:
            geoms = geoms.to_crs(4326)
        except Exception as e:  # noqa: BLE001
            info["note"] = f"Not drawn: could not convert from the stored CRS ({e})."
            return [], info
    arr = geoms.to_numpy()
    coords = int(shapely.get_num_coordinates(arr).sum())
    if coords > MAX_COORDS_PER_LAYER:
        b = shapely.total_bounds(arr)
        tol = max(b[2] - b[0], b[3] - b[1]) / 3000.0
        arr = shapely.simplify(arr, tol, preserve_topology=False)
        info["note"] = (info["note"] + " " if info["note"] else "") + "Shapes simplified for the preview."
    arr = shapely.force_2d(arr)
    arr = shapely.transform(arr, lambda xy: np.round(xy, 6))
    ok = ~(shapely.is_missing(arr) | shapely.is_empty(arr))
    texts = shapely.to_geojson(arr[ok])
    geom_col = sub.geometry.name
    prop_cols = [col for col in sub.columns if col != geom_col][:MAX_PROPS]
    records = sub[prop_cols].iloc[np.flatnonzero(ok)].to_dict("records") if prop_cols else [{}] * int(ok.sum())
    feats = []
    for text, rec, row in zip(texts, records, rows[ok]):
        props = {str(k): _clean(v) for k, v in rec.items()}
        props["_lid"], props["_row"] = lid, int(row)
        feats.append({"type": "Feature", "geometry": json.loads(text), "properties": props})
    info["shown"] = len(feats)
    return feats, info


def _read_ogr(src: dict, progress) -> list:
    """One (profile base, GeoDataFrame or None) per layer of an OGR-readable file."""
    import pyogrio

    out = []
    path = src["path"]
    try:
        layers = pyogrio.list_layers(path)
    except Exception as e:  # noqa: BLE001
        return [({"file": src["file"], "layer": "", "format": "", "error": _short(e)}, None)]
    for name, _gtype in layers:
        name = str(name)
        base = {"file": src["file"], "layer": name, "format": ""}
        try:
            info = pyogrio.read_info(path, layer=name)
            base["format"] = FORMATS.get(str(info.get("driver") or ""), str(info.get("driver") or ""))
            if info.get("driver") == "ESRI Shapefile" and info.get("encoding"):
                base["encoding"] = str(info["encoding"])
            progress(f"{src['file']} · {name}")
            gdf = pyogrio.read_dataframe(path, layer=name)
        except Exception as e:  # noqa: BLE001
            out.append(({**base, "error": _short(e)}, None))
            continue
        if base["format"] == "GeoJSON":
            base["crs_note"] = _geojson_crs_note(path)
        elif base["format"] in ("KML", "GPX"):
            base["crs_note"] = f"{base['format']} is always WGS 84 by definition."
        out.append((base, gdf))
    return out


def _read_csv(src: dict, progress) -> list:
    import geopandas as gpd
    import pandas as pd
    import shapely

    base = {"file": src["file"], "layer": "", "format": "CSV"}
    progress(src["file"])
    df, enc = None, ""
    for enc in ("utf-8-sig", "cp1252", "latin-1"):
        try:
            df = pd.read_csv(src["path"], dtype=str, sep=None, engine="python", encoding=enc,
                             keep_default_na=False, on_bad_lines="skip")
            break
        except UnicodeDecodeError:
            continue
        except Exception as e:  # noqa: BLE001
            return [({**base, "error": _short(e)}, None)]
    if df is None:
        return [({**base, "error": "could not decode the text"}, None)]
    base["encoding"] = "UTF-8" if enc == "utf-8-sig" else enc
    lower = {str(col).strip().lower(): col for col in df.columns}
    lon = next((lower[k] for k in LON_NAMES if k in lower), None)
    lat = next((lower[k] for k in LAT_NAMES if k in lower), None)
    wkt = next((lower[k] for k in WKT_NAMES if k in lower), None)
    geom = None
    if lon is not None and lat is not None:
        x = pd.to_numeric(df[lon].str.strip(), errors="coerce")
        y = pd.to_numeric(df[lat].str.strip(), errors="coerce")
        ok = (x.notna() & y.notna()).to_numpy()
        pts = shapely.points(x.to_numpy(dtype=float, na_value=0.0), y.to_numpy(dtype=float, na_value=0.0))
        geom = [p if good else None for p, good in zip(pts, ok)]
        base["crs_note"] = f'Coordinates read from the columns "{lon}" and "{lat}". A CSV stores no CRS.'
    elif wkt is not None:
        geom = list(shapely.from_wkt(df[wkt].where(df[wkt].str.strip() != "", None).to_numpy(), on_invalid="ignore"))
        base["crs_note"] = f'Geometry read as WKT from the column "{wkt}". A CSV stores no CRS.'
    if geom is None:
        base["crs_note"] = "No coordinate columns recognised (looked for lon/lat, x/y, or a WKT column)."
        return [(base, df)]
    return [(base, gpd.GeoDataFrame(df, geometry=geom, crs=None))]


def _read_parquet(src: dict, progress) -> list:
    import geopandas as gpd
    import pandas as pd

    base = {"file": src["file"], "layer": "", "format": "GeoParquet", "crs_note": _parquet_crs_note(src["path"])}
    progress(src["file"])
    try:
        return [(base, gpd.read_parquet(src["path"]))]
    except Exception as e:  # noqa: BLE001
        try:
            df = pd.read_parquet(src["path"])
        except Exception as e2:  # noqa: BLE001
            return [({**base, "error": _short(e2)}, None)]
        base["format"] = "Parquet"
        base["crs_note"] = f"Not GeoParquet: {_short(e)}"
        return [(base, df)]


def _short(e) -> str:
    """One line of an error, without folder paths and without advice that would mean changing the input."""
    s = str(e).strip().splitlines()
    msg = s[0] if s else type(e).__name__
    msg = re.sub(r"(?:[A-Za-z]:)?[\\/][^\s'\"]*[\\/]", "", msg)
    msg = re.sub(r"\s*Set SHAPE_RESTORE_SHX.*$", "", msg)
    return msg[:300]


def _snapshot(folder: str) -> dict:
    return {f["path"]: (f["size"], f["mtime"]) for f in c.list_files(folder, skip_hidden=False)}


def profile_folder(folder: str, work_dir: str, progress=None, cancelled=None, exclude=None) -> dict:
    """Profile every file and layer under `folder`. Returns the result, with `preview` holding the
    FeatureCollection for the map (the caller stores it apart from the profile)."""
    progress = progress or (lambda done, total, detail: None)
    cancelled = cancelled or (lambda: False)
    before = _snapshot(folder)
    found = discover(folder, os.path.join(work_dir, "unzipped"), exclude=exclude)
    layers, feats, budget = [], [], MAX_FEATURES_TOTAL
    total = len(found["sources"])
    reader = {"ogr": _read_ogr, "csv": _read_csv, "parquet": _read_parquet}
    for i, src in enumerate(found["sources"]):
        if cancelled():
            raise Cancelled()
        progress(i, total, src["file"])
        for base, gdf in reader[src["kind"]](src, lambda detail, i=i: progress(i, total, detail)):
            lid = f"L{len(layers)}"
            if gdf is None:
                layers.append({**base, "id": lid, "rows": None, "columns": [], "geom_types": {}, "empty": None,
                               "extent": None, "crs": "", "crs_name": "", "shown": 0, "preview_note": ""})
                continue
            try:
                prof = _layer_profile(gdf, {**base, "id": lid})
                f, info = _preview(gdf, prof, lid, budget)
            except Exception as e:  # noqa: BLE001 - one odd layer must not hide the others
                layers.append({**base, "id": lid, "rows": int(len(gdf)), "columns": [], "geom_types": {},
                               "empty": None, "extent": None, "crs": "", "crs_name": "", "shown": 0,
                               "preview_note": "", "error": _short(e)})
                continue
            budget -= len(f)
            feats += f
            prof["shown"], prof["preview_note"] = info["shown"], info["note"]
            layers.append(prof)
            del gdf
    progress(total, total, "")

    # Leave the folder exactly as it was found: remove files a reader created, and say so if one changed.
    after = _snapshot(folder)
    for path in after:
        if path not in before:
            try:
                os.remove(path)
            except OSError:
                pass
    changed = [os.path.basename(p) for p, v in before.items() if after.get(p) != v]
    if changed:
        found["warnings"].append("These files changed while they were being read: " + ", ".join(changed[:8]))

    bounds = None
    if feats:
        import shapely
        from shapely.geometry import shape
        bounds = _finite_bounds(shapely.total_bounds([shape(f["geometry"]) for f in feats[:: max(1, len(feats) // 3000)]]))
    return {"layers": layers, "warnings": found["warnings"], "notes": found["notes"], "skipped": found["skipped"],
            "bounds": bounds, "features": len(feats),
            "preview": {"type": "FeatureCollection", "features": feats}}
