/* RecordSearch — phone edition.
   Runs entirely in the browser: catalog + photos in IndexedDB,
   Discogs API called directly from the device. No server required. */
"use strict";

const $ = (sel, root = document) => root.querySelector(sel);
const main = $("#main");

const DISCOGS_API = "https://api.discogs.com";

const state = {
  records: [],        // cached copy of all records
  locked: false,
  stagedImages: [],   // {id, blob}
  searchResults: [],
};

/* ---------- IndexedDB ---------- */

let dbPromise = null;

function idb() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open("recordsearch-phone", 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains("records")) {
          const store = db.createObjectStore("records", { keyPath: "id", autoIncrement: true });
          store.createIndex("artist", "artist");
          store.createIndex("title", "title");
        }
        if (!db.objectStoreNames.contains("images")) {
          db.createObjectStore("images", { keyPath: "id", autoIncrement: true });
        }
        if (!db.objectStoreNames.contains("kv")) {
          db.createObjectStore("kv");
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbPromise;
}

function tx(store, mode, fn) {
  return idb().then(db => new Promise((resolve, reject) => {
    const t = db.transaction(store, mode);
    const request = fn(t.objectStore(store));
    t.oncomplete = () => resolve(request ? request.result : undefined);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  }));
}

const dbAddRecord = (rec) => tx("records", "readwrite", s => s.add(rec));
const dbPutRecord = (rec) => tx("records", "readwrite", s => s.put(rec));
const dbGetRecord = (id) => tx("records", "readonly", s => s.get(id));
const dbDelRecord = (id) => tx("records", "readwrite", s => s.delete(id));
const dbAllRecords = () => tx("records", "readonly", s => s.getAll());
const dbAddImage = (blob) => tx("images", "readwrite", s => s.add({ blob }));
const dbGetImage = (id) => tx("images", "readonly", s => s.get(id));
const dbDelImage = (id) => tx("images", "readwrite", s => s.delete(id));
const kvGet = (key) => tx("kv", "readonly", s => s.get(key));
const kvSet = (key, val) => tx("kv", "readwrite", s => s.put(val, key));

async function objectUrl(imageId) {
  const row = await dbGetImage(imageId);
  return row ? URL.createObjectURL(row.blob) : null;
}

/* ---------- Discogs client (direct from device) ---------- */

async function getSetting(key) { return kvGet(key); }

async function discogsFetch(path, options = {}) {
  const token = await getSetting("token");
  if (!token) throw new Error("Discogs token not set (see Settings)");
  const headers = Object.assign(
    { Authorization: `Discogs token=${token}`, Accept: "application/vnd.discogs.v2.discogs+json" },
    options.headers || {}
  );
  const resp = await fetch(`${DISCOGS_API}${path}`, Object.assign({}, options, { headers }));
  if (resp.status === 401) throw new Error("Discogs rejected the token (401). Check Settings.");
  if (resp.status === 429) throw new Error("Discogs rate limit reached — wait a minute.");
  if (!resp.ok) throw new Error(`Discogs error ${resp.status}`);
  return resp.json();
}

async function discogsSearch({ q, artist, title, barcode }) {
  const params = new URLSearchParams({ type: "release", per_page: "12" });
  if (q) params.set("q", q);
  if (artist) params.set("artist", artist);
  if (title) params.set("release_title", title);
  if (barcode) params.set("barcode", barcode.replace(/[\s-]/g, ""));
  if (![...params.keys()].filter(k => k !== "type" && k !== "per_page").length) {
    throw new Error("Enter an artist, title, or barcode first");
  }
  const data = await discogsFetch(`/database/search?${params}`);
  return (data.results || []).map(item => ({
    id: item.id,
    title: item.title || "",
    year: String(item.year || ""),
    country: item.country || "",
    format: (item.format || []).join(", "),
    label: (item.label || []).join(", "),
    catalogNumber: item.catno || "",
    genre: (item.genre || []).join(", "),
    barcode: (item.barcode || []).join(", "),
    thumb: item.thumb || "",
  }));
}

async function discogsRelease(releaseId) {
  const data = await discogsFetch(`/releases/${releaseId}`);
  const community = data.community || {};
  return {
    id: data.id,
    title: data.title || "",
    year: String(data.year || ""),
    country: data.country || "",
    format: (data.formats || []).map(f => f.name).filter(Boolean).join(", "),
    label: (data.labels || []).map(l => l.name).filter(Boolean).join(", "),
    catalogNumber: (data.labels || []).map(l => l.catno).filter(Boolean).join(", "),
    genre: (data.genres || []).join(", "),
    lowestPrice: data.lowest_price ?? null,
    numForSale: data.num_for_sale ?? null,
    communityHave: community.have ?? null,
    communityWant: community.want ?? null,
    url: data.uri || `https://www.discogs.com/release/${releaseId}`,
  };
}

async function discogsAddToCollection(releaseId) {
  const username = (await getSetting("username") || "").trim();
  if (!username) throw new Error("Set your Discogs username in Settings first");
  await discogsFetch(`/users/${encodeURIComponent(username)}/collection/folders/1/releases/${releaseId}`, {
    method: "POST",
  });
}

/* ---------- UI helpers ---------- */

function toast(msg, isError = false) {
  const el = $("#toast");
  el.textContent = msg;
  el.classList.toggle("error", isError);
  el.classList.remove("hidden");
  clearTimeout(el._t);
  el._t = setTimeout(() => el.classList.add("hidden"), 3500);
}

const fmtMoney = v => (v === null || v === undefined) ? "—" : `$${Number(v).toFixed(2)}`;

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function debounce(fn, ms) {
  let t;
  return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
}

function updateLockBadge() {
  $("#lock-badge").classList.toggle("hidden", !state.locked);
}

function assertWritable() {
  if (state.locked) { toast("Catalog is locked (Settings)", true); throw new Error("locked"); }
}

/* ---------- Bootstrap ---------- */

async function boot() {
  const [token, username, locked] = await Promise.all([
    getSetting("token"), getSetting("username"), getSetting("locked"),
  ]);
  state.locked = locked === true || locked === "1";
  updateLockBadge();
  await refreshRecords();
  if (!token && !state.records.length) {
    $("#app-view").classList.add("hidden");
    $("#welcome-view").classList.remove("hidden");
    return;
  }
  enterApp();
}

function enterApp() {
  $("#welcome-view").classList.add("hidden");
  $("#app-view").classList.remove("hidden");
  route();
}

async function refreshRecords() {
  state.records = (await dbAllRecords()).sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""));
}

$("#welcome-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const username = $("#w-username").value.trim();
  const token = $("#w-token").value.trim();
  if (token) {
    // validate the token before saving
    try {
      const resp = await fetch(`${DISCOGS_API}/oauth/identity`, {
        headers: { Authorization: `Discogs token=${token}` },
      });
      if (!resp.ok) { toast("Discogs rejected that token — check it and retry", true); return; }
    } catch (err) { toast(`Network error: ${err.message}`, true); return; }
  }
  await kvSet("token", token);
  await kvSet("username", username);
  enterApp();
});

$("#welcome-skip").addEventListener("click", (e) => {
  e.preventDefault();
  enterApp();
});

/* ---------- Router ---------- */

window.addEventListener("hashchange", route);

function route() {
  if ($("#app-view").classList.contains("hidden")) return;
  const hash = location.hash || "#/catalog";
  document.querySelectorAll("[data-nav]").forEach(a =>
    a.classList.toggle("active", hash.startsWith(`#/${a.dataset.nav}`)));
  if (hash.startsWith("#/record/")) { viewRecord(Number(hash.split("/")[2])); return; }
  if (hash.startsWith("#/scan")) { viewScan(); return; }
  if (hash.startsWith("#/settings")) { viewSettings(); return; }
  viewCatalog();
}

/* ---------- Catalog ---------- */

async function viewCatalog() {
  await refreshRecords();
  renderCatalog("");
}

async function renderCatalog(q) {
  const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
  const records = state.records.filter(r => {
    if (!terms.length) return true;
    const hay = ` ${[r.artist, r.title, r.label, r.catalogNumber, r.barcode, r.genre, r.format, r.notes]
      .join(" ").toLowerCase()} `;
    return terms.every(t => hay.includes(` ${t}`) || hay.includes(t));
  });
  const total = records.reduce((sum, r) => sum + (r.estimatedValue || 0), 0);

  main.innerHTML = `
    <div class="catalog-head">
      <input type="search" id="catalog-search" placeholder="Search artist, title, label, barcode…" value="${esc(q)}">
    </div>
    <div class="catalog-head">
      <div class="total-box">${records.length} record${records.length === 1 ? "" : "s"} &middot; value <strong>${fmtMoney(total)}</strong></div>
      ${state.locked ? `<span class="muted">Locked (read-only)</span>` : ""}
    </div>
    ${records.length ? `<div class="record-grid" id="record-grid"></div>`
      : `<div class="empty-state"><p>No records${q ? " match your search" : " yet"}.</p>
         ${q ? `<button class="btn" id="clear-search">Clear search</button>`
             : `<a class="btn primary" href="#/scan">Scan your first record</a>`}</div>`}`;

  const grid = $("#record-grid");
  if (grid) {
    for (const r of records) {
      const card = document.createElement("div");
      card.className = "record-card";
      card.innerHTML = `
        <div class="cover">${r.images && r.images.length ? `<img alt="">` : "&#9635;"}</div>
        <div class="info">
          <div class="t">${esc(r.title || "Untitled")}</div>
          <div class="a">${esc(r.artist || "Unknown artist")}</div>
          <div class="v">${r.estimatedValue !== null && r.estimatedValue !== undefined ? fmtMoney(r.estimatedValue) : "No estimate"}${r.inCollection ? " · &#10003; Discogs" : ""}</div>
        </div>`;
      if (r.images && r.images.length) {
        objectUrl(r.images[0]).then(u => { if (u) card.querySelector("img").src = u; });
      }
      card.addEventListener("click", () => { location.hash = `#/record/${r.id}`; });
      grid.appendChild(card);
    }
  }
  const search = $("#catalog-search");
  search.addEventListener("input", debounce(() => renderCatalog(search.value), 250));
  const clear = $("#clear-search");
  if (clear) clear.addEventListener("click", () => { search.value = ""; renderCatalog(""); });
}

/* ---------- Scan / add ---------- */

let stream = null;

async function viewScan() {
  stopCamera();
  main.innerHTML = `
    <div class="panel">
      <h2>Photograph the record</h2>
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
      <h2>Identify &amp; match on Discogs</h2>
      <div class="grid-form">
        <label>Artist<input id="f-artist" placeholder="e.g. Miles Davis"></label>
        <label>Title<input id="f-title" placeholder="e.g. Kind of Blue"></label>
        <label>Barcode<input id="f-barcode" inputmode="numeric" placeholder="Digits under the barcode"></label>
      </div>
      <div class="camera-actions">
        <button class="btn primary" id="discogs-search">Search Discogs</button>
        <button class="btn" id="save-manual">Save without match</button>
      </div>
      <div class="discogs-results" id="discogs-results"></div>
    </div>`;

  $("#start-camera").addEventListener("click", startCamera);
  $("#snap").addEventListener("click", captureFrame);
  $("#file-input").addEventListener("change", uploadFiles);
  $("#discogs-search").addEventListener("click", searchDiscogs);
  $("#save-manual").addEventListener("click", () => saveRecord(null));
  renderStaged();
}

async function startCamera() {
  assertWritable();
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
  assertWritable();
  const video = $("#camera-video");
  if (!video || !video.videoWidth) return;
  const canvas = document.createElement("canvas");
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  canvas.getContext("2d").drawImage(video, 0, 0);
  canvas.toBlob(blob => blob && stageBlob(blob), "image/jpeg", 0.9);
}

async function uploadFiles(e) {
  for (const file of e.target.files) await stageBlob(file);
  e.target.value = "";
}

async function stageBlob(blob) {
  const id = await dbAddImage(blob);
  state.stagedImages.push({ id, blob });
  renderStaged();
  toast("Photo added");
}

function renderStaged() {
  const box = $("#staged-images");
  if (!box) return;
  box.innerHTML = "";
  state.stagedImages.forEach((img, i) => {
    const wrap = document.createElement("div");
    wrap.className = "thumb-wrap";
    const imgEl = document.createElement("img");
    imgEl.src = URL.createObjectURL(img.blob);
    const btn = document.createElement("button");
    btn.className = "remove";
    btn.textContent = "\u00d7";
    btn.addEventListener("click", async () => {
      await dbDelImage(img.id);
      state.stagedImages.splice(i, 1);
      renderStaged();
    });
    wrap.append(imgEl, btn);
    box.appendChild(wrap);
  });
}

async function searchDiscogs() {
  const box = $("#discogs-results");
  try {
    box.innerHTML = `<p class="muted">Searching Discogs…</p>`;
    const results = await discogsSearch({
      q: "", // rely on structured fields; typing both fills artist+title
      artist: $("#f-artist").value.trim(),
      title: $("#f-title").value.trim(),
      barcode: $("#f-barcode").value.trim(),
    });
    state.searchResults = results;
    if (!results.length) {
      box.innerHTML = `<p class="muted">No matches. Adjust the fields or save without a match.</p>`;
      return;
    }
    box.innerHTML = results.map((r, i) => `
      <div class="discogs-result">
        ${r.thumb ? `<img src="${esc(r.thumb)}" alt="" referrerpolicy="no-referrer">` : ""}
        <div class="meta">
          <div class="t">${esc(r.title)}</div>
          <div class="s">${[r.year, r.label, r.format].filter(Boolean).map(esc).join(" · ")}</div>
          <div class="s">${esc(r.catalogNumber)}</div>
        </div>
        <button class="btn primary small" data-i="${i}">Use match</button>
      </div>`).join("");
    box.querySelectorAll("button[data-i]").forEach(btn =>
      btn.addEventListener("click", () => saveRecord(state.searchResults[Number(btn.dataset.i)])));
  } catch (err) {
    box.innerHTML = "";
    toast(err.message, true);
  }
}

async function saveRecord(release) {
  assertWritable();
  const now = new Date().toISOString();
  const rec = {
    artist: $("#f-artist").value.trim(),
    title: $("#f-title").value.trim(),
    barcode: $("#f-barcode").value.trim(),
    year: "", label: "", catalogNumber: "", format: "", country: "", genre: "",
    notes: "",
    discogsId: release ? release.id : null,
    discogsUrl: release ? `https://www.discogs.com/release/${release.id}` : "",
    estimatedValue: null, currency: "USD", numForSale: null,
    communityWant: null, communityHave: null, priceCheckedAt: null,
    inCollection: false,
    images: state.stagedImages.map(i => i.id),
    createdAt: now, updatedAt: now,
  };
  if (release) {
    if (!rec.artist && release.title) {
      const parts = release.title.split(" - ");
      if (parts.length > 1) { rec.artist = parts[0]; rec.title = parts.slice(1).join(" - "); }
      else rec.title = release.title;
    }
    if (!rec.barcode && release.barcode) rec.barcode = release.barcode.split(",")[0];
    // enrich with live price data
    try {
      const detail = await discogsRelease(release.id);
      rec.title = rec.title || detail.title;
      rec.year = detail.year; rec.label = detail.label; rec.catalogNumber = detail.catalogNumber;
      rec.format = detail.format; rec.country = detail.country; rec.genre = detail.genre;
      rec.estimatedValue = detail.lowestPrice;
      rec.numForSale = detail.numForSale;
      rec.communityWant = detail.communityWant;
      rec.communityHave = detail.communityHave;
      rec.priceCheckedAt = now;
      rec.discogsUrl = detail.url;
    } catch (err) { toast(`Saved, but value lookup failed: ${err.message}`, true); }
  }
  const id = await dbAddRecord(rec);
  state.stagedImages = [];
  stopCamera();
  toast(release ? "Record added with Discogs value" : "Record added");
  location.hash = `#/record/${id}`;
}

/* ---------- Record detail ---------- */

async function viewRecord(id) {
  const r = await dbGetRecord(id);
  if (!r) { main.innerHTML = `<p class="muted">Record not found</p>`; return; }
  main.innerHTML = `
    <p><a href="#/catalog">&larr; Back to catalog</a></p>
    <div class="detail-layout">
      <div>
        <div class="detail-cover" id="detail-cover">&#9635;</div>
        ${r.images.length > 1 ? `<div class="detail-images" id="detail-images"></div>` : ""}
      </div>
      <div>
        <div class="panel value-panel">
          <h2>Estimated value: ${fmtMoney(r.estimatedValue)} ${esc(r.currency || "USD")}</h2>
          <p class="muted" style="margin:4px 0">Discogs marketplace lowest price${r.priceCheckedAt ? ` · checked ${esc(r.priceCheckedAt.slice(0, 10))}` : ""}</p>
          <p class="muted" style="margin:4px 0">${r.numForSale !== null && r.numForSale !== undefined ? `${r.numForSale} for sale · ` : ""}${r.communityWant !== null && r.communityHave ? `${r.communityWant} want / ${r.communityHave} have` : ""}</p>
          ${r.discogsUrl ? `<p><a href="${esc(r.discogsUrl)}" target="_blank" rel="noopener noreferrer">View on Discogs &nearr;</a></p>` : ""}
          ${r.inCollection ? `<p class="ok-note">&#10003; In your Discogs collection</p>` : ""}
        </div>
        <div class="panel">
          <h2>${esc(r.title || "Untitled")} <span class="muted" style="font-weight:400">— ${esc(r.artist || "Unknown artist")}</span></h2>
          <dl class="kv">
            <dt>Year</dt><dd>${esc(r.year || "—")}</dd>
            <dt>Label</dt><dd>${esc(r.label || "—")}</dd>
            <dt>Cat #</dt><dd>${esc(r.catalogNumber || "—")}</dd>
            <dt>Barcode</dt><dd>${esc(r.barcode || "—")}</dd>
            <dt>Format</dt><dd>${esc(r.format || "—")}</dd>
            <dt>Country</dt><dd>${esc(r.country || "—")}</dd>
            <dt>Genre</dt><dd>${esc(r.genre || "—")}</dd>
            <dt>Notes</dt><dd>${esc(r.notes || "—")}</dd>
            <dt>Added</dt><dd>${esc((r.createdAt || "").slice(0, 10))}</dd>
          </dl>
          <div class="detail-actions">
            <button class="btn" id="edit-btn">Edit</button>
            ${r.discogsId && !r.inCollection ? `<button class="btn primary" id="sync-btn">Add to Discogs collection</button>` : ""}
            ${r.discogsId ? `<button class="btn" id="refresh-btn">Refresh value</button>` : ""}
            <button class="btn danger" id="delete-btn">Delete</button>
          </div>
        </div>
        <div id="edit-area"></div>
      </div>
    </div>`;

  if (r.images.length) {
    objectUrl(r.images[0]).then(u => { if (u) $("#detail-cover").innerHTML = `<img src="${u}" alt="">`; });
    const extra = $("#detail-images");
    if (extra) {
      for (const imgId of r.images.slice(1)) {
        const img = document.createElement("img");
        objectUrl(imgId).then(u => { if (u) img.src = u; });
        extra.appendChild(img);
      }
    }
  }

  $("#edit-btn").addEventListener("click", () => renderEditForm(r));
  const sync = $("#sync-btn");
  if (sync) sync.addEventListener("click", async () => {
    sync.disabled = true;
    try {
      await discogsAddToCollection(r.discogsId);
      r.inCollection = true;
      await dbPutRecord(r);
      await refreshRecords();
      toast("Added to your Discogs collection");
      viewRecord(id);
    } catch (err) { toast(err.message, true); sync.disabled = false; }
  });
  const refresh = $("#refresh-btn");
  if (refresh) refresh.addEventListener("click", async () => {
    refresh.disabled = true;
    try {
      const detail = await discogsRelease(r.discogsId);
      r.estimatedValue = detail.lowestPrice;
      r.numForSale = detail.numForSale;
      r.communityWant = detail.communityWant;
      r.communityHave = detail.communityHave;
      r.priceCheckedAt = new Date().toISOString();
      await dbPutRecord(r);
      toast("Value refreshed from Discogs");
      viewRecord(id);
    } catch (err) { toast(err.message, true); refresh.disabled = false; }
  });
  $("#delete-btn").addEventListener("click", async () => {
    assertWritable();
    if (!confirm(`Delete "${r.title || "this record"}" from the catalog on this phone?`)) return;
    for (const imgId of r.images) await dbDelImage(imgId);
    await dbDelRecord(id);
    await refreshRecords();
    toast("Record deleted");
    location.hash = "#/catalog";
  });
}

function renderEditForm(r) {
  assertWritable();
  const area = $("#edit-area");
  area.innerHTML = `
    <div class="panel">
      <h2>Edit record</h2>
      <div class="grid-form">
        <label>Artist<input id="e-artist" value="${esc(r.artist)}"></label>
        <label>Title<input id="e-title" value="${esc(r.title)}"></label>
        <label>Year<input id="e-year" value="${esc(r.year)}"></label>
        <label>Label<input id="e-label" value="${esc(r.label)}"></label>
        <label>Catalog #<input id="e-catno" value="${esc(r.catalogNumber)}"></label>
        <label>Barcode<input id="e-barcode" value="${esc(r.barcode)}"></label>
        <label>Format<input id="e-format" value="${esc(r.format)}"></label>
        <label>Country<input id="e-country" value="${esc(r.country)}"></label>
        <label>Genre<input id="e-genre" value="${esc(r.genre)}"></label>
        <label>Discogs release ID<input id="e-discogs" value="${esc(r.discogsId || "")}" placeholder="e.g. 1234567"></label>
      </div>
      <label style="display:block;margin-top:10px">Notes<textarea id="e-notes" rows="3">${esc(r.notes)}</textarea></label>
      <div class="detail-actions">
        <button class="btn primary" id="e-save">Save changes</button>
        <button class="btn secondary" id="e-cancel">Cancel</button>
      </div>
    </div>`;
  $("#e-save").addEventListener("click", async () => {
    r.artist = $("#e-artist").value.trim();
    r.title = $("#e-title").value.trim();
    r.year = $("#e-year").value.trim();
    r.label = $("#e-label").value.trim();
    r.catalogNumber = $("#e-catno").value.trim();
    r.barcode = $("#e-barcode").value.trim();
    r.format = $("#e-format").value.trim();
    r.country = $("#e-country").value.trim();
    r.genre = $("#e-genre").value.trim();
    r.notes = $("#e-notes").value.trim();
    const newDiscogsId = $("#e-discogs").value.trim();
    r.discogsId = newDiscogsId ? Number(newDiscogsId) : null;
    r.updatedAt = new Date().toISOString();
    if (r.discogsId) {
      if (!r.inCollection) r.discogsUrl = `https://www.discogs.com/release/${r.discogsId}`;
      try {
        const detail = await discogsRelease(r.discogsId);
        r.estimatedValue = detail.lowestPrice;
        r.numForSale = detail.numForSale;
        r.communityWant = detail.communityWant;
        r.communityHave = detail.communityHave;
        r.priceCheckedAt = new Date().toISOString();
        if (!r.year) r.year = detail.year;
        if (!r.label) r.label = detail.label;
        if (!r.format) r.format = detail.format;
      } catch (err) { toast(`Saved, but value lookup failed: ${err.message}`, true); }
    }
    await dbPutRecord(r);
    await refreshRecords();
    toast("Saved");
    viewRecord(r.id);
  });
  $("#e-cancel").addEventListener("click", () => { area.innerHTML = ""; });
}

/* ---------- Settings ---------- */

async function viewSettings() {
  const [token, username] = await Promise.all([getSetting("token"), getSetting("username")]);
  let usage = "—";
  if (navigator.storage && navigator.storage.estimate) {
    try {
      const est = await navigator.storage.estimate();
      usage = `${(est.usage / 1024 / 1024).toFixed(1)} MB used`;
    } catch {}
  }
  main.innerHTML = `
    <div class="panel">
      <h2>Discogs</h2>
      <div class="grid-form">
        <label>Username<input id="s-username" value="${esc(username || "")}" autocomplete="off"></label>
        <label>Personal access token<input id="s-token" type="password" value="${esc(token || "")}" autocomplete="off"></label>
      </div>
      <div class="detail-actions">
        <button class="btn primary" id="s-save">Save</button>
        <button class="btn" id="s-forget">Forget token</button>
      </div>
      <p class="muted" style="font-size:12px;margin-bottom:0">Stored only on this phone. Get a free token at discogs.com → Settings → Developers.</p>
    </div>
    <div class="panel">
      <h2>Catalog protection</h2>
      <div class="setting-row">
        <div>
          <div><strong>Read-only lock</strong> ${state.locked ? '<span class="lock-badge">ON</span>' : '<span class="muted">OFF</span>'}</div>
          <div class="desc">Prevents accidental edits, deletes, and scans while browsing or showing the collection.</div>
        </div>
        <button class="btn ${state.locked ? "" : "primary"}" id="lock-toggle">${state.locked ? "Unlock" : "Lock"}</button>
      </div>
      <div class="setting-row">
        <div>
          <div><strong>Storage on this phone</strong></div>
          <div class="desc">Catalog + photos live in this browser's IndexedDB. Export regularly — clearing browser data erases it.</div>
        </div>
        <span class="muted">${esc(usage)}</span>
      </div>
    </div>
    <div class="panel">
      <h2>Backup &amp; restore</h2>
      <div class="setting-row">
        <div class="desc">Download the full catalog (records, values, Discogs links — photos stay on the phone and are re-attachable by re-scanning).</div>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button class="btn" id="export-json">Export JSON</button>
          <button class="btn" id="export-csv">Export CSV</button>
          <label class="btn">Import JSON<input type="file" id="import-json" accept="application/json" hidden></label>
        </div>
      </div>
    </div>`;

  $("#s-save").addEventListener("click", async () => {
    await kvSet("username", $("#s-username").value.trim());
    await kvSet("token", $("#s-token").value.trim());
    toast("Saved on this phone");
  });
  $("#s-forget").addEventListener("click", async () => {
    await kvSet("token", "");
    $("#s-token").value = "";
    toast("Token removed from this phone");
  });
  $("#lock-toggle").addEventListener("click", async () => {
    state.locked = !state.locked;
    await kvSet("locked", state.locked);
    updateLockBadge();
    toast(state.locked ? "Catalog locked (read-only)" : "Catalog unlocked");
    viewSettings();
  });
  $("#export-json").addEventListener("click", () => exportCatalog("json"));
  $("#export-csv").addEventListener("click", () => exportCatalog("csv"));
  $("#import-json").addEventListener("change", importCatalog);
}

async function exportCatalog(format) {
  await refreshRecords();
  const stamp = new Date().toISOString().slice(0, 10);
  if (format === "csv") {
    const fields = ["id", "artist", "title", "year", "label", "catalogNumber", "barcode", "format",
      "country", "genre", "discogsId", "discogsUrl", "estimatedValue", "currency", "notes", "createdAt"];
    const rows = [fields.join(",")].concat(state.records.map(r =>
      fields.map(f => {
        const v = String(r[f] ?? "");
        return /[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
      }).join(",")));
    download(new Blob([rows.join("\n")], { type: "text/csv" }), `catalog-${stamp}.csv`);
  } else {
    const payload = { exportedAt: new Date().toISOString(), app: "recordsearch-phone", records: state.records };
    download(new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" }), `catalog-${stamp}.json`);
  }
  toast("Export ready");
}

function download(blob, filename) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

async function importCatalog(e) {
  const file = e.target.files[0];
  e.target.value = "";
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    if (!Array.isArray(data.records)) throw new Error("no records array");
    let imported = 0;
    for (const rec of data.records) {
      const { id, ...rest } = rec;
      const existing = state.records.find(r => r.discogsId && rec.discogsId && r.discogsId === rec.discogsId);
      if (existing) continue; // skip duplicates by Discogs id
      await dbAddRecord({ ...rest, images: [] }); // photos are device-local; imported entries start photoless
      imported++;
    }
    await refreshRecords();
    toast(`Imported ${imported} record${imported === 1 ? "" : "s"}`);
    location.hash = "#/catalog";
  } catch (err) {
    toast(`Import failed: ${err.message}`, true);
  }
}

/* ---------- Init ---------- */

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("./sw.js").catch(() => {});
}
boot();
