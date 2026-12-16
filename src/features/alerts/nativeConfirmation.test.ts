import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const read = (name: string) => readFileSync(new URL(`../../../android/app/src/main/java/com/keepcontact/app/${name}.java`, import.meta.url),'utf8')

describe('native safety confirmation authority', () => {
  it('never turns an unacknowledged local unlock into a confirmed-safe notification', () => {
    expect(read('PassivePingReceiver')).not.toContain('updateNotificationToSafe')
    expect(read('NotifyWorker')).not.toContain('updateNotificationToSafe')
  })
  // Human 2026-12-16: a strong notification only brings the person to the
  // 「是否平安」 page; only the long press there is 一切平安.
  it('has no one-tap safe action; the notification only opens the page', () => {
    const worker = read('NotifyWorker')
    expect(worker).not.toContain('"acknowledge_safe"')
    expect(worker).not.toContain('safeActionTitle')
    expect(worker).not.toContain('点开或轻按即完成确认')
    expect(worker).toContain('按住“一切安好”3 秒')
  })
})
