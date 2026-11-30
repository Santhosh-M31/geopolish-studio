"""Results of a job: what GEOPolish wrote to output/. Reads only; needs no geo libraries.

main(job) -> {
    "outputs":  [{"name", "path", "size", "mtime"}]      every file in output/ (scratch folders starting _ are left out)
    "report":   {"name", "path", "text"} | None           output/report.md, else the first Markdown file
    "issues":   {"name", "path", "columns", "rows", "total", "geojson"} | None
                flagged rows from the issues file; each row carries "_bbox" [w, s, e, n] when it has a place
}
"""
from __future__ import annotations

import csv
import json
import os

import _common as c

MAX_ROWS = 3000
MAX_REPORT = 400_000
MAX_ISSUES_BYTES = 40 * 1024 * 1024
LON = ("lon", "lng", "long", "longitude", "x")
LAT = ("lat", "latitude", "y")


def _bbox(coords, box=None):
    """The bounding box of a GeoJSON coordinates array (any nesting)."""
    box = box if box is not None else [float("inf"), float("inf"), float("-inf"), float("-inf")]
    if isinstance(coords, (list, tuple)):
        if len(coords) >= 2 and all(isinstance(v, (int, float)) for v in coords[:2]):
            x, y = float(coords[0]), float(coords[1])
            box[0], box[1], box[2], box[3] = min(box[0], x), min(box[1], y), max(box[2], x), max(box[3], y)
        else:
            for part in coords:
                _bbox(part, box)
    return box


def _geom_bbox(geom) -> list | None:
    if not isinstance(geom, dict):
        return None
    if geom.get("type") == "GeometryCollection":
        box = None
        for g in geom.get("geometries") or []:
            b = _geom_bbox(g)
            if b:
                box = b if box is None else [min(box[0], b[0]), min(box[1], b[1]), max(box[2], b[2]), max(box[3], b[3])]
        return box
    box = _bbox(geom.get("coordinates"))
    return box if box[0] <= box[2] and box[1] <= box[3] else None


def _cell(v):
    if v is None or isinstance(v, (bool, int, float)):
        return v
    s = v if isinstance(v, str) else json.dumps(v, ensure_ascii=False)
    return s if len(s) <= 400 else s[:400] + "…"


def _issues_geojson(path: str) -> dict:
    with open(path, encoding="utf-8-sig") as fh:
        data = json.load(fh)
    feats = data.get("features") if isinstance(data, dict) else data
    feats = feats if isinstance(feats, list) else []
    rows, columns = [], []
    for f in feats[:MAX_ROWS]:
        if not isinstance(f, dict):
            continue
        props = f.get("properties") if isinstance(f.get("properties"), dict) else {}
        row = {str(k): _cell(v) for k, v in props.items()}
        for k in row:
            if k not in columns:
                columns.append(k)
        row["_bbox"] = _geom_bbox(f.get("geometry"))
        rows.append(row)
    return {"columns": columns, "rows": rows, "total": len(feats), "geojson": True}


def _issues_csv(path: str) -> dict:
    with open(path, encoding="utf-8-sig", newline="") as fh:
        sample = fh.read(8192)
        fh.seek(0)
        try:
            dialect = csv.Sniffer().sniff(sample, delimiters=",;\t|")
        except csv.Error:
            dialect = csv.excel
        reader = csv.DictReader(fh, dialect=dialect)
        columns = [str(x) for x in (reader.fieldnames or [])]
        lower = {x.strip().lower(): x for x in columns}
        lon = next((lower[k] for k in LON if k in lower), None)
        lat = next((lower[k] for k in LAT if k in lower), None)
        rows, total = [], 0
        for rec in reader:
            total += 1
            if len(rows) >= MAX_ROWS:
                continue
            row = {k: _cell(rec.get(k)) for k in columns}
            row["_bbox"] = None
            if lon and lat:
                try:
                    x, y = float(rec[lon]), float(rec[lat])
                    if -180 <= x <= 180 and -90 <= y <= 90:
                        row["_bbox"] = [x, y, x, y]
                except (TypeError, ValueError):
                    pass
            rows.append(row)
    return {"columns": columns, "rows": rows, "total": total, "geojson": False}


def _find_issues(files: list) -> dict | None:
    def rank(f):
        n = os.path.basename(f["name"]).lower()
        ext = os.path.splitext(n)[1]
        if "issue" not in n and "flag" not in n:
            return None
        order = {".geojson": 0, ".json": 1, ".csv": 2}
        return (order[ext], n) if ext in order else None
    ranked = sorted((rank(f), f) for f in files if rank(f) is not None)
    return ranked[0][1] if ranked else None


def main(job: str = ""):
    out_dir = os.path.join(c.job_dir(job), "output")
    os.makedirs(out_dir, exist_ok=True)
    files = [f for f in c.list_files(out_dir) if "/_" not in "/" + f["name"]]

    report = None
    md = [f for f in files if f["name"].lower().endswith((".md", ".markdown"))]
    md.sort(key=lambda f: (os.path.basename(f["name"]).lower() != "report.md", "report" not in f["name"].lower(),
                           f["name"]))
    if md:
        with open(md[0]["path"], encoding="utf-8", errors="replace") as fh:
            report = {"name": md[0]["name"], "path": md[0]["path"], "text": fh.read(MAX_REPORT)}

    issues = None
    src = _find_issues(files)
    if src is not None:
        issues = {"name": src["name"], "path": src["path"], "columns": [], "rows": [], "total": 0, "geojson": False}
        if src["size"] > MAX_ISSUES_BYTES:
            issues["error"] = "The issues file is too large to list here; download it instead."
        else:
            try:
                parsed = _issues_csv(src["path"]) if src["name"].lower().endswith(".csv") else _issues_geojson(src["path"])
                issues.update(parsed)
            except Exception as e:  # noqa: BLE001 - a file the bot wrote badly is shown as such, not as a crash
                issues["error"] = f"Could not read {src['name']}: {e}"

    return {"outputs": files, "report": report, "issues": issues}
