# RecordSearch

A private vinyl catalog: photograph a record or its sleeve with your phone,
match it against Discogs, and get an estimated market value.

Two editions are included:

| | **Phone edition** (`docs/`) | **Server edition** (this app) |
| --- | --- | --- |
| Runs on | Your phone only (PWA, IndexedDB) | Any computer (FastAPI + SQLite) |
| Setup | None — open the URL, install | Python + `pip install` |
| Photos & data stored | In the phone's browser storage | On the computer, in `data/` |
| Discogs | Direct from the phone (CORS-supported) | Server-side, token in `.env` |
| Collection sync | One-tap "Add to Discogs collection" | Value lookups + Discogs links |

**Phone edition:** live at `https://jfpmontoya.github.io/RecordSearch/` once
GitHub Pages is enabled (Settings → Pages → *Deploy from branch* → `main` →
`/docs`). Open it on the phone, sign in with your Discogs username + token
(stored only on the phone), then *Add to Home Screen* for the app icon.
Export JSON/CSV from Settings for backups.

## Features (server edition)

- **Camera capture** — snap the sleeve or record label straight from the browser
  (rear camera on phones), or upload existing photos. Images are deduplicated
  by checksum and served only to authenticated sessions.
- **Catalog** — artist, title, year, label, catalog number, barcode, format,
  country, genre, notes, plus photos.
- **Discogs matching** — search by text or barcode, pick the right release, and
  the app pulls release details and the current marketplace `lowest_price` as
  the value estimate (USD), along with community have/want counts.
- **Search** — multi-term search across every catalog field, sortable by
  recency, artist, title, or value, with a running collection total.
- **Safe storage** — login required for everything; the whole catalog can be
  put in **read-only lock mode**; every create/edit/delete/refresh snapshots
  the database to `data/backups/` first (25 rolling snapshots kept).
- **Export** — download the full catalog as JSON or CSV anytime.
- **Installable on your phone** — PWA with home-screen icon, full-screen
  standalone mode, and offline app shell. See below.

## Quick start

```bash
python -m venv .venv
source .venv/bin/activate        # Windows: .venv\Scripts\activate
pip install -r requirements.txt
cp .env.example .env             # then edit .env and add your DISCOGS_TOKEN
python run.py
```

Open http://127.0.0.1:8000 — the first visit asks you to set the admin
password (stored salted-hashed with PBKDF2-SHA256; sessions are HttpOnly
cookies). Data lives in `data/` (SQLite DB + images + backups).

### Discogs token

Create a free personal access token at
[discogs.com Settings → Developers](https://www.discogs.com/settings/developers)
and put it in `.env` as `DISCOGS_TOKEN=...`. Without it, cataloging still works
but value estimates are disabled.

### Docker

```bash
docker build -t recordsearch .
docker run -p 8000:8000 -v recordsearch-data:/app/data --env-file .env recordsearch
```

## Use it from your phone (install as an app)

RecordSearch is a PWA: open it in your phone's browser once and tap
**Add to Home Screen**, and it launches full-screen with its own icon like a
native app (the catalog shell even opens offline; data itself stays on the
server).

Phone browsers only expose the camera on **HTTPS** (not plain HTTP), so run the
server with its built-in self-signed TLS while on your home Wi-Fi:

```bash
HOST=0.0.0.0 PORT=8000 TLS_SELFSIGNED=1 RECORDSEARCH_SECURE_COOKIES=1 python run.py
```

(Or set these in `.env`.) Then:

1. Find your computer's LAN IP (`ip addr` / `ipconfig`) — e.g. `192.168.1.20`.
2. On the phone, open `https://192.168.1.20:8000`. The first visit shows a
   certificate warning — that's expected for the self-signed cert; choose
   *Advanced → Proceed*.
3. Sign in, then **Add to Home Screen**:
   - *iOS Safari*: Share sheet → **Add to Home Screen**
   - *Android Chrome*: **⋮ → Install app / Add to Home screen**
4. Launch it from the home screen icon — full screen, rear camera works.

> Both devices must be on the same network. For access away from home,
> prefer [Tailscale](https://tailscale.com) (free): install it on the server
> and phone, then open `https://<server-tailscale-name>:8000` anywhere.
> Avoid port-forwarding the app to the public internet.

### Bringing your own certificate

For a trusted cert instead of the self-signed warning, point
`TLS_CERTFILE` / `TLS_KEYFILE` at any PEM pair (e.g. from mkcert or Let's
Encrypt), or terminate TLS at a reverse proxy (Caddy/nginx) and keep uvicorn on
plain HTTP behind it.

## Remote access

The server binds to `127.0.0.1` by default. To use it from other devices, put
it behind a reverse proxy with HTTPS (nginx/Caddy/Tailscale serve) and set
`HOST=0.0.0.0` and `RECORDSEARCH_SECURE_COOKIES=1`. Avoid exposing it on the
public internet unauthenticated — sessions are password-protected, but TLS
protects the password and data in transit.

## Data protection model

| Risk | Mitigation |
| --- | --- |
| Someone browsing your catalog | Login required for every API route and image |
| Accidental edit/delete/overwrite | Automatic pre-change DB snapshots + read-only lock mode |
| Token leakage | `.env` and `data/` are gitignored; token never sent to the browser |
| Lost device | Data is local; export/backup the `data/` directory |
