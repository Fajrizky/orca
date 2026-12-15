import { session } from 'electron'
import type { BrowserSessionProfile } from '../../../../shared/browser/workspaces/browser-workspace-types'
import type { BrowserSessionMeta } from './browser-session-meta-store'

export async function applyPendingProfileCookieImports(args: {
  meta?: BrowserSessionMeta
  loadPersistedMeta: () => BrowserSessionMeta
  resolveMetadataPath: () => string
  defaultPartition: string
  activeOrcaProfileId: string
}): Promise<void> {
  try {
    if (Object.keys((args.meta ?? args.loadPersistedMeta()).pendingCookieImports).length === 0) {
      return
    }
  } catch {
    return
  }
  const staging = await import('../../cookies/staging/browser-session-cookie-staging')
  staging.applyPendingBrowserCookieImports({
    resolveMetadataPath: args.resolveMetadataPath,
    defaultPartition: args.defaultPartition,
    activeOrcaProfileId: args.activeOrcaProfileId
  })
}

export async function clearPendingProfileCookieImport(args: {
  resolveMetadataPath: () => string
  defaultPartition: string
  partition: string
}): Promise<void> {
  const staging = await import('../../cookies/staging/browser-session-cookie-staging')
  staging.clearPendingBrowserCookieImport(args)
}

export async function clearBrowserProfileCookies(args: {
  profileId: string
  profile: BrowserSessionProfile
  clearProfileSource: () => void
  listNonDefaultProfiles: () => BrowserSessionProfile[]
  loadPersistedMeta: () => BrowserSessionMeta
  persistMeta: (updates: Partial<BrowserSessionMeta>) => void
  onProfilesChanged: () => void
  ensureSessionInitialized: (partition: string) => Promise<void>
}): Promise<boolean> {
  try {
    // Clear import metadata first so quitting during storage cleanup cannot leave a stale source badge.
    args.clearProfileSource()
    const meta = args.loadPersistedMeta()
    const pendingCookieImports = { ...meta.pendingCookieImports }
    delete pendingCookieImports[args.profile.partition]
    args.persistMeta({
      ...(args.profileId === 'default'
        ? { defaultSource: null, pendingCookieDbPath: null }
        : { profiles: args.listNonDefaultProfiles() }),
      pendingCookieImports
    })
    args.onProfilesChanged()

    await args.ensureSessionInitialized(args.profile.partition)
    const { clearBrowserProfileCookieJar } =
      await import('../../cookies/session-restore/browser-session-cookie-clear')
    await clearBrowserProfileCookieJar(session.fromPartition(args.profile.partition), args.profile)
    return true
  } catch {
    return false
  }
}
