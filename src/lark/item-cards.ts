// Item card (top of a bound thread, patched in place) and decision card (lark_bridge_ask) builders,
// plus validation of the Bot-supplied inputs. Card JSON 2.0; buttons use `callback` behaviors whose
// values carry only opaque ids (conversation_key / question_id), never chat_id or open_id.
import {
  ITEM_STATUSES,
  type ItemAction,
  type ItemCardSpec,
  type ItemLink,
  type ItemStatus,
  type QuestionOption,
  type QuestionRecord
} from '../types'
import { truncateRunes } from './message-content'

/** Marker + version on every callback value this plugin puts on a card. */
export const CARD_VALUE_MARK = 'lbb'
/** Form submit button name on multi-select decision cards (form buttons carry no callback value). */
export const ASK_SUBMIT_NAME = 'lbb_ask_submit'
/** Checker component name prefix on multi-select decision cards (`lbb_opt_<index>`). */
export const ASK_OPTION_PREFIX = 'lbb_opt_'

export const ITEM_LIMITS = {
  title: 100,
  doneMeans: 500,
  description: 500,
  question: 1000,
  links: 10,
  linkLabel: 60,
  linkUrl: 1000
} as const

export const ASK_LIMITS = {
  question: 2000,
  minOptions: 1,
  maxOptions: 10,
  label: 60,
  detail: 300
} as const

export const ITEM_STATUS_META: Record<ItemStatus, { label: string; template: string; color: string }> = {
  planned: { label: '计划中', template: 'grey', color: 'neutral' },
  in_progress: { label: '进行中', template: 'blue', color: 'blue' },
  needs_you: { label: '需要你', template: 'orange', color: 'orange' },
  waiting: { label: '等待中', template: 'wathet', color: 'wathet' },
  done: { label: '已完成', template: 'green', color: 'green' },
  canceled: { label: '已取消', template: 'grey', color: 'neutral' }
}

export const ITEM_ACTION_LABELS: Record<ItemAction, string> = {
  done: '完成',
  cancel: '取消',
  snooze: '暂缓',
  reopen: '重开'
}

export function isItemAction(value: unknown): value is ItemAction {
  return value === 'done' || value === 'cancel' || value === 'snooze' || value === 'reopen'
}

export function isClosedStatus(status: ItemStatus): boolean {
  return status === 'done' || status === 'canceled'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function optText(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const clean = value.trim()
  return clean ? truncateRunes(clean, max) : undefined
}

/** `in progress`, `In-Progress`, `cancelled` ... -> canonical status, or null. */
export function normalizeItemStatus(raw: unknown): ItemStatus | null {
  if (typeof raw !== 'string') return null
  const key = raw.trim().toLowerCase().replace(/[\s-]+/g, '_')
  const canonical = key === 'cancelled' ? 'canceled' : key
  return (ITEM_STATUSES as readonly string[]).includes(canonical) ? (canonical as ItemStatus) : null
}

type Result<T> = { ok: true; value: T } | { ok: false; error: string }

/** Validates the `card` argument of `lark_bridge_item_card` / `lark_bridge_open_thread`. */
export function normalizeItemCardSpec(raw: unknown): Result<ItemCardSpec> {
  if (!isRecord(raw)) return { ok: false, error: 'card must be an object with at least title and status' }
  const title = optText(raw.title, ITEM_LIMITS.title)
  if (!title) return { ok: false, error: 'card.title is required' }
  const status = normalizeItemStatus(raw.status)
  if (!status) {
    return { ok: false, error: `card.status must be one of: ${ITEM_STATUSES.join(', ')}` }
  }
  const links: ItemLink[] = []
  if (raw.links !== undefined) {
    if (!Array.isArray(raw.links)) return { ok: false, error: 'card.links must be an array of { label, url }' }
    for (const entry of raw.links.slice(0, ITEM_LIMITS.links)) {
      if (!isRecord(entry)) return { ok: false, error: 'card.links entries must be { label, url }' }
      const url = typeof entry.url === 'string' ? entry.url.trim() : ''
      if (!url || url.length > ITEM_LIMITS.linkUrl) {
        return { ok: false, error: 'card.links[].url is required (at most 1000 characters)' }
      }
      links.push({ label: optText(entry.label, ITEM_LIMITS.linkLabel) ?? url.slice(0, ITEM_LIMITS.linkLabel), url })
    }
  }
  const spec: ItemCardSpec = { title, status }
  const doneMeans = optText(raw.done_means ?? raw.doneMeans, ITEM_LIMITS.doneMeans)
  const description = optText(raw.description, ITEM_LIMITS.description)
  const question = optText(raw.question, ITEM_LIMITS.question)
  if (doneMeans) spec.doneMeans = doneMeans
  if (description) spec.description = description
  if (links.length > 0) spec.links = links
  if (question) spec.question = question
  return { ok: true, value: spec }
}

export interface AskInput {
  question: string
  options: QuestionOption[]
  recommendedIndex?: number
  multi: boolean
}

/** Validates `lark_bridge_ask` arguments (question, options[{label, detail?}], recommended_index?, multi?). */
export function normalizeAskInput(raw: Record<string, unknown>): Result<AskInput> {
  const question = optText(raw.question, ASK_LIMITS.question)
  if (!question) return { ok: false, error: 'Missing required string field: question' }
  if (!Array.isArray(raw.options) || raw.options.length < ASK_LIMITS.minOptions) {
    return { ok: false, error: 'options must be a non-empty array of { label, detail? }' }
  }
  if (raw.options.length > ASK_LIMITS.maxOptions) {
    return { ok: false, error: `options supports at most ${ASK_LIMITS.maxOptions} entries` }
  }
  const options: QuestionOption[] = []
  const seen = new Set<string>()
  for (const entry of raw.options as unknown[]) {
    const label = isRecord(entry) ? optText(entry.label, ASK_LIMITS.label) : optText(entry, ASK_LIMITS.label)
    if (!label) return { ok: false, error: 'every option needs a non-empty label' }
    if (seen.has(label)) return { ok: false, error: `duplicate option label: ${label}` }
    seen.add(label)
    const detail = isRecord(entry) ? optText(entry.detail, ASK_LIMITS.detail) : undefined
    options.push(detail ? { label, detail } : { label })
  }
  let recommendedIndex: number | undefined
  if (raw.recommended_index !== undefined && raw.recommended_index !== null) {
    const idx = raw.recommended_index
    if (typeof idx !== 'number' || !Number.isInteger(idx) || idx < 0 || idx >= options.length) {
      return { ok: false, error: `recommended_index must be an integer between 0 and ${options.length - 1}` }
    }
    recommendedIndex = idx
  }
  if (raw.multi !== undefined && typeof raw.multi !== 'boolean') {
    return { ok: false, error: 'multi must be a boolean' }
  }
  return { ok: true, value: { question, options, recommendedIndex, multi: raw.multi === true } }
}

/** `MM-DD HH:mm` in the worker's local time zone (the Owner's machine). */
export function formatClock(ms: number): string {
  const d = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/**
 * Feishu / Lark AppLink that opens a thread (`/client/thread/open`, the format lark-cli emits
 * for thread messages; both key spellings so desktop and mobile clients resolve it).
 */
export function buildThreadAppLink(domain: string, chatId: string, threadId: string): string {
  const host = /larksuite\.com/i.test(domain) ? 'applink.larksuite.com' : 'applink.feishu.cn'
  const q = new URLSearchParams()
  q.set('openthreadid', threadId)
  q.set('openchatid', chatId)
  q.set('open_thread_id', threadId)
  q.set('open_chat_id', chatId)
  return `https://${host}/client/thread/open?${q.toString()}`
}

/** Link markdown: only http(s) URLs become clickable; anything else is shown as code. */
function linkLine(link: ItemLink): string {
  const label = link.label.replace(/[[\]]/g, (c) => (c === '[' ? '［' : '］'))
  if (/^https?:\/\/\S+$/i.test(link.url)) {
    const url = link.url.replace(/\(/g, '%28').replace(/\)/g, '%29')
    return `- [${label}](${url})`
  }
  return `- ${label}：\`${link.url.replace(/`/g, "'")}\``
}

function grey(text: string): Record<string, unknown> {
  return { tag: 'markdown', content: `<font color="grey">${text}</font>` }
}

function callbackButton(
  text: string,
  type: string,
  value: Record<string, unknown>,
  extra: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    tag: 'button',
    text: { tag: 'plain_text', content: text },
    type,
    size: 'small',
    behaviors: [{ type: 'callback', value: { [CARD_VALUE_MARK]: 1, ...value } }],
    ...extra
  }
}

/** Buttons side by side (JSON 2.0 has no `action` module): one auto-width column per button. */
function buttonRow(buttons: Record<string, unknown>[]): Record<string, unknown> {
  return {
    tag: 'column_set',
    flex_mode: 'flow',
    horizontal_spacing: 'small',
    columns: buttons.map((button) => ({ tag: 'column', width: 'auto', elements: [button] }))
  }
}

export interface BuildItemCardParams {
  spec: ItemCardSpec
  botName: string
  pendingAction?: { action: ItemAction; at: number }
}

/**
 * Item card: title, status, done-means, description, links, open question, and 完成 / 暂缓 / 取消
 * buttons (only 重开 once the item is done or canceled). Button values carry only the action: a
 * press is matched to its thread by the card's own message id (`context.open_message_id`).
 */
export function buildItemCard(params: BuildItemCardParams): Record<string, unknown> {
  const { spec } = params
  const botName = truncateRunes(params.botName, 64)
  const meta = ITEM_STATUS_META[spec.status]
  const closed = isClosedStatus(spec.status)
  const elements: Record<string, unknown>[] = []
  if (spec.description) elements.push(grey(spec.description))
  if (spec.doneMeans) elements.push({ tag: 'markdown', content: `**完成标准**：${spec.doneMeans}` })
  if (spec.question && !closed) elements.push({ tag: 'markdown', content: `**等你回答**：${spec.question}` })
  if (spec.links && spec.links.length > 0) {
    elements.push({ tag: 'markdown', content: `**链接**\n${spec.links.map(linkLine).join('\n')}` })
  }
  if (params.pendingAction) {
    elements.push(
      grey(
        `Owner 于 ${formatClock(params.pendingAction.at)} 点了「${ITEM_ACTION_LABELS[params.pendingAction.action]}」，等待 ${botName} 处理…`
      )
    )
  }
  elements.push({ tag: 'hr' })
  const value = (action: ItemAction) => ({ kind: 'item', action })
  if (closed) {
    elements.push(buttonRow([callbackButton(ITEM_ACTION_LABELS.reopen, 'default', value('reopen'))]))
  } else {
    elements.push(
      buttonRow([
        callbackButton(ITEM_ACTION_LABELS.done, 'primary_filled', value('done')),
        callbackButton(ITEM_ACTION_LABELS.snooze, 'default', value('snooze')),
        callbackButton(ITEM_ACTION_LABELS.cancel, 'danger', value('cancel'), {
          confirm: {
            title: { tag: 'plain_text', content: '取消这个事项？' },
            text: { tag: 'plain_text', content: `${botName} 会把事项标记为已取消；取消原因可以直接在话题里回复。` }
          }
        })
      ])
    )
  }
  elements.push(grey(`事项卡 · ${botName} · ${meta.label}`))
  return {
    schema: '2.0',
    config: { update_multi: true, summary: { content: `[${meta.label}] ${spec.title}` } },
    header: {
      template: meta.template,
      title: { tag: 'plain_text', content: spec.title },
      text_tag_list: [{ tag: 'text_tag', text: { tag: 'plain_text', content: meta.label }, color: meta.color }]
    },
    body: { elements }
  }
}

/** Decision card for `lark_bridge_ask`; once answered it shows who chose what and when, without buttons. */
export function buildQuestionCard(params: { record: QuestionRecord; botName: string }): Record<string, unknown> {
  const { record } = params
  const botName = truncateRunes(params.botName, 64)
  const elements: Record<string, unknown>[] = [{ tag: 'markdown', content: record.question }]
  const optionLines = record.options.map((opt, i) => {
    const mark = i === record.recommendedIndex ? '（推荐）' : ''
    return `**${i + 1}. ${opt.label}**${mark}${opt.detail ? `：${opt.detail}` : ''}`
  })
  if (record.options.some((opt) => opt.detail) || record.recommendedIndex !== undefined) {
    elements.push({ tag: 'markdown', content: optionLines.join('\n') })
  }
  const answered = record.answered
  if (answered) {
    const chosen = answered.labels.map((label) => `**${label}**`).join('、')
    elements.push({ tag: 'markdown', content: `✅ Owner 于 ${formatClock(answered.at)} 选择了：${chosen}` })
  } else if (record.multi) {
    elements.push({
      tag: 'form',
      name: 'lbb_ask_form',
      elements: [
        ...record.options.map((opt, i) => ({
          tag: 'checker',
          name: `${ASK_OPTION_PREFIX}${i}`,
          checked: false,
          text: {
            tag: 'plain_text',
            content: `${opt.label}${i === record.recommendedIndex ? '（推荐）' : ''}`
          }
        })),
        {
          tag: 'button',
          text: { tag: 'plain_text', content: '提交选择' },
          type: 'primary_filled',
          name: ASK_SUBMIT_NAME,
          form_action_type: 'submit'
        }
      ]
    })
  } else {
    elements.push(
      buttonRow(
        record.options.map((opt, i) =>
          callbackButton(
            i === record.recommendedIndex ? `${opt.label}（推荐）` : opt.label,
            i === record.recommendedIndex ? 'primary_filled' : 'default',
            { kind: 'ask', q: record.questionId, i }
          )
        )
      )
    )
  }
  elements.push({ tag: 'hr' })
  elements.push(
    grey(
      answered
        ? `${botName} · 已回答 · ${record.questionId}`
        : `${botName} · ${record.multi ? '可多选，选好后点「提交选择」' : '点一个选项'}；也可以直接回复文字 · ${record.questionId}`
    )
  )
  return {
    schema: '2.0',
    config: { update_multi: true, summary: { content: answered ? '[已回答] 需要你决定' : '[需要你决定]' } },
    header: {
      template: answered ? 'green' : 'orange',
      title: { tag: 'plain_text', content: `${botName} · ${answered ? '已回答' : '需要你决定'}` }
    },
    body: { elements }
  }
}

/** Parses a multi-select form submit (`lbb_opt_<i>` checkers) into sorted option indexes. */
export function selectedIndexesFromForm(formValue: Record<string, unknown> | undefined, optionCount: number): number[] {
  if (!formValue) return []
  const out: number[] = []
  for (let i = 0; i < optionCount; i++) {
    const v = formValue[`${ASK_OPTION_PREFIX}${i}`]
    if (v === true || v === 'true' || v === 1 || v === '1') out.push(i)
  }
  return out
}
