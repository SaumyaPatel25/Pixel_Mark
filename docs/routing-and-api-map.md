# STAGE Routing & API Connection Map

This document maps how frontend routes (`web/src/app/**`), backend FastAPI routers (`backend/routes/**`, `backend/routers/**`), WebSocket/tunnel relays, and database models connect.

---

## 1. Frontend Routes (`web/src/app/`)

### Public & Auth Routes
| Path | Purpose | Backend / Auth Connection |
| :--- | :--- | :--- |
| `/` | Marketing landing page | Public |
| `/login`, `/register`, `/forgot-password`, `/reset-password`, `/verify-email` | Authentication flows | Firebase Auth + `POST /auth/firebase-sync`, `/auth/oauth/github/start` |
| `/review/[token]` | Public client review portal | `GET /share-links/{token}`, `WS /ws/sessions/{sessionId}` |
| `/t/[token]` | Short tunnel/share redirect | Resolves share/tunnel token |
| `/report/[sessionId]` | Public visual review report | `GET /sessions/{sessionId}/report` |

### Protected Workspace Routes (`PROTECTED_PREFIXES` in `web/src/lib/routes.ts`)
| Path | Purpose | Connected Backend APIs |
| :--- | :--- | :--- |
| `/dashboard` | Developer workspace, KPIs, projects, recent activity | `GET /projects/`, `GET /projects/dashboard/summary`, `GET /sessions/`, `GET /integrations/github/status` |
| `/projects/new` | Create project (**Public URL** or **Localhost Temp Tunnel**) | `POST /projects/`, `POST /api/tunnels`, `GET /api/tunnels/{id}/status` |
| `/project/[id]` | Live visual review canvas (`AuditSurface`, `MarkerPinLayer`, `CanvasCopilotBar`) | `GET /proxy?url=...`, `POST /proxy/session/{id}/page-visit`, `GET/POST /markers`, `POST /api/copilot/*`, `WS /ws/sessions/{id}` |
| `/sessions`, `/sessions/[id]` | Session list & live analytics (`SessionFeedbackSummary`) | `GET /sessions/`, `GET /sessions/{id}`, `GET /markers` |
| `/issues` | Cross-project feedback issue tracker | `GET /markers`, `PATCH /markers/{id}` |
| `/settings` | Developer API Keys | `GET/POST /settings/api-keys` |
| `/settings/profile` | Account, team seats, billing | `GET /billing/entitlements` |
| `/settings/notifications` | Notification preferences | `GET/PUT /notifications/preferences` |
| `/settings/ai` | Custom AI provider keys (Beta) | `GET/POST /ai-providers` |
| `/settings/integrations` | GitHub Issues integration (Beta) | `GET /integrations/github/status`, `GET /integrations/github/oauth/start`, `POST /integrations/github/connect-token`, `GET /integrations/github/repos`, `POST /integrations/github/config` |

---

## 2. Backend API & WebSocket Routing (`backend/main.py`)

| Prefix / Route | Module | Responsibility |
| :--- | :--- | :--- |
| `/health` | `backend/main.py` | Service health check (`{"status": "ok", "version": "2.0.0"}`) |
| `/auth/*` | `backend/routes/auth.py` | Firebase sync, GitHub OAuth (`/auth/oauth/github/callback` also delegates `gh_int:` integration states) |
| `/projects/*` | `backend/routes/projects.py` | Project CRUD, analytics, dashboard summary |
| `/sessions/*` | `backend/routes/sessions.py` | Review session lifecycle, reports |
| `/markers/*` | `backend/markers/router.py` | Pin CRUD, status updates, auto-triggers GitHub Issue creation when enabled |
| `/proxy/*` | `backend/routes/proxy.py` | Reverse proxy for target URLs & `tunnel://<id>` dispatch (`dispatch_tunnel_http`), SSRF guard, page-visit tracking |
| `/api/tunnels/*` | `backend/routes/tunnel.py` | Ephemeral tunnel creation, status, offline HTML snapshot & GitHub fallback |
| `WS /api/tunnel/connect` | `backend/routes/tunnel.py` | Binary multiplexed WebSocket relay connected by `cli/stage-share/index.mjs` |
| `/api/copilot/*` | `backend/routers/copilot.py` | Micro-DOM parse, site context analysis, Uiverse/Dribbble suggestion adaptation, confirm-pin |
| `/integrations/github/*` | `backend/routes/github_integration.py` | GitHub OAuth/PAT connection, repo listing, auto-issue config |
| `WS /ws/sessions/{id}` | `backend/routes/ws.py` | Real-time cursor, marker, and session sync |
