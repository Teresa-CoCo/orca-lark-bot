// Normalizes Feishu `card.action.trigger` callbacks received over the long connection.
//
// Over the persistent connection a card callback arrives as an ordinary `event` data frame whose
// payload is the schema 2.0 envelope `{ schema, header: { event_type: 'card.action.trigger' },
// event: { operator, action, context, token } }` (the official SDKs only dispatch `event` frames;
// the official Node SDK hands handlers the flattened `{ ...header, ...event }` object). The
// synchronous answer (toast / updated card) travels back base64-encoded in the ACK's `data`.
// Older `card` frames use the legacy flat shape (`open_id`, `open_message_id`, `action`); it is
// parsed too, best-effort.
import type { LarkCardAction, LarkCardActionResponse } from './types'

export const CARD_ACTION_EVENT_TYPE = 'card.action.trigger'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined
}

/** `action.value` may arrive as an object (schema 2.0) or a JSON string (legacy cards). */
function objectValue(value: unknown): Record<string, unknown> {
  if (isRecord(value)) return value
  if (typeof value === 'string' && value.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(value) as unknown
      if (isRecord(parsed)) return parsed
    } catch {
      // Not JSON: treated as no value.
    }
  }
  return {}
}

/** Event type of a raw payload (envelope or flattened), or undefined. */
export function cardPayloadEventType(raw: unknown): string | undefined {
  if (!isRecord(raw)) return undefined
  const header = isRecord(raw.header) ? raw.header : undefined
  return str(header?.event_type) ?? str(raw.event_type) ?? str(raw.type)
}

/**
 * Parses a card callback into a `LarkCardAction`, or null when it is not one (or carries no
 * operator, which no handler could authorize).
 */
export function parseCardActionEvent(raw: unknown): LarkCardAction | null {
  if (!isRecord(raw)) return null
  const header = isRecord(raw.header) ? raw.header : undefined
  const eventType = cardPayloadEventType(raw)
  // Schema 2.0 envelope: the body is under `event`; the flattened SDK shape has it at top level.
  const body = header && isRecord(raw.event) ? raw.event : raw
  const legacy = !eventType && ('open_message_id' in raw || 'open_id' in raw)
  if (eventType !== CARD_ACTION_EVENT_TYPE && !legacy) return null

  const operator = isRecord(body.operator) ? body.operator : undefined
  const operatorOpenId = str(operator?.open_id) ?? str(body.open_id)
  if (!operatorOpenId) return null
  const context = isRecord(body.context) ? body.context : undefined
  const action = isRecord(body.action) ? body.action : {}
  return {
    eventId: str(header?.event_id) ?? str(raw.event_id),
    operatorOpenId,
    messageId: str(context?.open_message_id) ?? str(body.open_message_id),
    chatId: str(context?.open_chat_id) ?? str(body.open_chat_id),
    tag: str(action.tag),
    name: str(action.name),
    value: objectValue(action.value),
    formValue: isRecord(action.form_value) ? action.form_value : undefined
  }
}

/** ACK payload for a card callback frame: `{ code, data: base64(JSON(response)) }`. */
export function encodeCardActionAck(code: number, response: LarkCardActionResponse | undefined): string {
  const hasBody = response && (response.toast || response.card)
  return JSON.stringify({
    code,
    headers: null,
    data: hasBody ? Buffer.from(JSON.stringify(response)).toString('base64') : null
  })
}

/** Toast shown when a click could not be processed at all (never includes internal details). */
export const CARD_ACTION_ERROR_RESPONSE: LarkCardActionResponse = {
  toast: { type: 'error', content: '处理失败，请稍后重试' }
}
