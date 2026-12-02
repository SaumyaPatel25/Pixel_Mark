'use client'

import React from 'react'
import { useScreenshotStore } from '@/store/screenshotStore'
import { useUIStore } from '@/store/uiStore'
import { initScreenshotCapture } from '@/utils/screenshotCapture'
import { Button } from '@/components/ui/button'

export function ScreenshotPermissionBanner() {
  const { screenshotPermission, setPermission, setStream } = useScreenshotStore()

  if (screenshotPermission !== 'pending') {
    return null
  }

  const handleAllow = async () => {
    const stream = await initScreenshotCapture()
    if (stream) {
      // Listen for stream track ending (e.g., user clicks "Stop sharing" in browser UI)
      stream.getTracks().forEach((track) => {
        track.onended = () => {
          useScreenshotStore.getState().setStream(null)
          useScreenshotStore.getState().setPermission('ended')
        }
      })
      setStream(stream)
      setPermission('granted')
      useUIStore.getState().addToast('Screen capture allowed successfully!', 'success')
    } else {
      setPermission('denied')
      useUIStore.getState().addToast('Permission denied. Screen capture is disabled.', 'error')
    }
  }

  const handleSkip = () => {
    setPermission('skipped')
  }

  return (
    <div className="fixed bottom-20 right-5 z-[9990] bg-[#111115]/95 border border-white/[0.1] rounded-2xl shadow-2xl backdrop-blur-xl p-4 flex items-center gap-4 max-w-[calc(100vw-2rem)] sm:max-w-sm w-full animate-in fade-in slide-in-from-bottom-2 duration-200">
      <div className="flex-1 min-w-0">
        <p className="text-xs font-semibold text-zinc-100">Enable screen capture</p>
        <p className="text-zinc-400 mt-0.5 text-[11px] leading-snug">
          Attach visual snapshots to feedback pins automatically.
        </p>
      </div>
      <div className="flex items-center gap-1.5 flex-shrink-0">
        <Button
          onClick={handleSkip}
          variant="ghost"
          className="text-xs h-8 px-2.5 rounded-lg text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.06] font-medium cursor-pointer"
        >
          Skip
        </Button>
        <Button
          id="onboarding-allow-capture-btn"
          onClick={handleAllow}
          className="bg-zinc-100 hover:bg-white text-zinc-950 text-xs h-8 px-3 rounded-lg font-semibold cursor-pointer"
        >
          Allow
        </Button>
      </div>
    </div>
  )
}
