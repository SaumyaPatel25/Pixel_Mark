from fastapi import APIRouter, Depends, HTTPException, Query, Response, Request, BackgroundTasks
from fastapi.responses import StreamingResponse, JSONResponse
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import select, func
from dependencies import get_db
from models import Session, Project, PageVisit, Environment, ShareLink
from schemas import PageVisitOut
from utils.proxy_rewriter import rewrite_html
from utils.ssrf_guard import is_ssrf_safe, is_domain_allowed
import httpx
import urllib.parse
import uuid
import os
import hashlib
from typing import Optional, Tuple, Dict, Any, List
from datetime import datetime
from proxy.runtime_policy import check_third_party_policy, get_failure_fallback_response
from proxy.asset_resolver import resolve_asset_url, get_asset_failure_fallback
from proxy.proxy_rotator import proxy_pool, is_captcha_or_bot_gate
from proxy.tunnel_registry import is_tunnel_url, parse_tunnel_url, tunnel_registry

router = APIRouter(prefix="/proxy", tags=["proxy"])

import logging
logger = logging.getLogger("stage.proxy")

import time

# Shared connection-pooled AsyncClient for proxy requests
_shared_proxy_client: Optional[httpx.AsyncClient] = None

def get_proxy_http_client(request: Optional[Request] = None) -> httpx.AsyncClient:
    global _shared_proxy_client
    if request and hasattr(request, "app") and hasattr(request.app.state, "http_client"):
        return request.app.state.http_client
    if _shared_proxy_client is None or _shared_proxy_client.is_closed:
        limits = httpx.Limits(max_keepalive_connections=100, max_connections=300, keepalive_expiry=30.0)
        _shared_proxy_client = httpx.AsyncClient(
            limits=limits,
            verify=False,
            follow_redirects=True,
            timeout=httpx.Timeout(15.0, connect=5.0)
        )
    return _shared_proxy_client

_shared_asset_proxy_client: Optional[httpx.AsyncClient] = None

def get_asset_proxy_http_client() -> httpx.AsyncClient:
    global _shared_asset_proxy_client
    if _shared_asset_proxy_client is None or _shared_asset_proxy_client.is_closed:
        limits = httpx.Limits(max_keepalive_connections=100, max_connections=300, keepalive_expiry=30.0)
        _shared_asset_proxy_client = httpx.AsyncClient(
            limits=limits,
            verify=False,
            follow_redirects=False,
            timeout=httpx.Timeout(15.0, connect=5.0)
        )
    return _shared_asset_proxy_client


# Active IP sessions tracking with TTL pruning (2 hours)
# Format: { ip: (session_id, timestamp) }
ACTIVE_IP_SESSIONS = {}

def set_active_ip_session(client_host: str, session_id: str):
    if not client_host or not session_id:
        return
    now = time.time()
    ACTIVE_IP_SESSIONS[client_host] = (session_id, now)
    ACTIVE_IP_SESSIONS["__latest__"] = (session_id, now)
    if client_host in ("127.0.0.1", "::1", "localhost", "testclient"):
        for alias in ("127.0.0.1", "::1", "localhost", "testclient"):
            ACTIVE_IP_SESSIONS[alias] = (session_id, now)
    if len(ACTIVE_IP_SESSIONS) > 1000:
        cutoff = now - 7200
        stale = [ip for ip, val in ACTIVE_IP_SESSIONS.items() if isinstance(val, tuple) and val[1] < cutoff]
        for ip in stale:
            ACTIVE_IP_SESSIONS.pop(ip, None)

def get_active_ip_session(client_host: str) -> Optional[str]:
    if not client_host:
        return None
    val = ACTIVE_IP_SESSIONS.get(client_host)
    if not val:
        return None
    if isinstance(val, tuple):
        session_id, ts = val
        if time.time() - ts < 7200:
            return session_id
        else:
            ACTIVE_IP_SESSIONS.pop(client_host, None)
            return None
    return val

import asyncio

async def _single_http_call(client: httpx.AsyncClient, method: str, url: str, **kwargs) -> httpx.Response:
    if method == "POST":
        return await client.post(url, **kwargs)
    elif method == "OPTIONS":
        return await client.options(url, **kwargs)
    else:
        return await client.get(url, **kwargs)


async def fetch_task(client: httpx.AsyncClient, method: str, url: str, **kwargs) -> httpx.Response:
    """
    Executes an upstream HTTP fetch. When `ROTATING_PROXY_URLS` is configured in `proxy_pool`,
    rotates proxy IPs across requests and automatically retries once on a fresh proxy IP if
    an upstream returns 403/429 or a transport error (stopping cleanly on CAPTCHA gates).
    """
    if not proxy_pool.has_proxies:
        return await _single_http_call(client, method, url, **kwargs)

    follow_redirects = bool(getattr(client, "follow_redirects", True))
    tried: set = set()
    max_attempts = min(3, max(1, proxy_pool.pool_size))
    last_exc: Optional[Exception] = None
    last_resp: Optional[httpx.Response] = None

    for _ in range(max_attempts):
        proxy_url = proxy_pool.next_proxy(exclude=tried)
        if not proxy_url:
            break
        tried.add(proxy_url)
        rot_client = proxy_pool.get_httpx_client(proxy_url, follow_redirects=follow_redirects)
        try:
            resp = await _single_http_call(rot_client, method, url, **kwargs)
            last_resp = resp
            if resp.status_code in (403, 429):
                # Do not attempt to bypass explicit CAPTCHA/human-verification gates
                body_preview = ""
                try:
                    if "text/html" in (resp.headers.get("content-type") or "").lower():
                        body_preview = resp.text
                except Exception:
                    pass
                if is_captcha_or_bot_gate(resp.status_code, body_preview):
                    logger.warning(f"[PROXY_ROTATOR] CAPTCHA/verification gate detected on {url}; stopping cleanly.")
                    return resp
                proxy_pool.mark_failure(proxy_url, resp.status_code)
                continue
            proxy_pool.mark_success(proxy_url)
            return resp
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            last_exc = exc
            proxy_pool.mark_failure(proxy_url)

    if last_resp is not None:
        return last_resp
    if last_exc is not None:
        raise last_exc
    return await _single_http_call(client, method, url, **kwargs)


@router.get("/rotator/status")
async def get_proxy_rotator_status():
    """Returns health and rotation summary for configured rotating proxy IPs."""
    return proxy_pool.status_summary()

async def send_with_cancellation(client: httpx.AsyncClient, request: Request, method: str, url: str, **kwargs) -> httpx.Response:
    try:
        return await fetch_task(client, method, url, **kwargs)
    except asyncio.CancelledError:
        logger.info(f"[CLIENT_ABORT] Client disconnected during upstream fetch to {url}")
        raise HTTPException(status_code=499, detail="Client Closed Request")


# Async helper to record/upsert PageVisits cleanly
async def record_page_visit(
    db: AsyncSession,
    session_id: str,
    page_url: str,
    page_title: str = None,
    share_link_id: str = None,
    parent_page_id: str = None
) -> PageVisit:
    try:
        # Resolve parent_page_id URL to actual PageVisit ID if needed
        if parent_page_id and (parent_page_id.startswith("http://") or parent_page_id.startswith("https://")):
            parent_pv_res = await db.execute(
                select(PageVisit).where(
                    PageVisit.session_id == session_id,
                    PageVisit.page_url == parent_page_id
                ).order_by(PageVisit.visited_at.desc())
            )
            parent_pv = parent_pv_res.scalars().first()
            if parent_pv:
                parent_page_id = parent_pv.id
            else:
                parent_page_id = None

        # Check if a PageVisit for this session + page_url exists
        result = await db.execute(
            select(PageVisit).where(
                PageVisit.session_id == session_id,
                PageVisit.page_url == page_url
            ).order_by(PageVisit.visited_at.desc())
        )
        pv = result.scalars().first()
        
        if pv:
            pv.visit_count = (pv.visit_count or 0) + 1
            pv.last_visited_at = datetime.utcnow()
            if page_title:
                pv.page_title = page_title
        else:
            # Determine the page order
            order_res = await db.execute(
                select(func.count(PageVisit.id)).where(PageVisit.session_id == session_id)
            )
            count = order_res.scalar() or 0
            
            pv = PageVisit(
                id=str(uuid.uuid4()),
                session_id=session_id,
                page_url=page_url,
                page_title=page_title,
                share_link_id=share_link_id,
                parent_page_id=parent_page_id,
                page_order=count + 1,
                visit_count=1,
                first_visited_at=datetime.utcnow(),
                last_visited_at=datetime.utcnow()
            )
            db.add(pv)
            
        # Update session details
        sess_res = await db.execute(
            select(Session).where(Session.id == session_id)
        )
        sess = sess_res.scalar_one_or_none()
        if sess:
            sess.current_page_url = page_url
            sess.pages_visited = (sess.pages_visited or 0) + 1
            
        await db.commit()
        return pv
    except Exception as e:
        logger.error(f"[OBSERVABILITY] [PAGE_VISIT_RECORD_FAILURE] Failed to record page visit. session={session_id}, url={page_url}, error={str(e)}")
        raise e

async def background_record_page_visit(
    session_id: str,
    page_url: str,
    page_title: Optional[str] = None,
    share_link_id: Optional[str] = None,
    parent_page_id: Optional[str] = None
):
    """Executes page visit recording asynchronously off the critical user response path."""
    try:
        from database import AsyncSessionLocal
        async with AsyncSessionLocal() as db:
            await record_page_visit(db, session_id, page_url, page_title, share_link_id, parent_page_id)
    except Exception as e:
        logger.warning(f"[BACKGROUND_PAGE_VISIT] Failed to record visit in background: {e}")


# In-memory session base URL cache (session_id -> (base_url, project_id, session_obj, timestamp))
_SESSION_BASE_URL_CACHE: Dict[str, tuple[str, str, Session, float]] = {}
_SESSION_BASE_URL_CACHE_TTL = 60.0  # 60 seconds

def invalidate_session_base_url_cache(session_id: Optional[str] = None):
    global _SESSION_BASE_URL_CACHE
    if session_id:
        _SESSION_BASE_URL_CACHE.pop(session_id, None)
    else:
        _SESSION_BASE_URL_CACHE.clear()

async def resolve_session_base_url(session_id: str, db: AsyncSession) -> tuple[str, str, Session]:
    """
    Given a session_id, queries session and project details and returns (base_url, project_id, session).
    Uses single joined query and in-memory TTL caching to eliminate repeated DB queries on assets.
    """
    now = time.time()
    cached = _SESSION_BASE_URL_CACHE.get(session_id)
    if cached is not None:
        base_url, proj_id, session_obj, ts = cached
        if now - ts < _SESSION_BASE_URL_CACHE_TTL:
            return base_url, proj_id, session_obj

    # 1. Single JOIN query between Session and Project
    stmt = (
        select(Session, Project)
        .join(Project, Session.project_id == Project.id)
        .where(Session.id == session_id)
    )
    result = await db.execute(stmt)
    row = result.first()
    if not row:
        # Check if session exists at all
        sess_check = await db.execute(select(Session).where(Session.id == session_id))
        session = sess_check.scalar_one_or_none()
        if not session:
            raise HTTPException(status_code=404, detail="Session not found")
        raise HTTPException(status_code=404, detail="Project not found")

    session, project = row

    env_result = await db.execute(select(Environment).where(Environment.project_id == project.id))
    envs = env_result.scalars().all()
    
    base_url = None
    if envs:
        base_url = envs[0].base_url
        for env in envs:
            if env.name.lower() in ("prod", "production"):
                base_url = env.base_url
                break
                
    if not base_url:
        base_url = project.url
        
    if not base_url:
        raise HTTPException(status_code=400, detail="No base URL configured for the project.")

    _SESSION_BASE_URL_CACHE[session_id] = (base_url, project.id, session, now)
    return base_url, project.id, session

async def resolve_session_base_url_cached(session_id: str, db: AsyncSession) -> tuple[str, str, Session]:
    return await resolve_session_base_url(session_id, db)


async def validate_public_access(session_id: str, share_token: str, db: AsyncSession) -> ShareLink:
    """
    Validates a public reviewer session token.
    """
    if not share_token:
        raise HTTPException(status_code=401, detail="Public access token is required")
        
    result = await db.execute(
        select(ShareLink).where(
            ShareLink.token == share_token,
            ShareLink.session_id == session_id
        )
    )
    link = result.scalar_one_or_none()
    if not link:
        raise HTTPException(status_code=404, detail="Share link not found")
    if not link.is_active:
        raise HTTPException(status_code=403, detail="Share link has been deactivated")
    if link.expires_at:
        from datetime import timezone
        tz = link.expires_at.tzinfo
        now = datetime.now(tz) if tz else datetime.utcnow()
        if link.expires_at < now:
            raise HTTPException(status_code=410, detail="Share link has expired")
        
    return link


BINARY_3D_EXTENSIONS = {
    ".glb", ".gltf", ".fbx", ".bin", ".wasm", ".hdr", ".exr",
    ".ktx2", ".basis", ".obj", ".mtl", ".usdz", ".ply", ".splat", ".drc",
    ".wgsl", ".glsl", ".vert", ".frag", ".dds", ".woff2", ".woff", ".ttf", ".otf"
}

MIME_TYPE_MAP = {
    # 3D models
    '.glb': 'model/gltf-binary',
    '.gltf': 'model/gltf+json',
    '.obj': 'model/obj',
    '.mtl': 'model/mtl',
    '.fbx': 'model/fbx',
    '.usdz': 'model/vnd.usdz+zip',
    '.ply': 'application/x-ply',
    '.splat': 'application/octet-stream',
    '.drc': 'application/octet-stream',
    '.bin': 'application/octet-stream',
    
    # Textures
    '.ktx2': 'image/ktx2',
    '.basis': 'application/octet-stream',
    '.exr': 'image/x-exr',
    '.hdr': 'image/vnd.radiance',
    '.dds': 'image/vnd-ms.dds',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.svg': 'image/svg+xml',
    '.avif': 'image/avif',
    
    # Shaders
    '.wgsl': 'text/wgsl',
    '.glsl': 'text/plain',
    '.vert': 'text/plain',
    '.frag': 'text/plain',
    
    # WASM
    '.wasm': 'application/wasm',
    
    # Fonts (common in 3D sites)
    '.woff2': 'font/woff2',
    '.woff': 'font/woff',
    '.ttf': 'font/ttf',
    '.otf': 'font/otf',
    '.eot': 'application/vnd.ms-fontobject',
}

def get_mime_type(url: str, default: str = "application/octet-stream") -> str:
    parsed = urllib.parse.urlparse(url)
    ext = os.path.splitext(parsed.path)[1].lower()
    return MIME_TYPE_MAP.get(ext, default)

def is_binary_3d_url(url: str) -> bool:
    path = urllib.parse.urlparse(url).path.lower()
    return any(path.endswith(ext) for ext in BINARY_3D_EXTENSIONS)

def guess_binary_content_type(url: str, default_content_type: str = "application/octet-stream") -> str:
    return get_mime_type(url, default_content_type)


async def stream_binary_asset(
    client: httpx.AsyncClient,
    request: Request,
    target_url: str,
    session_id: str,
) -> Response:
    """
    Streams large 3D binary assets without buffering full payload in memory.
    Preserves Range, Accept-Ranges, ETag, Last-Modified, and Content-Range.
    """
    incoming_range = request.headers.get("range")
    headers = {
        "User-Agent": request.headers.get("user-agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"),
        "Accept-Language": request.headers.get("accept-language", "en-US,en;q=0.9"),
        "X-STAGE-Session": session_id,
    }
    if incoming_range:
        headers["Range"] = incoming_range

    referer = request.headers.get("referer", "")
    if referer:
        parsed_referer = urllib.parse.urlparse(referer)
        if "proxy/session" in parsed_referer.path:
            query_params = urllib.parse.parse_qs(parsed_referer.query)
            if 'url' in query_params:
                headers["Referer"] = query_params['url'][0]
            else:
                parsed_target = urllib.parse.urlparse(target_url)
                headers["Referer"] = f"{parsed_target.scheme}://{parsed_target.netloc}/"
        else:
            headers["Referer"] = referer

    try:
        req = client.build_request("GET", target_url, headers=headers)
        upstream = await client.send(req, stream=True, follow_redirects=True)
    except httpx.ConnectTimeout:
        return prepare_proxy_response(Response(
            content=b'{"error": "TIMEOUT"}',
            status_code=504,
            media_type="application/json",
            headers={"X-STAGE-Asset-Error": "TIMEOUT"}
        ), request)
    except httpx.ConnectError as e:
        return prepare_proxy_response(Response(
            content=f'{{"error": "CONNECTION_FAILED", "reason": "{str(e)}"}}\''.encode('utf-8'),
            status_code=502,
            media_type="application/json",
            headers={"X-STAGE-Asset-Error": "CONNECTION_FAILED"}
        ), request)
    except Exception as e:
        return prepare_proxy_response(Response(
            content=f'{{"error": "UPSTREAM_FAILED", "reason": "{str(e)}"}}\''.encode('utf-8'),
            status_code=502,
            media_type="application/json",
            headers={"X-STAGE-Asset-Error": "UPSTREAM_FAILED"}
        ), request)

    if upstream.status_code == 404:
        await upstream.aclose()
        return prepare_proxy_response(Response(
            content=b'{"error": "UPSTREAM_NOT_FOUND"}',
            status_code=404,
            media_type="application/json",
            headers={"X-STAGE-Asset-Error": "UPSTREAM_NOT_FOUND"}
        ), request)
    elif upstream.status_code >= 500:
        await upstream.aclose()
        return prepare_proxy_response(Response(
            content=f'{{"error": "UPSTREAM_FAILED", "status": {upstream.status_code}}}\''.encode('utf-8'),
            status_code=502,
            media_type="application/json",
            headers={"X-STAGE-Asset-Error": "UPSTREAM_FAILED"}
        ), request)
    elif upstream.status_code >= 400:
        await upstream.aclose()
        return prepare_proxy_response(Response(
            content=f'{{"error": "UPSTREAM_ERROR", "status": {upstream.status_code}}}\''.encode('utf-8'),
            status_code=upstream.status_code,
            media_type="application/json",
            headers={"X-STAGE-Asset-Error": f"upstream-{upstream.status_code}"}
        ), request)

    content_type = get_mime_type(
        target_url,
        upstream.headers.get("content-type", "application/octet-stream")
    )
    
    response_headers = {
        "Content-Type": content_type,
        "Accept-Ranges": upstream.headers.get("accept-ranges", "bytes"),
        "Cache-Control": "public, max-age=31536000",
    }
    for header in ("etag", "last-modified", "content-range", "content-length"):
        if header in upstream.headers:
            response_headers[header] = upstream.headers[header]

    async def body():
        try:
            async for chunk in upstream.aiter_bytes(1024 * 1024):
                yield chunk
        finally:
            await upstream.aclose()
            await client.aclose()

    stream_resp = StreamingResponse(
        body(),
        status_code=upstream.status_code,
        media_type=content_type,
        headers=response_headers,
    )
    stream_resp.headers["X-STAGE-Cache"] = "STREAM"
    return prepare_proxy_response(stream_resp, request)



def prepare_proxy_response(response: Response, request: Request = None) -> Response:
    HEADERS_TO_STRIP = [
        "x-frame-options",
        "content-security-policy",
        "content-security-policy-report-only",
        "permissions-policy",
        "access-control-allow-origin",
        "access-control-allow-methods",
        "access-control-allow-headers",
        "access-control-allow-credentials",
        "access-control-expose-headers",
    ]

    for header in HEADERS_TO_STRIP:
        for k in list(response.headers.keys()):
            if k.lower() == header:
                del response.headers[k]

    if request:
        origin = request.headers.get("origin")
        if origin:
            response.headers["Access-Control-Allow-Origin"] = origin
            response.headers["Access-Control-Allow-Credentials"] = "true"
        else:
            response.headers["Access-Control-Allow-Origin"] = "*"
    else:
        response.headers["Access-Control-Allow-Origin"] = "*"

    response.headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS, PUT, PATCH, DELETE"
    response.headers["Access-Control-Allow-Headers"] = "*"
    return response


def set_cache_headers(response: Response, path: str, query: str = ""):
    if path.startswith("/_next/static/"):
        response.headers["Cache-Control"] = "public, max-age=31536000, immutable"
    elif "_rsc=" in query or path.endswith(".json"):
        response.headers["Cache-Control"] = "private, no-cache, must-revalidate"
    else:
        response.headers["Cache-Control"] = "private, no-cache, must-revalidate"


async def proxy_rsc_request(request: Request, target_url: str) -> Response:
    headers_to_pass = {
        k: v for k, v in request.headers.items()
        if k.lower().startswith("next-") or k.lower() == "rsc"
    }
    client = get_proxy_http_client(request)
    req = client.build_request(
        request.method, target_url, headers=headers_to_pass
    )
    response = await client.send(req, stream=True)
    
    if "text/x-component" in response.headers.get("content-type", ""):
        async def gen():
            try:
                async for chunk in response.aiter_bytes():
                    yield chunk
            finally:
                await response.aclose()
                
        resp_headers = dict(response.headers)
        resp_headers.pop("content-encoding", None)
        resp_headers.pop("content-length", None)
        resp_headers["Cache-Control"] = "private, no-cache, must-revalidate"
        
        rsc_response = StreamingResponse(
            gen(),
            status_code=response.status_code,
            media_type="text/x-component",
            headers=resp_headers
        )
        return prepare_proxy_response(rsc_response)
    else:
        try:
            content = await response.aread()
            resp_headers = dict(response.headers)
            resp_headers.pop("content-encoding", None)
            resp_headers.pop("content-length", None)
            
            # Apply Cache-Control header policy (Prompt 12)
            path = urllib.parse.urlparse(target_url).path
            set_cache_headers(Response(content=content), path, urllib.parse.urlparse(target_url).query)
            
            FAResp = Response(
                content=content,
                status_code=response.status_code,
                headers=resp_headers,
                media_type=response.headers.get("content-type")
            )
            set_cache_headers(FAResp, path, urllib.parse.urlparse(target_url).query)
            return prepare_proxy_response(FAResp)
        finally:
            await response.aclose()


async def dispatch_tunnel_http(
    target_url: str,
    base_url: str,
    session_id: str,
    request: Request,
    db: AsyncSession,
    share_link_id: Optional[str] = None,
    record_visit: bool = False,
) -> Response:
    """Routes a `tunnel://stg_tun_xxx/...` request through the active WS tunnel or offline Tier 1/2 fallback."""
    tunnel_id, path = parse_tunnel_url(target_url)
    rec = await tunnel_registry.get_valid_record(db, tunnel_id)
    if not rec:
        expired_html = (
            "<!doctype html><html><body style='margin:0;min-height:100vh;display:flex;align-items:center;"
            "justify-content:center;background:#111115;color:#f4f4f5;font-family:system-ui,sans-serif;'>"
            "<div style='padding:24px 28px;border-radius:14px;background:#16161b;border:1px solid rgba(255,255,255,0.08);"
            "text-align:center;max-width:400px;'><h3 style='margin:0 0 8px;'>Tunnel Expired or Revoked</h3>"
            "<p style='margin:0;font-size:13px;color:#a1a1aa;'>This temporary local preview link has expired or was revoked by the developer.</p>"
            "</div></body></html>"
        ).encode("utf-8")
        return prepare_proxy_response(Response(content=expired_html, media_type="text/html", status_code=410))

    # Short-circuit noisy dev HMR endpoints so they never saturate the tunnel
    if any(hmr in path for hmr in ("/_next/webpack-hmr", "/__vite_ping", "/__webpack_hmr")):
        return prepare_proxy_response(Response(content=b"", status_code=204))

    if request.method == "GET" and not path.endswith((".html", "/")):
        cached_content, cached_type = get_cached_asset(target_url)
        if cached_content is not None:
            resp_cached = Response(content=cached_content, media_type=cached_type)
            set_cache_headers(resp_cached, urllib.parse.urlparse(target_url).path, request.url.query)
            resp_cached.headers["X-STAGE-Cache"] = "HIT"
            return prepare_proxy_response(resp_cached, request)

    req_body = b""
    if request.method in ("POST", "PUT", "PATCH"):
        req_body = await request.body()

    status_code, resp_headers, resp_body, source_mode = await tunnel_registry.forward_request(
        tunnel_id=tunnel_id,
        method=request.method,
        path=path,
        headers=dict(request.headers),
        body=req_body,
    )
    content_type = resp_headers.get("content-type", "application/octet-stream")
    content_type = guess_binary_content_type(target_url, content_type)

    if "text/html" in content_type.lower():
        if record_visit:
            await record_page_visit(db=db, session_id=session_id, page_url=target_url, share_link_id=share_link_id)
        proto = request.headers.get("x-forwarded-proto", "http")
        api_base = os.getenv("API_BASE", "") or str(request.base_url)
        if proto == "https" and api_base.startswith("http://"):
            api_base = "https://" + api_base[7:]
        html_str = resp_body.decode("utf-8", errors="replace")
        if source_mode == "offline-snapshot":
            banner = (
                "<div id='stage-offline-banner' style='position:fixed;bottom:14px;right:14px;z-index:2147483640;"
                "padding:6px 12px;border-radius:999px;background:rgba(17,17,21,0.92);color:#e4e4e7;"
                "border:1px solid rgba(255,255,255,0.12);font:500 11px/1.4 system-ui,sans-serif;"
                "box-shadow:0 8px 24px rgba(0,0,0,0.4);'>Offline snapshot (developer PC asleep)</div>"
            )
            html_str = html_str.replace("</body>", f"{banner}</body>") if "</body>" in html_str else f"{html_str}{banner}"
        rewritten = rewrite_html(
            html_str,
            session_id,
            target_url,
            base_url,
            api_base,
            conservative_render_mode=True,
            snapshot_mode=(source_mode != "live-tunnel"),
        )
        out_resp = Response(content=rewritten.encode("utf-8"), media_type="text/html", status_code=status_code)
        out_resp.headers["X-STAGE-Tunnel-Mode"] = source_mode
        return prepare_proxy_response(out_resp, request)

    if status_code < 400 and request.method == "GET":
        save_cached_asset(target_url, resp_body, content_type)

    out_resp = Response(content=resp_body, media_type=content_type, status_code=status_code)
    out_resp.headers["X-STAGE-Tunnel-Mode"] = source_mode
    set_cache_headers(out_resp, urllib.parse.urlparse(target_url).path, request.url.query)
    return prepare_proxy_response(out_resp, request)


@router.get("/session/{session_id}")
async def proxy_initial(
    session_id: str,
    request: Request,
    background_tasks: BackgroundTasks,
    share_token: str = Query(None),
    snapshot_mode: bool = Query(False),
    db: AsyncSession = Depends(get_db)
):
    from utils.guardrails import check_navigation_loop
    check_navigation_loop(request)
    
    try:
        uuid.UUID(session_id)
    except ValueError:
        raise HTTPException(status_code=422, detail="Invalid UUID format")
        
    client_host = request.client.host if request.client else "unknown"
    set_active_ip_session(client_host, session_id)
        
    base_url, project_id, session = await resolve_session_base_url(session_id, db)
    
    share_link_id = None
    if share_token:
        link = await validate_public_access(session_id, share_token, db)
        share_link_id = link.id
        
    if is_tunnel_url(base_url):
        return await dispatch_tunnel_http(
            target_url=base_url,
            base_url=base_url,
            session_id=session_id,
            request=request,
            db=db,
            share_link_id=share_link_id,
            record_visit=True,
        )

    if not is_ssrf_safe(base_url):
        raise HTTPException(status_code=403, detail="SSRF target blocked: Loopback or private IP ranges are restricted.")

    # Check if request is Next.js React Server Component (RSC) streaming request
    is_rsc_request = "rsc" in request.headers or any(k.lower().startswith("next-") for k in request.headers.keys())
    if is_rsc_request:
        return await proxy_rsc_request(request, base_url)

    try:
        headers = {
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7",
            "Accept-Language": "en-US,en;q=0.9",
            "Sec-Fetch-Dest": "document",
            "Sec-Fetch-Mode": "navigate",
            "Sec-Fetch-Site": "none",
            "Sec-Fetch-User": "?1",
            "Upgrade-Insecure-Requests": "1",
            "Connection": "keep-alive"
        }
        client = get_proxy_http_client(request)
        resp = await send_with_cancellation(client, request, "GET", base_url, headers=headers)
        
        html_text = None
        status_code = resp.status_code
        content_type = resp.headers.get("content-type", "text/html")

        if resp.status_code in (403, 503) or (resp.status_code >= 400 and "text/html" in content_type):
            logger.warning(f"[PROXY_INITIAL] HTTP fetch received status {resp.status_code} for {base_url}. Attempting Playwright fallback...")
            from proxy.playwright_fetcher import fetch_with_playwright_fallback
            pw_html, pw_status, pw_type = await fetch_with_playwright_fallback(base_url)
            if pw_html:
                html_text = pw_html
                status_code = pw_status or 200
                content_type = pw_type or "text/html"
                logger.info(f"[PROXY_INITIAL] Playwright fallback succeeded for {base_url} (status: {status_code})")

        if html_text is None and resp.status_code >= 400:
            return prepare_proxy_response(Response(
                content=f"<html><body style='font-family:sans-serif;background:#0d0d14;color:#fff;padding:40px;text-align:center;'><h2>Service Unavailable</h2><p>Target site {base_url} returned status code {resp.status_code}.</p></body></html>",
                media_type="text/html",
                status_code=503
            ))
            
        if html_text is None:
            html_text = resp.text
        
        if "text/html" in content_type:
            # Upsert PageVisit asynchronously in background
            background_tasks.add_task(
                background_record_page_visit,
                session_id=session_id,
                page_url=base_url,
                page_title=None,
                share_link_id=share_link_id
            )
            
            proto = request.headers.get("x-forwarded-proto", "http")
            api_base = os.getenv("API_BASE", "") or str(request.base_url)
            if proto == "https" and api_base.startswith("http://"):
                api_base = "https://" + api_base[7:]
            
            is_next_site = "_next/static" in html_text or "__NEXT_DATA__" in html_text
            if is_next_site and not session.conservative_render_mode:
                session.conservative_render_mode = True
                db.add(session)
                await db.commit()
                invalidate_session_base_url_cache(session_id)
                logger.info(f"[PROXY_REWRITE] Next.js detected via signature in proxy_initial. Flipping conservative_render_mode=True for session={session_id}")
            
            rewritten_html = rewrite_html(
                html=html_text, 
                session_id=session_id, 
                page_url=base_url, 
                base_url=base_url, 
                api_base=api_base,
                conservative_render_mode=session.conservative_render_mode,
                snapshot_mode=snapshot_mode
            )
            
            response = Response(content=rewritten_html.encode("utf-8"), media_type="text/html")
            response.headers["X-STAGE-Session"] = session_id
            response.headers["X-STAGE-Page"] = base_url
            
            response.set_cookie(
                "stagesessionid", 
                session_id, 
                path="/", 
                httponly=True, 
                max_age=86400,
                samesite="none",
                secure=True
            )
            
            # Apply Cache-Control header policy (Prompt 12)
            set_cache_headers(response, urllib.parse.urlparse(base_url).path, request.url.query)
            return prepare_proxy_response(response)
        else:
            response = Response(content=resp.content, media_type=content_type)
            set_cache_headers(response, urllib.parse.urlparse(base_url).path, request.url.query)
            return prepare_proxy_response(response)
            
    except Exception as e:
        return prepare_proxy_response(Response(
            content=f"<html><body style='font-family:sans-serif;background:#0d0d14;color:#fff;padding:40px;text-align:center;'><h2>Service Unavailable</h2><p>Target site {base_url} is unreachable.</p><p style='color:gray;'>{str(e)}</p></body></html>",
            media_type="text/html",
            status_code=503
        ))


@router.get("/session/{session_id}/page")
async def proxy_page(
    session_id: str,
    request: Request,
    background_tasks: BackgroundTasks,
    url: Optional[str] = Query(None),
    parent_page_id: str = Query(None),
    share_token: str = Query(None),
    snapshot_mode: bool = Query(False),
    db: AsyncSession = Depends(get_db)
):
    # ── Phase 5: Explicit 400 for missing url ────────────────────────────────
    # FastAPI would return 422 for a missing required param; we return 400 with
    # a diagnostic message that makes the broken frontend call obvious in logs.
    if not url or not url.strip():
        logger.error(
            f"[PROXY_PAGE] Missing required 'url' query parameter. "
            f"session_id={session_id} path={request.url.path} "
            f"client={request.client.host if request.client else 'unknown'}"
        )
        raise HTTPException(
            status_code=400,
            detail=(
                "Missing required 'url' query parameter. "
                "The proxy page route requires a non-empty target URL: "
                f"/proxy/session/{session_id}/page?url=https%3A%2F%2Fexample.com"
            )
        )
    from utils.guardrails import check_navigation_loop
    check_navigation_loop(request)

    try:
        uuid.UUID(session_id)
    except ValueError:
        raise HTTPException(status_code=422, detail="Invalid UUID format")
        
    client_host = request.client.host if request.client else "unknown"
    set_active_ip_session(client_host, session_id)
        
    base_url, project_id, session = await resolve_session_base_url(session_id, db)
    
    share_link_id = None
    if share_token:
        link = await validate_public_access(session_id, share_token, db)
        share_link_id = link.id
 
    t_req_start = time.perf_counter()

    if is_tunnel_url(url):
        if not is_domain_allowed(url, base_url):
            raise HTTPException(status_code=403, detail="Navigation blocked: Exiting session allowed domain boundary.")
        return await dispatch_tunnel_http(
            target_url=url,
            base_url=base_url,
            session_id=session_id,
            request=request,
            db=db,
            share_link_id=share_link_id,
            record_visit=True,
        )

    # Enforce domain scoping and SSRF safety
    t_ssrf_start = time.perf_counter()
    if not is_ssrf_safe(url):
        raise HTTPException(status_code=403, detail="SSRF target blocked: Loopback or private IP ranges are restricted.")
    if not is_domain_allowed(url, base_url):
        raise HTTPException(status_code=403, detail="Navigation blocked: Exiting session allowed domain boundary.")
    t_ssrf_ms = (time.perf_counter() - t_ssrf_start) * 1000

    # Check if request is Next.js React Server Component (RSC) streaming request
    is_rsc_request = "rsc" in request.headers or any(k.lower().startswith("next-") for k in request.headers.keys())
    if is_rsc_request:
        return await proxy_rsc_request(request, url)

    try:
        headers = {
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7",
            "Accept-Language": "en-US,en;q=0.9",
            "Sec-Fetch-Dest": "document",
            "Sec-Fetch-Mode": "navigate",
            "Sec-Fetch-Site": "none",
            "Sec-Fetch-User": "?1",
            "Upgrade-Insecure-Requests": "1",
            "Connection": "keep-alive"
        }
        t_fetch_start = time.perf_counter()
        client = get_proxy_http_client(request)
        resp = await send_with_cancellation(client, request, "GET", url, headers=headers)
        t_fetch_ms = (time.perf_counter() - t_fetch_start) * 1000
        
        html_text = None
        status_code = resp.status_code
        content_type = resp.headers.get("content-type", "text/html")

        if resp.status_code in (403, 503) or (resp.status_code >= 400 and "text/html" in content_type):
            logger.warning(f"[PROXY_PAGE] HTTP fetch received status {resp.status_code} for {url}. Attempting Playwright fallback...")
            from proxy.playwright_fetcher import fetch_with_playwright_fallback
            pw_html, pw_status, pw_type = await fetch_with_playwright_fallback(url)
            if pw_html:
                html_text = pw_html
                status_code = pw_status or 200
                content_type = pw_type or "text/html"
                logger.info(f"[PROXY_PAGE] Playwright fallback succeeded for {url} (status: {status_code})")

        if html_text is None and resp.status_code >= 400:
            return prepare_proxy_response(Response(
                content=f"<html><body style='font-family:sans-serif;background:#0d0d14;color:#fff;padding:40px;text-align:center;'><h2>Service Unavailable</h2><p>Target page {url} returned status code {resp.status_code}.</p></body></html>",
                media_type="text/html",
                status_code=503
            ))
            
        if html_text is None:
            html_text = resp.text
        
        if "text/html" in content_type:
            # Upsert PageVisit asynchronously in background
            background_tasks.add_task(
                background_record_page_visit,
                session_id=session_id,
                page_url=url,
                page_title=None,
                share_link_id=share_link_id,
                parent_page_id=parent_page_id
            )
            
            proto = request.headers.get("x-forwarded-proto", "http")
            api_base = os.getenv("API_BASE", "") or str(request.base_url)
            if proto == "https" and api_base.startswith("http://"):
                api_base = "https://" + api_base[7:]
            
            is_next_site = "_next/static" in html_text or "__NEXT_DATA__" in html_text
            if is_next_site and not session.conservative_render_mode:
                session.conservative_render_mode = True
                db.add(session)
                await db.commit()
                invalidate_session_base_url_cache(session_id)
                logger.info(f"[PROXY_REWRITE] Next.js detected via signature in proxy_page. Flipping conservative_render_mode=True for session={session_id}")
            
            t_rewrite_start = time.perf_counter()
            rewritten_html = rewrite_html(
                html=html_text, 
                session_id=session_id, 
                page_url=url, 
                base_url=base_url, 
                api_base=api_base,
                conservative_render_mode=session.conservative_render_mode,
                snapshot_mode=snapshot_mode
            )
            t_rewrite_ms = (time.perf_counter() - t_rewrite_start) * 1000
            t_total_ms = (time.perf_counter() - t_req_start) * 1000
            
            parsed_host = urllib.parse.urlparse(url).netloc
            logger.info(
                f"[PROXY_TIMING] session={session_id} host={parsed_host} "
                f"ssrf_ms={t_ssrf_ms:.2f} fetch_ms={t_fetch_ms:.2f} rewrite_ms={t_rewrite_ms:.2f} "
                f"total_ms={t_total_ms:.2f} status={resp.status_code} "
                f"bytes_before={len(resp.content)} bytes_after={len(rewritten_html.encode('utf-8'))}"
            )
            
            response = Response(content=rewritten_html.encode("utf-8"), media_type="text/html")
            response.headers["X-STAGE-Session"] = session_id
            response.headers["X-STAGE-Page"] = url
            response.headers["Cache-Control"] = "no-cache, no-store, must-revalidate"
            
            response.set_cookie(
                "stagesessionid", 
                session_id, 
                path="/", 
                httponly=True, 
                max_age=86400,
                samesite="none",
                secure=True
            )
            
            # Apply Cache-Control header policy (Prompt 12)
            set_cache_headers(response, urllib.parse.urlparse(url).path, request.url.query)
            return prepare_proxy_response(response)
        else:
            response = Response(content=resp.content, media_type=content_type)
            set_cache_headers(response, urllib.parse.urlparse(url).path, request.url.query)
            return prepare_proxy_response(response)
            
    except Exception as e:
        from services.cache import SYSTEM_METRICS
        SYSTEM_METRICS["fallback_to_screenshot"] += 1
        return prepare_proxy_response(Response(
            content=f"<html><body style='font-family:sans-serif;background:#0d0d14;color:#fff;padding:40px;text-align:center;'><h2>Service Unavailable</h2><p>Target page {url} is unreachable.</p><p style='color:gray;'>{str(e)}</p></body></html>",
            media_type="text/html",
            status_code=503
        ))


CACHE_DIR = os.path.join(os.path.dirname(os.path.dirname(__file__)), "cache")
os.makedirs(CACHE_DIR, exist_ok=True)


def get_cached_asset(url: str) -> tuple[bytes, str]:
    url_hash = hashlib.sha256(url.encode('utf-8')).hexdigest()
    cache_path = os.path.join(CACHE_DIR, url_hash)
    meta_path = cache_path + ".meta"
    if os.path.exists(cache_path) and os.path.exists(meta_path):
        try:
            with open(meta_path, "r", encoding="utf-8") as f:
                content_type = f.read().strip()
            with open(cache_path, "rb") as f:
                content = f.read()
            return content, content_type
        except Exception:
            pass
    return None, None


MAX_CACHE_BYTES = 500 * 1024 * 1024  # 500 MB max cache limit
_last_prune_time = 0.0

def prune_disk_cache_if_needed():
    global _last_prune_time
    now = time.time()
    # Run cache prune scan at most once every 10 minutes (600s) to prevent blocking event loop with thousands of os.stat calls
    if now - _last_prune_time < 600.0:
        return
    _last_prune_time = now
    try:
        files = [os.path.join(CACHE_DIR, f) for f in os.listdir(CACHE_DIR)]
        total_bytes = sum(os.path.getsize(f) for f in files if os.path.isfile(f))
        if total_bytes > MAX_CACHE_BYTES:
            file_stats = [(f, os.path.getmtime(f), os.path.getsize(f)) for f in files if os.path.isfile(f)]
            file_stats.sort(key=lambda x: x[1])
            bytes_to_delete = total_bytes - int(MAX_CACHE_BYTES * 0.7)
            deleted_bytes = 0
            for fpath, _, fsize in file_stats:
                if deleted_bytes >= bytes_to_delete:
                    break
                try:
                    os.remove(fpath)
                    deleted_bytes += fsize
                except Exception:
                    pass
    except Exception as e:
        logger.warning(f"[PROXY CACHE PRUNE] Failed to prune cache: {e}")

def save_cached_asset(url: str, content: bytes, content_type: str):
    cachable_types = ("image/", "font/", "application/javascript", "text/css", "application/wasm", "model/gltf", "model/fbx", "model/obj", "model/vnd.usdz", "application/octet-stream", "image/vnd.radiance", "image/x-exr", "image/ktx2", "image/basis")
    cachable_exts = (".js", ".mjs", ".cjs", ".css", ".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg", ".ico", ".avif", ".woff", ".woff2", ".ttf", ".eot", ".otf", ".glb", ".gltf", ".fbx", ".obj", ".mtl", ".usdz", ".ply", ".splat", ".ktx2", ".basis", ".drc", ".bin", ".wasm", ".hdr", ".exr")
    
    parsed = urllib.parse.urlparse(url)
    ext = os.path.splitext(parsed.path)[1].lower()
    
    should_cache = any(content_type.startswith(t) for t in cachable_types) or (ext in cachable_exts)
    if not should_cache:
        return
        
    prune_disk_cache_if_needed()
    url_hash = hashlib.sha256(url.encode('utf-8')).hexdigest()
    cache_path = os.path.join(CACHE_DIR, url_hash)
    meta_path = cache_path + ".meta"
    try:
        with open(cache_path, "wb") as f:
            f.write(content)
        with open(meta_path, "w", encoding="utf-8") as f:
            f.write(content_type)
    except Exception:
        pass

async def handle_proxy_asset_request(
    session_id: str,
    url: str,
    request: Request,
    db: AsyncSession
):
    base_url, _, session = await resolve_session_base_url(session_id, db)
    
    # Store target origin from base_url
    parsed_base = urllib.parse.urlparse(base_url)
    target_origin = f"{parsed_base.scheme}://{parsed_base.netloc}"
    
    # 1. Resolve relative URLs using asset_resolver
    url, resolution_strategy = resolve_asset_url(url, target_origin)
    parsed_target = urllib.parse.urlparse(url)
    is_third_party = parsed_target.netloc != parsed_base.netloc
    
    # Log incoming request details with structured format
    logger.info(f"[ASSET RESOLVER] [REQUEST] Incoming asset request: session_id={session_id}, original_path={request.url.path}, method={request.method}")

    # Guardrail: Circuit Breaker for failing asset routes
    from utils.guardrails import check_circuit_breaker, record_domain_failure, record_domain_success, CircuitBreakerTripped
    try:
        check_circuit_breaker(url)
    except CircuitBreakerTripped as cbt:
        logger.warning(f"[CIRCUIT_BREAKER] [TRIPPED] Short-circuiting request to {url} immediately.")
        return prepare_proxy_response(Response(content=b"", status_code=204))

    # 2. Check third-party policy
    is_handled, policy_response = check_third_party_policy(url)
    if is_handled:
        logger.info(f"[ASSET RESOLVER] [DECISION] URL={url}, Strategy=third-party-policy (BLOCKED), Status=200")
        return prepare_proxy_response(policy_response)

    if is_tunnel_url(url) and not is_third_party:
        return await dispatch_tunnel_http(
            target_url=url,
            base_url=base_url,
            session_id=session_id,
            request=request,
            db=db,
            record_visit=False,
        )

    if not is_ssrf_safe(url):
        logger.warning(f"[ASSET RESOLVER] [DECISION] SSRF target blocked: {url}. Strategy=blocked, Status=403")
        if is_binary_3d_url(url):
            return prepare_proxy_response(Response(
                content=b"SSRF target blocked",
                status_code=403,
                media_type="text/plain",
                headers={"X-STAGE-Asset-Error": "ssrf-blocked"}
            ), request)
        if is_third_party:
            return prepare_proxy_response(Response(content=b"", status_code=204))
        raise HTTPException(status_code=403, detail="SSRF target blocked")
        
    if not is_domain_allowed(url, base_url, is_asset=True):
        logger.warning(f"[ASSET RESOLVER] [DECISION] Asset domain scoping block: {url}. Strategy=blocked, Status=mocked")
        if is_binary_3d_url(url):
            return prepare_proxy_response(Response(
                content=b"Asset domain blocked",
                status_code=403,
                media_type="text/plain",
                headers={"X-STAGE-Asset-Error": "domain-blocked"}
            ), request)
        if ".js" in url or "javascript" in url:
            return prepare_proxy_response(Response(
                content=f'console.warn("STAGE Warning: Script asset blocked by domain scoping: {url}");'.encode("utf-8"),
                media_type="application/javascript"
            ))
            
        # Images: return a 1x1 transparent PNG instead of empty JSON/octet-stream
        IMAGE_EXTS = (".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".avif", ".ico")
        if any(url.lower().split("?")[0].endswith(ext) for ext in IMAGE_EXTS) or "image" in url.lower():
            TRANSPARENT_PNG = bytes.fromhex(
                "89504e470d0a1a0a0000000d494844520000000100000001080600000" +
                "01f15c4890000000a49444154789c6360000002000100" +
                "5cceff690000000049454e44ae426082"
            )
            return prepare_proxy_response(Response(content=TRANSPARENT_PNG, media_type="image/png", status_code=200))
            
        if is_third_party:
            content = b"{}" if "json" in url or "config" in url else b""
            media_type = "application/json" if "json" in url or "config" in url else "application/octet-stream"
            return prepare_proxy_response(Response(content=content, media_type=media_type, status_code=200))
        
        raise HTTPException(status_code=403, detail="Asset domain blocked")
    # Unconditional Next.js and RSC route forwarding (Prompts 2 and 11)
    is_rsc_request = "rsc" in request.headers or any(k.lower().startswith("next-") for k in request.headers.keys())
    if is_rsc_request or "/_next/" in url:
        return await proxy_rsc_request(request, url)

    # Only cache GET requests
    if request.method == "GET":
        cached_content, cached_type = get_cached_asset(url)
        if cached_content is not None:
            logger.info(f"[ASSET RESOLVER] [DECISION] Requested URL: {request.url.path}, Resolved URL: {url}, Strategy={resolution_strategy}, Status=CACHE_HIT")
            response = Response(content=cached_content, media_type=cached_type)
            set_cache_headers(response, urllib.parse.urlparse(url).path, request.url.query)
            response.headers["X-STAGE-Cache"] = "HIT"
            return prepare_proxy_response(response, request)

        # Stream binary 3D assets directly without buffering into memory
        if is_binary_3d_url(url):
            try:
                stream_client = get_proxy_http_client(request)
                return await stream_binary_asset(stream_client, request, url, session_id)
            except Exception as stream_err:
                logger.error(f"[ASSET RESOLVER] Streaming error for 3D binary {url}: {stream_err}")
                status_code = 504 if "timeout" in str(stream_err).lower() else 502
                err_code = "upstream-timeout" if status_code == 504 else "upstream-error"
                return prepare_proxy_response(Response(
                    content=f"3D streaming failed: {stream_err}".encode("utf-8"),
                    status_code=status_code,
                    media_type="text/plain",
                    headers={"X-STAGE-Asset-Error": err_code}
                ), request)

    try:
        headers = {
            "User-Agent": request.headers.get("user-agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"),
            "Accept-Language": request.headers.get("accept-language", "en-US,en;q=0.9"),
            "Accept": request.headers.get("accept", "*/*"),
            "Connection": "keep-alive"
        }
        
        # Pass along Content-Type for POST requests
        if request.headers.get("content-type"):
            headers["Content-Type"] = request.headers.get("content-type")

        referer = request.headers.get("referer", "")
        if referer:
            parsed_referer = urllib.parse.urlparse(referer)
            if "proxy/session" in parsed_referer.path:
                query_params = urllib.parse.parse_qs(parsed_referer.query)
                if 'url' in query_params:
                    headers["Referer"] = query_params['url'][0]
                else:
                    parsed_target = urllib.parse.urlparse(url)
                    headers["Referer"] = f"{parsed_target.scheme}://{parsed_target.netloc}/"
            else:
                headers["Referer"] = referer

        # Manual redirect following & loop safety validation
        current_url = url
        redirect_count = 0
        max_redirects = 5
        resp = None
        
        # Track initial redirect check
        start_time = datetime.utcnow()
        client = get_asset_proxy_http_client()
        while redirect_count < max_redirects:
            if not is_ssrf_safe(current_url):
                logger.warning(f"[REDIRECT SAFEGUARD] SSRF target blocked: {current_url}")
                if is_binary_3d_url(current_url):
                    return prepare_proxy_response(Response(content=b"SSRF blocked", status_code=403, media_type="text/plain", headers={"X-STAGE-Asset-Error": "ssrf-blocked"}), request)
                return prepare_proxy_response(Response(content=b"", status_code=204), request)
            if not is_domain_allowed(current_url, base_url, is_asset=True):
                logger.warning(f"[REDIRECT SAFEGUARD] Redirect escaped domain scope: {current_url}")
                if is_binary_3d_url(current_url):
                    return prepare_proxy_response(Response(content=b"Domain blocked", status_code=403, media_type="text/plain", headers={"X-STAGE-Asset-Error": "domain-blocked"}), request)
                return prepare_proxy_response(Response(content=b"", status_code=204), request)
            
            if request.method == "POST":
                body = await request.body()
                resp = await send_with_cancellation(client, request, "POST", current_url, content=body, headers=headers)
            elif request.method == "OPTIONS":
                resp = await send_with_cancellation(client, request, "OPTIONS", current_url, headers=headers)
            else:
                resp = await send_with_cancellation(client, request, "GET", current_url, headers=headers)

            if resp.status_code in (301, 302, 303, 307, 308):
                redirect_url = resp.headers.get("location", "")
                if not redirect_url:
                    break
                # Validate redirect safety check
                next_url = urllib.parse.urljoin(current_url, redirect_url)
                if not is_domain_allowed(next_url, base_url, is_asset=True):
                    logger.warning(f"[REDIRECT SAFEGUARD] Redirect to disallowed origin blocked: {next_url}")
                    if is_binary_3d_url(next_url):
                        return prepare_proxy_response(Response(content=b"Domain blocked", status_code=403, media_type="text/plain", headers={"X-STAGE-Asset-Error": "domain-blocked"}), request)
                    return prepare_proxy_response(Response(content=b"", status_code=204), request)
                    
                current_url = next_url
                redirect_count += 1
                logger.info(f"[REDIRECT SAFEGUARD] Following redirect {redirect_count}: {current_url}")
            else:
                break

        duration = (datetime.utcnow() - start_time).total_seconds() * 1000
        
        if resp.status_code >= 400:
            record_domain_failure(url)
            logger.warning(f"[ASSET RESOLVER] Target server returned {resp.status_code} for URL: {url}")
            
            # Graceful fallback response for failure
            fallback_response = get_asset_failure_fallback(url, resp.status_code)
            logger.info(f"[ASSET RESOLVER] [DECISION] Requested URL: {request.url.path}, Resolved URL: {url}, Strategy={resolution_strategy} (FALLBACK), Status={resp.status_code}, Duration={duration:.1f}ms")
            return prepare_proxy_response(fallback_response, request)
            
        content_type = resp.headers.get("content-type", "application/octet-stream")
        content_type = guess_binary_content_type(url, content_type)
        if request.method == "GET":
            save_cached_asset(url, resp.content, content_type)
        
        record_domain_success(url)
        byte_size = len(resp.content)
        logger.info(f"[ASSET RESOLVER] [DECISION] Requested URL: {request.url.path}, Resolved URL: {url}, Strategy={resolution_strategy}, Status={resp.status_code}, Duration={duration:.1f}ms, Bytes={byte_size}")
        response = Response(content=resp.content, status_code=resp.status_code, media_type=content_type)
        set_cache_headers(response, urllib.parse.urlparse(url).path, request.url.query)
        response.headers["X-STAGE-Cache"] = "MISS"
        return prepare_proxy_response(response, request)
        
    except Exception as e:
        record_domain_failure(url)
        logger.error(f"[ASSET RESOLVER] Exception resolving asset {url}: {str(e)}")
        
        # Upstream failure handling
        fallback_response = get_failure_fallback_response(url, str(e))
        logger.info(f"[ASSET RESOLVER] [DECISION] Requested URL: {request.url.path}, Resolved URL: {url}, Strategy={resolution_strategy} (UPSTREAM_FAIL), Status=500, Reason={str(e)}")
        return prepare_proxy_response(fallback_response, request)



@router.api_route("/session/{session_id}/asset", methods=["GET", "POST", "OPTIONS"])
async def proxy_asset(
    session_id: str,
    url: str,
    request: Request,
    db: AsyncSession = Depends(get_db)
):
    return await handle_proxy_asset_request(session_id, url, request, db)


@router.api_route("/session/{session_id}/asset/{scheme}/{host}/{path:path}", methods=["GET", "POST", "OPTIONS"])
async def proxy_asset_path(
    session_id: str,
    scheme: str,
    host: str,
    path: str,
    request: Request,
    db: AsyncSession = Depends(get_db)
):
    url = f"{scheme}://{host}/{path}"
    if request.url.query:
        url = f"{url}?{request.url.query}"
    return await handle_proxy_asset_request(session_id, url, request, db)


@router.post("/session/{session_id}/form")
async def proxy_form(
    session_id: str,
    action: str,
    request: Request,
    db: AsyncSession = Depends(get_db)
):
    base_url, _, session = await resolve_session_base_url(session_id, db)
    
    if not is_ssrf_safe(action):
        raise HTTPException(status_code=403, detail="SSRF target blocked")
    if not is_domain_allowed(action, base_url):
        raise HTTPException(status_code=403, detail="Form scoping block: Target is out of allowed bounds")
        
    try:
        # Read incoming form body
        form_data = await request.form()
        
        headers = {
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
            "X-STAGE-Session": session_id
        }
        
        client = get_proxy_http_client(request)
        resp = await client.post(action, data=dict(form_data), headers=headers)
        content_type = resp.headers.get("content-type", "text/html")
        
        if "text/html" in content_type:
            # Log page visit on form landing URL (which could be different due to redirects)
            landing_url = str(resp.url)
            await record_page_visit(
                db=db,
                session_id=session_id,
                page_url=landing_url,
                page_title=None
            )
            
            proto = request.headers.get("x-forwarded-proto", "http")
            api_base = os.getenv("API_BASE", "") or str(request.base_url)
            if proto == "https" and api_base.startswith("http://"):
                api_base = "https://" + api_base[7:]
            rewritten_html = rewrite_html(
                html=resp.text, 
                session_id=session_id, 
                page_url=landing_url, 
                base_url=base_url, 
                api_base=api_base,
                conservative_render_mode=session.conservative_render_mode
            )
            response = Response(content=rewritten_html.encode("utf-8"), media_type="text/html")
            return prepare_proxy_response(response)
        else:
            return prepare_proxy_response(Response(content=resp.content, media_type=content_type))
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))



@router.post("/session/{session_id}/page-visit", response_model=PageVisitOut)
async def post_page_visit(
    session_id: str,
    page_url: str = Query(...),
    page_title: str = Query(None),
    parent_page_id: str = Query(None),
    share_token: str = Query(None),
    db: AsyncSession = Depends(get_db)
):
    try:
        uuid.UUID(session_id)
    except ValueError:
        raise HTTPException(status_code=422, detail="Invalid UUID format")
        
    base_url, project_id, session = await resolve_session_base_url(session_id, db)
    
    share_link_id = None
    if share_token:
        link = await validate_public_access(session_id, share_token, db)
        share_link_id = link.id
        
    # Enforce domain scoping and SSRF safety
    if not is_tunnel_url(page_url) and not is_ssrf_safe(page_url):
        raise HTTPException(status_code=403, detail="SSRF target blocked: Loopback or private IP ranges are restricted.")
    if not is_domain_allowed(page_url, base_url):
        raise HTTPException(status_code=403, detail="Navigation blocked: Exiting session allowed domain boundary.")
        
    pv = await record_page_visit(
        db=db,
        session_id=session_id,
        page_url=page_url,
        page_title=page_title,
        share_link_id=share_link_id,
        parent_page_id=parent_page_id
    )
    return pv


@router.api_route("/session/{session_id}/{path:path}", methods=["GET", "POST", "OPTIONS"])
async def catch_all_proxy(
    session_id: str,
    path: str,
    request: Request,
    db: AsyncSession = Depends(get_db)
):
    try:
        uuid.UUID(session_id)
    except ValueError:
        raise HTTPException(status_code=422, detail="Invalid UUID format")

    base_url, project_id, session = await resolve_session_base_url(session_id, db)
    
    # Check referer to resolve relative requests (e.g. if page is at a subpath)
    referer = request.headers.get("referer", "")
    target_page_url = base_url
    if referer:
        parsed_referer = urllib.parse.urlparse(referer)
        # Check if the referer is from our session proxy context
        if "proxy/session" in parsed_referer.path:
            query_params = urllib.parse.parse_qs(parsed_referer.query)
            if 'url' in query_params:
                target_page_url = query_params['url'][0]

    # Build target absolute URL
    query_str = request.url.query
    url_path = path
    if query_str:
        url_path = f"{url_path}?{query_str}"
        
    resolved_url = urllib.parse.urljoin(target_page_url, url_path)
    
    # Log catch-all routing decision
    logger.info(f"[PROXY CATCH-ALL] session_id={session_id}, path={path}, referer={referer}, resolved_url={resolved_url}")
    
    # Forward the request to handle_proxy_asset_request
    return await handle_proxy_asset_request(session_id, resolved_url, request, db)


