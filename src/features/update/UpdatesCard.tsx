import { useEffect, useState } from 'react'
import { Capacitor } from '@capacitor/core'
import { getPlatform, isTauri } from '@/lib/platform'
import { APP_VERSION } from '@/lib/version'
import { useI18n } from '@/lib/i18n'
import { launchUpdate } from '@/features/update/launchUpdate'
import { fetchLatest, isNewer } from '@/features/update/versionCheck'
import { desktopHasRealUpdate, desktopOfferedVersion } from '@/features/update/desktopOffer'
import { PrototypeRow } from '@/features/prototype/PrototypeUI'
import './UpdatesCard.css'

interface UpdatesCardProps {
  onVersionTap?: () => void
}

export function UpdatesCard({ onVersionTap }: UpdatesCardProps) {
  const { lang } = useI18n()
  const [updBusy, setUpdBusy] = useState(false)
  const [updStatus, setUpdStatus] = useState<'idle' | 'checking' | 'checked'>('idle')
  const [hasNewUpdate, setHasNewUpdate] = useState(false)
  const [newVersion, setNewVersion] = useState('')
  const [updateUrls, setUpdateUrls] = useState<{ apkUrl?: string; exeUrl?: string; iosUrl?: string }>({})
  const [progress, setProgress] = useState<number | null>(null)


  useEffect(() => {
    let unlisten: (() => void) | null = null
    const setupListener = async () => {
      try {
        const internals = (window as any).__TAURI_INTERNALS__
        if (internals && typeof internals.listen === 'function') {
          unlisten = (await internals.listen('download-progress', (event: any) => {
            const val = typeof event.payload === 'number' ? event.payload : parseInt(event.payload, 10)
            if (!Number.isNaN(val)) setProgress(val)
          })) as () => void
        }
      } catch (err) {
        console.error('Failed to listen to download-progress:', err)
      }
    }
    void setupListener()
    return () => {
      if (unlisten) unlisten()
    }
  }, [])

  const android = (() => {
    if (getPlatform() !== 'android') return null
    return Capacitor.getPlatform() === 'android' ? 'native' : 'web'
  })()

  const ios = (() => {
    if (getPlatform() !== 'ios') return null
    return Capacitor.getPlatform() === 'ios' ? 'native' : 'web'
  })()

  const getDeviceLabel = () => {
    const platform = getPlatform()
    if (isTauri()) return lang === 'zh' ? 'Windows 桌面客户端' : 'Windows Desktop App'
    if (android === 'native') return lang === 'zh' ? 'Android 原生客户端' : 'Android Native App'
    if (ios === 'native') return lang === 'zh' ? 'iOS 原生客户端 (TestFlight)' : 'iOS Native App (TestFlight)'
    if (platform === 'ios') return lang === 'zh' ? 'iOS 网页/快捷指令' : 'iOS Web/Shortcuts'
    if (platform === 'android') return lang === 'zh' ? 'Android 网页版' : 'Android Web PWA'
    return lang === 'zh' ? '网页版' : 'Web Browser'
  }


  async function handleCheckUpdate() {
    setUpdStatus('checking')
    await new Promise((resolve) => setTimeout(resolve, 800))
    try {
      const latest = await fetchLatest()
      if (latest) {
        // On desktop the version string is not what gets installed: the
        // installer URL is. They drifted apart on every Android release, which
        // kept desktop users reinstalling the version they already had. Ask the
        // URL what it will deliver, and offer nothing when it cannot say.
        const outdated = isTauri()
          ? desktopHasRealUpdate(APP_VERSION, latest.exeUrl, isNewer)
          : isNewer(latest.version, APP_VERSION)
        setHasNewUpdate(outdated)
        setNewVersion(
          isTauri()
            ? desktopOfferedVersion(latest.exeUrl) ?? latest.version
            : latest.version,
        )
        setUpdateUrls({ apkUrl: latest.apkUrl, exeUrl: latest.exeUrl, iosUrl: latest.iosUrl })
      } else {
        setHasNewUpdate(false)
        setNewVersion('')
        setUpdateUrls({})
      }
    } catch (err) {
      console.error('Check update failed:', err)
      setHasNewUpdate(false)
      setNewVersion('')
      setUpdateUrls({})
    } finally {
      setUpdStatus('checked')
    }
  }

  async function handleTriggerUpdate() {
    setUpdBusy(true)
    if (isTauri() && updateUrls.exeUrl) setProgress(0)
    try {
      await launchUpdate(updateUrls)
    } finally {
      setUpdBusy(false)
      setProgress(null)
    }
  }

  const versionLabel = lang === 'zh' ? '版本' : 'Version'
  return (
    <div className="updates-card">
      {/* 用 PrototypeRow,不自己排一套列。语言、外观两行的图标列宽、文字起点、
          控件右边界都由它决定;版本行自己画一套,结果就是差了 16px 对不齐。 */}
      <PrototypeRow
        icon="system_update"
        title={
          <span className="updates-card__title-line">
            {onVersionTap ? (
              <button type="button" className="updates-card__label--tap" onClick={onVersionTap}>
                {versionLabel}
              </button>
            ) : (
              <span className="updates-card__label">{versionLabel}</span>
            )}
            <span className="updates-card__version">
              {APP_VERSION}
              {hasNewUpdate && updStatus === 'checked' && (
                <span className="updates-card__next"> → {newVersion}</span>
              )}
            </span>
            <span className="updates-card__device-name">({getDeviceLabel()})</span>
          </span>
        }
        trailing={
          progress !== null ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', minWidth: '120px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.75rem', opacity: 0.85 }}>
                <span>
                  {progress >= 100
                    ? (lang === 'zh' ? '准备安装...' : 'Installing...')
                    : (lang === 'zh' ? '下载中...' : 'Downloading...')}
                </span>
                <span>{progress}%</span>
              </div>
              <div style={{ width: '100%', height: '5px', backgroundColor: 'var(--line)', borderRadius: '3px', overflow: 'hidden' }}>
                <div style={{ width: `${progress}%`, height: '100%', backgroundColor: 'var(--accent)', transition: 'width 0.1s ease-out' }} />
              </div>
            </div>
          ) : updStatus === 'checking' ? (
            <button className="share" style={{ padding: '5px 14px', fontSize: '0.8rem', opacity: 0.6 }} disabled>
              {lang === 'zh' ? '检查中...' : 'Checking...'}
            </button>
          ) : updStatus === 'checked' && !hasNewUpdate ? (
            <button
              className="share"
              style={{ padding: '5px 14px', fontSize: '0.8rem', opacity: 0.4, cursor: 'default', pointerEvents: 'none' }}
              disabled
            >
              {lang === 'zh' ? '已是最新版本' : 'Up to date'}
            </button>
          ) : updStatus === 'checked' && hasNewUpdate ? (
            <button
              className="share"
              style={{ padding: '5px 14px', fontSize: '0.8rem', background: 'var(--accent)', color: '#15130e', fontWeight: 700, border: 'none' }}
              disabled={updBusy}
              onClick={() => void handleTriggerUpdate()}
            >
              {updBusy
                ? (lang === 'zh' ? '处理中...' : 'Processing...')
                : (ios === 'native'
                  ? (lang === 'zh' ? '前往 TestFlight' : 'Open TestFlight')
                  : isTauri()
                    ? (lang === 'zh' ? '立即更新' : 'Update')
                    : (lang === 'zh' ? '下载更新' : 'Download'))}
            </button>

          ) : (
            <button
              className="share"
              style={{ padding: '5px 14px', fontSize: '0.8rem' }}
              onClick={() => void handleCheckUpdate()}
            >
              {lang === 'zh' ? '检查更新' : 'Check'}
            </button>
          )
        }
      />

    </div>
  )
}
