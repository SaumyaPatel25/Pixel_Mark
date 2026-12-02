'use client'

import React, { useEffect, useState } from 'react'
import SettingsShell from '@/components/SettingsShell'
import { api } from '@/lib/api'
import { GitBranch, Check, Loader2, AlertCircle, Unlink, ExternalLink } from 'lucide-react'

interface RepoItem {
  full_name: string
  private: boolean
  default_branch: string
}

export default function IntegrationsSettingsPage() {
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [connected, setConnected] = useState(false)
  const [username, setUsername] = useState<string | null>(null)
  const [selectedRepo, setSelectedRepo] = useState('')
  const [autoCreateIssues, setAutoCreateIssues] = useState(true)
  const [oauthAvailable, setOauthAvailable] = useState(false)
  const [repos, setRepos] = useState<RepoItem[]>([])
  const [patToken, setPatToken] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  const loadStatusAndRepos = async () => {
    setLoading(true)
    setError(null)
    try {
      const st = await api.githubIntegration.status()
      setConnected(Boolean(st.connected))
      setUsername(st.github_username || null)
      setSelectedRepo(st.github_repo || '')
      setAutoCreateIssues(st.auto_create_issues !== false)
      setOauthAvailable(Boolean(st.oauth_available))
      if (st.connected) {
        try {
          const r = await api.githubIntegration.listRepos()
          setRepos(r.repos || [])
        } catch (_) {}
      } else {
        setRepos([])
      }
    } catch (err: any) {
      setError(err?.message || 'Failed to load GitHub integration status')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    loadStatusAndRepos()
  }, [])

  const handleOAuthConnect = async () => {
    setError(null)
    try {
      const res = await api.githubIntegration.startOAuth()
      if (res.auth_url) {
        window.location.href = res.auth_url
      }
    } catch (err: any) {
      setError(err?.message || 'Failed to start GitHub OAuth')
    }
  }

  const handleConnectToken = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!patToken.trim()) return
    setSaving(true)
    setError(null)
    setNotice(null)
    try {
      await api.githubIntegration.connectToken({
        token: patToken.trim(),
        auto_create_issues: true,
      })
      setPatToken('')
      setNotice('GitHub connected. Select your target repository below.')
      await loadStatusAndRepos()
    } catch (err: any) {
      setError(err?.message || 'Invalid GitHub token')
    } finally {
      setSaving(false)
    }
  }

  const handleSaveConfig = async (e: React.FormEvent) => {
    e.preventDefault()
    setSaving(true)
    setError(null)
    setNotice(null)
    try {
      await api.githubIntegration.saveConfig({
        github_repo: selectedRepo,
        auto_create_issues: autoCreateIssues,
      })
      setNotice('Repository settings saved. Client pins will now raise GitHub Issues automatically.')
    } catch (err: any) {
      setError(err?.message || 'Failed to save repository settings')
    } finally {
      setSaving(false)
    }
  }

  const handleDisconnect = async () => {
    setSaving(true)
    setError(null)
    setNotice(null)
    try {
      await api.githubIntegration.disconnect()
      setConnected(false)
      setUsername(null)
      setSelectedRepo('')
      setRepos([])
      setNotice('GitHub integration disconnected.')
    } catch (err: any) {
      setError(err?.message || 'Failed to disconnect GitHub')
    } finally {
      setSaving(false)
    }
  }

  return (
    <SettingsShell
      title="GitHub Issues"
      description="Connect your GitHub repository so client feedback pins automatically raise actionable GitHub Issues for your team."
    >
      <div className="space-y-6 max-w-2xl">
        {error && (
          <div className="flex items-center gap-2.5 p-3.5 rounded-xl bg-rose-950/70 border border-rose-500/30 text-rose-200 text-xs">
            <AlertCircle className="w-4 h-4 text-rose-400 shrink-0" />
            <span>{error}</span>
          </div>
        )}
        {notice && (
          <div className="flex items-center gap-2.5 p-3.5 rounded-xl bg-emerald-950/60 border border-emerald-500/30 text-emerald-200 text-xs">
            <Check className="w-4 h-4 text-emerald-400 shrink-0" />
            <span>{notice}</span>
          </div>
        )}

        <div className="rounded-2xl border border-white/[0.08] bg-[#141419] p-6 space-y-5 text-zinc-100">
          <div className="flex items-center justify-between gap-4">
            <div className="flex items-center gap-3">
              <div className="p-2.5 rounded-xl bg-zinc-800 border border-white/[0.08] text-zinc-200">
                <GitBranch className="w-5 h-5" strokeWidth={1.5} />
              </div>
              <div>
                <div className="flex items-center gap-2">
                  <h2 className="text-sm font-semibold text-zinc-100">GitHub Repository Sync</h2>
                  <span className="px-1.5 py-0.5 rounded text-[10px] font-medium bg-zinc-800 border border-white/[0.08] text-zinc-400 leading-none">
                    Beta
                  </span>
                </div>
                <p className="text-xs text-zinc-400 mt-0.5">
                  {connected
                    ? `Connected as @${username || 'github-user'}`
                    : 'Connect GitHub via OAuth or a Personal Access Token (repo scope).'}
                </p>
              </div>
            </div>
            {connected && (
              <span className="px-2.5 py-1 rounded-md text-[11px] font-medium bg-emerald-500/10 text-emerald-300 border border-emerald-500/25">
                Connected
              </span>
            )}
          </div>

          {loading ? (
            <div className="py-6 flex items-center gap-2 text-xs text-zinc-400">
              <Loader2 className="w-4 h-4 animate-spin" />
              <span>Loading GitHub status...</span>
            </div>
          ) : !connected ? (
            <div className="space-y-4 pt-2 border-t border-white/[0.06]">
              {oauthAvailable && (
                <button
                  type="button"
                  onClick={handleOAuthConnect}
                  className="w-full py-2.5 px-4 rounded-xl bg-zinc-100 hover:bg-white text-zinc-950 text-xs font-semibold flex items-center justify-center gap-2 transition-colors cursor-pointer"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                  <span>Connect with GitHub OAuth</span>
                </button>
              )}

              <form onSubmit={handleConnectToken} className="space-y-3">
                <label className="block text-xs text-zinc-400">
                  Or paste a GitHub Personal Access Token (`repo` scope)
                </label>
                <div className="flex items-center gap-2">
                  <input
                    type="password"
                    value={patToken}
                    onChange={(e) => setPatToken(e.target.value)}
                    placeholder="ghp_xxxxxxxxxxxxxxxxxxxx"
                    className="flex-1 h-10 px-3 rounded-lg bg-[#0d0d11] border border-white/[0.08] text-xs font-mono text-zinc-100 focus:outline-none focus:border-zinc-400"
                  />
                  <button
                    type="submit"
                    disabled={saving || !patToken.trim()}
                    className="h-10 px-4 rounded-lg bg-zinc-800 hover:bg-zinc-700 border border-white/[0.1] text-xs font-medium text-zinc-100 disabled:opacity-40 cursor-pointer transition-colors"
                  >
                    {saving ? 'Connecting...' : 'Connect'}
                  </button>
                </div>
              </form>
            </div>
          ) : (
            <form onSubmit={handleSaveConfig} className="space-y-4 pt-3 border-t border-white/[0.06]">
              <div className="space-y-1.5">
                <label className="block text-xs font-medium text-zinc-300">
                  Target repository for client issues
                </label>
                {repos.length > 0 ? (
                  <select
                    value={selectedRepo}
                    onChange={(e) => setSelectedRepo(e.target.value)}
                    className="w-full h-10 px-3 rounded-lg bg-[#0d0d11] border border-white/[0.08] text-xs font-mono text-zinc-100 focus:outline-none focus:border-zinc-400"
                  >
                    <option value="">Select a repository...</option>
                    {repos.map((r) => (
                      <option key={r.full_name} value={r.full_name}>
                        {r.full_name} {r.private ? '(private)' : ''}
                      </option>
                    ))}
                  </select>
                ) : (
                  <input
                    type="text"
                    value={selectedRepo}
                    onChange={(e) => setSelectedRepo(e.target.value)}
                    placeholder="owner/repository"
                    className="w-full h-10 px-3 rounded-lg bg-[#0d0d11] border border-white/[0.08] text-xs font-mono text-zinc-100 focus:outline-none focus:border-zinc-400"
                  />
                )}
              </div>

              <label className="flex items-center gap-2.5 text-xs text-zinc-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={autoCreateIssues}
                  onChange={(e) => setAutoCreateIssues(e.target.checked)}
                  className="rounded border-white/20 bg-black"
                />
                <span>Automatically raise a GitHub Issue whenever a client drops a pin or confirms an AI change</span>
              </label>

              <div className="flex items-center justify-between pt-2">
                <button
                  type="button"
                  onClick={handleDisconnect}
                  disabled={saving}
                  className="px-3 py-2 rounded-lg text-xs text-rose-300 hover:bg-rose-500/10 border border-rose-500/20 flex items-center gap-1.5 cursor-pointer transition-colors"
                >
                  <Unlink className="w-3.5 h-3.5" />
                  <span>Disconnect</span>
                </button>
                <button
                  type="submit"
                  disabled={saving || !selectedRepo.trim()}
                  className="px-4 py-2 rounded-lg bg-zinc-100 hover:bg-white text-zinc-950 text-xs font-semibold disabled:opacity-40 cursor-pointer transition-colors"
                >
                  {saving ? 'Saving...' : 'Save Repository Settings'}
                </button>
              </div>
            </form>
          )}
        </div>
      </div>
    </SettingsShell>
  )
}
