"""
GitHub Integration Router & Auto-Issue Dispatcher for STAGE.

Lets developers connect their GitHub account (via OAuth or PAT), select a target
repository, and automatically raise rich GitHub Issues whenever a client drops
a feedback pin or confirms a Copilot suggestion.
"""

from __future__ import annotations

import logging
import secrets
import urllib.parse
from typing import Any, Dict, Optional

import httpx
from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import RedirectResponse
from pydantic import BaseModel
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from config import settings
from database import AsyncSessionLocal
from dependencies import get_current_user, get_db
from github_export import push_to_github
from markers.models import Marker
from models.core import GitHubIntegration, OrgMember, Project, User
from utils.encryption import decrypt_secret, encrypt_secret

logger = logging.getLogger("stage.routes.github_integration")

router = APIRouter(prefix="/integrations/github", tags=["integrations"])

# Ephemeral OAuth state map: state -> { user_id, org_id, project_id }
_GH_OAUTH_STATES: Dict[str, Dict[str, Optional[str]]] = {}


async def _resolve_org_id(user_id: str, db: AsyncSession) -> str:
    res = await db.execute(select(OrgMember).where(OrgMember.user_id == user_id))
    member = res.scalars().first()
    if not member:
        raise HTTPException(status_code=400, detail="User does not belong to any organization")
    return str(member.org_id)


async def _get_active_integration(
    db: AsyncSession,
    org_id: str,
    project_id: Optional[str] = None,
) -> Optional[GitHubIntegration]:
    if project_id:
        res = await db.execute(
            select(GitHubIntegration).where(
                GitHubIntegration.org_id == org_id,
                GitHubIntegration.project_id == project_id,
                GitHubIntegration.is_active.is_(True),
            )
        )
        proj_cfg = res.scalar_one_or_none()
        if proj_cfg:
            return proj_cfg

    res = await db.execute(
        select(GitHubIntegration).where(
            GitHubIntegration.org_id == org_id,
            GitHubIntegration.project_id.is_(None),
            GitHubIntegration.is_active.is_(True),
        )
    )
    return res.scalar_one_or_none()


class ConnectTokenRequest(BaseModel):
    token: str
    project_id: Optional[str] = None
    github_repo: Optional[str] = None
    auto_create_issues: bool = True


class UpdateConfigRequest(BaseModel):
    project_id: Optional[str] = None
    github_repo: Optional[str] = None
    auto_create_issues: bool = True


@router.get("/status")
async def get_github_status(
    project_id: Optional[str] = Query(default=None),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    org_id = await _resolve_org_id(str(current_user.id), db)
    cfg = await _get_active_integration(db, org_id, project_id)
    if not cfg:
        return {
            "connected": False,
            "github_username": None,
            "github_repo": None,
            "auto_create_issues": True,
            "oauth_available": bool(settings.github_client_id and settings.github_client_secret),
        }
    return {
        "connected": True,
        "github_username": cfg.github_username,
        "github_repo": cfg.github_repo,
        "auto_create_issues": cfg.auto_create_issues,
        "scope": "project" if cfg.project_id else "organization",
        "oauth_available": bool(settings.github_client_id and settings.github_client_secret),
    }


def _resolve_oauth_redirect_uri(request: Request) -> str:
    if settings.github_redirect_uri and settings.github_redirect_uri.strip():
        return settings.github_redirect_uri.strip()
    proto = request.headers.get("x-forwarded-proto") or request.url.scheme
    host = request.headers.get("x-forwarded-host") or request.headers.get("host")
    if host and "localhost" not in host and "127.0.0.1" not in host:
        base_url = f"{proto}://{host}".rstrip("/")
    else:
        base_url = (settings.backend_url or "http://localhost:8765").rstrip("/")
    return f"{base_url}/auth/oauth/github/callback"


@router.get("/oauth/start")
async def start_github_integration_oauth(
    request: Request,
    project_id: Optional[str] = Query(default=None),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    if not settings.github_client_id or not settings.github_client_secret:
        raise HTTPException(status_code=400, detail="GitHub OAuth is not configured on this server.")
    org_id = await _resolve_org_id(str(current_user.id), db)
    state = f"gh_int:{secrets.token_urlsafe(24)}"
    redirect_uri = _resolve_oauth_redirect_uri(request)
    frontend_origin = (settings.frontend_url or "http://localhost:3000").rstrip("/")
    referer = request.headers.get("referer")
    if referer:
        try:
            parsed = urllib.parse.urlparse(referer)
            if parsed.scheme and parsed.netloc:
                frontend_origin = f"{parsed.scheme}://{parsed.netloc}".rstrip("/")
        except Exception:
            pass
    _GH_OAUTH_STATES[state] = {
        "user_id": str(current_user.id),
        "org_id": org_id,
        "project_id": project_id,
        "redirect_uri": redirect_uri,
        "frontend_origin": frontend_origin,
    }
    auth_url = (
        "https://github.com/login/oauth/authorize"
        f"?client_id={settings.github_client_id}"
        f"&redirect_uri={urllib.parse.quote(redirect_uri, safe=':/')}"
        f"&scope=repo,workflow"
        f"&state={state}"
    )
    return {"auth_url": auth_url}


async def complete_github_integration_oauth(
    code: str,
    state: str,
    db: AsyncSession,
) -> RedirectResponse:
    meta = _GH_OAUTH_STATES.pop(state, None)
    if not meta:
        raise HTTPException(status_code=400, detail="Invalid or expired OAuth state")

    token_payload = {
        "client_id": settings.github_client_id,
        "client_secret": settings.github_client_secret,
        "code": code,
    }
    if meta.get("redirect_uri"):
        token_payload["redirect_uri"] = meta["redirect_uri"]

    async with httpx.AsyncClient(timeout=15.0) as client:
        token_resp = await client.post(
            "https://github.com/login/oauth/access_token",
            headers={"Accept": "application/json"},
            data=token_payload,
        )
        token_data = token_resp.json()
        access_token = token_data.get("access_token")
        if not access_token:
            raise HTTPException(status_code=400, detail="Failed to obtain GitHub access token")

        user_resp = await client.get(
            "https://api.github.com/user",
            headers={"Authorization": f"token {access_token}", "Accept": "application/vnd.github+json"},
        )
        gh_username = user_resp.json().get("login") if user_resp.status_code == 200 else None

    org_id = meta["org_id"]
    project_id = meta.get("project_id")
    existing = await _get_active_integration(db, org_id, project_id)
    if existing and existing.project_id == project_id:
        existing.encrypted_token = encrypt_secret(access_token)
        existing.github_username = gh_username
        existing.is_active = True
        db.add(existing)
    else:
        db.add(
            GitHubIntegration(
                org_id=org_id,
                project_id=project_id,
                github_username=gh_username,
                encrypted_token=encrypt_secret(access_token),
                auto_create_issues=True,
                is_active=True,
            )
        )
    await db.commit()

    frontend_url = (meta.get("frontend_origin") or settings.frontend_url or "http://localhost:3000").rstrip("/")
    return RedirectResponse(url=f"{frontend_url}/settings/integrations?github=connected")


@router.get("/oauth/callback")
async def github_integration_oauth_callback(
    code: str = Query(...),
    state: str = Query(...),
    db: AsyncSession = Depends(get_db),
):
    return await complete_github_integration_oauth(code=code, state=state, db=db)


@router.post("/connect-token")
async def connect_github_with_token(
    payload: ConnectTokenRequest,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    raw_token = payload.token.strip()
    if not raw_token:
        raise HTTPException(status_code=422, detail="GitHub token is required")

    async with httpx.AsyncClient(timeout=12.0) as client:
        user_resp = await client.get(
            "https://api.github.com/user",
            headers={"Authorization": f"token {raw_token}", "Accept": "application/vnd.github+json"},
        )
        if user_resp.status_code != 200:
            raise HTTPException(status_code=400, detail="Invalid GitHub token or insufficient permissions.")
        gh_username = user_resp.json().get("login")

    org_id = await _resolve_org_id(str(current_user.id), db)
    existing = await _get_active_integration(db, org_id, payload.project_id)
    if existing and existing.project_id == payload.project_id:
        existing.encrypted_token = encrypt_secret(raw_token)
        existing.github_username = gh_username
        if payload.github_repo is not None:
            existing.github_repo = payload.github_repo.strip() or None
        existing.auto_create_issues = payload.auto_create_issues
        existing.is_active = True
        db.add(existing)
    else:
        existing = GitHubIntegration(
            org_id=org_id,
            project_id=payload.project_id,
            github_username=gh_username,
            github_repo=payload.github_repo.strip() if payload.github_repo else None,
            encrypted_token=encrypt_secret(raw_token),
            auto_create_issues=payload.auto_create_issues,
            is_active=True,
        )
        db.add(existing)

    await db.commit()
    return {
        "connected": True,
        "github_username": gh_username,
        "github_repo": existing.github_repo,
        "auto_create_issues": existing.auto_create_issues,
    }


@router.get("/repos")
async def list_github_repos(
    project_id: Optional[str] = Query(default=None),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    org_id = await _resolve_org_id(str(current_user.id), db)
    cfg = await _get_active_integration(db, org_id, project_id)
    if not cfg:
        raise HTTPException(status_code=400, detail="GitHub is not connected")

    token = decrypt_secret(cfg.encrypted_token)
    async with httpx.AsyncClient(timeout=15.0) as client:
        resp = await client.get(
            "https://api.github.com/user/repos?sort=updated&per_page=50&affiliation=owner,collaborator,organization_member",
            headers={"Authorization": f"token {token}", "Accept": "application/vnd.github+json"},
        )
        if resp.status_code != 200:
            raise HTTPException(status_code=400, detail="Failed to fetch repositories from GitHub")
        repos = resp.json()

    return {
        "repos": [
            {
                "full_name": r.get("full_name"),
                "private": bool(r.get("private")),
                "default_branch": r.get("default_branch", "main"),
            }
            for r in repos
            if isinstance(r, dict) and r.get("full_name")
        ]
    }


@router.post("/config")
async def update_github_config(
    payload: UpdateConfigRequest,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    org_id = await _resolve_org_id(str(current_user.id), db)
    cfg = await _get_active_integration(db, org_id, payload.project_id)
    if not cfg:
        raise HTTPException(status_code=404, detail="GitHub integration not connected")

    if payload.github_repo is not None:
        cfg.github_repo = payload.github_repo.strip() or None
    cfg.auto_create_issues = payload.auto_create_issues
    db.add(cfg)
    await db.commit()
    return {
        "connected": True,
        "github_username": cfg.github_username,
        "github_repo": cfg.github_repo,
        "auto_create_issues": cfg.auto_create_issues,
    }


@router.delete("")
async def disconnect_github(
    project_id: Optional[str] = Query(default=None),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    org_id = await _resolve_org_id(str(current_user.id), db)
    cfg = await _get_active_integration(db, org_id, project_id)
    if cfg:
        cfg.is_active = False
        db.add(cfg)
        await db.commit()
    return {"connected": False}


def _marker_to_github_comment(marker: Marker) -> Dict[str, Any]:
    desc = marker.description or marker.title or "Client requested a visual/UI update."
    suggested = f"Target selector: `{marker.target_selector}`" if marker.target_selector else None
    sev_map = {"urgent": "P0", "high": "P1", "medium": "P2", "low": "P3"}
    sev = sev_map.get((marker.priority or "medium").lower(), "P2")
    return {
        "id": marker.id,
        "ai_summary": marker.title or desc[:60],
        "text": desc,
        "severity": sev,
        "category": "ux_issue",
        "component_selector": marker.target_selector or "page",
        "page_url": marker.page_url or "",
        "tester_name": marker.creator_name or "Client Reviewer",
        "x": float((getattr(marker, "canvas_x_ratio", None) or getattr(marker, "offset_x_ratio", None) or 0) * 100),
        "y": float((getattr(marker, "canvas_y_ratio", None) or getattr(marker, "offset_y_ratio", None) or 0) * 100),
        "suggested_fix": suggested,
        "screenshot_url": marker.screenshot_url,
        "status": marker.status or "open",
    }


async def dispatch_github_issue_for_marker(marker_id: str) -> Optional[Dict[str, Any]]:
    """
    Background worker: looks up the marker's Project -> Org -> GitHubIntegration.
    If connected with a repo and auto_create_issues=True, creates a GitHub Issue
    so the developer immediately sees what the client needs changed.
    """
    try:
        async with AsyncSessionLocal() as db:
            m_res = await db.execute(select(Marker).where(Marker.id == marker_id))
            marker = m_res.scalar_one_or_none()
            if not marker:
                return None

            p_res = await db.execute(select(Project).where(Project.id == marker.project_id))
            project = p_res.scalar_one_or_none()
            if not project:
                return None

            cfg = await _get_active_integration(db, str(project.org_id), str(project.id))
            if not cfg or not cfg.auto_create_issues or not cfg.github_repo:
                return None

            token = decrypt_secret(cfg.encrypted_token)
            if not token:
                return None

            result = await push_to_github(
                comments=[_marker_to_github_comment(marker)],
                project={"name": project.name, "target_url": project.url or ""},
                github_token=token,
                github_repo=cfg.github_repo,
            )
            logger.info(f"[GITHUB_ISSUE] Marker {marker_id} -> {cfg.github_repo}: {result}")
            return result
    except Exception as exc:
        logger.warning(f"[GITHUB_ISSUE] Auto-dispatch failed for marker {marker_id}: {exc}")
        return None


@router.post("/markers/{marker_id}/push")
async def push_single_marker_to_github(
    marker_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    m_res = await db.execute(select(Marker).where(Marker.id == marker_id))
    marker = m_res.scalar_one_or_none()
    if not marker:
        raise HTTPException(status_code=404, detail="Marker not found")

    p_res = await db.execute(select(Project).where(Project.id == marker.project_id))
    project = p_res.scalar_one_or_none()
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")

    org_id = await _resolve_org_id(str(current_user.id), db)
    if str(project.org_id) != org_id:
        raise HTTPException(status_code=403, detail="Forbidden")

    cfg = await _get_active_integration(db, org_id, str(project.id))
    if not cfg or not cfg.github_repo:
        raise HTTPException(status_code=400, detail="GitHub repository is not configured in Settings > Integrations.")

    token = decrypt_secret(cfg.encrypted_token)
    res = await push_to_github(
        comments=[_marker_to_github_comment(marker)],
        project={"name": project.name, "target_url": project.url or ""},
        github_token=token,
        github_repo=cfg.github_repo,
    )
    if res.get("created", 0) == 0:
        raise HTTPException(status_code=502, detail=f"GitHub issue creation failed: {res.get('errors')}")
    return res
