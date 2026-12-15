import type { UsageLimitSweepDeps } from './structured-agent-session-host-background'
import { describe, expect, it } from 'vitest'
import { sendDueUsageLimitContinues } from './structured-agent-session-usage-limit-send'
import {
  readUsageLimitCutDispositionForController,
  usageLimitCutContinuable
} from './structured-agent-session-usage-limit-disposition'
import {
  resolveUsageLimitReadState,
  runUsageLimitContinueSweep
} from './structured-agent-session-usage-limit-sweep'
import type { UsageLimitContinueDeps } from './structured-agent-session-usage-limit-continue-deps'
import type { UsageLimitAccountHolds } from './structured-agent-session-usage-limit-account-hold'
import type { UsageLimitColdCuts } from './structured-agent-session-usage-limit-cold-cuts'
import type { HostUsageLimitCut } from './structured-agent-session-usage-limit-chain'
import type { AgentSessionRecord } from '../../../../shared/agent-session/lifecycle/agent-session-record'

const RESET_AT = 1_800_000_000_000

function makeRecord(sessionId: string): AgentSessionRecord {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: test fixture supplies only the fields usage-limit recovery reads.
  return {
    sessionId,
    provider: 'claude',
    location: { kind: 'local', workspaceId: 'w1', executionHostId: 'local' }
  } as unknown as AgentSessionRecord
}

function makeTestHarness(opts: {
  records: Map<string, AgentSessionRecord>
  cuts: Map<string, HostUsageLimitCut>
  superseded: Set<string>
  ephemeral?: Set<string>
}) {
  const published: string[] = []
  const deps: UsageLimitContinueDeps = {
    sessions: new Map(),
    readLoadedCut: async (id) => opts.cuts.get(id) ?? null,
    readSavedCut: async (id) => opts.cuts.get(id) ?? null,
    host: {
      logger: { warn: () => {}, error: () => {} },
      launchAccountHome: undefined,
      ...(opts.ephemeral ? { ephemeralSession: (id) => opts.ephemeral!.has(id) } : {}),
      usageLimitAutoContinue: {
        isEnabled: () => true,
        isAccountSwitchingEnabled: () => false,
        subscribe: () => () => {},
        isWorkspaceAsleep: () => false,
        isSupersededRun: (id) => opts.superseded.has(id)
      },
      store: {
        hostId: 'local',
        listVisibleSessionIds: () => [...opts.records.keys()],
        listBackgroundSessionIds: () => [],
        isSessionTabVisible: (id) => opts.records.has(id),
        isSessionInBackground: () => false,
        getRecord: (id) => opts.records.get(id) ?? null,
        cancelUsageLimitContinue: async (id, cut) => {
          const updated = {
            ...(opts.records.get(id) ?? makeRecord(id)),
            usageLimitContinueCancel: cut
          }
          opts.records.set(id, updated)
          return updated
        },
        clearUsageLimitContinueCancel: async (id) => opts.records.get(id) ?? makeRecord(id)
      }
    },
    serialize: async (_id, run) => run(),
    send: async () => {
      throw new Error('Unexpected automatic continue')
    },
    publish: (id) => {
      published.push(id)
    },
    now: () => RESET_AT + 1000
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: test stub implements the cold-cut reads used by sweep and disposition.
  const cold = {
    has: (id: string) => opts.cuts.has(id),
    read: async (id: string) => opts.cuts.get(id) ?? null,
    readForSweep: async (id: string) => opts.cuts.get(id) ?? null
  } as unknown as UsageLimitColdCuts
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: test stub implements the account-hold verdict methods used by sweep and disposition.
  const holds = {
    beginPass: () => {},
    attribute: async () => {},
    withSwitchReset: (_id: string, cut: HostUsageLimitCut) => cut,
    schedulable: () => true,
    askForRelaunchRoom: () => {},
    verdict: (_id: string, cut: HostUsageLimitCut & { resetsAt: number }) => ({
      resetsAt: cut.resetsAt,
      unknownReset: false,
      awaitingRoom: false
    }),
    ready: () => true
  } as unknown as UsageLimitAccountHolds
  return { deps, cold, holds, published }
}

describe('sendDueUsageLimitContinues restart cap', () => {
  it('holds a restart slot until the chat stays idle or has held it for ten minutes', async () => {
    const working = new Set<string>()
    const restarts = new Map<string, { at: number; idleSince?: number }>()
    const sent: string[] = []
    const cut = {
      turnItemId: 't1',
      resetsAt: RESET_AT,
      turnEndedAt: RESET_AT - 1000,
      chain: 0,
      fence: 1
    }
    const cold = Array.from({ length: 14 }, (_, index) => `cold-${index + 1}`)
    let now = 0
    const pass = () => {
      now += 10_000
      return sendDueUsageLimitContinues({
        due: cold.filter((id) => !sent.includes(id)).map((id) => ({ id, at: 0, cut })),
        deps: { agentBusy: (id) => working.has(id), hasLiveAgent: () => false, now: () => now },
        restarts,
        send: async (id) => {
          sent.push(id)
          working.add(id)
        }
      })
    }

    for (let passes = 0; passes < 8; passes += 1) {
      await pass()
    }
    expect(sent).toEqual(cold.slice(0, 12))

    // One idle reading can fall inside a turn; the slot is kept until the next one agrees.
    working.delete('cold-3')
    await pass()
    working.add('cold-3')
    await pass()
    working.delete('cold-3')
    await pass()
    expect(sent).toEqual(cold.slice(0, 12))
    await pass()
    expect(sent).toEqual(cold.slice(0, 13))

    now += 10 * 60_000
    await pass()
    expect(sent).toEqual(cold)
  })
})

describe('superseded scheduled automation sessions', () => {
  it('preserves a newer cancellation when the journal advances during a sweep', async () => {
    const id = 'reused'
    const old = {
      turnItemId: 'old',
      resetsAt: RESET_AT,
      turnEndedAt: RESET_AT - 1000,
      chain: 0,
      fence: 1
    }
    const cuts = new Map([[id, old]])
    const records = new Map([[id, makeRecord(id)]])
    const { deps, cold, holds } = makeTestHarness({ records, cuts, superseded: new Set([id]) })
    const newer = { turnItemId: 'new', resetsAt: RESET_AT + 5000 }
    await runUsageLimitContinueSweep({
      deps,
      holds,
      cold,
      attempts: new Map(),
      restarts: new Map(),
      candidates: [id],
      activeCut: (_id, read) => read,
      noteLimitedCut: () => {
        cuts.set(id, { ...old, ...newer })
        records.set(id, { ...makeRecord(id), usageLimitContinueCancel: newer })
      },
      continuable: () => false,
      eligible: (
        _id,
        _cut
      ): _cut is HostUsageLimitCut & { resetsAt: number; turnEndedAt: number } => false,
      publishScheduled: async () => {}
    })
    expect(records.get(id)?.usageLimitContinueCancel).toEqual(newer)
  })

  it('reports ended disposition and persists cancel durably across run-history pruning', async () => {
    const id = 'superseded-1'
    const cut: HostUsageLimitCut = {
      turnItemId: 'turn-1',
      resetsAt: RESET_AT,
      turnEndedAt: RESET_AT - 1000,
      chain: 0,
      fence: 1
    }
    const superseded = new Set([id])
    const records = new Map([[id, makeRecord(id)]])
    const cuts = new Map([[id, cut]])
    const { deps, cold, holds } = makeTestHarness({ records, cuts, superseded })

    await expect(
      readUsageLimitCutDispositionForController(
        id,
        'turn-1',
        deps,
        cold,
        holds,
        new Map(),
        () => true
      )
    ).resolves.toBe('ended')

    const eligible = (
      _sessionId: string,
      _candidate: HostUsageLimitCut
    ): _candidate is HostUsageLimitCut & { resetsAt: number; turnEndedAt: number } => false
    await runUsageLimitContinueSweep({
      deps,
      holds,
      cold,
      attempts: new Map(),
      restarts: new Map(),
      candidates: [id],
      activeCut: (_sessionId, read) => read,
      noteLimitedCut: () => {},
      continuable: (sessionId, candidateCut) =>
        usageLimitCutContinuable(deps.host, sessionId, candidateCut),
      eligible,
      publishScheduled: async () => {}
    })

    expect(records.get(id)?.usageLimitContinueCancel).toEqual({
      turnItemId: 'turn-1',
      resetsAt: RESET_AT
    })

    expect(
      resolveUsageLimitReadState({ deps, holds, attempts: new Map(), id, active: cut, eligible })
    ).toBeUndefined()

    // Simulate run history pruning / automation deletion clearing the live superseded set.
    superseded.clear()
    expect(usageLimitCutContinuable(deps.host, id, cut)).toBe(false)
    await expect(
      readUsageLimitCutDispositionForController(
        id,
        'turn-1',
        deps,
        cold,
        holds,
        new Map(),
        () => true
      )
    ).resolves.toBe('ended')
  })

  it('skips usage-limit auto-continue, readState, and disposition for ephemeral sessions', async () => {
    const ephemeralId = 'ephemeral-look-1'
    const normalId = 'normal-chat-1'
    const cut: HostUsageLimitCut = {
      turnItemId: 'turn-1',
      resetsAt: RESET_AT,
      turnEndedAt: RESET_AT - 1000,
      chain: 0,
      fence: 1
    }
    const records = new Map([
      [ephemeralId, makeRecord(ephemeralId)],
      [normalId, makeRecord(normalId)]
    ])
    const cuts = new Map([
      [ephemeralId, cut],
      [normalId, cut]
    ])
    const { deps, cold, holds } = makeTestHarness({
      records,
      cuts,
      superseded: new Set(),
      ephemeral: new Set([ephemeralId])
    })

    expect(usageLimitCutContinuable(deps.host, ephemeralId, cut)).toBe(false)
    expect(usageLimitCutContinuable(deps.host, normalId, cut)).toBe(true)

    const eligible = (
      id: string,
      candidate: HostUsageLimitCut
    ): candidate is HostUsageLimitCut & { resetsAt: number; turnEndedAt: number } =>
      usageLimitCutContinuable(deps.host, id, candidate) && candidate.resetsAt !== undefined
    expect(
      resolveUsageLimitReadState({
        deps,
        holds,
        attempts: new Map(),
        id: ephemeralId,
        active: cut,
        eligible
      })
    ).toBeUndefined()
    expect(
      resolveUsageLimitReadState({
        deps,
        holds,
        attempts: new Map(),
        id: normalId,
        active: cut,
        eligible
      })?.state
    ).toBe('scheduled')

    await expect(
      readUsageLimitCutDispositionForController(
        ephemeralId,
        'turn-1',
        deps,
        cold,
        holds,
        new Map(),
        () => true
      )
    ).resolves.toBe('ended')

    // Sweep must not call send (harness send throws on unexpected continue) for the ephemeral session.
    await runUsageLimitContinueSweep({
      deps,
      holds,
      cold,
      attempts: new Map(),
      restarts: new Map(),
      candidates: [ephemeralId],
      activeCut: (_sessionId, read) => read,
      noteLimitedCut: () => {},
      continuable: (sessionId, candidateCut) =>
        usageLimitCutContinuable(deps.host, sessionId, candidateCut),
      eligible,
      publishScheduled: async () => {}
    })
  })
})

it('waits for the retry deadline before checking moved history or requesting usage', async () => {
  const id = 'retry'
  const cut = {
    turnItemId: 'turn',
    resetsAt: RESET_AT,
    turnEndedAt: RESET_AT - 1000,
    chain: 0,
    fence: 1
  }
  const { deps, holds, cold } = makeTestHarness({
    records: new Map([[id, makeRecord(id)]]),
    cuts: new Map([[id, cut]]),
    superseded: new Set()
  })
  const attempts = new Map([
    [id, { identity: JSON.stringify(['turn', RESET_AT]), at: RESET_AT, count: 2 }]
  ])
  let elapsed = 0
  let target = 'b'
  const events: string[] = []
  deps.now = () => RESET_AT + elapsed
  holds.movedForCut = () => true
  holds.askForRelaunchRoom = () => {
    events.push('usage')
  }
  holds.ready = () => false
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the sweep only needs these controller operations for a moved cut.
  const accountSwitch = {
    begin: () => undefined,
    releaseSwitchedExcept: async () => {},
    wasSwitched: () => true,
    isSwitchedPending: () => false,
    history: {
      blocked: () => false,
      admit: () => {
        events.push(`history-${target}`)
        return target === 'c'
      }
    }
  } as unknown as UsageLimitSweepDeps['accountSwitch']
  const tick = () =>
    runUsageLimitContinueSweep({
      deps: { ...deps, accountSwitch },
      holds,
      cold,
      attempts,
      restarts: new Map(),
      candidates: [id],
      activeCut: (_id, read) => read,
      noteLimitedCut: () => {},
      continuable: () => true,
      eligible: (_id, _read): _read is typeof cut => true,
      publishScheduled: async () => {}
    })
  for (elapsed = 0; elapsed < 120_000; elapsed += 10_000) {
    if (elapsed === 60_000) {
      target = 'c'
    }
    await tick()
  }
  expect(events).toEqual([])
  await tick()
  expect(events).toEqual(['history-c', 'usage'])
  target = 'd'
  await tick()
  expect(events).toEqual(['history-c', 'usage', 'history-d'])
})
