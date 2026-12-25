import { describe, expect, it } from 'vitest'
import {
  notificationClaimsDanger,
  renderNotificationCopy,
} from '@/features/alerts/notificationCopy'

describe('notification copy', () => {
  it('uses second person when a resolved notification is about the current user', () => {
    const copy = renderNotificationCopy(
      {
        kind: 'resolved',
        body: 'Demo User is confirmed safe.',
        params: { target: 'Demo User' },
      },
      { userId: 'u1', displayName: 'Demo User' },
    )

    expect(copy).toBe('You are confirmed safe. Alert resolved.')
  })

  it('uses second person when an on-it notification target is the current user', () => {
    const copy = renderNotificationCopy(
      {
        kind: 'on_it',
        body: 'Chunwei is following up on Demo User.',
        params: { actor: 'Chunwei', target_id: 'u1', target: 'Demo User' },
      },
      { userId: 'u1', displayName: 'Demo User' },
    )

    expect(copy).toBe('Chunwei is following up on you.')
  })

  it('keeps third person when the notification is about someone else', () => {
    const copy = renderNotificationCopy(
      {
        kind: 'resolved',
        body: 'Demo User is confirmed safe.',
        params: { target_id: 'u2', target: 'Demo User' },
      },
      { userId: 'u1', displayName: 'Chunwei' },
    )

    expect(copy).toBe('Demo User is confirmed safe. Alert resolved.')
  })
})

describe('auto_resolved notification copy', () => {
  it('renders the watcher template instead of the raw server body', () => {
    const copy = renderNotificationCopy(
      {
        kind: 'auto_resolved',
        body: '阿明 的告警已自动解除（检测到活动恢复）。',
        params: { target: 'Ming' },
      },
      { userId: 'u1', displayName: 'Chunwei' },
    )

    expect(copy).toContain('Ming')
    expect(copy.toLowerCase()).toContain('automatically')
    expect(copy).not.toBe('阿明 的告警已自动解除（检测到活动恢复）。')
  })

  it('uses second person when the auto-resolved alert is about the current user', () => {
    const copy = renderNotificationCopy(
      {
        kind: 'auto_resolved',
        body: '原文',
        params: { target: 'Demo User', target_is_recipient: 'true' },
      },
      { userId: 'u1', displayName: 'Demo User' },
    )

    expect(copy.toLowerCase()).toContain('your alert')
  })

  it('keeps the raw-body fallback for unknown kinds', () => {
    const copy = renderNotificationCopy({
      kind: 'kind_from_the_future',
      body: 'raw body',
      params: {},
    })

    expect(copy).toBe('raw body')
  })
})

describe('notificationClaimsDanger', () => {
  it('treats an SOS as the emergency it is', () => {
    expect(notificationClaimsDanger({ kind: 'sos', body: '', params: {} })).toBe(true)
  })

  it('never treats a coverage interruption as an emergency', () => {
    expect(
      notificationClaimsDanger({
        kind: 'coverage_interrupted',
        body: '',
        params: { means_danger: false },
      })
    ).toBe(false)
  })

  it('honours the server denial for any kind, so wording and styling cannot disagree', () => {
    expect(
      notificationClaimsDanger({ kind: 'sos', body: '', params: { means_danger: false } })
    ).toBe(false)
  })

  it('leaves ordinary notifications alone', () => {
    expect(notificationClaimsDanger({ kind: 'concern', body: '', params: {} })).toBe(false)
  })
})

describe('device-loss notification copy', () => {
  // ADR-0039 rev.1 / ADR-0040 rev.1: losing the device is not a missing person. The
  // server says which silence it was in params.miss_kind; these kinds must never be
  // shown to the watchers as "unusual silence".
  it.each([
    ['group', 'device_unreachable', "KC lost contact with Ana's device"],
    ['community', 'device_unreachable', "KC is still out of contact with Ana's device"],
    ['group', 'collection_restricted', 'detection was turned off'],
    ['community', 'collection_restricted', "KC still can't check on Ana"],
  ])('says the %s notice for %s is about the device, not the person', (kind, missKind, expected) => {
    const copy = renderNotificationCopy({ kind, body: 'server body', params: { name: 'Ana', miss_kind: missKind } })
    expect(copy).toContain(expected)
    expect(copy).not.toMatch(/silent|unresponsive/i)
  })

  it.each(['group', 'community'])('keeps the silence wording for a genuinely silent %s notice', kind => {
    const silent = renderNotificationCopy({ kind, body: 'server body', params: { name: 'Ana', miss_kind: 'silent' } })
    const legacy = renderNotificationCopy({ kind, body: 'server body', params: { name: 'Ana' } })
    expect(silent).toBe(legacy)
    expect(silent).not.toContain('device')
  })

  // ADR-0042: in passive check-in, group/community copy must say KC lost contact, never that
  // the person is in danger. The server already words it so; the client must not override it.
  it.each([
    ['group', "KC can't reach them"],
    ['community', 'KC is still out of contact with Ana'],
  ])('uses the lost-contact wording for a passive silent %s notice', (kind, expected) => {
    const copy = renderNotificationCopy({ kind, body: 'server body',
      params: { name: 'Ana', cause: 'passive_checkin_lost_contact', miss_kind: 'silent' } })
    expect(copy).toContain(expected)
    expect(copy).not.toMatch(/unusually silent|make sure they are safe/i)
  })

  // ADR-0045: the default confirmation is the "I am safe" button, not a pattern unlock.
  it('asks the subject to tap I am safe instead of unlocking', () => {
    const copy = renderNotificationCopy({ kind: 'self', body: 'server body', params: {} })
    expect(copy).toContain('I am safe')
    expect(copy).not.toMatch(/unlock/i)
  })
})

describe('ADR-0046 in-app copy', () => {
  it.each([
    [{ kind: 'self', body: '', params: { reason: 'activity_held' } }, 'hold to confirm; only that clears the alert'],
    [{ kind: 'self', body: '', params: { reason: 'provisional_safe', actor: 'Bo' } }, 'Bo reported you safe for now'],
    [{ kind: 'activity_held', body: '', params: { target: 'Ana' } }, 'Ana is active again. Escalation is paused'],
    [{ kind: 'provisional_safe', body: '', params: { actor: 'Bo', target: 'Ana' } }, 'Bo reported Ana safe for now'],
  ])('renders %j', (notification, expected) => {
    const copy = renderNotificationCopy(notification)
    expect(copy).toContain(expected)
    expect(copy).not.toMatch(/resolved/i)
  })

  it('keeps the generic self prompt without a reason', () => {
    expect(renderNotificationCopy({ kind: 'self', body: '', params: {} })).toContain('hold “I am safe” for 3 seconds')
  })
})
