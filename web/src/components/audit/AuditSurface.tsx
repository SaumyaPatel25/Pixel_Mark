'use client'
import { useUIStore } from '@/store/uiStore'
import { normalizeMarkerCoordinates } from '@/utils/normalizeCapturePayload'
import { ErrorBoundary } from '@/components/ErrorBoundary'
import { useDOMEditStore } from '@/store/domEditStore'

import { useEffect, useRef, useState, useCallback, useMemo } from 'react'
import { motion, AnimatePresence, useDragControls } from 'framer-motion'
import {
  ArrowLeft, Monitor, Pin, Plus, X, Check,
  AlertTriangle, ChevronDown, MousePointer2, Layers,
  Type, Navigation2, Eye, Cpu, HelpCircle, Zap, Pencil, Share2, Minimize2, Maximize2,
  MessageSquare, PanelRightClose, Trash2, Move, Sparkles, ExternalLink
} from 'lucide-react'
import { StageSpinner, StageLoader } from '@/components/ui/StageLoader'
import { ShareLinkPanel } from '@/components/share/ShareLinkPanel'
import { api, getApiBaseUrl } from '@/lib/api'
import { getProxyPageUrl } from '@/utils/proxyRoutes'
import { cn } from '@/lib/utils'
import { OnboardingTour } from '@/components/onboarding/OnboardingTour'
import { OnboardingChecklist } from '@/components/onboarding/OnboardingChecklist'
import { useOnboardingStore } from '@/store/onboardingStore'
import PageTabBar from '@/components/session/PageTabBar'
import { useSessionStore } from '@/store/sessionStore'
import { SupportDiagnosticsPanel } from '@/components/audit/SupportDiagnosticsPanel'
import { useScreenshotStore } from '@/store/screenshotStore'
import { ScreenshotPermissionBanner } from '@/components/audit/ScreenshotPermissionBanner'
import { RegionSelectionOverlay } from '@/components/audit/RegionSelectionOverlay'
import { StylePanel } from '@/components/edit/StylePanel'
import { useUndoRedoStore } from '@/store/undoRedoStore'
import { MarkerPinLayer } from '@/components/audit/MarkerPinLayer'
import { useMarkerStore } from '@/store/markerStore'
import { useSessionSocket } from '@/hooks/useSessionSocket'
import { ActorContext, canCurrentActorMutateMarker } from '@/lib/permissions'
import { Marker, ReviewerIdentity, MarkerRendererType, MarkerStatus, MarkerPriority } from '@/types/markers'
import { DrawingCanvas } from './DrawingCanvas'
import { inferIssueType, type IssueType } from '@/utils/issueClassifier'
import { CanvasCopilotBar } from '@/components/copilot/CanvasCopilotBar'

// ─── Collapsible list helper component (Phase 3.5 Upgrade) ────────────────────
const CollapsibleList = ({ title, count, items, renderItem }: { title: string; count: number; items: any[]; renderItem: (item: any, idx: number) => React.ReactNode }) => {
  const [open, setOpen] = useState(false)
  if (count === 0) return (
    <div className="text-[9px] text-white/20 uppercase font-black tracking-wider py-1 pl-1">
      No {title}
    </div>
  )
  return (
    <div className="border border-white/5 rounded-xl overflow-hidden mt-1.5">
      <button
        type="button"
        onClick={() => setOpen(o => !o)}
        className="w-full flex items-center justify-between px-3 py-2 bg-white/[0.02] hover:bg-white/[0.04] text-[9px] font-bold uppercase tracking-wider text-white/50"
      >
        <span>{title} ({count})</span>
        <ChevronDown className={cn("w-3 h-3 text-white/30 transition-transform", open ? "rotate-180" : "")} />
      </button>
      {open && (
        <div className="p-2 bg-black/25 space-y-1.5 max-h-40 overflow-y-auto">
          {items.map(renderItem)}
        </div>
      )}
    </div>
  )
}

interface AuditSurfaceProps {
  sessionId: string
  projectId: string
  initialUrl?: string
  shareToken?: string
  reviewerIdentity?: ReviewerIdentity | null
  isReviewerGateOpen?: boolean
  onMarkerCreated?: (marker: any) => void
  onPageChanged?: (url: string, title: string) => void
  shouldConnectSocket?: boolean
  isHeaderCollapsed?: boolean
  onHeaderCollapsedChange?: (collapsed: boolean) => void
  domEditAvailable?: boolean
  initialMarkerId?: string | null
}

type Severity = 'low' | 'medium' | 'high' | 'critical'
type CreatedVia = 'agent' | 'alt_click' | 'manual' | 'fallback'

interface CaptureContext {
  // Location
  page_url: string
  page_title: string
  x: number
  y: number
  viewport_x: number
  viewport_y: number
  displayX?: number
  displayY?: number
  offset_x_ratio?: number | null
  offset_y_ratio?: number | null

  // Element context
  element_selector: string
  element_text: string
  element_tag: string
  element_id?: string | null
  aria_label: string | null
  aria_role: string | null
  bounding_box: Record<string, number> | null
  xpath: string

  // Shadow DOM
  is_inside_shadow_dom?: boolean
  shadow_path?: string

  // Renderer
  renderer_type: string
  canvas_context: any

  // Screenshot
  screenshot_data_url: string | null
  screenshot_required: boolean
  screenshottype?: string | null
  screenshotttype?: string | null
  screenshotsource?: string | null

  // Viewport
  viewport: { width: number; height: number; scrollX?: number; scrollY?: number; devicePixelRatio?: number }
  scroll_position: { x: number; y: number }

  // Diagnostics
  console_errors: any[]
  network_errors: any[]
  browser_info: any
  device_pixel_ratio?: number | null

  // Meta
  issue_type_hint: IssueType
  created_via: CreatedVia
  agent_version: string
  timestamp: string
}

// ─── Issue type config ────────────────────────────────────────────────────────

const ISSUE_TYPES: { value: IssueType; label: string; icon: React.ReactNode; color: string; description: string }[] = [
  { value: 'layout',      label: 'Layout',      icon: <Layers className="w-3.5 h-3.5" />,       color: 'blue',    description: 'Spacing, alignment, or sizing problem' },
  { value: 'copy',        label: 'Copy / Text', icon: <Type className="w-3.5 h-3.5" />,         color: 'amber',   description: 'Typo, wrong content, or missing text' },
  { value: 'interaction', label: 'Interaction', icon: <MousePointer2 className="w-3.5 h-3.5" />, color: 'green',   description: 'Button, form, or click behavior' },
  { value: 'navigation',  label: 'Navigation',  icon: <Navigation2 className="w-3.5 h-3.5" />,  color: 'purple',  description: 'Broken link or wrong routing' },
  { value: 'rendering',   label: 'Rendering',   icon: <Eye className="w-3.5 h-3.5" />,           color: 'rose',    description: 'Image, video, or visual glitch' },
  { value: 'canvas_webgl',label: 'Canvas / 3D', icon: <Cpu className="w-3.5 h-3.5" />,          color: 'cyan',    description: 'WebGL, Three.js, or canvas issue' },
  { value: 'other',       label: 'Other',       icon: <HelpCircle className="w-3.5 h-3.5" />,   color: 'slate',   description: 'Doesn\'t fit other categories' },
]

const issueTypeColorMap: Record<string, string> = {
  blue:   'bg-blue-600 border-blue-500 text-white shadow-blue-950/30',
  amber:  'bg-amber-600 border-amber-500 text-white shadow-amber-950/30',
  green:  'bg-emerald-600 border-emerald-500 text-white shadow-emerald-950/30',
  purple: 'bg-purple-600 border-purple-500 text-white shadow-purple-950/30',
  rose:   'bg-rose-600 border-rose-500 text-white shadow-rose-950/30',
  cyan:   'bg-cyan-600 border-cyan-500 text-white shadow-cyan-950/30',
  slate:  'bg-slate-600 border-slate-500 text-white shadow-slate-950/30',
}

export const VALID_RENDERER_TYPES = ['dom', 'shadow-dom', 'canvas2d', 'webgl', 'threejs'] as const
export type CanonicalRendererType = (typeof VALID_RENDERER_TYPES)[number]
export type RendererType = CanonicalRendererType

export function normalizeRendererType(val: unknown): CanonicalRendererType {
  if (!val || typeof val !== 'string') return 'dom'
  const clean = val.toLowerCase().trim()
  if (clean === 'shadow-dom' || clean === 'shadow_dom' || clean === 'shadowdom') return 'shadow-dom'
  if (clean === 'canvas2d' || clean === 'canvas' || clean === '2d') return 'canvas2d'
  if (clean === 'threejs' || clean === 'three.js' || clean === 'three' || clean === 'r3f') return 'threejs'
  if (clean === 'webgl' || clean === 'webgl2' || clean === 'degraded-webgl' || clean === 'experimental-webgl') return 'webgl'
  return 'dom'
}

const VALID_ANCHOR_KINDS = [
  'dom-relative',
  'viewport-absolute',
  'canvas-relative',
  'webgl-clip-space',
  'manual',
] as const
type AnchorKind = (typeof VALID_ANCHOR_KINDS)[number]

type CapturePayload = {
  id?: string
  // camelCase
  rendererType?: string | null
  anchorKind?: string | null
  pageUrl?: string | null
  pageTitle?: string | null
  viewportWidth?: number | null
  viewportHeight?: number | null
  pageX?: number | null
  pageY?: number | null
  displayX?: number | null
  displayY?: number | null
  scrollX?: number | null
  scrollY?: number | null
  scroll_position?: { x?: number | null; y?: number | null } | null
  canvasId?: string | null
  selector?: string | null
  xpath?: string | null
  dom_text_excerpt?: string | null
  webglClipX?: number | null
  webglClipY?: number | null
  target?: {
    tagName?: string | null
    classList?: string[] | null
    ariaLabel?: string | null
    ariaRole?: string | null
    selector?: string | null
    xpath?: string | null
    text?: string | null
  } | null
  coordinates?: {
    normX?: number | null
    normY?: number | null
    pageX?: number | null
    pageY?: number | null
    viewportX?: number | null
    viewportY?: number | null
  } | null
  boundingBox?: Record<string, any> | null

  // snake_case from older agent/backend payloads
  renderer_type?: string | null
  anchor_kind?: string | null
  page_url?: string | null
  page_title?: string | null
  viewport_width?: number | null
  viewport_height?: number | null
  page_x?: number | null
  page_y?: number | null

  // legacy/general fields
  x?: number | null
  y?: number | null
  viewport?: {
    width?: number | null
    height?: number | null
    scrollX?: number | null
    scrollY?: number | null
    devicePixelRatio?: number | null
  } | null

  // diagnostic/environment context
  browser_info?: Record<string, any> | null
  device_pixel_ratio?: number | null
  console_errors?: any
  network_errors?: any

  [key: string]: unknown
}

type NormalizedCapturePayload = CapturePayload & {
  id: string
  rendererType: RendererType
  anchorKind: AnchorKind
  pageUrl: string
  pageTitle: string
  viewportWidth: number
  viewportHeight: number
  pageX: number
  pageY: number
  x: number
  y: number
}

function normalizeCapturePayload(
  raw: CapturePayload,
  currentUrl: string,
  currentTitle: string
): NormalizedCapturePayload {
  const generateId = () => {
    if (typeof crypto !== 'undefined' && crypto.randomUUID) {
      return crypto.randomUUID()
    }
    return `capture_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`
  }
  const id = typeof raw.id === 'string' ? raw.id : generateId()

  const rawRendererType = raw.rendererType ?? raw.renderer_type ?? 'dom'
  const rendererType: RendererType = normalizeRendererType(rawRendererType)

  const rawAnchorKind = raw.anchorKind ?? raw.anchor_kind
  const isCanvas = rendererType === 'webgl' || rendererType === 'threejs' || rendererType === 'canvas2d'
  const selectorVal = raw.selector ?? raw.target?.selector ?? null
  const computedAnchorKind = isCanvas ? 'canvas-relative' : (selectorVal ? 'dom-relative' : 'viewport-absolute')

  const anchorKind: AnchorKind = VALID_ANCHOR_KINDS.includes(rawAnchorKind as AnchorKind)
    ? (rawAnchorKind as AnchorKind)
    : computedAnchorKind as AnchorKind

  const pageUrl = raw.pageUrl ?? raw.page_url ?? currentUrl
  const pageTitle = raw.pageTitle ?? raw.page_title ?? currentTitle
  const viewportWidth = raw.viewportWidth ?? raw.viewport_width ?? raw.viewport?.width ?? (typeof window !== 'undefined' ? window.innerWidth : 1200)
  const viewportHeight = raw.viewportHeight ?? raw.viewport_height ?? raw.viewport?.height ?? (typeof window !== 'undefined' ? window.innerHeight : 800)
  const pageX = raw.pageX ?? raw.page_x ?? raw.x ?? 0
  const pageY = raw.pageY ?? raw.page_y ?? raw.y ?? 0
  const x = raw.x ?? pageX
  const y = raw.y ?? pageY

  return {
    ...raw,
    id,
    rendererType,
    anchorKind,
    pageUrl,
    pageTitle,
    viewportWidth,
    viewportHeight,
    pageX,
    pageY,
    x,
    y,
  }
}

function debounce<T extends (...args: any[]) => void>(fn: T, delay: number): (...args: Parameters<T>) => void {
  let timeoutId: ReturnType<typeof setTimeout> | null = null;
  return (...args: Parameters<T>) => {
    if (timeoutId) clearTimeout(timeoutId);
    timeoutId = setTimeout(() => fn(...args), delay);
  };
}

// ─── Component ───────────────────────────────────────────────────────────────

export function AuditSurface({
  sessionId,
  projectId,
  initialUrl,
  shareToken,
  reviewerIdentity,
  isReviewerGateOpen,
  onMarkerCreated,
  onPageChanged,
  shouldConnectSocket = true,
  isHeaderCollapsed = false,
  onHeaderCollapsedChange,
  domEditAvailable = false,
  initialMarkerId = null
}: AuditSurfaceProps) {
  const addToast = useUIStore(s => s.addToast)
  const isCommandCenterOpen = useUIStore(s => s.isCommandCenterOpen)
  const toggleCommandCenter = useUIStore(s => s.toggleCommandCenter)
  const { markersById, orderedMarkerIds, createMarkerViaApi, updateMarkerViaApi, moveMarkerViaApi, deleteMarkerViaApi, selectMarker, selectedMarkerId } = useMarkerStore()
  const markerCount = orderedMarkerIds.length
  const [isFloatingFeedbackDismissed, setIsFloatingFeedbackDismissed] = useState(false)
  const [isFocusBarDismissed, setIsFocusBarDismissed] = useState(false)
  const isDraggingFloatingFeedbackRef = useRef(false)
  const API_BASE = getApiBaseUrl()
  const [initialProxyUrl, setInitialProxyUrl] = useState<string | null>(null)
  const iframeRef = useRef<HTMLIFrameElement>(null)
  const [iframeElement, setIframeElement] = useState<HTMLIFrameElement | null>(null)
  const handleIframeRef = useCallback((el: HTMLIFrameElement | null) => {
    (iframeRef as any).current = el
    setIframeElement(el)
  }, [])
  const isDraggingExitFocusRef = useRef(false)
  const containerRef = useRef<HTMLDivElement>(null)
  const tooltipRef = useRef<HTMLDivElement>(null)
  const containerRectRef = useRef<DOMRect | null>(null)
  const lastOverlayEmitRef = useRef(0)
  type ReadinessState = 'idle' | 'document-loading' | 'document-loaded' | 'agent-ready' | 'site-ready' | 'degraded-ready' | 'failed'
  const [readinessState, setReadinessState] = useState<ReadinessState>('idle')

  const iframeReady = readinessState !== 'idle' && readinessState !== 'document-loading'
  const siteReady = readinessState === 'site-ready' || readinessState === 'degraded-ready'
  const [isHeavyMode, setIsHeavyMode] = useState(false)

  const screenshotMode = useScreenshotStore(state => state.screenshotMode)
  const screenshotPermission = useScreenshotStore(state => state.screenshotPermission)

  useEffect(() => {
    const { screenshotPermission, setPermission } = useScreenshotStore.getState()
    if (screenshotPermission === 'idle') {
      setPermission('pending')
    }
    return () => {
      useScreenshotStore.getState().teardown()
    }
  }, [])

  // Page state
  const [currentUrl, setCurrentUrl] = useState('')
  const [currentTitle, setCurrentTitle] = useState('')
  const [rendererType, setRendererType] = useState('dom')
  const [pageHistory, setPageHistory] = useState<{ url: string; title: string; rendererType: string }[]>([])
  const isLoading = readinessState !== 'site-ready' && readinessState !== 'degraded-ready' && readinessState !== 'failed'
  const [refreshTrigger, setRefreshTrigger] = useState(0)
  const [failedAssets, setFailedAssets] = useState<{ url: string; critical: boolean }[]>([])
  const [degradedAssets, setDegradedAssets] = useState<{ url: string; tagName: string }[]>([])
  const [bootTimeout, setBootTimeout] = useState(false)
  const [deviceViewport, setDeviceViewport] = useState<'desktop' | 'tablet' | 'mobile'>('desktop')
  const [isMobileDevice, setIsMobileDevice] = useState(
    typeof window !== 'undefined' ? window.innerWidth < 768 : false
  )
  const [mobileDesktopMode, setMobileDesktopMode] = useState<'mobile' | 'desktop'>('mobile')
  const [siteNotMobileOptimized, setSiteNotMobileOptimized] = useState<{
    hasMetaViewport?: boolean
    docScrollWidth?: number
    innerWidth?: number
    hasDesktopMinWidth?: boolean
    ratio?: string
  } | null>(null)
  const [dismissedMobileWarning, setDismissedMobileWarning] = useState(false)
  const [containerWidth, setContainerWidth] = useState(0)

  useEffect(() => {
    const handleResize = () => {
      const isMobile = window.innerWidth < 768
      setIsMobileDevice(isMobile)
      if (isMobile) {
        setScreenshotPanelExpanded(false)
        setIsListSidebarOpen(false)
      }
      if (containerRef.current) {
        setContainerWidth(containerRef.current.clientWidth)
      }
    }
    handleResize()
    window.addEventListener('resize', handleResize)
    return () => window.removeEventListener('resize', handleResize)
  }, [])

  // Diagnostic log for readiness transitions
  useEffect(() => {
    console.debug(`[STAGE Readiness] transition -> state: ${readinessState}, rendererType: ${rendererType}, timestamp: ${new Date().toISOString()}`)
  }, [readinessState, rendererType])

  useEffect(() => {
    if (readinessState === 'site-ready' || readinessState === 'degraded-ready') {
      useSessionStore.getState().setSiteReady(true)
      if (sessionId) {
        sessionStorage.setItem(`stage_session_ready_${sessionId}`, 'true')
        try { sessionStorage.setItem(`stage_session_renderer_${sessionId}`, rendererType); } catch (_) {}
      }
      // Re-trigger element highlight if a marker was requested via URL/props
      if (selectedMarkerId) {
        const marker = markersById[selectedMarkerId]
        if (marker && iframeRef.current?.contentWindow) {
          iframeRef.current.contentWindow.postMessage({
            type: 'STAGE_HIGHLIGHT_ELEMENT',
            selector: marker.target_selector,
            xpath: marker.target_xpath
          }, '*')
        }
      }
    }
  }, [readinessState, sessionId, rendererType, selectedMarkerId, markersById])

  const bootIdRef = useRef(0)

  const beginIframeBoot = useCallback(() => {
    const bootId = ++bootIdRef.current
    setReadinessState('document-loading')

    const timer = window.setTimeout(() => {
      if (bootId !== bootIdRef.current) return

      setReadinessState(prev =>
        prev === 'site-ready' || prev === 'degraded-ready'
          ? prev
          : 'degraded-ready'
      )
    }, 4000)

    return () => window.clearTimeout(timer)
  }, [])

  useEffect(() => {
    if (readinessState !== 'site-ready' && readinessState !== 'degraded-ready' && readinessState !== 'failed') {
      const bootId = ++bootIdRef.current
      // 4-second timeout from iframe boot
      const timer = setTimeout(() => {
        if (bootId !== bootIdRef.current) return
        console.warn('[STAGE Readiness] 4s timeout reached: transitioning to degraded-ready.')
        setReadinessState(prev => (prev === 'site-ready' || prev === 'degraded-ready' ? prev : 'degraded-ready'))
      }, 4000)
      return () => clearTimeout(timer)
    }
  }, [readinessState])

  useEffect(() => {
    const handleGlobalMessage = (e: MessageEvent) => {
      if (e.data && e.data.type === 'STAGE_TRIGGER_FRAME_CAPTURE_GLOBAL') {
        handleCaptureFrame()
      }
    }
    window.addEventListener('message', handleGlobalMessage)
    return () => window.removeEventListener('message', handleGlobalMessage)
  }, [rendererType])

  // Send active heartbeat to the proxy/review session every 25 seconds to avoid idle auto-closure
  useEffect(() => {
    if (!sessionId) return
    
    api.sessions.sendHeartbeat(sessionId).catch(err => {
      console.warn('[AuditSurface] Initial heartbeat failed:', err)
    })
    
    const interval = setInterval(() => {
      api.sessions.sendHeartbeat(sessionId).catch(err => {
        console.warn('[AuditSurface] Periodic heartbeat failed:', err)
      })
    }, 25000)
    
    return () => clearInterval(interval)
  }, [sessionId])

  const [submitError, setSubmitError] = useState<string | null>(null)
  const [isFrameAlertCollapsed, setIsFrameAlertCollapsed] = useState(false)
  const [scrollPos, setScrollPos] = useState({ x: 0, y: 0 })
  const [resolvedPositions, setResolvedPositions] = useState<Record<string, { clientX: number; clientY: number; pageX?: number; pageY?: number; source: string }>>({})
  // Feedback mode state
  const [feedbackModeActive, setFeedbackModeActive] = useState(false)
  const [canvasMode, setCanvasMode] = useState<'comment' | 'edit'>('comment')
  const [selectedEditElement, setSelectedEditElement] = useState<{ tag: string; selector: string } | null>(null)
  const [selectedEditElementDetails, setSelectedEditElementDetails] = useState<any>(null)
  const [suggestionType, setSuggestionType] = useState<'text' | 'style'>('text')
  const [proposedText, setProposedText] = useState('')
  const [proposedColor, setProposedColor] = useState('#ffffff')
  const [proposedBgColor, setProposedBgColor] = useState('#000000')
  const [proposedFontSize, setProposedFontSize] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)

  function rgbToHex(rgbStr: string): string {
    if (!rgbStr) return '#ffffff'
    const match = rgbStr.match(/\d+/g)
    if (!match || match.length < 3) return '#ffffff'
    const r = parseInt(match[0])
    const g = parseInt(match[1])
    const b = parseInt(match[2])
    return "#" + ((1 << 24) + (r << 16) + (g << 8) + b).toString(16).slice(1)
  }

  useEffect(() => {
    if (selectedEditElementDetails) {
      setProposedText(selectedEditElementDetails.innerText || '')
      setProposedColor(rgbToHex(selectedEditElementDetails.computedStyles?.color || '#ffffff'))
      setProposedBgColor(rgbToHex(selectedEditElementDetails.computedStyles?.backgroundColor || '#000000'))
      setProposedFontSize(selectedEditElementDetails.computedStyles?.fontSize || '')
    }
  }, [selectedEditElementDetails])

  const submitSuggestion = async () => {
    if (!selectedEditElement || !shareToken || !reviewerIdentity) return
    try {
      setSubmitting(true)
      setErrorMsg(null)
      
      let proposedValue = ''
      if (suggestionType === 'text') {
        const parser = new DOMParser()
        const doc = parser.parseFromString(selectedEditElementDetails.outerHTML, 'text/html')
        const el = doc.body.firstElementChild
        if (el) {
          el.textContent = proposedText
          proposedValue = el.outerHTML
        }
      } else {
        const parser = new DOMParser()
        const doc = parser.parseFromString(selectedEditElementDetails.outerHTML, 'text/html')
        const el = doc.body.firstElementChild as HTMLElement
        if (el) {
          if (proposedColor) el.style.color = proposedColor
          if (proposedBgColor) el.style.backgroundColor = proposedBgColor
          if (proposedFontSize) el.style.fontSize = proposedFontSize
          proposedValue = el.outerHTML
        }
      }

      await api.review.submitDomEditSuggestion(shareToken, {
        reviewer_identity_id: reviewerIdentity.id,
        frame_id: 'frame_homepage',
        page_url: currentUrl,
        selector: selectedEditElement.selector,
        operation_type: 'replace',
        proposed_value: proposedValue
      })

      setSelectedEditElement(null)
      setSelectedEditElementDetails(null)
      useUIStore.getState().addToast('Suggestion submitted for project owner review!', 'success')
    } catch (err: any) {
      setErrorMsg(err.message || 'Failed to submit suggestion. Please try again.')
    } finally {
      setSubmitting(false)
    }
  }
  const canUndo = useUndoRedoStore(state => state.canUndo)
  const canRedo = useUndoRedoStore(state => state.canRedo)
  const { fetchEdits, createEdit } = useDOMEditStore()
  const edits = useDOMEditStore(state => state.edits)
  const [manualPlacementMode, setManualPlacementMode] = useState(false)
  const [isHoveringOverlay, setIsHoveringOverlay] = useState(false)
  
  // Phase 4: Canonical Marker Store Integration
  const markers = Object.values(markersById).filter(m => !m.is_deleted)
  
  // Setup Realtime Sync
  const actor: { id: string; role: 'developer' | 'reviewer' } = !!shareToken 
    ? (reviewerIdentity ? { id: reviewerIdentity.id, role: 'reviewer' } : { id: 'anon', role: 'reviewer' })
    : { id: 'developer-user', role: 'developer' }

  const socketStatus = useSessionSocket(shouldConnectSocket ? sessionId : '', actor)

  useEffect(() => {
    if (actor && actor.id !== 'anon' && actor.id !== 'anon_dev') {
      console.log(`STAGE participant resolved [${actor.id}] [${actor.role}]`)
    }
  }, [actor.id, actor.role])

  // Drawer state & Drag controls
  const drawerDragControls = useDragControls()
  const [isDrawerOpen, setIsDrawerOpen] = useState(false)
  const [isSharePanelOpen, setIsSharePanelOpen] = useState(false)
  const [isMoreMenuOpen, setIsMoreMenuOpen] = useState(false)
  const [captureCtx, setCaptureCtx] = useState<CaptureContext | null>(null)
  const [manualCoords, setManualCoords] = useState({ x: 50, y: 50, px: 0, py: 0 })
  const [noteText, setNoteText] = useState('')
  const [issueType, setIssueType] = useState<IssueType>('layout')
  const [isIssueTypeManuallySet, setIsIssueTypeManuallySet] = useState(false)
  const [severity, setSeverity] = useState<Severity>('medium')
  const [statusVal, setStatusVal] = useState('new')
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [submitSuccess, setSubmitSuccess] = useState(false)
  const [showElementPreview, setShowElementPreview] = useState(true)
  
  // Phase 4 Feedback drawer state extensions
  const [issueTitle, setIssueTitle] = useState('')
  const [tags, setTags] = useState('')
  const [isListSidebarOpen, setIsListSidebarOpen] = useState(
    typeof window !== 'undefined' && window.innerWidth >= 768 ? !!shareToken : false
  )

  // Synchronize target marker from URL query or initialMarkerId prop
  useEffect(() => {
    if (typeof window === 'undefined') return
    const urlParams = new URLSearchParams(window.location.search)
    const targetMarkerId = initialMarkerId || urlParams.get('marker')
    if (targetMarkerId && targetMarkerId !== selectedMarkerId) {
      selectMarker(targetMarkerId)
    }
  }, [initialMarkerId])
  
  // Collapsible Evidence Panel States (Phase 3.5 Upgrade)
  const [inspectorPanelExpanded, setInspectorPanelExpanded] = useState(false)
  const [screenshotPanelExpanded, setScreenshotPanelExpanded] = useState(false)
  const [imgErrorId, setImgErrorId] = useState<string | null>(null)
  const [domPanelExpanded, setDomPanelExpanded] = useState(true)
  const [canvasPanelExpanded, setCanvasPanelExpanded] = useState(true)
  const [diagnosticsPanelExpanded, setDiagnosticsPanelExpanded] = useState(false)
  const [innerHTMLPanelExpanded, setInnerHTMLPanelExpanded] = useState(false)
  
  const [pendingRegionCaptureId, setPendingRegionCaptureId] = useState<string | null>(null)

  const [isDrawingModeActive, setIsDrawingModeActive] = useState(false)
  const { startOnboarding } = useOnboardingStore()
  const [annotatedScreenshotUrl, setAnnotatedScreenshotUrl] = useState<string | null>(null)
  const [annotationShapes, setAnnotationShapes] = useState<any[]>([])

  const [isRecapturing, setIsRecapturing] = useState<Record<string, boolean>>({})

  const needsRecaptureMap = useRef<Record<string, boolean>>({})

  const getIframeElement = useCallback((selector: string | null, xpath: string | null): Element | null => {
    if (!iframeRef.current) return null
    let doc: Document | null = null
    try {
      doc = iframeRef.current.contentDocument || iframeRef.current.contentWindow?.document || null
    } catch (_) {}

    if (!doc) return null
    let targetEl: Element | null = null
    if (selector && selector !== 'visual-canvas-context') {
      try { targetEl = doc.querySelector(selector); } catch (_) {}
    }
    if (!targetEl && xpath) {
      try {
        const result = doc.evaluate(xpath, doc, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null);
        targetEl = result.singleNodeValue as Element;
      } catch (_) {}
    }
    return targetEl
  }, [])

  const triggerScreenshotRecapture = useCallback(async (markerId: string) => {
    const marker = useMarkerStore.getState().markersById[markerId]
    if (!marker) return

    const screenshotMode = useScreenshotStore.getState().markerModes[markerId] || 'element'
    
    if (screenshotMode === 'region') {
      setPendingRegionCaptureId(markerId)
      useScreenshotStore.getState().setMode('region')
      setIsRecapturing(prev => ({ ...prev, [markerId]: false }))
      return
    }

    console.log(`[STAGE Recapture] triggering screenshot recapture for marker id=${markerId} mode=${screenshotMode}`)
    needsRecaptureMap.current[markerId] = true
    setIsRecapturing(prev => ({ ...prev, [markerId]: true }))

    const targetEl = getIframeElement(marker.target_selector, marker.target_xpath)

    let cropRect = undefined
    if (screenshotMode === 'element' && targetEl) {
      const bb = targetEl.getBoundingClientRect()
      cropRect = {
        x: bb.left || 0,
        y: bb.top || 0,
        width: bb.width || 0,
        height: bb.height || 0
      }
    }

    const { orchestrateScreenshot } = await import('@/utils/captureOrchestrator')

    try {
      const res = await orchestrateScreenshot(
        sessionId || '',
        marker.page_url || currentUrl,
        screenshotMode,
        cropRect,
        shareToken,
        iframeRef.current,
        targetEl
      )

      if (res && res.dataUrl) {
        console.log(`[STAGE Recapture] recapture successful for marker id=${markerId}`)
        await updateMarkerViaApi(markerId, { screenshot_url: res.dataUrl }, reviewerIdentity?.id)
        needsRecaptureMap.current[markerId] = false

        if (selectedMarkerId === markerId) {
          setCaptureCtx(prev => prev ? {
            ...prev,
            screenshot_data_url: res.dataUrl
          } : null)
        }
      }
    } catch (err: any) {
      console.error('[STAGE Recapture] recapture failed:', err)
    } finally {
      setIsRecapturing(prev => ({ ...prev, [markerId]: false }))
    }
  }, [sessionId, currentUrl, shareToken, reviewerIdentity, updateMarkerViaApi, selectedMarkerId, getIframeElement])

  const debouncedRecapture = useMemo(() => {
    return debounce((markerId: string) => {
      triggerScreenshotRecapture(markerId)
    }, 400)
  }, [triggerScreenshotRecapture])

  // Reset drawing states when selected marker changes
  useEffect(() => {
    setIsDrawingModeActive(false)
    setAnnotatedScreenshotUrl(null)
    setAnnotationShapes([])
  }, [selectedMarkerId])

  // Trigger recapture when screenshot panel is expanded and marker needs recapture
  useEffect(() => {
    if (screenshotPanelExpanded && selectedMarkerId && needsRecaptureMap.current[selectedMarkerId]) {
      triggerScreenshotRecapture(selectedMarkerId)
    }
  }, [screenshotPanelExpanded, selectedMarkerId, triggerScreenshotRecapture])

  const handleRegionConfirm = useCallback(async (rect: { x: number; y: number; width: number; height: number }) => {
    let id = pendingRegionCaptureId
    setPendingRegionCaptureId(null)
    
    useScreenshotStore.getState().setMode('element')

    // If there is no pending capture ID, it means the user clicked the "Take Screenshot" button directly.
    // We will create a new capture pin at the center of the region.
    if (!id) {
      const centerX = rect.x + rect.width / 2
      const centerY = rect.y + rect.height / 2

      let iframeLeft = 0
      let iframeTop = 0
      if (iframeRef.current) {
        const iRect = iframeRef.current.getBoundingClientRect()
        iframeLeft = iRect.left
        iframeTop = iRect.top
      }
      
      const vx = centerX - iframeLeft
      const vy = centerY - iframeTop
      const px = Math.round(vx + scrollPos.x)
      const py = Math.round(vy + scrollPos.y)
      
      const regionCtx: CaptureContext = {
        page_url: currentUrl,
        page_title: currentTitle,
        x: px,
        y: py,
        viewport_x: vx,
        viewport_y: vy,
        element_selector: '',
        element_text: '',
        element_tag: 'REGION',
        aria_label: null,
        aria_role: null,
        bounding_box: {
          x: rect.x - iframeLeft,
          y: rect.y - iframeTop,
          width: rect.width,
          height: rect.height,
          left: rect.x - iframeLeft,
          top: rect.y - iframeTop,
          right: rect.x - iframeLeft + rect.width,
          bottom: rect.y - iframeTop + rect.height
        } as any,
        xpath: '',
        renderer_type: normalizeRendererType(rendererType),
        canvas_context: null,
        screenshot_data_url: 'pending',
        screenshot_required: true,
        viewport: { width: window.innerWidth, height: window.innerHeight },
        scroll_position: { x: scrollPos.x, y: scrollPos.y },
        console_errors: [],
        network_errors: [],
        browser_info: null,
        issue_type_hint: 'other',
        created_via: 'manual',
        agent_version: '2.1.0',
        timestamp: new Date().toISOString(),
      }

      // Upsert and get ID
      const payload = normalizeCapturePayload(regionCtx as unknown as CapturePayload, currentUrl, currentTitle)
      if (!isMobileDevice) {
        useUIStore.getState().toggleCommandCenter(true)
      }
    }

    const captureId = id; // save for closure
    if (captureId) {
      setIsRecapturing(prev => ({ ...prev, [captureId]: true }))
    }

    import('@/utils/captureOrchestrator').then(({ orchestrateScreenshot }) => {
      orchestrateScreenshot(sessionId, currentUrl, 'region', rect, shareToken, iframeRef.current).then((res) => {
        window.postMessage({
          type: 'STAGE_UPDATE_SCREENSHOT',
          id: captureId,
          screenshotdataurl: res.dataUrl,
          screenshotsource: res.source,
          screenshotrequired: true
        }, '*')
      }).catch(err => {
        console.error('[AuditSurface] orchestration failed', err)
        if (captureId) {
          setIsRecapturing(prev => ({ ...prev, [captureId]: false }))
        }
      })
    })
  }, [pendingRegionCaptureId, sessionId, currentUrl, currentTitle, rendererType, shareToken])

  const handleRegionCancel = useCallback(() => {
    if (pendingRegionCaptureId) {
      setIsRecapturing(prev => ({ ...prev, [pendingRegionCaptureId]: false }))
    }
    setPendingRegionCaptureId(null)
    useScreenshotStore.getState().setMode('element')
  }, [pendingRegionCaptureId])


  const activeMarker = useMarkerStore(state => state.selectedMarkerId && state.markersById[state.selectedMarkerId] && !state.markersById[state.selectedMarkerId].is_deleted ? state.markersById[state.selectedMarkerId] : null)
  const isSubmitted = !!activeMarker
  const isResolved = activeMarker?.status === 'resolved'
  const isFailed = false
  const canMutate = activeMarker ? canCurrentActorMutateMarker(actor, activeMarker) : true
  const isFormReadOnly = (isResolved && statusVal === 'resolved') || !canMutate

  useEffect(() => {
    if (selectedMarkerId) {
      const marker = markersById[selectedMarkerId] || useMarkerStore.getState().markersById[selectedMarkerId]
      if (marker) {
        const existingMode = useScreenshotStore.getState().markerModes[selectedMarkerId] || 'element'
        useScreenshotStore.getState().setModeForMarker(selectedMarkerId, existingMode)

        setCaptureCtx({
          page_url: marker.page_url ?? '',
          page_title: marker.page_title ?? '',
          x: marker.page_x ?? 0,
          y: marker.page_y ?? 0,
          viewport_x: marker.viewport_x ?? 0,
          viewport_y: marker.viewport_y ?? 0,
          element_selector: marker.target_selector ?? '',
          element_text: marker.dom_text_excerpt ?? '',
          element_tag: marker.element_rect_json?.tagName ?? '',
          element_id: '',
          aria_label: marker.element_rect_json?.ariaLabel ?? null,
          aria_role: marker.element_rect_json?.ariaRole ?? null,
          bounding_box: null,
          xpath: marker.target_xpath ?? '',
          renderer_type: normalizeRendererType(marker.renderer_type),
          canvas_context: null,
          screenshot_data_url: marker.screenshot_url ?? null,
          screenshot_required: false,
          viewport: { width: marker.viewport_width ?? 1200, height: marker.viewport_height ?? 800 },
          scroll_position: { x: marker.scroll_x ?? 0, y: marker.scroll_y ?? 0 },
          console_errors: marker.console_errors_json ?? [],
          network_errors: marker.network_errors_json ?? [],
          browser_info: { browser: marker.browser ?? '', os: marker.os ?? '' },
          issue_type_hint: 'other',
          created_via: 'manual',
          agent_version: '2.0',
          timestamp: marker.created_at
        })
        setNoteText(marker.description ?? '')
        setSeverity((marker.priority ?? 'medium') as Severity)
        setStatusVal(marker.status ?? 'open')
        setIssueTitle(marker.title ?? '')

        const rawLoaded = String((marker as any).issue_type || (marker as any).issueType || (marker as any).category || '').trim().toLowerCase()
        const normalizedLoaded: IssueType | null = 
          rawLoaded.includes('copy') ? 'copy' :
          rawLoaded.includes('nav') ? 'navigation' :
          rawLoaded.includes('interact') ? 'interaction' :
          rawLoaded.includes('render') ? 'rendering' :
          (rawLoaded.includes('canvas') || rawLoaded.includes('webgl') || rawLoaded.includes('3d')) ? 'canvas_webgl' :
          rawLoaded.includes('layout') ? 'layout' :
          rawLoaded === 'other' ? 'other' : null

        if (normalizedLoaded && ISSUE_TYPES.some(t => t.value === normalizedLoaded)) {
          setIssueType(normalizedLoaded)
          setIsIssueTypeManuallySet(true)
        } else {
          const inferred = inferIssueType({
            element_tag: marker.element_rect_json?.tagName,
            element_selector: marker.target_selector,
            element_text: marker.dom_text_excerpt,
            aria_role: marker.element_rect_json?.ariaRole,
            aria_label: marker.element_rect_json?.ariaLabel,
            renderer_type: marker.renderer_type,
            console_errors: marker.console_errors_json,
            network_errors: marker.network_errors_json,
          }, marker.title, marker.description)
          setIssueType(inferred)
          setIsIssueTypeManuallySet(false)
        }

        setIsDrawerOpen(true)

        // Highlight element in iframe if selector or xpath available
        if (iframeRef.current?.contentWindow) {
          iframeRef.current.contentWindow.postMessage({
            type: 'STAGE_HIGHLIGHT_ELEMENT',
            selector: marker.target_selector,
            xpath: marker.target_xpath
          }, '*')
        }

        // If marker is on a different page URL, navigate iframe
        if (marker.page_url && marker.page_url !== currentUrl && !marker.page_url.startsWith('about:')) {
          handleSelectPage(marker.page_url)
        }
      }
    }
  }, [selectedMarkerId, markersById])

  // Save current active draft form state to localStorage
  useEffect(() => {
    if (selectedMarkerId && !isSubmitted && !isResolved) {
      const draftState = {
        activePinId: selectedMarkerId,
        issueTitle,
        noteText,
        issueType,
        severity,
        tags,
      }
      localStorage.setItem('stage_current_draft_form', JSON.stringify(draftState))
      console.log('[OBSERVABILITY] [DRAFT_SAVED] Current open draft form autosaved')
    } else if (!selectedMarkerId) {
      localStorage.removeItem('stage_current_draft_form')
    }
  }, [selectedMarkerId, issueTitle, noteText, issueType, severity, tags, isSubmitted, isResolved])

  // Restore current active draft form state from localStorage on mount/load
  useEffect(() => {
    if (typeof window !== 'undefined') {
      try {
        const saved = localStorage.getItem('stage_current_draft_form')
        if (saved) {
          const parsed = JSON.parse(saved)
          if (parsed && parsed.activePinId) {
            const markers = useMarkerStore.getState().markersById
            if (markers[parsed.activePinId] && !markers[parsed.activePinId].is_deleted) {
              if (useMarkerStore.getState().selectedMarkerId !== parsed.activePinId) {
                selectMarker(parsed.activePinId)
                setIsDrawerOpen(true)
              }
              setIssueTitle(parsed.issueTitle || '')
              setNoteText(parsed.noteText || '')
              setIssueType(parsed.issueType || 'other')
              setSeverity(parsed.severity || 'medium')
              setTags(parsed.tags || '')
              console.log('[OBSERVABILITY] [DRAFT_RESTORED] Restored open feedback draft from localStorage')
            }
          }
        }
      } catch (e) {
        console.error('[Draft Recovery] failed to restore current draft:', e)
      }
    }
  }, [])

  // Session / Heavy mode states
  const { setRendererType: setStoreRendererType, heavy_mode } = useSessionStore()
  const [isOverlayDelayed, setIsOverlayDelayed] = useState(false)

  // Delay overlay appearance by 1500ms after iframe load in heavy mode
  useEffect(() => {
    if (isLoading) {
      setIsOverlayDelayed(true)
    } else {
      if (heavy_mode) {
        const t = setTimeout(() => {
          setIsOverlayDelayed(false)
        }, 1500)
        return () => clearTimeout(t)
      } else {
        setIsOverlayDelayed(false)
      }
    }
  }, [isLoading, heavy_mode])

  // Heavy rendering states
  const [fps, setFps] = useState<number | null>(null)
  const [isStalled, setIsStalled] = useState(false)
  const [isPerformanceSafe, setIsPerformanceSafe] = useState(true)

  // Monitor frame rate for low-performance safe modes
  useEffect(() => {
    if (fps !== null && fps < 20) {
      setIsPerformanceSafe(false)
    } else if (fps !== null && fps >= 20) {
      setIsPerformanceSafe(true)
    }
  }, [fps])

  // A11y focus management for the Audit Feedback Drawer
  useEffect(() => {
    if (typeof window === 'undefined') return
    if (isDrawerOpen) {
      setTimeout(() => {
        const titleInput = document.querySelector('form input[type="text"], form input') as HTMLInputElement
        const textarea = document.querySelector('form textarea') as HTMLTextAreaElement
        if (titleInput) {
          titleInput.focus()
        } else if (textarea) {
          textarea.focus()
        } else {
          const closeBtn = document.querySelector('[aria-label="Close feedback drawer"]') as HTMLButtonElement
          if (closeBtn) closeBtn.focus()
        }
      }, 150)
    } else {
      const trigger = document.getElementById('leave-feedback-btn')
      if (trigger) {
        setTimeout(() => trigger.focus(), 150)
      }
    }
  }, [isDrawerOpen])

  // Escape key support to dismiss feedback drawer
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      // Ignore if typing in input
      const target = e.target as HTMLElement
      if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA') return

      if (e.key === 'Escape' && isDrawerOpen) {
        setIsDrawerOpen(false)
        setCaptureCtx(null)
      }

      if (e.key.toLowerCase() === 'e') {
        useScreenshotStore.getState().setMode('element')
      } else if (e.key.toLowerCase() === 'f') {
        useScreenshotStore.getState().setMode('fullpage')
      } else if (e.key.toLowerCase() === 'r') {
        useScreenshotStore.getState().setMode('region')
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [isDrawerOpen])

  useEffect(() => {
    let t: any;
    if (isLoading) {
      t = setTimeout(() => {
        setIsStalled(true)
      }, 10000)
    } else {
      setIsStalled(false)
    }
    return () => clearTimeout(t)
  }, [isLoading])

  // Boot timer for iframe
  useEffect(() => {
    if (!currentUrl) return
    if (!isLoading) {
      setBootTimeout(false)
      return
    }
    
    const timer = setTimeout(() => {
      if (isLoading && !iframeReady) {
        setBootTimeout(true)
      }
    }, 10000)
    
    return () => clearTimeout(timer)
  }, [currentUrl, isLoading, iframeReady])

  // Fetch session URL on mount to avoid race conditions with iframe postMessage
  useEffect(() => {
    if (!sessionId) return

    let active = true

    // Eagerly prime currentUrl and proxy URL if initialUrl is supplied (sub-200ms mount)
    if (initialUrl && !currentUrl) {
      console.log('[AuditSurface Init] Immediately priming currentUrl from initialUrl prop:', initialUrl)
      setCurrentUrl(initialUrl)
      setInitialProxyUrl(getProxyPageUrl(API_BASE, sessionId, initialUrl, shareToken))
    }

    async function loadInitialUrl() {
      try {
        // First try getting session details, passing shareToken to avoid 401 redirects
        const session = await api.sessions.getSession(sessionId, shareToken)
        if (!active) return

        if (session && session.current_page_url) {
          if (session.current_page_url !== currentUrl) {
            console.log('[AuditSurface Init] Initializing currentUrl from session:', session.current_page_url)
            setCurrentUrl(session.current_page_url)
            setInitialProxyUrl(getProxyPageUrl(API_BASE, sessionId, session.current_page_url, shareToken))
          }
          return
        }

        // If session current_page_url is empty, fetch visits
        const visits = await api.sessions.getVisits(sessionId)
        if (!active) return

        if (Array.isArray(visits) && visits.length > 0) {
          const sorted = [...visits].sort((a, b) => (a.page_order || 0) - (b.page_order || 0))
          if (sorted[0].page_url !== currentUrl) {
            console.log('[AuditSurface Init] Initializing currentUrl from visits:', sorted[0].page_url)
            setCurrentUrl(sorted[0].page_url)
            setInitialProxyUrl(getProxyPageUrl(API_BASE, sessionId, sorted[0].page_url, shareToken))
          }
          return
        }

        // Fallback: use initialUrl prop if provided (prevents auth 401/403 for public reviews), else fetch project
        if (initialUrl) {
          if (!currentUrl) {
            console.log('[AuditSurface Init] Initializing currentUrl from initialUrl prop:', initialUrl)
            setCurrentUrl(initialUrl)
            setInitialProxyUrl(getProxyPageUrl(API_BASE, sessionId, initialUrl, shareToken))
          }
        } else if (projectId) {
          const project = await api.projects.get(projectId)
          if (!active) return
          if (project && project.url && project.url !== currentUrl) {
            console.log('[AuditSurface Init] Initializing currentUrl from project:', project.url)
            setCurrentUrl(project.url)
            setInitialProxyUrl(getProxyPageUrl(API_BASE, sessionId, project.url, shareToken))
          } else if (!currentUrl) {
            setInitialProxyUrl(getProxyPageUrl(API_BASE, sessionId, null, shareToken))
          }
        } else if (!currentUrl) {
          setInitialProxyUrl(getProxyPageUrl(API_BASE, sessionId, null, shareToken))
        }
      } catch (err) {
        console.error('[AuditSurface Init] Failed to resolve initial page URL:', err)
        if (!initialProxyUrl && !currentUrl) {
          if (initialUrl) {
            setCurrentUrl(initialUrl)
            setInitialProxyUrl(getProxyPageUrl(API_BASE, sessionId, initialUrl, shareToken))
          } else {
            setInitialProxyUrl(getProxyPageUrl(API_BASE, sessionId, null, shareToken))
          }
        }
      }
    }

    loadInitialUrl()

    return () => {
      active = false
    }
  }, [sessionId, projectId, shareToken, API_BASE])

  // Removed legacy hydration useEffect since useMarkerStore.loadSessionMarkers handles this canonical list

  // proxyUrl is null until loadInitialUrl resolves — never falls back to ''
  // so the iframe is never mounted with src="" or src="/proxy/session/{id}"
  const proxyUrl: string | null = initialProxyUrl

  const handleSelectPage = useCallback((url: string) => {
    setReadinessState('document-loading')
    setFailedAssets([])
    if (iframeRef.current) {
      const newSrc = getProxyPageUrl(API_BASE, sessionId, url, shareToken)
      if (newSrc) iframeRef.current.src = newSrc
    }
  }, [sessionId, shareToken, API_BASE])

  // ─── Notify agent when feedback mode changes ──────────────────────────────
  const notifyAgent = useCallback((active: boolean) => {
    if (iframeRef.current?.contentWindow) {
      iframeRef.current.contentWindow.postMessage(
        { type: 'STAGE_TOGGLE_MARKER_MODE', active },
        '*'
      )
    }
  }, [])

  // ─── Notify agent when edit mode changes ──────────────────────────────────
  const notifyEditMode = useCallback((active: boolean) => {
    if (iframeRef.current?.contentWindow) {
      iframeRef.current.contentWindow.postMessage(
        { type: 'STAGE_SET_EDIT_MODE', active },
        '*'
      )
    }
  }, [])

  // Per-element-per-property debounce timer map for 400ms persistence writes
  const domEditDebounceMap = useRef<Map<string, NodeJS.Timeout>>(new Map())

  // ─── Step 6: Undo & Redo Handlers ─────────────────────────────────────────
  const handleUndo = useCallback(() => {
    const action = useUndoRedoStore.getState().undo()
    if (!action) return

    // 1. Live DOM Reversion via postMessage
    iframeRef.current?.contentWindow?.postMessage({
      type: 'STAGE_PREVIEW_STYLE_MUTATION',
      selector: action.selector,
      property: action.property,
      value: action.oldValue || ''
    }, '*')

    // 2. Persist reverted state to backend
    useDOMEditStore.getState().createEdit(sessionId, {
      session_id: sessionId,
      selector: action.selector,
      property: action.property,
      old_value: action.newValue,
      new_value: action.oldValue || '',
      element_tag: action.elementTag,
      page_url: action.pageUrl
    }, shareToken).catch((err) => {
      console.error('[DOMEdit Undo Persistence Failure]', err)
      useUIStore.getState().addToast('Undo not saved, retrying...', 'error')
    })
  }, [sessionId, shareToken])

  const handleRedo = useCallback(() => {
    const action = useUndoRedoStore.getState().redo()
    if (!action) return

    // 1. Live DOM Re-application via postMessage
    iframeRef.current?.contentWindow?.postMessage({
      type: 'STAGE_PREVIEW_STYLE_MUTATION',
      selector: action.selector,
      property: action.property,
      value: action.newValue
    }, '*')

    // 2. Persist forward state to backend
    useDOMEditStore.getState().createEdit(sessionId, {
      session_id: sessionId,
      selector: action.selector,
      property: action.property,
      old_value: action.oldValue,
      new_value: action.newValue,
      element_tag: action.elementTag,
      page_url: action.pageUrl
    }, shareToken).catch((err) => {
      console.error('[DOMEdit Redo Persistence Failure]', err)
      useUIStore.getState().addToast('Redo not saved, retrying...', 'error')
    })
  }, [sessionId, shareToken])

  // ─── Step 6: Keyboard Shortcut Listener (Ctrl+Z / Ctrl+Shift+Z / Cmd+Z / Cmd+Y) ──
  useEffect(() => {
    if (canvasMode !== 'edit') return

    const handleKeyDown = (e: KeyboardEvent) => {
      const isCmdOrCtrl = e.metaKey || e.ctrlKey
      if (!isCmdOrCtrl) return

      const key = e.key.toLowerCase()

      if (key === 'z') {
        e.preventDefault()
        if (e.shiftKey) {
          handleRedo()
        } else {
          handleUndo()
        }
      } else if (key === 'y') {
        e.preventDefault()
        handleRedo()
      }
    }

    window.addEventListener('keydown', handleKeyDown, true)
    return () => window.removeEventListener('keydown', handleKeyDown, true)
  }, [canvasMode, handleUndo, handleRedo])

  // ─── Step 6: Reset Section & Reset All Handlers (Single Batched Operations) ──
  const handleResetSection = useCallback((selector: string, sectionProperties: string[]) => {
    // 1. Single batched live DOM reset via postMessage
    iframeRef.current?.contentWindow?.postMessage({
      type: 'STAGE_RESET_SECTION_STYLES',
      selector,
      sectionProperties
    }, '*')

    // 2. Single batched backend update/delete for section properties
    const edits = useDOMEditStore.getState().edits
    const matchingEdits = edits.filter(e => e.selector === selector && sectionProperties.includes(e.property))
    
    matchingEdits.forEach(edit => {
      useDOMEditStore.getState().deleteEdit(sessionId, edit.id).catch(err => {
        console.error('[DOMEdit Reset Section Failure]', err)
      })
    })
  }, [sessionId])

  const handleResetElementAll = useCallback((selector: string) => {
    // 1. Single batched live DOM reset via postMessage
    iframeRef.current?.contentWindow?.postMessage({
      type: 'STAGE_RESET_ELEMENT_STYLES',
      selector
    }, '*')

    // 2. Single batched backend delete for all element edits
    const edits = useDOMEditStore.getState().edits
    const matchingEdits = edits.filter(e => e.selector === selector)
    
    matchingEdits.forEach(edit => {
      useDOMEditStore.getState().deleteEdit(sessionId, edit.id).catch(err => {
        console.error('[DOMEdit Reset All Failure]', err)
      })
    })
  }, [sessionId])

  // ─── Step 7: Generic Multi-Property Live Preview & Debounced Persistence Pipeline ───
  const handlePropertyChange = useCallback((selector: string, property: string, valueStr: string) => {
    // 1. Instant live visual preview via postMessage
    if (iframeRef.current?.contentWindow) {
      iframeRef.current.contentWindow.postMessage(
        {
          type: 'STAGE_PREVIEW_STYLE_MUTATION',
          selector,
          property,
          value: valueStr
        },
        '*'
      )
    }

    // 2. Push action to Undo/Redo Store (Step 6 System)
    useUndoRedoStore.getState().pushAction({
      selector,
      property,
      oldValue: '',
      newValue: valueStr,
      pageUrl: currentUrl,
      elementTag: selectedEditElement?.tag || 'element'
    })

    // 3. Debounced persistence write (400ms per selector+property+url)
    const key = `${selector}::${property}::${currentUrl}`
    if (domEditDebounceMap.current.has(key)) {
      clearTimeout(domEditDebounceMap.current.get(key)!)
    }

    const timer = setTimeout(() => {
      domEditDebounceMap.current.delete(key)

      const elementTag = selectedEditElement?.tag || 'element'
      const payload = {
        session_id: sessionId,
        selector,
        property,
        old_value: '',
        new_value: valueStr,
        element_tag: elementTag.toUpperCase(),
        element_text: '',
        page_url: currentUrl
      }

      // Optimistic write using existing write queue (apiQueue)
      useDOMEditStore.getState().createEdit(sessionId, payload, shareToken).catch((err) => {
        console.error('[DOMEdit Persistence Failure]', err)
        useUIStore.getState().addToast('Edit not saved, retrying...', 'error')
      })
    }, 400)

    domEditDebounceMap.current.set(key, timer)
  }, [currentUrl, selectedEditElement?.tag, sessionId, shareToken])

  useEffect(() => {
    if (canvasMode === 'edit') {
      notifyAgent(false)
      notifyEditMode(true)
    } else {
      notifyEditMode(false)
      notifyAgent(feedbackModeActive)
    }
  }, [canvasMode, feedbackModeActive, isLoading, notifyAgent, notifyEditMode])

  // ─── Open feedback drawer with context ───────────────────────────────────
  const openFeedbackDrawer = useCallback((ctx: any) => {
    selectMarker(null)
    setCaptureCtx(ctx)
    setIsDrawerOpen(true)
    setNoteText('')
    setIssueTitle('')
    const inferred = inferIssueType(ctx)
    setIssueType(inferred)
    setIsIssueTypeManuallySet(false)
    setSeverity('medium')
    setStatusVal('new')
  }, [selectMarker])

  function normalizeStageMessageType(type: unknown): string {
    const value = String(type || "");
    const aliases: Record<string, string> = {
      STAGEPAGELOAD: "STAGE_PAGE_LOAD",
      STAGE_PERFORMANCE_UPDATE: "STAGE_PERFORMANCE_UPDATE",
      STAGEPERFORMANCEUPDATE: "STAGE_PERFORMANCE_UPDATE",
      STAGERENDERERDETECTED: "STAGE_RENDERER_DETECTED",
      STAGE_RENDERER_DETECTED: "STAGE_RENDERER_DETECTED",
      STAGESITEREADY: "STAGE_SITE_READY",
      STAGE_SITE_READY: "STAGE_SITE_READY",
      STAGEWEBGLFAILED: "STAGE_WEBGL_FAILED",
      STAGE_WEBGL_FAILED: "STAGE_WEBGL_FAILED",
      STAGE_WEBGL_CONTEXT_LOST: "STAGE_WEBGL_CONTEXT_LOST",
      STAGE_WEBGL_CONTEXT_RESTORED: "STAGE_WEBGL_CONTEXT_RESTORED",
      STAGE_ASSET_ERROR: "STAGE_ASSET_ERROR",
      STAGE_DIAGNOSTIC: "STAGE_DIAGNOSTIC",
    };
    return aliases[value] || value;
  }

  // ─── Listen for messages from the agent ──────────────────────────────────
  useEffect(() => {
    const handleAgentMessage = async (event: MessageEvent) => {
      const data = event.data
      if (!data || typeof data !== 'object') return

      const rawType = data.type
      const type = normalizeStageMessageType(rawType)

      switch (type) {
        case 'STAGE_EDIT_ELEMENT_SELECTED':
          setSelectedEditElement({ tag: data.tag || '', selector: data.selector || '' })
          setSelectedEditElementDetails({
            outerHTML: data.outerHTML || '',
            innerText: data.innerText || '',
            computedStyles: data.computedStyles || {}
          })
          break

        case 'STAGE_EDIT_ELEMENT_DESELECTED':
          setSelectedEditElement(null)
          setSelectedEditElementDetails(null)
          break
        case 'STAGE_PAGE_LOAD':
          setCurrentUrl(data.url)
          setCurrentTitle(data.title || '')
          setScrollPos({ x: data.scrollX || 0, y: data.scrollY || 0 })
          setRendererType(data.rendererType || 'dom')
          useSessionStore.getState().setRendererType(data.rendererType || 'dom')
          setReadinessState(current => {
            if (current === 'document-loaded' || current === 'document-loading' || current === 'idle') {
              return 'agent-ready'
            }
            return current
          })
          setPageHistory(prev => {
            if (prev.length > 0 && prev[prev.length - 1].url === data.url) return prev
            return [...prev, { url: data.url, title: data.title || '', rendererType: data.rendererType || 'dom' }]
          })
          setRefreshTrigger(prev => prev + 1)
          if (onPageChanged) onPageChanged(data.url, data.title || '')
          break

        case 'STAGE_PERFORMANCE_UPDATE':
          setFps(Number(data.fps) || null)
          break

        case 'STAGE_RENDERER_CHANGED':
          setRendererType(data.rendererType || 'dom')
          useSessionStore.getState().setRendererType(data.rendererType || 'dom')
          break

        case 'STAGE_RENDERER_DETECTED': {
          const rType = data.rendererType || data.renderer_type || 'dom'
          const hCanvas = data.hasCanvas !== undefined ? data.hasCanvas : !!data.has_canvas
          const cCount = data.canvasCount !== undefined ? data.canvasCount : Number(data.canvas_count || 0)
          const rDetected = data.rafDetected !== undefined ? data.rafDetected : !!data.raf_detected
          const tDetected = data.threeDetected !== undefined ? data.threeDetected : !!data.three_detected

          if (sessionId) {
            try {
              api.sessions.updateRenderer(sessionId, {
                renderer_type: rType,
                has_canvas: hCanvas,
                canvas_count: cCount,
                raf_detected: rDetected,
                three_detected: tDetected,
              }).catch(err => console.error('[AuditSurface] Failed to update session renderer in backend:', err));
            } catch (err) {
              console.error('[AuditSurface] API call failed:', err);
            }
          }
          
          useSessionStore.getState().setRendererType(rType);
          setRendererType(rType);

          // Read heavy_mode flag from agent
          if (data.heavy_mode !== undefined || data.heavymode !== undefined) {
            const isHeavy = Boolean(data.heavy_mode || data.heavymode);
            setIsHeavyMode(isHeavy);
            useSessionStore.getState().setHeavyMode(isHeavy);
          }

          // Resize event injection after 1000ms delay in heavy mode
          if (rType !== 'dom') {
            setTimeout(() => {
              try {
                let isSameOrigin = false;
                try {
                  if (iframeRef.current?.contentWindow) {
                    const doc = iframeRef.current.contentWindow.document;
                    isSameOrigin = !!doc;
                  }
                } catch (e) {
                  isSameOrigin = false;
                }

                if (isSameOrigin) {
                  iframeRef.current?.contentWindow?.dispatchEvent(new Event('resize'));
                }
                window.dispatchEvent(new Event('resize'));
              } catch (err) {
                console.error('[AuditSurface] Failed to dispatch resize event to iframe:', err);
              }
            }, 1000);
          }
          break
        }

        case 'STAGE_SITE_READY': {
          const incomingRenderer = data.rendererType || data.renderer_type || rendererType || 'dom'
          const isHeavyRenderer = Boolean(data.heavymode !== undefined ? data.heavymode : data.heavy_mode) || ['webgl', 'webgl2', 'threejs', 'canvas', 'mixed'].includes(String(incomingRenderer).toLowerCase())
          if (data.heavy_mode !== undefined || data.heavymode !== undefined) {
            setIsHeavyMode(isHeavyRenderer);
            useSessionStore.getState().setHeavyMode(isHeavyRenderer);
          }
          if (sessionId && incomingRenderer) {
            try { sessionStorage.setItem(`stage_session_renderer_${sessionId}`, incomingRenderer); } catch (_) {}
          }
          
          const degraded = Boolean(data.degraded)
          if (feedbackModeActive && canvasMode === 'comment') {
            notifyAgent(true)
          }
          if (isHeavyRenderer) {
            console.debug(`[STAGE Readiness] Delaying site-ready transition by 750ms for heavy renderer: ${incomingRenderer}`)
            setTimeout(() => {
              setReadinessState(degraded ? 'degraded-ready' : 'site-ready')
            }, 750)
          } else {
            setReadinessState(degraded ? 'degraded-ready' : 'site-ready')
          }
          break;
        }

        case 'STAGE_WEBGL_FAILED':
        case 'STAGE_WEBGL_CONTEXT_LOST': {
          console.warn('[AuditSurface] WebGL context creation failed or context lost in proxied site. 3D layers may be degraded.')
          setReadinessState('degraded-ready')
          addToast('WebGL rendering is unavailable. DOM auditing remains available.', 'info')
          break;
        }

        case 'STAGE_WEBGL_CONTEXT_RESTORED': {
          console.info('[AuditSurface] WebGL context restored in proxied site.')
          break;
        }

        case 'STAGE_SITE_NOT_MOBILE_OPTIMIZED': {
          console.warn('[AuditSurface] Target site is not mobile-optimized:', data.payload)
          setSiteNotMobileOptimized(data.payload || {})
          break;
        }

        case 'STAGE_OPEN_NEW_TAB': {
          console.log('[STAGE Parent] Received STAGE_OPEN_NEW_TAB:', data.payload)
          const targetUrl = data.payload?.url || data.url
          if (targetUrl) {
            if (data.payload?.sessionId && data.payload.sessionId !== sessionId) break;
            setCurrentUrl(targetUrl)
            api.sessions.recordVisit(
              sessionId,
              targetUrl,
              'New Tab',
              undefined,
              shareToken
            ).then(() => {
              handleSelectPage(targetUrl)
              setRefreshTrigger(prev => prev + 1)
            }).catch(err => {
              console.error('[STAGE Parent] Failed to record new tab visit:', err)
              handleSelectPage(targetUrl)
            })
          }
          break
        }

        case 'STAGE_NAV':
          try {
            api.sessions.recordVisit(
              sessionId,
              data.page_url,
              data.page_title || '',
              data.referrer_url || undefined,
              shareToken
            ).then(() => {
              setRefreshTrigger(prev => prev + 1)
            }).catch(err => {
              console.error('[AuditSurface] Background page visit recording failed:', err)
            })

            // For non-SPA navigations (full page links), reload the iframe through the proxy.
            // For SPA pushState-style nav (is_spa=true), the iframe already loaded the new content
            // via history.pushState so only update URL/title state.
            if (!data.is_spa && !data.isspa) {
              setReadinessState('document-loading')
              if (iframeRef.current) {
                const newSrc = getProxyPageUrl(API_BASE, sessionId, data.page_url, shareToken)
                if (newSrc) iframeRef.current.src = newSrc
              }
            }

            setCurrentUrl(data.page_url)
            if (data.page_title) {
              setCurrentTitle(data.page_title)
            }
            setPageHistory(prev => {
              if (prev.length > 0 && prev[prev.length - 1].url === data.page_url) return prev
              return [...prev, { url: data.page_url, title: data.page_title || '', rendererType: 'dom' }]
            })
            if (onPageChanged) onPageChanged(data.page_url, data.page_title || '')
          } catch (err) {
            console.error('[AuditSurface] STAGE_NAV failed:', err)
          }
          break

        case 'STAGE_PAGE_UNLOAD':
          setReadinessState('document-loading')
          setFailedAssets([])
          setScrollPos({ x: 0, y: 0 })
          break

        case 'STAGE_ASSET_ERROR':
          if (data.url) {
            setFailedAssets(prev => {
              if (prev.some(a => a.url === data.url)) return prev
              return [...prev, { url: data.url, critical: !!data.critical }]
            })
          }
          break

        case 'STAGE_ASSET_DEGRADED':
          if (data.url) {
            setDegradedAssets(prev => {
              if (prev.some(a => a.url === data.url)) return prev
              return [...prev, { url: data.url, tagName: data.tagName || 'unknown' }]
            })
          }
          break

        // ── Open feedback drawer — canonical handler (normalizes payload) ───
        case 'STAGEOPENFEEDBACKDRAWER':
        case 'STAGE_OPEN_FEEDBACK_DRAWER': {
          const rawData = data.payload ? { ...data, ...data.payload } : data
          const normalized = normalizeCapturePayload(rawData, currentUrl, currentTitle)

          // If it's an existing marker, select it and open the drawer
          const existingMarker = useMarkerStore.getState().markersById[normalized.id]
          if (existingMarker && !existingMarker.is_deleted) {
            console.log(`[Markers] opened existing marker id=${normalized.id}`)
            selectMarker(normalized.id)
            setIsDrawerOpen(true)
            if (!isMobileDevice) {
              useUIStore.getState().toggleCommandCenter(true)
            }
            break
          }

          // Compute coordinates
          const coords = normalizeMarkerCoordinates(normalized)
          normalized.displayX = coords.displayX
          normalized.displayY = coords.displayY
          normalized.pageX = coords.pageX
          normalized.pageY = coords.pageY

          console.log(`[Markers] opening feedback drawer at x=${normalized.displayX} y=${normalized.displayY}`)

          const safeRendererType = normalizeRendererType(normalized.rendererType || rendererType || 'dom')
          const safeAnchorKind = normalized.anchorKind || (normalized.target?.selector ? 'dom-relative' : 'viewport-absolute')

          const rawAnchor = rawData.canonical_anchor || rawData.canonicalAnchor || {}
          const rawOffsetX = normalized.offsetXRatio ?? rawData.offset_x_ratio ?? rawData.offsetXRatio ?? rawAnchor.offset_x_ratio ?? rawAnchor.offsetXRatio ?? null
          const rawOffsetY = normalized.offsetYRatio ?? rawData.offset_y_ratio ?? rawData.offsetYRatio ?? rawAnchor.offset_y_ratio ?? rawAnchor.offsetYRatio ?? null
          const extractedOffsetX = rawOffsetX !== null && rawOffsetX !== undefined && !isNaN(Number(rawOffsetX)) ? Math.max(0, Math.min(1, Number(rawOffsetX))) : 0.5
          const extractedOffsetY = rawOffsetY !== null && rawOffsetY !== undefined && !isNaN(Number(rawOffsetY)) ? Math.max(0, Math.min(1, Number(rawOffsetY))) : 0.5

          const iframeViewportX = normalized.coordinates?.clientX ?? (typeof rawData.viewport_x === 'number' ? rawData.viewport_x : (typeof rawData.click?.client_x === 'number' ? rawData.click.client_x : (typeof rawData.click?.viewport_x === 'number' ? rawData.click.viewport_x : coords.clientX)))
          const iframeViewportY = normalized.coordinates?.clientY ?? (typeof rawData.viewport_y === 'number' ? rawData.viewport_y : (typeof rawData.click?.client_y === 'number' ? rawData.click.client_y : (typeof rawData.click?.viewport_y === 'number' ? rawData.click.viewport_y : coords.clientY)))
          const capPageX = normalized.coordinates?.pageX ?? normalized.pageX ?? coords.pageX
          const capPageY = normalized.coordinates?.pageY ?? normalized.pageY ?? coords.pageY

          // Build context for the feedback drawer
          const newCaptureCtx: CaptureContext = {
            page_url: normalized.pageUrl || currentUrl,
            page_title: normalized.pageTitle || currentTitle,
            x: capPageX,
            y: capPageY,
            displayX: normalized.displayX,
            displayY: normalized.displayY,
            viewport_x: iframeViewportX,
            viewport_y: iframeViewportY,
            offset_x_ratio: extractedOffsetX,
            offset_y_ratio: extractedOffsetY,
            element_selector: normalized.selector || normalized.target?.selector || '',
            element_text: normalized.target?.text || normalized.dom_text_excerpt || '',
            element_tag: normalized.target?.tagName || 'ELEMENT',
            element_id: '',
            aria_label: normalized.target?.ariaLabel || null,
            aria_role: normalized.target?.ariaRole || null,
            bounding_box: normalized.boundingBox || null,
            xpath: normalized.xpath || normalized.target?.xpath || '',
            renderer_type: safeRendererType,
            canvas_context: normalized.canvas_context || null,
            screenshot_data_url: null,
            screenshot_required: false,
            viewport: {
              width: normalized.viewportWidth || window.innerWidth,
              height: normalized.viewportHeight || window.innerHeight
            },
            scroll_position: {
              x: normalized.scrollX ?? normalized.viewport?.scrollX ?? 0,
              y: normalized.scrollY ?? normalized.viewport?.scrollY ?? 0
            },
            console_errors: normalized.console_errors ?? (normalized as any).consoleErrors ?? [],
            network_errors: normalized.network_errors ?? (normalized as any).networkErrors ?? [],
            browser_info: {
              browser: normalized.browser_info?.browser || (typeof navigator !== 'undefined' ? navigator.userAgent : ''),
              os: normalized.browser_info?.os || (typeof navigator !== 'undefined' ? navigator.platform : '')
            },
            issue_type_hint: 'other',
            created_via: 'manual',
            agent_version: '2.0',
            timestamp: new Date().toISOString()
          }

          // Open drawer instantly without network latency or blocking API queues
          selectMarker(null)
          setCaptureCtx(newCaptureCtx)
          setResolvedPositions(prev => ({
            ...prev,
            __draft_pin__: {
              clientX: iframeViewportX,
              clientY: iframeViewportY,
              pageX: capPageX,
              pageY: capPageY,
              source: 'initial_click'
            }
          }))
          setNoteText('')
          setIssueTitle('')
          setSubmitError(null)
          setSubmitSuccess(false)
          const inferred = inferIssueType(newCaptureCtx)
          setIssueType(inferred)
          setIsIssueTypeManuallySet(false)
          setSeverity('medium')
          setStatusVal('open')
          setIsDrawerOpen(true)
          if (!isMobileDevice) {
            useUIStore.getState().toggleCommandCenter(true)
          }

          // Trigger asynchronous background screenshot for drawer preview
          const { screenshotMode } = useScreenshotStore.getState()
          let cropRect = undefined
          if (screenshotMode === 'element' && normalized.boundingBox) {
            const bb = normalized.boundingBox as any
            cropRect = { x: bb.left || bb.x || 0, y: bb.top || bb.y || 0, width: bb.width || 0, height: bb.height || 0 }
          }

          import('@/utils/captureOrchestrator').then(({ orchestrateScreenshot, createDetailedPlaceholderScreenshot }) => {
            orchestrateScreenshot(sessionId, newCaptureCtx.page_url, screenshotMode, cropRect, shareToken, iframeRef.current)
              .then((res) => {
                useScreenshotStore.getState().setScreenshotState('success', res.dataUrl, res.source, null)
                setCaptureCtx(prev => prev ? { ...prev, screenshot_data_url: res.dataUrl } : null)
              })
              .catch((err) => {
                const fallbackPng = createDetailedPlaceholderScreenshot({
                  url: newCaptureCtx.page_url,
                  title: newCaptureCtx.page_title,
                  tag: newCaptureCtx.element_tag,
                  selector: newCaptureCtx.element_selector,
                  reason: err.message || String(err),
                  timestamp: new Date().toISOString()
                })
                useScreenshotStore.getState().setScreenshotState('failed', fallbackPng, 'placeholder-error', err.message || String(err))
                setCaptureCtx(prev => prev ? { ...prev, screenshot_data_url: fallbackPng } : null)
              })
          }).catch(console.error)

          break
        }

        case 'STAGE_CREATE_MARKER': {
          if (isReviewerGateOpen) return
          if (!!shareToken && !reviewerIdentity) {
            console.warn('[AuditSurface] Cannot create marker without reviewer identity')
            return
          }
          
          try {
            const newMarker = await createMarkerViaApi(sessionId, {
              project_id: projectId,
              anchor_kind: data.anchor_kind,
              page_url: data.page_url,
              page_title: data.page_title,
              target_selector: data.target_selector,
              target_xpath: data.target_xpath,
              dom_text_excerpt: data.dom_text_excerpt,
              offset_x_ratio: data.offset_x_ratio,
              offset_y_ratio: data.offset_y_ratio,
              viewport_x: data.viewport_x,
              viewport_y: data.viewport_y,
              page_x: data.page_x,
              page_y: data.page_y,
              viewport_width: data.viewport_width,
              viewport_height: data.viewport_height,
              element_rect_json: data.element_rect_json,
              scroll_x: data.scroll_x,
              scroll_y: data.scroll_y,
              canvas_id: data.canvas_id,
              renderer_type: normalizeRendererType(data.renderer_type),
              browser: data.browser || (typeof navigator !== 'undefined' ? navigator.userAgent : null),
              os: data.os || (typeof navigator !== 'undefined' ? navigator.platform : null),
              device_pixel_ratio: data.device_pixel_ratio || (typeof window !== 'undefined' ? window.devicePixelRatio : 1),
              console_errors_json: data.console_errors_json || data.console_errors || null,
              network_errors_json: data.network_errors_json || data.network_errors || null,
            }, reviewerIdentity?.id)
            
            const { screenshotMode } = useScreenshotStore.getState()
            useScreenshotStore.getState().setModeForMarker(newMarker.id, screenshotMode)

            // Select and open Drawer (we can still use the legacy UI for the drawer if not yet refactored)
            selectMarker(newMarker.id)
            
            // We could optionally also add it to legacy CaptureStore to keep old UI working
            // For now we just rely on MarkerStore
            console.log('[AuditSurface] Created canonical marker:', newMarker.id)
            
          } catch (err: any) {
             console.error('[AuditSurface] Failed to create canonical marker:', err)
             setSubmitError(err.message || 'Failed to place marker')
          }
          break
        }

        case 'STAGE_UPDATE_SCREENSHOT': {
          if (data.id) {
            setIsRecapturing(prev => ({ ...prev, [data.id]: false }))
            const existing = useMarkerStore.getState().markersById[data.id]
            if (existing && !existing.is_deleted) {
              useMarkerStore.getState().updateMarkerViaApi(data.id, { screenshot_url: data.screenshotdataurl }, reviewerIdentity?.id).catch(console.error)
              if (useMarkerStore.getState().selectedMarkerId === data.id) {
                setCaptureCtx(prev => prev ? {
                  ...prev,
                  screenshot_data_url: data.screenshotdataurl,
                  screenshottype: data.screenshottype || 'viewport',
                  screenshotttype: data.screenshotttype || 'viewport',
                  screenshotsource: data.screenshotsource || 'local',
                  screenshottimestamp: data.screenshottimestamp,
                } : null)
              }
            }
          }
          break
        }

        case 'STAGE_SCROLL': {
          const sx = data.scrollX || 0
          const sy = data.scrollY || 0
          setScrollPos({ x: sx, y: sy })
          if (iframeRef.current?.contentWindow) {
            const currentMarkers = Object.values(useMarkerStore.getState().markersById).filter(
              (m) => !m.is_deleted
            )
            if (currentMarkers.length > 0) {
              iframeRef.current.contentWindow.postMessage(
                {
                  type: 'STAGE_RESOLVE_PINS',
                  markers: currentMarkers.map((m) => ({
                    id: m.id,
                    selector: m.target_selector,
                    xpath: m.target_xpath,
                    boundingBox: m.element_rect_json,
                    pageX: m.page_x,
                    pageY: m.page_y,
                    textSnippet: m.anchor_text_snippet,
                  })),
                },
                '*'
              )
            }
          }
          break
        }

        case 'STAGE_RESIZE':
          console.log(`[STAGE Frame] Resize event: ${data.width}x${data.height}`)
          break

        case 'STAGE_PINS_RESOLVED': {
          console.log(`[STAGE Pin] recomputed ${data.resolvedPins?.length} markers`)
          
          data.resolvedPins?.forEach((p: any) => {
            if (needsRecaptureMap.current[p.id]) {
              triggerScreenshotRecapture(p.id)
            }
          })

          setResolvedPositions(prev => {
            const next = { ...prev }
            data.resolvedPins?.forEach((p: any) => {
              if (p.source !== 'none') {
                next[p.id] = { 
                  clientX: p.clientX, 
                  clientY: p.clientY, 
                  pageX: p.pageX, 
                  pageY: p.pageY, 
                  source: p.source 
                }
              }
            })
            return next
          })
          break
        }

        case 'STAGE_UNDO_LAST':
          console.log('Undo not supported in canonical marker store')
          break

        // ── Open specific existing capture ────────────────────────────────
        case 'STAGE_OPEN_CAPTURE': {
          if (data.id) {
            if (data.pageUrl && data.pageUrl !== currentUrl) {
              handleSelectPage(data.pageUrl)
            }
            selectMarker(data.id)
            setIsDrawerOpen(true)
          }
          break
        }

        case 'STAGE_DOM_EDIT_SAVE': {
          const { selector, xpath, property, old_value, new_value, element_tag, element_text, page_url } = data
          createEdit(sessionId, {
            session_id: sessionId,
            selector,
            xpath,
            property,
            old_value,
            new_value,
            element_tag,
            element_text,
            page_url,
          }, shareToken).then(() => {
            useUIStore.getState().addToast('Style saved ✓', 'success')
          }).catch(err => {
            useUIStore.getState().addToast('Failed to save style: ' + err.message, 'error')
          })
          break
        }

        case 'EXIT_AUDIT':
          window.location.href = '/dashboard'
          break
      }
    }

    window.addEventListener('message', handleAgentMessage)
    
    const handleCustomOpen = (e: Event) => {
      const customEvent = e as CustomEvent
      const payload = customEvent.detail
      if (payload && payload.id) {
        console.log(`[STAGE Pins] CustomEvent STAGEOPENFEEDBACKDRAWER received for id=${payload.id}`)
        selectMarker(payload.id)
        setIsDrawerOpen(true)
        if (!isMobileDevice) {
          useUIStore.getState().toggleCommandCenter(true)
        }
      }
    }
    window.addEventListener('STAGEOPENFEEDBACKDRAWER', handleCustomOpen)

    return () => {
      window.removeEventListener('message', handleAgentMessage)
      window.removeEventListener('STAGEOPENFEEDBACKDRAWER', handleCustomOpen)
    }
  }, [sessionId, projectId, shareToken, onMarkerCreated, onPageChanged, openFeedbackDrawer, currentUrl, handleSelectPage, reviewerIdentity])

  // Pre-load all edits on session mount
  useEffect(() => {
    if (sessionId) {
      fetchEdits(sessionId, shareToken)
    }
  }, [sessionId, shareToken, fetchEdits])

  // Notify mode and replay edits on page navigation/loading state changes
  useEffect(() => {
    if (isLoading || !iframeRef.current?.contentWindow) return

    // Fetch and replay edits
    fetchEdits(sessionId, shareToken).then(() => {
      const latestEdits = useDOMEditStore.getState().edits
      const filteredEdits = latestEdits.filter(edit => {
        try {
          const editUrl = new URL(edit.page_url)
          const currUrl = new URL(currentUrl)
          return editUrl.pathname === currUrl.pathname && editUrl.search === currUrl.search
        } catch {
          return edit.page_url === currentUrl
        }
      })

      iframeRef.current?.contentWindow?.postMessage({
        type: 'STAGE_REPLAY_EDITS',
        edits: filteredEdits
      }, '*')
    })
  }, [currentUrl, isLoading, sessionId, shareToken, fetchEdits, iframeReady])

  const draftMarker: Marker | null = useMemo(() => {
    if (!isDrawerOpen || selectedMarkerId || !captureCtx) return null
    return {
      id: '__draft_pin__',
      session_id: sessionId,
      project_id: projectId,
      anchor_kind: captureCtx.element_tag === 'MANUAL' ? 'viewport-absolute' : (captureCtx.element_selector ? 'dom-relative' : 'viewport-absolute'),
      page_url: captureCtx.page_url || currentUrl,
      page_title: captureCtx.page_title || currentTitle,
      target_selector: captureCtx.element_selector,
      target_xpath: captureCtx.xpath,
      dom_text_excerpt: captureCtx.element_text,
      offset_x_ratio: captureCtx.offset_x_ratio ?? 0.5,
      offset_y_ratio: captureCtx.offset_y_ratio ?? 0.5,
      viewport_x: captureCtx.viewport_x,
      viewport_y: captureCtx.viewport_y,
      page_x: captureCtx.x,
      page_y: captureCtx.y,
      viewport_width: captureCtx.viewport?.width,
      viewport_height: captureCtx.viewport?.height,
      element_rect_json: null,
      scroll_x: captureCtx.scroll_position?.x,
      scroll_y: captureCtx.scroll_position?.y,
      canvas_id: null,
      renderer_type: normalizeRendererType(captureCtx.renderer_type),
      creator_id: reviewerIdentity?.id || 'reviewer',
      creator_name: reviewerIdentity?.display_name || 'Reviewer',
      creator_role: 'reviewer',
      color_token: '#8b5cf6',
      status: (statusVal as MarkerStatus) || 'open',
      priority: (severity as MarkerPriority) || 'medium',
      version: 1,
      is_deleted: false,
      created_at: captureCtx.timestamp || new Date().toISOString(),
      updated_at: null,
      page_visit_id: null,
      canvas_x_ratio: null,
      canvas_y_ratio: null,
      webgl_clip_x: null,
      webgl_clip_y: null,
      title: issueTitle || 'New Comment',
      description: noteText || null,
      browser: null,
      os: null,
      device_pixel_ratio: null,
      console_errors_json: null,
      network_errors_json: null,
      screenshot_url: captureCtx.screenshot_data_url || null,
      encrypted_context: null
    }
  }, [isDrawerOpen, selectedMarkerId, captureCtx, sessionId, projectId, currentUrl, currentTitle, reviewerIdentity, statusVal, severity, issueTitle, noteText])

  const visibleMarkers = useMemo(() => {
    return draftMarker ? [...markers, draftMarker] : markers
  }, [markers, draftMarker])

  const pinsSignature = JSON.stringify([...orderedMarkerIds, ...(draftMarker ? ['__draft_pin__'] : [])].map(id => {
    const c = id === '__draft_pin__' ? draftMarker : markersById[id]
    if (!c) return null
    const pageX = c.page_x ?? 0
    const pageY = c.page_y ?? 0
    const capScrollX = c.scroll_x ?? 0
    const capScrollY = c.scroll_y ?? 0
    const viewportX = c.viewport_x ?? (pageX - capScrollX)
    const viewportY = c.viewport_y ?? (pageY - capScrollY)

    return {
      id: c.id,
      selector: c.target_selector || (c as any).selector,
      xpath: c.target_xpath,
      text: c.dom_text_excerpt || (c as any).textHint || (c as any).element_text || null,
      dom_text_excerpt: c.dom_text_excerpt || (c as any).textHint || (c as any).element_text || null,
      boundingBox: c.element_rect_json,
      x: pageX,
      y: pageY,
      viewportX,
      viewportY,
      scrollPosition: {
        x: capScrollX,
        y: capScrollY
      },
      pageUrl: c.page_url,
      canonical_anchor: {
        offset_x_ratio: c.offset_x_ratio ?? 0.5,
        offset_y_ratio: c.offset_y_ratio ?? 0.5,
        offsetXRatio: c.offset_x_ratio ?? 0.5,
        offsetYRatio: c.offset_y_ratio ?? 0.5,
        page_x: pageX,
        page_y: pageY
      }
    }
  }).filter(Boolean))

  useEffect(() => {
    if (isLoading || !iframeRef.current?.contentWindow) return

    const pins = JSON.parse(pinsSignature)

    console.log(`[STAGE Pin] tracking ${pins.length} pins`)
    iframeRef.current.contentWindow.postMessage({
      type: 'STAGE_TRACK_PINS',
      pins
    }, '*')
  }, [pinsSignature, currentUrl, isLoading])

  // Parent keyboard shortcut Ctrl+Z / Cmd+Z for undo
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        const target = e.target as HTMLElement
        if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) {
          return
        }
        e.preventDefault()
        const lastId = orderedMarkerIds[orderedMarkerIds.length - 1]
        if (lastId) {
          deleteMarkerViaApi(lastId, reviewerIdentity?.id)
            .then(() => selectMarker(null))
            .catch((err) => console.error('[AuditSurface] Failed to undo marker:', err))
        }
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [orderedMarkerIds, reviewerIdentity, deleteMarkerViaApi, selectMarker])

  // Relay Alt key state to iframe so Alt+Click works seamlessly even when keyboard focus is in parent window
  useEffect(() => {
    const handleAltDown = (e: KeyboardEvent) => {
      if (e.key === 'Alt' || e.altKey || e.metaKey) {
        iframeRef.current?.contentWindow?.postMessage({
          type: 'STAGE_ALT_KEY_STATE',
          altKey: true
        }, '*')
      }
    }
    const handleAltUp = (e: KeyboardEvent) => {
      if (e.key === 'Alt' || (!e.altKey && !e.metaKey)) {
        iframeRef.current?.contentWindow?.postMessage({
          type: 'STAGE_ALT_KEY_STATE',
          altKey: false
        }, '*')
      }
    }
    const handleBlur = () => {
      iframeRef.current?.contentWindow?.postMessage({
        type: 'STAGE_ALT_KEY_STATE',
        altKey: false
      }, '*')
    }
    window.addEventListener('keydown', handleAltDown, true)
    window.addEventListener('keyup', handleAltUp, true)
    window.addEventListener('blur', handleBlur)
    return () => {
      window.removeEventListener('keydown', handleAltDown, true)
      window.removeEventListener('keyup', handleAltUp, true)
      window.removeEventListener('blur', handleBlur)
    }
  }, [])

  // ─── Cursor relay: forward cursor coords to iframe so cursor-reactive
  //     backgrounds (spotlight/glow/WebGL mouse effects) keep working when
  //     the STAGE overlay captures pointer events in feedback mode.
  //
  //  • When feedback mode is OFF the parent echoes STAGE_IFRAME_MOUSEMOVE
  //    messages (sent by the agent) straight back as STAGE_CURSOR_MOVE so
  //    the relay loop is self-sustaining while the pointer is inside the iframe.
  //  • When feedback mode is ON the manual overlay's onMouseMove (see below)
  //    sends STAGE_CURSOR_MOVE directly, keeping effects live even though
  //    the overlay intercepts native pointer events.
  useEffect(() => {
    const handleIframeMouseMove = (event: MessageEvent) => {
      const data = event.data
      if (!data || data.type !== 'STAGE_IFRAME_MOUSEMOVE') return
      // Echo back to iframe only when feedback mode is OFF — in that case the
      // parent overlay is NOT intercepting events so no relay is needed for native
      // events, but we still forward to keep WebGL global-state cursors updated.
      if (feedbackModeActive) return
      if (iframeRef.current?.contentWindow) {
        iframeRef.current.contentWindow.postMessage(
          { type: 'STAGE_CURSOR_MOVE', x: data.x, y: data.y },
          '*'
        )
      }
    }
    window.addEventListener('message', handleIframeMouseMove)
    return () => window.removeEventListener('message', handleIframeMouseMove)
  }, [feedbackModeActive])

  // ─── Page back navigation ─────────────────────────────────────────────────
  const handleGoBack = () => {
    if (pageHistory.length <= 1) return
    setReadinessState('document-loading')
    setFailedAssets([])
    const newHistory = [...pageHistory]
    newHistory.pop()
    const prevPage = newHistory[newHistory.length - 1]
    setPageHistory(newHistory)
    if (iframeRef.current) {
      const newSrc = getProxyPageUrl(API_BASE, sessionId, prevPage.url, shareToken)
      if (newSrc) iframeRef.current.src = newSrc
    }
  }

  const handleCaptureFrame = () => {
    if (iframeRef.current?.contentWindow) {
      iframeRef.current.contentWindow.postMessage(
        { type: 'STAGE_TRIGGER_FRAME_CAPTURE' },
        '*'
      )
    }
  }

  // ─── Manual overlay click (fallback) ─────────────────────────────────────
  const handleOverlayClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!containerRef.current) return
    const cRect = containerRef.current.getBoundingClientRect()
    const iRect = iframeRef.current ? iframeRef.current.getBoundingClientRect() : cRect
    const vx = e.clientX - iRect.left
    const vy = e.clientY - iRect.top

    const bbox = {
      x: vx - 6,
      y: vy - 6,
      width: 12,
      height: 12,
      left: vx - 6,
      top: vy - 6,
      right: vx + 6,
      bottom: vy + 6
    } as any

    const stable = normalizeMarkerCoordinates(e);

    const xPct = ((e.clientX - iRect.left) / iRect.width) * 100
    const yPct = ((e.clientY - iRect.top) / iRect.height) * 100
    setManualCoords({ x: xPct, y: yPct, px: stable.displayX, py: stable.displayY })

    // Build a lightweight context for the drawer
    const manualCtx: CaptureContext = {
      page_url: currentUrl,
      page_title: currentTitle,
      x: stable.pageX,
      y: stable.pageY,
      displayX: stable.displayX,
      displayY: stable.displayY,
      viewport_x: vx,
      viewport_y: vy,
      element_selector: '',
      element_text: '',
      element_tag: 'MANUAL',
      aria_label: null,
      aria_role: null,
      bounding_box: bbox,
      xpath: '',
      renderer_type: normalizeRendererType(rendererType),
      canvas_context: null,
      screenshot_data_url: null,
      screenshot_required: false,
      viewport: { width: window.innerWidth, height: window.innerHeight },
      scroll_position: { x: scrollPos.x, y: scrollPos.y },
      console_errors: [],
      network_errors: [],
      browser_info: null,
      issue_type_hint: 'other',
      created_via: 'manual',
      agent_version: '2.1.0',
      timestamp: new Date().toISOString(),
    }
    openFeedbackDrawer(manualCtx)
  }

  const handleMouseMove = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!containerRef.current) return
    if (!containerRectRef.current) {
      containerRectRef.current = containerRef.current.getBoundingClientRect()
    }
    const rect = containerRectRef.current
    const localX = e.clientX - rect.left
    const localY = e.clientY - rect.top

    if (tooltipRef.current) {
      tooltipRef.current.style.transform = `translate3d(${localX + 14}px, ${localY + 14}px, 0)`
    }

    // Relay cursor position to iframe, throttled to 30ms to avoid event storms
    const now = Date.now()
    if (now - lastOverlayEmitRef.current >= 30) {
      lastOverlayEmitRef.current = now
      if (iframeRef.current?.contentWindow) {
        iframeRef.current.contentWindow.postMessage(
          { type: 'STAGE_CURSOR_MOVE', x: localX, y: localY },
          '*'
        )
      }
    }
  }

  // ─── Drawer submit ────────────────────────────────────────────────────────
  const handleDrawerSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!sessionId) return
    setIsSubmitting(true)
    setSubmitError(null)

    if (!issueTitle.trim()) {
      setSubmitError("Issue Title is required.")
      setIsSubmitting(false)
      return
    }

    const activeId = selectedMarkerId

    try {
      let resolvedMarker;
      if (!activeId) {
        if (!captureCtx) throw new Error("No capture context found for creation")
        const newPayload = {
          project_id: projectId,
          anchor_kind: captureCtx.element_tag === 'MANUAL' ? 'viewport-absolute' : (captureCtx.element_selector ? 'dom-relative' : 'viewport-absolute'),
          page_url: captureCtx.page_url || currentUrl,
          page_title: captureCtx.page_title || currentTitle,
          target_selector: captureCtx.element_selector || null,
          target_xpath: captureCtx.xpath || null,
          dom_text_excerpt: captureCtx.element_text || null,
          offset_x_ratio: captureCtx.offset_x_ratio ?? 0.5,
          offset_y_ratio: captureCtx.offset_y_ratio ?? 0.5,
          element_rect_json: captureCtx.bounding_box || null,
          viewport_x: captureCtx.viewport_x || 0,
          viewport_y: captureCtx.viewport_y || 0,
          page_x: captureCtx.x || 0,
          page_y: captureCtx.y || 0,
          viewport_width: captureCtx.viewport?.width || window.innerWidth,
          viewport_height: captureCtx.viewport?.height || window.innerHeight,
          scroll_x: captureCtx.scroll_position?.x || 0,
          scroll_y: captureCtx.scroll_position?.y || 0,
          title: issueTitle.trim(),
          description: noteText.trim(),
          issue_type: issueType,
          category: issueType,
          priority: severity,
          status: statusVal,
          renderer_type: normalizeRendererType(captureCtx.renderer_type || rendererType),
          screenshot_url: annotatedScreenshotUrl || captureCtx.screenshot_data_url || null,
          browser: captureCtx.browser_info?.user_agent || (typeof navigator !== 'undefined' ? navigator.userAgent : null),
          os: captureCtx.browser_info?.os || captureCtx.browser_info?.platform || (typeof navigator !== 'undefined' ? navigator.platform : null),
          device_pixel_ratio: captureCtx.device_pixel_ratio ?? captureCtx.viewport?.devicePixelRatio ?? (typeof window !== 'undefined' ? window.devicePixelRatio : 1),
          console_errors_json: captureCtx.console_errors ?? (captureCtx as any).consoleErrors ?? null,
          network_errors_json: captureCtx.network_errors ?? (captureCtx as any).networkErrors ?? null,
        }
        console.log('[STAGE Submit] creating new canonical marker:', newPayload)
        resolvedMarker = await createMarkerViaApi(sessionId, newPayload, reviewerIdentity?.id)
        console.log('[OBSERVABILITY] [MARKER_CREATED] Marker successfully created on backend. ID =', resolvedMarker.id)
      } else {
        const patch = {
          title: issueTitle.trim(),
          description: noteText.trim(),
          issue_type: issueType,
          category: issueType,
          priority: severity,
          status: statusVal,
          screenshot_url: annotatedScreenshotUrl || activeMarker?.screenshot_url || null
        }
        console.log('[STAGE Submit] updating canonical marker:', activeId, patch)
        resolvedMarker = await updateMarkerViaApi(activeId, patch, reviewerIdentity?.id)
        console.log('[OBSERVABILITY] [MARKER_UPDATED] Marker successfully updated on backend. ID =', resolvedMarker.id)
      }
      
      setSubmitSuccess(true)
      setTimeout(() => {
        setSubmitSuccess(false)
        setIsDrawerOpen(false)
        selectMarker(null)
      }, 1000)
    } catch (err: any) {
      console.warn('[OBSERVABILITY] [API_FAILURE] Marker submit API call failed:', err)
      console.error('[AuditSurface] Marker submit failed:', err)
      setSubmitError(err.message || 'Could not save marker')
    } finally {
      setIsSubmitting(false)
    }
  }

  // ─── Renderer label ───────────────────────────────────────────────────────
  const rendererLabel = rendererType === 'threejs' ? 'Three.js'
    : rendererType === 'webgl' ? 'WebGL'
    : rendererType === 'canvas2d' ? 'Canvas2D'
    : (rendererType === 'shadow-dom' || (rendererType as string) === 'shadow_dom') ? 'Shadow DOM'
    : 'DOM'

  const isMobileDesktopScaled = isMobileDevice && mobileDesktopMode === 'desktop'
  const desktopScaleFactor = (isMobileDesktopScaled && containerWidth > 0) ? Math.min(1, containerWidth / 1280) : 1

  // ─── Render ───────────────────────────────────────────────────────────────
  return (
    <div className="w-full h-[100dvh] flex bg-black relative select-none">
      <ScreenshotPermissionBanner />
      <RegionSelectionOverlay 
        onConfirm={handleRegionConfirm} 
        onCancel={handleRegionCancel} 
      />

      {isListSidebarOpen && isMobileDevice && (
        <div
          onClick={() => setIsListSidebarOpen(false)}
          className="fixed inset-0 bg-black/60 backdrop-blur-xs z-45 animate-in fade-in"
        />
      )}

      {isListSidebarOpen && (
        <div 
          id="onboarding-feedback-sidebar-reviewer" 
          className={cn(
            "h-full border-r border-white/5 bg-[#0d0d14] flex flex-col select-none animate-in slide-in-from-left duration-300",
            isMobileDevice 
              ? "fixed inset-y-0 left-0 z-50 w-[85vw] max-w-[320px] shadow-2xl" 
              : "w-80 flex-shrink-0 z-30"
          )}
        >
          {/* Sidebar Header */}
          <div className="p-4 border-b border-white/5 flex items-center justify-between">
            <div className="flex items-center gap-2">
              <div className="w-6 h-6 rounded-lg bg-purple-600/20 border border-purple-500/30 flex items-center justify-center">
                <Layers className="w-3.5 h-3.5 text-purple-400" />
              </div>
              <h3 className="text-xs font-black uppercase tracking-widest text-white">Feedback Feed</h3>
              <span className="px-1.5 py-0.5 rounded-full bg-purple-500/10 border border-purple-500/20 text-[8px] font-black text-purple-400 font-mono">
                {markers.length}
              </span>
            </div>
            <button
              type="button"
              onClick={() => setIsListSidebarOpen(false)}
              className="p-1 rounded-lg text-white/30 hover:text-white hover:bg-white/5 transition-all focus:outline-none"
              title="Close sidebar"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          {/* Sidebar Feed List */}
          <div className="flex-1 overflow-y-auto p-4 space-y-3 custom-scrollbar">
            {markers.length === 0 ? (
              <div className="h-full flex flex-col items-center justify-center text-center p-6 space-y-3">
                <div className="w-10 h-10 rounded-2xl bg-white/[0.02] border border-white/[0.04] flex items-center justify-center">
                  <Pin className="w-5 h-5 text-white/20" />
                </div>
                <p className="text-[10px] font-black uppercase tracking-widest text-white/30">No feedback submitted yet</p>
                <p className="text-[9px] text-white/20 max-w-[180px] leading-relaxed">Drop a pin or click Leave Feedback above to start.</p>
              </div>
            ) : (
              markers
                .sort((a, b) => new Date(b.created_at || '').getTime() - new Date(a.created_at || '').getTime())
                .map((item, idx) => {
                  const isSelected = selectedMarkerId === item.id
                  const isResolved = item.status === 'resolved'
                  
                  const markerNumber = orderedMarkerIds.indexOf(item.id) + 1
                  
                  // Extract path from pageUrl
                  let pathname = '/'
                  const pageUrl = item.page_url ?? undefined
                  if (pageUrl && pageUrl.trim()) {
                    try {
                      const parsed = new URL(pageUrl)
                      pathname = parsed.pathname + parsed.search
                    } catch {
                      pathname = pageUrl
                    }
                  }

                  const screenshotUrl = item.screenshot_url

                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={async () => {
                        // If it's a different page, navigate iframe first
                        if (item.page_url && item.page_url !== currentUrl) {
                          handleSelectPage(item.page_url)
                        }
                        selectMarker(item.id)
                        setIsDrawerOpen(true)
                      }}
                      className={cn(
                        "w-full text-left p-3.5 rounded-2xl border transition-all flex flex-col gap-2.5 focus:outline-none focus:ring-2 focus:ring-purple-500",
                        isSelected
                          ? "bg-purple-950/20 border-purple-500/40 shadow-lg shadow-purple-950/20"
                          : "bg-white/[0.02] border-white/[0.05] hover:bg-white/[0.04] hover:border-white/[0.08]"
                      )}
                    >
                      {/* Top metadata row */}
                      <div className="flex items-start justify-between gap-2 w-full">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span className={cn(
                            "w-5 h-5 rounded-full flex items-center justify-center text-[10px] font-black text-white flex-shrink-0",
                            isFailed ? "bg-rose-500" : isResolved ? "bg-green-500" : isSubmitted ? "bg-teal-500" : "bg-purple-600"
                          )}>
                            {markerNumber || idx + 1}
                          </span>
                          <span className="text-[10px] font-black uppercase tracking-wider text-white truncate max-w-[120px]">
                            {item.title || 'Untitled Feedback'}
                          </span>
                        </div>
                        {(() => {
                          const rawType = String(item.issue_type || item.issueType || (item as any).category || 'other').trim().toLowerCase()
                          const normalizedType: IssueType = 
                            rawType.includes('copy') ? 'copy' :
                            rawType.includes('nav') ? 'navigation' :
                            rawType.includes('interact') ? 'interaction' :
                            rawType.includes('render') ? 'rendering' :
                            (rawType.includes('canvas') || rawType.includes('webgl') || rawType.includes('3d')) ? 'canvas_webgl' :
                            rawType.includes('layout') ? 'layout' : 'other'
                          const matchedType = ISSUE_TYPES.find(t => t.value === normalizedType) || ISSUE_TYPES[ISSUE_TYPES.length - 1]
                          return (
                            <span className={cn(
                              "px-1.5 py-0.5 rounded text-[7px] font-black uppercase tracking-wider flex-shrink-0",
                              normalizedType === 'layout' ? 'bg-blue-500/10 text-blue-400 border border-blue-500/20' :
                              normalizedType === 'copy' ? 'bg-amber-500/10 text-amber-400 border border-amber-500/20' :
                              normalizedType === 'interaction' ? 'bg-emerald-500/10 text-emerald-400 border border-emerald-500/20' :
                              normalizedType === 'navigation' ? 'bg-purple-500/10 text-purple-400 border border-purple-500/20' :
                              normalizedType === 'rendering' ? 'bg-rose-500/10 text-rose-400 border border-rose-500/20' :
                              normalizedType === 'canvas_webgl' ? 'bg-cyan-500/10 text-cyan-400 border border-cyan-500/20' :
                              'bg-slate-500/10 text-slate-400 border border-slate-500/20'
                            )}>
                              {matchedType.label}
                            </span>
                          )
                        })()}
                      </div>

                      {/* Comment description */}
                      {item.description && (
                        <p className="text-[10px] text-white/50 line-clamp-2 leading-relaxed">
                          {item.description}
                        </p>
                      )}

                      {/* Bottom row: screenshot indicator, route, time */}
                      <div className="flex items-center justify-between gap-2 text-[8px] font-bold uppercase tracking-widest text-white/30 mt-1">
                        <div className="flex items-center gap-1.5 truncate">
                          {screenshotUrl ? (
                            <svg className="w-3.5 h-3.5 text-purple-400 flex-shrink-0" fill="none" stroke="currentColor" strokeWidth="2" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" d="M4 16l4.586-4.586a2 2 0 012.828 0L16 16m-2-2l1.586-1.586a2 2 0 012.828 0L20 14m-6-6h.01M6 20h12a2 2 0 002-2V6a2 2 0 00-2-2H6a2 2 0 00-2 2v12a2 2 0 002 2z"></path></svg>
                          ) : (
                            <svg className="w-3.5 h-3.5 text-white/10 flex-shrink-0" fill="none" stroke="currentColor" strokeWidth="2" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" d="M18.364 18.364A9 9 0 005.636 5.636m12.728 12.728A9 9 0 015.636 5.636m12.728 12.728L5.636 5.636"></path></svg>
                          )}
                          <span className="truncate max-w-[90px] font-mono" title={pageUrl}>
                            {pathname}
                          </span>
                        </div>
                        
                        <div className="flex items-center gap-1 flex-shrink-0">
                          <span className={cn(
                            "w-1 h-1 rounded-full",
                            item.priority === 'critical' ? 'bg-rose-500' :
                            item.priority === 'high' ? 'bg-orange-500' :
                            item.priority === 'medium' ? 'bg-purple-500' :
                            'bg-blue-500'
                          )} />
                          <span>{item.priority || 'medium'}</span>
                        </div>
                      </div>
                    </button>
                  )
                })
            )}
          </div>
        </div>
      )}

      {/* ── Left: Audit Surface ──────────────────────────────────────────── */}
      <div className="flex-1 flex flex-col h-full overflow-hidden relative">

        {/* Top bar */}
        <div className={cn(
          "bg-[#0d0d14] border-b border-white/5 text-white/60 text-xs px-2.5 sm:px-4 md:px-5 flex items-center justify-between z-20 select-none gap-2 sm:gap-4 transition-all duration-300",
          isHeaderCollapsed ? "h-0 overflow-hidden border-b-0 py-0 opacity-0" : "h-8 sm:h-10 md:h-12"
        )}>

          {/* Left: back + URL */}
          <div className="flex items-center gap-1.5 sm:gap-3 min-w-0">
            {!!shareToken && (
            <button
              id="onboarding-feedback-feed-btn"
              type="button"
              onClick={() => setIsListSidebarOpen(p => !p)}
              title="Toggle Feedback Feed"
              className={cn(
                "p-1 sm:p-1.5 rounded-lg sm:rounded-xl border transition-all flex-shrink-0 focus:ring-2 focus:ring-purple-500 focus:outline-none",
                isListSidebarOpen 
                  ? "bg-purple-500/10 border-purple-500/30 text-purple-400"
                  : "bg-white/[0.03] border-white/5 text-white/60 hover:bg-white/5 hover:text-white"
              )}
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="sm:w-4 sm:h-4"><rect x="3" y="3" width="18" height="18" rx="2" ry="2"></rect><line x1="9" y1="3" x2="9" y2="21"></line></svg>
            </button>
            )}
            <button
              onClick={handleGoBack}
              disabled={pageHistory.length <= 1}
              aria-label="Navigate back"
              className={cn(
                "p-1 sm:p-1.5 rounded-lg sm:rounded-xl transition-all flex-shrink-0 border border-transparent focus:ring-2 focus:ring-purple-500 focus:outline-none",
                pageHistory.length > 1
                  ? "text-white/80 hover:bg-white/5 hover:border-white/5 hover:text-white"
                  : "text-white/20 cursor-not-allowed"
              )}
            >
              <ArrowLeft className="w-3.5 h-3.5 sm:w-4 sm:h-4" />
            </button>
            <div className="h-3.5 sm:h-4 w-px bg-white/10 flex-shrink-0" />
            <div className="flex items-center gap-1.5 sm:gap-2 min-w-0 truncate" title={currentUrl}>
              <span className="text-[8px] sm:text-[9px] font-black text-purple-400 uppercase tracking-widest font-mono flex-shrink-0">URL:</span>
              <span className="text-[10px] sm:text-[11px] font-mono text-white/60 truncate max-w-[140px] sm:max-w-xs md:max-w-md">
                {currentUrl || 'Connecting…'}
              </span>
            </div>
            
            {/* Session Health Indicator */}
            {degradedAssets.length > 0 && (
              <div 
                className="flex items-center gap-1.5 px-2 py-1 rounded-md bg-amber-500/10 border border-amber-500/20 text-amber-400 cursor-help relative group"
                title={`${degradedAssets.length} non-critical assets failed to load`}
              >
                <AlertTriangle className="w-3.5 h-3.5" />
                <span className="text-[9px] font-black uppercase tracking-wider hidden md:block">Session Health: Degraded</span>
                
                {/* Tooltip for developers */}
                <div className="absolute top-full left-0 mt-2 hidden group-hover:block bg-[#09090b] border border-amber-500/20 p-3 rounded-xl shadow-2xl z-50 w-64 min-w-max">
                  <span className="text-[9px] font-black uppercase tracking-widest text-white/50 block mb-2">Degraded Assets ({degradedAssets.length})</span>
                  <div className="max-h-32 overflow-y-auto space-y-1 custom-scrollbar text-[10px] font-mono text-white/60">
                    {degradedAssets.slice(0, 10).map((asset, i) => (
                      <div key={i} className="truncate" title={asset.url}>
                        [{asset.tagName}] {asset.url}
                      </div>
                    ))}
                    {degradedAssets.length > 10 && <div className="text-white/40 italic">...and {degradedAssets.length - 10} more</div>}
                  </div>
                  <button 
                    onClick={() => setDegradedAssets([])}
                    className="mt-2 w-full text-[9px] uppercase font-bold tracking-widest text-amber-400 hover:bg-amber-500/10 py-1 rounded-md transition-colors"
                  >
                    Dismiss
                  </button>
                </div>
              </div>
            )}
          </div>

          {/* Right: controls */}
          <div className="flex items-center gap-3 flex-shrink-0">

            {/* ── Focus Mode Button ────────────────────────────── */}
            <button
              onClick={() => onHeaderCollapsedChange?.(!isHeaderCollapsed)}
              title="Focus Mode (Hide Headers)"
              className="hidden md:flex h-8 rounded-xl font-extrabold text-[10px] uppercase tracking-widest px-3 items-center gap-1.5 transition-all border border-[#293681]/20 bg-white/5 text-slate-300 hover:bg-white/10 active:scale-95 focus:ring-2 focus:ring-purple-400 focus:outline-none"
            >
              <Minimize2 className="w-3.5 h-3.5" />
              Focus Mode
            </button>

            {/* ── Tutorial Button ────────────────────────────── */}
            <button
              onClick={() => startOnboarding(reviewerIdentity ? 'reviewer' : 'developer')}
              title="Start Interactive Tutorial"
              className="hidden md:flex h-8 rounded-xl font-extrabold text-[10px] uppercase tracking-widest px-3 items-center gap-1.5 transition-all border border-purple-500/20 bg-purple-500/10 text-purple-300 hover:bg-purple-500/20 active:scale-95 focus:ring-2 focus:ring-purple-400 focus:outline-none cursor-pointer"
            >
              <HelpCircle className="w-3.5 h-3.5 text-purple-400" />
              Tutorial
            </button>

            {/* ── Share Review CTA ────────────────────────────── */}
            <button
              id="onboarding-share-review-btn"
              onClick={() => {
                setIsSharePanelOpen(true)
                useOnboardingStore.getState().completeTask('share_session')
              }}
              className="h-6.5 sm:h-8 rounded-lg sm:rounded-xl font-extrabold text-[9px] sm:text-[10px] uppercase tracking-widest px-2 sm:px-3 flex items-center gap-1 sm:gap-1.5 transition-all border border-[#293681]/20 bg-white/5 text-slate-300 hover:bg-white/10 active:scale-95 focus:ring-2 focus:ring-purple-400 focus:outline-none"
            >
              <Share2 className="w-3 h-3 sm:w-3.5 sm:h-3.5" />
              <span className="hidden sm:inline">Share Review</span>
            </button>



            {/* ── MODE SWITCHER: Comment Mode / Edit Mode (Hidden on mobile, handled by bottom bar) ────────── */}
            <div className="hidden md:flex items-center p-0.5 rounded-xl bg-white/[0.04] border border-white/10 select-none">
              <button
                id="canvas-mode-comment-btn"
                aria-label="Switch to Comment Mode"
                onClick={() => {
                  setCanvasMode('comment')
                  setFeedbackModeActive(true)
                }}
                className={cn(
                  "h-7 px-3 rounded-lg font-extrabold text-[10px] uppercase tracking-wider flex items-center gap-1.5 transition-all cursor-pointer",
                  canvasMode === 'comment'
                    ? "bg-purple-600 text-white shadow-md shadow-purple-900/40"
                    : "text-slate-400 hover:text-white hover:bg-white/5"
                )}
              >
                <Plus className="w-3 h-3" />
                Comment Mode
              </button>
              {shareToken && domEditAvailable ? (
                <button
                  id="canvas-mode-reviewer-edit-btn"
                  aria-label="Switch to Suggestion Edit Mode"
                  onClick={() => {
                    setCanvasMode('edit')
                    setFeedbackModeActive(false)
                  }}
                  className={cn(
                    "h-7 px-3 rounded-lg font-extrabold text-[10px] uppercase tracking-wider flex items-center gap-1.5 transition-all cursor-pointer",
                    canvasMode === 'edit'
                      ? "bg-purple-600 text-white shadow-md shadow-purple-900/40"
                      : "text-slate-400 hover:text-white hover:bg-white/5"
                  )}
                >
                  <Layers className="w-3 h-3" />
                  Suggest Edits
                </button>
              ) : null}
            </div>

            {/* ── PRIMARY CTA: Leave Feedback (Desktop only, mobile has bottom bar) ── */}
            <button
              id="leave-feedback-btn"
              aria-label="Leave visual feedback on the page"
              onClick={() => {
                const nextActive = !feedbackModeActive
                setFeedbackModeActive(nextActive)
                notifyAgent(nextActive)
                setManualPlacementMode(false)
              }}
              className={cn(
                "hidden md:flex h-8 rounded-xl font-extrabold text-[10px] uppercase tracking-widest px-4 items-center gap-1.5 transition-all border focus:ring-2 focus:ring-purple-500 focus:outline-none",
                feedbackModeActive
                  ? "bg-purple-500 border-purple-400 text-white shadow-lg shadow-purple-900/40 scale-105"
                  : "bg-purple-600 hover:bg-purple-500 active:scale-95 border-purple-500/30 text-white shadow-lg shadow-purple-900/20"
              )}
            >
              {feedbackModeActive
                ? <><Zap className="w-3.5 h-3.5 animate-pulse" /> Feedback Active</>
                : <><Plus className="w-3.5 h-3.5" /> Leave Feedback</>
              }
            </button>

            {/* ── SECONDARY: Advanced Marker Mode toggle (hidden on mobile) ── */}
            <div className="flex items-center gap-1.5 rounded-xl px-2.5 py-1 select-none border bg-white/[0.03] border-white/5 max-md:hidden">
              <button onClick={() => setDeviceViewport('mobile')} className={`p-1 rounded-lg transition-colors ${deviceViewport === 'mobile' ? 'bg-purple-500 text-white' : 'text-white/40 hover:text-white'}`} title="Mobile (375px)"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="5" y="2" width="14" height="20" rx="2" ry="2"></rect><line x1="12" y1="18" x2="12.01" y2="18"></line></svg></button>
              <button onClick={() => setDeviceViewport('tablet')} className={`p-1 rounded-lg transition-colors ${deviceViewport === 'tablet' ? 'bg-purple-500 text-white' : 'text-white/40 hover:text-white'}`} title="Tablet (768px)"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="4" y="2" width="16" height="20" rx="2" ry="2"></rect><line x1="12" y1="18" x2="12.01" y2="18"></line></svg></button>
              <button onClick={() => setDeviceViewport('desktop')} className={`p-1 rounded-lg transition-colors ${deviceViewport === 'desktop' ? 'bg-purple-500 text-white' : 'text-white/40 hover:text-white'}`} title="Desktop (100%)"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="2" y="3" width="20" height="14" rx="2" ry="2"></rect><line x1="8" y1="21" x2="16" y2="21"></line><line x1="12" y1="17" x2="12" y2="21"></line></svg></button>
            </div>
            <div className="flex items-center gap-2 bg-white/[0.03] border border-white/5 px-3 py-1 rounded-xl max-md:hidden">
              <label htmlFor="marker-mode-switch" className="text-[9px] font-black text-white/40 uppercase tracking-widest cursor-pointer select-none">
                Alt+Click
              </label>
              <button
                id="marker-mode-switch"
                role="switch"
                aria-label="Toggle Alt+Click feedback mode"
                aria-checked={feedbackModeActive}
                onClick={() => {
                  const nextActive = !feedbackModeActive
                  setFeedbackModeActive(nextActive)
                  notifyAgent(nextActive)
                  setManualPlacementMode(false)
                }}
                className={cn(
                  "relative inline-flex h-5 w-10 items-center rounded-full transition-colors outline-none focus:ring-2 focus:ring-purple-500",
                  feedbackModeActive ? "bg-purple-600" : "bg-white/10"
                )}
              >
                <span className={cn(
                  "inline-block h-3.5 w-3.5 transform rounded-full bg-white transition-transform shadow-md",
                  feedbackModeActive ? "translate-x-5" : "translate-x-0.5"
                )} />
              </button>
            </div>

          </div>
        </div>



        {/* Page navigation tab bar */}
        {!isHeaderCollapsed && (
          <PageTabBar
            sessionId={sessionId}
            currentUrl={currentUrl}
            onSelectPage={handleSelectPage}
            shareToken={shareToken}
            refreshTrigger={refreshTrigger}
          />
        )}

        {/* ── Viewport frame ───────────────────────────────────────────── */}
        <div
          id="audit-iframe-container"
          ref={containerRef}
          onMouseMove={handleMouseMove}
          className={cn(
            "flex-1 relative bg-white transition-all duration-300 overflow-hidden",
            !isMobileDevice && deviceViewport === 'mobile' ? 'max-w-[375px] mx-auto h-full border-x border-white/10' :
            !isMobileDevice && deviceViewport === 'tablet' ? 'max-w-[768px] mx-auto h-full border-x border-white/10' :
            'w-full h-full',
            feedbackModeActive
              ? "ring-2 ring-purple-600 ring-offset-2 ring-offset-[#0a0a0f] shadow-[0_0_50px_rgba(124,58,237,0.25)]"
              : ""
          )}
        >
          {/* ── Non-mobile optimized site advisory banner ── */}
          {siteNotMobileOptimized && !dismissedMobileWarning && isMobileDevice && (
            <div className="absolute top-3 inset-x-3 z-40 p-3 bg-[#0d0d16]/95 backdrop-blur-md border border-amber-500/40 rounded-2xl shadow-2xl flex items-center justify-between gap-3 text-amber-200 animate-in fade-in slide-in-from-top-2 duration-300">
              <div className="flex items-center gap-2.5 min-w-0">
                <AlertTriangle className="w-4 h-4 text-amber-400 flex-shrink-0 animate-pulse" />
                <div className="min-w-0">
                  <p className="text-[11px] font-black uppercase tracking-wider text-amber-300">Desktop-Optimized Site</p>
                  <p className="text-[10px] text-white/70 truncate">This page was designed for larger desktop displays.</p>
                </div>
              </div>
              <div className="flex items-center gap-1.5 flex-shrink-0">
                {mobileDesktopMode !== 'desktop' && (
                  <button
                    onClick={() => {
                      setMobileDesktopMode('desktop')
                      setDismissedMobileWarning(true)
                    }}
                    className="h-7 px-2.5 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/40 text-amber-200 text-[9px] font-black uppercase tracking-widest transition-all active:scale-95 cursor-pointer"
                  >
                    Desktop View
                  </button>
                )}
                <button
                  onClick={() => setDismissedMobileWarning(true)}
                  className="p-1 rounded-lg text-white/40 hover:text-white hover:bg-white/5 transition-all cursor-pointer"
                  aria-label="Dismiss warning"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          )}

          {/* ── Scaled Desktop / Native Mobile Wrapper ── */}
          <div
            style={
              isMobileDesktopScaled
                ? {
                    width: 1280,
                    height: desktopScaleFactor > 0 ? `calc(100% / ${desktopScaleFactor})` : '100%',
                    transform: `scale(${desktopScaleFactor})`,
                    transformOrigin: 'top left',
                    position: 'relative'
                  }
                : { width: '100%', height: '100%', position: 'relative' }
            }
          >
            {/* Only mount the iframe once a valid proxy URL with ?url= is available.
                Never render <iframe src=""> — React will warn and the browser will
                navigate the parent frame to the current page URL. */}
            {proxyUrl ? (
              <iframe
                ref={handleIframeRef}
                src={proxyUrl}
                sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-modals"
                allow="accelerometer; autoplay; xr-spatial-tracking; clipboard-read; clipboard-write"
                className="ph-no-capture"
                style={{ width: '100%', height: '100%', minHeight: '100%', border: 'none', pointerEvents: 'auto', display: 'block' }}
                onLoad={() => {
                  setReadinessState(current => {
                    if (current === 'document-loading' || current === 'idle') {
                      return 'document-loaded'
                    }
                    return current
                  })
                }}
                title="Proxied review site"
              />
            ) : (
              // Stable placeholder that reserves layout space while the proxy URL resolves.
              // Fixed dimensions prevent CLS; bg matches the dark surface.
              <div
                style={{ width: '100%', height: '100%', minHeight: '100%', background: '#0a0a0f', display: 'block' }}
                aria-label="Loading review session…"
              />
            )}
          </div>

          {/* Subtle non-critical asset failure warning banner */}
          {failedAssets.length > 0 && !failedAssets.some(a => a.critical) && (
            <div className="absolute top-4 left-5 right-5 z-45 bg-[#0f0f16]/95 border border-cyan-500/30 text-cyan-400 px-4 py-3 rounded-2xl shadow-2xl flex items-center justify-between gap-4 animate-in fade-in slide-in-from-top-4 duration-300">
              <div className="flex items-center gap-2">
                <AlertTriangle className="w-4 h-4 text-cyan-400 flex-shrink-0 animate-pulse" />
                <span className="text-[10px] font-black uppercase tracking-wider">
                  Some assets failed to load. The session remains active.
                </span>
                <span className="text-[9px] text-white/30 font-bold uppercase tracking-widest font-mono">
                  ({failedAssets.length} failed)
                </span>
              </div>
              <div className="flex items-center gap-2">
                <button
                  onClick={() => {
                    setFailedAssets([])
                    setReadinessState('document-loading')
                    if (iframeRef.current) {
                      const currentSrc = new URL(iframeRef.current.src)
                      currentSrc.searchParams.delete("snapshot_mode")
                      iframeRef.current.src = currentSrc.toString()
                    }
                  }}
                  className="h-7 px-3 rounded-xl bg-cyan-950/40 border border-cyan-500/40 hover:bg-cyan-500/20 text-cyan-400 font-extrabold text-[9px] uppercase tracking-widest transition-all active:scale-95"
                >
                  Retry
                </button>
                <button
                  onClick={() => {
                    setFailedAssets([])
                    setReadinessState('document-loading')
                    if (iframeRef.current) {
                      const currentSrc = new URL(iframeRef.current.src)
                      currentSrc.searchParams.set("snapshot_mode", "true")
                      iframeRef.current.src = currentSrc.toString()
                    }
                  }}
                  className="h-7 px-3 rounded-xl bg-white/5 hover:bg-white/10 text-white/70 font-extrabold text-[9px] uppercase tracking-widest transition-all active:scale-95"
                >
                  Static Snapshot
                </button>
                <button
                  onClick={() => setFailedAssets([])}
                  className="p-1 rounded-lg text-white/30 hover:text-white transition-all"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          )}

          {/* Critical Chunk Failure Recovery Prompt */}
          {failedAssets.some(a => a.critical) && (
            <div className="absolute inset-0 z-45 bg-[#0a0a0f]/90 backdrop-blur-md flex flex-col items-center justify-center p-8 text-center animate-in fade-in">
              <AlertTriangle className="w-12 h-12 text-cyan-400 mb-4 animate-bounce" />
              <h3 className="text-white text-base font-black uppercase tracking-wider mb-2">Critical Chunk Load Failed</h3>
              <p className="text-white/40 text-[10px] max-w-md leading-relaxed mb-6 uppercase tracking-wider">
                A critical script or module chunk failed to resolve. Bypassing script boot via Static Snapshot mode will allow you to complete your review safely.
              </p>
              
              <div className="flex gap-4 flex-wrap justify-center">
                <button
                  onClick={() => {
                    setFailedAssets([])
                    setReadinessState('document-loading')
                    if (iframeRef.current) {
                      const currentSrc = new URL(iframeRef.current.src)
                      currentSrc.searchParams.delete("snapshot_mode")
                      iframeRef.current.src = currentSrc.toString()
                    }
                  }}
                  className="h-10 px-6 rounded-xl bg-cyan-600 hover:bg-cyan-500 text-white font-extrabold text-[10px] uppercase tracking-widest transition-all"
                >
                  Retry Render
                </button>
                <button
                  onClick={() => {
                    setFailedAssets([])
                    setReadinessState('document-loading')
                    if (iframeRef.current) {
                      const currentSrc = new URL(iframeRef.current.src)
                      currentSrc.searchParams.set("snapshot_mode", "true")
                      iframeRef.current.src = currentSrc.toString()
                    }
                  }}
                  className="h-10 px-6 rounded-xl bg-white/5 hover:bg-white/10 text-white/70 font-extrabold text-[10px] uppercase tracking-widest transition-all"
                >
                  Switch to Static Snapshot
                </button>
              </div>
            </div>
          )}

          {/* ── Manual placement overlay ────────────────────────────────── */}
          {/* Only rendered when feedback mode is ON — pointer-events:auto only then */}
          {manualPlacementMode && (
            <div
              onClick={handleOverlayClick}
              onMouseMove={handleMouseMove}
              onMouseEnter={() => {
                if (containerRef.current) {
                  containerRectRef.current = containerRef.current.getBoundingClientRect()
                }
                setIsHoveringOverlay(true)
              }}
              onMouseLeave={() => {
                containerRectRef.current = null
                setIsHoveringOverlay(false)
              }}
              style={{ pointerEvents: 'auto' }}
              className="absolute inset-0 z-40 bg-black/20 backdrop-blur-[1px] cursor-crosshair select-none"
              aria-label="Click anywhere to place a feedback pin"
            >
              {/* Floating tooltip following cursor */}
              {isHoveringOverlay && (
                <div
                  ref={tooltipRef}
                  className="absolute pointer-events-none z-50 flex items-center gap-2 bg-purple-600 border border-purple-400/50 text-white px-3 py-1.5 rounded-full shadow-2xl top-0 left-0 will-change-transform"
                  style={{ transform: 'translate3d(14px, 14px, 0)' }}
                >
                  <Pin className="w-3 h-3" />
                  <span className="text-[10px] font-extrabold uppercase tracking-wider">Click to pin feedback</span>
                </div>
              )}

              {/* Centre instruction banner (hidden in heavy modes to maximize screen space) */}
              {!(rendererType === 'webgl' || rendererType === 'threejs' || rendererType === 'canvas2d' || (rendererType as string) === 'canvas' || (rendererType as string) === 'mixed') && (
                <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
                  <div className="bg-[#0f0f16]/95 border border-purple-500/30 text-white px-7 py-5 rounded-3xl shadow-2xl flex flex-col items-center gap-3 text-center max-w-xs pointer-events-auto">
                    <div className="w-12 h-12 rounded-2xl bg-purple-600/20 border border-purple-500/30 flex items-center justify-center">
                      <Pin className="w-6 h-6 text-purple-400 animate-bounce" />
                    </div>
                    <div>
                      <h4 className="text-[11px] font-black uppercase tracking-widest text-purple-400 mb-1">Click to Point at a Problem</h4>
                      <p className="text-[10px] text-white/50 leading-relaxed">Click anywhere on the page to drop a feedback pin. A note drawer will open automatically.</p>
                    </div>
                    <button
                      onClick={(ev) => { ev.stopPropagation(); setManualPlacementMode(false); setFeedbackModeActive(false) }}
                      className="text-[9px] font-black uppercase text-white/30 hover:text-white/70 tracking-widest underline decoration-dotted transition-all"
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* ── Marker Pin Layer (Dedicated Portalled Layer) ────────────────── */}
          <MarkerPinLayer
            markers={visibleMarkers}
            orderedMarkerIds={[...orderedMarkerIds, ...(draftMarker ? ['__draft_pin__'] : [])]}
            currentUrl={currentUrl}
            scrollPos={scrollPos}
            iframeNode={iframeElement || iframeRef.current}
            selectedMarkerId={selectedMarkerId || (draftMarker ? '__draft_pin__' : null)}
            resolvedPositions={resolvedPositions}
            actor={actor}
            onSelectPin={(id) => {
              if (id === '__draft_pin__') return
              selectMarker(id)
              setIsDrawerOpen(true)
            }}
            onDeletePin={async (id) => {
              if (id === '__draft_pin__') {
                setIsDrawerOpen(false)
                setCaptureCtx(null)
                return
              }
              try {
                await deleteMarkerViaApi(id, reviewerIdentity?.id)
              } catch (e) {
                console.error('Failed to delete', e)
              }
            }}
            onUpdateMarker={async (id, patch) => {
              if (id === '__draft_pin__') {
                if (patch.page_x !== undefined && patch.page_y !== undefined) {
                  setCaptureCtx(prev => prev ? {
                    ...prev,
                    x: patch.page_x ?? prev.x,
                    y: patch.page_y ?? prev.y,
                    viewport_x: patch.viewport_x ?? prev.viewport_x,
                    viewport_y: patch.viewport_y ?? prev.viewport_y
                  } : null)
                }
                return
              }
              try {
                await moveMarkerViaApi(id, patch, reviewerIdentity?.id)
                debouncedRecapture(id)
              } catch (e) {
                console.error('Failed to update marker position', e)
              }
            }}
          />

          {/* ── STAGE Unified Activation Loader ──────────────────────── */}
          {isLoading && (
            <div className="absolute inset-0 bg-[#05050d]/95 backdrop-blur-xl flex flex-col items-center justify-center z-49 select-none animate-in fade-in duration-200">
              <StageLoader />
              {/* Label */}
              <p className="text-[11px] font-black uppercase tracking-[0.35em] text-white/95 mt-8 mb-2">Preparing Review Workspace</p>
              <p className="text-[9px] font-medium uppercase tracking-widest text-white/40 h-4">
                {readinessState === 'document-loading' && 'Resolving proxy secure connection…'}
                {readinessState === 'document-loaded' && 'HTML received. Initializing reviewer tools…'}
                {readinessState === 'agent-ready' && 'Stabilizing dynamic layout surfaces…'}
                {readinessState === 'idle' && 'Initializing session…'}
              </p>
              {/* Subtle progress bar */}
              <div className="mt-8 w-48 h-[2px] rounded-full bg-white/5 overflow-hidden">
                <div
                  className="h-full rounded-full bg-gradient-to-r from-purple-500 to-fuchsia-500 transition-all duration-300"
                  style={{
                    width: readinessState === 'document-loading' ? '30%' :
                           readinessState === 'document-loaded' ? '60%' :
                           readinessState === 'agent-ready' ? '90%' : '10%'
                  }}
                />
              </div>
            </div>
          )}

          {/* ── Failure Recovery Overlay ─────────────────────────────── */}
          {readinessState === 'failed' && (
            <div className="absolute inset-0 bg-[#0a0a0f]/95 backdrop-blur-md flex flex-col items-center justify-center z-50 p-8 text-center select-text animate-in fade-in">
              <AlertTriangle className="w-12 h-12 text-amber-500 mb-4 animate-bounce" />
              <h3 className="text-white text-base font-black uppercase tracking-wider mb-2">Session Load Failed</h3>
              <p className="text-white/40 text-[10px] max-w-md leading-relaxed mb-6 uppercase tracking-wider">
                The proxied review site is taking longer than expected to load or a critical connection error occurred. You can retry the proxy, use a static snapshot, or open the original site.
              </p>
              
              {/* Failed Network Assets */}
              {captureCtx?.network_errors && captureCtx.network_errors.length > 0 && (
                <div className="w-full max-w-md bg-white/[0.02] border border-white/5 rounded-2xl p-4 mb-6 text-left space-y-2">
                  <span className="text-[8px] font-black text-rose-400 uppercase tracking-widest block mb-1">Failed Network Assets:</span>
                  <div className="max-h-24 overflow-y-auto space-y-1.5 custom-scrollbar text-[10px] font-mono text-white/50">
                    {captureCtx.network_errors.map((err: any, idx: number) => (
                      <div key={idx} className="truncate" title={err.url}>
                        ❌ {err.method} {err.url} ({err.status || 'Failed'})
                      </div>
                    ))}
                  </div>
                </div>
              )}

              <div className="flex gap-4 flex-wrap justify-center">
                <button
                  onClick={() => {
                    setFailedAssets([])
                    setReadinessState('document-loading')
                    if (iframeRef.current) {
                      const currentSrc = new URL(iframeRef.current.src);
                      currentSrc.searchParams.delete("snapshot_mode");
                      iframeRef.current.src = currentSrc.toString();
                    }
                  }}
                  className="h-10 px-6 rounded-xl bg-purple-600 hover:bg-purple-500 text-white font-extrabold text-[10px] uppercase tracking-widest transition-all"
                >
                  Retry Proxy
                </button>
                <button
                  onClick={() => {
                    setFailedAssets([])
                    setReadinessState('document-loading')
                    if (iframeRef.current) {
                      const currentSrc = new URL(iframeRef.current.src);
                      currentSrc.searchParams.set("snapshot_mode", "true");
                      iframeRef.current.src = currentSrc.toString();
                    }
                  }}
                  className="h-10 px-6 rounded-xl bg-white/5 hover:bg-white/10 text-white/70 font-extrabold text-[10px] uppercase tracking-widest transition-all"
                >
                  Use Static Snapshot
                </button>
                <a
                  href={currentUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="h-10 px-6 rounded-xl bg-white/5 hover:bg-white/10 text-white/70 font-extrabold text-[10px] uppercase tracking-widest transition-all flex items-center gap-2"
                >
                  Open Original URL
                </a>
              </div>
            </div>
          )}

          {/* ── Guidance / Reviewer Suggestion Form ──── */}
          {canvasMode === 'edit' && (
            shareToken ? (
              <div className="absolute top-20 right-6 bg-[#0f0f16]/95 border border-purple-500/20 text-white p-5 rounded-2xl shadow-2xl z-40 w-80 space-y-4 backdrop-blur-xl">
                <div className="flex items-center justify-between border-b border-white/5 pb-2">
                  <div className="flex items-center gap-2 text-purple-400 font-black text-xs uppercase tracking-wider">
                    <Layers className="w-4 h-4" />
                    <span>Propose Change</span>
                  </div>
                  <button
                    onClick={() => {
                      setCanvasMode('comment')
                      setFeedbackModeActive(true)
                    }}
                    className="p-1 text-white/40 hover:text-white/80 transition-colors"
                    aria-label="Exit suggestion mode"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>

                {!selectedEditElement ? (
                  <div className="text-center py-6 text-white/50 text-xs space-y-2">
                    <Plus className="w-8 h-8 mx-auto text-purple-500/30 animate-pulse" />
                    <p className="font-bold uppercase tracking-wider text-[10px]">Select Element</p>
                    <p className="text-[10px]">Click any element on the page to suggest edits.</p>
                  </div>
                ) : (
                  <div className="space-y-4">
                    <div className="p-3 bg-white/5 rounded-xl border border-white/5 space-y-1">
                      <div className="text-[8px] font-black text-purple-400 uppercase tracking-widest">Selected Tag</div>
                      <div className="text-xs font-mono font-bold text-white/80 uppercase truncate">{selectedEditElement.tag}</div>
                      <div className="text-[8px] font-mono text-white/40 truncate">{selectedEditElement.selector}</div>
                    </div>

                    <div className="space-y-3">
                      <div className="space-y-1">
                        <label className="text-[9px] font-black text-white/40 uppercase tracking-widest">Edit Type</label>
                        <select
                          value={suggestionType}
                          onChange={(e) => setSuggestionType(e.target.value as 'text' | 'style')}
                          className="w-full bg-white/5 border border-white/10 rounded-xl px-3 py-2 text-xs text-white focus:outline-none focus:border-purple-500"
                        >
                          <option value="text">Modify Text Content</option>
                          <option value="style">Tweak Styles</option>
                        </select>
                      </div>

                      {suggestionType === 'text' ? (
                        <div className="space-y-1">
                          <label className="text-[9px] font-black text-white/40 uppercase tracking-widest">New Text Content</label>
                          <textarea
                            value={proposedText}
                            onChange={(e) => setProposedText(e.target.value)}
                            placeholder="Type your proposed text here..."
                            className="w-full h-20 bg-white/5 border border-white/10 rounded-xl p-3 text-xs text-white focus:outline-none focus:border-purple-500 placeholder:text-white/20 resize-none"
                          />
                        </div>
                      ) : (
                        <div className="space-y-3">
                          <div className="grid grid-cols-2 gap-2">
                            <div className="space-y-1">
                              <label className="text-[9px] font-black text-white/40 uppercase tracking-widest">Text Color</label>
                              <input
                                type="color"
                                value={proposedColor}
                                onChange={(e) => setProposedColor(e.target.value)}
                                className="w-full h-8 bg-transparent cursor-pointer rounded-lg border border-white/10 p-0.5"
                              />
                            </div>
                            <div className="space-y-1">
                              <label className="text-[9px] font-black text-white/40 uppercase tracking-widest">Bg Color</label>
                              <input
                                type="color"
                                value={proposedBgColor}
                                onChange={(e) => setProposedBgColor(e.target.value)}
                                className="w-full h-8 bg-transparent cursor-pointer rounded-lg border border-white/10 p-0.5"
                              />
                            </div>
                          </div>
                          <div className="space-y-1">
                            <label className="text-[9px] font-black text-white/40 uppercase tracking-widest">Font Size</label>
                            <input
                              type="text"
                              value={proposedFontSize}
                              onChange={(e) => setProposedFontSize(e.target.value)}
                              placeholder="e.g. 16px, 1.25rem"
                              className="w-full bg-white/5 border border-white/10 rounded-xl px-3 py-1.5 text-xs text-white focus:outline-none focus:border-purple-500 placeholder:text-white/20"
                            />
                          </div>
                        </div>
                      )}

                      {errorMsg && (
                        <p className="text-[10px] text-red-400 font-bold bg-red-950/20 border border-red-500/20 p-2 rounded-lg">{errorMsg}</p>
                      )}

                      <button
                        onClick={submitSuggestion}
                        disabled={submitting}
                        className="w-full py-2.5 px-4 bg-purple-600 hover:bg-purple-500 text-white font-black uppercase tracking-wider text-[10px] rounded-xl transition-all flex items-center justify-center gap-2 shadow-lg shadow-purple-900/40"
                      >
                        {submitting ? 'Submitting...' : 'Submit Suggestion'}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            ) : null
          )}

          {/* ── Shortcut hint ───────────────────────────────────────────── */}
          {!manualPlacementMode && !feedbackModeActive && (
            <div className="absolute bottom-5 left-5 bg-[#0f0f16]/90 border border-purple-500/20 text-white px-4 py-2.5 rounded-2xl shadow-xl flex items-center gap-3 z-30 select-none animate-fade-in">
              <div className="flex items-center gap-1">
                <kbd className="w-6 h-6 rounded-md bg-white/10 border border-white/10 flex items-center justify-center text-purple-300 text-[9px] font-black">Alt</kbd>
                <span className="text-white/30 text-[9px]">+</span>
                <kbd className="px-2 h-6 rounded-md bg-white/10 border border-white/10 flex items-center justify-center text-white/60 text-[9px] font-black">click</kbd>
              </div>
              <div className="text-[10px]">
                <span className="font-black uppercase tracking-wider block text-white/80">Quick feedback shortcut</span>
                <span className="text-white/35 font-bold uppercase tracking-widest text-[9px]">or click "Leave Feedback" above</span>
              </div>
            </div>
          )}

          {/* Unstable Frame Rate Detected floating alert */}
          {fps !== null && fps < 20 && ['webgl', 'webgl2', 'canvas2d', 'mixed'].includes(rendererType) && (
            isFrameAlertCollapsed ? (
              <motion.button
                drag
                dragConstraints={containerRef}
                dragMomentum={false}
                onClick={() => setIsFrameAlertCollapsed(false)}
                className="absolute bottom-20 right-5 z-45 h-10 w-10 rounded-full bg-white border border-[#293681]/20 shadow-2xl flex items-center justify-center text-amber-500 hover:bg-slate-50 cursor-pointer focus:outline-none focus:ring-2 focus:ring-[#293681]"
                title="Low Frame Rate detected. Click to expand."
              >
                <Cpu className="w-5 h-5 animate-spin-slow" />
              </motion.button>
            ) : (
              <motion.div
                drag
                dragConstraints={containerRef}
                dragMomentum={false}
                className="absolute bottom-20 left-5 right-5 sm:left-auto sm:right-5 sm:w-[380px] z-45 bg-white border border-[#293681]/20 text-slate-800 px-4 py-3 rounded-2xl shadow-2xl flex items-center justify-between gap-3 animate-in fade-in slide-in-from-bottom-4 duration-300 cursor-grab active:cursor-grabbing select-none"
              >
                <div className="flex items-center gap-2 pointer-events-none">
                  <Cpu className="w-4 h-4 animate-spin-slow text-amber-500 flex-shrink-0" />
                  <div className="text-left">
                    <span className="text-[10px] font-black uppercase tracking-wider block text-[#293681]">Low frame rate warning</span>
                    <span className="text-[8px] text-slate-400 font-bold uppercase tracking-widest leading-none">Recommend Capture Frame or Snapshot</span>
                  </div>
                </div>
                <div className="flex items-center gap-1.5 flex-shrink-0">
                  <button
                    onClick={handleCaptureFrame}
                    className="h-7 px-2.5 rounded-xl bg-slate-50 border border-slate-200 hover:bg-slate-100 text-slate-700 font-extrabold text-[9px] uppercase tracking-widest transition-all active:scale-95 focus:ring-2 focus:ring-[#293681] focus:outline-none"
                  >
                    Capture
                  </button>
                  <button
                    onClick={() => {
                      setReadinessState('document-loading')
                      if (iframeRef.current) {
                        const currentSrc = new URL(iframeRef.current.src)
                        currentSrc.searchParams.set("snapshot_mode", "true")
                        iframeRef.current.src = currentSrc.toString()
                      }
                    }}
                    className="h-7 px-2.5 rounded-xl bg-slate-50 border border-slate-200 hover:bg-slate-100 text-slate-700 font-extrabold text-[9px] uppercase tracking-widest transition-all active:scale-95 focus:ring-2 focus:ring-[#293681] focus:outline-none"
                  >
                    Snapshot
                  </button>
                  <button
                    onClick={() => setIsFrameAlertCollapsed(true)}
                    className="h-7 w-7 rounded-xl bg-slate-50 border border-slate-200 hover:bg-slate-100 text-slate-400 hover:text-slate-600 flex items-center justify-center transition-all active:scale-95 focus:ring-2 focus:ring-[#293681] focus:outline-none"
                    title="Minimize"
                  >
                    <Minimize2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </motion.div>
            )
          )}
        </div>
      </div>

      {/* ── Floating Mobile Thumb Bar ── */}
      {isMobileDevice && (
        <div
          id="mobile-bottom-thumb-bar"
          className="fixed bottom-3 inset-x-3 z-[9990] flex items-center justify-between gap-1.5 p-2 bg-[#0c0c14]/95 backdrop-blur-2xl border border-white/10 rounded-2xl shadow-2xl shadow-black/90 pointer-events-auto select-none"
          style={{ paddingBottom: 'max(env(safe-area-inset-bottom), 8px)' }}
        >
          {/* Mode toggle: Browse vs Comment */}
          <div className="flex items-center p-0.5 bg-white/5 border border-white/10 rounded-xl">
            <button
              type="button"
              onClick={() => {
                setFeedbackModeActive(false)
                notifyAgent(false)
                setManualPlacementMode(false)
              }}
              className={cn(
                "h-8 px-2.5 rounded-lg flex items-center gap-1 font-black text-[10px] uppercase tracking-wider transition-all cursor-pointer",
                !feedbackModeActive
                  ? "bg-white/15 text-white shadow-sm"
                  : "text-white/40 hover:text-white/70"
              )}
            >
              <MousePointer2 className="w-3 h-3" />
              <span>Browse</span>
            </button>

            <button
              type="button"
              onClick={() => {
                setFeedbackModeActive(true)
                notifyAgent(true)
                setManualPlacementMode(false)
              }}
              className={cn(
                "h-8 px-2.5 rounded-lg flex items-center gap-1 font-black text-[10px] uppercase tracking-wider transition-all cursor-pointer",
                feedbackModeActive
                  ? "bg-purple-600 text-white shadow-lg shadow-purple-900/50 scale-[1.02]"
                  : "text-white/40 hover:text-white/70"
              )}
            >
              <Zap className={cn("w-3 h-3", feedbackModeActive ? "animate-pulse" : "")} />
              <span>Comment</span>
            </button>
          </div>

          {/* View mode toggle: Mobile 📱 / Desktop 💻 */}
          <button
            type="button"
            onClick={() => {
              setMobileDesktopMode(prev => prev === 'mobile' ? 'desktop' : 'mobile')
            }}
            title={mobileDesktopMode === 'mobile' ? 'Switch to Desktop View' : 'Switch to Mobile View'}
            className={cn(
              "h-8 px-2.5 rounded-xl border flex items-center gap-1 font-black text-[9px] uppercase tracking-wider transition-all cursor-pointer",
              mobileDesktopMode === 'desktop'
                ? "bg-purple-900/40 border-purple-500/50 text-purple-300 shadow-sm"
                : "bg-white/5 border-white/10 text-white/60 hover:text-white"
            )}
          >
            <Monitor className="w-3.5 h-3.5" />
            <span>{mobileDesktopMode === 'desktop' ? 'Desktop' : 'Mobile'}</span>
          </button>

          {/* Comments feed button */}
          <button
            type="button"
            onClick={() => {
              setIsDrawerOpen(prev => !prev)
            }}
            className="h-8 px-3 rounded-xl bg-purple-600 hover:bg-purple-500 active:scale-95 text-white font-black text-[10px] uppercase tracking-wider flex items-center gap-1.5 shadow-lg shadow-purple-900/30 cursor-pointer"
          >
            <Pin className="w-3 h-3" />
            <span>Comments ({markers.length})</span>
          </button>
        </div>
      )}

      {/* ── Movable & Closable Feedback Item Modal / Drawer (Bottom sheet on mobile) ── */}
      <AnimatePresence>
        {isDrawerOpen && isMobileDevice && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            onClick={() => {
              setIsDrawerOpen(false)
              setCaptureCtx(null)
              setManualPlacementMode(false)
              setFeedbackModeActive(false)
            }}
            className="fixed inset-0 bg-black/60 backdrop-blur-sm z-[9990]"
          />
        )}
        {isDrawerOpen && (
          <motion.div 
            id="onboarding-feedback-item-form"
            role="dialog"
            aria-label="Feedback Submission Drawer"
            aria-modal="true"
            drag={isMobileDevice ? "y" : true}
            dragConstraints={isMobileDevice ? { top: 0, bottom: 0 } : undefined}
            onDragEnd={(_, info) => {
              if (isMobileDevice && info.offset.y > 100) {
                setIsDrawerOpen(false)
                setCaptureCtx(null)
                setManualPlacementMode(false)
                setFeedbackModeActive(false)
              }
            }}
            dragControls={drawerDragControls}
            dragListener={false}
            dragMomentum={false}
            initial={isMobileDevice ? { opacity: 0, y: "100%" } : { opacity: 0, scale: 0.96, y: 12 }}
            animate={isMobileDevice ? { opacity: 1, y: 0 } : { opacity: 1, scale: 1, y: 0 }}
            exit={isMobileDevice ? { opacity: 0, y: "100%" } : { opacity: 0, scale: 0.96, y: 12 }}
            transition={{ type: 'spring', damping: 28, stiffness: 260 }}
            className={cn(
              "bg-[#0d0d14]/95 backdrop-blur-2xl shadow-2xl flex flex-col border border-white/10 overflow-hidden z-[9995]",
              isMobileDevice
                ? "fixed inset-x-0 bottom-0 w-full h-[85dvh] max-h-[90dvh] rounded-t-3xl rounded-b-none border-t border-white/15 shadow-2xl"
                : "fixed top-16 right-4 sm:right-6 w-[calc(100vw-2rem)] sm:w-[420px] h-[calc(100vh-5.5rem)] max-h-[840px] rounded-3xl"
            )}
          >
            {/* Mobile swipe-down pull indicator handle */}
            {isMobileDevice && (
              <div 
                onPointerDown={(e) => drawerDragControls.start(e)}
                className="w-full py-2 flex items-center justify-center cursor-grab active:cursor-grabbing touch-none select-none bg-[#0d0d14]"
              >
                <div className="w-12 h-1.5 rounded-full bg-white/30" />
              </div>
            )}

            {/* Drawer header (Draggable Handle Only) */}
            <div 
              onPointerDown={(e) => drawerDragControls.start(e)}
              className={cn(
                "border-b border-slate-200 dark:border-white/10 flex items-center justify-between flex-shrink-0 cursor-grab active:cursor-grabbing bg-[#0d0d14]/90 select-none touch-none",
                isMobileDevice ? "p-2.5 px-3.5" : "p-4 sm:p-5"
              )}
            >
              <div className="flex items-center gap-2 sm:gap-2.5 min-w-0 pointer-events-none">
                <div className="w-6.5 h-6.5 sm:w-8 sm:h-8 rounded-lg sm:rounded-xl bg-purple-600/20 border border-purple-500/30 flex items-center justify-center flex-shrink-0">
                  <Pin className="w-3.5 h-3.5 sm:w-4 sm:h-4 text-purple-400" />
                </div>
                <div className="min-w-0">
                  <h3 className="text-[11px] sm:text-xs font-black uppercase tracking-widest text-slate-900 dark:text-white truncate">
                    {isSubmitted ? 'Comment' : isResolved ? 'Fixed ✓' : 'Leave a comment'}
                  </h3>
              <div className="flex items-center gap-1.5 mt-0.5">
                <span className={cn(
                  "px-1.5 py-0.5 rounded-full font-black uppercase tracking-widest text-[7px]",
                  isResolved ? "bg-green-500/10 border border-green-500/20 text-green-700 dark:text-green-400" :
                  "bg-purple-500/10 border border-purple-500/20 text-purple-700 dark:text-purple-400"
                )}>
                  {isResolved ? 'Fixed' : 'Open'}
                </span>
                {activeMarker?.id && (
                  <span className="font-mono text-[7px] text-slate-500 dark:text-white/30">
                    ID: {activeMarker.id}
                  </span>
                )}
              </div>
            </div>
          </div>
          <div className="flex items-center gap-1">
            {activeMarker && canMutate && (
              <button
                type="button"
                onPointerDown={(e) => e.stopPropagation()}
                onClick={async () => {
                  if (confirm('Delete this feedback pin?')) {
                    try {
                      await deleteMarkerViaApi(activeMarker.id, reviewerIdentity?.id)
                      setIsDrawerOpen(false)
                      selectMarker(null)
                      setCaptureCtx(null)
                      setManualPlacementMode(false)
                      setFeedbackModeActive(false)
                    } catch (err: any) {
                      setSubmitError(err.message || 'Failed to delete marker')
                    }
                  }
                }}
                title="Delete Feedback Pin"
                aria-label="Delete feedback pin"
                className="p-1.5 rounded-lg text-rose-400 hover:text-rose-300 hover:bg-rose-500/10 transition-all focus:ring-2 focus:ring-rose-500 focus:outline-none cursor-pointer"
              >
                <Trash2 className="w-4 h-4" />
              </button>
            )}
            <button
              type="button"
              onPointerDown={(e) => e.stopPropagation()}
              onClick={() => { setIsDrawerOpen(false); setCaptureCtx(null); setManualPlacementMode(false); setFeedbackModeActive(false) }}
              aria-label="Close feedback drawer"
              className="p-1.5 rounded-lg text-slate-400 dark:text-white/30 hover:text-slate-800 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-white/5 transition-all focus:ring-2 focus:ring-purple-500 focus:outline-none cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        <form onSubmit={handleDrawerSubmit} className="flex-1 flex flex-col min-h-0 overflow-hidden">
          <ErrorBoundary>
            <div className={cn("flex-1 overflow-y-auto min-h-0", isMobileDevice ? "p-3 flex flex-col gap-2.5" : "p-5 flex flex-col gap-5")}>

            {/* ── 1. Screenshot Evidence (Preserved with Annotations) ─── */}
            <div className="border-b border-slate-200 dark:border-white/5 pb-2">
              <button
                type="button"
                onClick={() => setScreenshotPanelExpanded(p => !p)}
                className="w-full flex items-center justify-between py-1.5 sm:py-2 text-left hover:text-slate-800 dark:hover:text-white transition-all focus:outline-none"
              >
                <span className="text-[9px] font-black uppercase tracking-widest text-slate-500 dark:text-white/50">
                  Screenshot Evidence {!screenshotPanelExpanded ? ' (Tap to expand)' : ''}
                </span>
                <ChevronDown className={cn("w-3.5 h-3.5 text-slate-400 dark:text-white/30 transition-transform", screenshotPanelExpanded ? "rotate-180" : "")} />
              </button>
              {screenshotPanelExpanded && (
                <div className="mt-2.5">
                  <div className="flex items-center gap-2 mb-3 bg-slate-100 dark:bg-white/5 p-1 rounded-xl w-fit">
                    {(['element', 'fullpage', 'region'] as const).map(mode => (
                      <button
                        key={mode}
                        type="button"
                        onClick={() => useScreenshotStore.getState().setModeForMarker(activeMarker?.id || 'new', mode)}
                        className={cn(
                          "px-2.5 py-1 rounded-lg text-[9px] font-black uppercase tracking-widest transition-all",
                          screenshotMode === mode
                            ? "bg-purple-600 text-white"
                            : "text-slate-500 dark:text-white/40 hover:text-slate-800 dark:hover:text-white/70 hover:bg-slate-200 dark:hover:bg-white/10"
                        )}
                      >
                        {mode === 'element' ? 'Elem (E)' : mode === 'fullpage' ? 'Full (F)' : 'Region (R)'}
                      </button>
                    ))}
                  </div>
                  {(() => {
                    if (pendingRegionCaptureId === activeMarker?.id) {
                      return (
                        <div className="flex flex-col items-center justify-center p-6 bg-purple-500/5 border border-purple-500/20 rounded-2xl gap-2 min-h-[120px]">
                          <StageSpinner size={20} variant="accent" />
                          <span className="text-[9px] font-black uppercase tracking-widest text-purple-400">Select a region to capture</span>
                        </div>
                      )
                    }

                    const screenshotUrl = activeMarker?.screenshot_url || captureCtx?.screenshot_data_url
                    const isScreenshotPending = screenshotUrl === 'pending'
                    const source = captureCtx?.screenshotsource || captureCtx?.screenshottype || 'unknown'
                    
                    if (screenshotUrl && !isScreenshotPending) {
                      const hasLoadError = imgErrorId === (activeMarker?.id || 'current')
                      if (hasLoadError) {
                        return (
                          <div className="flex flex-col items-center justify-center p-6 bg-slate-50 dark:bg-white/[0.01] border border-slate-200 dark:border-white/[0.04] rounded-2xl min-h-[120px] gap-2">
                            <span className="text-[9px] font-black uppercase tracking-widest text-red-400">Failed to load screenshot</span>
                            <span className="text-[8.5px] text-slate-400 dark:text-white/30 font-mono">Image load crashed</span>
                          </div>
                        )
                      }
                      return (
                        <div className="space-y-2">
                          <div className="flex justify-between items-center px-1 mb-2">
                            <div className="flex items-center gap-2">
                              <span className="text-[8px] font-black uppercase tracking-widest text-slate-500 dark:text-white/40">
                                {needsRecaptureMap.current[activeMarker?.id || ''] ? '⚠️ Position changed' : 'Image Preview'}
                              </span>
                              {isRecapturing[activeMarker?.id || ''] && (
                                <span className="flex items-center gap-1.5 bg-yellow-500/20 text-yellow-400 border border-yellow-500/30 px-1.5 py-0.5 rounded text-[8px] font-mono animate-pulse">
                                  <StageSpinner size={8} variant="accent" />
                                  Updating screenshot…
                                </span>
                              )}
                            </div>
                            <div className="flex items-center gap-1.5">
                              <button
                                type="button"
                                onClick={() => triggerScreenshotRecapture(activeMarker!.id)}
                                className={cn(
                                  "flex items-center gap-1 px-2.5 py-1 rounded-lg text-[9px] font-black uppercase tracking-widest transition-all",
                                  needsRecaptureMap.current[activeMarker?.id || '']
                                    ? "bg-yellow-500/10 border border-yellow-500/30 text-yellow-400 hover:bg-yellow-500/20 animate-pulse"
                                    : "bg-slate-100 dark:bg-white/5 border border-slate-200 dark:border-white/10 text-slate-700 dark:text-white/70 hover:bg-slate-200 dark:hover:bg-white/10 hover:text-slate-900 dark:hover:text-white"
                                )}
                                title="Retake Screenshot"
                              >
                                Retake
                              </button>
                              <button
                                type="button"
                                onClick={() => setIsDrawingModeActive(d => !d)}
                                className={cn(
                                  "flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[9px] font-black uppercase tracking-widest transition-all",
                                  isDrawingModeActive
                                    ? "bg-purple-600/20 text-purple-400 border border-purple-500/30"
                                    : "bg-slate-100 dark:bg-white/5 border border-slate-200 dark:border-white/10 text-slate-700 dark:text-white/70 hover:bg-slate-200 dark:hover:bg-white/10 hover:text-slate-900 dark:hover:text-white"
                                )}
                              >
                                <Pencil className="w-3 h-3" />
                                {isDrawingModeActive ? 'Close Drawing' : 'Draw Annotation'}
                              </button>
                            </div>
                          </div>

                          {isDrawingModeActive ? (
                            <DrawingCanvas
                              baseImageUrl={screenshotUrl}
                              initialShapes={annotationShapes}
                              onSave={(annotatedUrl, shapes) => {
                                setAnnotatedScreenshotUrl(annotatedUrl)
                                setAnnotationShapes(shapes)
                              }}
                            />
                          ) : (
                            <div className="relative rounded-xl overflow-hidden border border-slate-200 dark:border-white/10 max-h-[240px] overflow-y-auto bg-black/30">
                              {/* eslint-disable-next-line @next/next/no-img-element */}
                              <img
                                src={annotatedScreenshotUrl || screenshotUrl}
                                alt="Page snapshot at capture time"
                                className="w-full h-auto block"
                                onError={() => setImgErrorId(activeMarker?.id || 'current')}
                              />
                            </div>
                          )}

                          <div className="flex items-center justify-between text-[8px] font-black uppercase tracking-widest text-slate-400 dark:text-white/30 px-1">
                            <span>Page snapshot at capture time</span>
                            <span className="bg-purple-500/20 text-purple-400 border border-purple-500/30 px-1.5 py-0.5 rounded text-[7px] font-mono">
                              Source: {source}
                            </span>
                          </div>
                        </div>
                      )
                    } else if (isScreenshotPending) {
                      return (
                        <div className="flex flex-col items-center justify-center p-6 bg-slate-50 dark:bg-white/[0.01] border border-slate-200 dark:border-white/[0.04] rounded-2xl gap-2 min-h-[120px]">
                          <StageSpinner size={20} variant="accent" />
                          <span className="text-[9px] font-black uppercase tracking-widest text-slate-500 dark:text-white/40">Generating screenshot...</span>
                        </div>
                      )
                    } else {
                      return (
                        <div className="flex flex-col items-center justify-center p-6 bg-slate-50 dark:bg-white/[0.01] border border-slate-200 dark:border-white/[0.04] rounded-2xl min-h-[100px] gap-3">
                          <span className="text-[9px] font-black uppercase tracking-widest text-slate-400 dark:text-white/30">Screenshot unavailable</span>
                          {screenshotPermission !== 'granted' && (
                            <button
                              type="button"
                              onClick={() => {
                                useScreenshotStore.getState().setPermission('pending')
                              }}
                              className="text-[8.5px] font-black uppercase tracking-widest px-3 py-1.5 rounded-xl border border-purple-500/30 bg-purple-500/10 text-purple-400 hover:bg-purple-500/20 transition-all focus:ring-2 focus:ring-purple-400 focus:outline-none"
                            >
                              Enable Screen Capture
                            </button>
                          )}
                        </div>
                      )
                    }
                  })()}
                </div>
              )}
            </div>

            {/* ── 2. Issue Title ── */}
            <div className="space-y-1 sm:space-y-2">
              <label className="text-[9px] font-black uppercase tracking-widest text-slate-500 dark:text-white/40 block">
                Issue Title <span className="text-purple-400">*</span>
              </label>
              <input
                type="text"
                required
                disabled={isFormReadOnly}
                placeholder="e.g. Navigation overlaps logo, Button broken"
                value={issueTitle}
                onChange={(e) => {
                  const val = e.target.value
                  setIssueTitle(val)
                  if (!isIssueTypeManuallySet) {
                    setIssueType(inferIssueType(captureCtx, val, noteText))
                  }
                }}
                className={cn(
                  "w-full bg-slate-50 border border-slate-200 text-slate-900 placeholder:text-slate-400 dark:bg-white/[0.03] dark:border-white/[0.08] dark:text-white dark:placeholder:text-white/20 rounded-xl sm:rounded-2xl focus:ring-2 focus:ring-purple-500 focus:border-purple-500/50 outline-none transition-all disabled:opacity-50 disabled:cursor-not-allowed",
                  isMobileDevice ? "h-9 px-3 text-xs" : "h-11 px-4 text-xs"
                )}
              />
            </div>

            {/* ── 3. Describe the problem (Description immediately after Title) ── */}
            <div className="space-y-1 sm:space-y-2">
              <label className="text-[9px] font-black uppercase tracking-widest text-slate-700 dark:text-white/40 block">
                Describe the problem <span className="text-slate-500 dark:text-white/20">(optional)</span>
              </label>
              <textarea
                rows={isMobileDevice ? 2 : 4}
                disabled={isFormReadOnly}
                placeholder="What's wrong here? e.g. 'Button doesn't respond on mobile'…"
                value={noteText}
                onChange={(e) => {
                  const val = e.target.value
                  setNoteText(val)
                  if (!isIssueTypeManuallySet) {
                    setIssueType(inferIssueType(captureCtx, issueTitle, val))
                  }
                }}
                className={cn(
                  "w-full bg-slate-50 border border-slate-200 text-slate-900 placeholder:text-slate-400 dark:bg-white/[0.03] dark:border-white/[0.08] dark:text-white dark:placeholder:text-white/20 rounded-xl sm:rounded-2xl focus:ring-2 focus:ring-purple-500 focus:border-purple-500/50 outline-none resize-none leading-relaxed transition-all disabled:opacity-50 disabled:cursor-not-allowed",
                  isMobileDevice ? "p-2.5 text-xs" : "p-4 text-xs"
                )}
              />
            </div>

            {/* ── 4 & 5. Issue Type & Severity (Side-by-side on mobile, stacked on desktop) ── */}
            <div className={cn(isMobileDevice ? "grid grid-cols-2 gap-2" : "space-y-4")}>
              {/* Issue Type */}
              <div className="space-y-1 sm:space-y-2">
                <label className="text-[9px] font-black uppercase tracking-widest text-slate-700 dark:text-white/40 block">
                  Issue Type <span className="text-purple-400">*</span>
                </label>
                <div className="relative">
                  <select
                    disabled={isFormReadOnly}
                    value={issueType}
                    onChange={(e) => {
                      setIssueType(e.target.value as IssueType)
                      setIsIssueTypeManuallySet(true)
                    }}
                    className={cn(
                      "w-full bg-slate-50 border border-slate-200 text-slate-900 dark:bg-[#0f0f15] dark:border-white/[0.08] dark:text-white focus:ring-2 focus:ring-purple-500 focus:border-purple-500/50 outline-none transition-all cursor-pointer appearance-none",
                      isMobileDevice ? "h-9 px-2.5 text-[11px] rounded-xl" : "h-11 px-4 text-xs rounded-2xl"
                    )}
                  >
                    {ISSUE_TYPES.map((t) => (
                      <option key={t.value} value={t.value}>
                        {t.label}
                      </option>
                    ))}
                  </select>
                  <div className="absolute inset-y-0 right-2 sm:right-4 flex items-center pointer-events-none text-slate-500 dark:text-white/40">
                    <ChevronDown className="w-3.5 h-3.5 sm:w-4 sm:h-4" />
                  </div>
                </div>
              </div>

              {/* Severity */}
              <div className="space-y-1 sm:space-y-2">
                <label className="text-[9px] font-black uppercase tracking-widest text-slate-500 dark:text-white/40 block">Severity</label>
                <div className="relative">
                  <select
                    disabled={isFormReadOnly}
                    value={severity}
                    onChange={(e) => setSeverity(e.target.value as Severity)}
                    className={cn(
                      "w-full bg-slate-50 border border-slate-200 text-slate-900 dark:bg-[#0f0f15] dark:border-white/[0.08] dark:text-white focus:ring-2 focus:ring-purple-500 focus:border-purple-500/50 outline-none transition-all cursor-pointer appearance-none",
                      isMobileDevice ? "h-9 px-2.5 text-[11px] rounded-xl" : "h-11 px-4 text-xs rounded-2xl"
                    )}
                  >
                    <option value="low">Low</option>
                    <option value="medium">Medium</option>
                    <option value="high">High</option>
                    <option value="critical">Critical</option>
                  </select>
                  <div className="absolute inset-y-0 right-2 sm:right-4 flex items-center pointer-events-none text-slate-500 dark:text-white/40">
                    <ChevronDown className="w-3.5 h-3.5 sm:w-4 sm:h-4" />
                  </div>
                </div>
              </div>
            </div>

            {/* ── 6. Status Dropdown (If Submitted) ── */}
            {isSubmitted && (
              <div className="space-y-1 sm:space-y-2">
                <label className="text-[9px] font-black uppercase tracking-widest text-slate-500 dark:text-white/40 block">Status</label>
                <div className="relative">
                  <select
                    disabled={isFormReadOnly}
                    value={statusVal}
                    onChange={(e) => {
                      const newStatus = e.target.value
                      setStatusVal(newStatus)
                      console.log(`[OBSERVABILITY] [STATUS_CHANGE_DRAFT] Draft status changed to: ${newStatus}`)
                    }}
                    className={cn(
                      "w-full bg-slate-50 border border-slate-200 text-slate-900 dark:bg-[#0f0f15] dark:border-white/[0.08] dark:text-white focus:ring-2 focus:ring-purple-500 focus:border-purple-500/50 outline-none transition-all cursor-pointer appearance-none",
                      isMobileDevice ? "h-9 px-2.5 text-[11px] rounded-xl" : "h-11 px-4 text-xs rounded-2xl"
                    )}
                  >
                    <option value="new">Open</option>
                    <option value="resolved">Fixed</option>
                  </select>
                  <div className="absolute inset-y-0 right-2 sm:right-4 flex items-center pointer-events-none text-slate-500 dark:text-white/40">
                    <ChevronDown className="w-3.5 h-3.5 sm:w-4 sm:h-4" />
                  </div>
                </div>
              </div>
            )}

            {/* ── AI Copilot Benchmark Inspiration Card ── */}
            {(() => {
              const rectJson = (activeMarker as any)?.element_rect_json
              const bName = (activeMarker as any)?.benchmark_name || rectJson?.benchmark_name || rectJson?.metadata?.benchmark_name
              const bUrl = (activeMarker as any)?.benchmark_url || rectJson?.benchmark_url || rectJson?.metadata?.benchmark_url
              const bDirective = (activeMarker as any)?.developer_directive || rectJson?.developer_directive || rectJson?.metadata?.developer_directive
              if (!bName && !bDirective) return null

              return (
                <div className="p-3.5 rounded-xl sm:rounded-2xl bg-violet-950/20 border border-violet-500/25 space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="text-[10px] font-extrabold uppercase tracking-wider text-violet-400 flex items-center gap-1.5">
                      <Sparkles className="w-3.5 h-3.5 text-violet-400 animate-pulse" />
                      Benchmark Inspiration
                    </span>
                    {bUrl && (
                      <a
                        href={bUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 text-[10px] font-medium text-violet-300 hover:text-white underline underline-offset-2 transition-colors"
                      >
                        <span>View Benchmark</span>
                        <ExternalLink className="w-2.5 h-2.5" />
                      </a>
                    )}
                  </div>
                  {bName && (
                    <p className="text-xs font-bold text-white/95">
                      {bName}
                    </p>
                  )}
                  {bDirective && (
                    <div className="text-[10px] text-white/70 font-mono bg-black/40 p-2.5 rounded-xl border border-white/5 space-y-0.5">
                      <span className="text-violet-400 font-bold block uppercase text-[8.5px]">Developer Directive:</span>
                      <p className="leading-relaxed">{bDirective}</p>
                    </div>
                  )}
                </div>
              )
            })()}

            {/* ── Coordinates & Diagnostics (collapsible on mobile, open on desktop) ── */}
            {captureCtx && (
              <details className="bg-slate-50 border border-slate-200 dark:bg-white/[0.02] dark:border-white/[0.04] rounded-xl sm:rounded-2xl p-2.5 sm:p-3.5 group">
                <summary className="flex items-center justify-between cursor-pointer select-none">
                  <span className="text-[8px] font-black uppercase tracking-widest text-purple-600 dark:text-purple-400">Captured Context ({captureCtx.x}, {captureCtx.y})</span>
                  <span className="text-[8px] text-slate-400 font-mono group-open:rotate-180 transition-transform">▼</span>
                </summary>
                <div className="mt-2.5 flex flex-col gap-2">
                  {/* Target Element Selector & Info */}
                  {(captureCtx.element_selector || captureCtx.xpath || captureCtx.element_tag) && (
                    <div className="space-y-1 font-mono text-[9px] bg-slate-100 dark:bg-white/5 p-2 rounded-xl border border-slate-200 dark:border-white/5">
                      <div className="text-purple-700 dark:text-purple-300 font-bold flex items-center gap-1.5">
                        <span>Tag: &lt;{captureCtx.element_tag || 'element'}&gt;</span>
                      </div>
                      {captureCtx.element_selector && (
                        <div className="text-slate-600 dark:text-white/70 truncate" title={captureCtx.element_selector}>
                          <span className="text-slate-400 dark:text-white/30 font-sans">Selector: </span>{captureCtx.element_selector}
                        </div>
                      )}
                      {captureCtx.xpath && (
                        <div className="text-slate-600 dark:text-white/70 truncate" title={captureCtx.xpath}>
                          <span className="text-slate-400 dark:text-white/30 font-sans">XPath: </span>{captureCtx.xpath}
                        </div>
                      )}
                    </div>
                  )}

                  {/* Console Errors captured at pin moment */}
                  {captureCtx.console_errors && captureCtx.console_errors.length > 0 && (
                    <div className="space-y-1">
                      <span className="text-[8px] font-black text-rose-500 dark:text-rose-400 uppercase tracking-widest block">
                        Console Errors ({captureCtx.console_errors.length}):
                      </span>
                      <div className="max-h-24 overflow-y-auto space-y-1.5 font-mono text-[9px] text-rose-600 dark:text-rose-300 custom-scrollbar">
                        {captureCtx.console_errors.map((err: any, i: number) => (
                          <div key={i} className="truncate bg-rose-500/10 p-1.5 rounded-lg border border-rose-500/20" title={typeof err === 'string' ? err : err.message}>
                            ⚠️ {typeof err === 'string' ? err : err.message || JSON.stringify(err)}
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {/* Network Errors captured at pin moment */}
                  {captureCtx.network_errors && captureCtx.network_errors.length > 0 && (
                    <div className="space-y-1">
                      <span className="text-[8px] font-black text-amber-500 dark:text-amber-400 uppercase tracking-widest block">
                        Network Errors ({captureCtx.network_errors.length}):
                      </span>
                      <div className="max-h-24 overflow-y-auto space-y-1.5 font-mono text-[9px] text-amber-600 dark:text-amber-300 custom-scrollbar">
                        {captureCtx.network_errors.map((net: any, i: number) => (
                          <div key={i} className="truncate bg-amber-500/10 p-1.5 rounded-lg border border-amber-500/20" title={net.url}>
                            🌐 [{net.status || 'ERR'}] {net.method || 'GET'} {net.url}
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              </details>
            )}
          </div>

          {/* Submit actions - Sticky Bottom Bar */}
          <div className={cn("border-t border-slate-200 dark:border-white/10 flex flex-col gap-2 flex-shrink-0 bg-[#0d0d14] z-20", isMobileDevice ? "p-3 pb-[max(env(safe-area-inset-bottom),14px)] shadow-2xl" : "p-5")}>
            {submitSuccess ? (
              <div className="h-11 sm:h-12 w-full rounded-xl sm:rounded-2xl bg-emerald-500/10 border border-emerald-500/20 flex items-center justify-center gap-2 text-emerald-400 font-extrabold text-[10px] uppercase tracking-wider animate-pulse">
                <Check className="w-4 h-4" />
                Feedback Pinned!
              </div>
            ) : (
              <>
                {isFormReadOnly ? (
                  <button
                    type="button"
                    disabled
                    className="h-11 sm:h-12 w-full rounded-xl sm:rounded-2xl bg-green-500/10 border border-green-500/20 text-green-400 font-extrabold text-[9.5px] sm:text-[10px] uppercase tracking-widest cursor-not-allowed flex items-center justify-center gap-2"
                  >
                    Fixed ✓ (Read Only)
                  </button>
                ) : (
                  <button
                    type="submit"
                    disabled={isSubmitting}
                    aria-label={isSubmitted ? "Update feedback pin" : "Submit feedback pin"}
                    className={cn(
                      "w-full rounded-xl sm:rounded-2xl bg-purple-600 hover:bg-purple-500 disabled:bg-purple-900/40 disabled:text-white/30 text-white font-extrabold uppercase tracking-widest transition-all flex items-center justify-center gap-2 shadow-lg shadow-purple-950/30 focus:ring-2 focus:ring-purple-500 focus:outline-none cursor-pointer",
                      isMobileDevice ? "h-11 text-[11px]" : "h-12 text-[10px]"
                    )}
                  >
                    {isSubmitting ? (
                      <StageSpinner size={16} variant="white" />
                    ) : isSubmitted ? (
                      <><Check className="w-3.5 h-3.5" /> Update Feedback</>
                    ) : (
                      <><Pin className="w-3.5 h-3.5" /> Submit Feedback</>
                    )}
                  </button>
                )}
              </>
            )}
            {submitError && (
              <p className="text-rose-400 text-[10px] font-bold text-center leading-snug animate-in fade-in slide-in-from-top-1">
                {submitError}
              </p>
            )}
            {activeMarker && canMutate && (
              <button
                type="button"
                onClick={async () => {
                  try {
                    await deleteMarkerViaApi(activeMarker.id, reviewerIdentity?.id)
                    setIsDrawerOpen(false)
                    selectMarker(null)
                    setCaptureCtx(null)
                    setManualPlacementMode(false)
                    setFeedbackModeActive(false)
                  } catch (err: any) {
                    setSubmitError(err.message || 'Failed to delete marker')
                  }
                }}
                className={cn(
                  "w-full rounded-xl sm:rounded-2xl bg-rose-950/30 border border-rose-500/30 hover:bg-rose-500/20 text-rose-400 font-extrabold uppercase tracking-widest transition-all focus:ring-2 focus:ring-rose-500 focus:outline-none",
                  isMobileDevice ? "h-8 text-[8.5px]" : "h-10 text-[9px]"
                )}
              >
                Delete Feedback Pin
              </button>
            )}
            <button
              type="button"
              onClick={() => { setIsDrawerOpen(false); setCaptureCtx(null); setManualPlacementMode(false); setFeedbackModeActive(false) }}
              className={cn(
                "w-full rounded-xl sm:rounded-2xl bg-slate-50 hover:bg-slate-100 dark:bg-white/[0.03] dark:hover:bg-white/[0.07] text-slate-500 hover:text-slate-800 dark:text-white/50 dark:hover:text-white/80 font-black uppercase tracking-widest transition-all focus:ring-2 focus:ring-purple-500 focus:outline-none",
                isMobileDevice ? "h-8 text-[8.5px]" : "h-10 text-[9px]"
              )}
            >
              Cancel
            </button>
          </div>
        </ErrorBoundary>
      </form>
      </motion.div>
      )}
      </AnimatePresence>

      <SupportDiagnosticsPanel
        sessionId={sessionId}
        projectId={projectId}
        rendererType={rendererType}
        heavyMode={heavy_mode}
        currentUrl={currentUrl}
        failedAssetsCount={failedAssets.length}
        lastMarkerStatus={{
          status: isSubmitting ? 'submitting' : submitSuccess ? 'success' : 'idle',
          message: submitSuccess ? 'Marker successfully placed.' : ''
        }}
      />

      {isSharePanelOpen && (
        <div className="fixed inset-0 bg-black/60 backdrop-blur-sm z-[2147483647] flex items-center justify-center p-4">
          <div className="relative w-full max-w-lg bg-[#0d0d14] rounded-3xl border border-white/10 shadow-2xl overflow-hidden">
            <ShareLinkPanel
              sessionId={sessionId}
              onClose={() => setIsSharePanelOpen(false)}
            />
          </div>
        </div>
      )}
      {/* ── Movable & Closable Focus Mode Control Bar ── */}
      {isHeaderCollapsed && !isFocusBarDismissed && (
        <motion.div
          drag
          dragMomentum={false}
          onDragStart={() => { isDraggingExitFocusRef.current = true }}
          onDragEnd={() => { 
            setTimeout(() => { isDraggingExitFocusRef.current = false }, 120) 
          }}
          className="fixed top-4 right-4 z-[9999] flex items-center gap-2 p-1.5 pl-3 pr-2 rounded-2xl border border-purple-500/40 bg-[#0d0d14]/95 text-white shadow-2xl backdrop-blur-md cursor-grab active:cursor-grabbing select-none group"
        >
          {/* Open Feedback Button inside Focus Mode */}
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation()
              if (isDraggingExitFocusRef.current) return
              toggleCommandCenter()
            }}
            className={cn(
              "h-7 px-3 rounded-xl font-extrabold text-[10px] uppercase tracking-wider flex items-center gap-1.5 transition-all cursor-pointer border active:scale-95",
              isCommandCenterOpen
                ? "bg-purple-600 text-white border-purple-400 shadow-md shadow-purple-900/50"
                : "bg-purple-500/10 hover:bg-purple-500/20 text-purple-300 border-purple-500/30"
            )}
          >
            {isCommandCenterOpen ? <PanelRightClose className="w-3.5 h-3.5" /> : <MessageSquare className="w-3.5 h-3.5" />}
            <span>Open Feedback</span>
            {markerCount > 0 && (
              <span className="bg-purple-400 text-purple-950 text-[8.5px] font-mono font-black px-1.5 py-0.2 rounded-md ml-0.5 animate-pulse">
                {markerCount}
              </span>
            )}
          </button>

          {/* Exit Focus Mode Button */}
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation()
              if (isDraggingExitFocusRef.current) return
              onHeaderCollapsedChange?.(false)
            }}
            title="Exit Focus Mode (Show Headers)"
            className="h-7 px-3 rounded-xl font-extrabold text-[10px] uppercase tracking-wider flex items-center gap-1.5 transition-all cursor-pointer border border-white/15 bg-white/5 hover:bg-white/10 text-slate-200 active:scale-95"
          >
            <Maximize2 className="w-3.5 h-3.5" />
            <span>Exit Focus</span>
          </button>

          {/* Dismiss Bar Button */}
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation()
              setIsFocusBarDismissed(true)
            }}
            title="Hide Focus Controls"
            className="p-1 rounded-lg text-slate-400 hover:text-white hover:bg-white/10 transition-colors cursor-pointer ml-0.5"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </motion.div>
      )}

      {isHeaderCollapsed && isFocusBarDismissed && (
        <button
          type="button"
          onClick={() => setIsFocusBarDismissed(false)}
          title="Restore Focus Mode Controls"
          className="fixed top-4 right-4 z-[9999] p-2.5 rounded-full border border-purple-500/40 bg-[#0d0d14]/90 hover:bg-[#0d0d14] text-purple-400 hover:text-white shadow-xl backdrop-blur-md transition-all cursor-pointer hover:scale-110 active:scale-95"
        >
          <Maximize2 className="w-4 h-4" />
        </button>
      )}

      {/* ── AI Canvas Copilot Floating Bar ── */}
      <CanvasCopilotBar
        iframeRef={iframeRef}
        sessionId={sessionId}
        projectId={projectId}
        currentUrl={currentUrl}
        reviewerId={reviewerIdentity?.id}
        onPinCreated={(marker) => {
          onMarkerCreated?.(marker)
        }}
        activeMarker={selectedMarkerId ? markersById[selectedMarkerId] : null}
        onClearActiveMarker={() => selectMarker(null)}
      />
    </div>
  )
}
