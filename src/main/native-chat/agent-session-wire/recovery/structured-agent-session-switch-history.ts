import type { StructuredAgentSessionHostDeps } from '../host/structured-agent-session-host-types'
import type { createAutomaticSwitchNoteWriter } from '../structured-agent-session-orca-note'
import type {
  AutomaticAccountSwitchCut,
  AutomaticSwitchAdapter,
  AutomaticSwitchProvider
} from '../../../providers/accounts/automatic-switch-adapter'

/** One batch per adapter: agents that share an account pool (OpenCode and OpenCode 2) map to one
 *  adapter, so their cuts are decided together and one limit can't rotate past another's choice. */
export function switchBatches(
  adapters: ReadonlyMap<AutomaticSwitchProvider, AutomaticSwitchAdapter>,
  cuts: ReadonlyMap<AutomaticSwitchProvider, readonly AutomaticAccountSwitchCut[]>
) {
  const batches = new Map<AutomaticSwitchAdapter, AutomaticAccountSwitchCut[]>()
  for (const [key, adapter] of adapters) {
    batches.set(adapter, [...(batches.get(adapter) ?? []), ...(cuts.get(key) ?? [])])
  }
  return [...batches].map(([adapter, list]) => ({
    provider: adapter.provider,
    adapter,
    cuts: list
  }))
}

export function createHistoryCheck(
  auto: StructuredAgentSessionHostDeps['usageLimitAutoContinue'],
  notes: ReturnType<typeof createAutomaticSwitchNoteWriter>
) {
  const canFollow = async (entry: AutomaticAccountSwitchCut, current: () => boolean) => {
    const adapter = entry.record && auto?.automaticSwitchAdapters?.get(entry.record.provider)
    if (!adapter?.canFollow) {
      return true
    }
    const witness = auto?.accountWitness?.(adapter.provider)
    const valid = () =>
      current() && adapter.idle() && witness === auto?.accountWitness?.(adapter.provider)
    if (await adapter.canFollow(entry, valid)) {
      return valid()
    }
    if (valid()) {
      await notes.writeResult(
        { reasons: [{ cut: entry, reason: 'history-cannot-move' }] },
        adapter.label,
        valid
      )
    }
    return false
  }
  return canFollow
}
