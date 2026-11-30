// GEOPolish Studio: the page's logic. Loaded by index.html through fused.rawUrl("app.js").
(() => {
"use strict";
// ============================================================== basics ===
const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PY = { jobs: "./jobs.py", look: "./quicklook.py", results: "./results.py" };
const LOBBY = "_lobby";                       // the chat used while no job is open
const EXPERT = "GEOPolish";
const DIRECT_UPLOAD_MAX = 24 * 1024 * 1024;   // larger files go up in chunks
const CHUNK = 16 * 1024 * 1024;
const IMAGE_RE = /\.(png|jpe?g|gif|webp)$/i;
const SATELLITE = "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}";
const PRESETS = [
  { label: "Check only", text: "Check only: profile every file and layer in input/ and report the problems you find. Change nothing and write no cleaned data, only output/report.md and output/issues.geojson." },
  { label: "Check and suggest fixes", text: "Check and suggest fixes: profile the data, report the problems, and propose numbered fixes (what, why, how many rows each touches). Apply nothing. I will reply with the numbers to apply." },
  { label: "Translate attributes", text: "Translate attributes: find the attribute values that are not in English and propose _en columns for them. Show me 10 sample translations per column first and wait for my OK before writing anything." },
];

function isPreview() {
  if (new URLSearchParams(location.search).get("_preview") === "1") return true;
  try {
    let w = window;
    while (w.parent && w.parent !== w) {
      w = w.parent;
      if (new URLSearchParams(w.location.search).get("_preview") === "1") return true;
    }
  } catch (e) { /* cross-origin ancestor: the climb ends here */ }
  return false;
}

function el(tag, attrs, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === "class") n.className = v;
    else if (k === "text") n.textContent = v;
    else if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
    else n.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids.flat()) if (kid !== null && kid !== undefined && kid !== false) n.append(kid);
  return n;
}
const fmtBytes = (b) => (b < 1024 ? b + " B" : b < 1048576 ? (b / 1024).toFixed(1) + " KB" : b < 1073741824 ? (b / 1048576).toFixed(1) + " MB" : (b / 1073741824).toFixed(2) + " GB");
const fmtNum = (n) => (n === null || n === undefined ? "?" : Number(n).toLocaleString());
const baseName = (p) => String(p || "").split(/[\\/]/).pop();
const uid = () => Math.random().toString(36).slice(2, 10);
const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
function fmtDate(iso) {
  const d = new Date(iso);
  return isNaN(d) ? String(iso || "") : d.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}
let toastTimer = 0;
function toast(msg, ok) {
  const t = $("toast");
  t.textContent = msg; t.className = "toast" + (ok ? " ok" : ""); t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => (t.hidden = true), ok ? 3500 : 9000);
}
// Every call is independent (key: null): jobs.py serves several actions, and the default
// per-file stale-cancel would drop a save because a listing started after it.
const run = (py, params) => fused.runPython(py, params || {}, { key: null });
const errText = (e) => (e && (e.message || e.error)) || String(e);

// ============================================================== state ===
const LOCAL = fused.env === "local";
const S = {
  info: null, expertOk: false, skipSetup: false, settings: {},
  jobs: [], jobId: null, job: null, paths: null, token: 0,
  look: null, lookOut: null, results: null,
  chat: null, chatScope: LOBBY, rows: [], pendingFiles: [],
};
const LIVE = { on: false, scope: "", timer: 0, sentAt: 0, sawRunning: false, quiet: 0, stopping: 0, wantStop: false, lastRow: null, busy: false };

// ============================================================ markdown ===
function localHref(href) {
  if (!href) return null;
  if (/^file:\/\//i.test(href)) href = decodeURIComponent(href.replace(/^file:\/\//i, ""));
  if (/^(\/|[A-Za-z]:[\\/])/.test(href) && !href.startsWith("//")) {
    try { return fused.rawUrl(decodeURI(href)); } catch (e) { return null; }
  }
  return null;
}
// Bot text is data: render it, then drop anything that could run code or call out of the machine.
function md(text) {
  const tpl = document.createElement("template");
  try { tpl.innerHTML = window.marked.parse(String(text || ""), { gfm: true, breaks: false }); }
  catch (e) { tpl.content.append(document.createTextNode(String(text || ""))); }
  tpl.content.querySelectorAll("script,style,iframe,object,embed,link,meta,form,input,button,textarea,select,svg,math,video,audio,source,base").forEach((n) => n.remove());
  tpl.content.querySelectorAll("*").forEach((n) => {
    for (const a of Array.from(n.attributes)) {
      if (/^on/i.test(a.name) || a.name === "style" || a.name === "srcset") n.removeAttribute(a.name);
    }
    if (n.tagName === "A") {
      const href = n.getAttribute("href") || "";
      const local = localHref(href);
      if (local) { n.setAttribute("href", local); n.setAttribute("target", "_blank"); }
      else if (/^(https?:|mailto:)/i.test(href)) { n.setAttribute("target", "_blank"); n.setAttribute("rel", "noopener noreferrer"); }
      else n.removeAttribute("href");
    }
    if (n.tagName === "IMG") {
      const local = localHref(n.getAttribute("src") || "");
      if (local) n.setAttribute("src", local);
      else n.replaceWith(document.createTextNode(n.getAttribute("alt") || "[image]"));   // never fetch a remote image
    }
  });
  const box = el("div", { class: "md" });
  box.append(tpl.content);
  return box;
}

// ================================================================ face ===
function drawFace(face) {
  const NS = "http://www.w3.org/2000/svg";
  const shapes = {
    cloud: "M9 25a6 6 0 0 1-.6-12A8 8 0 0 1 23.6 11 6.5 6.5 0 0 1 23 25z",
    drop: "M16 3c5 6.5 9 10.5 9 15.5a9 9 0 0 1-18 0C7 13.5 11 9.5 16 3z",
    hexagon: "M16 3l11 6.5v13L16 29 5 22.5v-13z",
  };
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", "0 0 32 32"); svg.setAttribute("width", "30"); svg.setAttribute("height", "30");
  const d = shapes[face && face.shape];
  const body = document.createElementNS(NS, d ? "path" : "circle");
  if (d) body.setAttribute("d", d); else { body.setAttribute("cx", "16"); body.setAttribute("cy", "16"); body.setAttribute("r", "13"); }
  // The face colour is the expert's own (from its expert.json); anything else falls back to the accent.
  body.setAttribute("fill", face && /^#[0-9a-f]{3,8}$/i.test(face.color || "") ? face.color : css("--accent"));
  svg.append(body);
  for (const cx of ["12.5", "19.5"]) {
    const eye = document.createElementNS(NS, "circle");
    eye.setAttribute("cx", cx); eye.setAttribute("cy", "18"); eye.setAttribute("r", "1.6"); eye.setAttribute("class", "eye");
    svg.append(eye);
  }
  $("face").replaceChildren(svg);
}

// ================================================================= map ===
const MAP = { map: null, ready: false, data: {}, hidden: { before: new Set(), after: new Set() }, sat: false, popup: null, wantFit: false, cursor: null, step: 0 };
const EMPTY = { type: "FeatureCollection", features: [] };
const GROUPS = ["before", "after", "flag"];
const GROUP_NAME = { before: "Original", after: "Cleaned or suggested", flag: "Flagged" };
function groupColor(g) { return css(g === "before" ? "--c-before" : g === "after" ? "--c-after" : "--c-flag"); }

function initMap() {
  if (MAP.map || !window.maplibregl) return;
  const map = new maplibregl.Map({
    container: "map", attributionControl: false, center: [0, 20], zoom: 0.8,
    // A background layer only: no glyphs, sprites or tiles, so the map asks nothing of the network.
    style: { version: 8, sources: {}, layers: [{ id: "bg", type: "background", paint: { "background-color": css("--alt") } }] },
  });
  MAP.map = map;
  map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "top-left");
  map.addControl(new maplibregl.ScaleControl({ unit: "metric" }), "bottom-right");
  map.on("load", () => {
    map.addSource("grat", { type: "geojson", data: EMPTY });
    map.addLayer({ id: "grat", type: "line", source: "grat" });
    for (const g of GROUPS) {
      map.addSource(g, { type: "geojson", data: decorate(MAP.data[g] || EMPTY) });
      for (const [suffix, type] of [["-fill", "fill"], ["-line", "line"], ["-pt", "circle"], ["-dot", "circle"]]) map.addLayer({ id: g + suffix, type, source: g });
    }
    map.addSource("hl", { type: "geojson", data: EMPTY });
    map.addLayer({ id: "hl-line", type: "line", source: "hl" });
    MAP.ready = true;
    paintMap(); applyFilters(); applyVisibility(); updateGraticule();
    if (MAP.sat) setSatellite(true);
    if (MAP.wantFit) fitMap();
  });
  map.on("click", onMapClick);
  map.on("moveend", updateGraticule);
  map.on("mousemove", (e) => {
    const hit = MAP.ready && map.queryRenderedFeatures(e.point, { layers: dataLayers() }).length;
    map.getCanvas().style.cursor = hit ? "pointer" : "";
    MAP.cursor = e.lngLat; drawMapNote();
  });
  map.on("mouseout", () => { MAP.cursor = null; drawMapNote(); });
  new ResizeObserver(() => map.resize()).observe($("map"));
}
const SUFFIXES = ["-fill", "-line", "-pt", "-dot"];
function dataLayers() { return GROUPS.flatMap((g) => SUFFIXES.map((s) => g + s)).filter((id) => MAP.map.getLayer(id)); }
// What the map draws for a FeatureCollection. The tiler drops a polygon whose signed area is near zero,
// which is exactly a self-crossing "bow-tie" ring, so every polygon also gets its rings as lines (_o).
// And each line or polygon gets a centre dot (_a) shown only while the shape is too small to see (_z).
function decorate(fc) {
  const out = [];
  for (const f of (fc && fc.features) || []) {
    const g = f && f.geometry;
    if (!g) continue;
    out.push(f);
    if (g.type === "Point" || g.type === "MultiPoint") continue;
    const rings = g.type === "Polygon" ? g.coordinates : g.type === "MultiPolygon" ? g.coordinates.flat() : null;
    if (rings) out.push({ type: "Feature", geometry: { type: "MultiLineString", coordinates: rings }, properties: Object.assign({ _o: 1 }, f.properties) });
    const b = geomBounds(g);
    if (!isFinite(b[0])) continue;
    const span = Math.max(b[2] - b[0], b[3] - b[1], 1e-9);
    out.push({ type: "Feature", geometry: { type: "Point", coordinates: [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2] },
      properties: Object.assign({ _a: 1, _z: Math.max(0, Math.min(24, Math.log2((360 * 10) / (512 * span)))) }, f.properties) });
  }
  return { type: "FeatureCollection", features: out };
}
// With no basemap there is nothing to get one's bearings from: a lon/lat grid, drawn locally.
function updateGraticule() {
  if (!MAP.ready) return;
  const b = MAP.map.getBounds();
  const w = Math.max(-180, b.getWest()), e = Math.min(180, b.getEast()), s = Math.max(-85, b.getSouth()), n = Math.min(85, b.getNorth());
  const steps = [30, 10, 5, 2, 1, 0.5, 0.2, 0.1, 0.05, 0.02, 0.01, 0.005, 0.002, 0.001, 0.0005, 0.0002, 0.0001];
  const step = steps.find((x) => (e - w) / x >= 4) || steps[steps.length - 1];
  const lines = [];
  for (let x = Math.ceil(w / step) * step; x <= e && lines.length < 200; x += step) lines.push([[x, s], [x, n]]);
  for (let y = Math.ceil(s / step) * step; y <= n && lines.length < 400; y += step) lines.push([[w, y], [e, y]]);
  MAP.step = step;
  MAP.map.getSource("grat").setData({ type: "FeatureCollection", features: [{ type: "Feature", geometry: { type: "MultiLineString", coordinates: lines }, properties: {} }] });
  drawMapNote();
}
function drawMapNote() {
  const c = MAP.cursor, d = MAP.step && MAP.step < 0.01 ? 5 : 3;
  $("mapNote").textContent = (c ? c.lng.toFixed(5) + ", " + c.lat.toFixed(5) + " · " : "") + (MAP.step ? "grid every " + (MAP.step >= 1 ? MAP.step : MAP.step.toFixed(d).replace(/0+$/, "")) + "° · " : "") +
    (MAP.sat ? "Imagery © Esri, Maxar, Earthstar Geographics. Esri's servers see the area on screen." : "Plain background. No outside requests.");
}
// Colours handed to the map do not follow the theme by themselves: read the tokens and set them again.
function paintMap() {
  if (!MAP.ready) return;
  const map = MAP.map, bg = css("--alt");
  map.setPaintProperty("bg", "background-color", bg);
  map.setPaintProperty("grat", "line-color", css("--line"));
  map.setPaintProperty("grat", "line-width", 1);
  for (const g of GROUPS) {
    const c = groupColor(g), flag = g === "flag";
    map.setPaintProperty(g + "-fill", "fill-color", c);
    map.setPaintProperty(g + "-fill", "fill-opacity", flag ? 0.28 : 0.16);
    map.setPaintProperty(g + "-line", "line-color", c);
    map.setPaintProperty(g + "-line", "line-width", flag ? 3 : g === "after" ? 2 : 1.4);
    if (g === "after") map.setPaintProperty(g + "-line", "line-dasharray", [2, 1.5]);
    map.setPaintProperty(g + "-pt", "circle-color", c);
    map.setPaintProperty(g + "-pt", "circle-opacity", flag ? 0.2 : 0.9);
    map.setPaintProperty(g + "-pt", "circle-radius", flag ? 8 : g === "after" ? 3.5 : 4.5);
    map.setPaintProperty(g + "-pt", "circle-stroke-color", flag ? c : bg);
    map.setPaintProperty(g + "-pt", "circle-stroke-width", flag ? 2.5 : 1);
    map.setPaintProperty(g + "-dot", "circle-color", c);
    map.setPaintProperty(g + "-dot", "circle-radius", flag ? 6 : 3.5);
    map.setPaintProperty(g + "-dot", "circle-opacity", flag ? 0.35 : 0.9);
    map.setPaintProperty(g + "-dot", "circle-stroke-color", flag ? c : bg);
    map.setPaintProperty(g + "-dot", "circle-stroke-width", flag ? 2 : 1);
  }
  map.setPaintProperty("hl-line", "line-color", css("--text"));
  map.setPaintProperty("hl-line", "line-width", 3);
  map.setPaintProperty("hl-line", "line-dasharray", [1, 1]);
}
function applyFilters() {
  if (!MAP.ready) return;
  const kind = (...types) => ["match", ["geometry-type"], types, true, false];
  for (const g of GROUPS) {
    const off = Array.from((MAP.hidden[g] || new Set()));
    const shown = off.length ? ["!", ["in", ["get", "_lid"], ["literal", off]]] : true;
    MAP.map.setFilter(g + "-fill", ["all", kind("Polygon", "MultiPolygon"), shown]);
    MAP.map.setFilter(g + "-line", ["all", kind("LineString", "MultiLineString"), shown]);
    MAP.map.setFilter(g + "-pt", ["all", kind("Point", "MultiPoint"), ["!", ["has", "_a"]], shown]);
    MAP.map.setFilter(g + "-dot", ["all", ["has", "_a"], [">", ["get", "_z"], ["zoom"]], shown]);
  }
}
function applyVisibility() {
  if (!MAP.ready) return;
  const on = { before: $("tgBefore").checked, after: $("tgAfter").checked, flag: $("tgFlag").checked };
  for (const g of GROUPS) for (const s of SUFFIXES) MAP.map.setLayoutProperty(g + s, "visibility", on[g] ? "visible" : "none");
}
function setMapData(g, fc) {
  MAP.data[g] = fc || EMPTY;
  if (MAP.ready) MAP.map.getSource(g).setData(decorate(MAP.data[g]));
  if (g !== "before") $(g === "after" ? "tgAfterWrap" : "tgFlagWrap").hidden = !MAP.data[g].features.length;
}
function geomBounds(geom, box) {
  box = box || [Infinity, Infinity, -Infinity, -Infinity];
  const walk = (c) => {
    if (!Array.isArray(c)) return;
    if (typeof c[0] === "number") { box[0] = Math.min(box[0], c[0]); box[1] = Math.min(box[1], c[1]); box[2] = Math.max(box[2], c[0]); box[3] = Math.max(box[3], c[1]); }
    else c.forEach(walk);
  };
  if (geom && geom.type === "GeometryCollection") (geom.geometries || []).forEach((g) => geomBounds(g, box));
  else if (geom) walk(geom.coordinates);
  return box;
}
function fitBox(box, opts) {
  if (!MAP.map || !box || !isFinite(box[0]) || box[0] > box[2]) return;
  const w = Math.max(-180, box[0]), s = Math.max(-85, box[1]), e = Math.min(180, box[2]), n = Math.min(85, box[3]);
  MAP.map.fitBounds([[w, s], [e, n]], Object.assign({ padding: 40, maxZoom: 17, duration: 300 }, opts || {}));
}
function fitMap() {
  if (!MAP.ready) { MAP.wantFit = true; return; }
  MAP.wantFit = false;
  const box = [Infinity, Infinity, -Infinity, -Infinity];
  for (const g of GROUPS) for (const f of (MAP.data[g] || EMPTY).features) geomBounds(f.geometry, box);
  fitBox(box);
}
// Off until the user ticks it: only then does the map ask a tile server for anything.
function setSatellite(on) {
  MAP.sat = on;
  drawMapNote();
  if (!MAP.ready) return;
  const map = MAP.map;
  if (on && !map.getSource("sat")) {
    map.addSource("sat", { type: "raster", tiles: [SATELLITE], tileSize: 256, maxzoom: 19 });
    map.addLayer({ id: "sat", type: "raster", source: "sat" }, "grat");
  } else if (!on && map.getSource("sat")) {
    map.removeLayer("sat"); map.removeSource("sat");
  }
}
function layerOf(group, lid) {
  const look = group === "before" ? S.look : S.lookOut;
  return ((look && look.layers) || []).find((l) => l.id === lid);
}
function onMapClick(e) {
  if (!MAP.ready) return;
  const p = e.point;
  const hits = MAP.map.queryRenderedFeatures([[p.x - 4, p.y - 4], [p.x + 4, p.y + 4]], { layers: dataLayers() });
  if (MAP.popup) { MAP.popup.remove(); MAP.popup = null; }
  // One shape can come back several times (its fill, its outline, its dot) and carry several flags:
  // show each distinct record once, flags first, then the cleaned and the original row.
  const seen = new Set(), items = [];
  for (const h of hits) {
    const props = Object.fromEntries(Object.entries(h.properties || {}).filter(([k]) => !["_o", "_a", "_z"].includes(k)));
    const key = h.source + JSON.stringify(props);
    if (!seen.has(key)) { seen.add(key); items.push({ g: h.source, props }); }
  }
  if (!items.length) return;
  items.sort((a, b) => ["flag", "after", "before"].indexOf(a.g) - ["flag", "after", "before"].indexOf(b.g));
  const body = el("div", { class: "pop" });
  for (const it of items.slice(0, 8)) {
    const lay = layerOf(it.g, it.props._lid);
    const title = GROUP_NAME[it.g] + (lay ? " · " + lay.file + (lay.layer ? " › " + lay.layer : "") : "") + (it.props._row !== undefined ? " · row " + it.props._row : "");
    const rows = Object.entries(it.props).filter(([k]) => !k.startsWith("_"))
      .map(([k, v]) => el("tr", null, el("td", { text: k }), el("td", { text: v === null || v === undefined ? "" : String(v) })));
    body.append(el("b", null, el("span", { class: "swatch sw-" + it.g }), " " + title),
      rows.length ? el("table", null, rows) : el("span", { class: "muted", text: "No attributes." }));
  }
  if (items.length > 8) body.append(el("div", { class: "muted", text: "+" + (items.length - 8) + " more here. Zoom in to separate them." }));
  MAP.popup = new maplibregl.Popup({ maxWidth: "360px" }).setLngLat(e.lngLat).setDOMContent(body).addTo(MAP.map);
}
function highlight(box) {
  if (!MAP.ready) return;
  let g = null;
  if (box) {
    const pad = Math.max((box[2] - box[0]) * 0.08, (box[3] - box[1]) * 0.08, 0.00015);
    const [w, s, e, n] = [box[0] - pad, box[1] - pad, box[2] + pad, box[3] + pad];
    g = { type: "LineString", coordinates: [[w, s], [e, s], [e, n], [w, n], [w, s]] };
  }
  MAP.map.getSource("hl").setData(g ? { type: "FeatureCollection", features: [{ type: "Feature", geometry: g, properties: {} }] } : EMPTY);
}

// ============================================================= history ===
async function refreshHistory() {
  try { S.jobs = (await run(PY.jobs, { action: "list" })).jobs || []; } catch (e) { toast("History: " + errText(e)); return; }
  drawHistory();
}
function statusLabel(st) {
  return ({ uploading: "uploading", uploaded: "uploaded", running: "running", waiting: "waiting for you", done: "done", error: "error", stopped: "stopped" })[st] || st || "uploaded";
}
function statusClass(st) { return "st-" + ({ uploading: "running", running: "running", waiting: "waiting", done: "done", error: "error", stopped: "stopped" }[st] || "none"); }
function drawHistory() {
  const box = $("jobs");
  box.replaceChildren();
  if (!S.jobs.length) { box.append(el("div", { class: "hint", text: "No jobs yet. Drop a file to start one." })); return; }
  for (const j of S.jobs) {
    const files = j.files.slice(0, 3).join(", ") + (j.n_files > 3 ? " +" + (j.n_files - 3) : "");
    box.append(el("button", { class: "job" + (j.id === S.jobId ? " on" : ""), title: j.id, onclick: () => fused.params.set("job", j.id) },
      el("div", { class: "t", text: files || j.title }),
      el("div", { class: "d" }, el("span", { text: fmtDate(j.created) }), el("span", { class: "chip " + statusClass(j.status) }, el("span", { class: "dot" }), statusLabel(j.status))),
      j.summary ? el("div", { class: "s", text: j.summary }) : null));
  }
}
async function setJobMeta(jobId, patch) {
  if (!jobId || jobId === LOBBY) return;
  try { await run(PY.jobs, { action: "update", job: jobId, data: JSON.stringify(patch) }); } catch (e) { /* history is decoration */ }
  if (S.job && S.jobId === jobId) { Object.assign(S.job.meta, patch); drawJobHeader(); }
  refreshHistory();
}

// ============================================================== upload ===
async function collectDropped(dt) {
  const direct = Array.from(dt.files || []);
  const entries = Array.from(dt.items || []).map((it) => (it.webkitGetAsEntry ? it.webkitGetAsEntry() : null));
  if (!entries.some((e) => e && e.isDirectory)) return direct;
  const out = [];
  const readAll = (reader) => new Promise((res) => {
    const acc = [];
    (function next() { reader.readEntries((ents) => { if (!ents.length) res(acc); else { acc.push(...ents); next(); } }, () => res(acc)); })();
  });
  const walk = async (entry) => {
    if (!entry) return;
    if (entry.isFile) out.push(await new Promise((res, rej) => entry.file(res, rej)));
    else if (entry.isDirectory) for (const kid of await readAll(entry.createReader())) await walk(kid);
  };
  for (const e of entries) await walk(e);
  return out;
}
// Copies File objects into the job, unchanged. A file that is already there is never replaced.
async function uploadInto(jobId, paths, files, existing) {
  const have = new Set(existing || []);
  const saved = [], skipped = [];
  const total = files.reduce((n, f) => n + f.size, 0);
  let done = 0;
  const note = $("uploadMsg");
  const tj = fused.trackJob({ title: "Copying " + files.length + " file" + (files.length === 1 ? "" : "s") + " into " + jobId, kind: "task", unit: "bytes", cancellable: true });
  const beat = setInterval(() => tj.update({ done, total }), 10000);
  const stopIfAsked = () => { if (tj.cancelRequested) throw Object.assign(new Error("cancelled"), { cancelled: true }); };
  try {
    for (const f of files) {
      const image = IMAGE_RE.test(f.name);
      const dir = image ? paths.attachments : paths.input;
      const key = (image ? "a:" : "") + f.name;
      if (have.has(key)) { skipped.push(f.name); done += f.size; continue; }
      stopIfAsked();
      tj.update({ done, total, detail: f.name });
      note.hidden = false; note.textContent = "Copying " + f.name + " (" + fmtBytes(f.size) + ")…";
      if (f.size <= DIRECT_UPLOAD_MAX) {
        await fused.uploadFile(dir + "/" + f.name, f);
        done += f.size;
      } else {
        if (image) throw new Error(f.name + " is too large for a screenshot");
        const id = "u" + uid(), parts = Math.ceil(f.size / CHUNK);
        for (let i = 0; i < parts; i++) {
          stopIfAsked();
          const blob = f.slice(i * CHUNK, Math.min(f.size, (i + 1) * CHUNK));
          await fused.uploadFile(paths.chunks + "/" + id + "." + i, blob);
          done += blob.size;
          tj.update({ done, total, detail: f.name });
          note.textContent = "Copying " + f.name + ": " + fmtBytes(Math.min(f.size, (i + 1) * CHUNK)) + " of " + fmtBytes(f.size);
        }
        const r = await run(PY.jobs, { action: "assemble", job: jobId, name: f.name, upload: id, parts: String(parts) });
        if (r.size !== f.size) throw new Error(f.name + ": " + r.size + " bytes arrived, " + f.size + " expected");
      }
      have.add(key);
      saved.push({ name: f.name, path: dir + "/" + f.name, size: f.size, image });
    }
    tj.update({ done, total });
    tj.finish(saved.length + " file" + (saved.length === 1 ? "" : "s") + " copied");
  } catch (e) {
    if (e.cancelled) tj.cancelled(); else tj.fail(errText(e));
    throw e;
  } finally {
    clearInterval(beat);
    note.hidden = true;
  }
  return { saved, skipped };
}
async function startJob(files) {
  files = Array.from(files || []).filter((f) => f && f.name);
  if (!files.length) return null;
  if (!files.some((f) => !IMAGE_RE.test(f.name))) { toast("Drop geodata to start a job. A picture alone is not one."); return null; }
  let made;
  try {
    made = await run(PY.jobs, { action: "create", name: files.find((f) => !IMAGE_RE.test(f.name)).name });
    await uploadInto(made.id, made.paths, files, []);
    const st = await run(PY.jobs, { action: "scan", job: made.id });
    const sizes = Object.fromEntries(st.files.map((f) => [f.name, f.size]));
    const bad = files.filter((f) => !IMAGE_RE.test(f.name) && sizes[f.name] !== f.size).map((f) => f.name);
    if (bad.length) toast("These files did not arrive whole: " + bad.join(", "));
  } catch (e) {
    toast(e.cancelled ? "Upload cancelled. The job folder keeps what was already copied." : "Upload failed: " + errText(e));
    if (made) { try { await run(PY.jobs, { action: "scan", job: made.id }); } catch (e2) { /* nothing to add */ } }
    await refreshHistory();
    return null;
  }
  await refreshHistory();
  fused.params.set("job", made.id);
  return made.id;
}

// ================================================================ jobs ===
function drawJobHeader() {
  if (!S.job) return;
  const meta = S.job.meta || {}, files = (S.job.input && S.job.input.files) || [];
  $("jobId").textContent = S.jobId;
  const st = $("jobStatus");
  st.className = "chip " + statusClass(meta.status); st.lastElementChild.textContent = statusLabel(meta.status);
  $("jobFiles").textContent = files.length + " file" + (files.length === 1 ? "" : "s") + " in input/ · " + fmtBytes(files.reduce((n, f) => n + f.size, 0));
}
function drawWarnings() {
  const box = $("warnings");
  box.replaceChildren();
  const input = (S.job && S.job.input) || {}, look = S.look || {};
  const uniq = (a) => Array.from(new Set(a));
  const warnings = uniq([...(input.warnings || []), ...(look.warnings || [])]);
  const notes = uniq([...(input.notes || []), ...(look.notes || [])]);
  if (warnings.length) box.append(el("div", { class: "banner err" }, el("b", { text: "Check these before going on" }), el("ul", null, warnings.map((w) => el("li", { text: w })))));
  if (notes.length) box.append(el("div", { class: "banner" }, el("b", { text: "Worth knowing (nothing was changed)" }), el("ul", null, notes.map((w) => el("li", { text: w })))));
  if (look.skipped && look.skipped.length) box.append(el("div", { class: "banner info", text: "Not read as geodata: " + look.skipped.join(", ") }));
}
function layerCard(l, group) {
  const types = Object.entries(l.geom_types || {}).map(([k, v]) => k + " × " + fmtNum(v)).join(", ");
  const crs = l.no_geometry ? "—" : (l.crs || l.crs_name) ? [l.crs, l.crs_name].filter(Boolean).join(" · ") : "not stored";
  const ext = l.extent ? l.extent.map((v) => (Math.abs(v) >= 1000 ? v.toFixed(1) : v.toFixed(5))).join(", ") : "—";
  const cols = (l.columns || []).map((c) => c.name);
  const card = el("div", { class: "card layer" });
  const cb = el("input", { type: "checkbox", title: "Show this layer on the map",
    onchange: (e) => { if (e.target.checked) MAP.hidden[group].delete(l.id); else MAP.hidden[group].add(l.id); applyFilters(); } });
  cb.checked = !MAP.hidden[group].has(l.id);
  card.append(el("div", { class: "hd" },
    l.shown ? cb : null, el("b", { text: l.file + (l.layer ? " › " + l.layer : "") }),
    l.format ? el("span", { class: "chip", text: l.format }) : null,
    l.error ? el("span", { class: "chip st-error" }, el("span", { class: "dot" }), "could not be read") : null));
  if (l.error) { card.append(el("div", { class: "why", text: l.error })); return card; }
  card.append(el("dl", null,
    el("dt", { text: "Rows" }), el("dd", { text: fmtNum(l.rows) }),
    el("dt", { text: "Geometry" }), el("dd", { text: l.no_geometry ? "none" : (types || "none") }),
    el("dt", { text: "Empty geometries" }), el("dd", { text: l.no_geometry ? "—" : fmtNum(l.empty) }),
    el("dt", { text: "CRS as stored" }), el("dd", null, crs, l.crs_note ? el("div", { class: "why", text: l.crs_note }) : null),
    el("dt", { text: "Extent", title: "min x, min y, max x, max y, in the stored CRS" }), el("dd", { class: "mono", text: ext, title: "min x, min y, max x, max y, in the stored CRS" }),
    l.encoding ? el("dt", { text: "Text encoding" }) : null, l.encoding ? el("dd", { text: l.encoding }) : null,
    el("dt", { text: "Columns (" + cols.length + ")" }), el("dd", { class: "cols-list", text: cols.join(", ") || "—" }),
    l.preview_note ? el("dt", { text: "Map" }) : null, l.preview_note ? el("dd", { class: "why", text: l.preview_note }) : null));
  return card;
}
function drawLayers(boxId, look, group) {
  $(boxId).replaceChildren(...((look && look.layers) || []).map((l) => layerCard(l, group)));
}
// The quick look answers at once for a small folder. A large one is profiled by a background worker
// that this loop follows (and the app's job list shows), so the 60 s limit of a call never applies.
async function runLook(which, refresh) {
  const jobId = S.jobId, token = S.token;
  let tj = null, first = true;
  const mine = () => S.jobId === jobId && S.token === token;
  const say = (t) => { if (mine() && which === "input") $("lookState").textContent = t; };
  say("Reading the files…");
  try {
    for (;;) {
      const r = await run(PY.look, { job: jobId, which, refresh: first && refresh ? "true" : "false" });
      first = false;
      if (r.state === "running") {
        if (!tj) tj = fused.trackJob({ id: r.job_id, title: "Quick look · " + jobId, kind: "task", cancellable: true });
        tj.update({ done: r.done, total: r.total, detail: r.detail });
        say("Reading large files in the background… " + (r.detail || ""));
        if (tj.cancelRequested) { await run(PY.look, { job: jobId, which, cancel: "true" }); tj.cancelled(); say("Quick look cancelled."); return null; }
        await sleep(900);
        continue;
      }
      if (tj) { if (r.state === "done") tj.finish("Quick look ready"); else if (r.state === "cancelled") tj.cancelled(); else tj.fail(r.error || "failed"); }
      if (!mine()) return null;
      if (r.state !== "done") { say("Quick look " + r.state + (r.error ? ": " + r.error : ".")); return null; }
      let fc = EMPTY;
      if (r.preview_path) { try { fc = await (await fetch(fused.rawUrl(r.preview_path))).json(); } catch (e) { fc = EMPTY; } }
      if (!mine()) return null;
      if (which === "input") {
        S.look = r;
        say(r.empty ? "input/ is empty." :
          r.layers.length + " layer" + (r.layers.length === 1 ? "" : "s") + " · " + fmtNum(r.features) + " feature" + (r.features === 1 ? "" : "s") + " on the map" + (r.took_s && !r.cached ? " · read in " + r.took_s + " s" : ""));
        drawLayers("layers", r, "before"); drawWarnings();
        setMapData("before", fc); fitMap();
      } else {
        S.lookOut = r;
        $("afterBox").hidden = !r.layers.length;
        drawLayers("afterLayers", r, "after");
        setMapData("after", fc);
        if (fc.features.length) fitMap();
      }
      return r;
    }
  } catch (e) {
    if (tj) tj.fail(errText(e));
    say("Quick look failed: " + errText(e));
    return null;
  }
}
async function loadResults() {
  const jobId = S.jobId, token = S.token;
  if (!jobId) return;
  const mine = () => S.jobId === jobId && S.token === token;
  let r;
  try { r = await run(PY.results, { job: jobId }); } catch (e) { if (mine()) $("resultsNote").textContent = "Could not read output/: " + errText(e); return; }
  if (!mine()) return;
  S.results = r;
  const reply = S.chat && [...S.chat.messages].reverse().find((m) => m.role === "bot" && m.state === "done" && m.text);
  const rb = $("reportBox");
  rb.replaceChildren();
  if (r.report) rb.append(md(r.report.text));
  else if (reply) rb.append(el("div", { class: "sub", text: "No report.md in output/ yet. GEOPolish's last reply:" }), md(reply.text));
  rb.hidden = !(r.report || reply);
  $("outputs").replaceChildren(...r.outputs.map((f) => el("div", { class: "file" },
    el("span", { class: "n mono", text: f.name }), el("span", { class: "muted", text: fmtBytes(f.size) }),
    el("a", { class: "btn small", href: fused.rawUrl(f.path), download: baseName(f.name), text: "Download" }))));
  $("outputsBox").hidden = !r.outputs.length;
  $("resultsNote").textContent = r.outputs.length || reply ? "" : "Nothing yet. Ask GEOPolish in the chat; its report and files appear here.";
  $("replyRow").hidden = !LOCAL || !(S.chat && S.chat.messages.length);
  drawIssues(r.issues);
  let flags = EMPTY;
  if (r.issues && r.issues.geojson) { try { flags = await (await fetch(fused.rawUrl(r.issues.path))).json(); } catch (e) { flags = EMPTY; } }
  if (!mine()) return;
  const feats = flags && Array.isArray(flags.features) ? flags.features : [];
  setMapData("flag", { type: "FeatureCollection", features: feats.filter((f) => f && f.geometry).slice(0, 5000) });
  if (r.outputs.some((f) => !/issues|\.md$/i.test(f.name))) runLook("output");
  else { S.lookOut = null; $("afterBox").hidden = true; setMapData("after", EMPTY); }
}
function drawIssues(issues) {
  const box = $("issuesBox"), table = $("issues");
  table.replaceChildren();
  box.hidden = !issues;
  if (!issues) return;
  $("issuesTitle").textContent = "Flagged rows from " + issues.name + " (" + fmtNum(issues.total) + (issues.rows.length < issues.total ? ", first " + fmtNum(issues.rows.length) + " shown" : "") + ")";
  if (issues.error) { table.append(el("tr", null, el("td", { class: "muted", text: issues.error }))); return; }
  const cols = issues.columns.slice(0, 12);
  table.append(el("thead", null, el("tr", null, cols.map((c) => el("th", { text: c })))));
  const body = el("tbody");
  for (const row of issues.rows) {
    const tr = el("tr", { class: "zoom" }, cols.map((c) => el("td", { text: row[c] === null || row[c] === undefined ? "" : String(row[c]) })));
    tr.addEventListener("click", () => {
      body.querySelectorAll("tr.sel").forEach((n) => n.classList.remove("sel"));
      tr.classList.add("sel");
      let box2 = row._bbox;
      if (!box2 && row.row !== undefined && row.row !== null) {   // no place in the issues file: find the original row
        const hit = (MAP.data.before || EMPTY).features.find((f) => String(f.properties._row) === String(row.row));
        if (hit) box2 = geomBounds(hit.geometry);
      }
      if (!box2) { highlight(null); toast("This row has no location to zoom to (for example, its geometry is missing)."); return; }
      $("tgFlag").checked = true; applyVisibility();
      fitBox(box2, { maxZoom: 16, padding: 80 }); highlight(box2);
      document.querySelector(".mapwrap").scrollIntoView({ behavior: "smooth", block: "center" });
    });
    body.append(tr);
  }
  table.append(body);
}
async function openJob(jobId) {
  const token = ++S.token;
  stopLive();
  S.jobId = jobId; S.job = null; S.look = null; S.lookOut = null; S.results = null;
  MAP.hidden.before.clear(); MAP.hidden.after.clear();
  for (const g of GROUPS) setMapData(g, EMPTY);
  highlight(null);
  if (MAP.popup) { MAP.popup.remove(); MAP.popup = null; }
  $("jobView").hidden = !jobId;
  $("drop").classList.toggle("compact", !!jobId);
  $("dropTitle").textContent = jobId ? "Drop more files to start another job" : "Drop geodata here";
  $("dropSub").hidden = !!jobId;
  $("main").scrollTop = 0;
  drawHistory();
  let d;
  try { d = await run(PY.jobs, { action: "get", job: jobId || LOBBY }); }
  catch (e) {
    if (S.token === token) { toast("Could not open " + (jobId || "the chat") + ": " + errText(e)); if (jobId) fused.params.set("job", ""); }
    return;
  }
  if (S.token !== token) return;
  S.job = d; S.paths = d.paths;
  S.chatScope = jobId || LOBBY;
  S.chat = d.chat && Array.isArray(d.chat.messages) ? d.chat : { version: 1, messages: [], task: {} };
  S.chat.task = S.chat.task || {};
  S.pendingFiles = []; drawPending();
  drawChat(); scrollChat(); drawBotStatus();
  for (const ms of [0, 300, 900, 2000]) setTimeout(() => { if (S.token === token) scrollChat(); }, ms);   // once the Markdown has laid out
  if (jobId) {
    drawJobHeader(); drawWarnings();
    $("layers").replaceChildren(); $("afterBox").hidden = true; $("reportBox").hidden = true; $("outputsBox").hidden = true; $("issuesBox").hidden = true;
    initMap(); setTimeout(() => MAP.map && MAP.map.resize(), 0);
    runLook("input");
    loadResults();
  }
  if (LOCAL && S.chat.messages.some((m) => m.role === "bot" && m.state === "working")) startLive();
}

// ================================================================ chat ===
let saveTimer = 0;
function saveChat(now) {
  const scope = S.chatScope, chat = S.chat;
  clearTimeout(saveTimer);
  const go = () => run(PY.jobs, { action: "save_chat", job: scope, data: JSON.stringify(chat, (k, v) => (k.startsWith("_") ? undefined : v)) })
    .catch((e) => console.warn("chat not saved:", errText(e)));
  if (now) go(); else saveTimer = setTimeout(go, 600);
}
function findRow(task) {
  if (!task || !(task.key || task.entryId)) return null;
  return S.rows.find((r) => (task.key && (r.session_id === task.key || r.key === task.key)) || (task.entryId && r.entry_id === task.entryId)) || null;
}
function scrollChat() { const m = $("msgs"); m.scrollTop = m.scrollHeight; }
function fileChips(files) {
  return el("div", { class: "attach" }, files.map((f) => el("span", { class: "chip", title: f.path, text: (f.image ? "🖼 " : "📎 ") + f.name })));
}
function botMessageNode(m, isLast) {
  const wrap = el("div", { class: "msg bot", "data-id": m.id });
  const working = m.state === "working";
  const cls = "bubble" + (m.state === "failed" ? " fail" : "");
  if (m.text) wrap.append(el("div", { class: cls }, md(m.text)));
  else if (working) wrap.append(el("div", { class: "bubble" }, el("span", { class: "typing" }, el("i"), el("i"), el("i"))));
  else wrap.append(el("div", { class: cls }, el("span", { class: "muted", text: m.state === "stopped" ? "Stopped before it replied." : m.state === "failed" ? "The task failed without a reply." : "(no reply)" })));
  if (working) {
    const row = LIVE.lastRow;
    if (row && row.status === "needs_attention") {
      const isQ = row.attention && row.attention.tool === "AskUserQuestion";
      wrap.append(el("div", { class: "bubble warn" },
        el("b", { text: isQ ? "GEOPolish asked a question in the Tasks page." : "GEOPolish is waiting for your approval in the Tasks page." }),
        row.attention && row.attention.summary ? el("div", { class: "mono", text: String(row.attention.summary).slice(0, 300) }) : null,
        el("div", null, el("a", { onclick: () => openTasksPage(row.key), text: "Open the Tasks page" }), " to answer it. This app cannot approve for you.")));
    }
    wrap.append(el("div", { class: "live" }, el("span", { class: "dot run" }),
      el("span", { class: "txt", text: m.liveLine || "Starting…", title: m.liveLine || "" }),
      el("button", { class: "btn small danger", onclick: stopTurn, text: "Stop" })));
  }
  const acts = m.activity || [];
  if (acts.length) {
    wrap.append(el("details", { class: "act", open: m._open ? true : null, ontoggle: (e) => { m._open = e.target.open; } },
      el("summary", { text: acts.length + " step" + (acts.length === 1 ? "" : "s") + (working ? " so far" : "") }),
      el("ol", null, acts.map((a) => el("li", { class: a.k, text: (a.k === "action" && a.st === "error" ? "✗ " : "") + a.text })))));
  }
  if (!working && isLast && m.options && m.options.length && !m.answered) {
    wrap.append(el("div", { class: "opts" }, m.options.map((o) => el("button", { class: "btn small", text: o, onclick: () => { m.answered = o; send(o); } }))));
  }
  wrap.append(el("div", { class: "meta", text: (m.state === "stopped" ? "stopped · " : m.state === "failed" ? "failed · " : "") + fmtDate(m.ts) }));
  return wrap;
}
function drawChat() {
  const box = $("msgs");
  const stick = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  box.replaceChildren();
  const msgs = (S.chat && S.chat.messages) || [];
  if (!msgs.length) {
    box.append(el("div", { class: "empty", text: !LOCAL ? "The chat needs Fused running locally."
      : !S.expertOk ? "GEOPolish isn't installed on this machine."
      : "Click “Start GEOPolish” to say hello, or pick a preset below. " + (S.jobId ? "It works on this job's input/ folder and writes only to its output/ folder." : "Drop a file first to give it something to check.") }));
  }
  const last = msgs[msgs.length - 1];
  for (const m of msgs) {
    if (m.role === "user") {
      box.append(el("div", { class: "msg user" }, el("div", { class: "bubble", text: m.text }),
        m.files && m.files.length ? fileChips(m.files) : null, el("div", { class: "meta", text: fmtDate(m.ts) })));
    } else if (m.role === "bot") box.append(botMessageNode(m, m === last));
    else box.append(el("div", { class: "sys", text: m.text }));
  }
  if (stick) scrollChat();
}
function redrawLiveMessage(m) {
  const box = $("msgs");
  const old = box.querySelector('[data-id="' + m.id + '"]');
  if (!old) { drawChat(); return; }
  const stick = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  old.replaceWith(botMessageNode(m, m === S.chat.messages[S.chat.messages.length - 1]));
  if (stick) scrollChat();
}
// idle / running / waiting / paused / error, in plain words, from the task this chat talks to.
function botState() {
  if (!LOCAL) return { st: "error", text: "needs Fused running locally" };
  if (!S.expertOk) return { st: "missing", text: "not installed on this machine" };
  const task = S.chat && S.chat.task, row = findRow(task);
  const working = !!(S.chat && S.chat.messages.some((m) => m.role === "bot" && m.state === "working"));
  if (row) {
    if (row.status === "needs_attention") return { st: "waiting", text: "waiting for you in the Tasks page", row };
    if (row.status === "blocked") return { st: "paused", text: "paused" + (row.blocked_reason ? ": " + row.blocked_reason : ""), row };
    if (row.status === "queued" || row.status === "upcoming") return { st: "waiting", text: "waiting its turn" + (row.queue_ahead_title ? " behind “" + row.queue_ahead_title.slice(0, 40) + "”" : ""), row, queued: true };
    if (row.status === "in_progress") return { st: "running", text: "running", row };
    if (row.failed && !working) return { st: "error", text: "the last task ended in an error", row };
  }
  if (working) return { st: "running", text: "running" };
  return { st: "idle", text: task && (task.key || task.entryId) ? "idle · ready" : "idle · not started for this " + (S.jobId ? "job" : "chat") };
}
function drawBotStatus() {
  const b = botState();
  $("botStatus").textContent = b.text; $("botStatus").title = b.text;
  const pill = $("expertPill");
  pill.hidden = !LOCAL;
  pill.className = "chip st-" + b.st;
  $("expertPillText").textContent = EXPERT + " · " + (b.st === "missing" ? "not installed" : b.st);
  $("stopBtn").hidden = !LIVE.on;
  const note = $("chatNote");
  note.replaceChildren();
  if (b.row && (b.st === "paused" || b.st === "error" || b.queued)) {
    note.append(b.st === "paused" ? "GEOPolish is paused" + (b.row.blocked_reason ? " (" + b.row.blocked_reason + ")" : "") + ". "
      : b.st === "error" ? "GEOPolish's last task ended in an error. "
      : "GEOPolish is waiting behind another task that uses this folder" + (b.row.queue_ahead_title ? " (“" + b.row.queue_ahead_title.slice(0, 60) + "”)" : "") + ". ",
      el("a", { onclick: () => openTasksPage(b.row.key), text: "Open the Tasks page to resume it" }), ". The chat unlocks by itself as soon as it is idle.");
    note.hidden = false;
  } else note.hidden = true;
  const locked = !LOCAL || !S.expertOk || b.st === "paused";
  for (const id of ["box", "sendBtn", "clipBtn", "replyBtn", "replyInput"]) $(id).disabled = locked;
  $("startBtn").hidden = !LOCAL;
  $("startBtn").disabled = LIVE.busy;
  const task = S.chat && S.chat.task;
  $("modeSel").title = task && task.entryId
    ? "This conversation runs as “" + (task.mode === "auto" ? "run without asking" : "ask me before risky steps") + "”. A change applies to the next conversation."
    : "Applies to the conversation you start next";
}
async function openTasksPage(key) {
  try { window.open(await fused.tasks.ui(key ? { task: key } : {}), "_blank", "noopener"); }
  catch (e) { toast("Open the Tasks page from the Fused sidebar (" + errText(e) + ")"); }
}

// What a new task is told. Each task is a fresh session, so this carries everything it needs: who it
// is, where the files are, where it may write, and the shape of answers this page knows how to show.
function preamble() {
  const p = S.paths, job = S.jobId;
  const lines = [
    "You are working for the GEOPolish Studio app as the user's " + EXPERT + " expert.",
    "",
    "FIRST call the tool mcp__fused_render__expert_pull with expert \"" + EXPERT + "\" and follow that guidance (its memory and skills) in everything below. If the tool is not available, say so in your first line and go on with these defaults: investigate first, profile every dataset, never quietly fix anything.",
    "",
  ];
  if (job) {
    lines.push("Job folder: " + p.dir,
      "- " + p.input + " holds the user's original files. READ ONLY: never change, convert, rename, move or delete anything in it, and do not let a tool write sidecar or index files there.",
      "- " + p.output + " is the ONLY place you may write. Put scratch files in " + p.output + "/_work/.",
      "- " + p.attachments + " holds screenshots the user added in the chat (read one when a message names it).",
      "Files in input/ right now: " + ((((S.job && S.job.input && S.job.input.files) || []).map((f) => f.name + " (" + fmtBytes(f.size) + ")").join(", ")) || "none"));
  } else {
    lines.push("No job is open yet: the user has not dropped any files. Do not go looking for data; say what you need.");
  }
  lines.push(
    "Touch nothing else: not the app's code, not git, no other folder. The CLAUDE.md of the app folder is for people editing the app, not for you.",
    "Nothing leaves this machine: do not send the data, coordinates or attribute values to any outside service (geocoders, tile servers, web or translation APIs). Ask first if you think one is needed.",
    "A Python with geopandas, pyogrio, shapely, pyproj and pyarrow is at " + S.info.python + " (use it; install nothing).",
    "");
  if (job) {
    lines.push("So the app can show your results:",
      "- Write your report to " + p.output + "/report.md (Markdown) and rewrite it whenever your findings change.",
      "- Write flagged rows to " + p.output + "/issues.geojson: an EPSG:4326 FeatureCollection of at most 5,000 features, each with the flagged row's geometry (or a point for it; null if it has none) and the properties source_file, layer, row (0-based index in that layer), issue, severity (error, warning or info), detail and suggested_fix.",
      "- Cleaned or suggested data goes in " + p.output + " as GeoPackage or GeoJSON, named <original>_suggested.* or <original>_cleaned.*. Write it only when the user asks for fixes.",
      "");
  }
  lines.push(
    "When you need a decision from me, do not use a question tool. End your reply with the question, then a fenced block like this, with 2 to 5 short choices, one per line:",
    "```options", "First choice", "Second choice", "```",
    "Keep chat replies short (the detail belongs in report.md) and end every reply with a line starting \"Summary: \" that says in one or two sentences what you found or did.",
    "");
  return lines.join("\n");
}
function contextBlock() {
  const prev = [...S.chat.messages].reverse().find((m) => m.role === "bot" && m.text);
  if (!prev) return "";
  const short = (prev.summary || prev.text).replace(/\s+/g, " ").slice(0, 360);
  return "Context, because this is a new task and you may not see the earlier ones:\n- Active job folder: " + (S.jobId ? S.paths.dir : "none") +
    "\n- Your last reply, in short: " + short + "\n\n";
}
function parseReply(text) {
  let options = [];
  const body = String(text || "").replace(/```options[^\n]*\n([\s\S]*?)```/g, (_, inner) => {
    options = inner.split("\n").map((s) => s.replace(/^\s*(?:[-*]|\d+[.)])\s+/, "").trim()).filter(Boolean).slice(0, 6);
    return "";
  }).trim();
  const all = Array.from(body.matchAll(/^\**Summary:?\**:?\s*(.+)$/gim));
  const sm = all.length ? all[all.length - 1][1].trim().replace(/\*+$/, "") : "";
  return { text: body, options, summary: sm || body.replace(/\s+/g, " ").slice(0, 220) };
}
function toolLabel(s) {
  const inp = s.input || {}, name = String(s.name || "tool");
  if (/expert_pull$/.test(name)) return "Loading " + EXPERT + "'s guidance (memory and skills)";
  if (inp.description) return String(inp.description);
  if (inp.file_path) return name + " " + baseName(inp.file_path);
  if (inp.command) return "Run: " + String(inp.command).replace(/\s+/g, " ").slice(0, 110);
  if (inp.pattern) return name + " " + inp.pattern;
  if (inp.skill) return "Skill: " + inp.skill;
  return name.replace(/^mcp__/, "").replace(/__/g, " › ");
}
// A bot bubble holds everything the assistant said after the user turn it answers (`after`, 1-based):
// the steps before its last tool call become the activity list, the text after it is the reply.
function applyTranscript(turns) {
  const users = [];
  turns.forEach((t, i) => { if (t.role === "user") users.push(i); });
  let changed = false;
  for (const m of S.chat.messages) {
    if (m.role !== "bot" || m.state !== "working" || m.task !== S.chat.task.uid) continue;
    if (users.length < m.after) {
      if (m.liveLine !== "Waiting for GEOPolish to pick this up…") { m.liveLine = "Waiting for GEOPolish to pick this up…"; changed = true; }
      continue;
    }
    const start = users[m.after - 1] + 1, end = users.length > m.after ? users[m.after] : turns.length;
    const segs = [];
    for (const t of turns.slice(start, end)) {
      if (t.role !== "assistant") continue;
      if (Array.isArray(t.segments) && t.segments.length) segs.push(...t.segments);
      else if (t.text) segs.push({ kind: "text", text: t.text });
    }
    let lastTool = -1;
    segs.forEach((s, i) => { if (s.kind === "tool") lastTool = i; });
    const tail = segs.slice(lastTool + 1).filter((s) => s.kind !== "tool" && s.text && s.text.trim()).map((s) => s.text.trim());
    const acts = segs.slice(0, lastTool + 1)
      .map((s) => (s.kind === "tool" ? { k: "action", text: toolLabel(s).slice(0, 200), st: s.status || "" } : { k: "note", text: String(s.text || "").trim().slice(0, 300) }))
      .filter((a) => a.text).slice(-80);
    const lastSeg = segs[segs.length - 1];
    const liveLine = !lastSeg ? "Thinking…" : lastSeg.kind === "tool" ? toolLabel(lastSeg) : String(lastSeg.text || "").trim().split("\n").pop().slice(0, 200) || "Thinking…";
    const sig = acts.length + "|" + liveLine + "|" + tail.join("").length;
    if (m._sig !== sig) { m._sig = sig; m.activity = acts; m.liveLine = liveLine; m._tail = tail.join("\n\n"); changed = true; }
    m._landed = true;
    if (users.length > m.after) {   // a later turn took over, so this bubble is complete
      // Stopping a run leaves an "[Request interrupted by user]" turn behind: that is a stop, not a reply.
      const next = String(turns[users[m.after]].text || "").trim();
      finalize(m, /^\[Request interrupted/i.test(next) || LIVE.stopping || LIVE.wantStop ? "stopped" : "done");
      changed = true;
    }
  }
  return changed;
}
function finalize(m, state, fallback) {
  const parsed = parseReply(m._tail || fallback || "");
  m.state = state; m.text = parsed.text; m.options = parsed.options; m.summary = parsed.summary;
  delete m.liveLine; delete m._sig; delete m._tail; delete m._landed;
}
function startLive() {
  LIVE.on = true; LIVE.scope = S.chatScope; LIVE.sentAt = LIVE.sentAt || Date.now(); LIVE.quiet = 0;
  clearTimeout(LIVE.timer);
  LIVE.timer = setTimeout(pollLive, 300);
  drawBotStatus();
}
function stopLive() {
  LIVE.on = false; LIVE.sentAt = 0; LIVE.sawRunning = false; LIVE.quiet = 0; LIVE.stopping = 0; LIVE.wantStop = false; LIVE.lastRow = null;
  clearTimeout(LIVE.timer);
}
// Follows the live task: its row (status, approvals) from the shared watch feed, its words and steps
// from the transcript. A reply is final once the task has been seen running and then stays quiet.
async function pollLive() {
  if (!LIVE.on || LIVE.scope !== S.chatScope) return;
  const scope = S.chatScope, chat = S.chat, task = chat.task;
  const again = (ms) => { if (LIVE.on && S.chatScope === scope) LIVE.timer = setTimeout(pollLive, ms || 1500); };
  if (!chat.messages.some((m) => m.role === "bot" && m.state === "working")) { stopLive(); drawBotStatus(); return; }
  let row = findRow(task);
  if (!row && Date.now() - LIVE.sentAt > 6000) {   // the feed has not shown it yet: ask once directly
    try { S.rows = await fused.tasks.list({ archived: true }); row = findRow(task); } catch (e) { /* keep waiting */ }
  }
  if (S.chatScope !== scope || !LIVE.on) return;
  if (row && row.session_id && task.key !== row.session_id) { task.key = row.session_id; saveChat(); }
  const prev = LIVE.lastRow;
  LIVE.lastRow = row;
  let changed = !prev !== !row || !!(row && prev && (row.status !== prev.status || JSON.stringify(row.attention) !== JSON.stringify(prev.attention)));
  if (row && (row.live || ["in_progress", "needs_attention", "blocked"].includes(row.status))) LIVE.sawRunning = true;
  if (LIVE.wantStop && row && LIVE.sawRunning && !LIVE.stopping) {
    try { if (await cancelTask(task, row)) { LIVE.wantStop = false; LIVE.stopping = Date.now(); } } catch (e) { /* not running yet: ask again next time */ }
  }
  let turns = null;
  if (row && row.session_id) { try { turns = await fused.tasks.transcript(row.key); } catch (e) { turns = null; } }
  if (S.chatScope !== scope || !LIVE.on) return;
  if (turns && applyTranscript(turns)) changed = true;
  const m = chat.messages.filter((x) => x.role === "bot" && x.state === "working").pop();
  if (!m) { finishLive(scope, chat); return; }
  if (!row) {
    if (Date.now() - LIVE.sentAt > 60000) { finalize(m, "failed", "The task did not start. Check the Tasks page."); finishLive(scope, chat); return; }
    if (changed) redrawLiveMessage(m);
    drawBotStatus(); again(); return;
  }
  const quietRow = ["done", "archived"].includes(row.status) && !row.live;
  const seen = LIVE.sawRunning || Date.now() - LIVE.sentAt > 15000;
  const lastIsBot = !!(turns && turns.length && turns[turns.length - 1].role === "assistant");
  if (LIVE.stopping && (quietRow || Date.now() - LIVE.stopping > 8000)) { finalize(m, "stopped"); finishLive(scope, chat); return; }
  if (quietRow && seen && (row.failed || (m._landed && lastIsBot))) {
    LIVE.quiet += 1;
    if (LIVE.quiet >= 2) {
      // A Stop that was pressed and a run that then went quiet is a stopped turn, even when the cancel
      // call itself has not answered yet.
      const state = row.failed ? "failed" : (LIVE.stopping || LIVE.wantStop) && LIVE.sawRunning ? "stopped" : "done";
      finalize(m, state, row.failed ? (row.last_reply || "") : ""); finishLive(scope, chat); return;
    }
  } else LIVE.quiet = 0;
  if (changed) redrawLiveMessage(m);
  drawBotStatus();
  again(LIVE.quiet ? 900 : 1500);
}
async function finishLive(scope, chat) {
  stopLive();
  const m = [...chat.messages].reverse().find((x) => x.role === "bot");
  if (S.chatScope === scope) { drawChat(); scrollChat(); drawBotStatus(); }
  run(PY.jobs, { action: "save_chat", job: scope, data: JSON.stringify(chat, (k, v) => (k.startsWith("_") ? undefined : v)) }).catch(() => {});
  if (scope !== LOBBY && m) {
    const status = m.state === "failed" ? "error" : m.state === "stopped" ? "stopped" : (m.options && m.options.length ? "waiting" : "done");
    await setJobMeta(scope, { status, summary: (m.summary || "").slice(0, 300) });
    if (S.chatScope === scope) loadResults();
  }
}
// Stop this task only. Two keys name it: the session id, and the `pending:<entry>` key it was created
// under. On fused-render 0.8.17 the session key answers 404 "not_running" for a task that IS running
// (its row there carries no target), while the pending key reaches the live run, so both are tried.
async function cancelTask(task, row) {
  const keys = [];
  if (task && task.entryId) keys.push("pending:" + task.entryId);
  if (row && row.key && !keys.includes(row.key)) keys.push(row.key);
  let last = null;
  for (const key of keys) {
    try { await fused.tasks.cancel(key); return true; } catch (e) { last = e; if (!(e && e.status === 404)) throw e; }
  }
  if (last) throw last;
  return false;
}
// Pressed before the task has really started, there is nothing to stop yet (404): the wish is kept and
// pollLive asks again as soon as the task is running.
async function stopTurn() {
  LIVE.wantStop = true;
  const task = S.chat.task, row = findRow(task);
  try {
    if (await cancelTask(task, row)) { LIVE.wantStop = false; LIVE.stopping = Date.now(); }
  } catch (e) {
    if (!(e && e.status === 404)) { LIVE.wantStop = false; toast("Could not stop it: " + errText(e)); }
    else if (row && ["done", "archived"].includes(row.status) && !row.live && LIVE.sawRunning) { LIVE.wantStop = false; toast("GEOPolish had already finished.", true); }
    else toast("Stopping as soon as GEOPolish has started…", true);
  }
}
// Everything said to GEOPolish goes through here: the chat box, presets, option buttons, the Reply
// box and the opening hello.
async function send(text, opts) {
  opts = opts || {};
  text = String(text || "").trim();
  const files = (opts.files || []).slice();
  if (!LOCAL || !S.expertOk || LIVE.busy || (!text && !files.length)) return false;
  LIVE.busy = true; drawBotStatus();
  try {
    let saved = [];
    if (files.length) {
      if (!S.jobId) {   // files given in the chat with no job open start a job, and the chat moves into it
        const token = S.token;
        const id = await startJob(files);
        if (!id) return false;
        for (let i = 0; i < 150 && !(S.jobId === id && S.job && S.token !== token); i++) await sleep(100);
        if (S.jobId !== id || !S.job) return false;
        saved = files.map((f) => { const image = IMAGE_RE.test(f.name); return { name: f.name, path: (image ? S.paths.attachments : S.paths.input) + "/" + f.name, size: f.size, image }; });
      } else {
        const have = ((S.job.input && S.job.input.files) || []).map((f) => f.name);
        const r = await uploadInto(S.jobId, S.paths, files, have);
        saved = r.saved;
        if (r.skipped.length) toast("Already in input/, not replaced: " + r.skipped.join(", "));
        if (saved.some((f) => !f.image)) {
          S.job.input = await run(PY.jobs, { action: "scan", job: S.jobId });
          drawJobHeader(); drawWarnings(); runLook("input"); refreshHistory();
        }
      }
    }
    const scope = S.chatScope, chat = S.chat, task = chat.task;
    let wire = text || "I added files.";
    const geo = saved.filter((f) => !f.image), shots = saved.filter((f) => f.image);
    if (geo.length) wire += "\n\nFiles I just added to input/:\n" + geo.map((f) => "- " + f.path).join("\n");
    if (shots.length) wire += "\n\nScreenshots (read them):\n" + shots.map((f) => "- " + f.path).join("\n");
    chat.messages.push({ id: uid(), role: "user", text: opts.display || text || "(files)", ts: Date.now(), files: saved.length ? saved : undefined, kind: opts.kind });
    const bot = { id: uid(), role: "bot", text: "", ts: Date.now(), state: "working", activity: [], liveLine: "Sending…" };
    chat.messages.push(bot);
    drawChat(); scrollChat();

    // While this chat has a task, the message is a follow-up to it: the same session, so it remembers
    // everything. Otherwise a new task starts, and gets a short context block first.
    let row = findRow(task);
    if (!row && task.key) { try { row = await fused.tasks.get(task.key); } catch (e) { row = null; } }
    let delivered = false;
    if (row && row.session_id && row.status !== "archived" && !task.fresh) {
      try {
        let n = task.sent || 0;
        try { n = Math.max(n, (await fused.tasks.transcript(row.key)).filter((t) => t.role === "user").length); } catch (e) { /* count what we sent */ }
        const r = await fused.tasks.send(row.key, wire);
        task.sent = n + 1; bot.after = task.sent; bot.task = task.uid;
        if (r && r.queued) bot.liveLine = "Queued behind the step GEOPolish is on…";
        delivered = true;
      } catch (e) { delivered = false; }
    }
    if (!delivered) {
      const mode = $("modeSel").value === "auto" ? "auto" : "default";
      const prompt = preamble() + contextBlock() + "Request:\n" + wire;
      const h = await fused.tasks.create({ prompt, target: S.paths.dir, title: EXPERT + " · " + (S.jobId || "chat"), permissionMode: mode });
      chat.task = { uid: uid(), entryId: h.entryId, key: "", mode, sent: 1 };
      bot.after = 1; bot.task = chat.task.uid;
    }
    LIVE.sentAt = Date.now(); LIVE.sawRunning = false; LIVE.stopping = 0; LIVE.wantStop = false;
    saveChat(true);
    if (scope !== LOBBY) setJobMeta(scope, { status: "running" });
    startLive();
    return true;
  } catch (e) {
    const last = S.chat.messages[S.chat.messages.length - 1];
    if (last && last.role === "bot" && last.state === "working") { last.state = "failed"; last.text = "Could not reach GEOPolish: " + errText(e); }
    else if (!e.cancelled) toast(errText(e));
    drawChat(); saveChat(true);
    return false;
  } finally {
    LIVE.busy = false; drawBotStatus();
  }
}
async function startGeopolish() {
  try { await loadInfo(); } catch (e) { toast(errText(e)); return; }
  if (!S.expertOk) { S.skipSetup = false; $("setup").hidden = false; return; }
  drawChat(); drawBotStatus();
  $("box").focus();
  const b = botState();
  if (b.st !== "idle" || LIVE.on) return;                                      // busy, paused or in error: the note above the chat says why
  if (S.chat.task && S.chat.task.entryId && S.chat.messages.length) return;    // already started for this job
  const p = S.paths;
  await send(S.jobId
    ? "Hello GEOPolish. The active job folder is " + p.dir + ". Its input/ folder is read-only; anything you write goes to " + p.output + " only. Don't start checking yet: reply with a one-line hello and what you need from me."
    : "Hello GEOPolish. No job is open yet. When I drop files, each job gets its own folder and your outputs go to that job's output/ folder only. Reply with a one-line hello and what you need from me.",
    { kind: "opening", display: S.jobId
      ? "Hello GEOPolish. The active job is " + S.jobId + "; your outputs go only to its output/ folder. Reply with a one-line hello and what you need from me."
      : "Hello GEOPolish. No job is open yet. Reply with a one-line hello and what you need from me." });
}

// ============================================================ composer ===
function drawPending() {
  $("pending").replaceChildren(...S.pendingFiles.map((f, i) => el("span", { class: "chip" }, (IMAGE_RE.test(f.name) ? "🖼 " : "📎 ") + f.name + " · " + fmtBytes(f.size),
    el("button", { title: "Remove", onclick: () => { S.pendingFiles.splice(i, 1); drawPending(); }, text: "✕" }))));
}
function growBox() { const b = $("box"); b.style.height = "auto"; b.style.height = Math.min(150, b.scrollHeight + 2) + "px"; }
async function sendFromBox() {
  const b = $("box"), text = b.value, files = S.pendingFiles.slice();
  if (!text.trim() && !files.length) return;
  b.value = ""; S.pendingFiles = []; drawPending(); growBox();
  const ok = await send(text, { files });
  if (!ok && !b.value) { b.value = text; growBox(); }
}
function usePreset(p) { const b = $("box"); b.value = p.text; growBox(); b.focus(); b.setSelectionRange(b.value.length, b.value.length); }
function drawPresets() {
  for (const id of ["presetsMain", "presetsChat"]) {
    $(id).replaceChildren(...PRESETS.map((p) => el("button", { class: "btn" + (id === "presetsChat" ? " small" : ""), title: p.text, text: p.label, onclick: () => usePreset(p) })));
  }
}

// ================================================================ boot ===
function loadScript(src) {
  return new Promise((res, rej) => { const s = document.createElement("script"); s.src = src; s.onload = res; s.onerror = () => rej(new Error("could not load " + src)); document.head.append(s); });
}
async function loadVendor() {
  // Served from the app folder (vendor/): the map and the Markdown renderer ask nothing of the internet.
  document.head.append(el("link", { rel: "stylesheet", href: fused.rawUrl("vendor/maplibre-gl.css") }));
  await Promise.all([loadScript(fused.rawUrl("vendor/maplibre-gl.js")), loadScript(fused.rawUrl("vendor/marked.min.js"))]);
}
async function loadInfo() {
  S.info = await run(PY.jobs, { action: "info" });
  S.expertOk = !!(S.info.expert && S.info.expert.found);
  S.settings = S.info.settings || {};
  $("botName").textContent = (S.info.expert && S.info.expert.name) || EXPERT;
  $("botName").title = (S.info.expert && S.info.expert.about) || "";
  drawFace(S.info.expert && S.info.expert.face);
  $("setup").hidden = !LOCAL || S.expertOk || S.skipSetup;
}
// Params are the state: the open job is the `job` param, and this is the one path that acts on it.
let opening = Promise.resolve();
function draw() {
  const want = fused.params.get("job") || "";
  if (S.jobId !== null && want === S.jobId) return;
  S.jobId = want;
  opening = opening.then(() => (S.jobId === want ? openJob(want) : null)).catch((e) => toast(errText(e)));
}
function wire() {
  const drop = $("drop");
  const over = (e) => { e.preventDefault(); drop.classList.add("over"); };
  drop.addEventListener("dragenter", over); drop.addEventListener("dragover", over);
  drop.addEventListener("dragleave", () => drop.classList.remove("over"));
  drop.addEventListener("drop", async (e) => { e.preventDefault(); e.stopPropagation(); drop.classList.remove("over"); startJob(await collectDropped(e.dataTransfer)); });
  // A file dropped anywhere else must not navigate the frame away from the app.
  window.addEventListener("dragover", (e) => e.preventDefault());
  window.addEventListener("drop", (e) => e.preventDefault());
  $("pickBtn").onclick = () => $("pick").click();
  $("pick").onchange = (e) => { startJob(Array.from(e.target.files)); e.target.value = ""; };
  $("newJobBtn").onclick = () => fused.params.set("job", "");
  $("relookBtn").onclick = () => runLook("input", true);
  $("refreshResultsBtn").onclick = () => loadResults();
  $("fitBtn").onclick = () => { highlight(null); fitMap(); };
  for (const id of ["tgBefore", "tgAfter", "tgFlag"]) $(id).onchange = applyVisibility;
  $("tgSat").onchange = (e) => setSatellite(e.target.checked);
  $("retryBtn").onclick = async () => {
    try { await loadInfo(); drawChat(); drawBotStatus(); if (!S.expertOk) toast("Still not found: no expert.json with the name “" + EXPERT + "” in the experts folder."); }
    catch (e) { toast(errText(e)); }
  };
  $("skipSetup").onclick = () => { S.skipSetup = true; $("setup").hidden = true; };
  if (!LOCAL) return;
  $("startBtn").onclick = startGeopolish;
  $("stopBtn").onclick = stopTurn;
  $("sendBtn").onclick = sendFromBox;
  $("box").addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); sendFromBox(); } });
  $("box").addEventListener("input", growBox);
  $("clipBtn").onclick = () => $("clip").click();
  $("clip").onchange = (e) => { S.pendingFiles.push(...Array.from(e.target.files)); e.target.value = ""; drawPending(); };
  const chat = $("chat");
  chat.addEventListener("dragover", (e) => { e.preventDefault(); chat.classList.add("over"); });
  chat.addEventListener("dragleave", () => chat.classList.remove("over"));
  chat.addEventListener("drop", async (e) => { e.preventDefault(); e.stopPropagation(); chat.classList.remove("over"); S.pendingFiles.push(...(await collectDropped(e.dataTransfer))); drawPending(); $("box").focus(); });
  $("replyBtn").onclick = async () => { const i = $("replyInput"), v = i.value; if (!v.trim()) return; i.value = ""; if (!(await send(v))) i.value = v; };
  $("replyInput").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); $("replyBtn").click(); } });
  $("modeSel").onchange = (e) => { S.settings.mode = e.target.value; run(PY.jobs, { action: "settings", data: JSON.stringify({ mode: e.target.value }) }).catch(() => {}); };
  $("newConvBtn").onclick = () => {
    if (LIVE.on) { toast("Wait for GEOPolish to finish, or press Stop first."); return; }
    S.chat.task.fresh = true;
    S.chat.messages.push({ id: uid(), role: "note", text: "New conversation: your next message starts a fresh GEOPolish task, with a short summary of its last reply.", ts: Date.now() });
    drawChat(); scrollChat(); saveChat();
  };
}
async function boot() {
  const icon = fused.rawUrl("icon.svg");
  if (isPreview()) { $("phIcon").src = icon; $("placeholder").hidden = false; return; }   // cards and peeks: nothing runs
  $("topIcon").src = icon; $("setupIcon").src = icon;
  $("app").hidden = false;
  if (!LOCAL) { $("cols").classList.add("nobot"); $("chat").hidden = true; $("hostedNote").hidden = false; $("askSec").hidden = true; }
  drawPresets(); wire();
  try { await loadVendor(); } catch (e) { toast(errText(e)); }
  try { await loadInfo(); } catch (e) { toast("Could not start: " + errText(e)); return; }
  $("modeSel").value = S.settings.mode === "auto" ? "auto" : "default";
  if (LOCAL) {
    // One shared long-poll: every status the chat shows comes from here.
    const off = fused.tasks.watch((rows) => { S.rows = rows || []; if (S.chat) drawBotStatus(); });
    addEventListener("pagehide", off);
  }
  new MutationObserver(() => { paintMap(); if (S.info) drawFace(S.info.expert && S.info.expert.face); })
    .observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "data-fused-theme-name", "style"] });
  refreshHistory();
  fused.params.onChange(draw);
  draw();
}
boot();
})();
