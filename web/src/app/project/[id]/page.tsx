'use client'

import { useEffect, useRef, useState, useCallback, useMemo } from 'react'
import { createPortal } from 'react-dom'
import { useParams, useRouter, useSearchParams } from 'next/navigation'
import { Loader2, ArrowLeft, Share2, PanelRightClose, PanelRightOpen, AlertCircle, BarChart3, Sparkles, ChevronDown, ExternalLink, MapPin, Eye, Zap, Play, Compass, Minimize2, Maximize2 } from 'lucide-react'
import { useScreenshotStore } from '@/store/screenshotStore'
import { Button } from '@/components/ui/button'
import { ExportPanel } from '@/components/ExportPanel'
import { ReportEmailModal } from '@/components/ReportEmailModal'
import { DesignSystemPanel } from '@/components/DesignSystemPanel'
import { ShareLinkPanel } from '@/components/share/ShareLinkPanel'
import { ShareLinkButton } from '@/components/share/ShareLinkButton'
import FeedbackFeed from '@/components/FeedbackFeed'
import FeedbackAnalyticsPanel from '@/components/FeedbackAnalyticsPanel'
import { Palette } from 'lucide-react'
import { AuditSurface } from '@/components/audit/AuditSurface'
import { api, getApiBaseUrl } from '@/lib/api'
import { Suspense } from 'react'
import { ObservationDetails } from '@/components/audit/ObservationDetails'
import { StageLoader } from '@/components/ui/StageLoader'

import { useRealtimeSync } from '@/hooks/useRealtimeSync'
import { useSessionSocket } from '@/hooks/useSessionSocket'

import { useScreenCapture } from '@/hooks/useScreenCapture'
import { useViewportHeight } from '@/hooks/useViewportHeight'
import { useProjectStore } from '@/store/projectStore'
import { useRealtimeStore } from '@/store/realtimeStore'
import { useMarkerStore } from '@/store/markerStore'
import { useNotificationStore } from '@/store/useNotificationStore'
import { useUIStore } from '@/store/uiStore'
import { useSessionStore } from '@/store/sessionStore'
import { cn } from '@/lib/utils'
import { AnimatePresence, motion } from 'framer-motion'
import { ThemeSegmentedControl } from '@/components/ThemeToggle'
import { NotificationBell } from '@/components/notifications/NotificationBell'

const API_BASE = getApiBaseUrl()
const WS_BASE  = (process.env.NEXT_PUBLIC_WS_BASE  || '').replace(/\/$/, '')

const drawerVariants = {
  open: { x: 0, y: 0 },
  closed: (custom: { isMobile: boolean; isDesktop: boolean }) => ({
    x: custom.isDesktop ? 400 : (custom.isMobile ? 0 : "100%"),
    y: custom.isMobile ? "100%" : 0
  })
}

function ProjectPageContent() {
  const [hasMounted, setHasMounted] = useState(false)
  useEffect(() => {
    setHasMounted(true)
  }, [])

  const isMobile = hasMounted ? window.innerWidth < 768 : false
  const isDesktop = hasMounted ? window.innerWidth >= 1024 : false
  const params = useParams()
  const id = typeof params.id === 'string' ? params.id : Array.isArray(params.id) ? params.id[0] : ''
  const router = useRouter()
  const searchParams = useSearchParams()
  const querySessionId = searchParams.get('session')
  const queryMarkerId = searchParams.get('marker')
  const view = searchParams.get('view') || 'canvas'

  // Granular Stores
  const { 
    projects, 
    currentProject, 
    fetchProjects, 
    setCurrentProject,
    loading: isProjectLoading, 
    error: projectError 
  } = useProjectStore()
  
  const markerCount = useMarkerStore(state => state.orderedMarkerIds.length)

  const { activeTesters, setConnected, updateCursor } = useRealtimeStore()
  
  const { 
    isCommandCenterOpen, 
    isExportPanelOpen, 
    isDesignSystemOpen,
    isSharePanelOpen,
    isAnalyticsOpen,
    toggleCommandCenter, 
    toggleExportPanel,
    toggleDesignSystem,
    toggleSharePanel,
    toggleAnalytics
  } = useUIStore()

  const { heavy_mode, renderer_type } = useSessionStore()
  
  const [proxyStatus, setProxyStatus] = useState<'loading' | 'ok' | 'advanced' | 'failed'>('loading')
  const iframeRef = useRef<HTMLIFrameElement>(null)
  const lastEmitRef = useRef(0)
  const mainRectRef = useRef<DOMRect | null>(null)
  
  const screenCapture = useScreenCapture()
  const [sessionId, setSessionId] = useState<string | null>(null)
  const [showReportEmailModal, setShowReportEmailModal] = useState(false)
  const [isMoreMenuOpen, setIsMoreMenuOpen] = useState(false)
  const addToast = useUIStore(s => s.addToast)
  const viewportHeight = useViewportHeight()
  const [isHeaderCollapsed, setIsHeaderCollapsed] = useState(false)
  const isDraggingExitFocusRef = useRef(false)

  const handleGenerateReport = useCallback(() => {
    if (!sessionId) return
    const reportUrl = `${window.location.origin}/report/${sessionId}`
    navigator.clipboard.writeText(reportUrl)
      .then(() => {
        addToast('Report link copied — share this with your client', 'success')
      })
      .catch(() => {
        addToast('Failed to copy link, but opening email client option...', 'error')
      })
    setShowReportEmailModal(true)
  }, [sessionId, addToast])

  const handleJumpToCanvas = useCallback((markerId: string) => {
    useMarkerStore.getState().selectMarker(markerId)
    const url = new URL(window.location.href)
    url.searchParams.set('view', 'canvas')
    router.push(url.pathname + url.search)
  }, [router])

  // Retrieve or create active audit session on mount
  useEffect(() => {
    if (!id) return
    async function initSession() {
      try {
        if (querySessionId) {
          setSessionId(querySessionId)
          return
        }
        const list = await api.sessions.getSessions(id)
        if (list && list.length > 0) {
          // Use most recent session
          const sorted = list.sort((a: any, b: any) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime())
          setSessionId(sorted[0].id)
        } else {
          // Create a new session
          const newSession = await api.sessions.createSession({ 
            project_id: id, 
            title: `Review Session - ${new Date().toLocaleDateString()}` 
          })
          setSessionId(newSession.id)
        }
      } catch (err) {
        console.error("Failed to resolve session:", err)
      }
    }
    initSession()
  }, [id, querySessionId])

  // Below tablet breakpoint or in heavy mode, collapse the command center by default on mount
  useEffect(() => {
    if (typeof window !== 'undefined') {
      if (window.innerWidth < 1024 || heavy_mode) {
        toggleCommandCenter(false)
      } else {
        toggleCommandCenter(true)
      }
    }
  }, [toggleCommandCenter, heavy_mode])

  // Auto-focus and open observation details if marker is specified in URL redirect
  useEffect(() => {
    if (!queryMarkerId) return
    const timer = setTimeout(() => {
      useMarkerStore.getState().selectMarker(queryMarkerId)
      if (typeof window !== 'undefined' && window.innerWidth >= 768) {
        toggleCommandCenter(true)
      }
    }, 600)
    return () => clearTimeout(timer)
  }, [queryMarkerId, sessionId, toggleCommandCenter])

  // A11y Focus Management: shift focus to close button when opened, restore to trigger when closed
  useEffect(() => {
    if (typeof window === 'undefined') return
    if (isCommandCenterOpen) {
      setTimeout(() => {
        const closeBtn = document.getElementById('close-command-center-btn') || document.getElementById('command-center-trigger')
        if (closeBtn) closeBtn.focus()
      }, 150)
    } else {
      const triggerBtn = document.getElementById('command-center-trigger')
      if (triggerBtn) {
        setTimeout(() => triggerBtn.focus(), 150)
      }
    }
  }, [isCommandCenterOpen])

  // Escape key listener to dismiss command center drawer on mobile/tablet
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && isCommandCenterOpen) {
        toggleCommandCenter(false)
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [isCommandCenterOpen, toggleCommandCenter])

  // Listen for window resize to recover and adapt layout state cleanly
  useEffect(() => {
    if (typeof window === 'undefined') return
    let wasMobile = window.innerWidth < 768
    
    const handleResize = () => {
      mainRectRef.current = null
      const isMobile = window.innerWidth < 768
      if (isMobile !== wasMobile) {
        if (isMobile) {
          toggleCommandCenter(false)
        } else {
          toggleCommandCenter(true)
        }
        wasMobile = isMobile
      }
    }
    
    window.addEventListener('resize', handleResize)
    return () => window.removeEventListener('resize', handleResize)
  }, [toggleCommandCenter])

  // Clear rect cache on panel layout transitions
  useEffect(() => {
    mainRectRef.current = null
  }, [isCommandCenterOpen, isExportPanelOpen, isDesignSystemOpen, isSharePanelOpen, isAnalyticsOpen])

  // One-time init — offer screen capture when user first holds Ctrl
  useEffect(() => {
    const onFirstCtrl = async (e: KeyboardEvent) => {
      if (e.key !== 'Control') return
      if (screenCapture.isActive()) return
      await screenCapture.init()
    }
    window.addEventListener('keydown', onFirstCtrl)
    return () => window.removeEventListener('keydown', onFirstCtrl)
  }, [screenCapture])

  // Real-time synchronization callback
  const onMessage = useCallback((msg: any) => {
    switch (msg.type) {
      case 'COMMENT_TRIAGED':
        // Legacy event: triage data now arrives as a marker_updated realtime event.
        // If the server sends a marker payload, upsert it; otherwise silently ignore.
        if (msg.marker) {
          useMarkerStore.getState().upsertMarkerFromServer(msg.marker)
        }
        break

      case 'NEW_COMMENT':
        // Legacy event: new feedback pins now arrive as marker_created realtime events.
        if (msg.marker) {
          useMarkerStore.getState().upsertMarkerFromServer(msg.marker)
        }
        break

      case 'CURSOR_MOVE':
        updateCursor(msg.tester_id, msg.x, msg.y, msg.name || msg.tester_name)
        break

      case 'notification_dispatched': {
        const payload = msg.data || msg
        useNotificationStore.getState().addNotification(payload)
        const actor = payload.actor_name ? `${payload.actor_name}: ` : ''
        const title = payload.title || payload.event_type || 'New Notification'
        useUIStore.getState().addToast(`${actor}${title}`, 'info')
        break
      }

      default:
        // Forward all other events (marker_created, marker_updated, marker_deleted,
        // session_snapshot, presence_updated, etc.) to the marker store handler.
        useMarkerStore.getState().handleRealtimeEvent(msg)
        break
    }
  }, [updateCursor])




  const { connected, send } = useRealtimeSync({
    projectId: id,
    onMessage,
    enabled: !!id
  })

  const actor = useMemo(() => {
    return { id: 'developer-user', role: 'developer' as const }
  }, [])

  useSessionSocket(sessionId || '', actor)


  // Initial Sync
  useEffect(() => {
    if (!id) return
    
    const storeProjects = useProjectStore.getState().projects
    if (storeProjects.length > 0) {
      const found = storeProjects.find(p => p.id === id)
      if (found) {
        setCurrentProject(found)
        return
      }
    }
    
    async function init() {
      try {
        await fetchProjects()
        const found = useProjectStore.getState().projects.find(p => p.id === id)
        if (found) setCurrentProject(found)
      } catch (err) {
        console.error("Failed to load project on sync:", err)
      }
    }

    init()
  }, [id, fetchProjects, setCurrentProject])

  // Mouse Tracking
  const handleMouseMove = (e: React.MouseEvent) => {
    if (heavy_mode) return // Skip mouse cursor sync in heavy mode to reduce pointer listeners complexity
    const now = Date.now()
    if (now - lastEmitRef.current < 50) return
    lastEmitRef.current = now

    if (connected) {
      if (!mainRectRef.current) {
        mainRectRef.current = e.currentTarget.getBoundingClientRect()
      }
      const rect = mainRectRef.current
      const x = ((e.clientX - rect.left) / rect.width) * 100
      const y = ((e.clientY - rect.top) / rect.height) * 100

      send({
        type: 'CURSOR_MOVE',
        tester_id: localStorage.getItem('tester_id'),
        tester_name: localStorage.getItem('tester_name'),
        x, y
      })
    }
  }

  if (isProjectLoading) return (
    <div className="h-screen bg-pm-bg flex flex-col items-center justify-center overflow-hidden font-sans selection:bg-pm-cyan/20 transition-colors duration-300">
      <StageLoader size="md" text="Hydrating Project Surface" />
    </div>
  )

  const error = projectError
  if (error) return (
    <div className="h-screen bg-pm-bg flex items-center justify-center p-6 text-center transition-colors duration-300">
      <div className="max-w-md space-y-6">
        <AlertCircle className="w-12 h-12 text-rose-500 mx-auto" />
        <div>
          <h1 className="text-xl font-black tracking-tighter text-pm-text mb-2">Connection Blocked</h1>
          <p className="text-pm-muted text-xs font-mono uppercase leading-relaxed">{typeof error === 'string' ? error : 'Failed to synchronize with review substrate'}</p>
        </div>
        <Button 
          variant="outline" 
          onClick={() => window.location.reload()}
          className="rounded-full px-8 bg-pm-surface-2 border-pm-border text-pm-text text-[10px] font-black uppercase tracking-widest hover:bg-pm-surface-3 transition-all"
        >
          Re-engage Substrate
        </Button>
      </div>
    </div>
  )

  const pageStyle = viewportHeight > 0 ? { height: `${viewportHeight}px` } : {}

  return (
    <div 
      style={pageStyle}
      className="h-screen flex flex-col overflow-hidden font-sans bg-pm-bg text-pm-text selection:bg-pm-cyan/20 transition-colors duration-300"
    >
      {/* Premium Navigation Header - Slim Adaptive Theme */}
      <header className={cn(
        "border-b border-pm-border bg-pm-surface flex items-center justify-between px-2.5 sm:px-4 md:px-6 z-45 relative gap-2 sm:gap-4 flex-shrink-0 shadow-sm transition-all duration-300",
        isHeaderCollapsed ? "h-0 overflow-hidden border-b-0 py-0 opacity-0" : "h-10 sm:h-12 md:h-14"
      )}>
        <div className="flex items-center gap-2 sm:gap-4 min-w-0">
          <button 
            onClick={() => router.push('/dashboard')}
            className="w-7.5 h-7.5 sm:w-9 sm:h-9 rounded-xl flex items-center justify-center border border-pm-border bg-pm-surface text-pm-muted hover:text-pm-text hover:bg-pm-surface-2 transition-all flex-shrink-0 cursor-pointer shadow-sm"
            title="Return to Dashboard"
          >
            <ArrowLeft className="w-3.5 h-3.5 sm:w-4 sm:h-4" />
          </button>
          
          <div className="h-6 sm:h-8 w-[1px] bg-pm-border hidden sm:block flex-shrink-0" />
          
          <div className="min-w-0 flex items-center gap-2 sm:gap-4">
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 sm:gap-2">
                <h1 className="text-xs sm:text-sm font-extrabold tracking-tight text-pm-text truncate max-w-[110px] sm:max-w-xs">
                  {currentProject?.name}
                </h1>
                <span className="hidden sm:inline-flex px-2 py-0.5 rounded-full border border-pm-border bg-pm-surface-2 text-pm-text text-[8px] font-black uppercase tracking-widest flex-shrink-0">
                  Active Review
                </span>
                
                {/* Live Sync connection indicator */}
                <div className="flex items-center gap-1 sm:gap-1.5 ml-1 sm:ml-2 flex-shrink-0">
                  <span className={cn("w-1.5 h-1.5 rounded-full", connected ? "bg-emerald-500 animate-pulse" : "bg-rose-500")} />
                  <span className="hidden sm:inline text-[8.5px] font-mono font-black uppercase tracking-widest text-pm-muted">
                    {connected ? 'Live Sync' : 'Offline'}
                  </span>
                </div>
              </div>
              <p className="hidden sm:block text-[9px] font-bold uppercase tracking-wider mt-0.5 font-mono text-pm-muted truncate max-w-[150px] sm:max-w-xs">
                {currentProject?.url}
              </p>
            </div>

            {/* In-Session View Switcher Tabs - Segmented Control */}
             <div className="hidden md:flex p-0.5 rounded-xl border border-pm-border bg-pm-surface-2 flex-shrink-0 transition-colors duration-300">
              <button
                type="button"
                title="Audit Canvas"
                onClick={() => {
                  const url = new URL(window.location.href)
                  url.searchParams.set('view', 'canvas')
                  router.push(url.pathname + url.search)
                }}
                className={cn(
                  "group px-3 h-7.5 rounded-lg text-[9.5px] font-black uppercase tracking-wider transition-all flex items-center gap-1.5 focus:outline-none cursor-pointer whitespace-nowrap overflow-hidden",
                  view !== 'details'
                    ? "bg-pm-surface text-pm-text shadow-sm border border-pm-border"
                    : "text-pm-muted hover:text-pm-text"
                )}
              >
                <Play className="w-3 h-3 flex-shrink-0" />
                <span className="max-w-0 opacity-0 group-hover:max-w-[150px] group-hover:opacity-100 transition-all duration-300 overflow-hidden">Audit Canvas</span>
              </button>
              <button
                type="button"
                title="Observation Details"
                onClick={() => {
                  const url = new URL(window.location.href)
                  url.searchParams.set('view', 'details')
                  router.push(url.pathname + url.search)
                }}
                className={cn(
                  "group px-3 h-7.5 rounded-lg text-[9.5px] font-black uppercase tracking-wider transition-all flex items-center gap-1.5 focus:outline-none cursor-pointer whitespace-nowrap overflow-hidden",
                  view === 'details'
                    ? "bg-pm-surface text-pm-text shadow-sm border border-pm-border"
                    : "text-pm-muted hover:text-pm-text"
                )}
              >
                <Compass className="w-3 h-3 flex-shrink-0 text-pm-accent" />
                <span className="max-w-0 opacity-0 group-hover:max-w-[150px] group-hover:opacity-100 transition-all duration-300 overflow-hidden">Observation Details</span>
              </button>
            </div>
          </div>
        </div>

        <div className="flex items-center gap-2 sm:gap-3 justify-end flex-shrink-0">
          {/* Drop Pin Guide Label for Non-Technical Clients */}
          {view !== 'details' && (
            <div className="hidden lg:flex items-center gap-2 px-3 py-1.5 rounded-xl bg-pm-cyan/10 border border-pm-border text-pm-text text-[9.5px] font-black uppercase tracking-widest font-mono transition-colors duration-300">
              <MapPin className="w-3.5 h-3.5 text-pm-cyan" />
              Click Canvas to Pin Feedback
            </div>
          )}

          {/* STAGE Real-Time Notifications Bell */}
          <NotificationBell projectId={id} />

          {/* More Actions Dropdown Menu */}
          <div className="relative">
            <button
              onClick={() => setIsMoreMenuOpen(!isMoreMenuOpen)}
              className="h-7.5 sm:h-9 px-2.5 sm:px-3 rounded-xl border border-pm-border bg-pm-surface text-pm-muted font-bold text-[11px] sm:text-xs uppercase tracking-wider hover:bg-pm-surface-2 flex items-center gap-1 sm:gap-1.5 focus:outline-none cursor-pointer transition-all shadow-sm"
            >
              <span>Actions</span>
              <ChevronDown className="w-3 h-3 sm:w-3.5 sm:h-3.5 text-pm-muted" />
            </button>
            
            <AnimatePresence>
              {isMoreMenuOpen && (
                <>
                  <div className="fixed inset-0 z-50" onClick={() => setIsMoreMenuOpen(false)} />
                  <motion.div
                    initial={{ opacity: 0, y: 8, scale: 0.96 }}
                    animate={{ opacity: 1, y: 0, scale: 1 }}
                    exit={{ opacity: 0, y: 8, scale: 0.96 }}
                    transition={{ duration: 0.12, ease: "easeOut" }}
                    className="absolute right-0 mt-2 w-56 rounded-2xl bg-pm-surface border border-pm-border shadow-xl z-55 py-2 flex flex-col select-none text-pm-text"
                  >
                    <ThemeSegmentedControl />
                    {view !== 'details' && (
                      <>
                        {/* Aesthetics Panel Toggle */}
                        <button
                          onClick={() => {
                            toggleDesignSystem()
                            setIsMoreMenuOpen(false)
                          }}
                          className={cn(
                            "flex items-center gap-2.5 px-4.5 py-2 text-xs font-bold uppercase tracking-wider text-left transition-colors hover:bg-pm-surface-2",
                            isDesignSystemOpen ? "text-pm-text bg-pm-surface-3" : "text-pm-muted"
                          )}
                        >
                          <Palette className="w-4 h-4 text-pm-muted" />
                          Aesthetics Controller
                        </button>
                        
                        {/* Analytics Panel Toggle */}
                        <button
                          onClick={() => {
                            toggleAnalytics()
                            setIsMoreMenuOpen(false)
                          }}
                          className={cn(
                            "flex items-center gap-2.5 px-4.5 py-2 text-xs font-bold uppercase tracking-wider text-left transition-colors hover:bg-pm-surface-2",
                            isAnalyticsOpen ? "text-pm-text bg-pm-surface-3" : "text-pm-muted"
                          )}
                        >
                          <BarChart3 className="w-4 h-4 text-pm-muted" />
                          Session Analytics
                        </button>
                        
                        <div className="h-[1px] bg-pm-border my-1" />
                      </>
                    )}

                    {/* Download Report Toggle */}
                    <button
                      onClick={() => {
                        toggleExportPanel()
                        setIsMoreMenuOpen(false)
                      }}
                      className={cn(
                        "flex items-center gap-2.5 px-4.5 py-2 text-xs font-bold uppercase tracking-wider text-left transition-colors hover:bg-pm-surface-2",
                        isExportPanelOpen ? "text-pm-text bg-pm-surface-3" : "text-pm-muted"
                      )}
                    >
                      <Share2 className="w-4 h-4 text-pm-muted" />
                      Download Report
                    </button>

                    {/* AI report generation */}
                    <button
                      onClick={() => {
                        handleGenerateReport()
                        setIsMoreMenuOpen(false)
                      }}
                      className="flex items-center gap-2.5 px-4.5 py-2 text-xs font-bold uppercase tracking-wider text-left transition-colors hover:bg-pm-surface-2 text-indigo-600 dark:text-indigo-400"
                    >
                      <Sparkles className="w-4 h-4 text-indigo-500 dark:text-indigo-400" />
                      AI Review Report ✨
                    </button>

                    {/* Share Link Toggle */}
                    <button
                      onClick={() => {
                        toggleSharePanel()
                        setIsMoreMenuOpen(false)
                      }}
                      className={cn(
                        "flex items-center gap-2.5 px-4.5 py-2 text-xs font-bold uppercase tracking-wider text-left transition-colors hover:bg-pm-surface-2",
                        isSharePanelOpen ? "text-pm-text bg-pm-surface-3" : "text-pm-muted"
                      )}
                    >
                      <ExternalLink className="w-4 h-4 text-pm-muted" />
                      Share Session Link
                    </button>

                    <div className="h-[1px] bg-pm-border my-1" />

                    {/* Take Screenshot */}
                    <button
                      onClick={() => {
                        setIsMoreMenuOpen(false)
                        useScreenshotStore.getState().setMode('region')
                      }}
                      className="flex items-center gap-2.5 px-4.5 py-2 text-xs font-bold uppercase tracking-wider text-left transition-colors hover:bg-pm-surface-2 text-pm-muted"
                    >
                      <svg className="w-4 h-4 text-pm-muted" fill="none" stroke="currentColor" strokeWidth="2" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" d="M3 9a2 2 0 012-2h.93a2 2 0 001.664-.89l.812-1.22A2 2 0 0110.07 4h3.86a2 2 0 011.664.89l.812 1.22A2 2 0 0018.07 7H19a2 2 0 012 2v9a2 2 0 01-2 2H5a2 2 0 01-2-2V9z"></path><circle cx="12" cy="13" r="3"></circle></svg>
                      Take Screenshot
                    </button>

                    {/* Capture Frame */}
                    <button
                      onClick={() => {
                        setIsMoreMenuOpen(false)
                        window.postMessage({ type: 'STAGE_TRIGGER_FRAME_CAPTURE_GLOBAL' }, '*')
                      }}
                      className="flex items-center gap-2.5 px-4.5 py-2 text-xs font-bold uppercase tracking-wider text-left transition-colors hover:bg-pm-surface-2 text-pm-muted"
                    >
                      <Eye className="w-4 h-4 text-pm-muted" />
                      Capture Frame
                    </button>

                    {/* Enable Captures */}
                    <button
                      onClick={() => {
                        setIsMoreMenuOpen(false)
                        useScreenshotStore.getState().setPermission('pending')
                      }}
                      className="flex items-center gap-2.5 px-4.5 py-2 text-xs font-bold uppercase tracking-wider text-left transition-colors hover:bg-pm-surface-2 text-amber-600 dark:text-amber-400"
                    >
                      <Zap className="w-4 h-4 text-amber-500" />
                      Enable Captures
                    </button>
                  </motion.div>
                </>
              )}
            </AnimatePresence>
          </div>

          {/* Feedback Feed Drawer Toggle Button (Desktop/Tablet only - mobile has Pins pill on bottom thumb bar) */}
          {view !== 'details' && (
            <div className="hidden md:flex items-center gap-3">
              <div className="h-6 w-[1px] bg-pm-border" />
              <button 
                id="command-center-trigger"
                aria-label="Toggle Comments Drawer"
                aria-controls="command-center-drawer"
                aria-expanded={isCommandCenterOpen}
                onClick={() => toggleCommandCenter()}
                className={cn(
                  "h-9 px-4 rounded-xl border text-[9.5px] font-black uppercase tracking-wider flex items-center justify-center gap-2 cursor-pointer transition-all shadow-sm focus:outline-none",
                  isCommandCenterOpen 
                    ? "bg-pm-surface-3 border-pm-border text-pm-text" 
                    : "bg-pm-surface border-pm-border text-pm-muted hover:text-pm-text hover:bg-pm-surface-2"
                )}
              >
                {isCommandCenterOpen ? <PanelRightClose className="w-4 h-4" /> : <PanelRightOpen className="w-4 h-4" />}
                <span className="hidden sm:inline">Comments</span>
                {markerCount > 0 && (
                  <span className="bg-pm-accent text-white text-[8.5px] font-mono font-black px-1.5 py-0.5 rounded-md ml-1 animate-pulse">
                    {markerCount}
                  </span>
                )}
              </button>
            </div>
          )}
        </div>
      </header>
      
      {/* Main Viewport Substrate */}
      <main className="flex-1 flex overflow-hidden relative" onMouseMove={handleMouseMove}>
        <div className={cn("flex-1 relative h-full overflow-hidden", view === 'details' ? "bg-pm-bg" : "bg-black")}>
          {view === 'details' ? (
            sessionId ? (
              <ObservationDetails 
                sessionId={sessionId}
                projectId={id}
                onJumpToCanvas={handleJumpToCanvas}
              />
            ) : (
              <div className="w-full h-full flex flex-col items-center justify-center p-8 bg-pm-bg">
                 <StageLoader size="md" text="Negotiating Review Session" />
              </div>
            )
          ) : (
            <>
              {/* Status Indicator */}
              <div className={cn(
                "hidden xl:flex absolute bottom-16 left-5 z-30 px-3 py-1.5 rounded-xl backdrop-blur-md border transition-colors items-center gap-2 bg-[#111115]/90 border-white/[0.08]"
              )}>
                <div className={cn("w-1.5 h-1.5 rounded-full", connected ? "bg-emerald-400" : "bg-rose-400")} />
                <span className={cn("text-[11px] font-medium", connected ? "text-zinc-300" : "text-rose-300")}>
                  {connected ? 'Live sync' : 'Disconnected'}
                </span>
              </div>

              <AnimatePresence>
                {isDesignSystemOpen && (
                   <motion.div 
                     initial={{ x: -400, opacity: 0 }}
                     animate={{ x: 0, opacity: 1 }}
                     exit={{ x: -400, opacity: 0 }}
                     className="absolute left-0 top-0 bottom-0 w-full sm:w-[400px] z-50 pointer-events-none"
                   >
                     <div className="p-6 h-full pointer-events-auto">
                        <DesignSystemPanel projectId={id} />
                     </div>
                   </motion.div>
                )}
                {isAnalyticsOpen && (
                   <motion.div 
                     initial={{ x: -400, opacity: 0 }}
                     animate={{ x: 0, opacity: 1 }}
                     exit={{ x: -400, opacity: 0 }}
                     className="absolute left-0 top-0 bottom-0 w-full sm:w-[400px] z-50 pointer-events-none"
                   >
                     <div className="p-6 h-full pointer-events-auto">
                        <FeedbackAnalyticsPanel 
                          sessionId={sessionId} 
                          onClose={() => toggleAnalytics(false)} 
                        />
                     </div>
                   </motion.div>
                )}
              </AnimatePresence>
              
              {/* Interactive Proxy Board - Frame */}
              {proxyStatus === 'failed' ? (
                     <div className="w-full h-full flex flex-col items-center justify-center p-8 bg-pm-surface border border-pm-border rounded-xl">
                        <AlertCircle className="w-8 h-8 text-rose-500 mb-4 animate-bounce" />
                        <h3 className="text-pm-text font-black uppercase tracking-widest text-xs mb-2">Proxy Negotiation Failed</h3>
                        <p className="text-[10px] text-pm-muted font-bold uppercase tracking-[0.2em] max-w-sm text-center">Security policies are blocking the iframe. Try switching pages or contact admin.</p>
                        <Button 
                         onClick={() => setProxyStatus('ok')}
                         className="mt-6 rounded-full bg-pm-surface-2 border border-pm-border text-pm-text text-[9px] font-black uppercase hover:bg-pm-surface-3 transition-colors"
                        >
                           Retry Connection
                        </Button>
                     </div>
              ) : (
                    <div className={cn(
                      "w-full h-full bg-pm-bg flex flex-col overflow-hidden transition-all duration-300",
                      isHeaderCollapsed ? "p-0" : "p-0 md:p-2"
                    )}>
                      {/* Premium Device Frame Mockup Header (Desktop only: hidden on mobile to maximize canvas space) */}
                      <div className={cn(
                        "rounded-t-xl bg-pm-surface-2 border-t border-x border-pm-border hidden md:flex items-center justify-between px-4 flex-shrink-0 relative shadow-sm transition-all duration-300",
                        isHeaderCollapsed ? "h-0 overflow-hidden border-t-0 py-0 opacity-0" : "h-7.5"
                      )}>
                        <div className="flex items-center gap-1">
                          <div className="w-2 h-2 rounded-full bg-pm-muted/40" />
                          <div className="w-2 h-2 rounded-full bg-pm-muted/40" />
                          <div className="w-2 h-2 rounded-full bg-pm-muted/40" />
                        </div>
                        <div className="absolute left-1/2 -translate-x-1/2 text-[9px] font-mono text-pm-muted uppercase tracking-widest bg-pm-surface px-4 py-0.5 rounded-md border border-pm-border max-w-[200px] sm:max-w-xs md:max-w-md truncate text-center transition-all">
                          {currentProject?.url || "Audit Canvas Substrate"}
                        </div>
                        <div className="flex items-center gap-1.5 text-[8px] font-black uppercase tracking-wider text-pm-muted font-mono">
                          <span className="w-1 h-1 rounded-full bg-pm-accent animate-pulse" />
                          Review Active
                        </div>
                      </div>
                      
                      <div className={cn(
                        "flex-1 relative bg-pm-surface-2 transition-all duration-300",
                        isHeaderCollapsed 
                          ? "border-none rounded-none shadow-none" 
                          : "border-b border-x border-pm-border rounded-none md:rounded-b-xl overflow-hidden shadow-md"
                      )}>
                        {sessionId ? (
                          <AuditSurface
                            sessionId={sessionId}
                            projectId={id}
                            initialUrl={currentProject?.url}
                            initialMarkerId={queryMarkerId}
                            shouldConnectSocket={false}
                            isHeaderCollapsed={isHeaderCollapsed}
                            onHeaderCollapsedChange={setIsHeaderCollapsed}
                            onMarkerCreated={(marker) => {
                              // Refresh markers from server after creation to stay in sync
                              useMarkerStore.getState().loadSessionMarkers(id)
                            }}
                          />
                        ) : (
                          <div className="w-full h-full flex flex-col items-center justify-center p-8 bg-pm-bg">
                             <StageLoader size="md" text="Negotiating Review Session" />
                          </div>
                        )}
                      </div>
                    </div>
              )}
            </>
          )}
        </div>

        {/* Tap-dismiss backdrop overlay for mobile/tablet drawer */}
        <AnimatePresence>
            {view !== 'details' && isCommandCenterOpen && (
                <motion.div
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 0.6 }}
                    exit={{ opacity: 0 }}
                    onClick={() => toggleCommandCenter(false)}
                    className="absolute inset-0 bg-black/60 z-48 lg:hidden"
                />
            )}
        </AnimatePresence>

        {/* Comments Drawer (Bottom sheet on mobile, Movable & Closable floating menu on desktop) */}
        {typeof document !== 'undefined' && createPortal(
          <AnimatePresence>
            {view !== 'details' && isCommandCenterOpen && (
                <motion.div
                    id="command-center-drawer"
                    role="dialog"
                    aria-label="Comments Stream"
                    aria-modal="true"
                    drag={false}
                    initial={{ opacity: 0, y: 20 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={{ opacity: 0, y: 20 }}
                    transition={{ type: 'spring', damping: 25, stiffness: 220 }}
                    className={cn(
                      "bg-pm-surface/95 backdrop-blur-xl shadow-2xl flex flex-col flex-shrink-0 border border-pm-border overflow-hidden select-none z-[9995]",
                      // Mobile: bottom sheet (65dvh max), Desktop: floating panel
                      "fixed inset-x-0 bottom-0 w-full h-[65dvh] max-h-[70dvh] rounded-t-3xl border-t border-pm-border md:inset-auto md:top-16 md:right-4 sm:md:right-6 md:w-[400px] md:h-[calc(100vh-5.5rem)] md:max-h-[820px] md:rounded-3xl"
                    )}
                >
                    {/* Swipe bar for mobile bottom sheet */}
                    <div className="w-full flex justify-center py-2.5 md:hidden cursor-grab active:cursor-grabbing" onClick={() => toggleCommandCenter(false)}>
                      <div className="w-12 h-1 rounded-full bg-pm-muted/40 hover:bg-pm-muted/60 transition-colors" />
                    </div>
                    <FeedbackFeed sessionId={sessionId} />
                </motion.div>
            )}
          </AnimatePresence>,
          document.body
        )}
      </main>

      <AnimatePresence>
        {isExportPanelOpen && (
            <ExportPanel 
              projectId={id} 
              projectName={currentProject?.name || 'Unknown Project'}
              commentCount={markerCount}
              onClose={() => toggleExportPanel(false)}
            />
        )}
        {isSharePanelOpen && (
          <ShareLinkPanel 
            sessionId={sessionId || ''} 
            onClose={() => toggleSharePanel(false)} 
          />
        )}
        {showReportEmailModal && sessionId && (
          <ReportEmailModal
            sessionId={sessionId}
            projectName={currentProject?.name || 'Project'}
            onClose={() => setShowReportEmailModal(false)}
          />
        )}
      </AnimatePresence>


    </div>
  )
}

export default function ProjectPage() {
  return (
    <Suspense fallback={
      <div className="h-screen bg-pm-bg flex flex-col items-center justify-center overflow-hidden font-sans">
        <StageLoader size="lg" text="Hydrating Project Surface" />
      </div>
    }>
      <ProjectPageContent />
    </Suspense>
  )
}
