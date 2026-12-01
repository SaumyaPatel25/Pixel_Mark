"""
Ephemeral Local-Site Reverse Tunnel Registry & Relay for STAGE.

Features:
- Zero-cost WebSocket multiplexed reverse tunnel (no external relay/ngrok needed).
- Binary WebSocket framing ([4-byte big-endian header_len][JSON header][raw bytes])
  for zero base64 bloat on images, fonts, and 3D assets.
- Persists tunnel metadata in Postgres (`TunnelSessionRecord`) so restarts do not lose
  tunnel IDs, ShareLink-synced expirations, or Tier 1/2 offline fallbacks.
- Tier 1 Last-Known HTML Snapshot fallback on disk when developer's PC is offline.
- Tier 2 Static Bundle serving (`backend/.tunnel_cache/<tunnel_id>/bundle/`) from GitHub Actions
  or `--upload-build`.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import mimetypes
import secrets
import shutil
import struct
import time
import urllib.parse
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, Optional, Tuple

from fastapi import WebSocket
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from models.core import TunnelSessionRecord

logger = logging.getLogger("stage.proxy.tunnel")

MAX_TUNNEL_BODY_BYTES = 10 * 1024 * 1024  # 10 MB per response
MAX_CONCURRENT_TUNNEL_REQS = 24
TUNNEL_CACHE_ROOT = Path(__file__).resolve().parent.parent / ".tunnel_cache"
TUNNEL_CACHE_ROOT.mkdir(parents=True, exist_ok=True)


def is_tunnel_url(url: Optional[str]) -> bool:
    return bool(url and isinstance(url, str) and url.startswith("tunnel://"))


def parse_tunnel_url(url: str) -> Tuple[str, str]:
    """Parses `tunnel://stg_tun_xxx/some/path?q=1` -> (tunnel_id, '/some/path?q=1')."""
    parsed = urllib.parse.urlparse(url)
    tunnel_id = parsed.netloc.strip()
    path = parsed.path or "/"
    if parsed.query:
        path = f"{path}?{parsed.query}"
    return tunnel_id, path


def hash_tunnel_secret(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def encode_ws_frame(meta: Dict[str, Any], body: bytes = b"") -> bytes:
    header_bytes = json.dumps(meta, separators=(",", ":")).encode("utf-8")
    return struct.pack(">I", len(header_bytes)) + header_bytes + body


def decode_ws_frame(raw: bytes) -> Tuple[Dict[str, Any], bytes]:
    if len(raw) < 4:
        raise ValueError("Invalid binary tunnel frame")
    (header_len,) = struct.unpack(">I", raw[:4])
    if header_len > len(raw) - 4:
        raise ValueError("Truncated tunnel frame header")
    meta = json.loads(raw[4 : 4 + header_len].decode("utf-8"))
    body = raw[4 + header_len :]
    return meta, body


@dataclass
class LiveTunnelHandle:
    tunnel_id: str
    websocket: WebSocket
    pending: Dict[str, asyncio.Future] = field(default_factory=dict)
    semaphore: asyncio.Semaphore = field(default_factory=lambda: asyncio.Semaphore(MAX_CONCURRENT_TUNNEL_REQS))
    connected_at: float = field(default_factory=time.time)


class TunnelRegistry:
    """In-process WebSocket connection map backed by Postgres metadata + disk snapshot/bundle cache."""

    def __init__(self) -> None:
        self._live: Dict[str, LiveTunnelHandle] = {}

    def is_connected(self, tunnel_id: str) -> bool:
        return tunnel_id in self._live

    def attach_websocket(self, tunnel_id: str, websocket: WebSocket) -> LiveTunnelHandle:
        old = self._live.get(tunnel_id)
        if old:
            for fut in old.pending.values():
                if not fut.done():
                    fut.set_exception(ConnectionResetError("Tunnel reconnected"))
        handle = LiveTunnelHandle(tunnel_id=tunnel_id, websocket=websocket)
        self._live[tunnel_id] = handle
        logger.info(f"[TUNNEL] CLI connected for tunnel_id={tunnel_id}")
        return handle

    def detach_websocket(self, tunnel_id: str, handle: Optional[LiveTunnelHandle] = None) -> None:
        current = self._live.get(tunnel_id)
        if current is None:
            return
        if handle is not None and current is not handle:
            return
        self._live.pop(tunnel_id, None)
        for fut in current.pending.values():
            if not fut.done():
                fut.set_exception(ConnectionResetError("Developer tunnel disconnected"))
        logger.info(f"[TUNNEL] CLI disconnected for tunnel_id={tunnel_id} (offline fallback active until expiry)")

    def resolve_response(self, tunnel_id: str, req_id: str, payload: Tuple[int, Dict[str, str], bytes]) -> None:
        handle = self._live.get(tunnel_id)
        if not handle:
            return
        fut = handle.pending.pop(req_id, None)
        if fut and not fut.done():
            fut.set_result(payload)

    async def create_tunnel(
        self,
        db: AsyncSession,
        user_id: str,
        expires_at: Optional[datetime] = None,
        project_id: Optional[str] = None,
        share_link_id: Optional[str] = None,
        github_repo: Optional[str] = None,
        cloud_mode: str = "snapshot",
    ) -> Tuple[TunnelSessionRecord, str]:
        tunnel_id = f"stg_tun_{secrets.token_urlsafe(12).replace('-', '').replace('_', '')[:16]}"
        connect_token = f"stg_tok_{secrets.token_urlsafe(24)}"
        record = TunnelSessionRecord(
            tunnel_id=tunnel_id,
            secret_hash=hash_tunnel_secret(connect_token),
            user_id=user_id,
            project_id=project_id,
            share_link_id=share_link_id,
            github_repo=github_repo,
            cloud_mode=cloud_mode or "snapshot",
            expires_at=expires_at,
            is_revoked=False,
        )
        db.add(record)
        await db.commit()
        await db.refresh(record)
        return record, connect_token

    async def get_valid_record(self, db: AsyncSession, tunnel_id: str) -> Optional[TunnelSessionRecord]:
        res = await db.execute(select(TunnelSessionRecord).where(TunnelSessionRecord.tunnel_id == tunnel_id))
        rec = res.scalar_one_or_none()
        if not rec or rec.is_revoked:
            return None
        if rec.expires_at:
            exp = rec.expires_at
            if exp.tzinfo is None:
                exp = exp.replace(tzinfo=timezone.utc)
            if exp < datetime.now(timezone.utc):
                return None
        return rec

    async def sync_expiration_for_project_or_link(
        self,
        db: AsyncSession,
        project_url: Optional[str] = None,
        share_link_id: Optional[str] = None,
        expires_at: Optional[datetime] = None,
        revoke: bool = False,
    ) -> None:
        """Automatically syncs tunnel expiration/revocation with its ShareLink."""
        target_tunnel_id: Optional[str] = None
        if project_url and is_tunnel_url(project_url):
            target_tunnel_id, _ = parse_tunnel_url(project_url)

        if target_tunnel_id:
            res = await db.execute(select(TunnelSessionRecord).where(TunnelSessionRecord.tunnel_id == target_tunnel_id))
            rec = res.scalar_one_or_none()
        elif share_link_id:
            res = await db.execute(select(TunnelSessionRecord).where(TunnelSessionRecord.share_link_id == share_link_id))
            rec = res.scalar_one_or_none()
        else:
            rec = None

        if not rec:
            return

        if share_link_id and not rec.share_link_id:
            rec.share_link_id = share_link_id
        if expires_at is not None:
            rec.expires_at = expires_at
        if revoke:
            rec.is_revoked = True
            await self.close_and_purge(rec.tunnel_id)
        db.add(rec)
        await db.commit()

    async def close_and_purge(self, tunnel_id: str) -> None:
        handle = self._live.pop(tunnel_id, None)
        if handle:
            try:
                await handle.websocket.close(code=1000, reason="Tunnel revoked or expired")
            except Exception:
                pass
        cache_dir = TUNNEL_CACHE_ROOT / tunnel_id
        if cache_dir.exists():
            shutil.rmtree(cache_dir, ignore_errors=True)

    # ─── Tier 1: Last-Known HTML Snapshot Disk Cache ──────────────────────────
    def save_snapshot(self, tunnel_id: str, path: str, content: bytes, content_type: str) -> None:
        if len(content) > MAX_TUNNEL_BODY_BYTES:
            return
        try:
            snap_dir = TUNNEL_CACHE_ROOT / tunnel_id / "snapshots"
            snap_dir.mkdir(parents=True, exist_ok=True)
            key = hashlib.sha256((path or "/").encode("utf-8")).hexdigest()[:24]
            (snap_dir / f"{key}.bin").write_bytes(content)
            (snap_dir / f"{key}.meta.json").write_text(
                json.dumps({"path": path, "content_type": content_type, "saved_at": time.time()}),
                encoding="utf-8",
            )
        except Exception as e:
            logger.debug(f"[TUNNEL] Snapshot save skipped: {e}")

    def load_snapshot(self, tunnel_id: str, path: str) -> Optional[Tuple[bytes, str]]:
        try:
            snap_dir = TUNNEL_CACHE_ROOT / tunnel_id / "snapshots"
            key = hashlib.sha256((path or "/").encode("utf-8")).hexdigest()[:24]
            bin_path = snap_dir / f"{key}.bin"
            meta_path = snap_dir / f"{key}.meta.json"
            if bin_path.exists() and meta_path.exists():
                meta = json.loads(meta_path.read_text(encoding="utf-8"))
                return bin_path.read_bytes(), meta.get("content_type", "text/html")
        except Exception:
            pass
        return None

    def has_any_snapshot(self, tunnel_id: str) -> bool:
        snap_dir = TUNNEL_CACHE_ROOT / tunnel_id / "snapshots"
        return snap_dir.exists() and any(snap_dir.glob("*.bin"))

    # ─── Tier 2: Static Bundle Fallback (GitHub Actions / --upload-build) ────
    def bundle_dir(self, tunnel_id: str) -> Path:
        return TUNNEL_CACHE_ROOT / tunnel_id / "bundle"

    def has_bundle(self, tunnel_id: str) -> bool:
        bdir = self.bundle_dir(tunnel_id)
        return bdir.exists() and any(bdir.iterdir())

    def load_bundle_file(self, tunnel_id: str, req_path: str) -> Optional[Tuple[bytes, str]]:
        bdir = self.bundle_dir(tunnel_id).resolve()
        if not bdir.exists():
            return None
        clean = urllib.parse.urlparse(req_path or "/").path.lstrip("/")
        if ".." in clean.split("/"):
            return None
        candidate = (bdir / clean).resolve() if clean else (bdir / "index.html").resolve()
        if not str(candidate).startswith(str(bdir)):
            return None
        if candidate.is_dir():
            candidate = candidate / "index.html"
        if not candidate.exists() or not candidate.is_file():
            if "." not in Path(clean).name and (bdir / "index.html").is_file():
                candidate = bdir / "index.html"
            else:
                return None
        ctype, _ = mimetypes.guess_type(str(candidate))
        return candidate.read_bytes(), ctype or "application/octet-stream"

    # ─── Live WebSocket Forwarding ────────────────────────────────────────────
    async def forward_request(
        self,
        tunnel_id: str,
        method: str,
        path: str,
        headers: Optional[Dict[str, str]] = None,
        body: bytes = b"",
        timeout: float = 15.0,
    ) -> Tuple[int, Dict[str, str], bytes, str]:
        """
        Forwards an HTTP request to the developer's connected CLI, or falls back cleanly to:
        1. Tier 2 Static Bundle (if uploaded by GitHub Actions / --upload-build)
        2. Tier 1 Last-Known HTML Snapshot (if PC is offline)
        3. Clean Offline Paused HTML page (never 502 / hang).
        Returns (status_code, resp_headers, resp_body, source_mode).
        """
        handle = self._live.get(tunnel_id)
        if handle is not None:
            req_id = secrets.token_hex(8)
            loop = asyncio.get_running_loop()
            fut: asyncio.Future = loop.create_future()
            async with handle.semaphore:
                handle.pending[req_id] = fut
                try:
                    safe_headers = {
                        k: v
                        for k, v in (headers or {}).items()
                        if k.lower() not in ("host", "cookie", "authorization", "connection", "content-length")
                    }
                    frame = encode_ws_frame(
                        {
                            "type": "http_request",
                            "req_id": req_id,
                            "method": method.upper(),
                            "path": path or "/",
                            "headers": safe_headers,
                        },
                        body[:MAX_TUNNEL_BODY_BYTES],
                    )
                    await handle.websocket.send_bytes(frame)
                    status_code, resp_headers, resp_body = await asyncio.wait_for(fut, timeout=timeout)
                    if len(resp_body) > MAX_TUNNEL_BODY_BYTES:
                        return 502, {"content-type": "text/plain"}, b"Tunnel response exceeded 10MB limit", "live-error"
                    ctype = resp_headers.get("content-type", "")
                    if status_code < 400 and "text/html" in ctype.lower():
                        self.save_snapshot(tunnel_id, path, resp_body, ctype)
                    return status_code, resp_headers, resp_body, "live-tunnel"
                except Exception as exc:
                    handle.pending.pop(req_id, None)
                    logger.warning(f"[TUNNEL] Live forward failed for {tunnel_id} {path}: {exc}")

        # Tier 2: Static Bundle (GitHub Actions / --upload-build)
        bundle_hit = self.load_bundle_file(tunnel_id, path)
        if bundle_hit is not None:
            b_bytes, b_type = bundle_hit
            return 200, {"content-type": b_type, "x-stage-tunnel-mode": "cloud-bundle"}, b_bytes, "cloud-bundle"

        # Tier 1: Last-Known Snapshot
        snap_hit = self.load_snapshot(tunnel_id, path)
        if snap_hit is not None:
            s_bytes, s_type = snap_hit
            return 200, {"content-type": s_type, "x-stage-tunnel-mode": "offline-snapshot"}, s_bytes, "offline-snapshot"

        offline_html = (
            "<!doctype html><html><head><meta charset='utf-8'>"
            "<title>Preview Paused — Developer Offline</title></head>"
            "<body style='margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;"
            "background:#111115;color:#f4f4f5;font-family:system-ui,-apple-system,sans-serif;padding:24px;'>"
            "<div style='max-width:440px;padding:28px;border-radius:16px;background:#16161b;"
            "border:1px solid rgba(255,255,255,0.08);text-align:center;'>"
            "<h2 style='margin:0 0 8px;font-size:18px;font-weight:600;'>Developer local preview is paused</h2>"
            "<p style='margin:0;font-size:13px;line-height:1.6;color:#a1a1aa;'>"
            "The developer's machine is currently offline and no cloud snapshot is cached for this route yet. "
            "Existing pins and comments remain accessible, and live preview will resume automatically when they reconnect."
            "</p></div></body></html>"
        ).encode("utf-8")
        return 200, {"content-type": "text/html; charset=utf-8", "x-stage-tunnel-mode": "offline-paused"}, offline_html, "offline-paused"


tunnel_registry = TunnelRegistry()
