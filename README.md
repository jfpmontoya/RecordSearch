# RecordSearch

A private, self-hosted web app for cataloging your vinyl records: photograph a
record or its sleeve with your phone or webcam, match it against Discogs, and
get an estimated market value. Everything lives in your own storage behind a
password-protected session.

## Features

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
