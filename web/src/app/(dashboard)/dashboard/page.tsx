'use client'

import React, { useEffect, useState, useMemo } from 'react'
import { useRouter } from 'next/navigation'
import Link from 'next/link'
import { motion, AnimatePresence } from 'framer-motion'
import { api } from '@/lib/api'
import { useAuthStore } from '@/store/authStore'
import { useProjectStore } from '@/store/projectStore'
import { ShareLinkPanel } from '@/components/share/ShareLinkPanel'
import { ProjectCard } from '@/components/ProjectCard'
import { event as trackEvent } from '@/lib/analytics'
import { ThemeToggle } from '@/components/ThemeToggle'
import { useOnboardingStore } from '@/store/onboardingStore'
import { useBillingStore } from '@/store/useBillingStore'
import { useUIStore } from '@/store/uiStore'
import { CrownDoodle } from '@/components/ui/CrownDoodle'
import { GitHubReminderBanner } from '@/components/integrations/GitHubReminderBanner'
import { cn } from '@/lib/utils'
import { 
  Plus, 
  Folder, 
  Play, 
  FileText, 
  AlertCircle, 
  Search, 
  Filter, 
  Loader2, 
  Globe,
  X,
  Compass,
  ArrowRight,
  Settings,
  Calendar,
  Layers,
  ChevronRight,
  TrendingUp,
  Inbox,
  Check,
  Sparkles,
  Terminal,
  Copy
} from 'lucide-react'

// Relative time helper
function formatRelativeTime(dateString: string | Date | null) {
  if (!dateString) return null
  const date = new Date(dateString)
  const diffMs = Date.now() - date.getTime()
  const diffMin = Math.round(diffMs / 60000)
  const diffHr = Math.round(diffMs / 3600000)
  const diffDay = Math.round(diffMs / 86400000)
  
  if (diffMin < 1) return 'just now'
  if (diffMin < 60) return `${diffMin}m ago`
  if (diffHr < 24) return `${diffHr}h ago`
  if (diffDay === 1) return 'yesterday'
  return `${diffDay}d ago`
}

export default function DashboardPage() {
  const user = useAuthStore(s => s.user)
  const router = useRouter()
  
  const projects = useProjectStore(s => s.projects)
  const projectsLoading = useProjectStore(s => s.loading)
  const fetchProjects = useProjectStore(s => s.fetchProjects)
  const createProject = useProjectStore(s => s.createProject)

  // Dashboard Telemetry Data State
  const [sessionsData, setSessionsData] = useState<any[]>([])
  const [recentActivityData, setRecentActivityData] = useState<any[]>([])
  const [statsData, setStatsData] = useState({
    totalProjects: 0,
    totalSessions: 0,
    openIssues: 0
  })

  const [isLoading, setIsLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  // New Project Modal State
  const [showCreateProject, setShowCreateProject] = useState(false)
  const [newProjectName, setNewProjectName] = useState('')
  const [newProjectUrl, setNewProjectUrl] = useState('')
  const [isCreatingProject, setIsCreatingProject] = useState(false)
  const [projectError, setProjectError] = useState<{ code: string; message: string } | null>(null)
  const [projectSourceMode, setProjectSourceMode] = useState<'url' | 'local'>('url')
  const [localPort, setLocalPort] = useState('3000')
  const [durationMinutes, setDurationMinutes] = useState(360)
  const [tunnelGithubRepo, setTunnelGithubRepo] = useState('')
  const [tunnelInfo, setTunnelInfo] = useState<{
    tunnel_id: string
    connect_token: string
    tunnel_url: string
    connected: boolean
  } | null>(null)
  const [creatingTunnel, setCreatingTunnel] = useState(false)
  const [copiedTunnelCmd, setCopiedTunnelCmd] = useState(false)

  useEffect(() => {
    if (!tunnelInfo?.tunnel_id) return
    const iv = setInterval(async () => {
      try {
        const st = await api.tunnels.status(tunnelInfo.tunnel_id)
        setTunnelInfo((prev) => (prev ? { ...prev, connected: st.connected } : prev))
      } catch (_) {}
    }, 2500)
    return () => clearInterval(iv)
  }, [tunnelInfo?.tunnel_id])

  const handleGenerateTunnel = async () => {
    setProjectError(null)
    setCreatingTunnel(true)
    try {
      const res = await api.tunnels.create({
        duration_minutes: durationMinutes,
        github_repo: tunnelGithubRepo.trim() || undefined,
        cloud_mode: tunnelGithubRepo.trim() ? 'bundle' : 'snapshot',
      })
      setTunnelInfo({
        tunnel_id: res.tunnel_id,
        connect_token: res.connect_token,
        tunnel_url: res.tunnel_url,
        connected: false,
      })
      setNewProjectUrl(res.tunnel_url)
    } catch (err: any) {
      setProjectError({ code: 'TUNNEL_ERROR', message: err.message || 'Failed to generate temporary tunnel.' })
    } finally {
      setCreatingTunnel(false)
    }
  }

  const closeCreateProjectModal = () => {
    setShowCreateProject(false)
    setProjectError(null)
    setProjectSourceMode('url')
    setTunnelInfo(null)
  }

  // New Session Modal State
  const [newSessionProject, setNewSessionProject] = useState<any | null>(null)
  const [newSessionUrl, setNewSessionUrl] = useState('')
  const [newSessionTitle, setNewSessionTitle] = useState('')
  const [isCreatingSession, setIsCreatingSession] = useState(false)

  // Share Modal State
  const [shareSessionId, setShareSessionId] = useState<string | null>(null)

  // Search & Filters state
  const [searchQuery, setSearchQuery] = useState('')
  const [searchInput, setSearchInput] = useState('')
  const [dateFilter, setDateFilter] = useState<'all' | '24h' | '7d' | '30d'>('all')
  const [sortOrder, setSortOrder] = useState<'recent' | 'name'>('recent')

  useEffect(() => {
    const timer = setTimeout(() => {
      setSearchQuery(searchInput)
    }, 120)
    return () => clearTimeout(timer)
  }, [searchInput])

  // Delete project state
  const [deletingProjectId, setDeletingProjectId] = useState<string | null>(null)

  const handleDeleteProject = async (projectId: string) => {
    setDeletingProjectId(projectId)
    try {
      await api.projects.delete(projectId)
      // Optimistically remove from local store & clear cached analytics key to prevent memory leaks
      useProjectStore.setState(s => {
        const nextAnalytics = { ...s.projectAnalytics }
        delete nextAnalytics[projectId]
        return {
          projects: s.projects.filter(p => p.id !== projectId),
          projectAnalytics: nextAnalytics
        }
      })
      setStatsData(prev => ({ ...prev, totalProjects: Math.max(0, prev.totalProjects - 1) }))
      useUIStore.getState().addToast('Project deleted successfully.', 'success')
    } catch (err: any) {
      if (err.status >= 500) {
        console.error('[Dashboard] Failed to delete project:', err)
      } else {
        console.warn('[Dashboard] Failed to delete project:', err.message || err)
      }
      let errMsg = err.message || 'Unknown error'
      try {
        const parsed = JSON.parse(errMsg)
        errMsg = parsed.message || parsed.detail || errMsg
      } catch {}
      useUIStore.getState().addToast(`Failed to delete project: ${errMsg}`, 'error')
    } finally {
      setDeletingProjectId(null)
    }
  }

  const [mounted, setMounted] = useState(false)

  useEffect(() => {
    setMounted(true)
  }, [])

  // Load all telemetry from the unified parallel fetching flow
  // Core data fetching logic — extracted so it can be called with or without loading spinners
  const fetchDashboardDataCore = async () => {
    const storeProjects = useProjectStore.getState().projects
    const projectsPromise = storeProjects.length === 0
      ? fetchProjects()
      : Promise.resolve()

    // Use Promise.allSettled for resilient telemetry fetching
    const [_, sessionsResult, summaryResult] = await Promise.allSettled([
      projectsPromise,
      api.getAllSessions(),
      api.getDashboardSummary()
    ])

    const projectsList = useProjectStore.getState().projects
    const sessionsList: any[] = sessionsResult.status === 'fulfilled' ? (sessionsResult.value || []) : []
    const summary: any = summaryResult.status === 'fulfilled' ? summaryResult.value : null

    setSessionsData(sessionsList)

    // Calculate stats values using summary or fallback calculation
    setStatsData({
      totalProjects: summary?.total_projects ?? projectsList.length,
      totalSessions: summary?.total_sessions ?? sessionsList.length,
      openIssues: summary?.open_issues ?? 0
    })

    // Aggregate recent activities using sessions
    const activities: any[] = []
    sessionsList.forEach((s: any) => {
      const foundProj = projectsList.find((p: any) => p.id === s.project_id)
      const pName = foundProj?.name || 'Unknown Project'
      activities.push({
        id: `session-${s.id}`,
        type: 'session',
        projectName: pName,
        date: s.created_at,
        description: `Session started for ${pName}`
      })
    })

    const sortedActivities = activities
      .sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime())
      .slice(0, 5)

    setRecentActivityData(sortedActivities)
  }

  // Initial load — shows loading skeletons
  const fetchDashboardData = async () => {
    setIsLoading(true)
    setError(null)
    try {
      await fetchDashboardDataCore()
    } catch (err: any) {
      console.error('[Dashboard] Fetch error:', err)
      setError(err.message || 'Failed to fetch dashboard data.')
    } finally {
      setIsLoading(false)
    }
  }

  // Silent background refresh — no loading spinners, no skeleton flash
  const silentRefresh = async () => {
    try {
      await fetchDashboardDataCore()
    } catch {
      // Silent failures on background refresh — don't overwrite existing data
    }
  }

  const { completeTask, nextStep, isOnboardingActive } = useOnboardingStore()

  useEffect(() => {
    if (!mounted) return
    let isCancelled = false
    fetchDashboardData().then(() => {
      if (!isCancelled) completeTask('dashboard_visit')
    })

    const handleRealtimeUpdate = (e?: any) => {
      if (isCancelled) return
      const projectId = e?.detail?.project_id
      if (projectId) {
        useProjectStore.getState().invalidateAnalytics(projectId)
        useProjectStore.getState().fetchAnalytics(projectId, true).catch(() => {})
      }
      silentRefresh()
    }

    window.addEventListener('stage_realtime_event', handleRealtimeUpdate)

    // Silently refresh analytics on background interval (60s instead of 15s)
    const interval = setInterval(() => {
      if (!isCancelled) {
        useProjectStore.getState().projects.forEach(p => {
          useProjectStore.getState().fetchAnalytics(p.id, true).catch(() => {})
        })
        silentRefresh()
      }
    }, 60000)

    return () => { 
      isCancelled = true
      window.removeEventListener('stage_realtime_event', handleRealtimeUpdate)
      clearInterval(interval)
    }
  }, [mounted])

  const handleCreateProject = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!newProjectName.trim() || isCreatingProject) return

    setIsCreatingProject(true)
    setProjectError(null)
    try {
      await createProject({
        name: newProjectName.trim(),
        url: newProjectUrl.trim(),
      })
      trackEvent({ action: 'create_project', category: 'project' })
      completeTask('click_new_project')
      completeTask('fill_project_details')
      if (isOnboardingActive) nextStep()
      await fetchDashboardData()
      setNewProjectName('')
      setNewProjectUrl('')
      setShowCreateProject(false)
      useUIStore.getState().addToast('Project created successfully!', 'success')
    } catch (err: any) {
      if (err.status >= 500) {
        console.error('[Dashboard] Failed to create project:', err)
      } else {
        console.warn('[Dashboard] Failed to create project:', err.message || err)
      }
      const rawMsg = err.message || 'Failed to initialize project'
      try {
        const parsed = JSON.parse(rawMsg)
        if (parsed.code && parsed.message) {
          setProjectError({ code: parsed.code, message: parsed.message })
        } else if (parsed.detail && typeof parsed.detail === 'object') {
          setProjectError({ 
            code: parsed.detail.code || 'ERROR', 
            message: parsed.detail.message || 'Failed to initialize project' 
          })
        } else {
          setProjectError({ code: 'ERROR', message: rawMsg })
        }
      } catch {
        setProjectError({ code: 'ERROR', message: rawMsg })
      }
    } finally {
      setIsCreatingProject(false)
    }
  }

  // Create Custom Session & pre-seed Target URL
  const handleCreateSession = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!newSessionProject || isCreatingSession) return

    setIsCreatingSession(true)
    try {
      const session = await api.sessions.createSession({
        project_id: newSessionProject.id,
        title: newSessionTitle.trim() || `Review Session - ${new Date().toLocaleDateString()}`
      })
      trackEvent({ action: 'create_session', category: 'session' })
      completeTask('click_new_session')
      completeTask('launch_session')

      if (newSessionUrl.trim()) {
        try {
          await api.sessions.recordVisit(session.id, newSessionUrl.trim(), 'Initial Review Viewport')
        } catch (visitErr) {
          console.error("Failed to seed session page visit:", visitErr)
        }
      }

      setNewSessionProject(null)
      router.push(`/project/${newSessionProject.id}`)
      useUIStore.getState().addToast('Review session initialized successfully!', 'success')
    } catch (err: any) {
      let errMsg = err.message || 'Failed to initialize session'
      try {
        const parsed = JSON.parse(errMsg)
        errMsg = parsed.message || parsed.detail || errMsg
      } catch {}
      useUIStore.getState().addToast(errMsg, 'error')
    } finally {
      setIsCreatingSession(false)
    }
  }

  // Filter & Sort Projects client-side
  const projectsData = useMemo(() => {
    const sessionsByProject: Record<string, any[]> = {}
    projects.forEach((p: any) => {
      sessionsByProject[p.id] = []
    })

    sessionsData.forEach((s: any) => {
      if (sessionsByProject[s.project_id]) {
        sessionsByProject[s.project_id].push(s)
      }
    })

    return projects.map((p: any) => {
      const pSessions = sessionsByProject[p.id] || []
      return {
        ...p,
        sessions: pSessions,
        analytics: null // Pass null so card fetches its own analytics endpoint
      }
    })
  }, [projects, sessionsData])

  const filteredProjects = useMemo(() => {
    return projectsData
      .filter((p) => {
        const matchesSearch = p.name.toLowerCase().includes(searchQuery.toLowerCase()) ||
          (p.url || '').toLowerCase().includes(searchQuery.toLowerCase())
        if (!matchesSearch) return false

        if (dateFilter !== 'all') {
          const hours = dateFilter === '24h' ? 24 : dateFilter === '7d' ? 168 : 720
          const cutoff = Date.now() - hours * 60 * 60 * 1000
          const lastActive = p.sessions.length
            ? Math.max(...p.sessions.map((s: any) => new Date(s.updated_at || s.created_at).getTime()))
            : 0
          if (lastActive < cutoff) return false
        }
        return true
      })
      .sort((a, b) => {
        if (sortOrder === 'name') {
          return a.name.localeCompare(b.name)
        } else {
          // Default: recent
          const aTime = a.sessions.length
            ? Math.max(...a.sessions.map((s: any) => new Date(s.updated_at || s.created_at).getTime()))
            : 0
          const bTime = b.sessions.length
            ? Math.max(...b.sessions.map((s: any) => new Date(s.updated_at || s.created_at).getTime()))
            : 0
          return bTime - aTime
        }
      })
  }, [projectsData, searchQuery, dateFilter, sortOrder])

  // Animation variants
  const staggerContainer = {
    hidden: { opacity: 0 },
    show: {
      opacity: 1,
      transition: { staggerChildren: 0.05 }
    }
  }

  const staggerItem = {
    hidden: { opacity: 0, y: 10 },
    show: { 
      opacity: 1, 
      y: 0, 
      transition: { type: 'spring' as const, stiffness: 150, damping: 20 } 
    }
  }

  const { isPaid, currentPlan, fetchBillingStatus } = useBillingStore()

  const projectLimit = isPaid ? (currentPlan === 'enterprise' ? 999 : 10) : 1
  const isAtProjectLimit = projects.length >= projectLimit

  useEffect(() => {
    fetchBillingStatus()
  }, [fetchBillingStatus])

  return (
    <div className="min-h-screen bg-pm-bg text-pm-text p-6 md:p-10 font-sans selection:bg-pm-cyan/20 overflow-x-hidden relative transition-colors duration-300">
      
      {/* Faint dot grid backdrop */}
      <div 
        className="absolute inset-0 z-0 pointer-events-none opacity-10 dark:opacity-5"
        style={{
          backgroundImage: 'radial-gradient(circle, var(--pm-accent) 1px, transparent 1px)',
          backgroundSize: '32px 32px'
        }}
      />

      <div className="max-w-7xl mx-auto space-y-8 relative z-10">
        
        {/* ================= ZONE 1: HEADER ZONE (F-Pattern) ================= */}
        <div className="flex flex-col md:flex-row items-start md:items-center justify-between gap-6 border-b border-pm-border pb-6 transition-all duration-300">
          <div className="space-y-1.5">
            <div className="flex items-center gap-2 text-xs font-bold text-pm-accent uppercase tracking-widest">
              <span>Developer Workspace</span>
              <span className="w-1 h-1 rounded-full bg-pm-border-bright" />
              <span>
                {currentPlan === 'stage_team' ? 'STAGE Team' :
                 currentPlan === 'dev_team_early_bird' ? 'Team Early Bird (25% OFF)' :
                 currentPlan === 'dev_team' ? 'Team Plan' :
                 currentPlan === 'enterprise' ? 'Enterprise Plan' : 'Free Plan'}
              </span>
            </div>
            <h1 className="text-3xl font-extrabold tracking-tight text-pm-text leading-tight flex items-center gap-1">
              <span>HI, {user?.name ? user.name.toUpperCase() : 'DEVELOPER'}</span>
              {isPaid && <CrownDoodle className="w-6 h-6" />}
            </h1>
            <p className="text-pm-muted text-xs font-semibold">Visual feedback and live collaboration dashboard</p>
          </div>
          
          <div className="flex items-center gap-3">
            <ThemeToggle />
            <Link
              href="/settings"
              className="rounded-xl h-11 bg-pm-surface hover:bg-pm-surface-2 border border-pm-border text-pm-text hover:text-pm-text font-bold text-xs px-4 transition-all flex items-center gap-2 active:scale-95 flex-shrink-0 shadow-sm"
            >
              <Settings className="w-4 h-4 text-pm-muted" />
              Settings
            </Link>

            {/* Project Capacity Counter */}
            <span className={cn(
              "px-3 py-2 rounded-xl border text-[11px] font-mono font-bold flex items-center gap-1.5 shadow-xs select-none",
              isAtProjectLimit && !isPaid
                ? "bg-amber-500/10 border-amber-500/30 text-amber-500 dark:text-amber-400"
                : "bg-pm-surface border-pm-border text-pm-muted"
            )}>
              <span className={cn("w-1.5 h-1.5 rounded-full", isAtProjectLimit && !isPaid ? "bg-amber-500 animate-pulse" : "bg-emerald-500")} />
              <span>{projects.length} / {projectLimit === 999 ? '∞' : projectLimit} projects</span>
            </span>

            <button
              id="onboarding-new-project-btn"
              onClick={() => setShowCreateProject(true)}
              className="rounded-xl h-11 bg-pm-accent hover:bg-pm-accent-bright text-white font-extrabold text-xs px-6 shadow-sm transition-all flex items-center gap-2 active:scale-95 flex-shrink-0 cursor-pointer"
            >
              <Plus className="w-4 h-4" />
              New Project
            </button>
          </div>
        </div>

        {/* Optional GitHub Integration Reminder */}
        <GitHubReminderBanner />

        {/* ================= KPI CARDS ROWS ================= */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          {[
            { 
              label: 'Active Projects', 
              val: statsData.totalProjects, 
              icon: Folder, 
              color: 'text-pm-accent bg-pm-accent-subtle border-pm-border',
              href: '/projects'
            },
            { 
              label: 'Review Sessions', 
              val: statsData.totalSessions, 
              icon: Play, 
              color: 'text-emerald-500 bg-emerald-500/[0.08] border-emerald-500/20',
              href: '/sessions'
            },
            { 
              label: 'Waiting Issues', 
              val: statsData.openIssues, 
              icon: AlertCircle, 
              color: statsData.openIssues > 0 
                ? 'text-rose-500 bg-rose-500/[0.08] border-rose-500/20' 
                : 'text-pm-muted bg-pm-surface-2 border-pm-border',
              href: '/issues?status=open'
            }
          ].map((stat, i) => (
            <div 
              key={i} 
              onClick={() => stat.href && router.push(stat.href)}
              className={cn(
                "p-5 rounded-2xl bg-pm-surface border border-pm-border flex items-center justify-between shadow-sm transition-all duration-300",
                stat.href && "cursor-pointer hover:border-pm-accent/50 hover:bg-pm-surface-2 hover:scale-[1.01] active:scale-[0.99] group"
              )}
            >
              <div className="space-y-1">
                <div className="flex items-center gap-1.5">
                  <span className="text-[10px] font-bold uppercase tracking-widest text-pm-muted block group-hover:text-pm-text transition-colors">{stat.label}</span>
                  {stat.href && <ChevronRight className="w-3 h-3 text-pm-muted/40 group-hover:text-pm-accent group-hover:translate-x-0.5 transition-all" />}
                </div>
                {(projectsLoading || isLoading) ? (
                  <div className="h-8 w-12 bg-pm-surface-2 animate-pulse rounded-lg mt-1" />
                ) : error ? (
                  <p className="text-xs text-rose-500 font-semibold mt-1">Error</p>
                ) : (
                  <p className="text-3xl font-mono font-extrabold tracking-tight text-pm-text">
                    {stat.val}
                  </p>
                )}
              </div>
              <div className={`p-3 rounded-xl border ${stat.color} group-hover:scale-105 transition-transform`}>
                <stat.icon className="w-5 h-5" />
              </div>
            </div>
          ))}
        </div>

        {/* ================= MAIN LAYOUT BODY ================= */}
        <div className="grid grid-cols-1 lg:grid-cols-4 gap-8">
          
          {/* ================= LEFT MAIN AREA (Projects) ================= */}
          <div className="lg:col-span-3 space-y-6">
            
            {/* Search & Filter Header (Unified Control Bar) */}
            <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-4 bg-pm-surface border border-pm-border rounded-2xl p-3 shadow-sm transition-all duration-300">
              <div className="relative flex-1">
                <Search className="w-4 h-4 text-pm-muted absolute left-4 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  placeholder="Filter environments or names..."
                  value={searchInput}
                  onChange={(e) => setSearchInput(e.target.value)}
                  className="w-full bg-pm-bg border border-pm-border rounded-xl pl-11 pr-4 py-2.5 text-xs text-pm-text placeholder:text-pm-muted focus:border-pm-accent focus:bg-pm-surface outline-none transition-all"
                />
              </div>

              <div className="flex items-center gap-2">
                <div className="flex items-center bg-pm-bg border border-pm-border rounded-xl px-3 py-2">
                  <Filter className="w-3.5 h-3.5 text-pm-muted mr-2" />
                  <select
                    value={dateFilter}
                    onChange={(e: any) => setDateFilter(e.target.value)}
                    className="bg-transparent text-[11px] font-bold text-pm-muted focus:text-pm-text outline-none cursor-pointer pr-1"
                  >
                    <option value="all">All Active</option>
                    <option value="24h">Last 24 Hours</option>
                    <option value="7d">Last 7 Days</option>
                    <option value="30d">Last 30 Days</option>
                  </select>
                </div>

                <div className="flex items-center bg-pm-bg border border-pm-border rounded-xl px-3 py-2">
                  <select
                    value={sortOrder}
                    onChange={(e: any) => setSortOrder(e.target.value)}
                    className="bg-transparent text-[11px] font-bold text-pm-muted focus:text-pm-text outline-none cursor-pointer pr-1"
                  >
                    <option value="recent">Sort: Recent</option>
                    <option value="name">Sort: Name</option>
                  </select>
                </div>
              </div>
            </div>

            {/* Grid display with loading skeletons */}
            {(projectsLoading || isLoading) ? (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                {[1, 2, 3, 4].map((n) => (
                  <div key={n} className="h-44 bg-pm-surface border border-pm-border rounded-2xl animate-pulse p-5 space-y-4 shadow-sm">
                    <div className="h-6 w-32 bg-pm-surface-2 rounded" />
                    <div className="h-4 w-48 bg-pm-surface-2 rounded" />
                    <div className="h-10 w-full bg-pm-surface-2 rounded mt-4" />
                  </div>
                ))}
              </div>
            ) : error ? (
              /* Error State */
              <div className="bg-rose-500/10 border border-rose-500/20 text-rose-500 p-8 rounded-2xl text-center space-y-4 shadow-sm">
                <div className="w-12 h-12 rounded-full bg-rose-500/20 flex items-center justify-center mx-auto text-rose-500">
                  <AlertCircle className="w-6 h-6" />
                </div>
                <div className="space-y-1">
                  <h2 className="text-sm font-bold text-rose-500">Failed to load projects</h2>
                  <p className="text-xs text-pm-muted">{error}</p>
                </div>
                <button 
                  onClick={fetchDashboardData}
                  className="px-5 py-2.5 bg-rose-600 hover:bg-rose-700 text-white text-xs font-bold rounded-xl transition-all inline-flex items-center gap-1.5 active:scale-95 shadow-sm cursor-pointer"
                >
                  Retry Fetch
                </button>
              </div>
            ) : filteredProjects.length > 0 ? (
              <motion.div 
                variants={staggerContainer}
                initial="hidden"
                animate="show"
                className="grid grid-cols-1 md:grid-cols-2 gap-6"
              >
                {filteredProjects.map((p) => (
                  <motion.div key={p.id} variants={staggerItem}>
                    <ProjectCard
                      project={p}
                      onClick={() => router.push(`/sessions?project=${p.id}`)}
                      sessionsCount={p.sessions.length}
                      activeSessionsCount={p.sessions.filter((s: any) => new Date(s.updated_at || s.created_at).getTime() > Date.now() - 24 * 60 * 60 * 1000).length}
                      lastActivity={p.sessions.length ? formatRelativeTime(new Date(Math.max(...p.sessions.map((s: any) => new Date(s.updated_at || s.created_at).getTime())))) : null}
                      analytics={p.analytics}
                      onOpenCanvas={() => {
                        trackEvent({ action: 'launch_sandbox', category: 'project' })
                        router.push(`/canvas/${p.id}`)
                      }}
                      onNewSession={() => {
                        setNewSessionProject(p)
                        setNewSessionUrl(p.url || '')
                        setNewSessionTitle(`Review Session - ${new Date().toLocaleDateString()}`)
                      }}
                      onShare={() => {
                        const sorted = [...p.sessions].sort((a: any, b: any) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime())
                        if (sorted.length > 0) {
                          setShareSessionId(sorted[0].id)
                        } else {
                          useUIStore.getState().addToast('Please start a review session first before generating a client link.', 'info')
                        }
                      }}
                      // onDelete={async () => { await handleDeleteProject(p.id) }}
                    />
                  </motion.div>
                ))}
              </motion.div>
            ) : (
              /* Empty state */
              <motion.div 
                initial={{ opacity: 0, scale: 0.98 }}
                animate={{ opacity: 1, scale: 1 }}
                className="border-2 border-dashed border-pm-border bg-pm-surface rounded-3xl p-16 flex flex-col items-center justify-center text-center gap-6 hover:border-pm-border-bright hover:bg-pm-surface-2 transition-all cursor-pointer group shadow-sm"
                onClick={() => setShowCreateProject(true)}
              >
                <div className="w-16 h-16 rounded-2xl bg-pm-surface-2 border border-pm-border flex items-center justify-center group-hover:scale-105 group-hover:border-pm-border-bright group-hover:shadow-sm transition-all text-pm-accent">
                  <Inbox className="w-8 h-8" />
                </div>
                <div className="space-y-1.5 max-w-sm">
                  <h2 className="text-xl font-bold tracking-tight text-pm-text">No projects yet</h2>
                  <p className="text-xs text-pm-muted leading-relaxed font-semibold">
                    Create your first review project to initiate visual QA processes.
                  </p>
                </div>
                <button 
                  id="onboarding-new-project-btn"
                  className="h-10 rounded-xl bg-pm-accent hover:bg-pm-accent-bright text-white px-6 font-bold text-xs transition-all flex items-center gap-2 active:scale-95 shadow-sm cursor-pointer"
                >
                  Create First Project
                  <ArrowRight className="w-3.5 h-3.5" />
                </button>
              </motion.div>
            )}

          </div>

          {/* ================= RIGHT SIDE PANEL (Recent Activity) ================= */}
          <div className="space-y-6">
            
            {/* Recent Activity Panel */}
            <div className="bg-pm-surface border border-pm-border rounded-2xl p-5 shadow-sm space-y-5 transition-all">
              <h2 className="text-[10px] font-bold uppercase tracking-widest text-pm-muted flex items-center gap-2 pb-2 border-b border-pm-border">
                <Compass className="w-4 h-4 text-pm-accent" />
                Recent Activity
              </h2>
              
              {isLoading || projectsLoading ? (
                <div className="space-y-4 py-2 animate-pulse">
                  {[1, 2, 3].map((n) => (
                    <div key={n} className="space-y-2">
                      <div className="h-3 w-16 bg-pm-surface-2 rounded" />
                      <div className="h-3 w-40 bg-pm-surface-2 rounded" />
                    </div>
                  ))}
                </div>
              ) : recentActivityData.length > 0 ? (
                <div className="relative pl-4 border-l-2 border-pm-border space-y-6">
                  {recentActivityData.map((activity, idx) => (
                    <div key={activity.id} className="relative space-y-1 text-xs">
                      {/* Timeline dot */}
                      <span className="absolute -left-[21px] top-1 w-2.5 h-2.5 rounded-full border-2 border-pm-surface bg-pm-accent shadow-sm" />
                      
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-mono text-[9px] text-pm-accent font-bold uppercase truncate max-w-[120px]">
                          {activity.projectName}
                        </span>
                        <span className="text-[9px] text-pm-muted font-bold font-mono">
                          {formatRelativeTime(activity.date)}
                        </span>
                      </div>
                      <p className="text-pm-text/80 text-xs leading-snug">
                        {activity.description}
                      </p>
                    </div>
                  ))}
                </div>
              ) : (
                /* Empty Activity State */
                <div className="text-center py-8 space-y-2">
                  <div className="w-10 h-10 rounded-full bg-pm-surface-2 flex items-center justify-center mx-auto text-pm-muted">
                    <Calendar className="w-5 h-5" />
                  </div>
                  <p className="text-[10px] uppercase font-bold tracking-wider text-pm-muted">
                    No activity yet.
                  </p>
                </div>
              )}
            </div>

          </div>

        </div>

      </div>

      {/* ================= MODALS OVERLAYS ================= */}
      <AnimatePresence>
        
        {/* NEW PROJECT MODAL */}
        {showCreateProject && (
          <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 0.4 }}
              exit={{ opacity: 0 }}
              onClick={closeCreateProjectModal}
              className="absolute inset-0 bg-black/40 backdrop-blur-sm"
            />
            
            <motion.div
              initial={{ opacity: 0, scale: 0.98, y: 10 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.98, y: 10 }}
              id="onboarding-create-project-modal"
              className="bg-pm-surface border border-pm-border rounded-3xl p-6 md:p-8 w-full max-w-lg shadow-xl relative z-10 space-y-6 text-pm-text"
            >
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-bold uppercase tracking-widest text-pm-accent">
                  {isAtProjectLimit && !isPaid ? 'Upgrade to Team Plan' : 'New Review Project'}
                </h2>
                <button onClick={closeCreateProjectModal} className="text-pm-muted hover:text-pm-text transition-colors p-1 hover:bg-pm-surface-2 rounded-lg cursor-pointer">
                  <X className="w-4 h-4" />
                </button>
              </div>

              {isAtProjectLimit && !isPaid ? (
                <div className="space-y-5 text-center py-2">
                  <div className="w-14 h-14 rounded-2xl bg-amber-500/10 border border-amber-500/30 text-amber-500 flex items-center justify-center mx-auto">
                    <Sparkles className="w-7 h-7" />
                  </div>
                  <div className="space-y-1.5">
                    <h3 className="text-lg font-black text-pm-text">Project Limit Reached (1 / 1)</h3>
                    <p className="text-xs text-pm-muted max-w-sm mx-auto leading-relaxed">
                      You are using 1 of 1 active projects on the Free plan. Upgrade to the <strong>Team Plan</strong> to unlock 10 projects, 5 seats, and live Blueprint DOM on-page editing.
                    </p>
                  </div>

                  <div className="p-4 rounded-2xl bg-pm-surface-2 border border-pm-border text-left space-y-2 text-xs">
                    <div className="flex items-center gap-2 text-pm-text font-bold">
                      <Check className="w-4 h-4 text-emerald-500 shrink-0" />
                      <span>10 Active Projects (vs 1 on Free)</span>
                    </div>
                    <div className="flex items-center gap-2 text-pm-text font-bold">
                      <Check className="w-4 h-4 text-emerald-500 shrink-0" />
                      <span>5 Developer Seats & Real-time Sync</span>
                    </div>
                    <div className="flex items-center gap-2 text-pm-text font-bold">
                      <Check className="w-4 h-4 text-emerald-500 shrink-0" />
                      <span>Live Blueprint DOM on-page editing</span>
                    </div>
                  </div>

                  <div className="flex flex-col gap-2 pt-2">
                    <Link
                      href="/pricing"
                      className="w-full py-3 px-4 rounded-xl bg-gradient-to-r from-purple-600 to-indigo-600 hover:from-purple-500 hover:to-indigo-500 text-white font-extrabold text-xs text-center uppercase tracking-wider transition-all shadow-md active:scale-95"
                    >
                      Upgrade to Team Plan →
                    </Link>
                    <button
                      type="button"
                      onClick={closeCreateProjectModal}
                      className="w-full py-2.5 rounded-xl border border-pm-border bg-pm-surface hover:bg-pm-surface-2 text-xs font-bold text-pm-muted hover:text-pm-text transition-all cursor-pointer"
                    >
                      Maybe Later
                    </button>
                  </div>
                </div>
              ) : (
                <form onSubmit={handleCreateProject} className="space-y-4">
                  <div className="space-y-1.5">
                    <label className="text-pm-muted text-[10px] font-bold uppercase tracking-widest block font-sans">Project Name</label>
                    <input
                       autoFocus
                       required
                       disabled={isCreatingProject}
                       type="text"
                       placeholder="Acme Workspace / Landing Portal"
                       value={newProjectName}
                       onChange={(e) => setNewProjectName(e.target.value)}
                       className="w-full bg-pm-bg border border-pm-border rounded-xl px-4 py-3 text-xs text-pm-text placeholder:text-pm-muted focus:border-pm-accent outline-none transition-all shadow-inner"
                    />
                  </div>

                  <div className="space-y-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <label className="text-pm-muted text-[10px] font-bold uppercase tracking-widest block font-sans">
                        {projectSourceMode === 'url' ? 'Target Environment URL' : 'Localhost Temp Tunnel'}
                      </label>
                      <div className="flex items-center p-0.5 rounded-lg bg-pm-bg border border-pm-border">
                        <button
                          type="button"
                          onClick={() => {
                            setProjectSourceMode('url')
                            if (newProjectUrl.startsWith('tunnel://')) setNewProjectUrl('')
                          }}
                          className={`px-2.5 py-1 rounded-md text-[10px] font-bold transition-colors cursor-pointer ${
                            projectSourceMode === 'url'
                              ? 'bg-pm-accent text-white'
                              : 'text-pm-muted hover:text-pm-text'
                          }`}
                        >
                          Public URL
                        </button>
                        <button
                          type="button"
                          onClick={() => setProjectSourceMode('local')}
                          className={`px-2.5 py-1 rounded-md text-[10px] font-bold transition-colors cursor-pointer ${
                            projectSourceMode === 'local'
                              ? 'bg-pm-accent text-white'
                              : 'text-pm-muted hover:text-pm-text'
                          }`}
                        >
                          Localhost Tunnel
                        </button>
                        <div className="relative group/tunnel-help flex items-center pl-1 pr-1.5">
                          <span
                            tabIndex={0}
                            aria-label="What is Localhost Tunnel?"
                            className="w-4 h-4 rounded-full bg-pm-surface border border-pm-border text-pm-muted hover:text-pm-text hover:border-pm-accent flex items-center justify-center text-[10px] font-bold cursor-help transition-colors"
                          >
                            ?
                          </span>
                          <div className="pointer-events-none opacity-0 group-hover/tunnel-help:opacity-100 group-focus-within/tunnel-help:opacity-100 transition-opacity duration-150 absolute right-0 bottom-full mb-2 w-64 p-3 rounded-xl bg-pm-surface border border-pm-border shadow-xl z-50 text-[11px] text-pm-text leading-relaxed">
                            <p className="font-bold mb-1">Share your local site with clients</p>
                            <p className="text-pm-muted">
                              Let clients review your <code className="font-mono text-pm-text">localhost</code> site live without deploying it first. Pick how long the link stays active, and if your PC goes offline, they still see a saved preview.
                            </p>
                          </div>
                        </div>
                      </div>
                    </div>

                    {projectSourceMode === 'url' ? (
                      <>
                        <div className="relative">
                          <Globe className="w-4 h-4 text-pm-muted absolute left-4 top-1/2 -translate-y-1/2" />
                          <input
                            disabled={isCreatingProject}
                            type="url"
                            placeholder="https://staging.acme.com"
                            value={newProjectUrl}
                            onChange={(e) => setNewProjectUrl(e.target.value)}
                            className="w-full bg-pm-bg border border-pm-border rounded-xl pl-11 pr-4 py-3 text-xs text-pm-text placeholder:text-pm-muted focus:border-pm-accent outline-none transition-all shadow-inner"
                          />
                        </div>
                        {newProjectUrl.trim() && (
                          <div className="p-3 rounded-xl bg-amber-500/10 border border-amber-500/25 flex items-start gap-2.5 text-amber-400 text-xs mt-2">
                            <AlertCircle className="w-4 h-4 mt-0.5 flex-shrink-0 text-amber-400" />
                            <p className="text-[11px] text-amber-300/90 leading-relaxed font-medium">
                              The website address cannot be changed after you create the project. To review a different site, create a new project.
                            </p>
                          </div>
                        )}
                      </>
                    ) : (
                      <div className="p-3.5 rounded-xl bg-pm-bg border border-pm-border space-y-3">
                        <div className="grid grid-cols-2 gap-2.5">
                          <div>
                            <label className="text-[10px] font-bold text-pm-muted uppercase tracking-wider block mb-1">Local Port</label>
                            <input
                              type="number"
                              min={1}
                              max={65535}
                              value={localPort}
                              onChange={(e) => setLocalPort(e.target.value)}
                              className="w-full bg-pm-surface border border-pm-border rounded-lg px-3 py-2 text-xs font-mono text-pm-text focus:border-pm-accent outline-none"
                            />
                          </div>
                          <div>
                            <label className="text-[10px] font-bold text-pm-muted uppercase tracking-wider block mb-1">Expires In</label>
                            <select
                              value={durationMinutes}
                              onChange={(e) => setDurationMinutes(Number(e.target.value))}
                              className="w-full bg-pm-surface border border-pm-border rounded-lg px-3 py-2 text-xs text-pm-text focus:border-pm-accent outline-none"
                            >
                              <option value={15}>15 mins</option>
                              <option value={60}>1 hour</option>
                              <option value={360}>6 hours</option>
                              <option value={1440}>24 hours</option>
                            </select>
                          </div>
                        </div>

                        <div>
                          <label className="text-[10px] font-bold text-pm-muted uppercase tracking-wider block mb-1">GitHub Repo (Optional)</label>
                          <input
                            type="text"
                            placeholder="owner/repository"
                            value={tunnelGithubRepo}
                            onChange={(e) => setTunnelGithubRepo(e.target.value)}
                            className="w-full bg-pm-surface border border-pm-border rounded-lg px-3 py-2 text-xs font-mono text-pm-text placeholder:text-pm-muted focus:border-pm-accent outline-none"
                          />
                        </div>

                        <button
                          type="button"
                          onClick={handleGenerateTunnel}
                          disabled={creatingTunnel}
                          className="w-full py-2.5 rounded-xl bg-pm-surface hover:bg-pm-surface-2 border border-pm-border text-xs font-bold text-pm-text flex items-center justify-center gap-2 transition-colors cursor-pointer disabled:opacity-50"
                        >
                          {creatingTunnel ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Terminal className="w-3.5 h-3.5 text-pm-accent" />}
                          <span>{tunnelInfo ? 'Regenerate Tunnel' : 'Generate Tunnel'}</span>
                        </button>

                        {tunnelInfo && (
                          <div className="p-3 rounded-lg bg-pm-surface border border-pm-border space-y-2">
                            <div className="flex items-center justify-between text-[11px]">
                              <span className="font-mono text-pm-muted truncate">{tunnelInfo.tunnel_url}</span>
                              <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                                tunnelInfo.connected ? 'bg-emerald-500/15 text-emerald-400' : 'bg-amber-500/15 text-amber-400'
                              }`}>
                                {tunnelInfo.connected ? 'Connected' : 'Waiting for CLI'}
                              </span>
                            </div>
                            <div className="flex items-center gap-2 bg-pm-bg border border-pm-border rounded-lg p-2">
                              <code className="text-[10px] font-mono text-pm-text truncate flex-1">
                                {`node cli/stage-share/index.mjs --port ${localPort || '3000'} --tunnel ${tunnelInfo.tunnel_id} --token ${tunnelInfo.connect_token}`}
                              </code>
                              <button
                                type="button"
                                onClick={() => {
                                  navigator.clipboard.writeText(
                                    `node cli/stage-share/index.mjs --port ${localPort || '3000'} --tunnel ${tunnelInfo.tunnel_id} --token ${tunnelInfo.connect_token}`
                                  )
                                  setCopiedTunnelCmd(true)
                                  setTimeout(() => setCopiedTunnelCmd(false), 2000)
                                }}
                                className="px-2 py-1 rounded bg-pm-surface-2 hover:bg-pm-accent hover:text-white text-[10px] font-bold text-pm-text flex items-center gap-1 shrink-0 cursor-pointer transition-colors"
                              >
                                <Copy className="w-3 h-3" />
                                {copiedTunnelCmd ? 'Copied' : 'Copy'}
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    )}
                  </div>

                  {projectError && (
                    <div className={`p-4 rounded-2xl border text-xs leading-relaxed flex flex-col gap-3 ${
                      projectError.code === 'LIMIT_PROJECTS_EXCEEDED'
                        ? 'bg-purple-950/20 border-purple-500/30 text-purple-200'
                        : 'bg-rose-950/20 border-rose-500/30 text-rose-200'
                    }`}>
                      <div className="flex items-start gap-2.5">
                        <AlertCircle className={`w-4 h-4 mt-0.5 flex-shrink-0 ${
                          projectError.code === 'LIMIT_PROJECTS_EXCEEDED' ? 'text-purple-400' : 'text-rose-400'
                        }`} />
                        <div>
                          <p className="font-bold">
                            {projectError.code === 'LIMIT_PROJECTS_EXCEEDED' ? 'Project Limit Reached' : 'Unable to create project'}
                          </p>
                          <p className="mt-0.5 opacity-90">{projectError.message}</p>
                        </div>
                      </div>
                      {projectError.code === 'LIMIT_PROJECTS_EXCEEDED' && (
                        <Link
                          href="/pricing"
                          className="w-full py-2.5 px-4 rounded-xl bg-gradient-to-r from-purple-600 to-cyan-600 hover:from-purple-500 hover:to-cyan-500 text-white font-extrabold text-[11px] text-center uppercase tracking-wider transition-all shadow-lg shadow-purple-600/20 active:scale-[0.98]"
                        >
                          Upgrade to Team Plan
                        </Link>
                      )}
                    </div>
                  )}

                  <div className="flex gap-2.5 justify-end pt-4 border-t border-pm-border">
                    <button
                      type="button"
                      disabled={isCreatingProject}
                      onClick={closeCreateProjectModal}
                      className="px-5 py-3 rounded-xl border border-pm-border bg-pm-surface hover:bg-pm-surface-2 text-xs font-bold text-pm-text transition-all active:scale-95 cursor-pointer"
                    >
                      Cancel
                    </button>
                    <button
                      type="submit"
                      disabled={isCreatingProject || !newProjectName.trim()}
                      className="px-6 py-3 rounded-xl bg-pm-accent hover:bg-pm-accent-bright text-white font-bold text-xs transition-all flex items-center gap-2 active:scale-95 shadow-sm cursor-pointer"
                    >
                      {isCreatingProject ? (
                        <>
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          <span>Initializing...</span>
                        </>
                      ) : (
                        <span>Initialize Project</span>
                      )}
                    </button>
                  </div>
                </form>
              )}
            </motion.div>
          </div>
        )}

        {/* NEW SESSION MODAL */}
        {newSessionProject && (
          <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 0.4 }}
              exit={{ opacity: 0 }}
              onClick={() => setNewSessionProject(null)}
              className="absolute inset-0 bg-black/40 backdrop-blur-sm"
            />
            
            <motion.div
              initial={{ opacity: 0, scale: 0.98, y: 10 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.98, y: 10 }}
              className="bg-pm-surface border border-pm-border rounded-3xl p-6 md:p-8 w-full max-w-lg shadow-xl relative z-10 space-y-6 text-pm-text"
            >
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-bold uppercase tracking-widest text-pm-accent">Launch Review Session</h2>
                <button onClick={() => setNewSessionProject(null)} className="text-pm-muted hover:text-pm-text transition-colors p-1 hover:bg-pm-surface-2 rounded-lg cursor-pointer">
                  <X className="w-4 h-4" />
                </button>
              </div>

              <div className="p-4 bg-pm-surface-2 border border-pm-border rounded-xl text-xs space-y-1">
                <span className="text-[9px] font-bold uppercase tracking-wider text-pm-muted">Target Project</span>
                <p className="font-bold text-pm-text text-sm">{newSessionProject.name}</p>
                <p className="text-[10px] text-pm-muted truncate mt-1">{newSessionProject.url || 'No environment configured'}</p>
              </div>

              <form onSubmit={handleCreateSession} className="space-y-4">
                <div className="space-y-1.5">
                  <label className="text-pm-muted text-[10px] font-bold uppercase tracking-widest block font-sans">Review Session Title</label>
                  <input
                    autoFocus
                    required
                    disabled={isCreatingSession}
                    type="text"
                    placeholder="Review Session - Mobile Responsiveness Review"
                    value={newSessionTitle}
                    onChange={(e) => setNewSessionTitle(e.target.value)}
                    className="w-full bg-pm-bg border border-pm-border rounded-xl px-4 py-3 text-xs text-pm-text placeholder:text-pm-muted focus:border-pm-accent outline-none transition-all shadow-inner"
                  />
                </div>

                <div className="space-y-1.5">
                  <label className="text-pm-muted text-[10px] font-bold uppercase tracking-widest block font-sans">Custom Starting URL (Optional)</label>
                  <div className="relative">
                    <Globe className="w-4 h-4 text-pm-muted absolute left-4 top-1/2 -translate-y-1/2" />
                    <input
                      disabled={isCreatingSession}
                      type="url"
                      placeholder={newSessionProject.url || "https://example.com/login"}
                      value={newSessionUrl}
                      onChange={(e) => setNewSessionUrl(e.target.value)}
                      className="w-full bg-pm-bg border border-pm-border rounded-xl pl-11 pr-4 py-3 text-xs text-pm-text placeholder:text-pm-muted focus:border-pm-accent outline-none transition-all shadow-inner"
                    />
                  </div>
                  {newSessionUrl.trim() && (
                    <div className="p-3 rounded-xl bg-amber-500/10 border border-amber-500/25 flex items-start gap-2.5 text-amber-400 text-xs mt-2">
                      <AlertCircle className="w-4 h-4 mt-0.5 flex-shrink-0 text-amber-400" />
                      <p className="text-[11px] text-amber-300/90 leading-relaxed font-medium">
                        The website address cannot be changed after you create the session. To review a different site, create a new project.
                      </p>
                    </div>
                  )}
                  <span className="text-[9px] text-pm-muted block leading-normal pt-1 font-medium font-sans">Leave empty to fall back to the default project url.</span>
                </div>

                <div className="flex gap-2.5 justify-end pt-4 border-t border-pm-border">
                  <button
                    type="button"
                    disabled={isCreatingSession}
                    onClick={() => setNewSessionProject(null)}
                    className="px-5 py-3 rounded-xl border border-pm-border bg-pm-surface hover:bg-pm-surface-2 text-xs font-bold text-pm-text transition-all active:scale-95 cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={isCreatingSession || !newSessionTitle.trim()}
                    className="px-6 py-3 rounded-xl bg-pm-accent hover:bg-pm-accent-bright text-white font-bold text-xs transition-all flex items-center gap-2 active:scale-95 shadow-sm cursor-pointer"
                  >
                    {isCreatingSession ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : null}
                    {isCreatingSession ? 'Launching...' : 'Launch Review Session'}
                  </button>
                </div>
              </form>
            </motion.div>
          </div>
        )}

        {/* SHARE SESSION PANEL */}
        {shareSessionId && (
          <ShareLinkPanel
            sessionId={shareSessionId}
            onClose={() => setShareSessionId(null)}
          />
        )}

      </AnimatePresence>
    </div>
  )
}
