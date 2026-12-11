import {
  assertSafePathSegment,
  FeishuOpenApiError,
  parseFeishuApiError,
  VALID_FEISHU_FILE_TYPES,
  type FeishuOpenApiClient
} from '../lark/openapi-client'
import type { DownloadedMessageResource, MediaResourceType } from '../lark/types'
import type { ConnectionState, ExemptGroupEntry, FeishuChatType } from '../types'
import { parseOrcaSessionIdHint } from './orca-session-client'

const TAKEOVER_MSG_TYPES = ['markdown', 'text', 'post', 'interactive'] as const

export interface McpToolDefinition {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

/**
 * Extended Feishu tenant scopes used by OpenAPI MCP tools (group management, message resource
 * viewing, file upload, and Contact v3 lookup). Combined with `GROUP_MSG_TENANT_SCOPE`
 * (`im:message.group_msg`) in the panel's one-click scope URL (11 scopes total).
 */
export const EXTENDED_API_TENANT_SCOPES: readonly string[] = [
  'im:chat:readonly',
  'im:chat:create',
  'im:chat.members:write_only',
  'im:chat.members:read',
  'im:message:readonly',
  'im:resource',
  'contact:contact.base:readonly',
  'contact:department.base:readonly',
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
      'Finish a Feishu request by delivering the final answer to the original Feishu message/thread bound to `request_id`. If the request already timed out, the timed-out card is updated in place and the answer is also posted as a new message (pass `patch_only: true` to update only the timed-out card in place with zero new messages).',
    inputSchema: {
      type: 'object',
      properties: {
        request_id: { type: 'string', description: 'Opaque request_id from the Feishu webhook payload.' },
        answer: { type: 'string', description: 'Final Markdown answer to post back to Feishu.' },
        patch_only: {
          type: 'boolean',
          description:
            'Optional (for already timed-out requests): when true, only PATCH the existing progress card in place without posting a new Feishu message.'
        }
      },
      required: ['request_id', 'answer']
    }
  },
  {
    name: 'lark_bridge_fail',
    description:
      'Mark a Feishu request as failed and show a clear error state on the Feishu card bound to `request_id`. If the request already timed out, the timed-out card is updated in place and the error is also posted as a new message (pass `patch_only: true` to update only the timed-out card in place with zero new messages).',
    inputSchema: {
      type: 'object',
      properties: {
        request_id: { type: 'string', description: 'Opaque request_id from the Feishu webhook payload.' },
        error: { type: 'string', description: 'Human-readable failure reason.' },
        patch_only: {
          type: 'boolean',
          description:
            'Optional (for already timed-out requests): when true, only PATCH the existing progress card in place without posting a new Feishu message.'
        }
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
  },
  {
    name: 'lark_bridge_takeover',
    description:
      'Proactively send a takeover summary message to a Feishu group or DM and atomically bind it to an existing Orca chat session so subsequent Feishu replies and lark_file_send route back to the same Orca session. Owner sessions only.',
    inputSchema: {
      type: 'object',
      properties: {
        bot_id: BOT_IDENTITY_PROPS.bot_id,
        app_id: BOT_IDENTITY_PROPS.app_id,
        receive_id: {
          type: 'string',
          description: 'Target Feishu group chat_id or DM ID (required unless alias chat_id is provided).'
        },
        chat_id: {
          type: 'string',
          description: 'Alias for receive_id (when both are provided, receive_id takes precedence).'
        },
        receive_id_type: {
          type: 'string',
          description: 'Destination ID type: chat_id (default), open_id, union_id, user_id, or email.'
        },
        content: {
          description: 'Takeover summary message content sent to Feishu (Markdown string, plain string, JSON string, or object).'
        },
        msg_type: {
          type: 'string',
          enum: [...TAKEOVER_MSG_TYPES],
          description: 'Message type: markdown (default) | text | post | interactive.'
        },
        orca_chat_id: {
          type: 'string',
          description: 'Optional Orca chat session UUID to bind (auto-resolved from x-orca-session-id header when omitted).'
        },
        target_bot: {
          type: 'string',
          description: 'Optional target Orca Bot name (defaults to the Feishu bot defaultTargetBot).'
        },
        chat_type: {
          type: 'string',
          enum: ['group', 'p2p'],
          description: 'Optional Feishu chat type: "group" or "p2p" (defaults to "group" when receive_id_type is "chat_id", else "p2p").'
        },
        uuid: { type: 'string', description: 'Optional idempotency UUID (<= 50 chars).' }
      },
      required: ['content']
    }
  }
]

export const OPENAPI_MCP_TOOLS: readonly McpToolDefinition[] = [
  {
    name: 'lark_api_list_bots',
    description:
      'List all configured Feishu bot instances (bot_id, display name, app_id, bot_open_id, domain, connection state, default Orca bot, Owner/exempt metadata). Never exposes secrets, webhook URLs, or Owner open_id.',
    inputSchema: {
      type: 'object',
      properties: {},
      required: []
    }
  },
  {
    name: 'lark_chat_create',
    description:
      'Create a new Feishu group chat via POST /open-apis/im/v1/chats (requires im:chat:create). Defaults to auto-including the paired Owner (`include_owner: true`), smartly resolves managed bots in `bot_id_list` (filtering out self app_id), and auto-adds the created group to exemptGroups (`auto_exempt: true`, Owner sessions only).',
    inputSchema: {
      type: 'object',
      properties: {
        ...BOT_IDENTITY_PROPS,
        name: { type: 'string', description: 'Group chat name.' },
        description: { type: 'string', description: 'Optional group chat description.' },
        user_id_list: { type: 'array', items: { type: 'string' }, description: 'Optional initial member user IDs.' },
        bot_id_list: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional initial bot app_ids, plugin bot_ids, or bot display names (self app_id is auto-filtered).'
        },
        owner_id: { type: 'string', description: 'Optional group owner user ID.' },
        user_id_type: { type: 'string', description: 'User ID type: open_id (default), union_id, or user_id.' },
        chat_mode: { type: 'string', description: 'Chat mode (e.g. group).' },
        chat_type: { type: 'string', description: 'Chat type: private (default) or public.' },
        external: { type: 'boolean', description: 'Whether this is an external group chat.' },
        include_owner: {
          type: 'boolean',
          description: 'Auto-include the bot paired Owner in user_id_list (default true).'
        },
        auto_exempt: {
          type: 'boolean',
          description:
            'Auto-add the created group to exemptGroups of the creator bot and invited managed bots (default true, Owner sessions only).'
        },
        allow_non_owner: {
          type: 'boolean',
          description:
            'Optional allowNonOwner setting for auto_exempt (defaults to true when external human users are invited, else false).'
        }
      },
      required: ['name']
    }
  },
  {
    name: 'lark_chat_add_members',
    description:
      'Add users and/or bots to a Feishu group chat via POST /open-apis/im/v1/chats/:chat_id/members (requires im:chat.members:write_only). Automatically splits human users and bot app_ids into separate Feishu requests, filters out self app_id, and syncs exemptGroups for invited managed bots (`auto_exempt: true`, Owner sessions only).',
    inputSchema: {
      type: 'object',
      properties: {
        ...BOT_IDENTITY_PROPS,
        chat_id: { type: 'string', description: 'Target group chat_id (e.g. oc_xxxx).' },
        id_list: {
          type: 'array',
          items: { type: 'string' },
          description: 'Legacy member IDs to add (compatible with member_id_type or auto-classified).'
        },
        user_id_list: {
          type: 'array',
          items: { type: 'string' },
          description: 'Human user IDs to add (sent with user_id_type, default open_id).'
        },
        bot_id_list: {
          type: 'array',
          items: { type: 'string' },
          description: 'Bot app_ids, plugin bot_ids, or bot names to add (sent with member_id_type=app_id; self auto-filtered).'
        },
        member_id_type: {
          type: 'string',
          description: 'Legacy member ID type for id_list: open_id (default), union_id, user_id, or app_id.'
        },
        user_id_type: {
          type: 'string',
          description: 'User ID type for user_id_list: open_id (default), union_id, or user_id.'
        },
        succeed_type: { type: 'integer', description: 'Optional Feishu succeed_type (0, 1, or 2).' },
        auto_exempt: {
          type: 'boolean',
          description:
            'Auto-add this chat_id to exemptGroups of successfully invited managed bots (default true, Owner sessions only).'
        },
        allow_non_owner: {
          type: 'boolean',
          description: 'Optional allowNonOwner override when syncing exemptGroups for invited managed bots.'
        }
      },
      required: ['chat_id']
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
      'Send a message to a Feishu chat or user via POST /open-apis/im/v1/messages. Supports msg_type "text", "post", "interactive", or convenience "markdown" (auto-wrapped into a Feishu JSON 2.0 card). Set bind_current_chat=true (Owner sessions only) to atomically bind the sent message to an Orca chat session.',
    inputSchema: {
      type: 'object',
      properties: {
        ...BOT_IDENTITY_PROPS,
        receive_id: { type: 'string', description: 'Destination chat_id, open_id, union_id, user_id, or email.' },
        receive_id_type: { type: 'string', description: 'Destination ID type (default "chat_id").' },
        msg_type: { type: 'string', description: 'Message type: text | post | interactive | markdown (default "text").' },
        content: { description: 'Message content (plain string, Markdown string, JSON string, or object).' },
        uuid: { type: 'string', description: 'Optional idempotency UUID (<= 50 chars).' },
        bind_current_chat: {
          type: 'boolean',
          description: 'When true (Owner sessions only), atomically bind the sent message to an Orca chat session.'
        },
        orca_chat_id: {
          type: 'string',
          description: 'Optional Orca chat session UUID when bind_current_chat=true (auto-resolved from x-orca-session-id header when omitted).'
        },
        target_bot: {
          type: 'string',
          description: 'Optional target Orca Bot name when bind_current_chat=true (defaults to the Feishu bot defaultTargetBot).'
        },
        chat_type: {
          type: 'string',
          enum: ['group', 'p2p'],
          description: 'Optional Feishu chat type ("group" | "p2p") when bind_current_chat=true.'
        }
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
    name: 'lark_file_send',
    description:
      'Upload a local file (<= 30 MB) via POST /open-apis/im/v1/files and send it as a Feishu file message (`msg_type: "file"`, requires im:resource). Supports explicit receive_id / reply_to_message_id or automatic target resolution from conversation_key, optional caption text, and strict Owner-only caller authorization.',
    inputSchema: {
      type: 'object',
      properties: {
        ...BOT_IDENTITY_PROPS,
        file_path: { type: 'string', description: 'Absolute local path of the file to upload and send (max 30 MB).' },
        file_name: { type: 'string', description: 'Optional display file name (defaults to basename of file_path).' },
        file_type: {
          type: 'string',
          enum: [...VALID_FEISHU_FILE_TYPES],
          description: 'Optional Feishu file_type (opus | mp4 | pdf | doc | xls | ppt | stream); auto-inferred from extension if omitted.'
        },
        receive_id: {
          type: 'string',
          description: 'Destination chat_id, open_id, user_id, union_id, or email (optional when conversation_key or reply_to_message_id is set).'
        },
        receive_id_type: {
          type: 'string',
          description: 'Destination ID type: chat_id (default), open_id, user_id, union_id, or email.'
        },
        reply_to_message_id: {
          type: 'string',
          description: 'Optional Feishu message_id (om_...) to reply to with this file.'
        },
        reply_in_thread: {
          type: 'boolean',
          description: 'Whether to reply inside the thread when replying to a message.'
        },
        caption: {
          type: 'string',
          description: 'Optional short explanatory text message sent alongside the file attachment.'
        }
      },
      required: ['file_path']
    }
  },
  {
    name: 'lark_message_resource_get',
    description:
      'Download a Feishu message image or file attachment on demand via GET /open-apis/im/v1/messages/:message_id/resources/:file_key?type=image|file into the plugin local media cache (<= 20 MB, 0o600) and return its resolved absolute local_path (requires im:message:readonly or im:message). Owner sessions only.',
    inputSchema: {
      type: 'object',
      properties: {
        ...BOT_IDENTITY_PROPS,
        message_id: { type: 'string', description: 'Feishu message_id (e.g. om_xxxx) containing the resource.' },
        file_key: { type: 'string', description: 'Feishu image_key or file_key of the attachment.' },
        type: {
          type: 'string',
          enum: ['image', 'file'],
          description: 'Resource type: "image" or "file".'
        },
        file_name: {
          type: 'string',
          description: 'Optional display filename hint (sanitized; target directory is always managed by the plugin).'
        }
      },
      required: ['message_id', 'file_key', 'type']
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
  },
  {
    name: 'lark_contact_list_departments',
    description:
      'List Feishu organization departments via GET /open-apis/contact/v3/departments/:department_id/children using tenant_access_token (auto-falls back to contact/v3/scopes on 40003/40004 partial contact authority).',
    inputSchema: {
      type: 'object',
      properties: {
        ...BOT_IDENTITY_PROPS,
        department_id: { type: 'string', description: 'Parent department ID (default "0" for root).' },
        department_id_type: {
          type: 'string',
          description: 'Department ID type: open_department_id (default) or department_id.'
        },
        fetch_child: { type: 'boolean', description: 'Whether to recursively fetch child departments (default true).' },
        page_size: { type: 'integer', description: 'Page size (1-50, default 50).' },
        page_token: { type: 'string', description: 'Pagination token from previous response.' }
      },
      required: []
    }
  },
  {
    name: 'lark_contact_list_users',
    description:
      'List or search Feishu users in departments via Contact v3 (`find_by_department` + bounded recursive scan + `contact/v3/scopes` fallback) using tenant_access_token. Supports case-insensitive `query` filtering by name, en_name, nickname, or email.',
    inputSchema: {
      type: 'object',
      properties: {
        ...BOT_IDENTITY_PROPS,
        department_id: { type: 'string', description: 'Department ID to query (default "0" for root).' },
        department_id_type: {
          type: 'string',
          description: 'Department ID type: open_department_id (default) or department_id.'
        },
        user_id_type: { type: 'string', description: 'Returned user ID type: open_id (default), union_id, or user_id.' },
        query: {
          type: 'string',
          description: 'Optional case-insensitive keyword filter matching name, en_name, nickname, or email.'
        },
        include_sub_departments: {
          type: 'boolean',
          description: 'Whether to scan sub-departments (defaults to true when query is provided, false otherwise).'
        },
        page_size: { type: 'integer', description: 'Page size per API call (1-50, default 50).' },
        page_token: { type: 'string', description: 'Pagination token (direct single-department mode only).' },
        max_results: { type: 'integer', description: 'Maximum returned users in recursive/query mode (default 50, max 200).' }
      },
      required: []
    }
  },
  {
    name: 'lark_exempt_groups_list',
    description:
      'List exempt (allowlisted) groups and non-@ thread auto-reply settings for one or all configured Feishu bots. Owner sessions only.',
    inputSchema: {
      type: 'object',
      properties: {
        ...BOT_IDENTITY_PROPS
      },
      required: []
    }
  },
  {
    name: 'lark_exempt_groups_update',
    description:
      'Dynamically add, remove, or update exempt groups and/or bot-level non-@ thread auto-reply (`auto_reply_threads`) across one or more Feishu bots, persisting atomically and refreshing the Orca sidebar panel. Owner sessions only.',
    inputSchema: {
      type: 'object',
      properties: {
        ...BOT_IDENTITY_PROPS,
        action: {
          type: 'string',
          enum: ['add', 'remove', 'update'],
          description: 'Operation: "add", "remove", or "update".'
        },
        bot_ids: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional list of Feishu bot_ids, app_ids, or names to update together.'
        },
        all_bots: {
          type: 'boolean',
          description: 'When true, apply this update to all configured Feishu bots.'
        },
        chat_id: {
          type: 'string',
          description: 'Target Feishu group chat_id (oc_...). Required for add/remove and group property updates.'
        },
        label: { type: 'string', description: 'Optional group display label/note.' },
        name: { type: 'string', description: 'Alias for label (group display name/note).' },
        allow_non_owner: {
          type: 'boolean',
          description: 'Whether non-owner group members may trigger the bot in this exempt group.'
        },
        auto_reply_threads: {
          type: 'boolean',
          description: 'Bot-level toggle for continuing exempt-group threads without @mentioning.'
        }
      },
      required: ['action']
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
  bot_open_id?: string
  bot_name?: string
  has_owner?: boolean
  allow_group_thread_without_mention?: boolean
  exempt_groups_count?: number
}

export interface FeishuApiBotContext {
  descriptor: PublicBotDescriptor
  client: FeishuOpenApiClient | null
  /** Internal-only paired Owner IDs (never exposed in `lark_api_list_bots`). */
  ownerOpenId?: string
  ownerUnionId?: string
  /** Internal-only exempt groups snapshot for auto-exempt smart defaults. */
  exemptGroups?: readonly ExemptGroupEntry[]
}

export interface McpToolExecutionMeta {
  orcaSessionIdHint?: string
}

export interface ExemptGroupSummaryItem {
  chat_id: string
  name?: string
  allow_non_owner: boolean
  added_at: number
}

export interface BotExemptGroupsSummary {
  bot_id: string
  name: string
  app_id: string
  allow_group_thread_without_mention: boolean
  exempt_groups: ExemptGroupSummaryItem[]
}

export interface ConversationFileTarget {
  botId: string
  receiveId: string
  receiveIdType: 'chat_id' | 'open_id'
  replyToMessageId?: string
  replyInThread: boolean
  isOwnerDm?: boolean
}

export interface OutboundTakeoverBindingInput {
  feishuBotId: string
  chatId: string
  chatType: FeishuChatType
  messageId: string
  rootId?: string
  threadId?: string
  orcaChatId: string
  targetBot?: string
}

export interface OutboundTakeoverBindingResult {
  conversationKey: string
  targetBot: string
  chatId: string
  rootMessageId: string
  threadId?: string
  isExemptGroup: boolean
}

export interface FeishuMcpToolsProvider {
  listBots(): FeishuApiBotContext[]
  resolveBotIdByConversationKey(conversationKey: string): string | undefined
  getSharedOwnerUnionId?: () => string | undefined
  authorizeManagementAction?: (
    args: Record<string, unknown>,
    meta?: McpToolExecutionMeta
  ) => Promise<{ allowed: true } | { allowed: false; reason: string; message: string }>
  listExemptGroups?: (botIds?: string[]) => BotExemptGroupsSummary[]
  mutateExemptGroups?: (input: {
    action: 'add' | 'remove' | 'update'
    botIds: string[]
    chatId?: string
    name?: string
    allowNonOwner?: boolean
    autoReplyThreads?: boolean
    preserveExistingOnAdd?: boolean
  }) => Promise<{
    ok: true
    updated_bot_ids: string[]
    bots: BotExemptGroupsSummary[]
  }>
  resolveConversationTarget?: (conversationKey: string) => ConversationFileTarget | null
  recordOutboundAnchors?: (
    conversationKey: string,
    reply: { messageId: string; rootId?: string; threadId?: string }
  ) => Promise<void>
  registerOutboundTakeoverBinding?: (
    input: OutboundTakeoverBindingInput
  ) => Promise<OutboundTakeoverBindingResult>
  downloadMessageResourceToCache?: (input: {
    client: FeishuOpenApiClient
    messageId: string
    fileKey: string
    type: MediaResourceType
    fileName?: string
  }) => Promise<DownloadedMessageResource>
}

const TOOL_FALLBACK_SCOPES: Record<string, readonly string[]> = {
  lark_bridge_takeover: ['im:message:send_as_bot'],
  lark_chat_create: ['im:chat:create'],
  lark_chat_add_members: ['im:chat.members:write_only'],
  lark_chat_list: ['im:chat:readonly'],
  lark_chat_get: ['im:chat:readonly'],
  lark_chat_members: ['im:chat.members:read', 'im:chat:readonly'],
  lark_message_send: ['im:message:send_as_bot'],
  lark_message_reply: ['im:message:send_as_bot'],
  lark_file_send: ['im:resource', 'im:message', 'im:message:send_as_bot'],
  lark_message_resource_get: ['im:message:readonly', 'im:resource'],
  lark_user_batch_get_id: ['contact:user.id:readonly'],
  lark_user_get: ['contact:user.base:readonly'],
  lark_contact_list_departments: ['contact:contact.base:readonly', 'contact:department.base:readonly'],
  lark_contact_list_users: ['contact:contact.base:readonly', 'contact:user.base:readonly']
}

const CONTACT_SCOPE_LIMITED_CODES = new Set([40003, 40004])
const MAX_CONTACT_DEPT_PAGES = 4
const MAX_CONTACT_USER_PAGES = 30
const MAX_CONTACT_SCOPE_DIRECT_USERS = 20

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

function dedupeStrings(values: readonly string[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of values) {
    const clean = raw.trim()
    if (!clean || seen.has(clean)) continue
    seen.add(clean)
    out.push(clean)
  }
  return out
}

function isContactScopeAuthorityError(err: unknown): boolean {
  return err instanceof FeishuOpenApiError && err.feishuCode !== undefined && CONTACT_SCOPE_LIMITED_CODES.has(err.feishuCode)
}

function projectContactUser(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  const strFields = [
    'open_id',
    'union_id',
    'user_id',
    'name',
    'en_name',
    'nickname',
    'email',
    'enterprise_email',
    'job_title'
  ] as const
  for (const key of strFields) {
    const val = raw[key]
    if (typeof val === 'string' && val.trim().length > 0) {
      out[key] = val.trim()
    }
  }
  if (Array.isArray(raw.department_ids)) {
    const depts = raw.department_ids.filter((d): d is string => typeof d === 'string' && d.trim().length > 0)
    if (depts.length > 0) out.department_ids = depts
  }
  return out
}

function matchesUserQuery(raw: Record<string, unknown>, queryLower: string): boolean {
  const fields = ['name', 'en_name', 'nickname', 'email', 'enterprise_email'] as const
  for (const key of fields) {
    const val = raw[key]
    if (typeof val === 'string' && val.toLowerCase().includes(queryLower)) {
      return true
    }
  }
  return false
}

function contactUserDedupKey(raw: Record<string, unknown>): string | null {
  for (const key of ['open_id', 'user_id', 'union_id', 'email'] as const) {
    const val = raw[key]
    if (typeof val === 'string' && val.trim().length > 0) return `${key}:${val.trim()}`
  }
  return null
}

/**
 * Resolves a single bot identifier (`app_id`, `bot_id`, unique `name`, or unique `default_target_bot`)
 * against the plugin's managed bots.
 */
function matchManagedBotToken(
  token: string,
  allBots: readonly FeishuApiBotContext[]
): { kind: 'matched'; bot: FeishuApiBotContext } | { kind: 'ambiguous'; matches: FeishuApiBotContext[] } | { kind: 'none' } {
  const clean = token.trim()
  const byApp = allBots.find((b) => b.descriptor.app_id && b.descriptor.app_id === clean)
  if (byApp) return { kind: 'matched', bot: byApp }
  const byId = allBots.find((b) => b.descriptor.bot_id === clean)
  if (byId) return { kind: 'matched', bot: byId }

  const lower = clean.toLowerCase()
  const byName = allBots.filter((b) => b.descriptor.name.trim().toLowerCase() === lower)
  if (byName.length === 1) return { kind: 'matched', bot: byName[0] }
  if (byName.length > 1) return { kind: 'ambiguous', matches: byName }

  const byTarget = allBots.filter((b) => b.descriptor.default_target_bot.trim().toLowerCase() === lower)
  if (byTarget.length === 1) return { kind: 'matched', bot: byTarget[0] }
  if (byTarget.length > 1) return { kind: 'ambiguous', matches: byTarget }

  return { kind: 'none' }
}

export type BotIdListResolution =
  | {
      ok: true
      appIds: string[]
      managedBotIds: string[]
      managedByAppId: Map<string, FeishuApiBotContext>
      skippedSelf: boolean
    }
  | {
      ok: false
      message: string
      available_bots: PublicBotDescriptor[]
    }

/**
 * Resolves `bot_id_list` tokens (supporting Feishu `app_id`, plugin `bot_id`, display `name`, or
 * `default_target_bot`) to Feishu `app_id`s, preserving external `cli_...` app_ids and filtering
 * out the calling bot's own `selfAppId` (Feishu rejects adding a bot to a chat as itself).
 */
export function resolveBotIdsToAppIds(
  rawList: readonly string[],
  allBots: readonly FeishuApiBotContext[],
  selfAppId: string
): BotIdListResolution {
  const appIds: string[] = []
  const managedBotIds: string[] = []
  const managedByAppId = new Map<string, FeishuApiBotContext>()
  const seenAppIds = new Set<string>()
  const seenManagedIds = new Set<string>()
  let skippedSelf = false
  const available = allBots.map((b) => b.descriptor)
  const cleanSelf = selfAppId.trim()

  for (const raw of rawList) {
    const token = raw.trim()
    if (!token) continue
    const match = matchManagedBotToken(token, allBots)
    if (match.kind === 'ambiguous') {
      return {
        ok: false,
        message: `Ambiguous bot identifier "${token}" matches multiple configured bots. Use bot_id or app_id instead.`,
        available_bots: available
      }
    }
    if (match.kind === 'matched') {
      const appId = match.bot.descriptor.app_id.trim()
      if (!appId) {
        return {
          ok: false,
          message: `Managed Feishu bot "${match.bot.descriptor.name}" (${match.bot.descriptor.bot_id}) has no App ID configured.`,
          available_bots: available
        }
      }
      if (cleanSelf && appId === cleanSelf) {
        skippedSelf = true
        continue
      }
      if (!seenAppIds.has(appId)) {
        seenAppIds.add(appId)
        appIds.push(appId)
      }
      if (!seenManagedIds.has(match.bot.descriptor.bot_id)) {
        seenManagedIds.add(match.bot.descriptor.bot_id)
        managedBotIds.push(match.bot.descriptor.bot_id)
      }
      managedByAppId.set(appId, match.bot)
      continue
    }
    if (/^cli_[A-Za-z0-9_-]+$/.test(token)) {
      if (cleanSelf && token === cleanSelf) {
        skippedSelf = true
        continue
      }
      if (!seenAppIds.has(token)) {
        seenAppIds.add(token)
        appIds.push(token)
      }
      continue
    }
    return {
      ok: false,
      message: `Unable to resolve bot identifier "${token}". Pass a Feishu app_id (cli_...), plugin bot_id, or unique bot name from lark_api_list_bots.`,
      available_bots: available
    }
  }

  return { ok: true, appIds, managedBotIds, managedByAppId, skippedSelf }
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

/** Resolves one or more managed bot IDs for management tools (does not require live OpenAPI credentials). */
function resolveManagementTargetBots(
  args: Record<string, unknown>,
  provider: FeishuMcpToolsProvider,
  options: { allowAllWhenOmitted?: boolean } = {}
): { ok: true; botIds: string[] } | { ok: false; response: Record<string, unknown> } {
  const all = provider.listBots()
  const available = all.map((b) => b.descriptor)
  if (all.length === 0) {
    return {
      ok: false,
      response: { ok: false, code: 'unavailable', message: 'No Feishu bot is configured.', available_bots: [] }
    }
  }

  if (readOptionalBool(args, 'all_bots') === true) {
    return { ok: true, botIds: all.map((b) => b.descriptor.bot_id) }
  }

  const botIdsArg = readOptionalStringArray(args, 'bot_ids')
  if (botIdsArg && botIdsArg.length > 0) {
    const resolved: string[] = []
    for (const token of botIdsArg) {
      const m = matchManagedBotToken(token, all)
      if (m.kind === 'ambiguous') {
        return {
          ok: false,
          response: {
            ok: false,
            code: 'invalid_params',
            message: `Ambiguous bot identifier "${token}" in bot_ids. Use bot_id or app_id.`,
            available_bots: available
          }
        }
      }
      if (m.kind === 'none') {
        return {
          ok: false,
          response: {
            ok: false,
            code: 'invalid_params',
            message: `Unknown Feishu bot "${token}" in bot_ids.`,
            available_bots: available
          }
        }
      }
      if (!resolved.includes(m.bot.descriptor.bot_id)) {
        resolved.push(m.bot.descriptor.bot_id)
      }
    }
    return { ok: true, botIds: resolved }
  }

  const botId = readOptionalString(args, 'bot_id')
  const appId = readOptionalString(args, 'app_id')
  const convKey = readOptionalString(args, 'conversation_key')

  if (botId) {
    const found = all.find((b) => b.descriptor.bot_id === botId)
    if (!found) {
      return {
        ok: false,
        response: {
          ok: false,
          code: 'invalid_params',
          message: `Unknown Feishu bot (bot_id=${botId}).`,
          available_bots: available
        }
      }
    }
    return { ok: true, botIds: [found.descriptor.bot_id] }
  }
  if (appId) {
    const found = all.find((b) => b.descriptor.app_id === appId)
    if (!found) {
      return {
        ok: false,
        response: {
          ok: false,
          code: 'invalid_params',
          message: `Unknown Feishu bot (app_id=${appId}).`,
          available_bots: available
        }
      }
    }
    return { ok: true, botIds: [found.descriptor.bot_id] }
  }
  if (convKey) {
    const resolvedId = provider.resolveBotIdByConversationKey(convKey)
    if (!resolvedId || !all.some((b) => b.descriptor.bot_id === resolvedId)) {
      return {
        ok: false,
        response: {
          ok: false,
          code: 'not_found',
          message: 'Unknown conversation_key: cannot resolve owning Feishu bot.',
          available_bots: available
        }
      }
    }
    return { ok: true, botIds: [resolvedId] }
  }

  if (options.allowAllWhenOmitted) {
    return { ok: true, botIds: all.map((b) => b.descriptor.bot_id) }
  }
  if (all.length === 1) {
    return { ok: true, botIds: [all[0].descriptor.bot_id] }
  }
  return {
    ok: false,
    response: {
      ok: false,
      code: 'ambiguous_bot',
      message: `Multiple Feishu bots (${all.length}) are configured. Specify bot_id, app_id, conversation_key, bot_ids, or all_bots=true.`,
      available_bots: available
    }
  }
}

export function isOpenApiToolName(toolName: string): boolean {
  return OPENAPI_MCP_TOOLS.some((t) => t.name === toolName)
}

async function authorizeIfSupported(
  args: Record<string, unknown>,
  provider: FeishuMcpToolsProvider,
  meta?: McpToolExecutionMeta
): Promise<{ allowed: true } | { allowed: false; reason: string; message: string }> {
  if (!provider.authorizeManagementAction) return { allowed: true }
  return provider.authorizeManagementAction(args, meta)
}

function readNonEmptyField(obj: Record<string, unknown>, key: string): string | undefined {
  const val = obj[key]
  if (typeof val !== 'string') return undefined
  const trimmed = val.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function resolveTakeoverOrcaChatId(
  args: Record<string, unknown>,
  meta?: McpToolExecutionMeta
): { ok: true; orcaChatId: string } | { ok: false; message: string } {
  if (args.orca_chat_id !== undefined && args.orca_chat_id !== null) {
    if (typeof args.orca_chat_id !== 'string') {
      return { ok: false, message: 'Invalid orca_chat_id: expected an Orca session UUID string.' }
    }
    const trimmed = args.orca_chat_id.trim()
    if (trimmed.length > 0) {
      const parsed = parseOrcaSessionIdHint(trimmed)
      if (!parsed) {
        return {
          ok: false,
          message: 'Invalid orca_chat_id: must be a valid UUID (optionally prefixed with orca_session_id:).'
        }
      }
      return { ok: true, orcaChatId: parsed }
    }
  }
  const fromHeader = parseOrcaSessionIdHint(meta?.orcaSessionIdHint)
  if (!fromHeader) {
    return {
      ok: false,
      message:
        'Missing or invalid orca_chat_id: pass a valid Orca session UUID in orca_chat_id or call from an Orca session carrying x-orca-session-id.'
    }
  }
  return { ok: true, orcaChatId: fromHeader }
}

function resolveTakeoverChatType(
  args: Record<string, unknown>,
  receiveIdType: string
): { ok: true; chatType: FeishuChatType } | { ok: false; message: string } {
  if (args.chat_type !== undefined && args.chat_type !== null) {
    const raw = readOptionalString(args, 'chat_type')
    if (raw !== 'group' && raw !== 'p2p') {
      return { ok: false, message: 'Invalid chat_type: must be "group" or "p2p".' }
    }
    return { ok: true, chatType: raw }
  }
  return { ok: true, chatType: receiveIdType === 'chat_id' ? 'group' : 'p2p' }
}

/** Executes one of the Feishu OpenAPI, management, or outbound takeover MCP tools. */
export async function executeOpenApiMcpTool(
  toolName: string,
  args: Record<string, unknown>,
  provider: FeishuMcpToolsProvider,
  meta?: McpToolExecutionMeta
): Promise<Record<string, unknown>> {
  if (toolName === 'lark_api_list_bots') {
    return {
      ok: true,
      bots: provider.listBots().map((b) => b.descriptor)
    }
  }

  // Management tools: strictly Owner-only (4-layer caller authorization) and do not require Feishu API creds.
  if (toolName === 'lark_exempt_groups_list') {
    const auth = await authorizeIfSupported(args, provider, meta)
    if (!auth.allowed) {
      return { ok: false, code: 'forbidden', reason: auth.reason, message: auth.message }
    }
    if (!provider.listExemptGroups) {
      return { ok: false, code: 'unavailable', message: 'Exempt group listing is unavailable in this runtime.' }
    }
    const target = resolveManagementTargetBots(args, provider, { allowAllWhenOmitted: true })
    if (!target.ok) return target.response
    const hasFilter = Boolean(
      readOptionalString(args, 'bot_id') ||
        readOptionalString(args, 'app_id') ||
        readOptionalString(args, 'conversation_key')
    )
    return {
      ok: true,
      bots: provider.listExemptGroups(hasFilter ? target.botIds : undefined)
    }
  }

  if (toolName === 'lark_exempt_groups_update') {
    const auth = await authorizeIfSupported(args, provider, meta)
    if (!auth.allowed) {
      return { ok: false, code: 'forbidden', reason: auth.reason, message: auth.message }
    }
    if (!provider.mutateExemptGroups) {
      return { ok: false, code: 'unavailable', message: 'Exempt group updates are unavailable in this runtime.' }
    }
    const action = readOptionalString(args, 'action')
    if (action !== 'add' && action !== 'remove' && action !== 'update') {
      return { ok: false, code: 'invalid_params', message: 'action must be one of: "add", "remove", "update"' }
    }
    const chatId = readOptionalString(args, 'chat_id')
    const label = readOptionalString(args, 'label') ?? readOptionalString(args, 'name')
    const allowNonOwner = readOptionalBool(args, 'allow_non_owner')
    const autoReplyThreads = readOptionalBool(args, 'auto_reply_threads')

    if ((action === 'add' || action === 'remove') && !chatId) {
      return { ok: false, code: 'invalid_params', message: `chat_id is required for action="${action}"` }
    }
    if (action === 'update' && !chatId && autoReplyThreads === undefined) {
      return {
        ok: false,
        code: 'invalid_params',
        message: 'For action="update", provide chat_id (to update group properties) and/or auto_reply_threads.'
      }
    }
    if (action === 'update' && chatId && label === undefined && allowNonOwner === undefined && autoReplyThreads === undefined) {
      return {
        ok: false,
        code: 'invalid_params',
        message: 'Provide at least one field to update: label/name, allow_non_owner, or auto_reply_threads.'
      }
    }

    const target = resolveManagementTargetBots(args, provider)
    if (!target.ok) return target.response

    const res = await provider.mutateExemptGroups({
      action,
      botIds: target.botIds,
      chatId,
      name: label,
      allowNonOwner,
      autoReplyThreads
    })
    return {
      ok: true,
      action,
      updated_bot_ids: res.updated_bot_ids,
      bots: res.bots
    }
  }

  // `lark_file_send`, `lark_message_resource_get`, `lark_bridge_takeover`, and
  // `lark_message_send({ bind_current_chat: true })` require Owner caller authorization
  // BEFORE touching local files or making any Feishu API call.
  const bindCurrentChat = toolName === 'lark_message_send' && readOptionalBool(args, 'bind_current_chat') === true
  if (
    toolName === 'lark_file_send' ||
    toolName === 'lark_message_resource_get' ||
    toolName === 'lark_bridge_takeover' ||
    bindCurrentChat
  ) {
    const auth = await authorizeIfSupported(args, provider, meta)
    if (!auth.allowed) {
      return { ok: false, code: 'forbidden', reason: auth.reason, message: auth.message }
    }
  }

  let validatedTakeover:
    | {
        receiveId: string
        receiveIdType: string
        msgType: string
        orcaChatId: string
        chatType: FeishuChatType
        targetBot?: string
        uuid?: string
      }
    | undefined

  if (toolName === 'lark_bridge_takeover') {
    const receiveId = readOptionalString(args, 'receive_id') ?? readOptionalString(args, 'chat_id')
    if (!receiveId) {
      return {
        ok: false,
        code: 'invalid_argument',
        message: 'Missing required string field: receive_id (or alias chat_id)'
      }
    }
    if (args.content === undefined || args.content === null || (typeof args.content === 'string' && !args.content.trim())) {
      return { ok: false, code: 'invalid_argument', message: 'Missing required field: content' }
    }
    const receiveIdType = readOptionalString(args, 'receive_id_type') ?? 'chat_id'
    const rawMsgType = readOptionalString(args, 'msg_type')
    const normalizedMsgType = (rawMsgType ?? 'markdown').toLowerCase()
    if (!(TAKEOVER_MSG_TYPES as readonly string[]).includes(normalizedMsgType)) {
      return {
        ok: false,
        code: 'invalid_argument',
        message: `Invalid msg_type "${rawMsgType}": must be one of markdown, text, post, interactive.`
      }
    }
    const chatTypeRes = resolveTakeoverChatType(args, receiveIdType)
    if (!chatTypeRes.ok) {
      return { ok: false, code: 'invalid_argument', message: chatTypeRes.message }
    }
    const orcaChatRes = resolveTakeoverOrcaChatId(args, meta)
    if (!orcaChatRes.ok) {
      return { ok: false, code: 'invalid_argument', message: orcaChatRes.message }
    }
    if (!provider.registerOutboundTakeoverBinding) {
      return {
        ok: false,
        code: 'unavailable',
        message: 'Outbound takeover binding is unavailable in this runtime.'
      }
    }
    validatedTakeover = {
      receiveId,
      receiveIdType,
      msgType: normalizedMsgType,
      orcaChatId: orcaChatRes.orcaChatId,
      chatType: chatTypeRes.chatType,
      targetBot: readOptionalString(args, 'target_bot'),
      uuid: readOptionalString(args, 'uuid')
    }
  } else if (bindCurrentChat) {
    const receiveIdType = readOptionalString(args, 'receive_id_type') ?? 'chat_id'
    const chatTypeRes = resolveTakeoverChatType(args, receiveIdType)
    if (!chatTypeRes.ok) {
      return { ok: false, code: 'invalid_argument', message: chatTypeRes.message }
    }
    const orcaChatRes = resolveTakeoverOrcaChatId(args, meta)
    if (!orcaChatRes.ok) {
      return { ok: false, code: 'invalid_argument', message: orcaChatRes.message }
    }
    if (!provider.registerOutboundTakeoverBinding) {
      return {
        ok: false,
        code: 'unavailable',
        message: 'Outbound takeover binding is unavailable in this runtime.'
      }
    }
    const receiveId = readOptionalString(args, 'receive_id')
    if (!receiveId) {
      return { ok: false, code: 'invalid_argument', message: 'Missing required string field: receive_id' }
    }
    if (args.content === undefined || args.content === null || (typeof args.content === 'string' && !args.content.trim())) {
      return { ok: false, code: 'invalid_argument', message: 'Missing required field: content' }
    }
    validatedTakeover = {
      receiveId,
      receiveIdType,
      msgType: readOptionalString(args, 'msg_type') ?? 'text',
      orcaChatId: orcaChatRes.orcaChatId,
      chatType: chatTypeRes.chatType,
      targetBot: readOptionalString(args, 'target_bot'),
      uuid: readOptionalString(args, 'uuid')
    }
  }

  const selection = resolveFeishuBotForTool(args, provider)
  if (!selection.ok) {
    return selection.response
  }

  const { descriptor, client } = selection.bot
  const botId = descriptor.bot_id
  const allBots = provider.listBots()
  const invalid = (message: string, extra?: Record<string, unknown>) => ({
    ok: false,
    code: 'invalid_params',
    bot_id: botId,
    message,
    ...extra
  })

  try {
    switch (toolName) {
      case 'lark_chat_create': {
        const name = readOptionalString(args, 'name')
        if (!name) return invalid('Missing required string field: name')

        const explicitUserIdType = readOptionalString(args, 'user_id_type')
        const effectiveUserIdType = explicitUserIdType ?? 'open_id'
        const includeOwner = readOptionalBool(args, 'include_owner') !== false
        const rawUserIds = readOptionalStringArray(args, 'user_id_list') ?? []
        const ownerIdForType =
          effectiveUserIdType === 'open_id'
            ? selection.bot.ownerOpenId
            : effectiveUserIdType === 'union_id'
              ? selection.bot.ownerUnionId ?? provider.getSharedOwnerUnionId?.()
              : undefined

        let ownerAutoIncluded = false
        let ownerAutoIncludeReason: string | undefined
        const combinedUsers = [...rawUserIds]
        if (includeOwner) {
          if (ownerIdForType) {
            combinedUsers.push(ownerIdForType)
            ownerAutoIncluded = true
          } else {
            ownerAutoIncluded = false
            ownerAutoIncludeReason =
              effectiveUserIdType === 'user_id' ? 'user_id_type_not_supported' : 'owner_not_paired'
          }
        }
        const finalUsers = dedupeStrings(combinedUsers)

        const rawBotIds = readOptionalStringArray(args, 'bot_id_list') ?? []
        let resolvedBots: Extract<BotIdListResolution, { ok: true }> = {
          ok: true,
          appIds: [],
          managedBotIds: [],
          managedByAppId: new Map(),
          skippedSelf: false
        }
        if (rawBotIds.length > 0) {
          const parsedBots = resolveBotIdsToAppIds(rawBotIds, allBots, descriptor.app_id)
          if (!parsedBots.ok) {
            return invalid(parsedBots.message, { available_bots: parsedBots.available_bots })
          }
          resolvedBots = parsedBots
        }

        const explicitOwnerId = readOptionalString(args, 'owner_id')
        const data = await client.createChat({
          name,
          description: readOptionalString(args, 'description'),
          userIdList: finalUsers.length > 0 ? finalUsers : undefined,
          botIdList: resolvedBots.appIds.length > 0 ? resolvedBots.appIds : undefined,
          ownerId: explicitOwnerId,
          userIdType: explicitUserIdType,
          chatMode: readOptionalString(args, 'chat_mode'),
          chatType: readOptionalString(args, 'chat_type'),
          external: readOptionalBool(args, 'external')
        })

        const createdChatId = typeof data.chat_id === 'string' ? data.chat_id.trim() : ''
        const autoExempt = readOptionalBool(args, 'auto_exempt') !== false
        const explicitAllowNonOwner = readOptionalBool(args, 'allow_non_owner')
        let exemptApplied: Record<string, unknown> | undefined

        if (autoExempt && createdChatId && provider.mutateExemptGroups) {
          const auth = await authorizeIfSupported(args, provider, meta)
          if (!auth.allowed) {
            exemptApplied = {
              applied: false,
              chat_id: createdChatId,
              reason: 'blocked_non_owner_session',
              message: auth.message
            }
          } else {
            const hasExternalHumans =
              finalUsers.some((id) => !ownerIdForType || id !== ownerIdForType) ||
              Boolean(explicitOwnerId && (!ownerIdForType || explicitOwnerId !== ownerIdForType))
            const allowNonOwner = explicitAllowNonOwner !== undefined ? explicitAllowNonOwner : hasExternalHumans
            const targetBotIds = dedupeStrings([botId, ...resolvedBots.managedBotIds])
            const mutated = await provider.mutateExemptGroups({
              action: 'add',
              botIds: targetBotIds,
              chatId: createdChatId,
              name,
              allowNonOwner
            })
            exemptApplied = {
              applied: true,
              chat_id: createdChatId,
              name,
              allow_non_owner: allowNonOwner,
              reason:
                explicitAllowNonOwner !== undefined
                  ? 'explicit'
                  : allowNonOwner
                    ? 'inferred_from_external_users'
                    : 'owner_only',
              bot_ids: mutated.updated_bot_ids
            }
          }
        } else if (!autoExempt) {
          exemptApplied = {
            applied: false,
            ...(createdChatId ? { chat_id: createdChatId } : {}),
            reason: 'disabled_by_caller'
          }
        }

        return {
          ok: true,
          bot_id: botId,
          data,
          owner_auto_included: ownerAutoIncluded,
          ...(ownerAutoIncludeReason ? { owner_auto_include_reason: ownerAutoIncludeReason } : {}),
          ...(resolvedBots.skippedSelf ? { skipped_self_bot: true } : {}),
          ...(exemptApplied ? { exempt_applied: exemptApplied } : {})
        }
      }

      case 'lark_chat_add_members': {
        const chatId = readOptionalString(args, 'chat_id')
        if (!chatId) return invalid('Missing required string field: chat_id')

        const rawIdList = readOptionalStringArray(args, 'id_list') ?? []
        const rawUserList = readOptionalStringArray(args, 'user_id_list') ?? []
        const rawBotList = readOptionalStringArray(args, 'bot_id_list') ?? []
        if (rawIdList.length === 0 && rawUserList.length === 0 && rawBotList.length === 0) {
          return invalid('Provide at least one non-empty string array: id_list, user_id_list, or bot_id_list')
        }

        const memberIdType = readOptionalString(args, 'member_id_type')
        const userIdType =
          readOptionalString(args, 'user_id_type') ??
          (memberIdType && memberIdType !== 'app_id' ? memberIdType : undefined)
        const succeedType = readOptionalInt(args, 'succeed_type')

        const combinedUserIds: string[] = [...rawUserList]
        const combinedBotTokens: string[] = [...rawBotList]

        for (const item of rawIdList) {
          if (memberIdType === 'app_id') {
            combinedBotTokens.push(item)
          } else if (memberIdType) {
            combinedUserIds.push(item)
          } else if (
            /^cli_[A-Za-z0-9_-]+$/.test(item) ||
            allBots.some((b) => b.descriptor.bot_id === item || (b.descriptor.app_id && b.descriptor.app_id === item))
          ) {
            combinedBotTokens.push(item)
          } else {
            combinedUserIds.push(item)
          }
        }

        const userIds = dedupeStrings(combinedUserIds)
        let resolvedBots: Extract<BotIdListResolution, { ok: true }> = {
          ok: true,
          appIds: [],
          managedBotIds: [],
          managedByAppId: new Map(),
          skippedSelf: false
        }
        if (combinedBotTokens.length > 0) {
          const parsed = resolveBotIdsToAppIds(combinedBotTokens, allBots, descriptor.app_id)
          if (!parsed.ok) {
            return invalid(parsed.message, { available_bots: parsed.available_bots })
          }
          resolvedBots = parsed
        }
        const botAppIds = resolvedBots.appIds

        if (userIds.length === 0 && botAppIds.length === 0) {
          return {
            ok: true,
            bot_id: botId,
            data: { invalid_id_list: [] },
            ...(resolvedBots.skippedSelf ? { skipped_self_bot: true } : {})
          }
        }

        let responseData: Record<string, unknown>
        let botInvalidIds: string[] = []
        let botsCallSucceeded = false
        let partialError: Record<string, unknown> | undefined

        if (userIds.length > 0 && botAppIds.length === 0) {
          responseData = await client.addChatMembers({
            chatId,
            idList: userIds,
            memberIdType: userIdType ?? memberIdType,
            succeedType
          })
        } else if (userIds.length === 0 && botAppIds.length > 0) {
          responseData = await client.addChatMembers({
            chatId,
            idList: botAppIds,
            memberIdType: 'app_id',
            succeedType
          })
          botsCallSucceeded = true
          if (Array.isArray(responseData.invalid_id_list)) {
            botInvalidIds = responseData.invalid_id_list.filter((v): v is string => typeof v === 'string')
          }
        } else {
          // Split into two Feishu API calls (users + bots) because Feishu rejects mixing ID types.
          let usersResult: Record<string, unknown> | undefined
          let botsResult: Record<string, unknown> | undefined
          let usersErr: unknown
          let botsErr: unknown

          try {
            usersResult = await client.addChatMembers({
              chatId,
              idList: userIds,
              memberIdType: userIdType ?? 'open_id',
              succeedType
            })
          } catch (err) {
            usersErr = err
          }

          try {
            botsResult = await client.addChatMembers({
              chatId,
              idList: botAppIds,
              memberIdType: 'app_id',
              succeedType
            })
            botsCallSucceeded = true
            if (Array.isArray(botsResult.invalid_id_list)) {
              botInvalidIds = botsResult.invalid_id_list.filter((v): v is string => typeof v === 'string')
            }
          } catch (err) {
            botsErr = err
          }

          if (usersErr && botsErr) {
            throw usersErr
          }
          if (usersErr || botsErr) {
            partialError = parseFeishuApiError(usersErr ?? botsErr, {
              botId,
              domain: descriptor.domain,
              appId: descriptor.app_id,
              fallbackScopes: TOOL_FALLBACK_SCOPES[toolName]
            }) as unknown as Record<string, unknown>
          }

          const userInvalid =
            usersResult && Array.isArray(usersResult.invalid_id_list)
              ? usersResult.invalid_id_list.filter((v): v is string => typeof v === 'string')
              : []
          responseData = {
            users: usersResult ?? null,
            bots: botsResult ?? null,
            invalid_id_list: dedupeStrings([...userInvalid, ...botInvalidIds])
          }
        }

        // Sync exemptGroups for successfully invited managed bots.
        const autoExempt = readOptionalBool(args, 'auto_exempt') !== false
        let exemptSync: Record<string, unknown> | undefined
        if (botsCallSucceeded && resolvedBots.managedBotIds.length > 0) {
          const invalidSet = new Set(botInvalidIds)
          const succeededManagedBotIds: string[] = []
          for (const [appIdKey, botCtx] of resolvedBots.managedByAppId.entries()) {
            if (!invalidSet.has(appIdKey) && !succeededManagedBotIds.includes(botCtx.descriptor.bot_id)) {
              succeededManagedBotIds.push(botCtx.descriptor.bot_id)
            }
          }

          if (succeededManagedBotIds.length > 0 && provider.mutateExemptGroups) {
            if (!autoExempt) {
              exemptSync = { applied: false, chat_id: chatId, reason: 'disabled_by_caller' }
            } else {
              const auth = await authorizeIfSupported(args, provider, meta)
              if (!auth.allowed) {
                exemptSync = {
                  applied: false,
                  chat_id: chatId,
                  reason: 'blocked_non_owner_session',
                  message: auth.message
                }
              } else {
                const callerGroup = selection.bot.exemptGroups?.find((g) => g.chatId === chatId)
                const explicitAllowNonOwner = readOptionalBool(args, 'allow_non_owner')
                const mutated = await provider.mutateExemptGroups({
                  action: 'add',
                  botIds: succeededManagedBotIds,
                  chatId,
                  name: callerGroup?.name,
                  allowNonOwner: explicitAllowNonOwner !== undefined ? explicitAllowNonOwner : (callerGroup?.allowNonOwner ?? false),
                  preserveExistingOnAdd: explicitAllowNonOwner === undefined
                })
                exemptSync = {
                  applied: true,
                  chat_id: chatId,
                  bot_ids: mutated.updated_bot_ids
                }
              }
            }
          }
        }

        return {
          ok: !partialError,
          ...(partialError ? { partial_success: true, partial_error: partialError } : {}),
          bot_id: botId,
          data: responseData,
          ...(resolvedBots.skippedSelf ? { skipped_self_bot: true } : {}),
          ...(exemptSync ? { exempt_sync: exemptSync } : {})
        }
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

      case 'lark_bridge_takeover': {
        const takeover = validatedTakeover!
        const data = await client.sendMessage({
          receiveId: takeover.receiveId,
          receiveIdType: takeover.receiveIdType,
          msgType: takeover.msgType,
          content: args.content,
          uuid: takeover.uuid
        })
        const messageId = readNonEmptyField(data, 'message_id')
        const rootId = readNonEmptyField(data, 'root_id')
        const threadId = readNonEmptyField(data, 'thread_id')
        const resolvedChatId =
          readNonEmptyField(data, 'chat_id') ??
          (takeover.receiveIdType === 'chat_id' ? takeover.receiveId : undefined)
        if (!messageId || !resolvedChatId) {
          return {
            ok: false,
            code: 'api_error',
            bot_id: botId,
            message: !messageId
              ? 'Feishu sendMessage response did not include message_id; cannot register takeover binding.'
              : 'Feishu sendMessage response did not include chat_id; pass receive_id_type="chat_id" to bind this conversation.',
            data
          }
        }
        const bound = await provider.registerOutboundTakeoverBinding!({
          feishuBotId: botId,
          chatId: resolvedChatId,
          chatType: takeover.chatType,
          messageId,
          rootId,
          threadId,
          orcaChatId: takeover.orcaChatId,
          targetBot: takeover.targetBot ?? descriptor.default_target_bot
        })
        return {
          ok: true,
          bot_id: botId,
          conversation_key: bound.conversationKey,
          orca_chat_id: takeover.orcaChatId,
          target_bot: bound.targetBot,
          chat_id: bound.chatId,
          message_id: messageId,
          root_id: rootId ?? bound.rootMessageId,
          ...(bound.threadId ?? threadId ? { thread_id: bound.threadId ?? threadId } : {}),
          is_exempt_group: bound.isExemptGroup,
          data
        }
      }

      case 'lark_message_send': {
        const receiveId = readOptionalString(args, 'receive_id')
        if (!receiveId) return invalid('Missing required string field: receive_id')
        if (args.content === undefined || args.content === null || (typeof args.content === 'string' && !args.content.trim())) {
          return invalid('Missing required field: content')
        }
        const receiveIdType = readOptionalString(args, 'receive_id_type') ?? 'chat_id'
        const data = await client.sendMessage({
          receiveId,
          receiveIdType,
          msgType: readOptionalString(args, 'msg_type'),
          content: args.content,
          uuid: readOptionalString(args, 'uuid')
        })
        if (!validatedTakeover) {
          return { ok: true, bot_id: botId, data }
        }
        const messageId = readNonEmptyField(data, 'message_id')
        const rootId = readNonEmptyField(data, 'root_id')
        const threadId = readNonEmptyField(data, 'thread_id')
        const resolvedChatId =
          readNonEmptyField(data, 'chat_id') ??
          (receiveIdType === 'chat_id' ? receiveId : undefined)
        if (!messageId || !resolvedChatId) {
          return {
            ok: false,
            code: 'api_error',
            bot_id: botId,
            message: !messageId
              ? 'Feishu sendMessage response did not include message_id; cannot bind current chat.'
              : 'Feishu sendMessage response did not include chat_id; pass receive_id_type="chat_id" to bind current chat.',
            data
          }
        }
        const bound = await provider.registerOutboundTakeoverBinding!({
          feishuBotId: botId,
          chatId: resolvedChatId,
          chatType: validatedTakeover.chatType,
          messageId,
          rootId,
          threadId,
          orcaChatId: validatedTakeover.orcaChatId,
          targetBot: validatedTakeover.targetBot ?? descriptor.default_target_bot
        })
        return {
          ok: true,
          bot_id: botId,
          data,
          bound: true,
          conversation_key: bound.conversationKey,
          orca_chat_id: validatedTakeover.orcaChatId,
          target_bot: bound.targetBot,
          is_exempt_group: bound.isExemptGroup
        }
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

      case 'lark_file_send': {
        const filePath = readOptionalString(args, 'file_path')
        if (!filePath) return invalid('Missing required string field: file_path')

        const convKey = readOptionalString(args, 'conversation_key')
        const explicitReceiveId = readOptionalString(args, 'receive_id')
        const explicitReceiveIdType = readOptionalString(args, 'receive_id_type')
        const explicitReplyTo = readOptionalString(args, 'reply_to_message_id')
        const explicitReplyInThread = readOptionalBool(args, 'reply_in_thread')

        let resolvedTarget: ConversationFileTarget | null = null
        if (convKey && !explicitReceiveId && !explicitReplyTo && provider.resolveConversationTarget) {
          resolvedTarget = provider.resolveConversationTarget(convKey)
          if (!resolvedTarget) {
            return {
              ok: false,
              code: 'not_found',
              bot_id: botId,
              message: 'Unknown conversation_key: cannot resolve target Feishu chat or thread.'
            }
          }
        }

        const replyToMessageId = explicitReplyTo ?? resolvedTarget?.replyToMessageId
        const replyInThread = explicitReplyInThread ?? resolvedTarget?.replyInThread ?? false
        const receiveId = explicitReceiveId ?? resolvedTarget?.receiveId
        const receiveIdType = explicitReceiveIdType ?? resolvedTarget?.receiveIdType ?? 'chat_id'

        if (!replyToMessageId && !receiveId) {
          return invalid('Provide receive_id, reply_to_message_id, or a valid conversation_key')
        }

        const uploaded = await client.uploadFile({
          filePath,
          fileName: readOptionalString(args, 'file_name'),
          fileType: readOptionalString(args, 'file_type')
        })

        const fileContent = JSON.stringify({ file_key: uploaded.file_key })
        const fileMsgData = replyToMessageId
          ? await client.replyMessage({
              messageId: replyToMessageId,
              msgType: 'file',
              content: fileContent,
              replyInThread
            })
          : await client.sendMessage({
              receiveId: receiveId!,
              receiveIdType,
              msgType: 'file',
              content: fileContent
            })

        const sentMessageId = typeof fileMsgData.message_id === 'string' ? fileMsgData.message_id : undefined
        const sentRootId = typeof fileMsgData.root_id === 'string' ? fileMsgData.root_id : undefined
        const sentThreadId = typeof fileMsgData.thread_id === 'string' ? fileMsgData.thread_id : undefined

        if (convKey && !resolvedTarget?.isOwnerDm && sentMessageId && provider.recordOutboundAnchors) {
          await provider.recordOutboundAnchors(convKey, {
            messageId: sentMessageId,
            rootId: sentRootId,
            threadId: sentThreadId
          })
        }

        const caption = readOptionalString(args, 'caption')
        let captionMessageId: string | undefined
        if (caption) {
          const captionData = replyToMessageId
            ? await client.replyMessage({
                messageId: replyToMessageId,
                msgType: 'text',
                content: caption,
                replyInThread
              })
            : await client.sendMessage({
                receiveId: receiveId!,
                receiveIdType,
                msgType: 'text',
                content: caption
              })
          captionMessageId = typeof captionData.message_id === 'string' ? captionData.message_id : undefined
          if (convKey && !resolvedTarget?.isOwnerDm && captionMessageId && provider.recordOutboundAnchors) {
            await provider.recordOutboundAnchors(convKey, {
              messageId: captionMessageId,
              rootId: typeof captionData.root_id === 'string' ? captionData.root_id : undefined,
              threadId: typeof captionData.thread_id === 'string' ? captionData.thread_id : undefined
            })
          }
        }

        return {
          ok: true,
          bot_id: botId,
          file_key: uploaded.file_key,
          file_name: uploaded.file_name,
          file_type: uploaded.file_type,
          file_size: uploaded.file_size,
          ...(sentMessageId ? { message_id: sentMessageId } : {}),
          ...(captionMessageId ? { caption_message_id: captionMessageId } : {}),
          data: fileMsgData
        }
      }

      case 'lark_message_resource_get': {
        const messageId = readOptionalString(args, 'message_id')
        if (!messageId) return invalid('Missing required string field: message_id')
        const fileKey = readOptionalString(args, 'file_key')
        if (!fileKey) return invalid('Missing required string field: file_key')
        const rawType = readOptionalString(args, 'type')
        if (rawType !== 'image' && rawType !== 'file') {
          return invalid('Invalid or missing field: type (must be "image" or "file")')
        }
        const fileName = readOptionalString(args, 'file_name')
        // Validate path segments eagerly before touching disk or issuing any HTTP request.
        assertSafePathSegment(messageId, 'message_id')
        assertSafePathSegment(fileKey, 'file_key')
        if (!provider.downloadMessageResourceToCache) {
          return {
            ok: false,
            code: 'unavailable',
            bot_id: botId,
            message: 'Local media cache is unavailable in this runtime.'
          }
        }
        const downloaded = await provider.downloadMessageResourceToCache({
          client,
          messageId,
          fileKey,
          type: rawType,
          fileName
        })
        return {
          ok: true,
          bot_id: botId,
          message_id: messageId,
          file_key: fileKey,
          type: rawType,
          local_path: downloaded.localPath,
          file_name: downloaded.fileName,
          content_type: downloaded.contentType,
          size_bytes: downloaded.sizeBytes
        }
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

      case 'lark_contact_list_departments': {
        const pageSize = readOptionalInt(args, 'page_size')
        if (pageSize !== undefined && (pageSize < 1 || pageSize > 50)) {
          return invalid('page_size must be an integer between 1 and 50')
        }
        const departmentId = readOptionalString(args, 'department_id') ?? '0'
        const departmentIdType = readOptionalString(args, 'department_id_type') ?? 'open_department_id'
        const fetchChild = readOptionalBool(args, 'fetch_child') !== false
        const pageToken = readOptionalString(args, 'page_token')

        try {
          const data = await client.listDepartmentChildren({
            departmentId,
            departmentIdType,
            fetchChild,
            pageSize,
            pageToken
          })
          return { ok: true, bot_id: botId, data }
        } catch (err) {
          if (departmentId === '0' && !pageToken && isContactScopeAuthorityError(err)) {
            const scopes = await client.listContactScopes({
              departmentIdType,
              pageSize: 100
            })
            const collected: Array<Record<string, unknown>> = []
            const seenDept = new Set<string>()
            for (const authDeptId of scopes.department_ids.slice(0, 20)) {
              try {
                const sub = await client.listDepartmentChildren({
                  departmentId: authDeptId,
                  departmentIdType,
                  fetchChild,
                  pageSize: pageSize ?? 50
                })
                for (const item of sub.items) {
                  const key = String(item.open_department_id ?? item.department_id ?? '')
                  if (key && seenDept.has(key)) continue
                  if (key) seenDept.add(key)
                  collected.push(item)
                }
              } catch (subErr) {
                if (!isContactScopeAuthorityError(subErr)) throw subErr
              }
            }
            return {
              ok: true,
              bot_id: botId,
              scope_limited: true,
              authorized_department_ids: scopes.department_ids,
              authorized_user_ids_count: scopes.user_ids.length,
              data: {
                items: collected,
                has_more: Boolean(scopes.has_more)
              }
            }
          }
          throw err
        }
      }

      case 'lark_contact_list_users': {
        const pageSize = readOptionalInt(args, 'page_size')
        if (pageSize !== undefined && (pageSize < 1 || pageSize > 50)) {
          return invalid('page_size must be an integer between 1 and 50')
        }
        const rawMax = readOptionalInt(args, 'max_results')
        if (rawMax !== undefined && (rawMax < 1 || rawMax > 200)) {
          return invalid('max_results must be an integer between 1 and 200')
        }
        const maxResults = rawMax ?? 50
        const departmentId = readOptionalString(args, 'department_id') ?? '0'
        const departmentIdType = readOptionalString(args, 'department_id_type') ?? 'open_department_id'
        const userIdType = readOptionalString(args, 'user_id_type') ?? 'open_id'
        const query = readOptionalString(args, 'query')
        const queryLower = query?.toLowerCase()
        const includeSub = readOptionalBool(args, 'include_sub_departments') ?? Boolean(query)
        const pageToken = readOptionalString(args, 'page_token')

        // Mode 1: Direct single-department listing (no query, no sub-departments).
        if (!queryLower && !includeSub) {
          try {
            const page = await client.findUsersByDepartment({
              departmentId,
              departmentIdType,
              userIdType,
              pageSize: pageSize ?? 50,
              pageToken
            })
            return {
              ok: true,
              bot_id: botId,
              scanned_departments: 1,
              truncated: Boolean(page.has_more),
              data: {
                items: page.items.map(projectContactUser),
                ...(page.page_token ? { page_token: page.page_token } : {}),
                has_more: Boolean(page.has_more)
              }
            }
          } catch (err) {
            if (!(departmentId === '0' && !pageToken && isContactScopeAuthorityError(err))) {
              throw err
            }
            // Fall through into scope-limited bounded scan below.
          }
        }

        // Mode 2: Bounded recursive / keyword search (or 40003/40004 scope-limited fallback).
        let scopeLimited = false
        let directAuthorizedUserIds: string[] = []
        let deptQueue: string[] = [departmentId]
        let truncated = false

        const collectSubDepartments = async (rootDepts: string[]): Promise<string[]> => {
          const allDeptIds: string[] = []
          const seen = new Set<string>()
          const addDept = (id: string) => {
            const clean = id.trim()
            if (clean && !seen.has(clean)) {
              seen.add(clean)
              allDeptIds.push(clean)
            }
          }
          let deptPagesUsed = 0
          for (const rootDept of rootDepts) {
            addDept(rootDept)
            if (!includeSub && !scopeLimited) continue
            let nextToken: string | undefined
            while (deptPagesUsed < MAX_CONTACT_DEPT_PAGES) {
              const res = await client.listDepartmentChildren({
                departmentId: rootDept,
                departmentIdType,
                fetchChild: true,
                pageSize: 50,
                pageToken: nextToken
              })
              deptPagesUsed++
              for (const item of res.items) {
                const id =
                  departmentIdType === 'department_id'
                    ? String(item.department_id ?? item.open_department_id ?? '')
                    : String(item.open_department_id ?? item.department_id ?? '')
                addDept(id)
              }
              if (!res.has_more || !res.page_token) break
              nextToken = res.page_token
            }
            if (deptPagesUsed >= MAX_CONTACT_DEPT_PAGES) {
              truncated = true
              break
            }
          }
          return allDeptIds
        }

        const loadAuthorizedScopes = async (): Promise<void> => {
          scopeLimited = true
          const scopes = await client.listContactScopes({
            departmentIdType,
            userIdType,
            pageSize: 100
          })
          directAuthorizedUserIds = scopes.user_ids
          if (scopes.has_more) truncated = true
          deptQueue =
            scopes.department_ids.length > 0
              ? await collectSubDepartments(scopes.department_ids.slice(0, 20)).catch((e) => {
                  if (isContactScopeAuthorityError(e)) return scopes.department_ids
                  throw e
                })
              : []
        }

        if (includeSub) {
          try {
            deptQueue = await collectSubDepartments([departmentId])
          } catch (err) {
            if (departmentId === '0' && isContactScopeAuthorityError(err)) {
              await loadAuthorizedScopes()
            } else {
              throw err
            }
          }
        } else if (departmentId === '0') {
          // Arrived here from Mode 1's 40003/40004 fallback on root '0'.
          await loadAuthorizedScopes()
        }

        const results: Array<Record<string, unknown>> = []
        const seenUsers = new Set<string>()
        let userPagesUsed = 0
        let scannedDepartments = 0

        const scanDepartments = async (depts: string[]): Promise<boolean> => {
          for (let dIdx = 0; dIdx < depts.length; dIdx++) {
            const dept = depts[dIdx]
            if (results.length >= maxResults || userPagesUsed >= MAX_CONTACT_USER_PAGES) {
              truncated = true
              return true
            }
            let nextToken: string | undefined
            let scannedThisDept = false
            while (userPagesUsed < MAX_CONTACT_USER_PAGES) {
              let page: { items: Array<Record<string, unknown>>; page_token?: string; has_more: boolean }
              try {
                page = await client.findUsersByDepartment({
                  departmentId: dept,
                  departmentIdType,
                  userIdType,
                  pageSize: pageSize ?? 50,
                  pageToken: nextToken
                })
              } catch (err) {
                if (dept === '0' && !scopeLimited && isContactScopeAuthorityError(err)) {
                  await loadAuthorizedScopes()
                  return false
                }
                if (scopeLimited && isContactScopeAuthorityError(err)) {
                  break
                }
                throw err
              }
              if (!scannedThisDept) {
                scannedThisDept = true
                scannedDepartments++
              }
              userPagesUsed++
              for (const item of page.items) {
                const dedupKey = contactUserDedupKey(item)
                if (dedupKey && seenUsers.has(dedupKey)) continue
                if (queryLower && !matchesUserQuery(item, queryLower)) continue
                if (dedupKey) seenUsers.add(dedupKey)
                results.push(projectContactUser(item))
                if (results.length >= maxResults) {
                  truncated = true
                  return true
                }
              }
              if (!page.has_more || !page.page_token) break
              nextToken = page.page_token
              if (userPagesUsed >= MAX_CONTACT_USER_PAGES) {
                truncated = true
                return true
              }
            }
          }
          return true
        }

        const completedScan = await scanDepartments(deptQueue)
        if (!completedScan && deptQueue.length > 0) {
          await scanDepartments(deptQueue)
        }

        // Also inspect direct authorized user_ids returned by contact/v3/scopes when scope-limited.
        if (scopeLimited && directAuthorizedUserIds.length > 0 && results.length < maxResults) {
          for (const uid of directAuthorizedUserIds.slice(0, MAX_CONTACT_SCOPE_DIRECT_USERS)) {
            if (results.length >= maxResults) {
              truncated = true
              break
            }
            try {
              const userRes = await client.getUser({ userId: uid, userIdType })
              const rawUser =
                userRes && typeof userRes.user === 'object' && userRes.user !== null
                  ? (userRes.user as Record<string, unknown>)
                  : userRes
              const dedupKey = contactUserDedupKey(rawUser)
              if (dedupKey && seenUsers.has(dedupKey)) continue
              if (queryLower && !matchesUserQuery(rawUser, queryLower)) continue
              if (dedupKey) seenUsers.add(dedupKey)
              results.push(projectContactUser(rawUser))
            } catch (err) {
              if (!isContactScopeAuthorityError(err)) throw err
            }
          }
          if (directAuthorizedUserIds.length > MAX_CONTACT_SCOPE_DIRECT_USERS) {
            truncated = true
          }
        }

        return {
          ok: true,
          bot_id: botId,
          ...(scopeLimited ? { scope_limited: true } : {}),
          scanned_departments: scannedDepartments,
          truncated,
          data: {
            items: results,
            has_more: truncated
          }
        }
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
