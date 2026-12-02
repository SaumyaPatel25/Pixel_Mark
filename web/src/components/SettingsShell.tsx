'use client'

import React from 'react'
import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { User, Cpu, Key, Bell, ArrowLeft, GitBranch } from 'lucide-react'

interface SettingsShellProps {
  children: React.ReactNode
  title?: string
  description?: string
}

export default function SettingsShell({
  children,
  title = "Settings",
  description = "Manage your STAGE workspace, authentication, and integrations."
}: SettingsShellProps) {
  const pathname = usePathname()

  const tabs = [
    {
      name: 'Account & Identity',
      href: '/settings/profile',
      icon: User,
      desc: 'Manage your profile and display name'
    },
    {
      name: 'Notification Preferences',
      href: '/settings/notifications',
      icon: Bell,
      desc: 'Configure in-app and email delivery options'
    },
    {
      name: 'AI Providers',
      href: '/settings/ai',
      icon: Cpu,
      desc: 'Configure custom LLM models',
      beta: true
    },
    {
      name: 'GitHub Issues',
      href: '/settings/integrations',
      icon: GitBranch,
      desc: 'Raise GitHub issues from client pins',
      beta: true
    },
    {
      name: 'Developer API Keys',
      href: '/settings',
      icon: Key,
      desc: 'Create and rotate access tokens'
    }
  ]

  return (
    <div className="min-h-screen bg-pm-bg text-pm-text font-sans selection:bg-pm-accent/15 relative overflow-x-hidden transition-colors duration-300">
      {/* Background Dots */}
      <div 
        className="absolute inset-0 z-0 pointer-events-none opacity-10 dark:opacity-5"
        style={{
          backgroundImage: 'radial-gradient(circle, var(--pm-accent) 1px, transparent 1px)',
          backgroundSize: '32px 32px'
        }}
      />

      <div className="max-w-6xl mx-auto px-6 py-12 space-y-8 relative z-10">
        {/* Top bar back link */}
        <div className="flex items-center justify-between border-b border-pm-border pb-6">
          <div className="space-y-1.5">
            <h1 className="text-3xl font-extrabold tracking-tight text-pm-text leading-tight">
              {title}
            </h1>
            <p className="text-pm-muted text-xs font-bold uppercase tracking-wider">{description}</p>
          </div>
          <Link
            href="/dashboard"
            className="flex items-center gap-2 px-4 py-2.5 rounded-xl bg-pm-surface border border-pm-border hover:bg-pm-surface-2 text-pm-text hover:text-pm-text text-xs font-bold transition-all active:scale-95 shadow-sm"
          >
            <ArrowLeft className="w-4 h-4 text-pm-muted" />
            Back to Dashboard
          </Link>
        </div>

        {/* Layout Grid */}
        <div className="grid grid-cols-1 lg:grid-cols-4 gap-8">
          {/* Navigation Sidebar */}
          <aside className="lg:col-span-1 flex flex-col gap-2">
            {tabs.map((tab) => {
              const Icon = tab.icon
              const isActive = pathname === tab.href
              return (
                <Link
                  key={tab.href}
                  href={tab.href}
                  className={`flex items-start gap-3 p-4 rounded-2xl border transition-all text-left group shadow-sm ${
                    isActive
                      ? 'bg-pm-surface border-pm-accent shadow-sm'
                      : 'bg-pm-surface-2 border-pm-border hover:bg-pm-surface hover:border-pm-border-bright'
                  }`}
                >
                  <div className={`p-2 rounded-xl border ${isActive ? 'bg-pm-accent-subtle border-pm-border' : 'bg-pm-surface-2 border-pm-border group-hover:bg-pm-surface'}`}>
                    <Icon className={`w-4 h-4 ${isActive ? 'text-pm-accent' : 'text-pm-muted group-hover:text-pm-accent/80'}`} />
                  </div>
                  <div className="space-y-0.5 mt-0.5 min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <p className={`text-xs font-extrabold ${isActive ? 'text-pm-accent' : 'text-pm-text/80 group-hover:text-pm-text'}`}>{tab.name}</p>
                      {(tab as any).beta && (
                        <span className="px-1.5 py-0.5 rounded text-[9px] font-semibold bg-pm-surface-2 border border-pm-border text-pm-muted leading-none">
                          Beta
                        </span>
                      )}
                    </div>
                    <p className="text-[10px] text-pm-muted font-semibold leading-normal">{tab.desc}</p>
                  </div>
                </Link>
              )
            })}
          </aside>

          {/* Content Pane */}
          <div className="lg:col-span-3">
            {children}
          </div>
        </div>
      </div>
    </div>
  )
}
