// Best-effort cross-chat context for a Bot prompt: expands `merge_forward` chat history and the
// quoted parent message (`parent_id`) via `GET /open-apis/im/v1/messages/:message_id`.
// Every failure degrades to a short note; dispatch to the Bot is never blocked.
import { describeMessageContent, replaceMentionKeys, truncateRunes } from './message-content'
import type { LarkIncomingMessage, LarkMessageItem, LarkTransport } from './types'

export const CONTEXT_LIMITS = {
  /** Nesting levels of merge_forward expanded (top-level forward = depth 1). */
  maxDepth: 3,
  /** Messages rendered per transcript across all nesting levels. */
  maxMessages: 50,
  maxRunesPerMessage: 500,
  maxRunesQuoted: 2000,
  maxRunesTotal: 6000,
  /** Overall budget for all lookups of one incoming message. */
  timeoutMs: 8000
} as const

export const QUOTED_HEADER = '[Quoted message]'
export const FORWARDED_HEADER = '[Forwarded chat history]'
const MERGE_FORWARD_LABEL = '[合并转发聊天记录]'

export interface MessageContext {
  quoted?: string
  forwarded?: string
}

/**
 * Maps Feishu sender ids to stable anonymous labels so no open_id / app_id reaches the Bot:
 * the paired Owner is `Owner`, apps are `Bot`, everyone else `User 1`, `User 2`, ...
 */
export class SenderLabeler {
  private readonly labels = new Map<string, string>()
  constructor(private readonly ownerOpenId?: string) {}

  label(item: LarkMessageItem): string {
    if (item.senderType === 'app') return 'Bot'
    if (!item.senderId) return 'Unknown'
    if (this.ownerOpenId && item.senderId === this.ownerOpenId) return 'Owner'
    let label = this.labels.get(item.senderId)
    if (!label) {
      label = `User ${this.labels.size + 1}`
      this.labels.set(item.senderId, label)
    }
    return label
  }
}

interface RenderState {
  lines: string[]
  rendered: number
  truncated: boolean
  visited: Set<string>
  labeler: SenderLabeler
}

function itemText(item: LarkMessageItem, maxRunes: number): string {
  if (item.deleted) return '[消息已撤回]'
  const text = replaceMentionKeys(describeMessageContent(item.msgType, item.content), item.mentions)
  return truncateRunes(text.trim() || `[${item.msgType}]`, maxRunes)
}

function pushLine(state: RenderState, indent: string, line: string): void {
  // Keep multi-line message bodies visually nested under their sender.
  state.lines.push(`${indent}${line.split('\n').join(`\n${indent}  `)}`)
}

/**
 * Appends the children of merge_forward `rootId` to `state.lines` in chronological order.
 * Uses children already present in `known` (Feishu usually returns the full tree in one GET)
 * and only fetches when a nested forward's children are missing.
 */
async function renderForwardChildren(
  transport: LarkTransport,
  rootId: string,
  known: readonly LarkMessageItem[],
  depth: number,
  state: RenderState
): Promise<void> {
  const indent = '  '.repeat(depth - 1)
  if (state.visited.has(rootId)) {
    state.lines.push(`${indent}(循环引用，已省略)`)
    return
  }
  state.visited.add(rootId)

  let pool = known
  let children = pool.filter((i) => i.upperMessageId === rootId && i.messageId !== rootId)
  if (children.length === 0) {
    pool = await transport.getMessage(rootId)
    children = pool.filter((i) => i.upperMessageId === rootId && i.messageId !== rootId)
  }
  if (children.length === 0) {
    state.lines.push(`${indent}(空的合并转发)`)
    return
  }

  children = [...children].sort((a, b) => a.createTimeMs - b.createTimeMs)
  for (const child of children) {
    if (state.rendered >= CONTEXT_LIMITS.maxMessages) {
      state.truncated = true
      return
    }
    state.rendered++
    const label = state.labeler.label(child)
    if (child.msgType !== 'merge_forward' || child.deleted) {
      pushLine(state, indent, `${label}: ${itemText(child, CONTEXT_LIMITS.maxRunesPerMessage)}`)
      continue
    }
    pushLine(state, indent, `${label}: ${MERGE_FORWARD_LABEL}`)
    if (depth >= CONTEXT_LIMITS.maxDepth) {
      state.lines.push(`${indent}  (嵌套层级过深，已省略)`)
      continue
    }
    try {
      await renderForwardChildren(transport, child.messageId, pool, depth + 1, state)
    } catch {
      state.lines.push(`${indent}  (无法展开该合并转发)`)
    }
  }
}

function finishTranscript(header: string, state: RenderState): string {
  if (state.truncated) {
    state.lines.push(`(已达 ${CONTEXT_LIMITS.maxMessages} 条上限，其余消息已省略)`)
  }
  return truncateRunes([header, ...state.lines].join('\n'), CONTEXT_LIMITS.maxRunesTotal)
}

function newState(labeler: SenderLabeler): RenderState {
  return { lines: [], rendered: 0, truncated: false, visited: new Set(), labeler }
}

/** Expands a merge_forward message into a `[Forwarded chat history]` transcript. Throws on API errors. */
export async function expandMergeForward(
  transport: LarkTransport,
  messageId: string,
  labeler: SenderLabeler = new SenderLabeler()
): Promise<string> {
  const state = newState(labeler)
  await renderForwardChildren(transport, messageId, [], 1, state)
  return finishTranscript(FORWARDED_HEADER, state)
}

/** Fetches the quoted parent (expanding it when it is a merge_forward). Throws on API errors. */
export async function fetchQuotedMessage(
  transport: LarkTransport,
  parentId: string,
  labeler: SenderLabeler = new SenderLabeler()
): Promise<string> {
  const items = await transport.getMessage(parentId)
  const parent = items.find((i) => i.messageId === parentId) ?? items[0]
  if (!parent) throw new Error('quoted message not found')
  const state = newState(labeler)
  const label = labeler.label(parent)
  if (parent.msgType === 'merge_forward' && !parent.deleted) {
    pushLine(state, '', `${label}: ${MERGE_FORWARD_LABEL}`)
    try {
      await renderForwardChildren(transport, parent.messageId, items, 2, state)
    } catch {
      state.lines.push('  (无法展开该合并转发)')
    }
  } else {
    pushLine(state, '', `${label}: ${itemText(parent, CONTEXT_LIMITS.maxRunesQuoted)}`)
  }
  return finishTranscript(QUOTED_HEADER, state)
}

/**
 * Gathers quoted-parent and merge_forward context for an authorized incoming message within
 * `CONTEXT_LIMITS.timeoutMs`. Lookups that fail or run out of time become a short note.
 */
export async function buildMessageContext(params: {
  transport: LarkTransport
  msg: LarkIncomingMessage
  ownerOpenId?: string
  timeoutMs?: number
  log?: (msg: string) => void
}): Promise<MessageContext> {
  const { transport, msg, log } = params
  const wantQuoted = Boolean(msg.parentId)
  const wantForwarded = msg.messageType === 'merge_forward'
  if (!wantQuoted && !wantForwarded) return {}

  const labeler = new SenderLabeler(params.ownerOpenId)
  const result: MessageContext = {}
  const errMsg = (err: unknown): string => (err instanceof Error ? err.message : String(err))

  // Sequential so anonymous `User N` labels are numbered deterministically across both blocks.
  const work = (async () => {
    if (wantQuoted) {
      try {
        result.quoted = await fetchQuotedMessage(transport, msg.parentId!, labeler)
      } catch (err) {
        log?.(`quoted message lookup failed for ${msg.messageId}: ${errMsg(err)}`)
        result.quoted = `${QUOTED_HEADER}\n(无法获取引用消息内容)`
      }
    }
    if (wantForwarded) {
      try {
        result.forwarded = await expandMergeForward(transport, msg.messageId, labeler)
      } catch (err) {
        log?.(`merge_forward expansion failed for ${msg.messageId}: ${errMsg(err)}`)
        result.forwarded = `${FORWARDED_HEADER}\n(无法展开合并转发内容)`
      }
    }
  })()

  let timer: ReturnType<typeof setTimeout> | undefined
  const timedOut = await Promise.race([
    work.then(() => false),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(true), params.timeoutMs ?? CONTEXT_LIMITS.timeoutMs)
    })
  ])
  clearTimeout(timer)
  if (timedOut) {
    log?.(`message context lookup timed out for ${msg.messageId}`)
    // Snapshot so a late-finishing lookup cannot mutate what the caller already used.
    return {
      quoted: wantQuoted ? (result.quoted ?? `${QUOTED_HEADER}\n(获取引用消息超时)`) : undefined,
      forwarded: wantForwarded ? (result.forwarded ?? `${FORWARDED_HEADER}\n(展开合并转发超时)`) : undefined
    }
  }
  return { ...result }
}

/** Composes the final Bot prompt: context blocks first, then the user's own request. */
export function composePromptWithContext(promptText: string, ctx: MessageContext, isMergeForward: boolean): string {
  const blocks: string[] = []
  if (ctx.quoted) blocks.push(ctx.quoted)
  // A bare merge_forward has no user text of its own: the transcript *is* the request body.
  if (ctx.forwarded) blocks.push(ctx.forwarded)
  if (!isMergeForward || !ctx.forwarded) blocks.push(promptText)
  return blocks.join('\n\n')
}
