'use client'

import React, { useState, useEffect, useCallback } from 'react'
import { createPortal } from 'react-dom'
import {
  Sparkles,
  Eye,
  EyeOff,
  Check,
  X,
  Loader2,
  TrendingUp,
  BookOpen,
  Palette,
  Lightbulb,
  ExternalLink,
  Wrench,
  Pin,
} from 'lucide-react'
import { FocusReticleIcon } from './FocusReticleIcon'
import { SiteSuggestion, FocusedElement } from './CopilotTypes'
import { cn } from '@/lib/utils'

export interface CopilotSuggestionsModalProps {
  isOpen: boolean
  onClose: () => void
  suggestions: SiteSuggestion[]
  onPreview: (suggestion: SiteSuggestion) => void
  onRevertPreview: (selector: string) => void
  onConfirmPin: (suggestion: SiteSuggestion) => Promise<void>
  isConfirming?: boolean
  focusContext?: FocusedElement | null
}

export function CopilotSuggestionsModal({
  isOpen,
  onClose,
  suggestions = [],
  onPreview,
  onRevertPreview,
  onConfirmPin,
  isConfirming = false,
  focusContext = null,
}: CopilotSuggestionsModalProps) {
  const [previewedId, setPreviewedId] = useState<string | null>(null)
  const [confirmingId, setConfirmingId] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)

  // Revert active preview when closing
  const handleClose = useCallback(() => {
    if (previewedId) {
      const activeSuggestion = suggestions.find((s) => s.id === previewedId)
      if (activeSuggestion) {
        onRevertPreview(activeSuggestion.selector)
      }
      setPreviewedId(null)
    }
    setActionError(null)
    onClose()
  }, [previewedId, suggestions, onRevertPreview, onClose])

  // Escape key handler
  useEffect(() => {
    if (!isOpen) return
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isConfirming) {
        e.preventDefault()
        handleClose()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [isOpen, isConfirming, handleClose])

  const handleTogglePreview = (suggestion: SiteSuggestion) => {
    setActionError(null)
    if (previewedId === suggestion.id) {
      // Revert current preview
      onRevertPreview(suggestion.selector)
      setPreviewedId(null)
    } else {
      // If another was previewed, revert it first
      if (previewedId) {
        const prev = suggestions.find((s) => s.id === previewedId)
        if (prev) {
          onRevertPreview(prev.selector)
        }
      }
      onPreview(suggestion)
      setPreviewedId(suggestion.id)
    }
  }

  const handleApply = async (suggestion: SiteSuggestion) => {
    setActionError(null)
    setConfirmingId(suggestion.id)
    try {
      await onConfirmPin(suggestion)
      if (previewedId === suggestion.id) {
        setPreviewedId(null)
      }
      onClose()
    } catch (err: any) {
      console.error('[CopilotSuggestionsModal] Failed to confirm pin:', err)
      setActionError(err.message || 'Failed to apply & pin suggestion.')
    } finally {
      setConfirmingId(null)
    }
  }

  if (!isOpen || typeof document === 'undefined') return null

  const getImpactBadge = (tag: string) => {
    const lower = (tag || '').toLowerCase()
    if (lower.includes('conversion') || lower.includes('cro')) {
      return (
        <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-md text-[11px] font-medium bg-emerald-500/10 text-emerald-300 border border-emerald-500/20">
          <TrendingUp className="w-3.5 h-3.5 text-emerald-400" strokeWidth={1.5} />
          {tag}
        </span>
      )
    }
    if (lower.includes('readability') || lower.includes('typography')) {
      return (
        <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-md text-[11px] font-medium bg-sky-500/10 text-sky-300 border border-sky-500/20">
          <BookOpen className="w-3.5 h-3.5 text-sky-400" strokeWidth={1.5} />
          {tag}
        </span>
      )
    }
    return (
      <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-md text-[11px] font-medium bg-zinc-800 text-zinc-200 border border-white/[0.08]">
        <Palette className="w-3.5 h-3.5 text-zinc-400" strokeWidth={1.5} />
        {tag}
      </span>
    )
  }

  return createPortal(
    <div
      className="fixed inset-0 z-[9995] flex items-center justify-center p-4 bg-black/75 backdrop-blur-sm animate-in fade-in duration-150"
      role="dialog"
      aria-modal="true"
      aria-labelledby="suggestions-modal-title"
    >
      <div className="relative w-full max-w-3xl bg-[#111115] border border-white/[0.08] rounded-2xl shadow-2xl overflow-hidden flex flex-col max-h-[90vh] text-zinc-100">
        {/* Header */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-white/[0.08] bg-[#141419]">
          <div className="flex items-center gap-3">
            <div className={cn(
              "p-2 rounded-lg border transition-colors",
              focusContext
                ? "bg-indigo-500/10 border-indigo-500/25 text-indigo-300"
                : "bg-zinc-800/80 border-white/[0.08] text-zinc-300"
            )}>
              {focusContext ? <FocusReticleIcon className="w-4 h-4 text-indigo-300" /> : <Lightbulb className="w-4 h-4" strokeWidth={1.5} />}
            </div>
            <div>
              <h2
                id="suggestions-modal-title"
                className="text-sm font-semibold text-zinc-100 flex items-center gap-2"
              >
                {focusContext ? 'Focused component suggestions' : 'Top 3 design suggestions'}
                {focusContext ? (
                  <span className="text-[11px] font-medium px-2 py-0.5 rounded-md bg-emerald-500/10 text-emerald-300 border border-emerald-500/20">
                    {focusContext.source === 'circle' ? 'Circled' : 'Focused'}
                  </span>
                ) : (
                  <span className="text-[11px] font-normal px-2 py-0.5 rounded-md bg-zinc-800 text-zinc-300 border border-white/[0.08]">
                    Site DNA
                  </span>
                )}
              </h2>
              {focusContext ? (
                <p className="text-xs text-zinc-400 truncate max-w-xl mt-0.5">
                  Targeted analysis on{' '}
                  <span className="text-emerald-300 font-mono">&lt;{focusContext.tag?.toLowerCase() || 'element'}&gt;</span>{' '}
                  <span className="text-zinc-300 font-mono">({focusContext.selector})</span>
                  {focusContext.text ? ` — "${focusContext.text.slice(0, 40)}"` : ''}
                </p>
              ) : (
                <p className="text-xs text-zinc-400 mt-0.5">
                  Recommendations adapted to your site theme and grounded in live DOM selectors.
                </p>
              )}
            </div>
          </div>
          <button
            type="button"
            onClick={handleClose}
            disabled={isConfirming || confirmingId !== null}
            className="p-1.5 rounded-lg text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.06] transition-colors cursor-pointer disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400/60"
            title="Close (Esc)"
          >
            <X className="w-4 h-4" strokeWidth={1.5} />
          </button>
        </div>

        {/* Error notification */}
        {actionError && (
          <div className="mx-6 mt-4 p-3 rounded-xl bg-rose-950/80 border border-rose-500/40 text-rose-200 text-xs flex items-center justify-between">
            <span>{actionError}</span>
            <button
              type="button"
              onClick={() => setActionError(null)}
              className="text-rose-400 hover:text-rose-100"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {/* Suggestions List */}
        <div className="p-6 space-y-4 overflow-y-auto">
          {suggestions.length === 0 ? (
            <div className="py-12 text-center text-white/40 text-xs">
              No suggestions available for this site yet.
            </div>
          ) : (
            suggestions.slice(0, 3).map((suggestion, index) => {
              const isThisPreviewed = previewedId === suggestion.id
              const isThisConfirming = confirmingId === suggestion.id

              return (
                <div
                  key={suggestion.id || index}
                  className={cn(
                    "relative p-5 rounded-xl border transition-colors duration-150 bg-[#16161B] flex flex-col gap-3.5 group",
                    isThisPreviewed
                      ? "border-zinc-300/50 bg-[#1B1B22]"
                      : "border-white/[0.08] hover:border-white/[0.15]"
                  )}
                >
                  {/* Top Row: Title & Impact Tag */}
                  <div className="flex items-start justify-between gap-3">
                    <div className="space-y-1.5 min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-xs font-mono font-medium text-zinc-500 tabular-nums">
                          {index + 1}.
                        </span>
                        <h3 className="text-sm font-semibold text-zinc-100">
                          {suggestion.title}
                        </h3>
                      </div>
                      <p className="text-xs text-zinc-400 leading-relaxed">
                        {suggestion.description}
                      </p>
                    </div>
                    <div className="flex-shrink-0">
                      {getImpactBadge(suggestion.impact_tag)}
                    </div>
                  </div>

                  {/* Developer Directive Callout */}
                  {(suggestion.developer_directive || suggestion.description) && (
                    <div className="p-3 rounded-lg bg-[#111115] border border-white/[0.07] text-xs">
                      <div className="flex items-center gap-1.5 text-zinc-300 font-medium mb-1">
                        <Wrench className="w-3.5 h-3.5 text-zinc-400" strokeWidth={1.5} />
                        <span>Developer directive</span>
                      </div>
                      <p className="text-zinc-300/90 leading-relaxed text-xs">
                        {suggestion.developer_directive || suggestion.description}
                      </p>
                    </div>
                  )}

                  {/* Reference Inspiration & Target Selector */}
                  <div className="flex items-center justify-between gap-3 flex-wrap">
                    <div className="flex items-center gap-2">
                      <span className="text-[11px] text-zinc-500 font-medium">
                        Target
                      </span>
                      <span className="font-mono text-[11px] text-zinc-300 bg-[#111115] px-2 py-0.5 rounded border border-white/[0.06] truncate max-w-[220px]">
                        {suggestion.selector}
                      </span>
                    </div>

                    {suggestion.benchmark_name && (
                      <div className="flex items-center gap-2 text-xs flex-wrap">
                        {suggestion.theme_colors && suggestion.theme_colors.length > 0 && (
                          <div
                            className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded bg-[#111115] border border-white/[0.07]"
                            title={`Adapted to site theme: ${suggestion.theme_colors.join(', ')}`}
                          >
                            <span className="text-[11px] text-zinc-400">Theme-matched</span>
                            <div className="flex items-center -space-x-1">
                              {suggestion.theme_colors.slice(0, 3).map((hex, i) => (
                                <span
                                  key={`${hex}-${i}`}
                                  className="w-2.5 h-2.5 rounded-full border border-white/25"
                                  style={{ backgroundColor: hex }}
                                />
                              ))}
                            </div>
                          </div>
                        )}
                        <span className="text-[11px] text-zinc-500 font-medium">
                          {suggestion.source_platform ? `${suggestion.source_platform} reference` : 'Reference'}
                        </span>
                        {suggestion.benchmark_url ? (
                          <a
                            href={suggestion.benchmark_url}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-[#111115] hover:bg-white/[0.06] text-zinc-200 border border-white/[0.08] text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400/60"
                          >
                            <span>{suggestion.benchmark_name}</span>
                            <ExternalLink className="w-3 h-3 text-zinc-400" strokeWidth={1.5} />
                          </a>
                        ) : (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-[#111115] text-zinc-200 border border-white/[0.08] text-[11px]">
                            {suggestion.benchmark_name}
                          </span>
                        )}
                      </div>
                    )}
                  </div>

                  {/* Action Buttons Row */}
                  <div className="flex items-center justify-end gap-2 pt-3 border-t border-white/[0.06]">
                    {/* Live Preview Button */}
                    <button
                      type="button"
                      onClick={() => handleTogglePreview(suggestion)}
                      disabled={isConfirming || isThisConfirming}
                      className={cn(
                        "px-3 py-1.5 rounded-lg text-xs font-medium flex items-center gap-1.5 transition-colors cursor-pointer border disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400/60",
                        isThisPreviewed
                          ? "bg-zinc-800 border-zinc-500/60 text-zinc-100"
                          : "bg-transparent hover:bg-white/[0.05] border-white/[0.08] text-zinc-300"
                      )}
                      title={isThisPreviewed ? "Revert preview on canvas" : "Preview changes on canvas"}
                    >
                      {isThisPreviewed ? (
                        <>
                          <EyeOff className="w-3.5 h-3.5 text-zinc-300" strokeWidth={1.5} />
                          <span>Revert preview</span>
                        </>
                      ) : (
                        <>
                          <Eye className="w-3.5 h-3.5 text-zinc-400" strokeWidth={1.5} />
                          <span>Preview</span>
                        </>
                      )}
                    </button>

                    {/* Pin for Developer Button */}
                    <button
                      type="button"
                      onClick={() => handleApply(suggestion)}
                      disabled={isConfirming || isThisConfirming}
                      className="px-4 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50 bg-zinc-100 hover:bg-white text-zinc-950 border border-zinc-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-300"
                      title="Apply live mutation and save permanent marker for developer handoff"
                    >
                      {isThisConfirming ? (
                        <>
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          <span>Pinning...</span>
                        </>
                      ) : (
                        <>
                          <Pin className="w-3.5 h-3.5 text-zinc-800" strokeWidth={1.5} />
                          <span>Pin for developer</span>
                        </>
                      )}
                    </button>
                  </div>
                </div>
              )
            })
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between px-6 py-3.5 border-t border-white/10 bg-white/[0.02] text-xs text-white/40">
          <span className="text-[11px]">
            Previewing updates the live canvas. Apply & Pin saves a marker for developer handoff.
          </span>
          <button
            type="button"
            onClick={handleClose}
            className="px-3 py-1.5 rounded-lg text-xs font-medium text-white/70 hover:text-white hover:bg-white/5 transition-colors cursor-pointer"
          >
            Close
          </button>
        </div>
      </div>
    </div>,
    document.body
  )
}
