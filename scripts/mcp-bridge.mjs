#!/usr/bin/env node
/**
 * Zero-dependency stdio MCP server for Orca Bot (`orca bot tools add`).
 *
 * Register once per Bot (the plugin panel's setup wizard prints this with the real path):
 *   orca bot tools add "node '/abs/path/to/orca-lark-bot/scripts/mcp-bridge.mjs'" \
 *     --name lark-bridge --bot MyBot
 *
 * On each tool call, reads the live loopback endpoint & bearer token from
 * `~/.orca-lark-bot-bridge/runtime.json` (or `ORCA_LARK_BRIDGE_RUNTIME`) so plugin
 * worker restarts and ephemeral port changes are completely transparent to the Bot.
 */

import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

const RUNTIME_PATH =
  process.env.ORCA_LARK_BRIDGE_RUNTIME ||
  join(homedir(), '.orca-lark-bot-bridge', 'runtime.json')

const ITEM_CARD_SCHEMA = {
  type: 'object',
  description: 'Item card content: what the Orca item side panel shows.',
  properties: {
    title: { type: 'string', description: 'Item title: the thing itself.' },
    status: {
      type: 'string',
      enum: ['planned', 'in_progress', 'needs_you', 'waiting', 'done', 'canceled'],
      description: 'Item status. done / canceled hide the 完成 / 暂缓 / 取消 buttons (only 重开 remains).'
    },
    done_means: { type: 'string', description: 'Done-when criteria.' },
    description: { type: 'string', description: 'Optional one-line description.' },
    links: {
      type: 'array',
      description: 'Links (Orca item, worker, PR, files...). http(s) URLs are clickable.',
      items: {
        type: 'object',
        properties: { label: { type: 'string' }, url: { type: 'string' } },
        required: ['url']
      }
    },
    question: { type: 'string', description: 'The open question the item is waiting on, if any.' }
  },
  required: ['title', 'status']
}

const TOOLS = [
  {
    name: 'lark_bridge_report_progress',
    description:
      'Report interim progress for `request_id`. DMs (and Owner-DM mode) update the progress card. In groups nothing is posted before you choose how to answer (the progress stays in the plugin panel); once a thread is open, progress goes to a card in that thread.',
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
      'Finish a Feishu request by delivering the final Markdown answer for `request_id`. In a group, `reply_mode` chooses where: "inline" (default) replies to the original message in the group, no thread; "thread" answers inside a thread under it, opening and binding one if needed (the result then carries the thread conversation_key and thread_link). Messages that already sit in a thread are answered in that thread. If the request already timed out, the answer is posted to the same conversation as a new message.',
    inputSchema: {
      type: 'object',
      properties: {
        request_id: { type: 'string', description: 'Opaque request_id from the Feishu webhook payload.' },
        answer: { type: 'string', description: 'Final Markdown answer to post back to Feishu.' },
        reply_mode: {
          type: 'string',
          enum: ['inline', 'thread'],
          description: 'Groups only: inline quick answer (default) or answer in a thread. Ignored for DMs.'
        }
      },
      required: ['request_id', 'answer']
    }
  },
  {
    name: 'lark_bridge_fail',
    description:
      'Mark a Feishu request as failed and show a clear error for `request_id`. If the request already timed out, the error is posted to the same conversation as a new message.',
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
      'Proactively send a new Markdown message to the Feishu conversation identified by `conversation_key`, at any time (no active request needed: after complete, timeout, or plugin restart). A thread conversation_key posts into that thread. Only the paired Owner DM and groups still in the allowlist are reachable.',
    inputSchema: {
      type: 'object',
      properties: {
        conversation_key: {
          type: 'string',
          description: 'Opaque conversation_key from an earlier Feishu webhook payload or lark_bridge_open_thread.'
        },
        text: { type: 'string', description: 'Markdown message to post into that Feishu conversation.' }
      },
      required: ['conversation_key', 'text']
    }
  },
  {
    name: 'lark_bridge_open_thread',
    description:
      'Group requests only: open a Feishu thread under the original message, post `intro_markdown` there (with `item_card` first, when given, so it sits at the top) and bind the thread. Returns { conversation_key, thread_link, thread_id }: every later message in that thread maps to this conversation_key, and the paired Owner can reply there without @bot. Use it for work that needs follow-up (an Orca item). Calling it again for the same request returns the same thread (already_open).',
    inputSchema: {
      type: 'object',
      properties: {
        request_id: { type: 'string', description: 'Opaque request_id of the group request.' },
        intro_markdown: { type: 'string', description: 'First reply in the thread (Markdown).' },
        item_card: ITEM_CARD_SCHEMA
      },
      required: ['request_id', 'intro_markdown']
    }
  },
  {
    name: 'lark_bridge_item_card',
    description:
      'Create or update the item card of a thread opened with lark_bridge_open_thread: the first call posts it into the thread, later calls patch the same message in place. Its buttons (完成 / 暂缓 / 取消, or 重开 once done/canceled) come back as a webhook call in that thread with text "[按钮] 完成" etc. and action done | snooze | cancel | reopen; update the card after handling one.',
    inputSchema: {
      type: 'object',
      properties: {
        conversation_key: { type: 'string', description: 'conversation_key of the bound thread.' },
        card: ITEM_CARD_SCHEMA
      },
      required: ['conversation_key', 'card']
    }
  },
  {
    name: 'lark_bridge_ask',
    description:
      'Post a decision card into the conversation of `conversation_key` (usually an item thread): one button per option with the recommended one highlighted, or checkboxes plus a submit button when multi is true. The paired Owner\'s answer comes back as a webhook call in that conversation with text "[按钮] 选择：<labels>", action "answer", question_id and option_labels; the card then shows who chose what and when and cannot be answered twice. The Owner may also just type an answer.',
    inputSchema: {
      type: 'object',
      properties: {
        conversation_key: { type: 'string', description: 'Opaque conversation_key (thread, DM or group conversation).' },
        question: { type: 'string', description: 'The question (Markdown).' },
        options: {
          type: 'array',
          description: '1-10 options.',
          items: {
            type: 'object',
            properties: {
              label: { type: 'string', description: 'Button text (short).' },
              detail: { type: 'string', description: 'Optional one-line explanation.' }
            },
            required: ['label']
          }
        },
        recommended_index: { type: 'integer', description: '0-based index of the recommended option.' },
        multi: { type: 'boolean', description: 'Allow choosing several options (default false).' }
      },
      required: ['conversation_key', 'question', 'options']
    }
  }
]

const ROUTE_BY_TOOL = {
  lark_bridge_report_progress: '/callback/progress',
  lark_bridge_complete: '/callback/complete',
  lark_bridge_fail: '/callback/fail',
  lark_bridge_notify: '/callback/notify',
  lark_bridge_open_thread: '/callback/open-thread',
  lark_bridge_item_card: '/callback/item-card',
  lark_bridge_ask: '/callback/ask'
}

function writeResponse(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`)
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
        headers: {
          Authorization: `Bearer ${runtime.token}`,
          'Content-Type': 'application/json'
        },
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

async function handleToolCall(toolName, args) {
  const route = ROUTE_BY_TOOL[toolName]
  if (!route) {
    return {
      isError: true,
      content: [{ type: 'text', text: JSON.stringify({ ok: false, error: `Unknown tool: ${toolName}` }) }]
    }
  }

  try {
    const runtime = await loadRuntimeDescriptor()
    const res = await fetch(`${runtime.callbackUrl}${route}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${runtime.token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(args ?? {})
    })
    const text = await res.text()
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
        serverInfo: { name: 'orca-lark-bot-bridge-stdio', version: '0.1.0' }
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
    writeResponse({ jsonrpc: '2.0', id, result: { tools: TOOLS } })
    return
  }

  if (method === 'tools/call') {
    const toolName = params && typeof params.name === 'string' ? params.name : ''
    const toolArgs = params && typeof params.arguments === 'object' ? params.arguments : {}
    const result = await handleToolCall(toolName, toolArgs)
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
