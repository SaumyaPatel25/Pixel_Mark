from fastapi import APIRouter, Depends, HTTPException, status, Header
from sqlalchemy.ext.asyncio import AsyncSession
from typing import List, Optional
from database import AsyncSessionLocal
from dependencies import get_db, bearer_scheme, get_current_user, get_current_user_optional
from fastapi.security import HTTPAuthorizationCredentials
from auth import decode_token
from models import User, ApiKey
from sqlalchemy import select
import logging

from markers.models import Marker, ReviewerIdentity
from markers.schemas import (
    MarkerCreate, MarkerUpdate, MarkerRead, MarkerListItem,
    MarkerPositionPatch, ReviewerIdentityCreate, ReviewerIdentityRead
)
from markers.repository import MarkerRepository
from markers.service import MarkerService

from realtime.connection_manager import realtime_manager
from realtime.redis_broadcaster import redis_broadcaster
from realtime.events import build_marker_event, build_marker_deleted_event

logger = logging.getLogger("stage.markers")

def invalidate_project_analytics_cache(project_id: Optional[str]):
    if not project_id:
        return
    try:
        from services.cache import cache
        cache.invalidate(f"user:*:project:{project_id}:analytics")
        cache.invalidate("user:*:dashboard:summary")
    except Exception as e:
        logger.warning(f"[Cache] Failed to invalidate project analytics cache for {project_id}: {e}")

router = APIRouter(tags=["markers"])

# Helper function to resolve actor context
async def resolve_actor_context(
    session_id: str,
    db: AsyncSession,
    current_user: Optional[User],
    x_reviewer_id: Optional[str]
) -> dict:
    print(f"[DEBUG resolve_actor_context] session_id={session_id}, x_reviewer_id={x_reviewer_id}, current_user={current_user.email if current_user else None}")
    if x_reviewer_id:
        repo = MarkerRepository(db)
        reviewer = await repo.get_reviewer_identity(x_reviewer_id)
        if reviewer:
            print(f"[DEBUG resolve_actor_context] Found reviewer in DB: id={reviewer.id}, session_id={reviewer.session_id}")
        else:
            print(f"[DEBUG resolve_actor_context] Reviewer NOT found in DB for id={x_reviewer_id}")
            
        if reviewer and str(reviewer.session_id) == session_id:
            from datetime import datetime, timezone
            reviewer.last_seen_at = datetime.now(timezone.utc)
            resolved = {
                "id": reviewer.id,
                "name": reviewer.display_name,
                "role": reviewer.role,
                "color_token": reviewer.color_token
            }
            logger.info(f"STAGE participant resolved [{reviewer.id}] [{reviewer.role}]")
            print(f"[DEBUG resolve_actor_context] Resolved to reviewer actor: {resolved}")
            return resolved
        else:
            # Rejects fallback to current_user if reviewer context was supplied but not resolved
            resolved = {
                "id": x_reviewer_id or "anonymous-guest",
                "name": "Anonymous Reviewer",
                "role": "reviewer",
                "color_token": "#8b5cf6"
            }
            logger.info(f"STAGE participant resolved [{resolved['id']}] [reviewer]")
            print(f"[DEBUG resolve_actor_context] Resolved to fallback reviewer actor: {resolved}")
            return resolved

    if current_user:
        from models import OrgMember, Session as DbSession, Project
        res = await db.execute(
            select(OrgMember)
            .join(Project, OrgMember.org_id == Project.org_id)
            .join(DbSession, Project.id == DbSession.project_id)
            .where(OrgMember.user_id == current_user.id, DbSession.id == session_id)
        )
        if res.scalar_one_or_none():
            resolved = {
                "id": current_user.id,
                "name": current_user.name or current_user.email,
                "role": "developer",
                "color_token": "#4f46e5"
            }
            logger.info(f"STAGE participant resolved [{current_user.id}] [developer]")
            print(f"[DEBUG resolve_actor_context] Resolved to developer actor: {resolved}")
            return resolved

    # Default fallback
    resolved = {
        "id": "anonymous-guest",
        "name": "Anonymous Reviewer",
        "role": "reviewer",
        "color_token": "#8b5cf6"
    }
    logger.info(f"STAGE participant resolved [anonymous-guest] [reviewer]")
    return resolved

# Dependency wrapper for session-scoped actor retrieval
async def get_session_actor(
    session_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: Optional[User] = Depends(get_current_user_optional),
    x_reviewer_id: Optional[str] = Header(None)
):
    return await resolve_actor_context(session_id, db, current_user, x_reviewer_id)


@router.post("/sessions/{session_id}/reviewer-identities", response_model=ReviewerIdentityRead)
async def create_reviewer_identity(
    session_id: str,
    payload: ReviewerIdentityCreate,
    db: AsyncSession = Depends(get_db)
):
    repo = MarkerRepository(db)
    
    # 1. Curated readable palette:
    CURATED_PALETTE = [
        "violet",
        "emerald",
        "coral",
        "amber",
        "sky",
        "rose",
        "purple",
        "magenta",
        "indigo"
    ]
    
    # Check what colors are already taken in this session
    res = await db.execute(
        select(ReviewerIdentity.color_token)
        .where(ReviewerIdentity.session_id == session_id)
    )
    existing_colors = {r[0] for r in res.all()}
    
    color_token = payload.color_token
    if color_token:
        # If color_token is already taken, let's find the first free one from our curated list
        if color_token in existing_colors:
            for c in CURATED_PALETTE:
                if c not in existing_colors:
                    color_token = c
                    break
    else:
        # If not chosen: pick first available from curated palette
        for c in CURATED_PALETTE:
            if c not in existing_colors:
                color_token = c
                break
        if not color_token:
            color_token = CURATED_PALETTE[len(existing_colors) % len(CURATED_PALETTE)]

    reviewer = ReviewerIdentity(
        session_id=session_id,
        display_name=payload.display_name,
        color_token=color_token,
        role="reviewer"
    )
    await repo.create_reviewer_identity(reviewer)
    await db.commit()
    await db.refresh(reviewer)
    
    # Log resolved participant:
    logger.info(f"STAGE participant resolved [{reviewer.id}] [reviewer]")
    return reviewer


@router.post("/sessions/{session_id}/markers", response_model=MarkerRead)
async def create_marker(
    session_id: str,
    payload: MarkerCreate,
    db: AsyncSession = Depends(get_db),
    actor: dict = Depends(get_session_actor)
):
    from models import Session as DbSession
    result = await db.execute(select(DbSession).where(DbSession.id == session_id))
    session = result.scalar_one_or_none()
    if not session:
        raise HTTPException(status_code=404, detail="Session not found")
    if session.project_id != payload.project_id:
        raise HTTPException(status_code=422, detail="Project ID does not match Session's Project ID")

    repo = MarkerRepository(db)
    marker = MarkerService.prepare_marker_creation(
        payload=payload,
        actor_role=actor["role"],
        actor_id=actor["id"],
        actor_name=actor["name"],
        actor_color=actor["color_token"]
    )
    marker.session_id = session_id
    await repo.create_marker(marker)
    
    # Ensure flush so marker.id is populated for the outbox payload
    await db.flush()

    # Write to outbox within the same transaction BEFORE db.commit()
    try:
        from services.notification_service import emit_pin_event
        await emit_pin_event(
            db=db,
            event_type="pin.created",
            marker={"id": marker.id, "title": marker.title or "New Pin", "status": marker.status},
            session_id=session_id,
            project_id=session.project_id,
            actor_id=actor["id"],
            actor_role=actor["role"]
        )
    except Exception as oe:
        logger.warning(f"[Outbox] Failed to write outbox pin event: {oe}")

    # Atomic commit guarantees marker creation and outbox write succeed together
    await db.commit()
    await db.refresh(marker)
    invalidate_project_analytics_cache(marker.project_id)

    logger.info(f"STAGE marker author attached [{marker.id}] [{marker.creator_id}]")

    # Authoritative realtime sync: Broadcast created event after successful REST commit
    try:
        event = build_marker_event(
            event_type="marker_created",
            session_id=session_id,
            marker=marker,
            actor_id=actor["id"],
            actor_role=actor["role"]
        )
        await redis_broadcaster.publish_event(session_id, event)
    except Exception as e:
        logger.warning(f"[WS] Failed to broadcast marker_created event: {e}")

    try:
        from services.notification_service import emit_session_notification
        creator_name = actor.get("name") or marker.creator_name or "Reviewer"
        target_desc = marker.target_selector or marker.page_url or "element"
        pin_detail = marker.title or marker.description or (f"Pin #{marker.marker_number}" if marker.marker_number else "feedback pin")
        
        await emit_session_notification(
            db=db,
            session_id=session_id,
            event_type="marker_created",
            entity_type="marker",
            entity_id=marker.id,
            title=f"New Pin: {marker.title or 'Feedback Pin'}",
            body=f"{creator_name} added a pin on {target_desc}: \"{pin_detail}\"",
            project_id=session.project_id,
            user_id=actor["id"] if actor.get("role") == "user" else None,
            metadata={
                "marker_id": marker.id,
                "page_url": marker.page_url,
                "target_selector": marker.target_selector,
                "actor_name": creator_name,
                "author_name": creator_name,
                "title": marker.title,
                "description": marker.description
            }
        )
    except Exception as ne:
        logger.warning(f"[STAGE Notification] Failed to emit marker_created event: {ne}")

    try:
        import asyncio
        from routes.github_integration import dispatch_github_issue_for_marker
        asyncio.create_task(dispatch_github_issue_for_marker(marker.id))
    except Exception:
        pass

    return marker


@router.post("/markers/", response_model=MarkerRead, status_code=201)
@router.post("/markers", response_model=MarkerRead, status_code=201)
async def create_marker_root(
    payload: MarkerCreate,
    db: AsyncSession = Depends(get_db),
    current_user: Optional[User] = Depends(get_current_user_optional),
    x_reviewer_id: Optional[str] = Header(None)
):
    if not payload.session_id:
        raise HTTPException(status_code=422, detail="session_id is required in marker payload")
    actor = await resolve_actor_context(payload.session_id, db, current_user, x_reviewer_id)
    return await create_marker(session_id=payload.session_id, payload=payload, db=db, actor=actor)


@router.get("/markers", response_model=List[MarkerRead])
@router.get("/markers/", response_model=List[MarkerRead])
async def list_all_markers(
    status: Optional[str] = None,
    project_id: Optional[str] = None,
    priority: Optional[str] = None,
    include_deleted: bool = False,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user)
):
    from models.core import Session, OrgMember, Project
    from sqlalchemy import select, desc

    # 1. Resolve user organization
    res = await db.execute(
        select(OrgMember).where(OrgMember.user_id == current_user.id)
    )
    member = res.scalars().first()
    if not member:
        return []

    # 2. Build query joined with Session and Project to enforce organization-level data isolation
    query = (
        select(Marker)
        .join(Session, Marker.session_id == Session.id)
        .join(Project, Session.project_id == Project.id)
        .where(Project.org_id == member.org_id)
    )

    if not include_deleted:
        query = query.where(Marker.is_deleted == False)
    if status is not None and status.lower() != "all":
        query = query.where(Marker.status == status.lower())
    if project_id is not None and project_id != "all":
        query = query.where(Session.project_id == project_id)
    if priority is not None and priority.lower() != "all":
        query = query.where(Marker.priority == priority.lower())

    query = query.order_by(desc(Marker.created_at))
    result = await db.execute(query)
    markers = list(result.scalars().all())
    return markers


@router.get("/sessions/{session_id}/markers", response_model=List[MarkerRead])
async def list_markers(
    session_id: str,
    page_url: Optional[str] = None,
    creator_role: Optional[str] = None,
    creator_id: Optional[str] = None,
    status: Optional[str] = None,
    include_deleted: bool = False,
    db: AsyncSession = Depends(get_db)
):
    repo = MarkerRepository(db)
    markers = await repo.list_markers_by_session(
        session_id=session_id,
        include_deleted=include_deleted,
        page_url=page_url,
        creator_role=creator_role,
        creator_id=creator_id,
        status=status
    )
    return markers

@router.get("/markers/project/{project_id}", response_model=List[MarkerRead])
async def list_project_markers(
    project_id: str,
    page_url: Optional[str] = None,
    creator_role: Optional[str] = None,
    creator_id: Optional[str] = None,
    status: Optional[str] = None,
    include_deleted: bool = False,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user)
):
    from models.core import Session, OrgMember, Project
    from sqlalchemy import select
    
    # Verify user belongs to the org that owns this project
    res = await db.execute(
        select(OrgMember)
        .join(Project, OrgMember.org_id == Project.org_id)
        .where(OrgMember.user_id == current_user.id, Project.id == project_id)
    )
    if not res.scalar_one_or_none():
        raise HTTPException(status_code=403, detail="Forbidden")

    query = select(Marker).join(Session, Marker.session_id == Session.id).where(Session.project_id == project_id)
    
    if not include_deleted:
        query = query.where(Marker.is_deleted == False)
    if page_url is not None:
        query = query.where(Marker.page_url == page_url)
    if creator_role is not None:
        query = query.where(Marker.creator_role == creator_role)
    if creator_id is not None:
        query = query.where(Marker.creator_id == creator_id)
    if status is not None:
        query = query.where(Marker.status == status)
        
    result = await db.execute(query)
    markers = list(result.scalars().all())
    return markers


@router.get("/markers/{marker_id}", response_model=MarkerRead)
async def get_marker(
    marker_id: str,
    db: AsyncSession = Depends(get_db)
):
    repo = MarkerRepository(db)
    marker = await repo.get_marker_by_id(marker_id)
    if not marker or marker.is_deleted:
        raise HTTPException(status_code=404, detail="Marker not found")
    return marker


@router.patch("/markers/{marker_id}", response_model=MarkerRead)
async def update_marker(
    marker_id: str,
    payload: MarkerUpdate,
    db: AsyncSession = Depends(get_db),
    current_user: Optional[User] = Depends(get_current_user_optional),
    x_reviewer_id: Optional[str] = Header(None)
):
    repo = MarkerRepository(db)
    marker = await repo.get_marker_by_id(marker_id)
    if not marker or marker.is_deleted:
        raise HTTPException(status_code=404, detail="Marker not found")

    actor_ctx = await resolve_actor_context(
        session_id=marker.session_id,
        db=db,
        current_user=current_user,
        x_reviewer_id=x_reviewer_id
    )

    MarkerService.apply_marker_update(
        marker=marker,
        update_payload=payload,
        actor_role=actor_ctx["role"],
        actor_id=actor_ctx["id"]
    )
    await db.commit()
    await db.refresh(marker)
    invalidate_project_analytics_cache(marker.project_id)

    # Broadcast updated event after commit
    try:
        event = build_marker_event(
            event_type="marker_updated",
            session_id=marker.session_id,
            marker=marker,
            actor_id=actor_ctx["id"],
            actor_role=actor_ctx["role"]
        )
        await redis_broadcaster.publish_event(marker.session_id, event)
    except Exception as e:
        logger.warning(f"[WS] Failed to broadcast marker_updated event: {e}")

    if payload.status == "resolved" or marker.status == "resolved":
        try:
            from services.notification_service import emit_session_notification
            creator_name = actor_ctx.get("name") or "Reviewer"
            target_desc = marker.target_selector or marker.page_url or "element"
            await emit_session_notification(
                db=db,
                session_id=marker.session_id,
                event_type="marker_resolved",
                entity_type="marker",
                entity_id=marker.id,
                title=f"Pin Resolved: {marker.title or 'Feedback Pin'}",
                body=f"{creator_name} marked pin on {target_desc} as resolved.",
                project_id=marker.project_id,
                user_id=actor_ctx["id"] if actor_ctx.get("role") == "user" else None,
                metadata={
                    "marker_id": marker.id,
                    "status": "resolved",
                    "actor_name": creator_name,
                    "author_name": creator_name,
                    "target_selector": marker.target_selector
                }
            )
        except Exception as ne:
            logger.warning(f"[STAGE Notification] Failed to emit marker_resolved event: {ne}")

    return marker


@router.patch("/markers/{marker_id}/position", response_model=MarkerRead)
async def update_marker_position(
    marker_id: str,
    payload: MarkerPositionPatch,
    db: AsyncSession = Depends(get_db),
    current_user: Optional[User] = Depends(get_current_user_optional),
    x_reviewer_id: Optional[str] = Header(None)
):
    repo = MarkerRepository(db)
    marker = await repo.get_marker_by_id(marker_id)
    if not marker or marker.is_deleted:
        raise HTTPException(status_code=404, detail="Marker not found")

    actor_ctx = await resolve_actor_context(
        session_id=marker.session_id,
        db=db,
        current_user=current_user,
        x_reviewer_id=x_reviewer_id
    )

    MarkerService.apply_position_patch(
        marker=marker,
        position_payload=payload,
        actor_role=actor_ctx["role"],
        actor_id=actor_ctx["id"]
    )
    await db.commit()
    await db.refresh(marker)
    invalidate_project_analytics_cache(marker.project_id)

    # Broadcast moved event after commit
    try:
        event = build_marker_event(
            event_type="marker_moved",
            session_id=marker.session_id,
            marker=marker,
            actor_id=actor_ctx["id"],
            actor_role=actor_ctx["role"]
        )
        await redis_broadcaster.publish_event(marker.session_id, event)
    except Exception as e:
        logger.warning(f"[WS] Failed to broadcast marker_moved event: {e}")

    return marker


@router.delete("/markers/{marker_id}")
async def delete_marker(
    marker_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: Optional[User] = Depends(get_current_user_optional),
    x_reviewer_id: Optional[str] = Header(None)
):
    repo = MarkerRepository(db)
    marker = await repo.get_marker_by_id(marker_id)
    if not marker:
        raise HTTPException(status_code=404, detail="Marker not found")

    if marker.is_deleted:
        raise HTTPException(status_code=404, detail="Marker not found")

    actor_ctx = await resolve_actor_context(
        session_id=marker.session_id,
        db=db,
        current_user=current_user,
        x_reviewer_id=x_reviewer_id
    )

    MarkerService.check_mutation_permission(
        actor_role=actor_ctx["role"],
        actor_id=actor_ctx["id"],
        marker=marker
    )

    await repo.soft_delete_marker(marker)
    await db.commit()
    invalidate_project_analytics_cache(marker.project_id)

    # Broadcast deleted event after commit
    try:
        event = build_marker_deleted_event(
            session_id=marker.session_id,
            marker=marker,
            actor_id=actor_ctx["id"],
            actor_role=actor_ctx["role"]
        )
        await redis_broadcaster.publish_event(marker.session_id, event)
    except Exception as e:
        logger.warning(f"[WS] Failed to broadcast marker_deleted event: {e}")

    return {"success": True, "message": "Marker deleted successfully"}
