"""Shared paths and small helpers for GEOPolish Studio's data files (no `main`: not callable by itself).

Everything is worked out from this file's own location, never from a fixed home path:

    <app>/.fused/data/jobs/<date-time>_<name>/input/        the user's files, byte for byte, never touched again
    <app>/.fused/data/jobs/<date-time>_<name>/output/       the only place GEOPolish writes
    <app>/.fused/data/jobs/<date-time>_<name>/attachments/  screenshots added in the chat
    <app>/.fused/data/jobs/<date-time>_<name>/job.json      what the History sidebar shows
    <app>/.fused/data/jobs/<date-time>_<name>/chat.json     the conversation
    <app>/.fused/cache/                                     previews, unzipped copies, upload chunks (rebuildable)

`.fused/` is machine-local: git ignores it and an exported app leaves it out, so dropped data is never shared.
"""
from __future__ import annotations

import glob
import json
import os
import re
import tempfile

APP_DIR = os.path.dirname(os.path.abspath(__file__))
DATA_DIR = os.path.join(APP_DIR, ".fused", "data")
CACHE_DIR = os.path.join(APP_DIR, ".fused", "cache")
JOBS_DIR = os.path.join(DATA_DIR, "jobs")
LOBBY = "_lobby"                      # the chat used while no job is open
EXPERT_NAME = "GEOPolish"

_JOB_RE = re.compile(r"^[A-Za-z0-9_][A-Za-z0-9._-]{0,150}$")


def job_dir(job: str, must_exist: bool = True) -> str:
    """The folder of job `job`; raises ValueError for anything that is not a plain job id."""
    job = str(job or "")
    if not _JOB_RE.match(job) or ".." in job:
        raise ValueError(f"not a job id: {job!r}")
    d = os.path.join(DATA_DIR, "lobby") if job == LOBBY else os.path.join(JOBS_DIR, job)
    if must_exist and not os.path.isdir(d):
        if job == LOBBY:
            os.makedirs(d, exist_ok=True)
        else:
            raise ValueError(f"no such job: {job}")
    return d


def read_json(path: str, default=None):
    try:
        with open(path, encoding="utf-8") as fh:
            return json.load(fh)
    except (OSError, ValueError):
        return default


def write_json(path: str, value) -> None:
    """Atomic: calls overlap, and a half-written job.json would lose a job."""
    os.makedirs(os.path.dirname(path), exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path), prefix=".tmp-", suffix=".json")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(value, fh, ensure_ascii=False, indent=1)
        os.replace(tmp, path)
    except BaseException:
        try:
            os.remove(tmp)
        except OSError:
            pass
        raise


def experts_roots() -> list[str]:
    """Where experts live: the `experts/` folder of the Fused workspace this app sits in
    (<workspace>/app/<this app>), then the default workspace in the user's home."""
    roots = [os.path.join(os.path.dirname(os.path.dirname(APP_DIR)), "experts"),
             os.path.join(os.path.expanduser("~"), "Fused", "experts")]
    out = []
    for r in roots:
        r = os.path.realpath(r)
        if r not in out and os.path.isdir(r):
            out.append(r)
    return out


def find_expert(name: str = EXPERT_NAME) -> dict:
    """The expert called `name`, found by the `name` in its expert.json (never by folder name or id)."""
    for root in experts_roots():
        for path in sorted(glob.glob(os.path.join(root, "*", "expert.json"))):
            spec = read_json(path, None)
            if isinstance(spec, dict) and str(spec.get("name") or "").strip().lower() == name.lower():
                face = spec.get("face") if isinstance(spec.get("face"), dict) else {}
                return {"found": True, "name": str(spec.get("name")), "about": str(spec.get("about") or ""),
                        "face": {"shape": str(face.get("shape") or ""), "color": str(face.get("color") or ""),
                                 "icon": str(face.get("icon") or "")}}
    return {"found": False, "name": name, "about": "", "face": {}}


def list_files(folder: str, skip_hidden: bool = True) -> list[dict]:
    """Every file under `folder`, as paths relative to it, sorted."""
    out = []
    for base, dirs, files in os.walk(folder):
        if skip_hidden:
            dirs[:] = [d for d in dirs if not d.startswith(".")]
        dirs.sort()
        for f in sorted(files):
            if skip_hidden and f.startswith("."):
                continue
            p = os.path.join(base, f)
            try:
                st = os.stat(p)
            except OSError:
                continue
            out.append({"name": os.path.relpath(p, folder).replace(os.sep, "/"), "path": p,
                        "size": st.st_size, "mtime": st.st_mtime})
    return out


SHP_PARTS = (".shp", ".shx", ".dbf", ".prj", ".cpg")


def sidecar_report(names: list[str], where: str = "") -> tuple[list[str], list[str]]:
    """`(warnings, notes)` about the shapefiles among `names` (file names of ONE folder).
    Report only: nothing here creates, repairs or guesses a missing part."""
    stems: dict[str, dict[str, str]] = {}
    for n in names:
        base = os.path.basename(n)
        stem, ext = os.path.splitext(base)
        if ext.lower() in SHP_PARTS:
            stems.setdefault(stem.lower(), {})[ext.lower()] = base
    warnings, notes = [], []
    pre = f"{where}: " if where else ""
    for parts in stems.values():
        if ".shp" not in parts:
            have = ", ".join(sorted(parts.values()))
            warnings.append(f"{pre}{have} — shapefile part(s) without their .shp, so there is no geometry to read.")
            continue
        shp = parts[".shp"]
        if ".shx" not in parts:
            warnings.append(f"{pre}{shp} is missing its .shx (the shape index). Most tools refuse to open it. Not repaired.")
        if ".dbf" not in parts:
            warnings.append(f"{pre}{shp} is missing its .dbf (the attribute table). Not repaired.")
        if ".prj" not in parts:
            notes.append(f"{pre}{shp} has no .prj, so its coordinate system is not stored. Left as it is.")
        if ".cpg" not in parts:
            notes.append(f"{pre}{shp} has no .cpg, so its text encoding is not declared. Left as it is.")
    return warnings, notes
