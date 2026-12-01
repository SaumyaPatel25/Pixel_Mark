"""
Tunnel Management & WebSocket Reverse-Relay Router.

Provides:
- POST /tunnels/create        (creates ephemeral tunnel synced to developer-chosen expiration or ShareLink)
- WS   /tunnels/ws/{tunnel_id} (authenticates CLI / GitHub runner & multiplexes HTTP over binary WS frames)
- POST /tunnels/{tunnel_id}/bundle (accepts static bundle zip from GitHub Actions or --upload-build)
- GET  /tunnels/{tunnel_id}/status (live connection + snapshot/bundle availability)
- POST /tunnels/{tunnel_id}/revoke (instant kill switch + cache purge)
"""

from __future__ import annotations

import io
import json
import logging
import shutil
import zipfile
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Dict, Optional

from fastapi import APIRouter, Depends, File, Header, HTTPException, Query, UploadFile, WebSocket, WebSocketDisconnect
from pydantic import BaseModel
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from database import AsyncSessionLocal
from dependencies import get_current_user, get_db
from models.core import TunnelSessionRecord, User
from models.share_link import ShareLink
from proxy.tunnel_registry import (
    decode_ws_frame,
    hash_tunnel_secret,
    tunnel_registry,
)
from services.github_preview_service import (
    generate_github_workflow_yaml,
    trigger_github_cloud_preview,
)

logger = logging.getLogger("stage.routes.tunnel")

router = APIRouter(prefix="/tunnels", tags=["tunnels"])

MAX_BUNDLE_UPLOAD_BYTES = 50 * 1024 * 1024  # 50 MB zip limit


class TunnelCreateRequest(BaseModel):
    duration_minutes: Optional[int] = None
    expires_at: Optional[datetime] = None
    project_id: Optional[str] = None
    share_link_id: Optional[str] = None
    github_repo: Optional[str] = None
    cloud_mode: str = "snapshot"


class TunnelCreateResponse(BaseModel):
    tunnel_id: str
    connect_token: str
    tunnel_url: str
    expires_at: Optional[datetime] = None
    cloud_mode: str


@router.post("/create", response_model=TunnelCreateResponse)
async def create_tunnel_endpoint(
    payload: TunnelCreateRequest,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    resolved_expires = payload.expires_at
    if payload.share_link_id:
        res = await db.execute(select(ShareLink).where(ShareLink.id == payload.share_link_id))
        link = res.scalar_one_or_none()
        if link and link.expires_at:
            resolved_expires = link.expires_at
    elif resolved_expires is None and payload.duration_minutes and payload.duration_minutes > 0:
        resolved_expires = datetime.now(timezone.utc) + timedelta(minutes=payload.duration_minutes)

    record, connect_token = await tunnel_registry.create_tunnel(
        db=db,
        user_id=str(current_user.id),
        expires_at=resolved_expires,
        project_id=payload.project_id,
        share_link_id=payload.share_link_id,
        github_repo=payload.github_repo,
        cloud_mode=payload.cloud_mode,
    )
    return TunnelCreateResponse(
        tunnel_id=record.tunnel_id,
        connect_token=connect_token,
        tunnel_url=f"tunnel://{record.tunnel_id}",
        expires_at=record.expires_at,
        cloud_mode=record.cloud_mode,
    )


@router.get("/{tunnel_id}/status")
async def get_tunnel_status(
    tunnel_id: str,
    db: AsyncSession = Depends(get_db),
):
    res = await db.execute(select(TunnelSessionRecord).where(TunnelSessionRecord.tunnel_id == tunnel_id))
    rec = res.scalar_one_or_none()
    if not rec:
        raise HTTPException(status_code=404, detail="Tunnel not found")

    is_expired = False
    if rec.expires_at:
        exp = rec.expires_at if rec.expires_at.tzinfo else rec.expires_at.replace(tzinfo=timezone.utc)
        is_expired = exp < datetime.now(timezone.utc)

    return {
        "tunnel_id": rec.tunnel_id,
        "connected": tunnel_registry.is_connected(tunnel_id),
        "has_snapshot": tunnel_registry.has_any_snapshot(tunnel_id),
        "has_bundle": tunnel_registry.has_bundle(tunnel_id),
        "cloud_mode": rec.cloud_mode,
        "github_repo": rec.github_repo,
        "expires_at": rec.expires_at.isoformat() if rec.expires_at else None,
        "is_revoked": bool(rec.is_revoked or is_expired),
        "request_count": rec.request_count,
    }


@router.post("/{tunnel_id}/revoke")
async def revoke_tunnel_endpoint(
    tunnel_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    res = await db.execute(select(TunnelSessionRecord).where(TunnelSessionRecord.tunnel_id == tunnel_id))
    rec = res.scalar_one_or_none()
    if not rec:
        raise HTTPException(status_code=404, detail="Tunnel not found")
    if str(rec.user_id) != str(current_user.id):
        raise HTTPException(status_code=403, detail="Forbidden")

    rec.is_revoked = True
    db.add(rec)
    await db.commit()
    await tunnel_registry.close_and_purge(tunnel_id)
    return {"status": "revoked", "tunnel_id": tunnel_id}


@router.post("/{tunnel_id}/bundle")
async def upload_tunnel_bundle(
    tunnel_id: str,
    file: UploadFile = File(...),
    x_tunnel_token: Optional[str] = Header(default=None),
    db: AsyncSession = Depends(get_db),
):
    """
    Uploads a static build bundle (.zip) for Tier 2 always-online cloud fallback
    (called by GitHub Actions workflow or `stage-share --upload-build`).
    """
    rec = await tunnel_registry.get_valid_record(db, tunnel_id)
    if not rec:
        raise HTTPException(status_code=404, detail="Tunnel not found or expired")
    if not x_tunnel_token or hash_tunnel_secret(x_tunnel_token) != rec.secret_hash:
        raise HTTPException(status_code=401, detail="Invalid tunnel token")

    raw = await file.read()
    if len(raw) > MAX_BUNDLE_UPLOAD_BYTES:
        raise HTTPException(status_code=413, detail="Bundle exceeds 50MB limit")

    bdir = tunnel_registry.bundle_dir(tunnel_id).resolve()
    if bdir.exists():
        shutil.rmtree(bdir, ignore_errors=True)
    bdir.mkdir(parents=True, exist_ok=True)

    extracted = 0
    try:
        with zipfile.ZipFile(io.BytesIO(raw)) as zf:
            for info in zf.infolist():
                if info.is_dir():
                    continue
                target = (bdir / info.filename).resolve()
                if not str(target).startswith(str(bdir)):
                    continue  # Block ZipSlip path traversal
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(zf.read(info.filename))
                extracted += 1
    except zipfile.BadZipFile:
        raise HTTPException(status_code=400, detail="Invalid zip archive")

    rec.cloud_mode = "bundle"
    db.add(rec)
    await db.commit()
    return {"status": "uploaded", "tunnel_id": tunnel_id, "files": extracted}


@router.get("/{tunnel_id}/github-workflow")
async def get_github_workflow_template(tunnel_id: str):
    """Returns the .github/workflows/stage-cloud-preview.yml template for always-online PC-off fallback."""
    return {
        "tunnel_id": tunnel_id,
        "workflow_path": ".github/workflows/stage-cloud-preview.yml",
        "yaml": generate_github_workflow_yaml(),
    }


class GitHubDispatchRequest(BaseModel):
    repo: str
    connect_token: str
    stage_api_url: str
    ref: str = "main"
    mode: str = "bundle"
    port: int = 3000
    github_token: Optional[str] = None


@router.post("/{tunnel_id}/github-dispatch")
async def dispatch_github_cloud_preview_endpoint(
    tunnel_id: str,
    payload: GitHubDispatchRequest,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    rec = await tunnel_registry.get_valid_record(db, tunnel_id)
    if not rec:
        raise HTTPException(status_code=404, detail="Tunnel not found or expired")
    if str(rec.user_id) != str(current_user.id):
        raise HTTPException(status_code=403, detail="Forbidden")

    gh_token = payload.github_token
    if not gh_token:
        raise HTTPException(status_code=400, detail="GitHub OAuth token with repo/workflow scope is required")

    result = await trigger_github_cloud_preview(
        github_token=gh_token,
        repo=payload.repo,
        tunnel_id=tunnel_id,
        connect_token=payload.connect_token,
        stage_api_url=payload.stage_api_url,
        ref=payload.ref,
        mode=payload.mode,
        port=payload.port,
    )
    if result.get("ok"):
        rec.github_repo = payload.repo
        rec.cloud_mode = payload.mode
        db.add(rec)
        await db.commit()
    return result


@router.websocket("/ws/{tunnel_id}")
async def tunnel_websocket_endpoint(
    websocket: WebSocket,
    tunnel_id: str,
    token: str = Query(...),
):
    async with AsyncSessionLocal() as db:
        rec = await tunnel_registry.get_valid_record(db, tunnel_id)
        if not rec or hash_tunnel_secret(token) != rec.secret_hash:
            await websocket.close(code=4401, reason="Unauthorized or expired tunnel")
            return
        rec.last_connected_at = datetime.now(timezone.utc)
        db.add(rec)
        await db.commit()

    await websocket.accept()
    handle = tunnel_registry.attach_websocket(tunnel_id, websocket)

    try:
        while True:
            msg = await websocket.receive()
            if msg.get("type") == "websocket.disconnect":
                break
            if msg.get("bytes") is not None:
                try:
                    meta, body = decode_ws_frame(msg["bytes"])
                    msg_type = meta.get("type")
                    if msg_type == "http_response":
                        req_id = str(meta.get("req_id") or "")
                        status_code = int(meta.get("status") or 200)
                        headers = {str(k).lower(): str(v) for k, v in (meta.get("headers") or {}).items()}
                        tunnel_registry.resolve_response(tunnel_id, req_id, (status_code, headers, body))
                    elif msg_type == "ping":
                        await websocket.send_text(json.dumps({"type": "pong"}))
                except Exception as parse_err:
                    logger.debug(f"[TUNNEL_WS] Frame parse error on {tunnel_id}: {parse_err}")
            elif msg.get("text") is not None:
                try:
                    data = json.loads(msg["text"])
                    if data.get("type") == "ping":
                        await websocket.send_text(json.dumps({"type": "pong"}))
                except Exception:
                    pass
    except WebSocketDisconnect:
        pass
    finally:
        tunnel_registry.detach_websocket(tunnel_id, handle)
