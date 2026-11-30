"""Quick look: profile the files of a job folder locally (no bot, nothing leaves the machine).

main(job, which="input"|"output") answers one of
    {"state": "done", ...profile, "preview_path": <GeoJSON for the map, in the cache>}
    {"state": "running", "done", "total", "detail", "job_id"}   a background worker is on it; call again
    {"state": "error" | "cancelled", "error"}

Small folders are profiled in the call. Past INLINE_BYTES the work moves to a detached worker (this same
file run with --worker), so the 60 s limit of a call never applies; the worker also reports its progress
to the app's job list. Results are cached under .fused/cache/look/, keyed by the folder's files.
"""
from __future__ import annotations

import hashlib
import json
import os
import subprocess
import sys
import time

import _common as c

VERSION = "v3"
INLINE_BYTES = 30 * 1024 * 1024
STALE_S = 120


def _exclude_for(which: str):
    if which != "output":
        return None
    return lambda name: "issues" in name.lower() or name.lower().endswith(".md")


def _folder(job: str, which: str) -> str:
    if which not in ("input", "output"):
        raise ValueError("which: expected 'input' or 'output'")
    return os.path.join(c.job_dir(job), which)


def _signature(folder: str) -> tuple[str, int, list]:
    files = [f for f in c.list_files(folder) if "/_" not in "/" + f["name"]]
    h = hashlib.sha256(VERSION.encode())
    for f in files:
        h.update(f"{f['name']}|{f['size']}|{f['mtime']:.3f}\n".encode())
    return h.hexdigest()[:16], sum(f["size"] for f in files), files


def _dirs(job: str, which: str) -> dict:
    base = os.path.join(c.CACHE_DIR, "look", job)
    os.makedirs(base, exist_ok=True)
    return {"base": base, "work": os.path.join(base, f"{which}-work"),
            "status": os.path.join(base, f"{which}.status.json"), "cancel": os.path.join(base, f"{which}.cancel")}


def _result_paths(d: dict, which: str, sig: str) -> tuple[str, str]:
    return (os.path.join(d["base"], f"{which}-{sig}.json"), os.path.join(d["base"], f"{which}-{sig}.preview.geojson"))


def _prune(d: dict, which: str, keep_sig: str) -> None:
    for name in os.listdir(d["base"]):
        if name.startswith(f"{which}-") and name.endswith((".json", ".preview.geojson")):
            if not name.startswith(f"{which}-{keep_sig}."):
                try:
                    os.remove(os.path.join(d["base"], name))
                except OSError:
                    pass


def _compute(job: str, which: str, sig: str, files: list, progress=None, cancelled=None) -> dict:
    import _geo

    d = _dirs(job, which)
    started = time.time()
    res = _geo.profile_folder(_folder(job, which), d["work"], progress, cancelled, _exclude_for(which))
    preview = res.pop("preview")
    out_json, out_preview = _result_paths(d, which, sig)
    tmp = out_preview + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(preview, fh, ensure_ascii=False, separators=(",", ":"))
    os.replace(tmp, out_preview)
    res.update({"state": "done", "which": which, "sig": sig, "preview_path": out_preview,
                "files": [{"name": f["name"], "size": f["size"]} for f in files],
                "took_s": round(time.time() - started, 2)})
    c.write_json(out_json, res)
    _prune(d, which, sig)
    return res


def _alive(pid) -> bool:
    try:
        os.kill(int(pid), 0)
        return True
    except (OSError, ValueError, TypeError):
        return False


def main(job: str = "", which: str = "input", cancel: bool = False, refresh: bool = False):
    folder = _folder(job, which)
    os.makedirs(folder, exist_ok=True)
    d = _dirs(job, which)
    sig, total_bytes, files = _signature(folder)
    job_id = f"gp-look-{hashlib.sha1(f'{job}/{which}'.encode()).hexdigest()[:12]}"
    out_json, out_preview = _result_paths(d, which, sig)

    if cancel:
        with open(d["cancel"], "w") as fh:
            fh.write("1")
        return {"state": "cancelled", "job_id": job_id}

    if not files:
        return {"state": "done", "which": which, "sig": sig, "layers": [], "warnings": [], "notes": [],
                "skipped": [], "bounds": None, "features": 0, "preview_path": "", "files": [], "empty": True}

    if not refresh:
        cached = c.read_json(out_json, None)
        if isinstance(cached, dict) and cached.get("state") == "done" and os.path.isfile(out_preview):
            cached["cached"] = True
            return cached

    st = c.read_json(d["status"], None)
    if isinstance(st, dict) and st.get("sig") == sig and st.get("state") == "running":
        if _alive(st.get("pid")) and time.time() - float(st.get("beat") or 0) < STALE_S:
            return {"state": "running", "done": st.get("done", 0), "total": st.get("total", 0),
                    "detail": st.get("detail", ""), "job_id": job_id}
    if isinstance(st, dict) and st.get("sig") == sig and st.get("state") in ("error", "cancelled") \
            and not refresh and time.time() - float(st.get("beat") or 0) < 5:
        return {"state": st["state"], "error": st.get("error", ""), "job_id": job_id}

    if os.path.exists(d["cancel"]):
        os.remove(d["cancel"])

    if total_bytes <= INLINE_BYTES:
        return _compute(job, which, sig, files)

    c.write_json(d["status"], {"state": "running", "sig": sig, "pid": 0, "beat": time.time(), "done": 0,
                               "total": 0, "detail": "starting"})
    log = open(os.path.join(d["base"], f"{which}.worker.log"), "ab")
    proc = subprocess.Popen([sys.executable, os.path.abspath(__file__), "--worker", job, which, job_id],
                            cwd=c.APP_DIR, stdin=subprocess.DEVNULL, stdout=log, stderr=log,
                            start_new_session=True, env=dict(os.environ))
    c.write_json(d["status"], {"state": "running", "sig": sig, "pid": proc.pid, "beat": time.time(), "done": 0,
                               "total": 0, "detail": "starting"})
    return {"state": "running", "done": 0, "total": 0, "detail": "starting", "job_id": job_id}


# --------------------------------------------------------------------- worker ---
def _report(job_id: str, title: str, **fields) -> bool:
    """One row in the app's job list (best effort). True when the user pressed its cancel."""
    origin = os.environ.get("FUSED_RENDER_ORIGIN", "")
    if not origin:
        return False
    try:
        import urllib.request
        from urllib.parse import quote
        body = json.dumps({"id": job_id, "title": title, "kind": "task", **fields}).encode()
        req = urllib.request.Request(origin + "/api/jobs", data=body, method="POST", headers={
            "Content-Type": "application/json", "X-Fused": "1",
            "X-Fused-Page": quote(os.environ.get("FUSED_RENDER_PAGE", ""), safe="")})
        with urllib.request.urlopen(req, timeout=3) as r:
            return bool(json.loads(r.read() or b"{}").get("cancel_requested"))
    except Exception:  # noqa: BLE001 - reporting is decoration
        return False


def _worker(job: str, which: str, job_id: str) -> None:
    import _geo

    d = _dirs(job, which)
    sig, _total, files = _signature(_folder(job, which))
    title = f"Quick look · {job}"
    state = {"state": "running", "sig": sig, "pid": os.getpid(), "beat": time.time(), "done": 0, "total": 0,
             "detail": "", "asked": False, "last": 0.0}

    def progress(done, total, detail):
        state.update(done=done, total=total, detail=detail, beat=time.time())
        if time.time() - state["last"] >= 1.0:
            state["last"] = time.time()
            c.write_json(d["status"], {k: state[k] for k in ("state", "sig", "pid", "beat", "done", "total", "detail")})
            if _report(job_id, title, state="running", done=done, total=total, detail=detail):
                state["asked"] = True

    def cancelled():
        return state["asked"] or os.path.exists(d["cancel"])

    def finish(st, error=""):
        c.write_json(d["status"], {"state": st, "sig": sig, "pid": os.getpid(), "beat": time.time(), "error": error})

    try:
        _compute(job, which, sig, files, progress, cancelled)
    except _geo.Cancelled:
        finish("cancelled")
        _report(job_id, title, state="cancelled")
        return
    except Exception as e:  # noqa: BLE001
        finish("error", f"{type(e).__name__}: {e}")
        _report(job_id, title, state="error", message=str(e)[:300])
        raise
    finish("done")
    _report(job_id, title, state="done", detail="Quick look ready")


if __name__ == "__main__" and len(sys.argv) >= 5 and sys.argv[1] == "--worker":
    _worker(sys.argv[2], sys.argv[3], sys.argv[4])
