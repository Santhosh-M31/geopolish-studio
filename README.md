# GEOPolish Studio

Drop local geospatial files and have the GEOPolish expert check and clean them.

- **Drop zone.** GeoJSON, GeoPackage, Shapefile (all its parts, or a .zip), KML/KMZ, GPX, CSV with
  coordinates, GeoParquet, ZIP. Each drop becomes a job folder; the files are copied byte for byte into
  its `input/` and never changed.
- **Quick look.** Local Python, no bot: format, rows, geometry types, CRS as stored, extent, columns and
  empty geometries for every file and layer, plus a small map. The satellite basemap is off until you
  switch it on.
- **Chat with GEOPolish.** "Start GEOPolish", three presets (Check only, Check and suggest fixes,
  Translate attributes), live progress, a Stop button. GEOPolish writes only to the job's `output/`.
- **Results.** Its report, the files it wrote (with download buttons), a before/after map and a table of
  flagged rows that zooms the map.
- **History.** Past jobs in the sidebar; opening one brings back its report, outputs, map and chat.

## Setup

1. **Fused running.** Start Fused (fused-render) on your machine. The app needs it running locally.
2. **GEOPolish imported.** Import the GEOPolish expert from the Bots page. The app finds it by the
   `"name": "GEOPolish"` in its `expert.json` under `~/Fused/experts/`, whatever its folder is called.
   Without it the app shows a setup screen with a Retry button.
3. **Copy the app into `~/Fused/app/`.** Put this folder at `~/Fused/app/geopolish-studio/` and open it
   from the Apps page. The first run installs its Python libraries (geopandas, pyogrio, shapely,
   pyproj), which takes a minute and needs the internet once.

## Where things are kept

Everything stays inside the app folder, and nothing is tied to one person's home directory.

```
.fused/data/jobs/<date-time>_<name>/
    input/         your files, exactly as dropped
    output/        what GEOPolish wrote (report.md, issues.geojson, cleaned or suggested data)
    attachments/   screenshots you added in the chat
    job.json       what History shows
    chat.json      the conversation
.fused/cache/      previews, unzipped copies, upload chunks (safe to delete)
```

`.fused/` is machine-local: git ignores it and it is left out when the app is exported, so the data
people drop in is never shared along with the app.

## What leaves the machine

- The messages you send to GEOPolish (it runs as a Claude task on this machine, in the job folder).
  Files are not attached to them; the message gives their paths.
- Satellite tiles from Esri, only while "Satellite basemap" is ticked. The tile server then sees the
  area on screen.

Nothing else. The map library and the Markdown renderer are bundled in `vendor/`.

## How GEOPolish is reached

GEOPolish is an expert, not a browser bot, so the app talks to it through Fused's task API: it starts a
Claude task in the job folder that first loads GEOPolish's memory and skills, then follows them.
Approvals and questions it raises as cards are answered in the Tasks page; the chat says so when one is
waiting. "Approvals" under the chat box chooses whether a new conversation asks before risky steps
(the default) or runs without asking.
