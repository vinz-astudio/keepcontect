import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { describe, expect, it } from 'vitest'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')

function read(rel: string): string {
  return readFileSync(path.join(root, rel), 'utf8')
}

describe('system notification second-person copy support', () => {
  it('lets Web Push render target-is-recipient notifications as you', () => {
    const sw = read('public/sw.js')

    expect(sw).toContain('target_is_recipient')
    expect(sw).toContain('on_it_you')
    expect(sw).toContain('resolved_you')
  })

  it('lets Android native notifications render target-is-recipient notifications as you', () => {
    const worker = read('android/app/src/main/java/com/keepcontact/app/NotifyWorker.java')

    expect(worker).toContain('target_is_recipient')
    expect(worker).toContain('on_it_you')
    expect(worker).toContain('resolved_you')
  })

  it('marks push/feed payloads when the notification target is the recipient', () => {
    expect(read('supabase/functions/push-dispatch/index.ts')).toContain('target_is_recipient')
    expect(read('supabase/functions/notify-feed/index.ts')).toContain('target_is_recipient')
  })
})

// ADR-0039 rev.1 / ADR-0040 rev.1: the system notification channels render group and
// community copy themselves, so each must read params.miss_kind like the in-app list does.
describe('system notification device-loss copy', () => {
  function swRender(language: string) {
    const context: Record<string, unknown> = {
      self: { addEventListener() {}, navigator: { language } },
    }
    runInNewContext(read('public/sw.js'), context)
    return context.render as (data: { kind: string; body?: string; params?: Record<string, string> }) => string
  }

  it.each([
    ['zh-CN', 'group', 'device_unreachable', '设备与 KC 失去联系'],
    ['zh-CN', 'community', 'device_unreachable', '设备持续失去联系'],
    ['zh-CN', 'group', 'collection_restricted', '检测被关闭'],
    ['en', 'group', 'device_unreachable', "KC lost contact with Ana's device"],
    ['en', 'community', 'collection_restricted', "KC still can't check on Ana"],
  ])('Web Push (%s) says a %s notice for %s is about the device', (language, kind, missKind, expected) => {
    const copy = swRender(language)({ kind, params: { name: 'Ana', miss_kind: missKind } })
    expect(copy).toContain(expected)
    expect(copy).not.toMatch(/异常沉默|长时间失联|silent|unresponsive/i)
  })

  it('Web Push keeps the silence wording when the person was genuinely silent', () => {
    const render = swRender('en')
    expect(render({ kind: 'group', params: { name: 'Ana', miss_kind: 'silent' } }))
      .toBe(render({ kind: 'group', params: { name: 'Ana' } }))
  })

  it('Android native notifications carry the same device-loss templates and choose them by miss_kind', () => {
    const worker = read('android/app/src/main/java/com/keepcontact/app/NotifyWorker.java')
    expect(worker).toContain('optString("miss_kind"')
    for (const key of ['group_device_unreachable', 'community_device_unreachable',
      'group_collection_restricted', 'community_collection_restricted']) {
      expect(worker.split(`d.put("${key}"`).length - 1).toBe(2) // zh and en
    }
  })

  it.each([['zh-CN', '一直没有动静，KC 也联系不上'], ['en', "KC can't reach them"]])(
    'Web Push (%s) uses the lost-contact wording for a passive silent group notice', (language, expected) => {
      const copy = swRender(language)({ kind: 'group',
        params: { name: 'Ana', cause: 'passive_checkin_lost_contact', miss_kind: 'silent' } })
      expect(copy).toContain(expected)
      expect(copy).not.toMatch(/异常沉默|unusually silent/)
    })

  it('Android native notifications carry the passive silent templates and recognise passive alerts', () => {
    const worker = read('android/app/src/main/java/com/keepcontact/app/NotifyWorker.java')
    expect(worker).toContain('"passive_checkin_lost_contact"')
    for (const key of ['group_silent', 'community_silent']) {
      expect(worker.split(`d.put("${key}"`).length - 1).toBe(2)
    }
  })
})

// ADR-0046 (2026-12-16) + additions (2026-12-25): activity and a responder's 暂报平安 never
// resolve; the subject's reminder must say only their own confirmation clears the alert,
// and responders must not be told the alert was resolved.
describe('ADR-0046 hold and 暂报平安 copy on every channel', () => {
  function swRender(language: string) {
    const context: Record<string, unknown> = {
      self: { addEventListener() {}, navigator: { language } },
    }
    runInNewContext(read('public/sw.js'), context)
    return context.render as (data: { kind: string; body?: string; params?: Record<string, string> }) => string
  }

  it.each([
    ['zh-CN', { kind: 'self', params: { reason: 'activity_held' } }, '长按确认'],
    ['zh-CN', { kind: 'self', params: { reason: 'provisional_safe', actor: 'Bo' } }, 'Bo 已暂报你平安'],
    ['zh-CN', { kind: 'activity_held', params: { target: 'Ana' } }, '检测到 Ana 有新活动，告警暂停升级'],
    ['zh-CN', { kind: 'provisional_safe', params: { actor: 'Bo', target: 'Ana' } }, 'Bo 已暂报 Ana 平安，等本人确认'],
    ['en', { kind: 'self', params: { reason: 'provisional_safe', actor: 'Bo' } }, 'Bo reported you safe for now'],
    ['en', { kind: 'provisional_safe', params: { actor: 'Bo', target: 'Ana' } }, 'Waiting for Ana to confirm'],
  ])('Web Push (%s) renders %j', (language, data, expected) => {
    const copy = swRender(language)(data)
    expect(copy).toContain(expected)
    expect(copy).not.toMatch(/告警解除|已自动解除|已确认安全|resolved/i)
  })

  it('Web Push keeps the generic self prompt when no reason is given', () => {
    expect(swRender('zh-CN')({ kind: 'self', params: {} })).toContain('按住“一切安好”3 秒')
  })

  it('Android renders the same keys and reads params.reason for self', () => {
    const worker = read('android/app/src/main/java/com/keepcontact/app/NotifyWorker.java')
    for (const key of ['self_activity_held', 'self_provisional_safe', 'activity_held', 'provisional_safe']) {
      expect(worker.match(new RegExp(`d\\.put\\("${key}"`, 'g'))).toHaveLength(2)
    }
    expect(worker).toContain('optString("reason"')
    expect(worker).toContain('已暂报 {target} 平安，等本人确认。')
  })
})
