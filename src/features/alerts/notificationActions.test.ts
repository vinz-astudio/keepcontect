import { describe, expect, it, vi } from 'vitest'
import { createNotificationActionDrainer, type NotificationAction } from './notificationActions'
const action: NotificationAction = { contractVersion: 2, eventId:'old:safe',notificationId:'old',alertId:'alert-old',recipientUserId:'owner',kind:'self',action:'acknowledge_safe',generation:3 }
function setup(actions: NotificationAction[]=[action]) {
  const deps = { owner:'owner',generation:3,isCurrent:()=>true,list:vi.fn(async()=>actions),complete:vi.fn(async()=>{}),acknowledge:vi.fn(async()=>{}),open:vi.fn(),confirmed:vi.fn(async()=>{}),failed:vi.fn() }
  return { deps, drain:createNotificationActionDrainer(deps) }
}
// Human 2026-12-16: a notification only brings the person to the 「是否平安」 page;
// only the long press there is 一切平安. A queued "acknowledge_safe" from an older
// shell is navigation, never an acknowledgement.
describe('native notification action drain',()=>{
  it('opens the page for a queued one-tap safe action and never acknowledges',async()=>{
    const {deps,drain}=setup(); await drain()
    expect(deps.open).toHaveBeenCalledWith('self','alert-old')
    expect(deps.acknowledge).not.toHaveBeenCalled()
    expect(deps.confirmed).not.toHaveBeenCalled()
    expect(deps.complete).toHaveBeenCalledWith(action)
  })
  it('retains an action whose completion failed, for resume/online retry',async()=>{
    const {deps,drain}=setup(); deps.complete.mockRejectedValueOnce(Error('offline'))
    await drain(); await drain()
    expect(deps.open).toHaveBeenCalledTimes(2); expect(deps.complete).toHaveBeenCalledTimes(2)
  })
  it('ignores a different owner and a previous login generation',async()=>{
    const {deps,drain}=setup([{...action,recipientUserId:'other'},{...action,generation:2}]); await drain()
    expect(deps.open).not.toHaveBeenCalled(); expect(deps.complete).not.toHaveBeenCalled()
  })
  it('serializes concurrent warm and cold triggers and stops after owner change',async()=>{
    const {deps,drain}=setup(); let release!:()=>void; let current=true
    deps.isCurrent=()=>current
    deps.complete.mockImplementationOnce(()=>new Promise<void>(r=>{release=r}))
    const pending=drain(); await Promise.resolve(); await drain()
    expect(deps.open).toHaveBeenCalledOnce(); current=false; release(); await pending
    expect(deps.acknowledge).not.toHaveBeenCalled()
  })
  it('opens body taps without acknowledging',async()=>{
    const {deps,drain}=setup([{...action,action:'open'}]); await drain()
    expect(deps.open).toHaveBeenCalledWith('self', 'alert-old'); expect(deps.acknowledge).not.toHaveBeenCalled()
  })
})
