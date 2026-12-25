// Keep Contact Service Worker：接收 Web Push 并展示本地化通知。
// iOS 要求：push 必须展示可见通知（userVisibleOnly）。

const DICT = {
  zh: {
    self: 'KC 想确认您平安。请打开 KC，按住“一切安好”3 秒。',
    group: '{name} 出现异常沉默，请尽快联系确认其安全。',
    community: '社区警示：{name} 长时间失联且其小组无人响应，请协助推动联系。',
    group_silent: '{name} 一直没有动静，KC 也联系不上。请尝试联系本人确认。',
    community_silent: 'KC 与 {name} 持续失去联系且小组尚未响应，请协助联系。',
    group_device_unreachable: '{name} 的设备与 KC 失去联系，可能已关机或没电。请尝试联系本人确认。',
    community_device_unreachable: 'KC 与 {name} 的设备持续失去联系且小组尚未响应，请协助联系。',
    group_collection_restricted: 'KC 无法确认 {name} 的情况：设备上的检测被关闭了。请尝试联系本人。',
    community_collection_restricted: 'KC 仍然无法确认 {name} 的情况且小组尚未响应，请协助联系。',
    terminal: '紧急：{name} 持续无响应。已为你解锁其地址与紧急联系人，请上门探视或协助报警。',
    on_it: '{actor} 正在跟进 {target} 的情况。',
    on_it_you: '{actor} 正在跟进你的情况。',
    resolved: '{target} 已确认安全，告警解除。',
    resolved_you: '你已确认安全，告警解除。',
    self_activity_held: '检测到你在使用手机。请打开「是否平安」页面长按确认，告警才会解除。',
    self_provisional_safe: '{actor} 已暂报你平安。请打开「是否平安」页面长按确认，告警才会解除。',
    activity_held: '检测到 {target} 有新活动，告警暂停升级，等本人确认平安。',
    provisional_safe: '{actor} 已暂报 {target} 平安，等本人确认。',
    task_invite: '{name} 为你设置了报平安任务，请打开 App 确认是否接受。',
    task_due: '到点报平安啦，点开 App 完成确认。',
    task_missed: '{name} 未完成定时报平安，请关注。',
    task_accepted: '{name} 接受了你设置的报平安任务。',
    task_declined: '{name} 拒绝了你设置的报平安任务。',
    task_updated: '你的报平安任务已被修改，请留意新的时间安排。',
    test: '这是一条测试通知，用来确认推送是否出声、醒目。',
    concern: '{name} 在关心你，请打开 App 完成解锁报平安。',
    someone: '某位成员',
    title: 'Keep Contact',
  },
  en: {
    self: 'KC is checking on your safety. Tap “I am safe” or open the app to confirm.',
    group: '{name} has gone unusually silent. Please reach out and make sure they are safe.',
    community: 'Community alert: {name} is unreachable and their group has not responded.',
    group_silent: "{name} has had no activity and KC can't reach them. Please try reaching them.",
    community_silent: 'KC is still out of contact with {name} and their group has not responded. Please help reach them.',
    group_device_unreachable: "KC lost contact with {name}'s device — it may be switched off or out of battery. Please try reaching them.",
    community_device_unreachable: "KC is still out of contact with {name}'s device and their group has not responded. Please help reach them.",
    group_collection_restricted: "KC can't check on {name}: detection was turned off on their device. Please try reaching them.",
    community_collection_restricted: "KC still can't check on {name} and their group has not responded. Please help reach them.",
    terminal: 'URGENT: {name} is unresponsive. Their address and emergency contact are unlocked for you.',
    on_it: '{actor} is following up on {target}.',
    on_it_you: '{actor} is following up on you.',
    resolved: '{target} is confirmed safe. Alert resolved.',
    resolved_you: 'You are confirmed safe. Alert resolved.',
    self_activity_held: 'KC sees you using your phone. Open the “Are you safe?” page and hold to confirm; only that clears the alert.',
    self_provisional_safe: '{actor} reported you safe for now. Open the “Are you safe?” page and hold to confirm; only that clears the alert.',
    activity_held: '{target} is active again. Escalation is paused until they confirm they are safe.',
    provisional_safe: '{actor} reported {target} safe for now. Waiting for {target} to confirm.',
    task_invite: '{name} set up a check-in task for you. Open the app to accept or decline.',
    task_due: 'Time to check in — open the app to confirm.',
    task_missed: '{name} missed a scheduled check-in. Please look in on them.',
    task_accepted: '{name} accepted your check-in task.',
    task_declined: '{name} declined your check-in task.',
    task_updated: 'Your check-in task was changed. Please note the new schedule.',
    test: 'This is a test notification — checking whether push is audible and prominent.',
    concern: '{name} is checking on you — please open the app and check in.',
    someone: 'A member',
    title: 'Keep Contact',
  },
}

function render(data) {
  const lang = (self.navigator.language || 'en').toLowerCase().startsWith('zh')
    ? 'zh'
    : 'en'
  const d = DICT[lang]
  const p = data.params || {}
  const targetIsRecipient = p.target_is_recipient === true || p.target_is_recipient === 'true'
  // ADR-0039 rev.1 / ADR-0040 rev.1 / ADR-0042: losing the device is not a missing person,
  // and a passive silent miss is worded as "KC lost contact". Legacy silence keeps its copy.
  const funnel = data.kind === 'group' || data.kind === 'community'
  const deviceLoss = funnel
    && (p.miss_kind === 'device_unreachable' || p.miss_kind === 'collection_restricted')
  const passiveSilent = funnel
    && p.cause === 'passive_checkin_lost_contact' && p.miss_kind === 'silent'
  // ADR-0046: a self reminder after a hold or a 暂报平安 says why.
  const selfReason = data.kind === 'self'
    && (p.reason === 'activity_held' || p.reason === 'provisional_safe')
  const key = deviceLoss || passiveSilent
    ? data.kind + '_' + p.miss_kind
    : selfReason
      ? 'self_' + p.reason
      : targetIsRecipient && (data.kind === 'on_it' || data.kind === 'resolved')
        ? data.kind + '_you'
        : data.kind
  const tpl = d[key]
  if (!tpl) return data.body || d.title
  return tpl
    .replaceAll('{name}', p.name || d.someone)
    .replaceAll('{actor}', p.actor || d.someone)
    .replaceAll('{target}', p.target || d.someone)
}

self.addEventListener('install', () => {
  self.skipWaiting()
})

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim())
})

self.addEventListener('push', (event) => {
  let data = {}
  try {
    data = event.data ? event.data.json() : {}
  } catch {
    data = { body: event.data ? event.data.text() : '' }
  }
  const lang = (self.navigator.language || 'en').toLowerCase().startsWith('zh')
    ? 'zh'
    : 'en'
  const body = render(data)
  const options = {
    body,
    icon: '/icons/icon-192.png',
    badge: '/icons/icon-192.png',
    silent: false, // 明确要求系统出声（最终仍受设备通知设置控制）
    vibrate: [200, 100, 200], // Android 震动提示；iOS 忽略，无害
    data: { url: '/', kind: data.kind, alertId: data.alertId, notificationId: data.notificationId, recipientUserId: data.recipientUserId },
  }
  // No one-tap "一切安好" (human 2026-12-16): opening goes to the 「是否平安」
  // page, where only the long press is 一切平安.
  // 同一告警的多条推送合并；renotify 让“更新”仍重新提醒而非静默替换
  // 注意：renotify 必须与 tag 一起出现，否则部分浏览器会抛错
  if (data.alertId) {
    options.tag = data.alertId
    options.renotify = true
  }
  const tasks = [self.registration.showNotification('Keep Contact', options)]
  // 主屏图标角标：未读数（后台收到推送时更新）
  if (typeof data.badge === 'number' && self.navigator && self.navigator.setAppBadge) {
    tasks.push(self.navigator.setAppBadge(data.badge).catch(() => {}))
  }
  event.waitUntil(Promise.all(tasks))
})

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  const notificationData = event.notification.data || {}
  // Every click only opens the 「是否平安」 page. A stale "safe" action from an
  // old notification is navigation too (human 2026-12-16).
  const isSafeAction = event.action === 'safe'
  const shouldAckSafe = false

  event.waitUntil(
    self.clients
      .matchAll({ type: 'window', includeUncontrolled: true })
      .then((list) => {
        const kindQuery = notificationData.kind ? '&notifKind=' + encodeURIComponent(notificationData.kind) : ''
        const ackQuery = shouldAckSafe ? '&ackSafe=true' : ''
        const alertIdQuery = notificationData.alertId ? '&alertId=' + encodeURIComponent(notificationData.alertId) : ''
        const identityQuery = '&notificationId=' + encodeURIComponent(notificationData.notificationId || '') + '&recipientUserId=' + encodeURIComponent(notificationData.recipientUserId || '')

        for (const c of list) {
          if ('focus' in c) {
            c.postMessage({
              type: shouldAckSafe ? 'kc-ack-safe' : 'kc-open-alert',
              source: isSafeAction ? 'notificationaction' : 'notificationclick',
              clickedAt: Date.now(),
              notificationKind: notificationData.kind || null,
              alertId: notificationData.alertId || null,
              notificationId: notificationData.notificationId || null,
              recipientUserId: notificationData.recipientUserId || null,
            })
            return c.focus()
          }
        }
        return self.clients.openWindow('/?from=notif&swts=' + Date.now() + kindQuery + ackQuery + alertIdQuery + identityQuery)
      }),
  )
})
