"""Minimal Discogs API client: database search + release price enrichment."""
import re
from typing import Any

import httpx

BASE_URL = "https://api.discogs.com"
TIMEOUT = 20.0
USER_AGENT = "RecordSearch/1.0 +https://github.com/jfpmontoya/RecordSearch"


class DiscogsError(Exception):
    pass


class DiscogsClient:
    def __init__(self, token: str):
        self._token = token.strip()

    def _headers(self) -> dict[str, str]:
        return {
            "Authorization": f"Discogs token={self._token}",
            "User-Agent": USER_AGENT,
            "Accept": "application/vnd.discogs.v2.discogs+json",
        }

    def _get(self, path: str, params: dict[str, Any] | None = None) -> dict[str, Any]:
        try:
            resp = httpx.get(
                f"{BASE_URL}{path}", params=params, headers=self._headers(), timeout=TIMEOUT
            )
        except httpx.HTTPError as exc:
            raise DiscogsError(f"Discogs request failed: {exc}") from exc
        if resp.status_code == 401:
            raise DiscogsError("Discogs rejected the token (401). Check DISCOGS_TOKEN.")
        if resp.status_code == 429:
            raise DiscogsError("Discogs rate limit hit (429). Wait a minute and retry.")
        if resp.status_code >= 400:
            raise DiscogsError(f"Discogs error {resp.status_code}: {resp.text[:200]}")
        return resp.json()

    def search(self, q: str = "", artist: str = "", title: str = "",
               barcode: str = "", per_page: int = 12) -> list[dict[str, Any]]:
        params: dict[str, Any] = {"type": "release", "per_page": per_page}
        if q:
            params["q"] = q
        if artist:
            params["artist"] = artist
        if title:
            params["release_title"] = title
        if barcode:
            params["barcode"] = barcode
        if not (q or artist or title or barcode):
            raise DiscogsError("Nothing to search: provide a query, artist, title, or barcode.")
        data = self._get("/database/search", params)
        results = []
        for item in data.get("results", []):
            results.append({
                "id": item.get("id"),
                "title": item.get("title", ""),
                "year": str(item.get("year") or ""),
                "country": item.get("country") or "",
                "format": ", ".join(item.get("format") or []),
                "label": ", ".join(item.get("label") or []),
                "catalog_number": item.get("catno") or "",
                "genre": ", ".join(item.get("genre") or []),
                "barcode": ", ".join(item.get("barcode") or []),
                "thumb": item.get("thumb") or "",
                "cover_image": item.get("cover_image") or "",
                "url": f"https://www.discogs.com/release/{item.get('id')}",
            })
        return results

    def get_release(self, release_id: int | str) -> dict[str, Any]:
        data = self._get(f"/releases/{release_id}")
        community = data.get("community") or {}
        lowest = data.get("lowest_price")
        return {
            "id": data.get("id"),
            "title": data.get("title", ""),
            "year": str(data.get("year") or ""),
            "country": data.get("country") or "",
            "format": ", ".join(
                f.get("name", "") for f in (data.get("formats") or []) if f.get("name")
            ),
            "label": ", ".join(l.get("name", "") for l in (data.get("labels") or [])),
            "catalog_number": ", ".join(
                l.get("catno", "") for l in (data.get("labels") or []) if l.get("catno")
            ),
            "genre": ", ".join(data.get("genres") or []),
            "lowest_price": lowest,
            "num_for_sale": data.get("num_for_sale"),
            "community_have": community.get("have"),
            "community_want": community.get("want"),
            "url": data.get("uri") or f"https://www.discogs.com/release/{release_id}",
        }


_BARCODE_RE = re.compile(r"[\s-]")


def clean_barcode(raw: str) -> str:
    return _BARCODE_RE.sub("", raw or "")
