'use client';

import { useEffect, useRef } from 'react';
import { usePathname } from 'next/navigation';
import { getApiBaseUrl } from '@/lib/api';
import { useAuthStore } from '@/store/authStore';

const VISITOR_ID_KEY = 'stage_visitor_id';

function getOrCreateVisitorId(): string {
  if (typeof window === 'undefined') return 'ssr';
  try {
    let id = localStorage.getItem(VISITOR_ID_KEY);
    if (!id) {
      id = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `v_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
      localStorage.setItem(VISITOR_ID_KEY, id);
    }
    return id;
  } catch {
    return `v_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  }
}

export function PageVisitTracker() {
  const pathname = usePathname();
  const userId = useAuthStore((s) => s.user?.id ?? null);
  const lastTrackedPathRef = useRef<string | null>(null);

  useEffect(() => {
    if (!pathname || typeof window === 'undefined') return;
    if (lastTrackedPathRef.current === pathname) return;
    lastTrackedPathRef.current = pathname;

    const timer = window.setTimeout(() => {
      const visitorId = getOrCreateVisitorId();
      const payload = JSON.stringify({
        path: pathname,
        visitor_id: visitorId,
        user_id: userId,
        referrer: document.referrer || null,
      });

      const endpoint = `${getApiBaseUrl()}/marketing/page-visit`;
      try {
        fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: payload,
          keepalive: true,
        }).catch(() => {});
      } catch {
        // Never block UI on analytics
      }
    }, 150);

    return () => window.clearTimeout(timer);
  }, [pathname, userId]);

  return null;
}
