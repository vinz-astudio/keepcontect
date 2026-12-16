import { useEffect, useState } from 'react'
import {
  getStrongAlarmStatus,
  openFullScreenIntentSettings,
  openNativeAppSettings,
  requestStrongAlarmAuthorization,
  testStrongAlarm,
  type StrongAlarmStatus,
} from '@/features/passive/native'
import { syncStrongAlarm } from '@/features/alerts/strongAlarm'

/**
 * Strong "是否平安" alarm, Plan B (decisions 2026-12-16): its permissions and
 * the next ring time. iOS: AlarmKit permission. Android: exact alarm and
 * full-screen notifications. Renders nothing outside the native app.
 */
export function StrongAlarmCard({ lang }: { lang: 'zh' | 'en' }) {
  const [status, setStatus] = useState<StrongAlarmStatus | null>(null)
  const [busy, setBusy] = useState(false)
  const zh = lang === 'zh'

  useEffect(() => {
    const refresh = () => { if (document.visibilityState === 'visible') void getStrongAlarmStatus().then(setStatus) }
    refresh()
    // Coming back from Settings shows the new permission state.
    document.addEventListener('visibilitychange', refresh)
    return () => document.removeEventListener('visibilitychange', refresh)
  }, [])

  if (!status || (!status.supported && !status.systemVersion)) return null

  async function run(action: () => Promise<StrongAlarmStatus>) {
    setBusy(true)
    try { setStatus(await action()) } finally { setBusy(false) }
  }

  const time = (ms?: number) => ms
    ? new Date(ms).toLocaleString(zh ? 'zh-CN' : 'en-GB', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
    : null
  const next = status.ringAt && status.ringAt > Date.now() ? time(status.ringAt) : null
  const android = status.exactAlarm !== undefined
  const iosDenied = status.authorization === 'denied'
  const iosAsk = !android && status.supported && status.authorization !== 'authorized' && !iosDenied

  return (
    <div className="pushbar" data-testid="strong-alarm">
      <p className="muted">
        <strong>{zh ? '「是否平安」闹钟' : '“Are you safe?” alarm'}</strong>
        {' · '}
        {!status.supported
          ? (zh ? '这台手机低于 iOS 26，不能用闹钟' : 'needs iOS 26 or later')
          : next
            ? (zh ? `下次：${next}（你一直没有动静才会响）` : `next: ${next} (rings only if you stay quiet)`)
            : (zh ? '现在没有排闹钟' : 'no alarm scheduled now')}
      </p>
      {status.supported && (
        <p className="muted" style={{ fontSize: '0.78rem', margin: '0.2rem 0 0' }}>
          {zh
            ? 'KC 一直没有你的动静时，手机会像闹钟一样响，静音时也响。停止响铃不算报平安：打开 KC，长按「一切安好」才算。'
            : 'If KC sees no sign of you, the phone rings like an alarm clock, also in Silent mode. Stopping it does not check you in: open KC and hold “I am safe”.'}
        </p>
      )}
      {status.supported && (
        <div className="pushbar__btns">
          {iosAsk && (
            <button className="pushbar__btn" disabled={busy} onClick={() => void run(requestStrongAlarmAuthorization)}>
              {zh ? '允许闹钟' : 'Allow alarms'}
            </button>
          )}
          {iosDenied && (
            <button className="pushbar__btn" disabled={busy} onClick={() => void openNativeAppSettings()}>
              {zh ? '去设置打开闹钟' : 'Turn on alarms in Settings'}
            </button>
          )}
          {android && status.exactAlarm === false && (
            <button className="pushbar__btn" disabled={busy} onClick={() => void run(requestStrongAlarmAuthorization)}>
              {zh ? '允许准时闹钟' : 'Allow exact alarms'}
            </button>
          )}
          {android && status.fullScreen === false && (
            <button className="pushbar__btn" disabled={busy} onClick={() => void run(openFullScreenIntentSettings)}>
              {zh ? '开启全屏通知' : 'Allow full-screen notifications'}
            </button>
          )}
          {(status.authorization === 'authorized' || android) && (
            <button className="pushbar__btn" disabled={busy} onClick={() => void run(() => testStrongAlarm(120))}>
              {zh ? '2 分钟后试响' : 'Test in 2 min'}
            </button>
          )}
          <button className="pushbar__btn" disabled={busy} onClick={() => void run(syncStrongAlarm)}>
            {zh ? '刷新' : 'Refresh'}
          </button>
        </div>
      )}
      {android && status.fullScreen === false && (
        <p className="muted" style={{ fontSize: '0.78rem', margin: '0.4rem 0 0' }}>
          {zh
            ? '全屏通知没有打开：锁屏时闹钟只会出现在通知栏，不会点亮整个屏幕。点「开启全屏通知」，打开 Keep Contact 的开关。'
            : 'Full-screen notifications are off: on a locked phone the alarm only appears in the notification shade. Tap “Allow full-screen notifications” and turn Keep Contact on.'}
        </p>
      )}
      {android && status.exactAlarm === false && (
        <p className="muted" style={{ fontSize: '0.78rem', margin: '0.4rem 0 0' }}>
          {zh
            ? '准时闹钟没有打开：闹钟可能晚几分钟响。点「允许准时闹钟」，打开 Keep Contact 的开关。'
            : 'Exact alarms are off: the alarm may ring a few minutes late. Tap “Allow exact alarms” and turn Keep Contact on.'}
        </p>
      )}
      {status.lastSync && (
        <p className="muted" style={{ fontSize: '0.72rem', margin: '0.4rem 0 0', wordBreak: 'break-all' }}>
          {zh ? '上次同步：' : 'Last sync: '}{status.lastSync}
          {status.configured === false ? (zh ? ' · 未连上服务器' : ' · not connected') : ''}
        </p>
      )}
    </div>
  )
}
