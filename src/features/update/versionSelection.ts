// One release channel (human 2026-12-17): every app_versions row is a release
// for everyone, GM included. The old canary / released split is gone; the
// table's status and public_rollout columns are no longer read.
export interface VersionRecord {
  version: string
  created_at?: string | null
}

function parseVersion(version: string): number[] {
  return version
    .replace(/^v/i, '')
    .split('.')
    .map((part) => parseInt(part, 10) || 0)
}

export function compareVersions(left: string, right: string): number {
  const a = parseVersion(left)
  const b = parseVersion(right)
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0)
    if (diff !== 0) return diff
  }
  return 0
}

export function isNewer(latest: string, current: string): boolean {
  return compareVersions(latest, current) > 0
}

function createdAtMs(record: VersionRecord): number {
  return record.created_at ? new Date(record.created_at).getTime() || 0 : 0
}

function newestFirst<T extends VersionRecord>(a: T, b: T): number {
  const versionDiff = compareVersions(b.version, a.version)
  if (versionDiff !== 0) return versionDiff
  return createdAtMs(b) - createdAtMs(a)
}

export function selectLatestVersion<T extends VersionRecord>(records: T[]): T | null {
  return [...records].sort(newestFirst)[0] ?? null
}

export function isClientBehindTarget(
  clientVersion: string | null | undefined,
  targetVersion: string,
): boolean {
  return clientVersion ? isNewer(targetVersion, clientVersion) : true
}
