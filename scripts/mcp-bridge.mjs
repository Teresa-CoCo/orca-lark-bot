#!/usr/bin/env node
/**
 * Zero-dependency stdio MCP server for Orca Bot (`orca bot tools add`).
 *
 * Register once per Bot (the plugin panel's setup wizard prints this with the real path):
 *   orca bot tools add "node '/abs/path/to/orca-lark-bot/scripts/mcp-bridge.mjs'" \
 *     --name lark-bridge --bot MyBot
 *
 * On each request, reads the live loopback endpoint & bearer token from
 * `~/.orca-lark-bot-bridge/runtime.json` (or `ORCA_LARK_BRIDGE_RUNTIME`) so plugin
 * worker restarts and ephemeral port changes are completely transparent to the Bot.
 *
 * `tools/list` queries `${runtime.callbackUrl}/mcp` dynamically (falling back to the
 * built-in 21-tool manifest when the worker is offline). `tools/call` forwards JSON-RPC
 * directly to `${runtime.callbackUrl}/mcp` and optionally attaches `x-orca-session-id`
 * when `ORCA_SESSION_ID` is present in the environment.
 */

import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

const RUNTIME_PATH =
  process.env.ORCA_LARK_BRIDGE_RUNTIME ||
  join(homedir(), '.orca-lark-bot-bridge', 'runtime.json')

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
}

const FALLBACK_TOOLS = [
  {
    name: 'lark_bridge_report_progress',
    description:
      'Report interim progress for an active Feishu request by its opaque request_id.',
    inputSchema: {
      type: 'object',
      properties: {
        request_id: { type: 'string', description: 'Opaque request_id from the Feishu webhook payload.' },
        text: { type: 'string', description: 'Concise progress update to display on the Feishu card.' },
        stage: { type: 'string', description: 'Optional short stage label (e.g. Analyzing, Running tests).' }
      },
      required: ['request_id', 'text']
    }
  },
  {
    name: 'lark_bridge_complete',
    description:
      'Deliver the final Markdown answer back to the exact Feishu message/thread bound to request_id. If the request already timed out, updates the timed-out card in place and posts a new message (pass patch_only: true to only update the card in place).',
    inputSchema: {
      type: 'object',
      properties: {
        request_id: { type: 'string', description: 'Opaque request_id from the Feishu webhook payload.' },
        answer: { type: 'string', description: 'Final Markdown answer to send to Feishu.' },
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
      'Mark a Feishu request as failed and surface the error on its bound Feishu card. If the request already timed out, updates the timed-out card in place and posts a new message (pass patch_only: true to only update the card in place).',
    inputSchema: {
      type: 'object',
      properties: {
        request_id: { type: 'string', description: 'Opaque request_id from the Feishu webhook payload.' },
        error: { type: 'string', description: 'Clear failure description for the user.' },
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
      'Proactively send a new Markdown message to the Feishu conversation identified by conversation_key, at any time (no active request needed: works after complete, timeout, or plugin restart).',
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
      'Proactively send a takeover summary message to a Feishu group or DM and atomically bind it to an existing Orca chat session (Owner sessions only).',
    inputSchema: {
      type: 'object',
      properties: {
        bot_id: BOT_IDENTITY_PROPS.bot_id,
        app_id: BOT_IDENTITY_PROPS.app_id,
        receive_id: { type: 'string' },
        chat_id: { type: 'string' },
        receive_id_type: { type: 'string' },
        content: {},
        msg_type: { type: 'string', enum: ['markdown', 'text', 'post', 'interactive'] },
        orca_chat_id: { type: 'string' },
        target_bot: { type: 'string' },
        chat_type: { type: 'string', enum: ['group', 'p2p'] },
        uuid: { type: 'string' }
      },
      required: ['content']
    }
  },
  {
    name: 'lark_api_list_bots',
    description:
      'List all configured Feishu bot instances (bot_id, display name, app_id, bot_open_id, domain, connection state, default Orca bot, Owner/exempt metadata). Never exposes secrets, webhook URLs, or Owner open_id.',
    inputSchema: { type: 'object', properties: {}, required: [] }
  },
  {
    name: 'lark_chat_create',
    description:
      'Create a new Feishu group chat via POST /open-apis/im/v1/chats (supports include_owner, smart bot_id_list resolution, and auto_exempt).',
    inputSchema: {
      type: 'object',
      properties: {
        ...BOT_IDENTITY_PROPS,
        name: { type: 'string' },
        description: { type: 'string' },
        user_id_list: { type: 'array', items: { type: 'string' } },
        bot_id_list: { type: 'array', items: { type: 'string' } },
        owner_id: { type: 'string' },
        user_id_type: { type: 'string' },
        chat_mode: { type: 'string' },
        chat_type: { type: 'string' },
        external: { type: 'boolean' },
        include_owner: { type: 'boolean' },
        auto_exempt: { type: 'boolean' },
        allow_non_owner: { type: 'boolean' }
      },
      required: ['name']
    }
  },
  {
    name: 'lark_chat_add_members',
    description:
      'Add users and/or bots to a Feishu group chat via POST /open-apis/im/v1/chats/:chat_id/members (auto-splits users and bots, auto-syncs exemptGroups for invited managed bots).',
    inputSchema: {
      type: 'object',
      properties: {
        ...BOT_IDENTITY_PROPS,
        chat_id: { type: 'string' },
        id_list: { type: 'array', items: { type: 'string' } },
        user_id_list: { type: 'array', items: { type: 'string' } },
        bot_id_list: { type: 'array', items: { type: 'string' } },
        member_id_type: { type: 'string' },
        user_id_type: { type: 'string' },
        succeed_type: { type: 'integer' },
        auto_exempt: { type: 'boolean' },
        allow_non_owner: { type: 'boolean' }
      },
      required: ['chat_id']
    }
  },
  {
    name: 'lark_chat_list',
    description: 'List Feishu group chats that the bot belongs to via GET /open-apis/im/v1/chats.',
    inputSchema: {
      type: 'object',
      properties: {
        ...BOT_IDENTITY_PROPS,
        page_size: { type: 'integer' },
        page_token: { type: 'string' },
        sort_type: { type: 'string' }
      },
      required: []
    }
  },
  {
    name: 'lark_chat_get',
    description: 'Get details of a Feishu group chat via GET /open-apis/im/v1/chats/:chat_id.',
    inputSchema: {
      type: 'object',
      properties: {
        ...BOT_IDENTITY_PROPS,
        chat_id: { type: 'string' },
        user_id_type: { type: 'string' }
      },
      required: ['chat_id']
    }
  },
  {
    name: 'lark_chat_members',
    description: 'List members of a Feishu group chat via GET /open-apis/im/v1/chats/:chat_id/members.',
    inputSchema: {
      type: 'object',
      properties: {
        ...BOT_IDENTITY_PROPS,
        chat_id: { type: 'string' },
        member_id_type: { type: 'string' },
        page_size: { type: 'integer' },
        page_token: { type: 'string' }
      },
      required: ['chat_id']
    }
  },
  {
    name: 'lark_message_send',
    description:
      'Send a message to a Feishu chat or user (supports msg_type "markdown" auto-card wrapper and optional bind_current_chat takeover binding).',
    inputSchema: {
      type: 'object',
      properties: {
        ...BOT_IDENTITY_PROPS,
        receive_id: { type: 'string' },
        receive_id_type: { type: 'string' },
        msg_type: { type: 'string' },
        content: {},
        uuid: { type: 'string' },
        bind_current_chat: { type: 'boolean' },
        orca_chat_id: { type: 'string' },
        target_bot: { type: 'string' },
        chat_type: { type: 'string', enum: ['group', 'p2p'] }
      },
      required: ['receive_id', 'content']
    }
  },
  {
    name: 'lark_message_reply',
    description: 'Reply to an existing Feishu message (supports reply_in_thread and msg_type "markdown").',
    inputSchema: {
      type: 'object',
      properties: {
        ...BOT_IDENTITY_PROPS,
        message_id: { type: 'string' },
        msg_type: { type: 'string' },
        content: {},
        reply_in_thread: { type: 'boolean' },
        uuid: { type: 'string' }
      },
      required: ['message_id', 'content']
    }
  },
  {
    name: 'lark_file_send',
    description:
      'Upload a local file (<= 30 MB) via POST /open-apis/im/v1/files and send it as a Feishu file message (Owner sessions only).',
    inputSchema: {
      type: 'object',
      properties: {
        ...BOT_IDENTITY_PROPS,
        file_path: { type: 'string' },
        file_name: { type: 'string' },
        file_type: { type: 'string', enum: ['opus', 'mp4', 'pdf', 'doc', 'xls', 'ppt', 'stream'] },
        receive_id: { type: 'string' },
        receive_id_type: { type: 'string' },
        reply_to_message_id: { type: 'string' },
        reply_in_thread: { type: 'boolean' },
        caption: { type: 'string' }
      },
      required: ['file_path']
    }
  },
  {
    name: 'lark_message_resource_get',
    description:
      'Download a Feishu message image or file attachment on demand via GET /open-apis/im/v1/messages/:message_id/resources/:file_key?type=image|file into the plugin local media cache (<= 20 MB, 0o600) and return its resolved absolute local_path (Owner sessions only).',
    inputSchema: {
      type: 'object',
      properties: {
        ...BOT_IDENTITY_PROPS,
        message_id: { type: 'string' },
        file_key: { type: 'string' },
        type: { type: 'string', enum: ['image', 'file'] },
        file_name: { type: 'string' }
      },
      required: ['message_id', 'file_key', 'type']
    }
  },
  {
    name: 'lark_user_batch_get_id',
    description: 'Resolve Feishu user IDs from emails and/or mobiles via contact/v3/users/batch_get_id.',
    inputSchema: {
      type: 'object',
      properties: {
        ...BOT_IDENTITY_PROPS,
        emails: { type: 'array', items: { type: 'string' } },
        mobiles: { type: 'array', items: { type: 'string' } },
        user_id_type: { type: 'string' },
        include_resigned: { type: 'boolean' }
      },
      required: []
    }
  },
  {
    name: 'lark_user_get',
    description: 'Get basic profile info for a Feishu user via GET /open-apis/contact/v3/users/:user_id.',
    inputSchema: {
      type: 'object',
      properties: {
        ...BOT_IDENTITY_PROPS,
        user_id: { type: 'string' },
        user_id_type: { type: 'string' }
      },
      required: ['user_id']
    }
  },
  {
    name: 'lark_contact_list_departments',
    description:
      'List Feishu organization departments via Contact v3 using tenant_access_token (with contact/v3/scopes fallback).',
    inputSchema: {
      type: 'object',
      properties: {
        ...BOT_IDENTITY_PROPS,
        department_id: { type: 'string' },
        department_id_type: { type: 'string' },
        fetch_child: { type: 'boolean' },
        page_size: { type: 'integer' },
        page_token: { type: 'string' }
      },
      required: []
    }
  },
  {
    name: 'lark_contact_list_users',
    description:
      'List or search Feishu users in departments via Contact v3 using tenant_access_token (bounded recursive scan & query filter).',
    inputSchema: {
      type: 'object',
      properties: {
        ...BOT_IDENTITY_PROPS,
        department_id: { type: 'string' },
        department_id_type: { type: 'string' },
        user_id_type: { type: 'string' },
        query: { type: 'string' },
        include_sub_departments: { type: 'boolean' },
        page_size: { type: 'integer' },
        page_token: { type: 'string' },
        max_results: { type: 'integer' }
      },
      required: []
    }
  },
  {
    name: 'lark_exempt_groups_list',
    description:
      'List exempt (allowlisted) groups and non-@ thread auto-reply settings for configured Feishu bots (Owner sessions only).',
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
      'Dynamically add, remove, or update exempt groups and/or bot-level non-@ thread auto-reply settings (Owner sessions only).',
    inputSchema: {
      type: 'object',
      properties: {
        ...BOT_IDENTITY_PROPS,
        action: { type: 'string', enum: ['add', 'remove', 'update'] },
        bot_ids: { type: 'array', items: { type: 'string' } },
        all_bots: { type: 'boolean' },
        chat_id: { type: 'string' },
        label: { type: 'string' },
        name: { type: 'string' },
        allow_non_owner: { type: 'boolean' },
        auto_reply_threads: { type: 'boolean' }
      },
      required: ['action']
    }
  }
]

function writeResponse(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}

function buildHeaders(token) {
  const headers = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json'
  }
  const sessionId = process.env.ORCA_SESSION_ID?.trim()
  if (sessionId) {
    headers['x-orca-session-id'] = sessionId
  }
  return headers
}

async function loadRuntimeDescriptor() {
  try {
    const raw = await readFile(RUNTIME_PATH, 'utf8')
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed.callbackUrl !== 'string' || typeof parsed.token !== 'string') {
      throw new Error('Malformed runtime descriptor')
    }
    return parsed
  } catch (err) {
    throw new Error(
      `Orca Lark Bot Bridge plugin worker is not running or runtime file is missing (${RUNTIME_PATH}): ${
        err instanceof Error ? err.message : String(err)
      }`
    )
  }
}

/**
 * Best-effort, authenticated "hello" so the plugin's setup wizard can show that this Bot's MCP
 * tool is wired up. Never writes to stdout and never fails the MCP session.
 */
async function announceToWorker() {
  try {
    const runtime = await loadRuntimeDescriptor()
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), 3000)
    timer.unref?.()
    try {
      await fetch(`${runtime.callbackUrl}/callback/hello`, {
        method: 'POST',
        headers: buildHeaders(runtime.token),
        body: '{}',
        signal: ctrl.signal
      })
    } finally {
      clearTimeout(timer)
    }
  } catch {
    // Plugin worker not running yet: tool calls report that themselves.
  }
}

async function fetchDynamicTools(id) {
  try {
    const runtime = await loadRuntimeDescriptor()
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), 3000)
    timer.unref?.()
    try {
      const res = await fetch(`${runtime.callbackUrl}/mcp`, {
        method: 'POST',
        headers: buildHeaders(runtime.token),
        body: JSON.stringify({ jsonrpc: '2.0', id: id ?? 'list', method: 'tools/list' }),
        signal: ctrl.signal
      })
      if (!res.ok) return FALLBACK_TOOLS
      const data = await res.json()
      if (data && data.result && Array.isArray(data.result.tools) && data.result.tools.length > 0) {
        return data.result.tools
      }
      return FALLBACK_TOOLS
    } finally {
      clearTimeout(timer)
    }
  } catch {
    return FALLBACK_TOOLS
  }
}

async function handleToolCall(id, toolName, args) {
  try {
    const runtime = await loadRuntimeDescriptor()
    const res = await fetch(`${runtime.callbackUrl}/mcp`, {
      method: 'POST',
      headers: buildHeaders(runtime.token),
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: id ?? 'call',
        method: 'tools/call',
        params: {
          name: toolName,
          arguments: args ?? {}
        }
      })
    })
    const text = await res.text()
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch {
      return {
        isError: true,
        content: [{ type: 'text', text: text || JSON.stringify({ ok: false, error: `HTTP ${res.status}` }) }]
      }
    }
    if (parsed && parsed.result && Array.isArray(parsed.result.content)) {
      return parsed.result
    }
    if (parsed && parsed.error) {
      return {
        isError: true,
        content: [{ type: 'text', text: JSON.stringify({ ok: false, error: parsed.error.message || 'MCP error' }) }]
      }
    }
    return {
      isError: !res.ok,
      content: [{ type: 'text', text }]
    }
  } catch (err) {
    return {
      isError: true,
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            ok: false,
            error: err instanceof Error ? err.message : String(err)
          })
        }
      ]
    }
  }
}

async function handleMessage(msg) {
  if (!msg || typeof msg !== 'object') return
  const { id, method, params } = msg

  // Notifications have no id and expect no response.
  if (id === undefined) return

  if (method === 'initialize') {
    writeResponse({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'orca-lark-bot-bridge-stdio', version: '0.2.0' }
      }
    })
    void announceToWorker()
    return
  }

  if (method === 'ping') {
    writeResponse({ jsonrpc: '2.0', id, result: {} })
    return
  }

  if (method === 'tools/list') {
    const tools = await fetchDynamicTools(id)
    writeResponse({ jsonrpc: '2.0', id, result: { tools } })
    return
  }

  if (method === 'tools/call') {
    const toolName = params && typeof params.name === 'string' ? params.name : ''
    const toolArgs = params && typeof params.arguments === 'object' ? params.arguments : {}
    const result = await handleToolCall(id, toolName, toolArgs)
    writeResponse({ jsonrpc: '2.0', id, result })
    return
  }

  writeResponse({
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: `Method not found: ${String(method)}` }
  })
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', (line) => {
  const trimmed = line.trim()
  if (!trimmed) return
  let parsed
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return
  }
  void handleMessage(parsed)
})
