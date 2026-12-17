import { useCallback, useEffect, useState } from 'react'
import { APP_VERSION, LATEST_URL } from '@/lib/version'
import { translate } from '@/lib/i18n'
import { supabase } from '@/lib/supabase'
import {
  isNewer,
  selectLatestVersion,
  type VersionRecord,
} from '@/features/update/versionSelection'
import { currentUpdateSurface, hasRealUpdate } from '@/features/update/platformOffer'

export { isNewer }

export interface LatestInfo {
  version: string
  apkUrl?: string
  exeUrl?: string
  iosUrl?: string
}

interface DbVersionRow extends VersionRecord {
  apk_url?: string | null
  exe_url?: string | null
  ios_url?: string | null
}

const NOTIFIED_DAY_KEY = 'kc.update.notifiedDay'
const DB_VERSION_LIMIT = 50

function toLatestInfo(row: DbVersionRow): LatestInfo {
  return {
    version: row.version,
    apkUrl: row.apk_url || undefined,
    exeUrl: row.exe_url || undefined,
    iosUrl: row.ios_url || undefined,
  }
}


export async function fetchLatest(): Promise<LatestInfo | null> {
  try {
    const { data: u } = await supabase.auth.getUser()
    if (u?.user) {
      // One channel: every row is a release (human 2026-12-17).
      const { data, error } = await (supabase as any)
        .from('app_versions')
        .select('version, apk_url, exe_url, ios_url, created_at')
        .order('created_at', { ascending: false })
        .limit(DB_VERSION_LIMIT)
      if (!error && Array.isArray(data) && data.length > 0) {
        const latest = selectLatestVersion(data as DbVersionRow[])
        if (latest) return toLatestInfo(latest)
      }
    }
  } catch (err) {
    console.warn('Failed to fetch latest version from Supabase:', err)
  }

  try {
    const r = await fetch(LATEST_URL, { cache: 'no-store' })
    if (!r.ok) return null
    const j = (await r.json()) as Partial<LatestInfo>
    if (typeof j.version === 'string') {
      return {
        version: j.version,
        apkUrl: j.apkUrl,
        exeUrl: j.exeUrl,
        iosUrl: j.iosUrl || 'https://testflight.apple.com',
      }
    }
  } catch {

    // Offline, CORS, preview, and shell cases should not interrupt app use.
  }
  return null
}

async function maybeNotifyOnce(body: string): Promise<void> {
  try {
    if (typeof Notification === 'undefined' || Notification.permission !== 'granted') {
      return
    }
    const today = new Date().toISOString().slice(0, 10)
    if (localStorage.getItem(NOTIFIED_DAY_KEY) === today) return
    localStorage.setItem(NOTIFIED_DAY_KEY, today)
    const reg = await navigator.serviceWorker?.getRegistration?.()
    if (reg?.showNotification) {
      await reg.showNotification('Keep Contact', {
        body,
        tag: 'kc-update',
        icon: '/icons/icon-192.png',
      })
    } else {
      new Notification('Keep Contact', { body, tag: 'kc-update' })
    }
  } catch {
    // Notification failures are non-critical.
  }
}

export function useUpdateStatus(): { latest: LatestInfo | null; outdated: boolean } {
  const [latest, setLatest] = useState<LatestInfo | null>(null)

  const check = useCallback(async () => {
    const l = await fetchLatest()
    if (l) setLatest(l)
  }, [])

  useEffect(() => {
    void check()
    const onVisible = () => {
      if (document.visibilityState === 'visible') void check()
    }
    const onFocus = () => void check()
    const onOnline = () => void check()

    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('focus', onFocus)
    window.addEventListener('online', onOnline)
    const timer = window.setInterval(() => void check(), 30 * 60_000)
    return () => {
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('focus', onFocus)
      window.removeEventListener('online', onOnline)
      window.clearInterval(timer)
    }
  }, [check])

  // Per surface: only an update this install can actually take (see platformOffer.ts).
  const outdated = latest ? hasRealUpdate(currentUpdateSurface(), latest, APP_VERSION, isNewer) : false

  useEffect(() => {
    if (outdated) void maybeNotifyOnce(translate('update.notify'))
  }, [outdated])

  return { latest, outdated }
}
