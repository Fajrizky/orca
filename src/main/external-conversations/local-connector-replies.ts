import { createHash } from 'node:crypto'
import { chatPaneKeySessionId } from '../../shared/agent-session/view/chat-pane-address'
import {
  JOURNAL_CONNECTOR_REPLY_PROSE_BYTES,
  type JournalConnectorReplyRow
} from '../../shared/agent-session/journal/journal-connector-reply'
import type { ConnectorReplyJournal } from '../connector-cloud/connector-reply-outbox'
import { outcomeSentence } from '../connector-cloud/connector-reply-outcome-sentence'
import { capAnswer } from '../connector-cloud/connector-snapshot'
import type { ConversationEvent } from './external-conversation-events'
import { connectorPostAttempts } from './connector-post-attempts'

type Filled = JournalConnectorReplyRow & { fill: NonNullable<JournalConnectorReplyRow['fill']> }

export const LOCAL_REPORT_DELIVERY_PREFIX = 'report:'

// Led by the time, so a chat's report rows drain (in delivery id order) in the order they were written.
function reportDeliveryId(at: number, ...parts: unknown[]): string {
  const hash = createHash('sha256').update(parts.join('\0')).digest('hex').slice(0, 24)
  return `${LOCAL_REPORT_DELIVERY_PREFIX}${at.toString(36).padStart(9, '0')}${hash}`
}

export function localTurnReplyDeliveryId(
  externalId: string,
  turnId: number | null,
  at: number,
  prose: string
): string {
  return reportDeliveryId(at, externalId, turnId ?? '', at, prose)
}

type ConversationKey = { source: string; externalId: string }
const localReplyAccounts = new Map<string, (externalId: string) => string | null>()

/** A local connector names the outbox account its drainer posts a conversation's rows from. */
export function registerLocalReplyAccount(
  source: string,
  account: (externalId: string) => string | null
): void {
  localReplyAccounts.set(source, account)
}

export function localReplyAccount(key: ConversationKey): string | null {
  return localReplyAccounts.get(key.source)?.(key.externalId) ?? null
}

/** `orca bot reply` in a local connector's chat: a report row its own drainer posts, once per reply id. */
export async function queueLocalReply(
  journal: ConnectorReplyJournal | null | undefined,
  { paneKey, replyId, key, text, turnId }: LocalReply
): Promise<void> {
  const account = localReplyAccount(key)
  if (!journal?.enqueueFilled || !account) {
    throw new Error('connector_not_connected')
  }
  if (connectorPostAttempts.tried(paneKey, replyId)) {
    return
  }
  const takeBack = connectorPostAttempts.attempted(paneKey, replyId, key.externalId)
  const at = Date.now()
  await journal
    .enqueueFilled({
      account,
      deliveryId: reportDeliveryId(at, paneKey, replyId),
      conversation: key,
      sessionId: chatPaneKeySessionId(paneKey) ?? paneKey,
      prose: capAnswer(text, JOURNAL_CONNECTOR_REPLY_PROSE_BYTES),
      filledAt: at,
      turnStartedAt: turnId
    })
    .catch((error: unknown) => {
      takeBack()
      throw error
    })
}
type LocalReply = {
  paneKey: string
  replyId: string
  key: ConversationKey
  text: string
  turnId: number
}

/** Extracts the prose from a non-outbox conversation-owned turn-ended event, if any. */
export function localOwnedTurnReplyProse(
  event: Extract<ConversationEvent, { kind: 'turn-ended' }>
): string | undefined {
  return !event.stateOnly && event.origin === 'delivery'
    ? event.lastAssistantMessage?.trim() || undefined
    : undefined
}

/** Persists a non-outbox owned turn-end reply into the reply outbox so it survives restarts. */
export async function enqueueLocalTurnReply(
  journal: ConnectorReplyJournal | null | undefined,
  account: string,
  event: Extract<ConversationEvent, { kind: 'turn-ended' }>
): Promise<boolean> {
  const prose = localOwnedTurnReplyProse(event)
  if (!prose || !journal?.enqueueFilled) {
    return false
  }
  await journal.enqueueFilled({
    account,
    deliveryId: localTurnReplyDeliveryId(
      event.conversation.externalId,
      event.turnId,
      event.at,
      prose
    ),
    conversation: event.conversation,
    sessionId: chatPaneKeySessionId(event.paneKey) ?? event.paneKey,
    prose: capAnswer(prose, JOURNAL_CONNECTOR_REPLY_PROSE_BYTES),
    filledAt: event.at,
    ...(event.turnId !== null ? { turnStartedAt: event.turnId } : {})
  })
  return true
}

export function localReplyText({ outcome, prose, toolsRan }: Filled['fill']): string | null {
  if (outcome === 'quiet' || outcome === 'unattributed' || outcome === 'stop_covered') {
    return null
  }
  return outcome === 'answered' && prose ? prose : outcomeSentence(outcome, 'Orca', toolsRan)
}

export async function drainLocalReplies(
  journal: ConnectorReplyJournal,
  account: string,
  source: string,
  page: JournalConnectorReplyRow[],
  deliver: (first: Filled, ids: string[]) => Promise<boolean>,
  onFailure?: (error: unknown) => void
): Promise<void> {
  const groups = new Map<string, Filled[]>()
  for (const row of page) {
    if (row.account !== account || row.conversation.source !== source || !row.fill) {
      continue
    }
    const key = `${row.conversation.externalId}\0${row.fill.answerDeliveryId}`
    groups.set(key, [...(groups.get(key) ?? []), { ...row, fill: row.fill }])
  }
  for (const group of groups.values()) {
    const ids = group.map((row) => row.deliveryId)
    try {
      if (await deliver(group[0], ids)) {
        await journal.sent(ids.map((deliveryId) => ({ account, deliveryId })))
      }
    } catch (error) {
      if (!onFailure) {
        throw error
      }
      onFailure(error)
    }
  }
}
