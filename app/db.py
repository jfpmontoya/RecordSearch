"""SQLite storage layer: schema, connections, and automatic backups."""
import os
import shutil
import sqlite3
from datetime import datetime, timezone
from pathlib import Path

DATA_DIR = Path(os.environ.get("RECORDSEARCH_DATA_DIR", "data")).resolve()
DB_PATH = DATA_DIR / "catalog.db"
IMAGES_DIR = DATA_DIR / "images"
BACKUPS_DIR = DATA_DIR / "backups"
MAX_BACKUPS = 25

SCHEMA = """
CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY,
    username TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS records (
    id INTEGER PRIMARY KEY,
    artist TEXT NOT NULL DEFAULT '',
    title TEXT NOT NULL DEFAULT '',
    year TEXT NOT NULL DEFAULT '',
    label TEXT NOT NULL DEFAULT '',
    catalog_number TEXT NOT NULL DEFAULT '',
    barcode TEXT NOT NULL DEFAULT '',
    format TEXT NOT NULL DEFAULT '',
    country TEXT NOT NULL DEFAULT '',
    genre TEXT NOT NULL DEFAULT '',
    discogs_release_id TEXT NOT NULL DEFAULT '',
    discogs_url TEXT NOT NULL DEFAULT '',
    estimated_value REAL,
    currency TEXT NOT NULL DEFAULT 'USD',
    price_low REAL,
    price_high REAL,
    num_for_sale INTEGER,
    community_have INTEGER,
    community_want INTEGER,
    price_checked_at TEXT,
    notes TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS record_images (
    id INTEGER PRIMARY KEY,
    record_id INTEGER REFERENCES records(id) ON DELETE CASCADE,
    filename TEXT NOT NULL UNIQUE,
    is_cover INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_record_images_record ON record_images(record_id);
CREATE INDEX IF NOT EXISTS idx_records_artist ON records(artist);
CREATE INDEX IF NOT EXISTS idx_records_title ON records(title);
"""


def utcnow() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def ensure_dirs() -> None:
    for d in (DATA_DIR, IMAGES_DIR, BACKUPS_DIR):
        d.mkdir(parents=True, exist_ok=True)


def connect() -> sqlite3.Connection:
    ensure_dirs()
    conn = sqlite3.connect(DB_PATH, timeout=30)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    conn.execute("PRAGMA journal_mode = WAL")
    return conn


def init_db() -> None:
    conn = connect()
    try:
        conn.executescript(SCHEMA)
        conn.commit()
    finally:
        conn.close()


def get_setting(key: str, default: str = "") -> str:
    conn = connect()
    try:
        row = conn.execute("SELECT value FROM settings WHERE key = ?", (key,)).fetchone()
        return row["value"] if row else default
    finally:
        conn.close()


def set_setting(key: str, value: str) -> None:
    conn = connect()
    try:
        conn.execute(
            "INSERT INTO settings (key, value) VALUES (?, ?) "
            "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            (key, value),
        )
        conn.commit()
    finally:
        conn.close()


def backup_db(label: str = "pre-change") -> Path:
    """Snapshot the catalog database before a mutating operation.

    Keeps the most recent MAX_BACKUPS snapshots so an accidental edit,
    delete, or overwrite can always be rolled back.
    """
    ensure_dirs()
    ts = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    dest = BACKUPS_DIR / f"catalog-{ts}-{label}.db"
    if DB_PATH.exists():
        src = sqlite3.connect(DB_PATH)
        dst = sqlite3.connect(dest)
        try:
            src.backup(dst)
        finally:
            src.close()
            dst.close()
    backups = sorted(BACKUPS_DIR.glob("catalog-*.db"))
    for old in backups[:-MAX_BACKUPS]:
        old.unlink(missing_ok=True)
    return dest
