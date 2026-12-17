import { describe, expect, it } from 'vitest'
import {
  isClientBehindTarget,
  selectLatestVersion,
  type VersionRecord,
} from './versionSelection'

// One release channel (human 2026-12-17): every row is a release for everyone.
describe('version selection', () => {
  it('selects the newest version without relying on created_at order', () => {
    const rows: VersionRecord[] = [
      { version: '0.5.17', created_at: '2026-07-06T22:00:00.000Z' },
      { version: '0.5.16', created_at: '2026-07-07T22:00:00.000Z' },
    ]
    expect(selectLatestVersion(rows)?.version).toBe('0.5.17')
  })

  it('ignores the retired canary status: a canary row is a release too', () => {
    const rows = [
      { version: '0.7.12', status: 'released', created_at: '2026-11-02T19:55:40.000Z' },
      { version: '0.7.13', status: 'canary', created_at: '2026-12-16T17:06:40.000Z' },
    ]
    expect(selectLatestVersion(rows)?.version).toBe('0.7.13')
  })

  it('returns null for no rows', () => {
    expect(selectLatestVersion([])).toBeNull()
  })
})

describe('GM target version comparisons', () => {
  it('marks 0.5.16 clients behind a 0.5.17 target', () => {
    expect(isClientBehindTarget('0.5.16', '0.5.17')).toBe(true)
  })

  it('does not mark clients behind when they match the selected target', () => {
    expect(isClientBehindTarget('0.5.16', '0.5.16')).toBe(false)
  })

  it('treats clients without a reported version as behind the target', () => {
    expect(isClientBehindTarget(null, '0.5.17')).toBe(true)
  })
})
