import { supabase } from '@/lib/supabase'
import {
  configureStrongAlarm,
  getStrongAlarmStatus,
  onNativeApp,
  refreshStrongAlarm,
  type StrongAlarmStatus,
} from '@/features/passive/native'

/**
 * Strong "是否平安" alarm, Plan B (human decisions 2026-12-16).
 *
 * Countdown design: native code keeps one alarm at the server's next "是否平安"
 * buffer (public.strong_alarm_ring_at) and moves it whenever KC runs. This module
 * gives native code its read-only capability once per account and asks it to
 * follow the server when the app is in front.
 *
 * The alarm never records 一切平安. Its only job is to bring the person to the
 * 「是否平安」 page, where the long press does.
 */

const SECRET_KEY = 'kc.strongAlarm.secret'
const OWNER_KEY = 'kc.strongAlarm.owner'

function storageGet(key: string): string | null {
  try { return localStorage.getItem(key) } catch { return null }
}
function storageSet(key: string, value: string | null) {
  try { if (value === null) localStorage.removeItem(key); else localStorage.setItem(key, value) } catch { /* private mode */ }
}

function newSecret(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

export type ArmResult = 'armed' | 'not_native' | 'server_not_ready'

/**
 * Gives native code the capability for `ownerId` and lets it schedule. Safe to
 * call on every start: the server call is idempotent. A server without migration
 * 20261216130000 answers with an error; then nothing is scheduled.
 */
export async function armStrongAlarm(ownerId: string): Promise<ArmResult> {
  if (!onNativeApp()) return 'not_native'
  let secret = storageGet(SECRET_KEY)
  const previousOwner = storageGet(OWNER_KEY)
  if (secret && previousOwner && previousOwner !== ownerId) {
    // Another account used this install: retire its capability first.
    await supabase.rpc('disarm_strong_alarm' as never, { _secret: secret } as never)
    secret = null
  }
  if (!secret) secret = newSecret()
  const { error } = await supabase.rpc('arm_strong_alarm' as never, { _secret: secret } as never)
  if (error) return 'server_not_ready'
  storageSet(SECRET_KEY, secret)
  storageSet(OWNER_KEY, ownerId)
  await configureStrongAlarm(secret)
  return 'armed'
}

/** The app is in front: follow the server now, then report. */
export async function syncStrongAlarm(): Promise<StrongAlarmStatus> {
  if (!onNativeApp()) return getStrongAlarmStatus()
  return refreshStrongAlarm()
}

/** Whether a ring is waiting for its answer on the 「是否平安」 page. */
export function needsAnswer(status: StrongAlarmStatus | null | undefined): boolean {
  return !!status?.supported && (status.ringing === true || status.askPending === true)
}
