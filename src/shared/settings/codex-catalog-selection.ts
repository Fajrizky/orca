import type { GlobalSettings } from './global-settings-types'

type Settings = Pick<
  GlobalSettings,
  'activeCodexManagedAccountIdsByRuntime' | 'activeCodexManagedAccountId' | 'codexManagedAccounts'
>
export type CodexCatalogSelection = {
  host: string | null
  revision: number
  lastManual: string | null
}
const hostId = (s: Settings) =>
  s.activeCodexManagedAccountIdsByRuntime?.host ?? s.activeCodexManagedAccountId ?? null

export function nextCodexCatalogSelection(
  before: Settings,
  updates: Partial<Settings>,
  prior?: CodexCatalogSelection,
  automatic = false
): CodexCatalogSelection | undefined {
  if (!(
    'activeCodexManagedAccountId' in updates || 'activeCodexManagedAccountIdsByRuntime' in updates
  )) {
    return prior
  }
  const host = hostId({ ...before, ...updates })
  const previous = hostId(before)
  if (host === previous) {
    return prior
  }
  const revision = prior?.revision ?? 0
  return automatic
    ? { host, revision, lastManual: prior?.host === previous ? prior.lastManual : previous }
    : { host, revision: revision + 1, lastManual: host }
}

const authKeys = new WeakMap<Settings['codexManagedAccounts'], string>()
function accountAuthKey(accounts: Settings['codexManagedAccounts']): string {
  if (!accounts) {
    return ''
  }
  const cached = authKeys.get(accounts)
  if (cached !== undefined) {
    return cached
  }
  const key = JSON.stringify(accounts.map((a) => [a.id, a.lastAuthenticatedAt, a.signedOutAt]))
  authKeys.set(accounts, key)
  return key
}

// Only the effect subscription follows manual choices. Reads and snapshots retain the actual account identity.
export function codexCatalogInvalidationKey(
  settings: Settings,
  selection: CodexCatalogSelection | undefined,
  bound: boolean
): string {
  const host = hostId(settings)
  if (!bound) {
    return JSON.stringify([
      host,
      settings.codexManagedAccounts?.find((a) => a.id === host)?.lastAuthenticatedAt
    ])
  }
  const manual = selection?.host === host ? selection.lastManual : host
  return `${selection?.revision ?? 0}:${manual ?? ''}:${accountAuthKey(settings.codexManagedAccounts)}`
}
