import { useEffect, useState } from 'react'
import { Capacitor } from '@capacitor/core'
import {
  cancelAlarmProbe,
  getAlarmProbeStatus,
  requestAlarmProbeAuthorization,
  scheduleAlarmProbe,
  type AlarmProbeStatus,
} from '@/features/passive/native'

/**
 * iOS-only device test for AlarmKit (decision 2026-12-16): does a KC alarm
 * ring through Silent mode and Focus while the phone is locked and KC is
 * force-quit? Test tool only; it does not change how alerts work.
 */
export function AlarmProbe({ lang }: { lang: 'zh' | 'en' }) {
  const [status, setStatus] = useState<AlarmProbeStatus | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const zh = lang === 'zh'

  useEffect(() => {
    const refresh = () => { if (document.visibilityState === 'visible') void getAlarmProbeStatus().then(setStatus) }
    refresh()
    // Coming back after the alarm shows what "我平安" recorded.
    document.addEventListener('visibilitychange', refresh)
    return () => document.removeEventListener('visibilitychange', refresh)
  }, [])

  if (Capacitor.getPlatform() !== 'ios' || !status) return null

  async function run(action: () => Promise<AlarmProbeStatus>) {
    setBusy(true)
    setError(null)
    try { setStatus(await action()) }
    catch (e) { setError(e instanceof Error ? e.message : String(e)) }
    finally { setBusy(false) }
  }

  const pending = status.pendingFireAt && status.pendingFireAt > Date.now()
    ? new Date(status.pendingFireAt).toLocaleTimeString(zh ? 'zh-CN' : 'en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
    : null

  return (
    <div className="pushbar" data-testid="alarm-probe">
      <p className="muted">
        <strong>{zh ? '「是否平安」闹钟测试' : '“Are you safe?” alarm test'}</strong>
        {' · iOS '}{status.systemVersion || '?'}
        {' · '}
        {!status.supported
          ? (zh ? '这台手机低于 iOS 26，不能用闹钟' : 'needs iOS 26 or later')
          : status.authorization === 'authorized' ? (zh ? '已授权' : 'authorized')
          : status.authorization === 'denied' ? (zh ? '已拒绝（去「设置 › Keep Contact」打开闹钟）' : 'denied (turn it on in Settings › Keep Contact)')
          : (zh ? '未授权' : 'not authorized')}
      </p>
      {status.supported && (
        <div className="pushbar__btns">
          {status.authorization !== 'authorized' && status.authorization !== 'denied' && (
            <button className="pushbar__btn" disabled={busy} onClick={() => void run(requestAlarmProbeAuthorization)}>
              {zh ? '允许闹钟' : 'Allow alarms'}
            </button>
          )}
          <button className="pushbar__btn" disabled={busy} onClick={() => void run(() => scheduleAlarmProbe(3))}>
            {zh ? '3 分钟后响' : 'Ring in 3 min'}
          </button>
          <button className="pushbar__btn" disabled={busy} onClick={() => void run(() => scheduleAlarmProbe(10))}>
            {zh ? '10 分钟后响' : 'Ring in 10 min'}
          </button>
          {pending && (
            <button className="pushbar__btn" disabled={busy} onClick={() => void run(cancelAlarmProbe)}>
              {zh ? '取消' : 'Cancel'}
            </button>
          )}
        </div>
      )}
      {pending && (
        <p className="muted" style={{ fontSize: '0.78rem', margin: '0.4rem 0 0' }}>
          {zh
            ? `将在 ${pending} 响。现在：打开静音、打开专注模式、从多任务里划掉 KC、锁屏，然后等它响。响了点「我平安」，不要打开 KC，KC 会记成「一切平安」。`
            : `Rings at ${pending}. Now: turn Silent on, turn a Focus on, swipe KC away, lock the phone, and wait. When it rings, tap “我平安” without opening KC; KC records it as safe.`}
        </p>
      )}
      {status.lastResult && (
        <p className="muted" style={{ fontSize: '0.72rem', margin: '0.4rem 0 0', wordBreak: 'break-all' }}>
          {zh ? '上次「我平安」：' : 'Last “我平安”: '}{status.lastResult}
        </p>
      )}
      {error && <p className="home__error">{error}</p>}
    </div>
  )
}
