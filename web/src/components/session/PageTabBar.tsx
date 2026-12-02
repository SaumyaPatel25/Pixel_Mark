'use client'

import { useEffect, useState, useRef, useCallback } from 'react'
import { motion } from 'framer-motion'
import { ChevronLeft, ChevronRight, Compass, X } from 'lucide-react'
import { api } from '@/lib/api'
import { cn } from '@/lib/utils'

interface PageVisit {
  id: string
  session_id: string
  page_url: string
  page_title: string | null
  page_order: number
  visit_count: number
  first_visited_at: string
  last_visited_at: string
}

interface PageTabBarProps {
  sessionId: string
  currentUrl: string
  onSelectPage: (url: string) => void
  shareToken?: string
  refreshTrigger?: number
  onVisitsLoaded?: (visits: PageVisit[]) => void
}

export default function PageTabBar({
  sessionId,
  currentUrl,
  onSelectPage,
  shareToken,
  refreshTrigger = 0,
  onVisitsLoaded
}: PageTabBarProps) {
  const [visits, setVisits] = useState<PageVisit[]>([])
  const [closedUrls, setClosedUrls] = useState<string[]>([])
  const [isLoading, setIsLoading] = useState(true)
  const tabsContainerRef = useRef<HTMLDivElement>(null)
  const closedStorageKey = `stage_closed_tabs_${sessionId}`

  // Restore closed tabs for this session
  useEffect(() => {
    if (typeof window === 'undefined') return
    try {
      const saved = localStorage.getItem(closedStorageKey)
      if (saved) {
        const parsed = JSON.parse(saved)
        if (Array.isArray(parsed)) setClosedUrls(parsed)
      }
    } catch {}
  }, [closedStorageKey])

  // Re-open tab automatically if user navigates back to a previously closed URL
  useEffect(() => {
    if (!currentUrl) return
    setClosedUrls((prev) => {
      if (!prev.includes(currentUrl)) return prev
      const next = prev.filter((u) => u !== currentUrl)
      try {
        localStorage.setItem(closedStorageKey, JSON.stringify(next))
      } catch {}
      return next
    })
  }, [currentUrl, closedStorageKey])

  const visibleVisits = visits.filter((v) => !closedUrls.includes(v.page_url))

  // Fetch unique page visits from the backend
  const fetchVisits = useCallback(async () => {
    try {
      const data = await api.sessions.getVisits(sessionId)
      if (Array.isArray(data)) {
        // Sort visits by page_order or visited_at
        const sorted = [...data].sort((a, b) => (a.page_order || 0) - (b.page_order || 0))
        setVisits(sorted)
        if (onVisitsLoaded) {
          onVisitsLoaded(sorted)
        }
      }
    } catch (err) {
      console.error('[PageTabBar] Failed to fetch visits:', err)
    } finally {
      setIsLoading(false)
    }
  }, [sessionId, onVisitsLoaded])

  // Fetch visits on mount, currentUrl changes, or manual triggers
  useEffect(() => {
    fetchVisits()
  }, [fetchVisits, currentUrl, refreshTrigger])

  // Get human-friendly label for each visit
  const getTabLabel = (visit: PageVisit) => {
    if (visit.page_title && visit.page_title.trim().length > 0) {
      return visit.page_title
    }
    try {
      const parsed = new URL(visit.page_url)
      const path = parsed.pathname + parsed.search
      return path === '/' ? '/' : path
    } catch {
      return visit.page_url
    }
  };

  // Scroll active tab into view
  useEffect(() => {
    if (!tabsContainerRef.current) return
    const activeEl = tabsContainerRef.current.querySelector('[data-active="true"]')
    if (activeEl) {
      activeEl.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' })
    }
  }, [currentUrl, visits])

  // Navigation handlers
  const activeIndex = visibleVisits.findIndex(v => v.page_url === currentUrl)
  const canGoBack = activeIndex > 0
  const canGoForward = activeIndex !== -1 && activeIndex < visibleVisits.length - 1

  const handlePrev = () => {
    if (canGoBack) {
      onSelectPage(visibleVisits[activeIndex - 1].page_url)
    }
  }

  const handleNext = () => {
    if (canGoForward) {
      onSelectPage(visibleVisits[activeIndex + 1].page_url)
    }
  }

  const handleCloseTab = (e: React.MouseEvent, visit: PageVisit, idx: number) => {
    e.stopPropagation()
    if (visibleVisits.length <= 1) return

    const nextClosed = closedUrls.includes(visit.page_url)
      ? closedUrls
      : [...closedUrls, visit.page_url]
    setClosedUrls(nextClosed)
    try {
      localStorage.setItem(closedStorageKey, JSON.stringify(nextClosed))
    } catch {}

    // If closing the active tab, switch to an adjacent remaining tab
    if (visit.page_url === currentUrl) {
      const remaining = visibleVisits.filter((v) => v.page_url !== visit.page_url)
      if (remaining.length > 0) {
        const fallback = remaining[Math.min(idx, remaining.length - 1)]
        onSelectPage(fallback.page_url)
      }
    }
  }

  const scrollLeft = () => {
    if (tabsContainerRef.current) {
      tabsContainerRef.current.scrollBy({ left: -200, behavior: 'smooth' })
    }
  }

  const scrollRight = () => {
    if (tabsContainerRef.current) {
      tabsContainerRef.current.scrollBy({ left: 200, behavior: 'smooth' })
    }
  }

  if (visibleVisits.length === 0 && isLoading) {
    return (
      <div className="hidden md:flex h-10 bg-[#0d0d14]/80 border-b border-white/5 items-center justify-center">
        <span className="text-[10px] uppercase font-black tracking-widest text-white/20 animate-pulse">
          Synchronizing session pages...
        </span>
      </div>
    )
  }

  return (
    <div className={cn(
      "bg-[#09090d] border-b border-white/[0.04] items-center justify-between select-none relative z-30 transition-all flex-shrink-0",
      visibleVisits.length <= 1 ? "hidden md:flex h-9 px-3" : "flex h-8 md:h-9 px-2 md:px-3"
    )}>
      
      {/* History controls */}
      <div className="flex items-center gap-1 flex-shrink-0 mr-2 md:mr-4">
        <button
          onClick={handlePrev}
          disabled={!canGoBack}
          aria-label="Previous visited page"
          className={cn(
            "w-6 h-6 md:w-7 md:h-7 rounded-lg flex items-center justify-center transition-all",
            canGoBack 
              ? "text-white/70 hover:bg-white/5 hover:text-white" 
              : "text-white/10 cursor-not-allowed"
          )}
        >
          <ChevronLeft className="w-3.5 h-3.5 md:w-4 md:h-4" />
        </button>
        <button
          onClick={handleNext}
          disabled={!canGoForward}
          aria-label="Next visited page"
          className={cn(
            "w-6 h-6 md:w-7 md:h-7 rounded-lg flex items-center justify-center transition-all",
            canGoForward 
              ? "text-white/70 hover:bg-white/5 hover:text-white" 
              : "text-white/10 cursor-not-allowed"
          )}
        >
          <ChevronRight className="w-3.5 h-3.5 md:w-4 md:h-4" />
        </button>
      </div>

      <div className="h-4 md:h-5 w-px bg-white/5 flex-shrink-0 mr-2 md:mr-4" />

      {/* Tabs Container */}
      <div className="flex-1 min-w-0 overflow-hidden relative flex items-center">
        
        {/* Scroll Indicator Left */}
        <button 
          onClick={scrollLeft}
          aria-label="Scroll tabs left"
          className="absolute left-0 z-10 w-6 h-full bg-gradient-to-r from-[#09090d] to-transparent flex items-center justify-start text-white/60 hover:text-white transition-all cursor-pointer"
        >
          <ChevronLeft className="w-3.5 h-3.5" />
        </button>

        {/* Sliding Tabs track */}
        <div
          ref={tabsContainerRef}
          className="flex-1 flex gap-1.5 overflow-x-auto select-none no-scrollbar py-1 px-5"
          style={{ scrollbarWidth: 'none' }}
        >
          {visibleVisits.map((visit, index) => {
            const isActive = visit.page_url === currentUrl
            const canClose = visibleVisits.length > 1
            return (
              <div
                key={visit.id}
                role="tab"
                tabIndex={0}
                aria-selected={isActive}
                data-active={isActive}
                onClick={() => onSelectPage(visit.page_url)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    onSelectPage(visit.page_url)
                  }
                }}
                className={cn(
                  "relative h-7 rounded-lg pl-3.5 flex items-center gap-2 border transition-all text-left whitespace-nowrap overflow-hidden group flex-shrink-0 cursor-pointer",
                  canClose ? "pr-2" : "pr-3.5",
                  isActive
                    ? "bg-[#161324] border-purple-500/40 text-purple-200"
                    : "bg-white/[0.04] border-white/10 text-white/80 hover:bg-white/[0.08] hover:text-white hover:border-white/20"
                )}
              >
                {/* Active Indicator Underline */}
                {isActive && (
                  <motion.div
                    layoutId="activeTabGlow"
                    className="absolute inset-x-0 bottom-0 h-[2px] bg-purple-500 shadow-[0_0_8px_#8b5cf6]"
                    transition={{ type: "spring", stiffness: 380, damping: 30 }}
                  />
                )}

                {/* Visit order index badge */}
                <span className={cn(
                  "w-3.5 h-3.5 rounded flex items-center justify-center text-[8px] font-black leading-none",
                  isActive 
                    ? "bg-purple-500/20 text-purple-300 border border-purple-500/30" 
                    : "bg-white/10 text-white/80 border border-white/10"
                )}>
                  {index + 1}
                </span>

                {/* Tab title / URL path */}
                <span className="text-[10px] font-bold tracking-tight max-w-[140px] truncate leading-none">
                  {getTabLabel(visit)}
                </span>

                {/* Visit Count Badge */}
                {visit.visit_count > 1 && (
                  <span className="text-[7px] font-black uppercase text-white/70 px-1 py-0.2 bg-white/10 rounded border border-white/10 leading-none">
                    {visit.visit_count}x
                  </span>
                )}

                {/* Close Tab Button */}
                {canClose && (
                  <button
                    type="button"
                    onClick={(e) => handleCloseTab(e, visit, index)}
                    aria-label={`Close ${getTabLabel(visit)}`}
                    title="Close tab"
                    className={cn(
                      "w-4 h-4 rounded flex items-center justify-center transition-all cursor-pointer ml-0.5",
                      isActive
                        ? "text-purple-300/70 hover:text-white hover:bg-purple-500/30"
                        : "text-white/40 opacity-60 group-hover:opacity-100 hover:text-white hover:bg-white/15"
                    )}
                  >
                    <X className="w-2.5 h-2.5" />
                  </button>
                )}
              </div>
            )
          })}
        </div>

        {/* Scroll Indicator Right */}
        <button 
          onClick={scrollRight}
          aria-label="Scroll tabs right"
          className="absolute right-0 z-10 w-6 h-full bg-gradient-to-l from-[#09090d] to-transparent flex items-center justify-end text-white/60 hover:text-white transition-all cursor-pointer"
        >
          <ChevronRight className="w-3.5 h-3.5" />
        </button>
      </div>

      <div className="hidden md:block h-5 w-px bg-white/5 flex-shrink-0 ml-4 mr-4" />

      {/* Stats Summary indicator (Desktop only) */}
      <div className="hidden md:flex items-center gap-1.5 flex-shrink-0 text-zinc-400 text-[11px] font-medium bg-white/[0.03] border border-white/[0.06] px-2.5 py-1 rounded-md">
        <Compass className="w-3.5 h-3.5 text-zinc-400" strokeWidth={1.5} />
        <span>{visibleVisits.length} {visibleVisits.length === 1 ? 'page' : 'pages'}</span>
      </div>

    </div>
  )
}
