"""RecordSearch — private vinyl catalog with camera capture and Discogs value lookup.

Every /api route except setup/login/status requires an authenticated session.
Catalog writes are protected by automatic pre-change database backups and a
manual lock mode that makes the catalog read-only.
"""
import csv
import hashlib
import io
import json
import os
import re
from pathlib import Path
from typing import Any, Literal, Optional

from fastapi import Cookie, Depends, FastAPI, File, HTTPException, Query, Request, UploadFile
from fastapi.responses import FileResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from . import auth, db, discogs

DISCOGS_TOKEN = os.environ.get("DISCOGS_TOKEN", "").strip()
ALLOWED_IMAGE_TYPES = {"image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp"}
MAX_IMAGE_BYTES = 15 * 1024 * 1024
ALLOWED_SORTS = {
    "recent": "updated_at DESC",
    "added": "created_at DESC",
    "artist": "LOWER(artist) ASC, LOWER(title) ASC",
    "title": "LOWER(title) ASC",
    "value_desc": "estimated_value DESC",
    "value_asc": "estimated_value ASC",
}

app = FastAPI(title="RecordSearch", docs_url=None, redoc_url=None, openapi_url=None)


def get_client() -> discogs.DiscogsClient | None:
    return discogs.DiscogsClient(DISCOGS_TOKEN) if DISCOGS_TOKEN else None


def require_user(rs_session: Optional[str] = Cookie(default=None)) -> Any:
    user = auth.resolve_session(rs_session)
    if user is None:
        raise HTTPException(status_code=401, detail="Not authenticated")
    return user


def require_writable(user: Any = Depends(require_user)) -> Any:
    if db.get_setting("locked") == "1":
        raise HTTPException(status_code=423, detail="Catalog is locked (read-only mode)")
    return user


@app.on_event("startup")
def startup() -> None:
    db.init_db()


@app.middleware("http")
async def security_headers(request: Request, call_next):
    response = await call_next(request)
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["X-Frame-Options"] = "DENY"
    response.headers["Referrer-Policy"] = "same-origin"
    return response


class SetupBody(BaseModel):
    password: str = Field(min_length=8, max_length=128)
    username: str = Field(default="admin", max_length=64)


class LoginBody(BaseModel):
    password: str = Field(max_length=128)
    username: str = Field(default="admin", max_length=64)


class RecordBody(BaseModel):
    artist: str = ""
    title: str = ""
    year: str = ""
    label: str = ""
    catalog_number: str = ""
    barcode: str = ""
    format: str = ""
    country: str = ""
    genre: str = ""
    discogs_release_id: str = ""
    notes: str = ""
    image_ids: list[int] = Field(default_factory=list)
    enrich: bool = True


class LockBody(BaseModel):
    locked: bool


@app.get("/api/status")
def status() -> dict[str, Any]:
    db.init_db()
    return {
        "setup_needed": auth.user_count() == 0,
        "locked": db.get_setting("locked") == "1",
        "discogs_configured": bool(DISCOGS_TOKEN),
        "record_count": _record_count(),
    }


def _record_count() -> int:
    conn = db.connect()
    try:
        return conn.execute("SELECT COUNT(*) AS n FROM records").fetchone()["n"]
    finally:
        conn.close()


@app.post("/api/setup")
def setup(body: SetupBody) -> dict[str, Any]:
    if auth.user_count() > 0:
        raise HTTPException(status_code=409, detail="Setup already completed")
    if db.get_setting("locked") == "1":
        raise HTTPException(status_code=423, detail="Catalog is locked")
    auth.create_user(body.username.strip() or "admin", body.password)
    return {"ok": True}


@app.post("/api/login")
def login(body: LoginBody, response: Response) -> dict[str, Any]:
    conn = db.connect()
    try:
        row = conn.execute(
            "SELECT id, password_hash FROM users WHERE username = ?", (body.username.strip() or "admin",)
        ).fetchone()
    finally:
        conn.close()
    if row is None or not auth.verify_password(body.password, row["password_hash"]):
        raise HTTPException(status_code=401, detail="Invalid credentials")
    token, expires = auth.create_session(row["id"])
    response.set_cookie(
        auth.SESSION_COOKIE,
        token,
        expires=expires,
        httponly=True,
        samesite="lax",
        secure=os.environ.get("RECORDSEARCH_SECURE_COOKIES") == "1",
        path="/",
    )
    return {"ok": True}


@app.post("/api/logout")
def logout(response: Response, rs_session: Optional[str] = Cookie(default=None)) -> dict[str, Any]:
    auth.destroy_session(rs_session)
    response.delete_cookie(auth.SESSION_COOKIE, path="/")
    return {"ok": True}


@app.post("/api/images")
def upload_image(
    user: Any = Depends(require_writable),
    file: UploadFile = File(...),
) -> dict[str, Any]:
    content = file.file.read(MAX_IMAGE_BYTES + 1)
    if len(content) > MAX_IMAGE_BYTES:
        raise HTTPException(status_code=413, detail="Image exceeds 15 MB limit")
    ext = ALLOWED_IMAGE_TYPES.get(file.content_type or "")
    if ext is None:
        raise HTTPException(status_code=415, detail="Only JPEG, PNG, or WebP images are accepted")
    digest = hashlib.sha256(content).hexdigest()
    filename = f"{digest}{ext}"
    dest = db.IMAGES_DIR / filename
    if not dest.exists():
        tmp = dest.with_suffix(".tmp")
        tmp.write_bytes(content)
        os.replace(tmp, dest)
    conn = db.connect()
    try:
        existing = conn.execute(
            "SELECT id, record_id FROM record_images WHERE filename = ?", (filename,)
        ).fetchone()
        if existing:
            return {"id": existing["id"], "filename": filename, "record_id": existing["record_id"]}
        cursor = conn.execute(
            "INSERT INTO record_images (filename, is_cover, created_at) VALUES (?, 0, ?)",
            (filename, db.utcnow()),
        )
        conn.commit()
        return {"id": cursor.lastrowid, "filename": filename, "record_id": None}
    finally:
        conn.close()


@app.get("/api/images/{filename}")
def get_image(filename: str, user: Any = Depends(require_user)) -> FileResponse:
    if not re.fullmatch(r"[0-9a-f]{64}\.(jpg|png|webp)", filename):
        raise HTTPException(status_code=400, detail="Invalid image name")
    path = db.IMAGES_DIR / filename
    if not path.is_file():
        raise HTTPException(status_code=404, detail="Image not found")
    media = {".jpg": "image/jpeg", ".png": "image/png", ".webp": "image/webp"}[path.suffix]
    return FileResponse(path, media_type=media, headers={"Cache-Control": "private, max-age=31536000, immutable"})


def _fetch_release(release_id: str) -> dict[str, Any] | None:
    client = get_client()
    if client is None or not release_id:
        return None
    try:
        return client.get_release(release_id)
    except discogs.DiscogsError:
        return None


def _enrich_record(body: RecordBody) -> dict[str, Any]:
    data = body.model_dump()
    release = _fetch_release(data["discogs_release_id"]) if body.enrich else None
    if release:
        for field in ("title", "year", "label", "catalog_number", "format", "country", "genre"):
            if not data.get(field) and release.get(field):
                data[field] = release[field]
        if release.get("lowest_price") is not None:
            data["estimated_value"] = release["lowest_price"]
            data["currency"] = "USD"
        data["price_low"] = release.get("lowest_price")
        data["price_high"] = release.get("lowest_price")
        data["num_for_sale"] = release.get("num_for_sale")
        data["community_have"] = release.get("community_have")
        data["community_want"] = release.get("community_want")
        data["price_checked_at"] = db.utcnow()
        data["discogs_url"] = release.get("url", "")
        data.setdefault("title", release.get("title", ""))
    if data.get("discogs_release_id") and not data.get("discogs_url"):
        data["discogs_url"] = f"https://www.discogs.com/release/{data['discogs_release_id']}"
    return data


def _attach_images(record_id: int, image_ids: list[int], cover_set: bool) -> None:
    conn = db.connect()
    try:
        for idx, image_id in enumerate(image_ids):
            row = conn.execute(
                "SELECT id, record_id FROM record_images WHERE id = ?", (image_id,)
            ).fetchone()
            if row is None:
                continue
            if row["record_id"] not in (None, record_id):
                continue
            conn.execute(
                "UPDATE record_images SET record_id = ?, is_cover = ? WHERE id = ?",
                (record_id, 1 if (idx == 0 and not cover_set) else 0, image_id),
            )
        if not cover_set:
            first = conn.execute(
                "SELECT id FROM record_images WHERE record_id = ? ORDER BY is_cover DESC, id LIMIT 1",
                (record_id,),
            ).fetchone()
            if first:
                conn.execute("UPDATE record_images SET is_cover = 1 WHERE id = ?", (first["id"],))
        conn.commit()
    finally:
        conn.close()


@app.get("/api/records")
def list_records(
    user: Any = Depends(require_user),
    q: str = "",
    sort: str = "recent",
) -> dict[str, Any]:
    order = ALLOWED_SORTS.get(sort, ALLOWED_SORTS["recent"])
    conn = db.connect()
    try:
        if q.strip():
            where = " AND ".join(
                "instr(lower(' ' || artist || ' ' || title || ' ' || label || ' ' || "
                "catalog_number || ' ' || barcode || ' ' || genre || ' ' || format || ' ' || notes || ' '), ?) > 0"
                for _ in q.lower().split()
            )
            params = [f" {t.lower()} " for t in q.lower().split()]
            rows = conn.execute(
                f"SELECT * FROM records WHERE {where} ORDER BY {order}", params
            ).fetchall()
        else:
            rows = conn.execute(f"SELECT * FROM records ORDER BY {order}").fetchall()
        records = []
        for row in rows:
            record = dict(row)
            cover = conn.execute(
                "SELECT filename FROM record_images WHERE record_id = ? "
                "ORDER BY is_cover DESC, id LIMIT 1",
                (row["id"],),
            ).fetchone()
            record["cover_filename"] = cover["filename"] if cover else None
            records.append(record)
        total_value = sum(r["estimated_value"] or 0 for r in records)
        return {"records": records, "total_value": round(total_value, 2), "currency": "USD"}
    finally:
        conn.close()


@app.post("/api/records")
def create_record(body: RecordBody, user: Any = Depends(require_writable)) -> dict[str, Any]:
    db.backup_db("create")
    data = _enrich_record(body)
    conn = db.connect()
    try:
        cursor = conn.execute(
            """INSERT INTO records (artist, title, year, label, catalog_number, barcode, format,
                   country, genre, discogs_release_id, discogs_url, estimated_value, currency,
                   price_low, price_high, num_for_sale, community_have, community_want,
                   price_checked_at, notes, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (
                data.get("artist", ""), data.get("title", ""), data.get("year", ""),
                data.get("label", ""), data.get("catalog_number", ""), data.get("barcode", ""),
                data.get("format", ""), data.get("country", ""), data.get("genre", ""),
                data.get("discogs_release_id", ""), data.get("discogs_url", ""),
                data.get("estimated_value"), data.get("currency", "USD"),
                data.get("price_low"), data.get("price_high"), data.get("num_for_sale"),
                data.get("community_have"), data.get("community_want"),
                data.get("price_checked_at"), data.get("notes", ""), db.utcnow(), db.utcnow(),
            ),
        )
        record_id = cursor.lastrowid
        conn.commit()
    finally:
        conn.close()
    _attach_images(record_id, body.image_ids, cover_set=False)
    return get_record(record_id, user)


@app.get("/api/records/{record_id}")
def get_record(record_id: int, user: Any = Depends(require_user)) -> dict[str, Any]:
    conn = db.connect()
    try:
        row = conn.execute("SELECT * FROM records WHERE id = ?", (record_id,)).fetchone()
        if row is None:
            raise HTTPException(status_code=404, detail="Record not found")
        images = conn.execute(
            "SELECT id, filename, is_cover FROM record_images WHERE record_id = ? ORDER BY is_cover DESC, id",
            (record_id,),
        ).fetchall()
        return {"record": dict(row), "images": [dict(i) for i in images]}
    finally:
        conn.close()


@app.put("/api/records/{record_id}")
def update_record(record_id: int, body: RecordBody, user: Any = Depends(require_writable)) -> dict[str, Any]:
    conn = db.connect()
    try:
        if conn.execute("SELECT id FROM records WHERE id = ?", (record_id,)).fetchone() is None:
            raise HTTPException(status_code=404, detail="Record not found")
    finally:
        conn.close()
    db.backup_db("edit")
    data = _enrich_record(body)
    conn = db.connect()
    try:
        conn.execute(
            """UPDATE records SET artist = ?, title = ?, year = ?, label = ?, catalog_number = ?,
                   barcode = ?, format = ?, country = ?, genre = ?, discogs_release_id = ?,
                   discogs_url = ?, estimated_value = ?, currency = ?, price_low = ?, price_high = ?,
                   num_for_sale = ?, community_have = ?, community_want = ?, price_checked_at = ?,
                   notes = ?, updated_at = ?
               WHERE id = ?""",
            (
                data.get("artist", ""), data.get("title", ""), data.get("year", ""),
                data.get("label", ""), data.get("catalog_number", ""), data.get("barcode", ""),
                data.get("format", ""), data.get("country", ""), data.get("genre", ""),
                data.get("discogs_release_id", ""), data.get("discogs_url", ""),
                data.get("estimated_value"), data.get("currency", "USD"),
                data.get("price_low"), data.get("price_high"), data.get("num_for_sale"),
                data.get("community_have"), data.get("community_want"),
                data.get("price_checked_at"), data.get("notes", ""), db.utcnow(), record_id,
            ),
        )
        conn.commit()
    finally:
        conn.close()
    _attach_images(record_id, body.image_ids, cover_set=True)
    return get_record(record_id, user)


@app.post("/api/records/{record_id}/refresh-value")
def refresh_value(record_id: int, user: Any = Depends(require_writable)) -> dict[str, Any]:
    conn = db.connect()
    try:
        row = conn.execute("SELECT discogs_release_id FROM records WHERE id = ?", (record_id,)).fetchone()
    finally:
        conn.close()
    if row is None:
        raise HTTPException(status_code=404, detail="Record not found")
    if not row["discogs_release_id"]:
        raise HTTPException(status_code=400, detail="Record has no Discogs release linked")
    db.backup_db("refresh")
    release = _fetch_release(row["discogs_release_id"])
    if release is None:
        raise HTTPException(status_code=502, detail="Discogs lookup failed")
    conn = db.connect()
    try:
        conn.execute(
            """UPDATE records SET estimated_value = ?, currency = ?, price_low = ?, price_high = ?,
                   num_for_sale = ?, community_have = ?, community_want = ?, price_checked_at = ?,
                   updated_at = ? WHERE id = ?""",
            (
                release.get("lowest_price"), "USD", release.get("lowest_price"),
                release.get("lowest_price"), release.get("num_for_sale"),
                release.get("community_have"), release.get("community_want"), db.utcnow(),
                db.utcnow(), record_id,
            ),
        )
        conn.commit()
    finally:
        conn.close()
    return get_record(record_id, user)


@app.delete("/api/records/{record_id}")
def delete_record(record_id: int, user: Any = Depends(require_writable)) -> dict[str, Any]:
    get_record(record_id, user)
    db.backup_db("delete")
    conn = db.connect()
    try:
        conn.execute("DELETE FROM records WHERE id = ?", (record_id,))
        conn.commit()
    finally:
        conn.close()
    return {"ok": True, "note": "A pre-delete backup snapshot was saved"}


@app.get("/api/discogs/search")
def discogs_search(
    user: Any = Depends(require_user),
    q: str = "",
    artist: str = "",
    title: str = "",
    barcode: str = "",
) -> dict[str, Any]:
    client = get_client()
    if client is None:
        raise HTTPException(status_code=503, detail="Discogs token is not configured (set DISCOGS_TOKEN)")
    try:
        results = client.search(q=q, artist=artist, title=title, barcode=discogs.clean_barcode(barcode))
    except discogs.DiscogsError as exc:
        raise HTTPException(status_code=502, detail=str(exc))
    return {"results": results}


@app.post("/api/settings/lock")
def set_lock(body: LockBody, user: Any = Depends(require_user)) -> dict[str, Any]:
    if body.locked:
        db.backup_db("lock")
    db.set_setting("locked", "1" if body.locked else "0")
    return {"locked": body.locked}


@app.get("/api/backups")
def list_backups(user: Any = Depends(require_user)) -> dict[str, Any]:
    backups = []
    for p in sorted(db.BACKUPS_DIR.glob("catalog-*.db"), reverse=True):
        backups.append({"name": p.name, "size": p.stat().st_size})
    return {"backups": backups}


@app.get("/api/export")
def export_catalog(
    user: Any = Depends(require_user),
    format: Literal["json", "csv"] = "json",
) -> Response:
    conn = db.connect()
    try:
        rows = conn.execute("SELECT * FROM records ORDER BY artist, title").fetchall()
    finally:
        conn.close()
    stamp = db.utcnow().replace(":", "").replace("-", "")[:15]
    if format == "csv":
        buf = io.StringIO()
        writer = csv.writer(buf)
        fields = [
            "id", "artist", "title", "year", "label", "catalog_number", "barcode", "format",
            "country", "genre", "discogs_release_id", "discogs_url", "estimated_value",
            "currency", "notes", "created_at",
        ]
        writer.writerow(fields)
        for row in rows:
            record = dict(row)
            writer.writerow([record.get(f, "") for f in fields])
        return Response(
            content=buf.getvalue(),
            media_type="text/csv",
            headers={"Content-Disposition": f'attachment; filename="catalog-{stamp}.csv"'},
        )
    payload = json.dumps(
        {"exported_at": db.utcnow(), "records": [dict(r) for r in rows]},
        indent=2,
    )
    return Response(
        content=payload,
        media_type="application/json",
        headers={"Content-Disposition": f'attachment; filename="catalog-{stamp}.json"'},
    )


app.mount("/", StaticFiles(directory=Path(__file__).parent.parent / "static", html=True), name="static")
