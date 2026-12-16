import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core'
import type { NotificationAction } from '@/features/alerts/notificationActions'
import { SUPABASE_ANON_KEY, SUPABASE_URL } from '@/lib/config'
import { isSensorEnabled } from '@/features/signals/sensors'
import { getClientId } from '@/lib/clientReport'
import { APP_VERSION } from '@/lib/version'
import { supabase } from '@/lib/supabase'
import { isTauri } from '@/lib/platform'
import { bindPassiveCollector, revokePassiveCollector } from './evidenceContract'
import { clearTauriPassiveEvidence } from './shadowCoverage'
import { getHeartbeatToken } from './api'
import { parseTimeSensitiveSetting, type TimeSensitiveSetting } from './timeSensitiveNotice'

const NATIVE_BINDING_ID_KEY = 'kc.passiveEvidence.bindingId'
const NATIVE_BINDING_OWNER_KEY = 'kc.passiveEvidence.ownerId'

export interface HealthWakeStatus {
  /** Device has HealthKit at all (an iPad does not). */
  supported: boolean
  /** The authorization sheet has been shown once on this install. */
  asked: boolean
  /** An observer query is registered right now. */
  observing: boolean
  /** New shells report the actual registration/query results, never inferred authorization. */
  backgroundDeliveryEnabled?: boolean | null
  lastQuerySucceeded?: boolean | null
  lastQueryAt?: number | null
  lastPositiveAt?: number | null
  lastBackgroundWakeAt?: number | null
}

export interface GuardStatus {
  enabled: boolean
  connectedAt: number
  lastEventAt: number
  lastPingAt: number
  usageGranted?: boolean
  activityGranted?: boolean
  /** Native evidence credential accepted by the collector. */
  evidenceConfigured?: boolean
  /** iOS only, and absent on shells built before the HealthKit wake. */
  health?: HealthWakeStatus
}

interface PassivePingPlugin {
  configurePushNotifications(options: NativePushOptions): Promise<{generation: string | number}>
  clearPushNotifications(): Promise<void>
  getPendingNotificationActions(): Promise<{actions: NotificationAction[]}>
  completeNotificationAction(options: {eventId: string; generation: string | number}): Promise<void>
  addListener(event: 'notificationActionPending', listener: () => void): Promise<PluginListenerHandle>
  configure(options: {
    supabaseUrl: string
    token: string
    allowCharging?: boolean
    allowUsageStats?: boolean
    allowActivityRecognition?: boolean
    clientId: string
    appVersion: string
    collectorContract: 'android-passive-v1' | 'ios-passive-v1'
    bindingId?: string
    evidenceCredential?: string
    evidenceCollectorContract?: 'android-passive-evidence-v1' | 'ios-passive-evidence-v1'
  }): Promise<{ evidenceConfigured?: boolean } | void>
  clear(): Promise<void>
  pingApp(): Promise<void>
  openAccessibilitySettings(): Promise<void>
  openAutostartSettings(): Promise<void>
  requestNotificationPermission(): Promise<void>
  getNotificationPermissionStatus(): Promise<{ granted: boolean; canRequest: boolean; timeSensitive?: string }>
  getCollectionPermissionStatus(): Promise<{ motion: string; backgroundRefresh: string }>
  openNotificationSettings(): Promise<void>
  /** Opens this app's general OS settings page (iOS guard/privacy fallback). */
  openAppSettings?(): Promise<void>
  getFcmToken(): Promise<{ token: string }>
  consumeLaunchNotificationKind(): Promise<{ kind: string; ackSafe?: boolean }>
  isAccessibilityEnabled(): Promise<{ enabled: boolean }>
  getGuardStatus(): Promise<GuardStatus>

  // UsageStats & Activity Recognition API bridges
  isUsageStatsEnabled(): Promise<{ enabled: boolean }>
  openUsageStatsSettings(): Promise<void>
  isActivityRecognitionEnabled(): Promise<{ enabled: boolean }>
  requestActivityRecognitionPermission(): Promise<void>

  // Android only: lets the guard sleep instead of staying resident.
  isBatteryExempt(): Promise<{ exempt: boolean }>
  requestBatteryExemption(): Promise<{ exempt: boolean }>
  getGuardMode(): Promise<{ mode: string; demotionPending: boolean }>
  resolveGuardDemotion(options: { accepted: boolean }): Promise<{ mode: string }>

  // iOS only: HealthKit as a wake source (KC-IOS-HEALTHWAKE-SPIKE-001).
  enableHealthWake(): Promise<{ granted: boolean }>

  // Strong "是否平安" alarm, Plan B (decisions 2026-12-16). iOS AlarmKit, Android alarm clock.
  getStrongAlarmStatus(): Promise<StrongAlarmStatus>
  requestStrongAlarmAuthorization(): Promise<StrongAlarmStatus>
  configureStrongAlarm(options: { secret: string; supabaseUrl: string; anonKey: string }): Promise<StrongAlarmStatus>
  refreshStrongAlarm(): Promise<StrongAlarmStatus>
  answerStrongAlarm(): Promise<StrongAlarmStatus>
  testStrongAlarm(options: { seconds: number }): Promise<StrongAlarmStatus>
  clearStrongAlarm(): Promise<StrongAlarmStatus>
  /** Android only. */
  openFullScreenIntentSettings?(): Promise<StrongAlarmStatus>

  // Android only: hand a URL to the user's real browser, in its own task.
  openExternalUrl(options: { url: string }): Promise<void>
}

const PassivePing = registerPlugin<PassivePingPlugin>('PassivePing')

/**
 * Strong "是否平安" alarm. `authorization`: iOS notDetermined | denied | authorized |
 * unsupported | unknown; Android authorized (exact) | inexact.
 */
export interface StrongAlarmStatus {
  supported: boolean
  authorization: string
  systemVersion?: string
  /** Native code holds the read-only capability and can follow the server. */
  configured?: boolean
  /** Epoch ms of the scheduled alarm, if one is scheduled. */
  ringAt?: number
  /** Epoch ms of the last ring time that has passed. */
  lastRingAt?: number
  /** Ringing right now. */
  ringing?: boolean
  /** A ring is not answered yet: the 「是否平安」 page must open. */
  askPending?: boolean
  /** Android: exact alarm granted ("Alarms & reminders"). */
  exactAlarm?: boolean
  /** Android: full-screen notifications allowed. */
  fullScreen?: boolean
  notificationsEnabled?: boolean
  /** Last server sync: time and result, for diagnosis. */
  lastSync?: string
}

const strongAlarmUnavailable: StrongAlarmStatus = { supported: false, authorization: 'unsupported' }
export const onNativeApp = () => { const platform = Capacitor.getPlatform(); return platform === 'ios' || platform === 'android' }
/** Old shells lack these methods: every call resolves, never rejects. */
const strongAlarmCall = (call: () => Promise<StrongAlarmStatus>): Promise<StrongAlarmStatus> => {
  try { return onNativeApp() ? call().catch(() => strongAlarmUnavailable) : Promise.resolve(strongAlarmUnavailable) }
  catch { return Promise.resolve(strongAlarmUnavailable) }
}

export const getStrongAlarmStatus = () => strongAlarmCall(() => PassivePing.getStrongAlarmStatus())
export const requestStrongAlarmAuthorization = () => strongAlarmCall(() => PassivePing.requestStrongAlarmAuthorization())
export const configureStrongAlarm = (secret: string) =>
  strongAlarmCall(() => PassivePing.configureStrongAlarm({ secret, supabaseUrl: SUPABASE_URL, anonKey: SUPABASE_ANON_KEY }))
export const refreshStrongAlarm = () => strongAlarmCall(() => PassivePing.refreshStrongAlarm())
export const answerStrongAlarm = () => strongAlarmCall(() => PassivePing.answerStrongAlarm())
export const testStrongAlarm = (seconds: number) => strongAlarmCall(() => PassivePing.testStrongAlarm({ seconds }))
export const clearStrongAlarm = () => strongAlarmCall(() => PassivePing.clearStrongAlarm())
export const openFullScreenIntentSettings = () =>
  strongAlarmCall(() => PassivePing.openFullScreenIntentSettings?.() ?? Promise.resolve(strongAlarmUnavailable))

export interface NativePushOptions {
  recipientUserId: string
  pushBindingId: string
  revokeSecret: string
  supabaseUrl: string
  anonKey: string
  token?: string
  legacyToken?: string
}
export const configureNativePushNotifications = (options: NativePushOptions) => PassivePing.configurePushNotifications(options)
export const clearNativePushNotifications = () => PassivePing.clearPushNotifications()
export const getPendingNativeNotificationActions = async () => (await PassivePing.getPendingNotificationActions()).actions ?? []
export const completeNativeNotificationAction = (action: NotificationAction) => PassivePing.completeNotificationAction({eventId: action.eventId, generation: action.generation})
export const onNativeNotificationAction = (listener: () => void) => PassivePing.addListener('notificationActionPending', listener)

/**
 * Opens a URL in the browser the user actually uses, not in an in-app tab.
 *
 * Only meaningful on Android, where a Custom Tab download has no trusted owner
 * and so offers no way to install what it just fetched.
 */
export async function openInExternalBrowser(url: string): Promise<void> {
  await PassivePing.openExternalUrl({ url })
}

let nativeConfigurationEpoch = 0

export async function configureNativePassivePing(
  token: string | null,
  options: { strict?: boolean; emitAppPing?: boolean; expectedOwnerId?: string } = {},
): Promise<void> {
  const epoch = ++nativeConfigurationEpoch
  const stale = Symbol('stale native configuration')
  const ensureCurrent = () => { if (epoch !== nativeConfigurationEpoch) throw stale }
  const checked = async <T,>(pending: Promise<T>): Promise<T> => { const value=await pending; ensureCurrent(); return value }
  if (isTauri()) { if (!token) await clearTauriPassiveEvidence(); return }
  const platform=Capacitor.getPlatform()
  if (platform !== 'android' && platform !== 'ios') return
  try {
    if (!token || (platform === 'ios' && !isSensorEnabled('app_activity'))) {
      const bindingId=safeStorageGet(NATIVE_BINDING_ID_KEY)
      clearStoredNativeBinding()
      // Signed out: no alarm and no alarm capability stay on the device.
      if (!token) void clearStrongAlarm()
      await checked(PassivePing.clear())
      if (bindingId) void revokePassiveCollector(bindingId).catch(()=>{})
      return
    }
    const {data:userData,error}=await checked(supabase.auth.getUser())
    if(error) throw error
    const userId=userData.user?.id
    if (!userId || (options.expectedOwnerId && options.expectedOwnerId !== userId)) return
    const clientId=getClientId()
    let bindingId=safeStorageGet(NATIVE_BINDING_ID_KEY)
    let evidenceCredential:string|undefined
    const storedOwner=safeStorageGet(NATIVE_BINDING_OWNER_KEY)
    if (storedOwner && storedOwner !== userId) {
      clearStoredNativeBinding();bindingId=null
      await checked(PassivePing.clear())
    }
    if (!bindingId) {
      try {
        const binding=await checked(bindPassiveCollector(clientId,platform === 'ios'?'ios_native':'android_native',APP_VERSION))
        bindingId=binding.bindingId;evidenceCredential=binding.credential
        safeStorageSet(NATIVE_BINDING_ID_KEY,bindingId);safeStorageSet(NATIVE_BINDING_OWNER_KEY,userId)
      } catch(cause) {ensureCurrent(); if(options.strict) throw cause}
    }
    ensureCurrent()
    const configureOptions={
      supabaseUrl:SUPABASE_URL,token,clientId,appVersion:APP_VERSION,
      ...(platform === 'android'?{allowCharging:isSensorEnabled('phone_charger'),allowUsageStats:isSensorEnabled('app_activity'),allowActivityRecognition:isSensorEnabled('motion')}:{}),
      collectorContract:platform === 'ios'?'ios-passive-v1' as const:'android-passive-v1' as const,
      ...(bindingId?{bindingId,evidenceCollectorContract:platform === 'ios'?'ios-passive-evidence-v1' as const:'android-passive-evidence-v1' as const}:{}),
      ...(evidenceCredential?{evidenceCredential}:{}),
    }
    const configured=await checked(PassivePing.configure(configureOptions))
    if(bindingId && !evidenceCredential && configured && configured.evidenceConfigured === false){
      await checked(revokePassiveCollector(bindingId).catch(()=>false))
      clearStoredNativeBinding()
      const replacement=await checked(bindPassiveCollector(clientId,platform === 'ios'?'ios_native':'android_native',APP_VERSION))
      safeStorageSet(NATIVE_BINDING_ID_KEY,replacement.bindingId);safeStorageSet(NATIVE_BINDING_OWNER_KEY,userId)
      await checked(PassivePing.configure({...configureOptions,bindingId:replacement.bindingId,evidenceCredential:replacement.credential}))
    }
    ensureCurrent()
    if(options.emitAppPing !== false) await checked(PassivePing.pingApp())
  } catch(cause) {
    if(cause !== stale && options.strict) throw cause
  }
}

/** Explicit settings changes must reach the bridge or report failure. */
export async function syncNativeSensorPreferences(): Promise<void> {
  const platform = Capacitor.getPlatform()
  if (platform !== 'android' && platform !== 'ios') return
  if (platform === 'ios' && !isSensorEnabled('app_activity')) {
    // Stopping collection must work without fetching credentials over the network.
    await configureNativePassivePing(null, { strict: true, emitAppPing: false })
    return
  }
  const epoch = nativeConfigurationEpoch
  const token = await getHeartbeatToken()
  if (epoch !== nativeConfigurationEpoch) return
  if (!token) throw new Error('无法同步设备采集设置，请登录后重试。 / Sign in to sync collection settings.')
  await configureNativePassivePing(token, { strict: true, emitAppPing: false })
}

/**
 * Re-applies native passive collection after the server-side Routine contract
 * changes. A boot-time legacy binding can legitimately fail before that
 * contract exists; leaving it untouched until a process restart strands the
 * current TestFlight session without evidence collection.
 */
export async function refreshNativePassivePing(): Promise<void> {
  try {
    const epoch = nativeConfigurationEpoch
    const token = await getHeartbeatToken()
    if (epoch !== nativeConfigurationEpoch) return
    if (token) await configureNativePassivePing(token)
  } catch {
    // The saved Routine contract remains valid. Boot retries on a later
    // process start if token retrieval is temporarily unavailable.
  }
}

function safeStorageGet(key: string): string | null {
  try {
    return globalThis.localStorage?.getItem(key) ?? null
  } catch {
    return null
  }
}

function safeStorageSet(key: string, value: string): void {
  try {
    globalThis.localStorage?.setItem(key, value)
  } catch {
    /* native secure state remains authoritative */
  }
}

function clearStoredNativeBinding(): void {
  try {
    globalThis.localStorage?.removeItem(NATIVE_BINDING_ID_KEY)
    globalThis.localStorage?.removeItem(NATIVE_BINDING_OWNER_KEY)
  } catch {
    /* native clear still erases the credential and queue */
  }
}

/**
 * Shows the Health authorization sheet once and registers the HealthKit wake.
 *
 * Never throws: a shell built before this method exists rejects the call, and a
 * user who refuses is a normal outcome. Either way KC carries on with the
 * evidence sources it already has, so this must not be able to break sign-in.
 */
export async function enableHealthWake(): Promise<boolean> {
  if (Capacitor.getPlatform() !== 'ios') return false
  try {
    const res = await PassivePing.enableHealthWake()
    return !!res?.granted
  } catch {
    return false
  }
}

// —— 电池优化白名单(Android) ——
//
// 这一条决定了守护能不能"睡着而不是常驻"。拿到豁免,15 分钟的回看在 Doze 下
// 照常运行,通知栏干干净净;拿不到,系统可能把唤醒推迟几个小时,KC 只好退回
// 常驻前台服务——那条划不掉的通知就是这么来的。

export async function isBatteryExempt(): Promise<boolean> {
  if (Capacitor.getPlatform() !== 'android') return true
  try {
    const res = await PassivePing.isBatteryExempt()
    return !!res?.exempt
  } catch {
    // 旧壳没有这个方法:当作没拿到,让守护走保守路径
    return false
  }
}

/**
 * 弹出系统原生的「允许后台一直运行」对话框。
 *
 * 必须先给用户看过解释再调用——一个没有上下文、要求永久后台运行的系统弹窗,
 * 多数人会直接拒绝。用户是在这个 Promise 返回**之后**才作答的,所以返回值只
 * 代表调用前的状态,真实结果要在页面恢复时重新读一次。
 */
export async function requestBatteryExemption(): Promise<boolean> {
  if (Capacitor.getPlatform() !== 'android') return true
  try {
    const res = await PassivePing.requestBatteryExemption()
    return !!res?.exempt
  } catch {
    return false
  }
}

export interface GuardMode {
  /** 'silent' = 后台无痕;'persistent' = 通知栏常驻(仅冻结 KC 的设备才需要) */
  mode: 'silent' | 'persistent'
  /** KC 判定这台设备在冻结自己,正等着问用户要不要转为可见守护 */
  demotionPending: boolean
}

export async function getGuardMode(): Promise<GuardMode | null> {
  if (Capacitor.getPlatform() !== 'android') return null
  try {
    const res = await PassivePing.getGuardMode()
    return {
      mode: res?.mode === 'persistent' ? 'persistent' : 'silent',
      demotionPending: !!res?.demotionPending,
    }
  } catch {
    // 旧壳没有这个方法:当作静默且无待决请求
    return null
  }
}

/** 用户对"转为可见守护"的答复。拒绝也是答复,问题就此清除,不再追问。 */
export async function resolveGuardDemotion(accepted: boolean): Promise<void> {
  if (Capacitor.getPlatform() !== 'android') return
  try {
    await PassivePing.resolveGuardDemotion({ accepted })
  } catch {
    /* 旧壳:忽略 */
  }
}

// —— UsageStats Helpers ——

export async function isUsageStatsEnabled(): Promise<boolean> {
  if (Capacitor.getPlatform() !== 'android') return false
  try {
    const res = await PassivePing.isUsageStatsEnabled()
    return !!res?.enabled
  } catch {
    return false
  }
}

export async function openUsageStatsSettings(): Promise<void> {
  if (Capacitor.getPlatform() !== 'android') return
  const isZh = (navigator.language || '').startsWith('zh')
  const message = isZh
    ? '【使用情况访问权限 - 显著披露】\n\nKeep Contact 需要使用情况访问权限，在后台收集并上传您最后使用手机的时间戳到 Keep Contact 后端，用于检测不活跃。\n\n不会收集应用内容。'
    : '【Usage Access Permission - Prominent Disclosure】\n\nKeep Contact requires Usage Access permission to collect and upload your last phone-use timestamp to the Keep Contact backend in the background to detect inactivity.\n\nApp content is not collected.'
  
  if (window.confirm(message)) {
    try {
      await PassivePing.openUsageStatsSettings()
    } catch {
      /* ignore */
    }
  }
}

// —— Activity Recognition Helpers ——

export async function isActivityRecognitionEnabled(): Promise<boolean> {
  if (Capacitor.getPlatform() !== 'android') return false
  try {
    const res = await PassivePing.isActivityRecognitionEnabled()
    return !!res?.enabled
  } catch {
    return false
  }
}

export async function requestActivityRecognitionPermission(): Promise<void> {
  if (Capacitor.getPlatform() !== 'android') return
  const isZh = (navigator.language || '').startsWith('zh')
  const message = isZh
    ? '【身体运动识别权限 - 显著披露】\n\nKeep Contact 需要身体运动识别权限，仅用于在您携手机行走或运动时通过硬件底层判定日常活跃，无需频繁点亮屏幕。\n\n我们承诺：绝不上传或追踪您的精确地理位置，运动状态仅用于本地与服务端的安全判定。'
    : '【Physical Activity Recognition - Prominent Disclosure】\n\nKeep Contact requires Physical Activity recognition permission to detect active status while walking or moving using low-power hardware, without turning on the screen.\n\nWe promise: We NEVER track or upload your location data.'
  
  if (window.confirm(message)) {
    try {
      await PassivePing.requestActivityRecognitionPermission()
    } catch {
      /* ignore */
    }
  }
}

// —— Autostart & Notifications Helpers ——

export async function openAutostartSettings(): Promise<void> {
  if (Capacitor.getPlatform() !== 'android') return
  try {
    await PassivePing.openAutostartSettings()
  } catch {
    /* ignore */
  }
}

// Both platforms register through the same Firebase project, so an iOS device
// lands in `push_tokens` exactly like an Android one and push-dispatch needs no
// iOS branch. This is what gives an iOS user a chance to clear a `self` alert
// before it escalates to their group.
function isNativePushPlatform(): boolean {
  const platform = Capacitor.getPlatform()
  return platform === 'android' || platform === 'ios'
}

export async function requestNativeNotificationPermission(): Promise<void> {
  if (!isNativePushPlatform()) return
  try {
    await PassivePing.requestNotificationPermission()
  } catch {
    /* ignore */
  }
}

/**
 * Reads notification authorization from the operating system.
 *
 * An FCM token proves registration with Firebase, not that the user currently
 * allows notifications. Old shells do not expose this method, so failure is
 * deliberately returned as `false`: onboarding may ask the user to repair the
 * setting, but must never claim it verified.
 */
export interface NativeNotificationPermissionStatus {
  granted: boolean
  canRequest: boolean
}

export async function getNativeNotificationPermissionStatus(): Promise<NativeNotificationPermissionStatus> {
  if (!isNativePushPlatform()) return { granted: false, canRequest: false }
  try {
    const res = await PassivePing.getNotificationPermissionStatus()
    return { granted: !!res?.granted, canRequest: !!res?.canRequest }
  } catch {
    return { granted: false, canRequest: false }
  }
}

/** Opens this app's OS notification page after the one-time prompt is spent. */
export async function openNativeNotificationSettings(): Promise<void> {
  if (!isNativePushPlatform()) return
  try {
    await PassivePing.openNotificationSettings()
  } catch {
    /* Old shell: the surrounding setup remains honestly unverified. */
  }
}

/**
 * A native install with no token has no wake channel at all: push-dispatch can
 * only fall back to the 15-minute WorkManager poll, which Doze defers on a
 * locked idle phone. A silent `catch` hid exactly that for 26 days after the
 * Android plugin lost `getFcmToken`, so the two failure modes are now told
 * apart and both are logged loudly.
 */
export async function getNativeFcmToken(): Promise<string | null> {
  if (!isNativePushPlatform()) return null
  try {
    const res = await PassivePing.getFcmToken()
    const token = res?.token && res.token.length > 10 ? res.token : null
    if (!token) {
      // Bridge answered, device has no token: no Google services, or Firebase
      // has not finished registering yet. Heals on a later launch.
      console.warn('[push] native FCM token unavailable on this device')
    }
    return token
  } catch (e) {
    // The bridge itself failed — the method is missing from this build, or the
    // plugin is not loaded. This is a broken build, not a device limitation.
    console.error('[push] native FCM bridge call failed; this build cannot receive push', e)
    return null
  }
}

/**
 * Which notification kind opened the app, read once and cleared.
 *
 * The PWA gets this from the `?notifKind=` query the service worker adds when a
 * web notification is tapped. A tapped system notification hands the native
 * shell no such signal, so without this the app opened on the home screen and
 * only swapped to the unlock prompt once the network confirmed an open alert —
 * home screen, sync, flicker, prompt. Returns '' when the app was opened some
 * other way, and on platforms with no native shell.
 */
export interface LaunchNotificationDetails {
  kind: string
  ackSafe: boolean
}

export async function consumeLaunchNotificationDetails(): Promise<LaunchNotificationDetails> {
  const platform = Capacitor.getPlatform()
  if (platform !== 'android' && platform !== 'ios') return { kind: '', ackSafe: false }
  try {
    const res = await PassivePing.consumeLaunchNotificationKind()
    return {
      kind: res?.kind ?? '',
      ackSafe: !!res?.ackSafe,
    }
  } catch {
    return { kind: '', ackSafe: false }
  }
}

export async function consumeLaunchNotificationKind(): Promise<string> {
  const details = await consumeLaunchNotificationDetails()
  return details.kind
}

export async function getGuardStatus(): Promise<GuardStatus | null> {
  const platform = Capacitor.getPlatform()
  if (platform !== 'android' && platform !== 'ios') return null
  try {
    const status = await PassivePing.getGuardStatus()
    // Older native shells do not expose evidenceConfigured. Treat that as
    // unverified so the UI cannot call a heartbeat-only install ready.
    return { ...status, evidenceConfigured: status.evidenceConfigured === true }
  } catch {
    return null
  }
}

/**
 * Opens the app's general settings page when a platform has no narrower
 * permission sheet (notably iOS' background guard). Older shells do not expose
 * the bridge method, so the web URL is a best-effort fallback.
 */
export async function openNativeAppSettings(): Promise<void> {
  if (!isNativePushPlatform()) return
  try {
    if (typeof PassivePing.openAppSettings === 'function') {
      await PassivePing.openAppSettings()
      return
    }
  } catch {
    // Fall through to the URL fallback below.
  }
  try {
    if (Capacitor.getPlatform() === 'ios') window.open('app-settings:', '_system')
  } catch {
    /* Old shell or browser: the permission row remains honestly actionable. */
  }
}

export type NativePermissionState = 'granted' | 'denied' | 'unavailable' | 'prompt' | 'restricted'

/** Permission-center reads preserve uncertainty instead of turning bridge errors into denials. */
export async function getNativePermissionState(
  id: 'notifications' | 'battery' | 'usage' | 'motion' | 'background-refresh',
): Promise<NativePermissionState> {
  const platform = Capacitor.getPlatform()
  const fromBoolean = (value: unknown): NativePermissionState =>
    value === true ? 'granted' : value === false ? 'denied' : 'unavailable'
  try {
    if (id === 'notifications' && isNativePushPlatform()) {
      const value = await PassivePing.getNotificationPermissionStatus()
      return value?.canRequest && !value.granted ? 'prompt' : fromBoolean(value?.granted)
    }
    if (platform === 'android') {
      if (id === 'battery') return fromBoolean((await PassivePing.isBatteryExempt())?.exempt)
      if (id === 'usage') return fromBoolean((await PassivePing.isUsageStatsEnabled())?.enabled)
      if (id === 'motion') return fromBoolean((await PassivePing.isActivityRecognitionEnabled())?.enabled)
    }
    if (platform === 'ios' && (id === 'motion' || id === 'background-refresh')) {
      const status = await PassivePing.getCollectionPermissionStatus()
      const value = id === 'motion' ? status?.motion : status?.backgroundRefresh
      return value === 'granted' || value === 'denied' || value === 'prompt' || value === 'restricted' ? value : 'unavailable'
    }
  } catch { /* Old shells and failed reads remain unverified. */ }
  return 'unavailable'
}

/**
 * iOS Time Sensitive setting for KC's notifications ("enabled" / "disabled" /
 * "unsupported"). Old shells do not report it, which reads as "unknown" — never
 * as "enabled". Other platforms have no such setting.
 */
export async function getNativeTimeSensitiveSetting(): Promise<TimeSensitiveSetting> {
  if (Capacitor.getPlatform() !== 'ios') return 'unsupported'
  try {
    return parseTimeSensitiveSetting((await PassivePing.getNotificationPermissionStatus())?.timeSensitive)
  } catch {
    return 'unknown'
  }
}

// —— Legacy Compatibility Helpers (No-ops) ——

export async function openAccessibilitySettings(): Promise<void> {
  // Legacy Accessibility settings: now a no-op
}

export async function isAccessibilityEnabled(): Promise<boolean> {
  return false
}
