import fs from 'node:fs'
import { describe, expect, it } from 'vitest'
import { needsAnswer } from './strongAlarm'

// Human decisions 2026-12-16: the alarm only makes the "是否平安" buffer stronger.
// Closing it (X / 停止响铃) is NOT 一切平安; it brings the person to the
// 「是否平安」 page, where only the long press records 一切平安.
const read = (path: string) => fs.readFileSync(path, 'utf8')

describe('strong alarm: closing is not 一切平安', () => {
  it('the iOS stop and open intents only stop the sound', () => {
    const app = read('ios/App/App/AppDelegate.swift')
    const intents = app.slice(app.indexOf('struct KcAlarmStopIntent'))
    expect(intents).toContain('KcStrongAlarm.stop(alarmID: alarmID)')
    expect(intents).toContain('static var openAppWhenRun: Bool = true')
    expect(app).not.toContain('confirm(alarmID')
    expect(app).not.toContain('KcAlarmSafeIntent')
  })

  it('native code holds a read-only capability and never confirms safety', () => {
    const ios = read('ios-passive-ping/ios/Sources/KcPassivePingPlugin/KcStrongAlarm.swift')
    const android = read('android/app/src/main/java/com/keepcontact/app/StrongAlarm.java')
    const receiver = read('android/app/src/main/java/com/keepcontact/app/StrongAlarmReceiver.java')
    for (const source of [ios, android, receiver]) {
      expect(source).not.toContain('confirm_alarm_checkin')
      expect(source).not.toContain('acknowledge_safe')
      expect(source).not.toContain('manual_checkin')
    }
    expect(ios).toContain('/rest/v1/rpc/strong_alarm_ring_at')
    expect(android).toContain('/rest/v1/rpc/strong_alarm_ring_at')
    const stop = receiver.slice(receiver.indexOf('ACTION_STOP.equals'))
    expect(stop).toContain('StrongAlarm.stopRinging(context)')
    expect(stop).not.toContain('answer(')
  })

  it('the server retires the alarm confirmation path', () => {
    const migration = read('supabase/migrations/20261216101708_strong_alarm_countdown.sql')
    const confirm = migration.slice(migration.indexOf('CREATE OR REPLACE FUNCTION public.confirm_alarm_checkin'))
    expect(confirm).toContain("'reason', 'retired'")
    expect(confirm.slice(0, confirm.indexOf('$$;'))).not.toContain('insert_behavior_ping')
    expect(migration).toContain('GRANT EXECUTE ON FUNCTION public.strong_alarm_ring_at(text) TO anon, authenticated')
    expect(migration).not.toMatch(/GRANT EXECUTE ON FUNCTION private\./)
  })

  it('only the page answers the alarm, after the long press', () => {
    const provider = read('src/features/baseline/LivenessProvider.tsx')
    const confirm = provider.slice(provider.indexOf('confirmSafe: async (pattern) =>'))
    expect(confirm).toContain('void answerStrongAlarm()')
    const overlay = read('src/features/baseline/AlertOverlay.tsx')
    expect(overlay).toContain('const showAsAlert = realAlert || alertHint || alarmAsk')
    expect(overlay).toContain('只停止闹钟不算报平安')
  })
})

describe('notifications have no one-tap 一切平安', () => {
  it('iOS, Android, web push and the dispatcher offer no "一切安好" action', () => {
    const tap = read('ios-passive-ping/ios/Sources/KcPassivePingPlugin/NotificationTap.swift')
    expect(tap).not.toContain('ACTION_SAFE')
    expect(tap).toContain('append(userInfo: info, action: "open")')
    expect(read('android/app/src/main/java/com/keepcontact/app/NotifyWorker.java')).not.toContain('"acknowledge_safe"')
    const sw = read('public/sw.js')
    expect(sw).not.toContain("action: 'safe'")
    expect(sw).toContain('const shouldAckSafe = false')
    expect(read('supabase/functions/push-dispatch/index.ts')).not.toContain("action: 'safe'")
    const migration = read('supabase/migrations/20261216101708_strong_alarm_countdown.sql')
    expect(migration).toContain("_new CONSTANT text := 'KC 想确认您平安。请打开 KC，按住“一切安好”3 秒。'")
    expect(migration).toContain("p.proname IN ('notify_stage', 'notify_stage_before_passive_checkin')")
    // Memory M6: rewritten in place from the live body, never copied from an older file.
    expect(migration).not.toMatch(/CREATE OR REPLACE FUNCTION private\.notify_stage/)
  })
})

describe('needsAnswer', () => {
  it('opens the page while ringing or while a ring is unanswered', () => {
    expect(needsAnswer({ supported: true, authorization: 'authorized', ringing: true })).toBe(true)
    expect(needsAnswer({ supported: true, authorization: 'authorized', askPending: true })).toBe(true)
  })

  it('stays closed with no ring, and on shells without the alarm', () => {
    expect(needsAnswer({ supported: true, authorization: 'authorized', ringing: false, askPending: false })).toBe(false)
    expect(needsAnswer({ supported: false, authorization: 'unsupported', askPending: true })).toBe(false)
    expect(needsAnswer(null)).toBe(false)
  })
})
