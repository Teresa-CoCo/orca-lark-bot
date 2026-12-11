// Pure helpers turning Feishu IM message payloads into readable plain text and structured
// attachment references (image / file / post inline images & files).
import { randomUUID } from 'node:crypto'
import type { LarkMention, LarkMessageItem, MediaResourceType } from './types'

export type AttachmentSection = 'current' | 'quoted' | 'forwarded'

export interface ExtractedAttachmentRef {
  /** 1-based original slot index within this message (strictly monotonic). */
  slotIndex: number
  /** Unique unforgeable placeholder token, e.g. `«LARK_MEDIA_<nonce>_1»`. */
  token: string
  resourceType: MediaResourceType
  fileKey: string
  fileName?: string
}

export interface ExtractedMessageContent {
  /** Text with unique placeholder tokens for conflict-free in-place substitution. */
  templatedText: string
  /** Readable plain text (identical semantics to `describeMessageContent`, for Guard & card previews). */
  plainText: string
  /** All downloadable attachment references in natural traversal order. */
  attachments: ExtractedAttachmentRef[]
}

const MAX_CARD_TEXT_PARTS = 40

/** Truncates by Unicode code points (not UTF-16 units) so CJK / emoji never split mid-rune. */
export function truncateRunes(text: string, maxRunes: number): string {
  const runes = Array.from(text)
  if (runes.length <= maxRunes) return text
  return `${runes.slice(0, Math.max(0, maxRunes - 1)).join('')}…`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/**
 * Text for an `at` node in post / card content. Received payloads often carry an empty
 * `user_name` plus the mention sequence key (`@_user_1`) in `user_id`; the key is kept so
 * `replaceMentionKeys` can resolve it against the message's `mentions` afterwards.
 */
function atNodeText(node: Record<string, unknown>): string {
  const name = str(node.user_name) || str(node.userName)
  if (name) return `@${name}`
  const id = str(node.user_id) || str(node.userId)
  if (/^@_user_\d+$/.test(id)) return id
  if (id === 'all') return '@所有人'
  return '@user'
}

function resolvePostBody(parsed: Record<string, unknown>): Record<string, unknown> {
  if (Array.isArray(parsed.content)) return parsed
  // Deterministic locale precedence when multiple locales coexist in one post payload.
  for (const locale of ['zh_cn', 'en_us']) {
    const candidate = parsed[locale]
    if (isRecord(candidate) && Array.isArray(candidate.content)) {
      return candidate
    }
  }
  const localized = Object.values(parsed).find((v) => isRecord(v) && Array.isArray(v.content))
  return isRecord(localized) ? localized : parsed
}

function makeAttachmentToken(nonce: string, slotIndex: number): string {
  return `«LARK_MEDIA_${nonce}_${slotIndex}»`
}

function extractPostContent(
  parsed: Record<string, unknown>,
  nonce: string | null
): ExtractedMessageContent {
  const post = resolvePostBody(parsed)
  const plainChunks: string[] = []
  const templatedChunks: string[] = []
  const attachments: ExtractedAttachmentRef[] = []

  const title = str(post.title)
  if (title) {
    plainChunks.push(title)
    templatedChunks.push(title)
  }

  for (const line of Array.isArray(post.content) ? post.content : []) {
    if (!Array.isArray(line)) continue
    const plainLine: string[] = []
    const templatedLine: string[] = []
    let prevWasAt = false

    for (const node of line) {
      if (!isRecord(node)) continue
      switch (node.tag) {
        case 'text':
        case 'a':
        case 'md':
        case 'code_block': {
          const textVal = str(node.text)
          plainLine.push(textVal)
          templatedLine.push(textVal)
          prevWasAt = false
          break
        }
        case 'at': {
          const atText = atNodeText(node)
          plainLine.push(atText)
          templatedLine.push(atText)
          prevWasAt = true
          break
        }
        case 'img': {
          plainLine.push('[图片]')
          const imageKey = (str(node.image_key) || str(node.img_key)).trim()
          if (nonce !== null && imageKey) {
            const slotIndex = attachments.length + 1
            const token = makeAttachmentToken(nonce, slotIndex)
            attachments.push({
              slotIndex,
              token,
              resourceType: 'image',
              fileKey: imageKey
            })
            templatedLine.push(prevWasAt ? ` ${token}` : token)
          } else {
            templatedLine.push('[图片]')
          }
          prevWasAt = false
          break
        }
        case 'file': {
          const fileName = str(node.file_name).trim() || undefined
          const plainLabel = fileName ? `[文件: ${fileName}]` : '[文件]'
          plainLine.push(plainLabel)
          const fileKey = str(node.file_key).trim()
          if (nonce !== null && fileKey) {
            const slotIndex = attachments.length + 1
            const token = makeAttachmentToken(nonce, slotIndex)
            attachments.push({
              slotIndex,
              token,
              resourceType: 'file',
              fileKey,
              ...(fileName ? { fileName } : {})
            })
            templatedLine.push(prevWasAt ? ` ${token}` : token)
          } else {
            templatedLine.push(plainLabel)
          }
          prevWasAt = false
          break
        }
        case 'media': {
          plainLine.push('[视频]')
          templatedLine.push('[视频]')
          prevWasAt = false
          break
        }
        default:
          break
      }
    }

    const joinedPlain = plainLine.join('')
    if (joinedPlain.trim()) plainChunks.push(joinedPlain)
    const joinedTemplated = templatedLine.join('')
    if (joinedTemplated.trim()) templatedChunks.push(joinedTemplated)
  }

  return {
    plainText: plainChunks.join('\n').trim(),
    templatedText: templatedChunks.join('\n').trim(),
    attachments
  }
}

function extractPostText(parsed: Record<string, unknown>): string {
  return extractPostContent(parsed, null).plainText
}

/** Collects human-readable strings (`title` / `text` / `content`) from a card payload, bounded. */
function extractCardText(parsed: unknown): string {
  const parts: string[] = []
  const walk = (node: unknown, depth: number): void => {
    if (parts.length >= MAX_CARD_TEXT_PARTS || depth > 8) return
    if (Array.isArray(node)) {
      for (const child of node) walk(child, depth + 1)
      return
    }
    if (!isRecord(node)) return
    if (node.tag === 'at') {
      parts.push(atNodeText(node))
      return
    }
    for (const [key, val] of Object.entries(node)) {
      if (parts.length >= MAX_CARD_TEXT_PARTS) return
      if (typeof val === 'string') {
        if ((key === 'title' || key === 'text' || key === 'content') && val.trim()) {
          parts.push(val.trim())
        }
      } else {
        walk(val, depth + 1)
      }
    }
  }
  walk(parsed, 0)
  return parts.join('\n')
}

/**
 * Converts a Feishu message `content` JSON string into readable text for routing and Bot prompts.
 * Non-text messages become concise bracketed descriptors (e.g. `[文件: report.pdf]`).
 */
export function describeMessageContent(messageType: string, rawContent: string): string {
  let parsed: Record<string, unknown>
  try {
    const value = JSON.parse(rawContent) as unknown
    if (!isRecord(value)) throw new Error('not an object')
    parsed = value
  } catch {
    // Plain text payloads may arrive unwrapped; never echo raw JSON for other types.
    return messageType === 'text' ? rawContent : `[${messageType}]`
  }

  switch (messageType) {
    case 'text':
      return str(parsed.text)
    case 'post':
      return extractPostText(parsed)
    case 'image':
      return '[图片]'
    case 'file':
      return str(parsed.file_name) ? `[文件: ${str(parsed.file_name)}]` : '[文件]'
    case 'audio':
      return '[语音]'
    case 'media':
      return str(parsed.file_name) ? `[视频: ${str(parsed.file_name)}]` : '[视频]'
    case 'sticker':
      return '[表情]'
    case 'interactive': {
      const text = extractCardText(parsed)
      return text ? `[卡片]\n${text}` : '[卡片]'
    }
    case 'merge_forward':
      return '[合并转发聊天记录]'
    case 'share_chat':
      return '[群名片]'
    case 'share_user':
      return '[个人名片]'
    case 'location':
      return str(parsed.name) ? `[位置: ${str(parsed.name)}]` : '[位置]'
    case 'system':
      return '[系统消息]'
    default:
      return `[${messageType}]`
  }
}

/**
 * Extracts both readable plain text and ordered downloadable attachment references (`image` / `file` / `post`).
 * Uses unique unforgeable placeholder tokens (`«LARK_MEDIA_<nonce>_<slot>»`) so literal user text
 * such as `"[图片]"` is never corrupted during in-place substitution.
 */
export function extractMessageContentWithAttachments(
  messageType: string,
  rawContent: string,
  tokenPrefix?: string
): ExtractedMessageContent {
  const nonce = (tokenPrefix && tokenPrefix.trim() ? tokenPrefix.trim() : randomUUID().replace(/-/g, '').slice(0, 12))
    .replace(/[^A-Za-z0-9_-]/g, '') || 'media'

  let parsed: Record<string, unknown>
  try {
    const value = JSON.parse(rawContent) as unknown
    if (!isRecord(value)) throw new Error('not an object')
    parsed = value
  } catch {
    const fallback = messageType === 'text' ? rawContent : `[${messageType}]`
    return { templatedText: fallback, plainText: fallback, attachments: [] }
  }

  switch (messageType) {
    case 'post':
      return extractPostContent(parsed, nonce)
    case 'image': {
      const imageKey = (str(parsed.image_key) || str(parsed.img_key)).trim()
      if (!imageKey) {
        return { templatedText: '[图片]', plainText: '[图片]', attachments: [] }
      }
      const token = makeAttachmentToken(nonce, 1)
      return {
        templatedText: token,
        plainText: '[图片]',
        attachments: [{ slotIndex: 1, token, resourceType: 'image', fileKey: imageKey }]
      }
    }
    case 'file': {
      const fileName = str(parsed.file_name).trim() || undefined
      const plainText = fileName ? `[文件: ${fileName}]` : '[文件]'
      const fileKey = str(parsed.file_key).trim()
      if (!fileKey) {
        return { templatedText: plainText, plainText, attachments: [] }
      }
      const token = makeAttachmentToken(nonce, 1)
      return {
        templatedText: token,
        plainText,
        attachments: [
          {
            slotIndex: 1,
            token,
            resourceType: 'file',
            fileKey,
            ...(fileName ? { fileName } : {})
          }
        ]
      }
    }
    default: {
      const plainText = describeMessageContent(messageType, rawContent)
      return { templatedText: plainText, plainText, attachments: [] }
    }
  }
}

/** Replaces Feishu mention placeholders (`@_user_1`) with `@DisplayName`. */
export function replaceMentionKeys(text: string, mentions: readonly LarkMention[] | undefined): string {
  if (!mentions || mentions.length === 0) return text
  const names = new Map(mentions.filter((m) => m.key && m.name).map((m) => [m.key, m.name!]))
  // Exact-token lookup so `@_user_1` never rewrites the prefix of `@_user_10`.
  return text.replace(/@_user_\d+/g, (key) => (names.has(key) ? `@${names.get(key)}` : key))
}

interface RawMessageItem {
  message_id?: string
  msg_type?: string
  create_time?: string
  deleted?: boolean
  upper_message_id?: string
  sender?: { id?: string; sender_type?: string }
  body?: { content?: string }
  mentions?: Array<{ key?: string; id?: string | { open_id?: string }; name?: string }>
}

/** Normalizes the `data.items` array of `GET /open-apis/im/v1/messages/:message_id`. */
export function parseRawMessageItems(rawItems: unknown): LarkMessageItem[] {
  if (!Array.isArray(rawItems)) return []
  const items: LarkMessageItem[] = []
  for (const entry of rawItems as unknown[]) {
    if (!isRecord(entry)) continue
    const raw = entry as RawMessageItem
    if (!raw.message_id) continue
    const created = Number(raw.create_time)
    items.push({
      messageId: raw.message_id,
      msgType: raw.msg_type ?? 'text',
      content: raw.body?.content ?? '',
      createTimeMs: Number.isFinite(created) ? created : 0,
      senderId: raw.sender?.id || undefined,
      senderType: raw.sender?.sender_type || undefined,
      upperMessageId: raw.upper_message_id || undefined,
      deleted: raw.deleted === true || undefined,
      mentions: (raw.mentions ?? []).map((m) => ({
        key: m.key ?? '',
        openId: typeof m.id === 'string' ? m.id : m.id?.open_id,
        name: m.name
      }))
    })
  }
  return items
}
