"""RecordSearch launcher: loads .env, optionally sets up TLS, starts the server.

Env vars:
  HOST          bind address            (default 127.0.0.1; use 0.0.0.0 for phone/LAN access)
  PORT          bind port               (default 8000)
  TLS_CERTFILE  path to PEM cert        (brings HTTPS up with your own cert)
  TLS_KEYFILE   path to PEM key
  TLS_SELFSIGNED=1                      generate a self-signed cert in data/tls/ if none configured
"""
import os
import subprocess
import sys
from pathlib import Path

BASE_DIR = Path(__file__).parent


def load_dotenv(path: Path) -> None:
    if not path.is_file():
        return
    for line in path.read_text().splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, value = line.partition("=")
        os.environ.setdefault(key.strip(), value.strip().strip('"').strip("'"))


def ensure_selfsigned_cert() -> tuple[str, str] | None:
    """Generate a self-signed cert for phone/LAN camera access (dev/LAN use only)."""
    tls_dir = Path(os.environ.get("RECORDSEARCH_DATA_DIR", BASE_DIR / "data")) / "tls"
    cert, key = tls_dir / "dev-cert.pem", tls_dir / "dev-key.pem"
    if cert.is_file() and key.is_file():
        return str(cert), str(key)
    tls_dir.mkdir(parents=True, exist_ok=True)
    try:
        subprocess.run(
            ["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes",
             "-keyout", str(key), "-out", str(cert),
             "-days", "825", "-subj", "/CN=recordsearch-local",
             "-addext", "subjectAltName=IP:0.0.0.0,DNS:localhost,DNS:recordsearch.local"],
            check=True, capture_output=True,
        )
        os.chmod(key, 0o600)
        print(f"[RecordSearch] Generated self-signed TLS cert: {cert}", file=sys.stderr)
        return str(cert), str(key)
    except (OSError, subprocess.CalledProcessError) as exc:
        print(f"[RecordSearch] Could not generate self-signed cert ({exc}). "
              "Falling back to HTTP. Phone camera will need HTTPS.", file=sys.stderr)
        return None


def resolve_tls() -> tuple[str, str] | None:
    cert, key = os.environ.get("TLS_CERTFILE"), os.environ.get("TLS_KEYFILE")
    if cert and key:
        return cert, key
    if os.environ.get("TLS_SELFSIGNED") == "1":
        return ensure_selfsigned_cert()
    return None


load_dotenv(BASE_DIR / ".env")

import uvicorn

from app.main import app

if __name__ == "__main__":
    tls = resolve_tls()
    kwargs = {}
    if tls:
        kwargs["ssl_certfile"], kwargs["ssl_keyfile"] = tls
        scheme = "https"
    else:
        scheme = "http"
    host = os.environ.get("HOST", "127.0.0.1")
    port = int(os.environ.get("PORT", "8000"))
    print(f"[RecordSearch] Serving on {scheme}://{host}:{port} "
          f"({'LAN: open this address on your phone' if host == '0.0.0.0' else 'loopback only'})")
    uvicorn.run(app, host=host, port=port, **kwargs)
