'use client'

import React, { useEffect, useState } from 'react'
import Link from 'next/link'
import { ArrowRight, X } from 'lucide-react'
import { api } from '@/lib/api'

function GitHubLogo({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
      className={className}
    >
      <path
        fillRule="evenodd"
        clipRule="evenodd"
        d="M12 2C6.477 2 2 6.484 2 12.017c0 4.425 2.865 8.18 6.839 9.504.5.092.682-.217.682-.483 0-.237-.008-.868-.013-1.703-2.782.605-3.369-1.343-3.369-1.343-.454-1.158-1.11-1.466-1.11-1.466-.908-.62.069-.608.069-.608 1.003.07 1.53 1.032 1.53 1.032.892 1.53 2.341 1.088 2.91.832.092-.647.35-1.088.636-1.338-2.22-.253-4.555-1.113-4.555-4.951 0-1.093.39-1.988 1.029-2.688-.103-.253-.446-1.272.098-2.65 0 0 .84-.27 2.75 1.026A9.564 9.564 0 0112 6.844c.85.004 1.705.115 2.504.337 1.909-1.296 2.747-1.027 2.747-1.027.546 1.379.202 2.398.1 2.651.64.7 1.028 1.595 1.028 2.688 0 3.848-2.339 4.695-4.566 4.943.359.309.678.92.678 1.855 0 1.338-.012 2.419-.012 2.747 0 .268.18.58.688.482A10.019 10.019 0 0022 12.017C22 6.484 17.522 2 12 2z"
      />
    </svg>
  )
}
import { useAuthStore } from '@/store/authStore'
import { cn } from '@/lib/utils'

interface GitHubReminderBannerProps {
  projectId?: string
  variant?: 'dashboard' | 'dark'
  className?: string
}

export function GitHubReminderBanner({
  projectId,
  variant = 'dashboard',
  className,
}: GitHubReminderBannerProps) {
  const user = useAuthStore((s) => s.user)
  const storageKey = `stage_github_reminder_dismissed_${user?.id || 'default'}`

  const [visible, setVisible] = useState(false)

  useEffect(() => {
    let active = true
    if (typeof window === 'undefined') return

    const dismissed = localStorage.getItem(storageKey)
    if (dismissed === 'true') return

    api.githubIntegration
      .status(projectId)
      .then((res) => {
        if (!active) return
        if (!res?.connected) {
          setVisible(true)
        }
      })
      .catch(() => {
        // Silent fail: never block dashboard/project flow if status check fails
      })

    return () => {
      active = false
    }
  }, [projectId, storageKey])

  const handleDismiss = () => {
    setVisible(false)
    if (typeof window !== 'undefined') {
      localStorage.setItem(storageKey, 'true')
    }
  }

  if (!visible) return null

  const isDark = variant === 'dark'

  return (
    <div
      role="region"
      aria-label="Optional GitHub integration reminder"
      className={cn(
        'rounded-2xl border px-5 py-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4 transition-all',
        isDark
          ? 'bg-white/[0.03] border-white/10 text-white'
          : 'bg-pm-surface border-pm-border text-pm-text shadow-sm',
        className
      )}
    >
      <div className="flex items-start sm:items-center gap-3.5">
        <div
          className={cn(
            'p-2.5 rounded-xl border shrink-0',
            isDark
              ? 'bg-white/5 border-white/10 text-zinc-200'
              : 'bg-pm-accent-subtle border-pm-border text-pm-accent'
          )}
        >
          <GitHubLogo className="w-4 h-4" />
        </div>
        <div className="space-y-0.5">
          <div className="flex items-center gap-2">
            <p className="text-xs font-extrabold tracking-tight">
              Connect your project with GitHub
            </p>
            <span
              className={cn(
                'px-2 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wider border',
                isDark
                  ? 'bg-white/5 border-white/10 text-white/60'
                  : 'bg-pm-surface-2 border-pm-border text-pm-muted'
              )}
            >
              Optional · Beta
            </span>
          </div>
          <p className={cn('text-xs', isDark ? 'text-white/55' : 'text-pm-muted')}>
            Auto-create GitHub Issues whenever clients drop feedback pins on your STAGE canvas.
          </p>
        </div>
      </div>

      <div className="flex items-center gap-2 shrink-0 self-end sm:self-center">
        <button
          type="button"
          onClick={handleDismiss}
          className={cn(
            'px-3 py-2 rounded-xl text-xs font-semibold transition-colors cursor-pointer flex items-center gap-1',
            isDark
              ? 'text-white/50 hover:text-white hover:bg-white/5'
              : 'text-pm-muted hover:text-pm-text hover:bg-pm-surface-2'
          )}
        >
          <span>Maybe later</span>
        </button>

        <Link
          href="/settings/integrations"
          className={cn(
            'px-4 py-2 rounded-xl text-xs font-bold transition-all flex items-center gap-1.5 active:scale-95',
            isDark
              ? 'bg-white text-black hover:bg-white/90'
              : 'bg-pm-accent hover:bg-pm-accent-bright text-white shadow-sm'
          )}
        >
          <span>Connect GitHub</span>
          <ArrowRight className="w-3.5 h-3.5" />
        </Link>

        <button
          type="button"
          onClick={handleDismiss}
          aria-label="Dismiss GitHub reminder"
          className={cn(
            'p-1.5 rounded-lg transition-colors cursor-pointer',
            isDark
              ? 'text-white/40 hover:text-white hover:bg-white/10'
              : 'text-pm-muted hover:text-pm-text hover:bg-pm-surface-2'
          )}
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>
    </div>
  )
}
