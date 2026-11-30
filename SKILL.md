---
name: geopolish-studio
description: Job folders for geospatial files. List jobs, profile a job's files (format, rows, CRS, extent, columns), read what GEOPolish wrote for it.
approve: [jobs.py]
---
# GEOPolish Studio

Each upload is a job folder under `.fused/data/jobs/<date-time>_<name>/` with `input/` (the user's files,
never changed), `output/` (what the GEOPolish expert wrote), `job.json` and `chat.json`. The page and
these files share that folder. A job id is the folder name, as `jobs.py` lists it.

`_common.py` and `_geo.py` are helpers without a `main`; they cannot be called.

## jobs.py
Job folders, History and the saved chat. `list`, `get` and `info` read only; `create`, `scan`, `assemble`,
`update`, `save_chat` and `settings` (with `data`) write inside `.fused/data/`. Nothing in `input/` is ever
replaced.
- Args: `action` (str, default "list": one of info, list, create, get, scan, assemble, update, save_chat,
  settings), `job` (str, default "": the job id, needed by every action except info, list, create and
  settings), `name` (str, default "": the file name for create and assemble), `data` (str, default "": a
  JSON object for update, save_chat and settings), `upload` (str, default "": the upload id for
  assemble), `parts` (int, default 0: the number of chunks for assemble)
- Returns: by action. `list` -> `{"jobs": [{"id", "created", "title", "files", "n_files", "bytes", "status",
  "summary"}]}`; `get` -> `{"id", "meta", "paths", "chat", "input": {"files", "warnings", "notes"}}`;
  `create` -> `{"id", "paths"}`; `info` -> `{"app_dir", "jobs_dir", "python", "expert", "settings", "lobby"}`
- Example: `{"action":"py","app":"geopolish-studio","file":"jobs.py","args":{"action":"list"}}`

## quicklook.py
Profiles every file and layer in a job's `input/` or `output/` folder: format, row count, geometry
types, CRS as stored, extent, column names, empty geometries. Reads the folder; writes only its cached
result and a map preview under `.fused/cache/look/`. A large folder is handed to a background worker and
the call answers `running`; call again until it answers `done`.
- Args: `job` (str, required: the job id), `which` (str, default "input": "input" or "output"),
  `cancel` (bool, default false: stop a running background worker), `refresh` (bool, default false:
  ignore the cached result)
- Returns: `{"state": "done", "layers": [{"id", "file", "layer", "format", "rows", "geom_types", "empty",
  "crs", "crs_name", "crs_note", "extent", "columns", "shown", "preview_note"}], "warnings", "notes",
  "skipped", "bounds", "features", "preview_path", "files"}`, or `{"state": "running", "done", "total",
  "detail", "job_id"}`, or `{"state": "error" | "cancelled", "error"}`
- Example: `{"action":"py","app":"geopolish-studio","file":"quicklook.py","args":{"job":"2026-11-30_10-13-01_parcels-test"}}`

## results.py
What GEOPolish wrote for a job: the files in `output/`, the report, and the flagged rows of the issues
file. Reads `output/`; writes nothing.
- Args: `job` (str, required: the job id)
- Returns: `{"outputs": [{"name", "path", "size", "mtime"}], "report": {"name", "path", "text"} | null,
  "issues": {"name", "path", "columns", "rows", "total", "geojson"} | null}`; each issues row carries
  `_bbox` (`[west, south, east, north]`) when it has a location
- Example: `{"action":"py","app":"geopolish-studio","file":"results.py","args":{"job":"2026-11-30_10-13-01_parcels-test"}}`
