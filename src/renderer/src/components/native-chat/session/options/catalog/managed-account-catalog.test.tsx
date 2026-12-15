// @vitest-environment happy-dom
import { act, cleanup, renderHook } from '@testing-library/react'
import { useRef } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { useAppStore } from '@/store'
import { createGlobalSettingsFixture } from '../../../../../../../shared/settings/global-settings-test-fixture'
import { nextCatalogSelection } from '../../../../../../../shared/settings/managed-catalog-selection'
import { structuredAgentSessionSeedCatalog } from '../../../../../../../shared/agent-session/options/model-catalog/structured-agent-session-seed-catalog'
import { createStructuredAgentSessionOptionRecord } from '../../../../../../../shared/agent-session/options/reconciliation/structured-agent-session-option-state'
import { useHostModelCatalogUpgrade } from './use-host-model-catalog-upgrade'

const calls = vi.hoisted(() => new Array<string>())
vi.mock('@/runtime/native-chat/requests/structured-agent-session-call', () => ({
  callStructuredAgentSession: async (
    _target: unknown,
    method: string,
    params: { sessionId: string }
  ) => {
    if (method === 'agentSession.modelCatalog') {
      calls.push(params.sessionId)
    }
    return { origin: 'unknown' }
  }
}))
const target = { kind: 'local' } as const
const noop = () => {}
afterEach(() => {
  cleanup()
  calls.length = 0
  useAppStore.setState({ settings: null, catalogSelection: undefined })
})

it.each(['claude', 'codex'] as const)(
  'keeps automatic %s selection quiet across running, stopped and new chats',
  async (agent) => {
    const patch = (host: string) =>
      agent === 'codex'
        ? {
            activeCodexManagedAccountId: host,
            activeCodexManagedAccountIdsByRuntime: { host, wsl: {} }
          }
        : {
            activeClaudeManagedAccountId: host,
            activeClaudeManagedAccountIdsByRuntime: { host, wsl: {} }
          }
    const roster = (ids: string[], changed?: string) => {
      const accounts = ids.map((id) => ({
        id,
        email: `${id}@example.test`,
        createdAt: 1,
        updatedAt: 1,
        lastAuthenticatedAt: changed === id ? 2 : 1,
        managedHomePath: id,
        managedAuthPath: id,
        authMethod: 'subscription-oauth' as const
      }))
      return agent === 'codex'
        ? { codexManagedAccounts: accounts }
        : { claudeManagedAccounts: accounts }
    }
    let settings = createGlobalSettingsFixture({ ...patch('a'), ...roster(['a', 'b']) })
    useAppStore.setState({ settings })
    const change = async (updates: Partial<typeof settings>, auto = false) => {
      const catalogSelection = nextCatalogSelection(
        settings,
        updates,
        useAppStore.getState().catalogSelection,
        auto
      )
      settings = { ...settings, ...updates }
      await act(async () => {
        useAppStore.setState({ settings, catalogSelection })
      })
    }
    const optionCatalog = structuredAgentSessionSeedCatalog(agent)!
    const panes = ['running', 'stopped', 'new'].map((sessionId) =>
      renderHook(() =>
        useHostModelCatalogUpgrade({
          agent,
          sessionId,
          target,
          optionCatalog,
          enabled: true,
          newLaunch: sessionId === 'new',
          providerRunning: sessionId === 'running',
          fence: 1,
          receiveCatalog: noop,
          activeOptionRecordRef: useRef(createStructuredAgentSessionOptionRecord(agent)),
          updateOptionState: noop
        })
      )
    )
    expect(calls.splice(0)).toEqual(['running', 'stopped', 'new'])
    await change(patch('b'), true)
    await change(roster(['c', 'b', 'a']))
    await change(roster(['a', 'b', 'c'], 'c'))
    expect(calls).toEqual([])
    await act(async () => panes[2]!.result.current.demandModelCatalog())
    expect(calls.splice(0)).toEqual(['new'])
    await change(roster(['a', 'b', 'c'], 'a'))
    expect(calls.splice(0)).toEqual(['running'])
    await change(roster(['a', 'b', 'c'], 'b'))
    expect(calls.splice(0).sort()).toEqual(['new', 'running', 'stopped'])
    await change(roster(['a', 'b', 'c']))
    expect(calls.splice(0).sort()).toEqual(['new', 'stopped'])
    await change(patch('a'))
    expect(calls.sort()).toEqual(['new', 'running', 'stopped'])
  }
)
