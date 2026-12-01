from fastapi import APIRouter, Depends, HTTPException, Request, Query
from fastapi.responses import RedirectResponse
from typing import Optional
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import select, update
from sqlalchemy.orm import selectinload
from database import AsyncSessionLocal
from models import User, Organization, OrgMember, RoleEnum, AuthToken, UserIdentity
from schemas import (
    RegisterRequest, LoginRequest, TokenResponse, UserOut, MessageResponse,
    VerifyEmailRequest, RequestPasswordResetRequest, ResetPasswordRequest, ResendVerificationRequest,
    UpdateProfileRequest, UpdateOnboardingStateRequest
)
from auth import hash_password, verify_password, create_access_token
from dependencies import get_db, get_current_user
from config import settings
from services.email import send_verification_email, send_password_reset_email, send_login_link_email
from services.tokens import create_token, consume_token
from services.identity_resolver import resolve_canonical_user
from ratelimit import rate_limit
from pydantic import BaseModel
import uuid
import secrets
import hashlib
from datetime import datetime, timezone, timedelta
import httpx

router = APIRouter(prefix="/auth", tags=["auth"])

class ExtendedTokenResponse(BaseModel):
    access_token: str
    token_type: str = "bearer"
    user: UserOut

class RegisterResponse(BaseModel):
    message: str
    dev_link: Optional[str] = None
    access_token: Optional[str] = None
    token_type: Optional[str] = None
    user: Optional[UserOut] = None

async def login_or_register_oauth_user(email: str, name: str, db: AsyncSession) -> str:
    result = await db.execute(select(User).where(User.email == email))
    user = result.scalar_one_or_none()
    
    if not user:
        user = User(
            id=str(uuid.uuid4()),
            email=email,
            hashed_password=hash_password(secrets.token_hex(16)),
            name=name,
            is_verified=True
        )
        org = Organization(id=str(uuid.uuid4()), name=f"{name}'s workspace", slug=str(uuid.uuid4())[:8])
        membership = OrgMember(id=str(uuid.uuid4()), org_id=org.id, user_id=user.id, role=RoleEnum.owner)
        
        db.add_all([user, org, membership])
        await db.commit()
    else:
        if not user.is_verified:
            user.is_verified = True
            db.add(user)
            await db.commit()
            
    return create_access_token({"sub": user.id})

@router.post("/register", response_model=RegisterResponse, status_code=201, dependencies=[Depends(rate_limit(10, 60))])
async def register(data: RegisterRequest, db: AsyncSession = Depends(get_db)):
    if len(data.password) < 8:
        raise HTTPException(status_code=422, detail="Password must be at least 8 characters long.")

    result = await db.execute(select(User).where(User.email == data.email))
    if result.scalar_one_or_none():
        raise HTTPException(status_code=409, detail="Email already registered")
        
    user = User(
        id=str(uuid.uuid4()), 
        email=data.email, 
        hashed_password=hash_password(data.password), 
        name=data.name,
        is_verified=settings.auto_verify_users
    )
    # auto-create personal org
    org = Organization(id=str(uuid.uuid4()), name=f"{data.name or data.email}'s workspace", slug=str(uuid.uuid4())[:8])
    membership = OrgMember(id=str(uuid.uuid4()), org_id=org.id, user_id=user.id, role=RoleEnum.owner)
    
    db.add_all([user, org, membership])
    await db.commit()
    
    if settings.auto_verify_users:
        token = create_access_token({"sub": user.id})
        result = await db.execute(select(User).options(selectinload(User.identities)).where(User.id == user.id))
        user_with_identities = result.scalar_one()
        return RegisterResponse(
            message="Registration successful. Direct login activated.",
            access_token=token,
            token_type="bearer",
            user=UserOut.model_validate(user_with_identities)
        )
        
    # Create verification token (24h = 1440 min)
    token = await create_token(db, user.id, "verify_email", 1440)
    
    # Send verification email
    try:
        send_verification_email(user.email, token)
    except Exception as e:
        print(f"Failed to send verification email: {e}")
        
    dev_link = None
    if not settings.resend_api_key or settings.resend_api_key.startswith("re_mock") or settings.resend_api_key.startswith("YOUR_"):
        dev_link = f"{settings.app_public_url}/auth/verify-email?token={token}"
        
    return RegisterResponse(
        message="Verification email sent. Please check your inbox.",
        dev_link=dev_link
    )

@router.post("/verify-email", response_model=MessageResponse)
async def verify_email(token: str = Query(...), db: AsyncSession = Depends(get_db)):
    auth_token = await consume_token(db, token, "verify_email")
    if not auth_token:
        raise HTTPException(status_code=400, detail="Invalid or expired verification token")
        
    result = await db.execute(select(User).where(User.id == auth_token.user_id))
    user = result.scalar_one_or_none()
    if not user:
        raise HTTPException(status_code=404, detail="User not found")
        
    user.is_verified = True
    db.add(user)
    await db.commit()

    from services.identity_resolver import ensure_domain_and_founder_entitlement
    await ensure_domain_and_founder_entitlement(user, db, auth_provider="email_verification")
    
    return MessageResponse(message="Email verified. You can now sign in.")

@router.post("/login", response_model=ExtendedTokenResponse, dependencies=[Depends(rate_limit(10, 60))])
async def login(data: LoginRequest, db: AsyncSession = Depends(get_db)):
    result = await db.execute(select(User).options(selectinload(User.identities)).where(User.email == data.email))
    user = result.scalar_one_or_none()
    if not user or not verify_password(data.password, user.hashed_password):
        raise HTTPException(status_code=401, detail="Invalid credentials")
        
    if not user.is_verified:
        raise HTTPException(
            status_code=403,
            detail="Please verify your email before signing in."
        )

    from services.identity_resolver import ensure_domain_and_founder_entitlement
    await ensure_domain_and_founder_entitlement(user, db, auth_provider="email_password")
        
    token = create_access_token({"sub": user.id})
    return ExtendedTokenResponse(
        access_token=token,
        token_type="bearer",
        user=UserOut.model_validate(user)
    )

@router.post("/request-password-reset", response_model=MessageResponse, dependencies=[Depends(rate_limit(5, 60))])
async def request_password_reset(data: RequestPasswordResetRequest, db: AsyncSession = Depends(get_db)):
    generic_response = "If that email exists, we sent a reset link."
    
    result = await db.execute(select(User).where(User.email == data.email))
    user = result.scalar_one_or_none()
    
    if not user:
        return MessageResponse(message=generic_response)
        
    # Generate reset token (1 hour = 60 min)
    token = await create_token(db, user.id, "password_reset", 60)
    
    try:
        send_password_reset_email(user.email, token)
    except Exception as e:
        print(f"Failed to send password reset email: {e}")
        
    dev_link = None
    if not settings.resend_api_key or settings.resend_api_key.startswith("re_mock") or settings.resend_api_key.startswith("YOUR_"):
        dev_link = f"{settings.app_public_url}/auth/reset-password?token={token}"
        
    return MessageResponse(
        message=generic_response,
        dev_link=dev_link
    )

@router.post("/reset-password", response_model=MessageResponse, dependencies=[Depends(rate_limit(5, 60))])
async def reset_password(data: ResetPasswordRequest, db: AsyncSession = Depends(get_db)):
    auth_token = await consume_token(db, data.token, "password_reset")
    if not auth_token:
        raise HTTPException(status_code=400, detail="Invalid or expired password reset token")
        
    result = await db.execute(select(User).where(User.id == auth_token.user_id))
    user = result.scalar_one_or_none()
    if not user:
        raise HTTPException(status_code=404, detail="User not found")
        
    new_pwd = data.new_password or data.password
    if not new_pwd or len(new_pwd) < 8:
        raise HTTPException(status_code=400, detail="Password must be at least 8 characters long")
        
    user.hashed_password = hash_password(new_pwd)
    db.add(user)
    
    # Invalidate all other active tokens for this user
    await db.execute(
        update(AuthToken)
        .where(AuthToken.user_id == user.id, AuthToken.used_at == None)
        .values(used_at=datetime.utcnow())
    )
    await db.commit()
    
    return MessageResponse(message="Password updated. You can now sign in.")

@router.post("/resend-verification", response_model=MessageResponse, dependencies=[Depends(rate_limit(5, 60))])
async def resend_verification(data: ResendVerificationRequest, db: AsyncSession = Depends(get_db)):
    result = await db.execute(select(User).where(User.email == data.email))
    user = result.scalar_one_or_none()
    
    generic_response = "Verification email sent if applicable."
    
    if not user or user.is_verified:
        return MessageResponse(message=generic_response)
        
    # Invalidate old verify_email tokens for this user
    await db.execute(
        update(AuthToken)
        .where(AuthToken.user_id == user.id, AuthToken.purpose == "verify_email", AuthToken.used_at == None)
        .values(used_at=datetime.utcnow())
    )
    
    # Create new verify token (24h = 1440 min)
    token = await create_token(db, user.id, "verify_email", 1440)
    
    try:
        send_verification_email(user.email, token)
    except Exception as e:
        print(f"Failed to resend verification email: {e}")
        
    dev_link = None
    if not settings.resend_api_key or settings.resend_api_key.startswith("re_mock") or settings.resend_api_key.startswith("YOUR_"):
        dev_link = f"{settings.app_public_url}/auth/verify-email?token={token}"
        
    return MessageResponse(
        message=generic_response,
        dev_link=dev_link
    )

async def handle_oauth_user_login(
    provider: str,
    provider_user_id: str,
    email: str,
    name: str,
    db: AsyncSession,
    avatar_url: Optional[str] = None,
    frontend_url: Optional[str] = None
) -> RedirectResponse:
    user = await resolve_canonical_user(
        db=db,
        provider=provider,
        provider_user_id=provider_user_id,
        email=email,
        name=name,
        avatar_url=avatar_url,
        email_verified=True
    )
    token = create_access_token({"sub": user.id})
    dest = frontend_url or settings.frontend_url
    return RedirectResponse(url=f"{dest.rstrip('/')}/auth/oauth-callback?token={token}")
@router.get("/oauth/github/start")
async def github_start(request: Request, origin: Optional[str] = None):
    import urllib.parse
    state = secrets.token_urlsafe(32)

    # 1. Dynamically determine the backend callback URL:
    # Priority: explicit settings.github_redirect_uri -> forwarded Nginx host -> backend_url
    if settings.github_redirect_uri and settings.github_redirect_uri.strip():
        redirect_uri = settings.github_redirect_uri.strip()
    else:
        proto = request.headers.get("x-forwarded-proto") or request.url.scheme
        host = request.headers.get("x-forwarded-host") or request.headers.get("host")
        if host and "localhost" not in host and "127.0.0.1" not in host:
            base_url = f"{proto}://{host}".rstrip("/")
        else:
            base_url = settings.backend_url.rstrip("/")
        redirect_uri = f"{base_url}/auth/oauth/github/callback"

    github_auth_url = (
        "https://github.com/login/oauth/authorize"
        f"?client_id={settings.github_client_id}"
        f"&redirect_uri={urllib.parse.quote(redirect_uri, safe=':/')}"
        f"&scope=user:email"
        f"&state={state}"
    )
    
    # 2. Try to determine the frontend origin that initiated the login request
    if not origin:
        referer = request.headers.get("referer")
        origin = settings.frontend_url
        if referer:
            try:
                parsed = urllib.parse.urlparse(referer)
                origin = f"{parsed.scheme}://{parsed.netloc}"
            except Exception:
                pass

    is_https = request.url.scheme == "https" or request.headers.get("x-forwarded-proto") == "https"

    response = RedirectResponse(url=github_auth_url)
    response.set_cookie(
        key="oauth_state",
        value=state,
        httponly=True,
        max_age=600,
        samesite="lax",
        secure=is_https
    )
    response.set_cookie(
        key="oauth_origin",
        value=origin,
        httponly=True,
        max_age=600,
        samesite="lax",
        secure=is_https
    )
    return response

import logging
logger = logging.getLogger("stage.auth")

@router.get("/oauth/github/callback")
async def github_callback(
    request: Request,
    code: Optional[str] = None,
    state: Optional[str] = None,
    error: Optional[str] = None,
    error_description: Optional[str] = None,
    iss: Optional[str] = None,
    db: AsyncSession = Depends(get_db)
):
    try:
        oauth_origin = request.cookies.get("oauth_origin") or settings.frontend_url

        if state and state.startswith("gh_int:"):
            if error:
                return RedirectResponse(url=f"{oauth_origin.rstrip('/')}/settings/integrations?github_error={error}")
            if not code:
                return RedirectResponse(url=f"{oauth_origin.rstrip('/')}/settings/integrations?github_error=missing_code")
            from routes.github_integration import complete_github_integration_oauth
            return await complete_github_integration_oauth(code=code, state=state, db=db)
        
        if error:
            logger.warning(f"[GITHUB_OAUTH] GitHub returned error: {error} - {error_description}")
            return RedirectResponse(url=f"{oauth_origin.rstrip('/')}/auth/oauth-callback?error={error}")

        if not code:
            logger.warning("[GITHUB_OAUTH] Missing code parameter in GitHub callback")
            return RedirectResponse(url=f"{oauth_origin.rstrip('/')}/auth/oauth-callback?error=missing_code")

        cookie_state = request.cookies.get("oauth_state")
        if cookie_state and state and cookie_state != state:
            logger.warning(f"[GITHUB_OAUTH] CSRF state mismatch: cookie={cookie_state}, query={state}")
            return RedirectResponse(url=f"{oauth_origin.rstrip('/')}/auth/oauth-callback?error=csrf_failure")
            
        if not settings.github_client_id or not settings.github_client_secret:
            logger.error("[GITHUB_OAUTH] GitHub OAuth client credentials are missing in configuration")
            return RedirectResponse(url=f"{oauth_origin.rstrip('/')}/auth/oauth-callback?error=github_not_configured")
            
        token_url = "https://github.com/login/oauth/access_token"
        headers = {"Accept": "application/json"}
        data = {
            "code": code,
            "client_id": settings.github_client_id,
            "client_secret": settings.github_client_secret,
        }
        
        async with httpx.AsyncClient() as client:
            response = await client.post(token_url, json=data, headers=headers)
            if response.status_code != 200:
                logger.error(f"[GITHUB_OAUTH] Token exchange failed with status {response.status_code}")
                return RedirectResponse(url=f"{oauth_origin.rstrip('/')}/auth/oauth-callback?error=token_exchange_failed")
            token_data = response.json()
            access_token = token_data.get("access_token")
            
            if not access_token:
                logger.error(f"[GITHUB_OAUTH] Access token missing from response: {token_data}")
                return RedirectResponse(url=f"{oauth_origin.rstrip('/')}/auth/oauth-callback?error=missing_access_token")
                
            profile_url = "https://api.github.com/user"
            headers_auth = {"Authorization": f"Bearer {access_token}", "User-Agent": "STAGE"}
            profile_response = await client.get(profile_url, headers=headers_auth)
            if profile_response.status_code != 200:
                logger.error(f"[GITHUB_OAUTH] Failed to fetch profile from GitHub: {profile_response.text}")
                return RedirectResponse(url=f"{oauth_origin.rstrip('/')}/auth/oauth-callback?error=profile_fetch_failed")
            profile = profile_response.json()
            
            provider_user_id = profile.get("id")
            name = profile.get("name") or profile.get("login") or "GitHub User"
            avatar_url = profile.get("avatar_url")
            email = profile.get("email")
            
            if not email:
                emails_url = "https://api.github.com/user/emails"
                emails_response = await client.get(emails_url, headers=headers_auth)
                if emails_response.status_code == 200:
                    emails_list = emails_response.json()
                    primary_email = next((e.get("email") for e in emails_list if e.get("primary")), None)
                    if primary_email:
                        email = primary_email
                    elif emails_list:
                        email = emails_list[0].get("email")
                        
            if not email or not provider_user_id:
                logger.error(f"[GITHUB_OAUTH] Missing email or provider_user_id (email={email}, id={provider_user_id})")
                return RedirectResponse(url=f"{oauth_origin.rstrip('/')}/auth/oauth-callback?error=missing_email_or_id")
                
            return await handle_oauth_user_login("github", str(provider_user_id), email, name, db, avatar_url=avatar_url, frontend_url=oauth_origin)
    except Exception as e:
        import traceback
        logger.error(f"[GITHUB_CALLBACK_ERROR] OAuth callback failed: {e}\n{traceback.format_exc()}")
        raise e

@router.get("/me", response_model=UserOut)
async def me(current_user: User = Depends(get_current_user), db: AsyncSession = Depends(get_db)):
    result = await db.execute(
        select(User).options(selectinload(User.identities)).where(User.id == current_user.id)
    )
    user = result.scalar_one_or_none() or current_user
    return user

@router.patch("/me", response_model=UserOut)
async def update_profile(
    data: UpdateProfileRequest,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db)
):
    if data.name is not None:
        current_user.name = data.name.strip()
    if data.avatar_url is not None:
        current_user.avatar_url = data.avatar_url.strip()

    db.add(current_user)
    await db.commit()

    result = await db.execute(
        select(User).options(selectinload(User.identities)).where(User.id == current_user.id)
    )
    return result.scalar_one()

@router.put("/me/onboarding", response_model=UserOut)
async def update_onboarding_state(
    data: UpdateOnboardingStateRequest,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db)
):
    current_user.onboarding_state_json = data.onboarding_state
    db.add(current_user)
    await db.commit()

    result = await db.execute(
        select(User).options(selectinload(User.identities)).where(User.id == current_user.id)
    )
    return result.scalar_one()

class CaptureIntentRequest(BaseModel):
    email: str
    name: Optional[str] = None
    source: Optional[str] = "register_page"

class CaptureIntentResponse(BaseModel):
    status: str
    email: str
    is_verified: bool
    message: str

@router.post("/capture-intent", response_model=CaptureIntentResponse)
async def capture_signup_intent(data: CaptureIntentRequest, db: AsyncSession = Depends(get_db)):
    if not data.email or "@" not in data.email:
        raise HTTPException(status_code=400, detail="A valid email address is required.")

    clean_email = data.email.strip().lower()
    clean_name = data.name.strip() if data.name else None

    # Check if user already exists
    from sqlalchemy import func
    from models.core import SubscriptionModel
    user_res = await db.execute(select(User).where(func.lower(User.email) == clean_email))
    existing_user = user_res.scalar_one_or_none()

    now = datetime.now(timezone.utc)

    if existing_user:
        # If user exists and a real name was provided, update it if empty or currently using email-prefix fallback
        email_prefix_fallback = clean_email.split("@")[0].replace(".", " ").capitalize()
        if clean_name and (not existing_user.name or existing_user.name == email_prefix_fallback):
            existing_user.name = clean_name
            db.add(existing_user)
            await db.commit()
        return CaptureIntentResponse(
            status="existing",
            email=clean_email,
            is_verified=existing_user.is_verified,
            message="User intent already recorded."
        )

    # Create new unverified lead user immediately so they are visible in admin analytics
    display_name = clean_name or clean_email.split("@")[0].replace(".", " ").capitalize()
    new_user = User(
        id=str(uuid.uuid4()),
        email=clean_email,
        name=display_name,
        hashed_password="magic_link_pending",
        is_verified=False,
        created_at=now,
        last_login_at=None
    )
    db.add(new_user)
    await db.flush()

    # Create personal workspace organization
    org = Organization(
        id=str(uuid.uuid4()),
        name=f"{display_name}'s Workspace",
        slug=f"org-{str(uuid.uuid4())[:8]}",
        is_internal=("entrext.com" in clean_email)
    )
    db.add(org)
    await db.flush()

    # Add owner membership
    mem = OrgMember(
        id=str(uuid.uuid4()),
        org_id=org.id,
        user_id=new_user.id,
        role=RoleEnum.owner
    )
    db.add(mem)

    # Subscription record
    sub = SubscriptionModel(
        id=str(uuid.uuid4()),
        org_id=org.id,
        plan_type="stage_team" if ("entrext.com" in clean_email or "saumya" in clean_email) else "none",
        status="active",
        plan_source="pending_intent",
        seats_allowed=10 if ("entrext.com" in clean_email or "saumya" in clean_email) else 1,
        projects_allowed=10 if ("entrext.com" in clean_email or "saumya" in clean_email) else 1
    )
    db.add(sub)

    # Identity record with provider email_link and verified=False
    ident = UserIdentity(
        id=str(uuid.uuid4()),
        user_id=new_user.id,
        provider="email_link",
        provider_user_id=f"pending:{new_user.id}",
        provider_email=clean_email,
        email_verified=False
    )
    db.add(ident)

    await db.commit()

    return CaptureIntentResponse(
        status="captured",
        email=clean_email,
        is_verified=False,
        message="Signup intent captured successfully."
    )

class FirebaseSyncRequest(BaseModel):
    id_token: str
    name: Optional[str] = None


@router.post("/firebase-sync", response_model=ExtendedTokenResponse)
async def firebase_sync(data: FirebaseSyncRequest, db: AsyncSession = Depends(get_db)):
    if not settings.firebase_api_key:
        raise HTTPException(
            status_code=500,
            detail="Firebase API Key is not configured on the backend."
        )
        
    verify_url = f"https://identitytoolkit.googleapis.com/v1/accounts:lookup?key={settings.firebase_api_key}"
    async with httpx.AsyncClient() as client:
        try:
            response = await client.post(verify_url, json={"idToken": data.id_token}, timeout=10.0)
        except httpx.RequestError as exc:
            raise HTTPException(
                status_code=503,
                detail=f"Failed to reach Firebase Auth verification service: {exc}"
            )
            
    if response.status_code != 200:
        raise HTTPException(
            status_code=401,
            detail="Invalid Firebase ID Token"
        )
        
    res_data = response.json()
    users_list = res_data.get("users", [])
    if not users_list:
        raise HTTPException(
            status_code=401,
            detail="Firebase user not found from ID Token"
        )
        
    fb_user = users_list[0]
    email = fb_user.get("email")
    if not email:
        raise HTTPException(status_code=400, detail="Firebase user has no email address.")

    email_verified = fb_user.get("emailVerified", False)
    display_name = fb_user.get("displayName") or data.name or email.split("@")[0]
    avatar_url = fb_user.get("photoUrl")
    provider_user_id = fb_user.get("localId")

    # Detect underlying provider from Firebase providerUserInfo if present
    provider_info = fb_user.get("providerUserInfo", [])
    primary_provider = "firebase"
    if provider_info:
        p_id = provider_info[0].get("providerId", "")
        if "google" in p_id:
            primary_provider = "google"
        elif "github" in p_id:
            primary_provider = "github"
        elif "password" in p_id or "emailLink" in p_id:
            primary_provider = "email_link"

    user = await resolve_canonical_user(
        db=db,
        provider=primary_provider,
        provider_user_id=provider_user_id,
        email=email,
        name=display_name,
        avatar_url=avatar_url,
        email_verified=email_verified
    )

    # Ensure "firebase" provider identity link also exists if primary_provider was specific
    if primary_provider != "firebase":
        ident_res = await db.execute(
            select(UserIdentity).where(
                UserIdentity.user_id == user.id,
                UserIdentity.provider == "firebase",
                UserIdentity.provider_user_id == provider_user_id
            )
        )
        if not ident_res.scalar_one_or_none():
            fb_ident = UserIdentity(
                id=str(uuid.uuid4()),
                user_id=user.id,
                provider="firebase",
                provider_user_id=provider_user_id,
                provider_email=email.strip().lower(),
                email_verified=email_verified
            )
            db.add(fb_ident)
            await db.commit()

    # Eagerly load user.identities for response serialization
    user_res = await db.execute(
        select(User).options(selectinload(User.identities)).where(User.id == user.id)
    )
    user_with_identities = user_res.scalar_one()

    token = create_access_token({"sub": user.id})
    return ExtendedTokenResponse(
        access_token=token,
        token_type="bearer",
        user=UserOut.model_validate(user_with_identities)
    )



