/* RecordSearch frontend */
"use strict";

const $ = (sel, root = document) => root.querySelector(sel);
const main = $("#main");
let state = {
  locked: false,
  discogs: false,
  stagedImages: [],   // {id, filename}
  searchResults: [],
  catalogCache: [],
};

/* ---------- API helpers ---------- */

async function api(path, options = {}) {
  const opts = Object.assign({ credentials: "same-origin" }, options);
  if (opts.json !== undefined) {
    opts.method = opts.method || "POST";
    opts.headers = Object.assign({ "Content-Type": "application/json" }, opts.headers);
    opts.body = JSON.stringify(opts.json);
    delete opts.json;
  }
  const resp = await fetch(path, opts);
  if (resp.status === 401) { showAuth(); throw new Error("Not signed in"); }
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new Error(data.detail || `Request failed (${resp.status})`);
  return data;
}

function toast(msg, isError = false) {
  const el = $("#toast");
  el.textContent = msg;
  el.classList.toggle("error", isError);
  el.classList.remove("hidden");
  clearTimeout(el._t);
  el._t = setTimeout(() => el.classList.add("hidden"), 3500);
}

function fmtMoney(v) {
  if (v === null || v === undefined) return "—";
  return `$${Number(v).toFixed(2)}`;
}

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

/* ---------- Auth / bootstrap ---------- */

function showAuth() {
  $("#app-view").classList.add("hidden");
  $("#setup-view").classList.add("hidden");
  $("#login-view").classList.remove("hidden");
}

async function boot() {
  let status;
  try {
    status = await api("/api/status");
  } catch {
    showAuth();
    return;
  }
  if (status.setup_needed) {
    $("#app-view").classList.add("hidden");
    $("#login-view").classList.add("hidden");
    $("#setup-view").classList.remove("hidden");
    return;
  }
  // Probe auth with a cheap authenticated call
  try {
    await api("/api/backups");
    enterApp(status);
  } catch {
    showAuth();
  }
}

function enterApp(status) {
  state.locked = status.locked;
  state.discogs = status.discogs_configured;
  $("#setup-view").classList.add("hidden");
  $("#login-view").classList.add("hidden");
  $("#app-view").classList.remove("hidden");
  updateLockBadge();
  route();
}

function updateLockBadge() {
  $("#lock-badge").classList.toggle("hidden", !state.locked);
}

$("#setup-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const pw = $("#setup-password").value, pw2 = $("#setup-password2").value;
  if (pw !== pw2) { toast("Passwords do not match", true); return; }
  try {
    await api("/api/setup", { json: { password: pw } });
    await api("/api/login", { json: { password: pw } });
    boot();
  } catch (err) { toast(err.message, true); }
});

$("#login-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    await api("/api/login", { json: { password: $("#login-password").value } });
    boot();
  } catch (err) { toast(err.message, true); }
});

$("#logout-link").addEventListener("click", async (e) => {
  e.preventDefault();
  try { await api("/api/logout", { method: "POST" }); } catch {}
  showAuth();
});

/* ---------- Router ---------- */

window.addEventListener("hashchange", route);

function route() {
  const hash = location.hash || "#/catalog";
  if (!$("#app-view") || $("#app-view").classList.contains("hidden")) return;
  document.querySelectorAll("[data-nav]").forEach(a => {
    a.classList.toggle("active", hash.startsWith(`#/${a.dataset.nav}`));
  });
  if (hash.startsWith("#/record/")) { viewRecord(Number(hash.split("/")[2])); return; }
  if (hash.startsWith("#/scan")) { viewScan(); return; }
  if (hash.startsWith("#/settings")) { viewSettings(); return; }
  viewCatalog();
}

/* ---------- Catalog ---------- */

async function viewCatalog() {
  main.innerHTML = `<p class="muted">Loading catalog…</p>`;
  try {
    const data = await api("/api/records");
    state.catalogCache = data.records;
    renderCatalog(data, "");
  } catch (err) { main.innerHTML = `<p class="muted">${esc(err.message)}</p>`; }
}

function renderCatalog(data, q) {
  const records = data.records;
  const cards = records.map(r => `
    <div class="record-card" data-id="${r.id}">
      <div class="cover">${r.cover_filename ? `<img loading="lazy" src="/api/images/${r.cover_filename}" alt="">` : "&#9635;"}</div>
      <div class="info">
        <div class="t">${esc(r.title || "Untitled")}</div>
        <div class="a">${esc(r.artist || "Unknown artist")}</div>
        <div class="v">${r.estimated_value !== null ? fmtMoney(r.estimated_value) : "No estimate"}</div>
      </div>
    </div>`).join("");
  main.innerHTML = `
    <div class="catalog-head">
      <input type="search" id="catalog-search" placeholder="Search artist, title, label, barcode…" value="${esc(q)}">
      <select id="catalog-sort" class="btn">
        <option value="recent">Recently updated</option>
        <option value="added">Recently added</option>
        <option value="artist">Artist A–Z</option>
        <option value="title">Title A–Z</option>
        <option value="value_desc">Value high→low</option>
        <option value="value_asc">Value low→high</option>
      </select>
      <a class="btn primary" href="#/scan">+ Add record</a>
    </div>
    <div class="catalog-head">
      <div class="total-box">${records.length} record${records.length === 1 ? "" : "s"} &middot; collection value <strong>${fmtMoney(data.total_value)}</strong></div>
      ${state.locked ? `<span class="muted">Catalog is locked (read-only)</span>` : ""}
    </div>
    ${records.length ? `<div class="record-grid">${cards}</div>`
      : `<div class="empty-state"><p>No records ${q ? "match your search" : "in the catalog yet"}.</p>
         ${q ? `<button class="btn" id="clear-search">Clear search</button>` : `<a class="btn primary" href="#/scan">Scan your first record</a>`}</div>`}`;

  $("#catalog-sort").value = data._sort || "recent";
  $("#catalog-search").addEventListener("input", debounce(doSearch, 300));
  $("#catalog-sort").addEventListener("change", () => doSearch(true));
  const clear = $("#clear-search");
  if (clear) clear.addEventListener("click", () => { $("#catalog-search").value = ""; doSearch(true); });
  main.querySelectorAll(".record-card").forEach(card =>
    card.addEventListener("click", () => { location.hash = `#/record/${card.dataset.id}`; }));
  $("#catalog-sort").value = $("#catalog-sort").value; // keep selection
}

async function doSearch(resetSort) {
  const q = $("#catalog-search").value;
  const sort = $("#catalog-sort").value;
  const data = await api(`/api/records?q=${encodeURIComponent(q)}&sort=${encodeURIComponent(sort)}`);
  data._sort = sort;
  renderCatalog(data, q);
}

function debounce(fn, ms) {
  let t;
  return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
}

/* ---------- Scan / add ---------- */

let stream = null;

async function viewScan() {
  stopCamera();
  main.innerHTML = `
    <div class="scan-layout">
      <div class="panel">
        <h2>1. Photograph the record</h2>
        <div class="camera-box">
          <video id="camera-video" autoplay playsinline muted class="hidden"></video>
          <div class="camera-placeholder" id="camera-placeholder">
            <span>Camera is off</span>
            <button class="btn primary" id="start-camera">Start camera</button>
          </div>
        </div>
        <div class="camera-actions">
          <button class="btn primary" id="snap" disabled>Capture photo</button>
          <label class="btn secondary">Upload photo(s)
            <input type="file" id="file-input" accept="image/*" multiple hidden>
          </label>
        </div>
        <div class="staged-images" id="staged-images"></div>
      </div>
      <div class="panel">
        <h2>2. Identify &amp; match</h2>
        <div class="grid-form">
          <label>Artist<input id="f-artist" placeholder="e.g. Miles Davis"></label>
          <label>Title<input id="f-title" placeholder="e.g. Kind of Blue"></label>
          <label>Barcode<input id="f-barcode" placeholder="Digits under the barcode"></label>
        </div>
        <div class="camera-actions">
          <button class="btn primary" id="discogs-search">Search Discogs</button>
          <button class="btn" id="save-manual">Save without match</button>
        </div>
        ${state.discogs ? "" : `<p class="muted" style="margin-top:10px">Discogs token not configured — value estimates disabled. See README.</p>`}
        <div class="discogs-results" id="discogs-results"></div>
      </div>
    </div>`;

  $("#start-camera").addEventListener("click", startCamera);
  $("#snap").addEventListener("click", captureFrame);
  $("#file-input").addEventListener("change", uploadFiles);
  $("#discogs-search").addEventListener("click", searchDiscogs);
  $("#save-manual").addEventListener("click", () => saveRecord(null));
  renderStaged();
}

async function startCamera() {
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: "environment", width: { ideal: 1920 } }, audio: false,
    });
    const video = $("#camera-video");
    video.srcObject = stream;
    video.classList.remove("hidden");
    $("#camera-placeholder").classList.add("hidden");
    $("#snap").disabled = false;
  } catch (err) {
    toast(`Camera unavailable: ${err.message}. Use "Upload photo(s)" instead.`, true);
  }
}

function stopCamera() {
  if (stream) { stream.getTracks().forEach(t => t.stop()); stream = null; }
}
window.addEventListener("hashchange", stopCamera);

function captureFrame() {
  const video = $("#camera-video");
  if (!video || !video.videoWidth) return;
  const canvas = document.createElement("canvas");
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  canvas.getContext("2d").drawImage(video, 0, 0);
  canvas.toBlob(blob => blob && uploadBlob(blob), "image/jpeg", 0.9);
}

async function uploadFiles(e) {
  for (const file of e.target.files) uploadBlob(file);
  e.target.value = "";
}

async function uploadBlob(blob) {
  const fd = new FormData();
  fd.append("file", blob, "capture.jpg");
  try {
    const res = await api("/api/images", { method: "POST", body: fd });
    state.stagedImages.push(res);
    renderStaged();
    toast("Photo added");
  } catch (err) { toast(err.message, true); }
}

function renderStaged() {
  const box = $("#staged-images");
  if (!box) return;
  box.innerHTML = state.stagedImages.map((img, i) => `
    <div class="thumb-wrap">
      <img src="/api/images/${img.filename}" alt="">
      <button class="remove" data-i="${i}" title="Remove">&times;</button>
    </div>`).join("");
  box.querySelectorAll(".remove").forEach(btn =>
    btn.addEventListener("click", () => {
      state.stagedImages.splice(Number(btn.dataset.i), 1);
      renderStaged();
    }));
}

async function searchDiscogs() {
  const q = $("#f-artist").value && $("#f-title").value
    ? "" : $("#f-title").value || $("#f-artist").value;
  const artist = $("#f-artist").value;
  const title = $("#f-title").value;
  const barcode = $("#f-barcode").value.trim();
  if (!q && !artist && !title && !barcode) { toast("Enter an artist, title, or barcode first", true); return; }
  const box = $("#discogs-results");
  box.innerHTML = `<p class="muted">Searching Discogs…</p>`;
  try {
    const params = new URLSearchParams();
    if (q) params.set("q", q);
    if (artist) params.set("artist", artist);
    if (title) params.set("title", title);
    if (barcode) params.set("barcode", barcode);
    const data = await api(`/api/discogs/search?${params}`);
    state.searchResults = data.results;
    if (!data.results.length) { box.innerHTML = `<p class="muted">No Discogs matches found. Adjust the fields or save without a match.</p>`; return; }
    box.innerHTML = data.results.map((r, i) => `
      <div class="discogs-result">
        ${r.thumb ? `<img src="${esc(r.thumb)}" alt="" referrerpolicy="no-referrer">` : ""}
        <div class="meta">
          <div class="t">${esc(r.title)}</div>
          <div class="s">${[r.year, r.label, r.format].filter(Boolean).map(esc).join(" · ")}</div>
          <div class="s">${esc(r.catalog_number)}</div>
        </div>
        <button class="btn primary small" data-i="${i}">Use match</button>
      </div>`).join("");
    box.querySelectorAll("button[data-i]").forEach(btn =>
      btn.addEventListener("click", () => saveRecord(state.searchResults[Number(btn.dataset.i)])));
  } catch (err) { box.innerHTML = ""; toast(err.message, true); }
}

async function saveRecord(release) {
  const body = {
    artist: $("#f-artist").value.trim(),
    title: $("#f-title").value.trim(),
    barcode: $("#f-barcode").value.trim(),
    image_ids: state.stagedImages.map(i => i.id),
    enrich: true,
  };
  if (release) {
    body.discogs_release_id = String(release.id);
    if (!body.artist && release.title) {
      const parts = release.title.split(" - ");
      if (parts.length > 1) { body.artist = parts[0]; body.title = parts.slice(1).join(" - "); }
      else body.title = release.title;
    }
    if (!body.barcode && release.barcode) body.barcode = release.barcode.split(",")[0];
  }
  try {
    const created = await api("/api/records", { json: body });
    state.stagedImages = [];
    stopCamera();
    toast(release ? "Record added with Discogs value" : "Record added");
    location.hash = `#/record/${created.record.id}`;
  } catch (err) { toast(err.message, true); }
}

/* ---------- Record detail ---------- */

async function viewRecord(id) {
  main.innerHTML = `<p class="muted">Loading…</p>`;
  let data;
  try { data = await api(`/api/records/${id}`); }
  catch (err) { main.innerHTML = `<p class="muted">${esc(err.message)}</p>`; return; }
  const r = data.record;
  const cover = data.images.find(i => i.is_cover) || data.images[0];
  main.innerHTML = `
    <p><a href="#/catalog">&larr; Back to catalog</a></p>
    <div class="detail-layout">
      <div>
        <div class="detail-cover">${cover ? `<img src="/api/images/${cover.filename}" alt="">` : "&#9635;"}</div>
        ${data.images.length > 1 ? `<div class="detail-images">${data.images.map(i =>
          `<img src="/api/images/${i.filename}" alt="">`).join("")}</div>` : ""}
      </div>
      <div>
        <div class="panel value-panel">
          <h2>Estimated value: ${fmtMoney(r.estimated_value)} ${esc(r.currency || "USD")}</h2>
          <p class="muted" style="margin:4px 0">Discogs marketplace lowest price${r.price_checked_at ? ` · checked ${esc(r.price_checked_at.slice(0, 10))}` : ""}</p>
          <p class="muted" style="margin:4px 0">${r.num_for_sale !== null && r.num_for_sale !== undefined ? `${r.num_for_sale} for sale · ` : ""}${r.community_want !== null && r.community_have ? `${r.community_want} want / ${r.community_have} have` : ""}</p>
          ${r.discogs_url ? `<p><a href="${esc(r.discogs_url)}" target="_blank" rel="noopener noreferrer">View on Discogs &nearr;</a></p>` : ""}
        </div>
        <div class="panel">
          <h2>${esc(r.title || "Untitled")} <span class="muted" style="font-weight:400">— ${esc(r.artist || "Unknown artist")}</span></h2>
          <dl class="kv">
            <dt>Year</dt><dd>${esc(r.year || "—")}</dd>
            <dt>Label</dt><dd>${esc(r.label || "—")}</dd>
            <dt>Cat #</dt><dd>${esc(r.catalog_number || "—")}</dd>
            <dt>Barcode</dt><dd>${esc(r.barcode || "—")}</dd>
            <dt>Format</dt><dd>${esc(r.format || "—")}</dd>
            <dt>Country</dt><dd>${esc(r.country || "—")}</dd>
            <dt>Genre</dt><dd>${esc(r.genre || "—")}</dd>
            <dt>Notes</dt><dd>${esc(r.notes || "—")}</dd>
            <dt>Added</dt><dd>${esc((r.created_at || "").slice(0, 10))}</dd>
          </dl>
          <div class="detail-actions">
            <button class="btn" id="edit-btn">Edit</button>
            ${r.discogs_release_id ? `<button class="btn" id="refresh-btn">Refresh value</button>` : ""}
            <button class="btn danger" id="delete-btn">Delete</button>
          </div>
        </div>
        <div id="edit-area"></div>
      </div>
    </div>`;

  $("#edit-btn").addEventListener("click", () => renderEditForm(r, data.images));
  const refresh = $("#refresh-btn");
  if (refresh) refresh.addEventListener("click", async () => {
    refresh.disabled = true;
    try {
      await api(`/api/records/${id}/refresh-value`, { method: "POST" });
      toast("Value refreshed from Discogs");
      viewRecord(id);
    } catch (err) { toast(err.message, true); refresh.disabled = false; }
  });
  $("#delete-btn").addEventListener("click", async () => {
    if (!confirm(`Delete "${r.title || "this record"}" from the catalog?\n\nA pre-delete backup snapshot is saved automatically.`)) return;
    try {
      await api(`/api/records/${id}`, { method: "DELETE" });
      toast("Record deleted (backup saved)");
      location.hash = "#/catalog";
    } catch (err) { toast(err.message, true); }
  });
}

function renderEditForm(r, images) {
  const area = $("#edit-area");
  area.innerHTML = `
    <div class="panel">
      <h2>Edit record</h2>
      <div class="grid-form">
        <label>Artist<input id="e-artist" value="${esc(r.artist)}"></label>
        <label>Title<input id="e-title" value="${esc(r.title)}"></label>
        <label>Year<input id="e-year" value="${esc(r.year)}"></label>
        <label>Label<input id="e-label" value="${esc(r.label)}"></label>
        <label>Catalog #<input id="e-catno" value="${esc(r.catalog_number)}"></label>
        <label>Barcode<input id="e-barcode" value="${esc(r.barcode)}"></label>
        <label>Format<input id="e-format" value="${esc(r.format)}"></label>
        <label>Country<input id="e-country" value="${esc(r.country)}"></label>
        <label>Genre<input id="e-genre" value="${esc(r.genre)}"></label>
        <label>Discogs release ID<input id="e-discogs" value="${esc(r.discogs_release_id)}" placeholder="e.g. 1234567"></label>
      </div>
      <label style="display:block;margin-top:10px">Notes<textarea id="e-notes" rows="3">${esc(r.notes)}</textarea></label>
      <p class="muted" style="font-size:12px">Existing photos are kept. To add photos, re-scan and use Edit on the new entry, or add them when creating.</p>
      <div class="detail-actions">
        <button class="btn primary" id="e-save">Save changes</button>
        <button class="btn secondary" id="e-cancel">Cancel</button>
      </div>
    </div>`;
  $("#e-save").addEventListener("click", async () => {
    try {
      await api(`/api/records/${r.id}`, {
        method: "PUT",
        json: {
          artist: $("#e-artist").value.trim(), title: $("#e-title").value.trim(),
          year: $("#e-year").value.trim(), label: $("#e-label").value.trim(),
          catalog_number: $("#e-catno").value.trim(), barcode: $("#e-barcode").value.trim(),
          format: $("#e-format").value.trim(), country: $("#e-country").value.trim(),
          genre: $("#e-genre").value.trim(), discogs_release_id: $("#e-discogs").value.trim(),
          notes: $("#e-notes").value.trim(),
          image_ids: images.map(i => i.id), enrich: true,
        },
      });
      toast("Saved (pre-edit backup stored)");
      viewRecord(r.id);
    } catch (err) { toast(err.message, true); }
  });
  $("#e-cancel").addEventListener("click", () => { area.innerHTML = ""; });
}

/* ---------- Settings ---------- */

async function viewSettings() {
  main.innerHTML = `<p class="muted">Loading settings…</p>`;
  let backups = { backups: [] };
  try { backups = await api("/api/backups"); } catch {}
  main.innerHTML = `
    <div class="panel">
      <h2>Catalog protection</h2>
      <div class="setting-row">
        <div>
          <div><strong>Read-only lock mode</strong> ${state.locked ? '<span class="lock-badge">ON</span>' : '<span class="muted">OFF</span>'}</div>
          <div class="desc">When locked, the catalog cannot be modified — protects against accidental edits or overwrites while browsing or showing the collection. A database snapshot is taken when locking.</div>
        </div>
        <button class="btn ${state.locked ? "" : "primary"}" id="lock-toggle">${state.locked ? "Unlock catalog" : "Lock catalog"}</button>
      </div>
      <div class="setting-row">
        <div>
          <div><strong>Automatic backups</strong></div>
          <div class="desc">Every create, edit, delete, and value refresh snapshots the database to <code>data/backups/</code> first. The 25 most recent snapshots are kept.</div>
        </div>
        <span class="muted">${backups.backups.length} snapshot${backups.backups.length === 1 ? "" : "s"}</span>
      </div>
      ${backups.backups.length ? `<div class="backup-list">${backups.backups.map(b =>
        `<div>${esc(b.name)} <span class="muted">(${(b.size / 1024).toFixed(1)} KB)</span></div>`).join("")}</div>` : ""}
    </div>
    <div class="panel">
      <h2>Export</h2>
      <div class="setting-row">
        <div class="desc">Download the full catalog with values. Keep an off-device copy for disaster recovery.</div>
        <div style="display:flex;gap:8px">
          <a class="btn" href="/api/export?format=json" download>Export JSON</a>
          <a class="btn" href="/api/export?format=csv" download>Export CSV</a>
        </div>
      </div>
    </div>
    <div class="panel">
      <h2>Discogs</h2>
      <div class="setting-row">
        <div class="desc">${state.discogs
          ? "Token configured — value estimates use the Discogs marketplace lowest price (USD)."
          : "No token configured. Add <code>DISCOGS_TOKEN</code> to your <code>.env</code> file and restart. Get a free token at discogs.com → Settings → Developers."}</div>
        <span class="muted">${state.discogs ? "Connected" : "Not connected"}</span>
      </div>
    </div>`;

  $("#lock-toggle").addEventListener("click", async () => {
    try {
      const res = await api("/api/settings/lock", { json: { locked: !state.locked } });
      state.locked = res.locked;
      updateLockBadge();
      toast(res.locked ? "Catalog locked (read-only). Snapshot saved." : "Catalog unlocked");
      viewSettings();
    } catch (err) { toast(err.message, true); }
  });
}

/* ---------- Init ---------- */
if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("/sw.js").catch(() => {});
}
boot();
