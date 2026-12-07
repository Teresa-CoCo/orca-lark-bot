import type { ProgressEntry } from '../types'
import { truncateRunes } from './message-content'

/**
 * Upper bound for the whole serialized card (UTF-8 bytes). Feishu rejects card content above
 * 30 KB on send / reply / patch; the margin covers request envelope differences.
 */
export const MAX_CARD_BYTES = 28 * 1024
/** Display cap for the (user-configurable) bot name on cards. */
export const MAX_BOT_NAME_RUNES = 64
export const CARD_TEXT_LIMITS = {
  prompt: 180,
  progressEntries: 5,
  progressStage: 80,
  progressText: 2000,
  answer: 12000,
  error: 2000
} as const
const encoder = new TextEncoder()

/** UTF-8 byte length of the JSON-serialized value. */
export function jsonByteLength(value: unknown): number {
  return encoder.encode(JSON.stringify(value)).length
}

/** Truncates to at most `maxBytes` UTF-8 bytes (including the `…` marker) on code-point boundaries. */
export function truncateUtf8(text: string, maxBytes: number): string {
  if (encoder.encode(text).length <= maxBytes) return text
  const budget = Math.max(0, maxBytes - 3) // `…` is 3 bytes
  let used = 0
  let out = ''
  for (const rune of text) {
    const size = encoder.encode(rune).length
    if (used + size > budget) break
    used += size
    out += rune
  }
  return `${out}…`
}

/**
 * Renders a card around one variable-size body text and shrinks only that text until the whole
 * serialized card (header, source block, footer, AppLink included) fits `MAX_CARD_BYTES`.
 */
function fitCard(text: string, render: (body: string) => Record<string, unknown>): Record<string, unknown> {
  let body = text
  let card = render(body)
  for (let i = 0; i < 4; i++) {
    const over = jsonByteLength(card) - MAX_CARD_BYTES
    if (over <= 0) break
    // Each removed source byte removes at least one serialized byte (JSON never shrinks text).
    body = truncateUtf8(body, Math.max(0, encoder.encode(body).length - over - 16))
    card = render(body)
  }
  return card
}

export type CardStage = 'received' | 'processing' | 'completed' | 'failed' | 'timeout'

export interface BuildProgressCardParams {
  stage: CardStage
  botName: string
  requestId: string
  promptPreview: string
  progressHistory?: readonly ProgressEntry[]
  finalAnswer?: string
  errorMessage?: string
  /** Optional grey note shown above the body (e.g. late delivery after timeout). */
  note?: string
  /** Set for group requests answered in the Owner DM: adds a source note + jump-back button. */
  source?: { chatId: string; domain: string }
  /**
   * Compact reply (no header): used for group answers chosen by the Bot (inline quick answers and
   * replies inside a thread), so they read like ordinary messages rather than status cards.
   */
  compact?: boolean
}

/**
 * Feishu / Lark AppLink (`/client/chat/open?openChatId=`) that opens a chat by `chat_id`
 * in the desktop or mobile client.
 */
export function buildChatAppLink(domain: string, chatId: string): string {
  const host = /larksuite\.com/i.test(domain) ? 'applink.larksuite.com' : 'applink.feishu.cn'
  return `https://${host}/client/chat/open?openChatId=${encodeURIComponent(chatId)}`
}

const STAGE_META: Record<CardStage, { title: string; template: string; badge: string }> = {
  received: {
    title: '已收到请求',
    template: 'wathet',
    badge: 'QUEUED'
  },
  processing: {
    title: '正在处理中',
    template: 'blue',
    badge: 'WORKING'
  },
  completed: {
    title: '处理完成',
    template: 'green',
    badge: 'DONE'
  },
  failed: {
    title: '处理失败',
    template: 'red',
    badge: 'FAILED'
  },
  timeout: {
    title: '处理超时',
    template: 'orange',
    badge: 'TIMEOUT'
  }
}

/** Code-point safe (never splits a surrogate pair). */
function truncate(text: string, maxRunes: number): string {
  return truncateRunes(text.trim(), maxRunes)
}

/** Source note + AppLink jump-back button shown on cards delivered privately to the Owner DM. */
function sourceElements(source: { chatId: string; domain: string }): Record<string, unknown>[] {
  return [
    {
      tag: 'markdown',
      content: '<font color="grey">来源：白名单群聊 · 私密回复（群内不展示进度与结果）</font>'
    },
    {
      tag: 'button',
      text: { tag: 'plain_text', content: '回到来源群聊' },
      type: 'default',
      size: 'small',
      behaviors: [{ type: 'open_url', default_url: buildChatAppLink(source.domain, source.chatId) }]
    }
  ]
}

/** Minimal card for a private guard notice (e.g. empty prompt) sent to the Owner DM. */
export function buildNoticeCard(text: string, source: { chatId: string; domain: string }): Record<string, unknown> {
  return fitCard(truncate(text, 2000), (content) => ({
    schema: '2.0',
    body: { elements: [{ tag: 'markdown', content }, ...sourceElements(source)] }
  }))
}

/**
 * Builds a Feishu Interactive Card (JSON 2.0) for each stage of the Bot request lifecycle.
 */
export function buildStageCard(input: BuildProgressCardParams): Record<string, unknown> {
  // Bound configurable metadata before fitting the body: the bot name repeats in header,
  // footer and text, and must not be able to exhaust the card byte budget on its own.
  const params = { ...input, botName: truncate(input.botName, MAX_BOT_NAME_RUNES) }
  const meta = STAGE_META[params.stage]
  let mainText: string

  if (params.stage === 'received') {
    mainText = `**${params.botName}** 已接收请求，正在派发处理…\n> ${truncate(params.promptPreview, CARD_TEXT_LIMITS.prompt)}`
  } else if (params.stage === 'processing') {
    const recentSteps = (params.progressHistory ?? []).slice(-CARD_TEXT_LIMITS.progressEntries)
    const lines =
      recentSteps.length > 0
        ? recentSteps.map((entry) => {
            const text = truncate(entry.text, CARD_TEXT_LIMITS.progressText)
            return entry.stage ? `- **${truncate(entry.stage, CARD_TEXT_LIMITS.progressStage)}**：${text}` : `- ${text}`
          })
        : [`- 已交由 **${params.botName}** 推进中，等待阶段汇报…`]
    mainText = `**当前进展**\n${lines.join('\n')}`
  } else if (params.stage === 'completed') {
    mainText = truncate(params.finalAnswer?.trim() || '（Bot 已完成处理，但未返回正文）', CARD_TEXT_LIMITS.answer)
  } else if (params.stage === 'timeout') {
    mainText = truncate(
      params.errorMessage?.trim() ||
        `等待 **${params.botName}** 回传结果超时。可在 Orca 中检查对应自动化运行记录，或重新发送消息重试。`,
      CARD_TEXT_LIMITS.error
    )
  } else {
    mainText = `**执行出错**：${truncate(params.errorMessage?.trim() || '未知错误', CARD_TEXT_LIMITS.error)}`
  }

  return fitCard(mainText, (content) => {
    const elements: Record<string, unknown>[] = []
    if (params.note?.trim()) {
      elements.push({ tag: 'markdown', content: `<font color="grey">${truncate(params.note, 300)}</font>` })
    }
    elements.push({ tag: 'markdown', content })
    if (params.source) {
      elements.push(...sourceElements(params.source))
    }
    if (params.compact) {
      elements.push({
        tag: 'markdown',
        content: `<font color="grey">${params.botName}${params.stage === 'completed' ? '' : ` · ${meta.title}`} · \`${params.requestId}\`</font>`
      })
      return { schema: '2.0', config: { wide_screen_mode: true, update_multi: true }, body: { elements } }
    }
    elements.push({ tag: 'hr' })
    elements.push({
      tag: 'markdown',
      content: `<font color="grey">Bot: ${params.botName} · Request: \`${params.requestId}\` · Status: ${meta.badge}</font>`
    })
    return {
      schema: '2.0',
      config: {
        wide_screen_mode: true,
        update_multi: true
      },
      header: {
        template: meta.template,
        title: {
          tag: 'plain_text',
          content: `${params.botName} · ${meta.title}`
        }
      },
      body: {
        elements
      }
    }
  })
}

/**
 * Builds the card for a proactive Bot -> Feishu push (`lark_bridge_notify`), styled like the
 * final-answer card so async results read the same as synchronous ones.
 */
export function buildNotifyCard(params: {
  botName: string
  notifyId: string
  text: string
  /** No header: a message inside a thread (e.g. the thread intro). */
  compact?: boolean
}): Record<string, unknown> {
  if (params.compact) {
    return {
      schema: '2.0',
      config: { wide_screen_mode: true, update_multi: true },
      body: {
        elements: [
          { tag: 'markdown', content: truncate(params.text, CARD_TEXT_LIMITS.answer) },
          { tag: 'markdown', content: `<font color="grey">${truncate(params.botName, MAX_BOT_NAME_RUNES)}</font>` }
        ]
      }
    }
  }
  return {
    schema: '2.0',
    config: {
      wide_screen_mode: true,
      update_multi: true
    },
    header: {
      template: 'indigo',
      title: {
        tag: 'plain_text',
        content: `${params.botName} · 消息推送`
      }
    },
    body: {
      elements: [
        { tag: 'markdown', content: truncate(params.text, CARD_TEXT_LIMITS.answer) },
        { tag: 'hr' },
        {
          tag: 'markdown',
          content: `<font color="grey">Bot: ${params.botName} · Notify: \`${params.notifyId}\` · Status: NOTIFY</font>`
        }
      ]
    }
  }
}
