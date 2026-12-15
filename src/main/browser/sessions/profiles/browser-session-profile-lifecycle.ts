import { session } from 'electron'
import { randomUUID } from 'node:crypto'
import { getOrcaProfileBrowserSessionPartition } from '../../../../shared/orca-profiles/orca-profiles'
import type {
  BrowserSessionProfile,
  BrowserSessionProfileScope
} from '../../../../shared/browser/workspaces/browser-workspace-types'
import { installBrowserSessionPartitionPolicies } from '../partition-policies/browser-session-partition-policies'
import {
  forgetBrowserSessionProfileMeta,
  type BrowserSessionMeta
} from './browser-session-meta-store'
import {
  attachBrowserExtensionsToProfileSession,
  getBrowserExtensionSessionForProfile
} from '../../extensions/profile-sessions/browser-extension-session-loader'
import { browserExtensionRouteSessionProfile as routeSessionProfile } from '../../extensions/profile-sessions/browser-extension-route-profiles'
import { isBrowserExtensionSupportEnabled } from '../../extensions/browser-extension-support'

export async function createBrowserSessionProfile(args: {
  scope: BrowserSessionProfileScope
  label: string
  owner?: BrowserSessionProfile['owner']
  activeOrcaProfileId: string
  registerProfile: (profile: BrowserSessionProfile) => void
  persistProfiles: () => void
  onProfilesChanged: () => void
}): Promise<BrowserSessionProfile | null> {
  // IPC callers can pass values outside the TypeScript scope union.
  if (args.scope !== 'isolated' && args.scope !== 'imported') {
    return null
  }
  const id = randomUUID()
  const partition = getOrcaProfileBrowserSessionPartition(args.activeOrcaProfileId, id)
  const profile: BrowserSessionProfile = {
    id,
    scope: args.scope,
    partition,
    label: args.label,
    source: null,
    owner: args.owner
  }
  try {
    await installBrowserSessionPartitionPolicies(profile)
  } catch (error) {
    const retirement = await import('./browser-session-profile-retirement')
    await retirement.retireFailedBrowserSessionProfile(partition, session.fromPartition(partition))
    throw error
  }
  args.registerProfile(profile)
  args.persistProfiles()
  void import('../../cookies/session-restore/browser-session-cookie-restore')
    .then(({ trackBrowserSessionCookies }) => trackBrowserSessionCookies(profile))
    .catch(() => {})
  args.onProfilesChanged()
  return profile
}

export async function deleteBrowserSessionProfile(args: {
  profile: BrowserSessionProfile
  defaultPartition: string
  removeProfile: () => Promise<void> | null
  persistProfiles: () => void
  onProfilesChanged: () => void
  loadPersistedMeta: () => BrowserSessionMeta
  persistMeta: (updates: Partial<BrowserSessionMeta>) => void
  onProfileDeleted: () => Promise<void> | undefined
}): Promise<boolean> {
  if (
    args.profile.scope === 'default' ||
    !(await import('./browser-profile-owned-stores')).forgetBrowserProfileOwnedStores(
      args.profile.id
    )
  ) {
    return false
  }
  const pendingCookieRestore = args.removeProfile()
  args.persistProfiles()
  args.onProfilesChanged()
  args.persistMeta(
    forgetBrowserSessionProfileMeta(args.loadPersistedMeta(), args.profile, args.defaultPartition)
  )
  const retirement = await import('./browser-session-profile-retirement')
  await retirement.retireDeletedBrowserSessionProfile(
    args.profile,
    () => args.onProfileDeleted(),
    pendingCookieRestore
  )
  return true
}

export function updateBrowserSessionProfileSource(args: {
  profileId: string
  profile: BrowserSessionProfile
  source: BrowserSessionProfile['source']
  setProfile: (updated: BrowserSessionProfile) => void
  persistDefaultSource: (source: BrowserSessionProfile['source']) => void
  persistProfiles: () => void
  onProfilesChanged: () => void
}): BrowserSessionProfile {
  const updated = { ...args.profile, source: args.source }
  args.setProfile(updated)
  if (args.profileId === 'default') {
    args.persistDefaultSource(args.source)
  } else {
    args.persistProfiles()
  }
  args.onProfilesChanged()
  return updated
}

export function attachBrowserProfileExtensions(args: {
  profileId: string
  localProfile: BrowserSessionProfile | undefined
  getEnabledExtensionIds: (profileId: string) => string[]
  ensureSessionInitialized: (partition: string) => Promise<void>
  isPartitionDeferred: (partition: string) => boolean
}): void {
  const profile = args.localProfile ?? routeSessionProfile(args.profileId)
  // Why these first: the enabled list is read from disk, and this runs for every new tab.
  if (
    !profile ||
    !isBrowserExtensionSupportEnabled() ||
    getBrowserExtensionSessionForProfile(args.profileId)
  ) {
    return
  }
  if (args.localProfile) {
    void args.ensureSessionInitialized(profile.partition).catch((error: unknown) => {
      console.warn('[browser-session] Deferred session init failed on extension attach:', error)
    })
    if (args.isPartitionDeferred(profile.partition)) {
      return
    }
  }
  attachBrowserExtensionsToProfileSession(profile, args.getEnabledExtensionIds(args.profileId))
}
