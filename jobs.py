"""Job folders, History and the saved chat of GEOPolish Studio.

main(action=...):
    info      where the app keeps things, the Python it runs on, and whether the GEOPolish expert is installed
    list      past jobs, newest first (the History sidebar)
    create    a new job folder  jobs/<date-time>_<name>/{input,output,attachments}
    get       one job: job.json, chat.json, the files in input/
    scan      re-read input/ after an upload: sizes, shapefile part warnings
    assemble  join the chunks of one large upload into input/<name> (bytes unchanged)
    update    merge fields into job.json (status, summary, task)
    save_chat write chat.json
    settings  read, or with `data` write, the app's settings
"""
from __future__ import annotations

import datetime
import json
import os
import re
import shutil
import sys

import _common as c

SETTINGS = os.path.join(c.DATA_DIR, "settings.json")
JOB_FIELDS = ("status", "summary", "task", "title")


def _slug(name: str) -> str:
    stem = os.path.splitext(os.path.basename(str(name or "")))[0]
    s = re.sub(r"[^A-Za-z0-9]+", "-", stem).strip("-").lower()
    return (s or "upload")[:40]


def _paths(job: str) -> dict:
    d = c.job_dir(job)
    chunks = os.path.join(c.CACHE_DIR, "uploads", job)
    out = {"dir": d, "input": os.path.join(d, "input"), "output": os.path.join(d, "output"),
           "attachments": os.path.join(d, "attachments"), "chunks": chunks}
    for p in out.values():
        os.makedirs(p, exist_ok=True)
    return out


def _input_state(job: str) -> dict:
    """Files now in input/, with the shapefile part report (loose files; a zip is opened by the quick look)."""
    folder = os.path.join(c.job_dir(job), "input")
    files = [{"name": f["name"], "size": f["size"]} for f in c.list_files(folder, skip_hidden=False)]
    by_dir: dict[str, list[str]] = {}
    for f in files:
        by_dir.setdefault(os.path.dirname(f["name"]), []).append(f["name"])
    warnings, notes = [], []
    for sub, names in sorted(by_dir.items()):
        w, n = c.sidecar_report(names, sub)
        warnings += w
        notes += n
    return {"files": files, "warnings": warnings, "notes": notes}


def _job_row(job: str) -> dict | None:
    d = os.path.join(c.JOBS_DIR, job)
    meta = c.read_json(os.path.join(d, "job.json"), None)
    if not isinstance(meta, dict):
        return None
    files = meta.get("files") or []
    return {"id": job, "created": meta.get("created", ""), "title": meta.get("title") or job,
            "files": [f.get("name", "") for f in files][:12], "n_files": len(files),
            "bytes": sum(int(f.get("size") or 0) for f in files),
            "status": meta.get("status") or "uploaded", "summary": meta.get("summary") or ""}


def _create(name: str) -> dict:
    now = datetime.datetime.now()
    base = f"{now:%Y-%m-%d_%H-%M-%S}_{_slug(name)}"
    job, n = base, 1
    while os.path.exists(os.path.join(c.JOBS_DIR, job)):
        n += 1
        job = f"{base}-{n}"
    os.makedirs(os.path.join(c.JOBS_DIR, job))
    c.write_json(os.path.join(c.JOBS_DIR, job, "job.json"),
                 {"id": job, "created": now.astimezone().isoformat(timespec="seconds"),
                  "title": os.path.basename(str(name or "")) or job, "files": [], "status": "uploading",
                  "summary": "", "task": {}})
    return {"id": job, "paths": _paths(job)}


def _assemble(job: str, name: str, upload: str, parts: int) -> dict:
    """Join <chunks>/<upload>.<i> (i = 0..parts-1) into input/<name>. Plain concatenation: the bytes that
    arrive are the bytes that are stored. An existing file is never replaced."""
    p = _paths(job)
    if not name or os.path.basename(name) != name or name in (".", ".."):
        raise ValueError(f"not a file name: {name!r}")
    if not re.match(r"^[A-Za-z0-9_-]{1,80}$", upload or ""):
        raise ValueError("bad upload id")
    dest = os.path.join(p["input"], name)
    if os.path.exists(dest):
        raise ValueError(f"{name} is already in input/; it was not replaced")
    chunk_paths = [os.path.join(p["chunks"], f"{upload}.{i}") for i in range(int(parts))]
    missing = [os.path.basename(x) for x in chunk_paths if not os.path.isfile(x)]
    if missing or not chunk_paths:
        raise ValueError(f"upload is incomplete: {len(missing)} chunk(s) missing")
    tmp = os.path.join(p["chunks"], f"{upload}.joined")
    with open(tmp, "wb") as out:
        for x in chunk_paths:
            with open(x, "rb") as fh:
                shutil.copyfileobj(fh, out, 8 * 1024 * 1024)
    shutil.move(tmp, dest)
    for x in chunk_paths:
        try:
            os.remove(x)
        except OSError:
            pass
    return {"name": name, "size": os.path.getsize(dest)}


def main(action: str = "list", job: str = "", name: str = "", data: str = "", upload: str = "", parts: int = 0):
    os.makedirs(c.JOBS_DIR, exist_ok=True)

    if action == "info":
        return {"app_dir": c.APP_DIR, "jobs_dir": c.JOBS_DIR, "python": sys.executable,
                "expert": c.find_expert(), "settings": c.read_json(SETTINGS, {}) or {},
                "lobby": _paths(c.LOBBY)}

    if action == "list":
        rows = [r for r in (_job_row(j) for j in os.listdir(c.JOBS_DIR)) if r]
        rows.sort(key=lambda r: r["id"], reverse=True)
        return {"jobs": rows}

    if action == "create":
        return _create(name)

    if action == "settings":
        if data:
            new = json.loads(data)
            if not isinstance(new, dict):
                raise ValueError("settings: expected an object")
            cur = c.read_json(SETTINGS, {}) or {}
            cur.update(new)
            c.write_json(SETTINGS, cur)
        return {"settings": c.read_json(SETTINGS, {}) or {}}

    d = c.job_dir(job)
    meta_path = os.path.join(d, "job.json")

    if action == "get":
        meta = c.read_json(meta_path, {}) or {}
        return {"id": job, "meta": meta, "paths": _paths(job),
                "chat": c.read_json(os.path.join(d, "chat.json"), None),
                "input": _input_state(job) if job != c.LOBBY else {"files": [], "warnings": [], "notes": []}}

    if action == "scan":
        state = _input_state(job)
        meta = c.read_json(meta_path, {}) or {}
        meta["files"] = state["files"]
        if meta.get("status") in (None, "", "uploading"):
            meta["status"] = "uploaded"
        c.write_json(meta_path, meta)
        return state

    if action == "assemble":
        return _assemble(job, name, upload, parts)

    if action == "update":
        patch = json.loads(data or "{}")
        meta = c.read_json(meta_path, {}) or {}
        for k in JOB_FIELDS:
            if k in patch:
                meta[k] = patch[k]
        c.write_json(meta_path, meta)
        return {"ok": True}

    if action == "save_chat":
        chat = json.loads(data or "{}")
        if not isinstance(chat, dict):
            raise ValueError("chat: expected an object")
        c.write_json(os.path.join(d, "chat.json"), chat)
        return {"ok": True}

    raise ValueError(f"unknown action: {action!r}")
