import { parseFeishuApiError, type FeishuOpenApiClient } from '../lark/openapi-client'
import type { ConnectionState } from '../types'

export interface McpToolDefinition {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

export const EXTENDED_API_TENANT_SCOPES: readonly string[] = [
  'im:chat:readonly',
  'im:chat:create',
  'im:chat.members:write_only',
  'im:chat.members:read',
  'contact:user.id:readonly',
  'contact:user.base:readonly'
]

const BOT_IDENTITY_PROPS = {
  bot_id: {
    type: 'string',
    description: 'Optional Feishu bot instance id from lark_api_list_bots (e.g. "default" or "fb_xxxxxxxx").'
  },
  app_id: {
    type: 'string',
    description: 'Optional Feishu app_id (e.g. "cli_xxxx") to select the Feishu bot identity.'
  },
  conversation_key: {
    type: 'string',
    description: 'Optional opaque conversation_key to automatically resolve the owning Feishu bot.'
  }
} as const

export const BRIDGE_MCP_TOOLS: readonly McpToolDefinition[] = [
  {
    name: 'lark_bridge_report_progress',
    description:
      'Report an interim progress update back to the Feishu card bound to `request_id`.',
    inputSchema: {
      type: 'object',
      properties: {
        request_id: { type: 'string', description: 'Opaque request_id from the Feishu webhook payload.' },
        text: { type: 'string', description: 'Concise progress update shown on the Feishu card.' },
        stage: { type: 'string', description: 'Optional short stage label (e.g. Analyzing, Testing).' }
      },
      required: ['request_id', 'text']
    }
  },
  {
    name: 'lark_bridge_complete',
    description:
      'Finish a Feishu request by delivering the final answer to the original Feishu message/thread bound to `request_id`. If the request already timed out, the answer is posted to the same conversation as a new message.',
    inputSchema: {
      type: 'object',
      properties: {
        request_id: { type: 'string', description: 'Opaque request_id from the Feishu webhook payload.' },
        answer: { type: 'string', description: 'Final Markdown answer to post back to Feishu.' }
      },
      required: ['request_id', 'answer']
    }
  },
  {
    name: 'lark_bridge_fail',
    description:
      'Mark a Feishu request as failed and show a clear error state on the Feishu card bound to `request_id`. If the request already timed out, the error is posted to the same conversation as a new message.',
    inputSchema: {
      type: 'object',
      properties: {
        request_id: { type: 'string', description: 'Opaque request_id from the Feishu webhook payload.' },
        error: { type: 'string', description: 'Human-readable failure reason.' }
      },
      required: ['request_id', 'error']
    }
  },
  {
    name: 'lark_bridge_notify',
    description:
      'Proactively send a new Markdown message to the Feishu conversation identified by `conversation_key`, at any time (no active request needed: after complete, timeout, or plugin restart). Only the paired Owner DM and exempt groups are reachable.',
    inputSchema: {
      type: 'object',
      properties: {
        conversation_key: {
          type: 'string',
          description: 'Opaque conversation_key from an earlier Feishu webhook payload.'
        },
        text: { type: 'string', description: 'Markdown message to post into that Feishu conversation.' }
      },
      required: ['conversation_key', 'text']
    }
  }
]

export const OPENAPI_MCP_TOOLS: readonly McpToolDefinition[] = [
  {
    name: 'lark_api_list_bots',
    description:
      'List all configured Feishu bot instances (bot_id, display name, app_id, domain, connection state, default Orca bot). Never exposes secrets or webhook URLs.',
    inputSchema: {
      type: 'object',
      properties: {},
      required: []
    }
  },
  {
    name: 'lark_chat_create',
    description:
      'Create a new Feishu group chat via POST /open-apis/im/v1/chats (requires tenant scope im:chat:create or im:chat).',
    inputSchema: {
      type: 'object',
      properties: {
        ...BOT_IDENTITY_PROPS,
        name: { type: 'string', description: 'Group chat name.' },
        description: { type: 'string', description: 'Optional group chat description.' },
        user_id_list: { type: 'array', items: { type: 'string' }, description: 'Optional initial member user IDs.' },
        bot_id_list: { type: 'array', items: { type: 'string' }, description: 'Optional initial bot app IDs.' },
        owner_id: { type: 'string', description: 'Optional group owner user ID.' },
        user_id_type: { type: 'string', description: 'User ID type: open_id (default), union_id, or user_id.' },
        chat_mode: { type: 'string', description: 'Chat mode (e.g. group).' },
        chat_type: { type: 'string', description: 'Chat type: private (default) or public.' },
        external: { type: 'boolean', description: 'Whether this is an external group chat.' }
      },
      required: ['name']
    }
  },
  {
    name: 'lark_chat_add_members',
    description:
      'Add users or bots to a Feishu group chat via POST /open-apis/im/v1/chats/:chat_id/members (requires im:chat.members:write_only or im:chat).',
    inputSchema: {
      type: 'object',
      properties: {
        ...BOT_IDENTITY_PROPS,
        chat_id: { type: 'string', description: 'Target group chat_id (e.g. oc_xxxx).' },
        id_list: { type: 'array', items: { type: 'string' }, description: 'Member IDs to add.' },
        member_id_type: { type: 'string', description: 'Member ID type: open_id (default), union_id, user_id, or app_id.' },
        succeed_type: { type: 'integer', description: 'Optional Feishu succeed_type (0, 1, or 2).' }
      },
      required: ['chat_id', 'id_list']
    }
  },
  {
    name: 'lark_chat_list',
    description:
      'List Feishu group chats that the bot belongs to via GET /open-apis/im/v1/chats (requires im:chat:readonly or im:chat).',
    inputSchema: {
      type: 'object',
      properties: {
        ...BOT_IDENTITY_PROPS,
        page_size: { type: 'integer', description: 'Page size (1-100, default 50).' },
        page_token: { type: 'string', description: 'Pagination token from previous response.' },
        sort_type: { type: 'string', description: 'Sort order (e.g. ByCreateTimeAsc, ByActiveTimeDesc).' }
      },
      required: []
    }
  },
  {
    name: 'lark_chat_get',
    description:
      'Get details of a Feishu group chat via GET /open-apis/im/v1/chats/:chat_id (requires im:chat:readonly or im:chat).',
    inputSchema: {
      type: 'object',
      properties: {
        ...BOT_IDENTITY_PROPS,
        chat_id: { type: 'string', description: 'Group chat_id (e.g. oc_xxxx).' },
        user_id_type: { type: 'string', description: 'User ID type for owner_id (open_id, union_id, user_id).' }
      },
      required: ['chat_id']
    }
  },
  {
    name: 'lark_chat_members',
    description:
      'List members of a Feishu group chat via GET /open-apis/im/v1/chats/:chat_id/members (requires im:chat.members:read, im:chat:readonly, or im:chat).',
    inputSchema: {
      type: 'object',
      properties: {
        ...BOT_IDENTITY_PROPS,
        chat_id: { type: 'string', description: 'Group chat_id (e.g. oc_xxxx).' },
        member_id_type: { type: 'string', description: 'Member ID type: open_id (default), union_id, or user_id.' },
        page_size: { type: 'integer', description: 'Page size (1-100).' },
        page_token: { type: 'string', description: 'Pagination token from previous response.' }
      },
      required: ['chat_id']
    }
  },
  {
    name: 'lark_message_send',
    description:
      'Send a message to a Feishu chat or user via POST /open-apis/im/v1/messages. Supports msg_type "text", "post", "interactive", or convenience "markdown" (auto-wrapped into a Feishu JSON 2.0 card).',
    inputSchema: {
      type: 'object',
      properties: {
        ...BOT_IDENTITY_PROPS,
        receive_id: { type: 'string', description: 'Destination chat_id, open_id, union_id, user_id, or email.' },
        receive_id_type: { type: 'string', description: 'Destination ID type (default "chat_id").' },
        msg_type: { type: 'string', description: 'Message type: text | post | interactive | markdown (default "text").' },
        content: { description: 'Message content (plain string, Markdown string, JSON string, or object).' },
        uuid: { type: 'string', description: 'Optional idempotency UUID (<= 50 chars).' }
      },
      required: ['receive_id', 'content']
    }
  },
  {
    name: 'lark_message_reply',
    description:
      'Reply to an existing Feishu message via POST /open-apis/im/v1/messages/:message_id/reply (supports reply_in_thread and msg_type "markdown").',
    inputSchema: {
      type: 'object',
      properties: {
        ...BOT_IDENTITY_PROPS,
        message_id: { type: 'string', description: 'Message ID to reply to (e.g. om_xxxx).' },
        msg_type: { type: 'string', description: 'Message type: text | post | interactive | markdown (default "text").' },
        content: { description: 'Reply content (plain string, Markdown string, JSON string, or object).' },
        reply_in_thread: { type: 'boolean', description: 'Whether to reply inside a Feishu thread.' },
        uuid: { type: 'string', description: 'Optional idempotency UUID (<= 50 chars).' }
      },
      required: ['message_id', 'content']
    }
  },
  {
    name: 'lark_user_batch_get_id',
    description:
      'Resolve Feishu user IDs from emails and/or mobile numbers via POST /open-apis/contact/v3/users/batch_get_id (requires contact:user.id:readonly).',
    inputSchema: {
      type: 'object',
      properties: {
        ...BOT_IDENTITY_PROPS,
        emails: { type: 'array', items: { type: 'string' }, description: 'List of user email addresses.' },
        mobiles: { type: 'array', items: { type: 'string' }, description: 'List of user mobile numbers.' },
        user_id_type: { type: 'string', description: 'Returned ID type: open_id (default), union_id, or user_id.' },
        include_resigned: { type: 'boolean', description: 'Include resigned users if true.' }
      },
      required: []
    }
  },
  {
    name: 'lark_user_get',
    description:
      'Get basic profile info for a Feishu user via GET /open-apis/contact/v3/users/:user_id (requires contact:user.base:readonly).',
    inputSchema: {
      type: 'object',
      properties: {
        ...BOT_IDENTITY_PROPS,
        user_id: { type: 'string', description: 'Target user ID.' },
        user_id_type: { type: 'string', description: 'User ID type: open_id (default), union_id, or user_id.' }
      },
      required: ['user_id']
    }
  }
]

export const ALL_MCP_TOOLS: readonly McpToolDefinition[] = [...BRIDGE_MCP_TOOLS, ...OPENAPI_MCP_TOOLS]

export interface PublicBotDescriptor {
  bot_id: string
  name: string
  app_id: string
  domain: string
  enabled: boolean
  configured: boolean
  connection_state: ConnectionState
  default_target_bot: string
}

export interface FeishuApiBotContext {
  descriptor: PublicBotDescriptor
  client: FeishuOpenApiClient | null
}

export interface FeishuMcpToolsProvider {
  listBots(): FeishuApiBotContext[]
  resolveBotIdByConversationKey(conversationKey: string): string | undefined
}

const TOOL_FALLBACK_SCOPES: Record<string, readonly string[]> = {
  lark_chat_create: ['im:chat:create'],
  lark_chat_add_members: ['im:chat.members:write_only'],
  lark_chat_list: ['im:chat:readonly'],
  lark_chat_get: ['im:chat:readonly'],
  lark_chat_members: ['im:chat.members:read', 'im:chat:readonly'],
  lark_message_send: ['im:message:send_as_bot'],
  lark_message_reply: ['im:message:send_as_bot'],
  lark_user_batch_get_id: ['contact:user.id:readonly'],
  lark_user_get: ['contact:user.base:readonly']
}

function readOptionalString(args: Record<string, unknown>, key: string): string | undefined {
  const val = args[key]
  if (typeof val !== 'string') return undefined
  const trimmed = val.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function readOptionalInt(args: Record<string, unknown>, key: string): number | undefined {
  const val = args[key]
  if (typeof val === 'number' && Number.isInteger(val)) return val
  return undefined
}

function readOptionalBool(args: Record<string, unknown>, key: string): boolean | undefined {
  const val = args[key]
  return typeof val === 'boolean' ? val : undefined
}

function readOptionalStringArray(args: Record<string, unknown>, key: string): string[] | undefined {
  const val = args[key]
  if (!Array.isArray(val)) return undefined
  return val
    .filter((item): item is string => typeof item === 'string')
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
}

export type ResolvedBotSelection =
  | { ok: true; bot: FeishuApiBotContext & { client: FeishuOpenApiClient } }
  | { ok: false; response: Record<string, unknown> }

/**
 * Resolves which Feishu bot credentials execute an OpenAPI MCP tool call:
 * 1) explicit `bot_id` -> 2) explicit `app_id` -> 3) `conversation_key` binding ->
 * 4) auto-select when exactly 1 configured bot exists -> 5) `ambiguous_bot` with `available_bots`.
 */
export function resolveFeishuBotForTool(
  args: Record<string, unknown>,
  provider: FeishuMcpToolsProvider
): ResolvedBotSelection {
  const all = provider.listBots()
  const available = all.map((b) => b.descriptor)
  const configured = all.filter((b) => b.descriptor.configured && b.client !== null)

  const botId = readOptionalString(args, 'bot_id')
  const appId = readOptionalString(args, 'app_id')
  const convKey = readOptionalString(args, 'conversation_key')

  const requireClient = (found: FeishuApiBotContext | undefined, label: string): ResolvedBotSelection => {
    if (!found) {
      return {
        ok: false,
        response: {
          ok: false,
          code: 'invalid_params',
          message: `Unknown Feishu bot (${label}). Pick one from available_bots.`,
          available_bots: available
        }
      }
    }
    if (!found.client) {
      return {
        ok: false,
        response: {
          ok: false,
          code: 'unavailable',
          bot_id: found.descriptor.bot_id,
          message: `Feishu bot "${found.descriptor.name}" (${found.descriptor.bot_id}) has no complete App ID / App Secret configured.`
        }
      }
    }
    return { ok: true, bot: found as FeishuApiBotContext & { client: FeishuOpenApiClient } }
  }

  if (botId) {
    return requireClient(
      all.find((b) => b.descriptor.bot_id === botId),
      `bot_id=${botId}`
    )
  }
  if (appId) {
    return requireClient(
      all.find((b) => b.descriptor.app_id === appId),
      `app_id=${appId}`
    )
  }
  if (convKey) {
    const resolvedId = provider.resolveBotIdByConversationKey(convKey)
    if (!resolvedId) {
      return {
        ok: false,
        response: {
          ok: false,
          code: 'not_found',
          message: 'Unknown conversation_key: cannot resolve owning Feishu bot. Pass bot_id or app_id explicitly.',
          available_bots: available
        }
      }
    }
    return requireClient(
      all.find((b) => b.descriptor.bot_id === resolvedId),
      `conversation_key->${resolvedId}`
    )
  }

  if (configured.length === 1) {
    return { ok: true, bot: configured[0] as FeishuApiBotContext & { client: FeishuOpenApiClient } }
  }
  if (configured.length === 0) {
    return {
      ok: false,
      response: {
        ok: false,
        code: 'unavailable',
        message: 'No Feishu bot with valid App ID & App Secret is configured in Lark Bot Bridge.',
        available_bots: available
      }
    }
  }
  return {
    ok: false,
    response: {
      ok: false,
      code: 'ambiguous_bot',
      message: `Multiple Feishu bots (${configured.length}) are configured. Specify bot_id, app_id, or conversation_key (call lark_api_list_bots to inspect available bots).`,
      available_bots: configured.map((b) => b.descriptor)
    }
  }
}

export function isOpenApiToolName(toolName: string): boolean {
  return OPENAPI_MCP_TOOLS.some((t) => t.name === toolName)
}

/** Executes one of the 10 Feishu OpenAPI MCP tools through the plugin's per-bot OpenAPI clients. */
export async function executeOpenApiMcpTool(
  toolName: string,
  args: Record<string, unknown>,
  provider: FeishuMcpToolsProvider
): Promise<Record<string, unknown>> {
  if (toolName === 'lark_api_list_bots') {
    return {
      ok: true,
      bots: provider.listBots().map((b) => b.descriptor)
    }
  }

  const selection = resolveFeishuBotForTool(args, provider)
  if (!selection.ok) {
    return selection.response
  }

  const { descriptor, client } = selection.bot
  const botId = descriptor.bot_id
  const invalid = (message: string) => ({ ok: false, code: 'invalid_params', bot_id: botId, message })

  try {
    switch (toolName) {
      case 'lark_chat_create': {
        const name = readOptionalString(args, 'name')
        if (!name) return invalid('Missing required string field: name')
        const data = await client.createChat({
          name,
          description: readOptionalString(args, 'description'),
          userIdList: readOptionalStringArray(args, 'user_id_list'),
          botIdList: readOptionalStringArray(args, 'bot_id_list'),
          ownerId: readOptionalString(args, 'owner_id'),
          userIdType: readOptionalString(args, 'user_id_type'),
          chatMode: readOptionalString(args, 'chat_mode'),
          chatType: readOptionalString(args, 'chat_type'),
          external: readOptionalBool(args, 'external')
        })
        return { ok: true, bot_id: botId, data }
      }

      case 'lark_chat_add_members': {
        const chatId = readOptionalString(args, 'chat_id')
        if (!chatId) return invalid('Missing required string field: chat_id')
        const idList = readOptionalStringArray(args, 'id_list')
        if (!idList || idList.length === 0) return invalid('Missing required non-empty string array: id_list')
        const data = await client.addChatMembers({
          chatId,
          idList,
          memberIdType: readOptionalString(args, 'member_id_type'),
          succeedType: readOptionalInt(args, 'succeed_type')
        })
        return { ok: true, bot_id: botId, data }
      }

      case 'lark_chat_list': {
        const pageSize = readOptionalInt(args, 'page_size')
        if (pageSize !== undefined && (pageSize < 1 || pageSize > 100)) {
          return invalid('page_size must be an integer between 1 and 100')
        }
        const data = await client.listChats({
          pageSize,
          pageToken: readOptionalString(args, 'page_token'),
          sortType: readOptionalString(args, 'sort_type')
        })
        return { ok: true, bot_id: botId, data }
      }

      case 'lark_chat_get': {
        const chatId = readOptionalString(args, 'chat_id')
        if (!chatId) return invalid('Missing required string field: chat_id')
        const data = await client.getChat({
          chatId,
          userIdType: readOptionalString(args, 'user_id_type')
        })
        return { ok: true, bot_id: botId, data }
      }

      case 'lark_chat_members': {
        const chatId = readOptionalString(args, 'chat_id')
        if (!chatId) return invalid('Missing required string field: chat_id')
        const pageSize = readOptionalInt(args, 'page_size')
        if (pageSize !== undefined && (pageSize < 1 || pageSize > 100)) {
          return invalid('page_size must be an integer between 1 and 100')
        }
        const data = await client.listChatMembers({
          chatId,
          memberIdType: readOptionalString(args, 'member_id_type'),
          pageSize,
          pageToken: readOptionalString(args, 'page_token')
        })
        return { ok: true, bot_id: botId, data }
      }

      case 'lark_message_send': {
        const receiveId = readOptionalString(args, 'receive_id')
        if (!receiveId) return invalid('Missing required string field: receive_id')
        if (args.content === undefined || args.content === null || (typeof args.content === 'string' && !args.content.trim())) {
          return invalid('Missing required field: content')
        }
        const data = await client.sendMessage({
          receiveId,
          receiveIdType: readOptionalString(args, 'receive_id_type'),
          msgType: readOptionalString(args, 'msg_type'),
          content: args.content,
          uuid: readOptionalString(args, 'uuid')
        })
        return { ok: true, bot_id: botId, data }
      }

      case 'lark_message_reply': {
        const messageId = readOptionalString(args, 'message_id')
        if (!messageId) return invalid('Missing required string field: message_id')
        if (args.content === undefined || args.content === null || (typeof args.content === 'string' && !args.content.trim())) {
          return invalid('Missing required field: content')
        }
        const data = await client.replyMessage({
          messageId,
          msgType: readOptionalString(args, 'msg_type'),
          content: args.content,
          replyInThread: readOptionalBool(args, 'reply_in_thread'),
          uuid: readOptionalString(args, 'uuid')
        })
        return { ok: true, bot_id: botId, data }
      }

      case 'lark_user_batch_get_id': {
        const emails = readOptionalStringArray(args, 'emails')
        const mobiles = readOptionalStringArray(args, 'mobiles')
        if ((!emails || emails.length === 0) && (!mobiles || mobiles.length === 0)) {
          return invalid('Provide at least one entry in emails or mobiles')
        }
        const data = await client.batchGetUserId({
          emails,
          mobiles,
          userIdType: readOptionalString(args, 'user_id_type'),
          includeResigned: readOptionalBool(args, 'include_resigned')
        })
        return { ok: true, bot_id: botId, data }
      }

      case 'lark_user_get': {
        const userId = readOptionalString(args, 'user_id')
        if (!userId) return invalid('Missing required string field: user_id')
        const data = await client.getUser({
          userId,
          userIdType: readOptionalString(args, 'user_id_type')
        })
        return { ok: true, bot_id: botId, data }
      }

      default:
        return { ok: false, code: 'unknown_tool', message: `Unknown OpenAPI tool: ${toolName}` }
    }
  } catch (err) {
    return parseFeishuApiError(err, {
      botId,
      domain: descriptor.domain,
      appId: descriptor.app_id,
      fallbackScopes: TOOL_FALLBACK_SCOPES[toolName]
    }) as unknown as Record<string, unknown>
  }
}
