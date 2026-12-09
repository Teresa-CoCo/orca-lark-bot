import { truncateRunes } from './message-content'

export const REDACT_LIMITS = {
  command: 100,
  path: 70,
  reasoning: 110,
  workerTitle: 50,
  crashError: 400
} as const

const HEREDOC_RE = /<<-?\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?[\s\S]*/
const BEARER_RE = /\bBearer\s+\S+/gi
const CURL_HEADER_RE = /((?:^|\s)(?:-H|--header)(?:=|\s+))('[^']*'|"[^"]*"|\S+)/gi
const AUTH_KV_RE = /\bAuthorization\s*[:=]\s*('[^']*'|"[^"]*"|[^\s'",]+(?:\s+[^\s'",]+)?)/gi
const TOKEN_RE =
  /\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{12,}|wh_[A-Za-z0-9]{8,}|[tu]-[A-Za-z0-9_-]{16,})\b/g
const SENSITIVE_ENV_RE =
  /(\b[A-Z0-9_]*(?:SECRET|TOKEN|KEY|PASSWORD|PASSWD|AUTH|CREDENTIAL|COOKIE|PRIVATE)[A-Z0-9_]*\s*=\s*)('[^']*'|"[^"]*"|\S+)/g
const SENSITIVE_FLAG_RE =
  /((?:^|\s)--?(?:token|secret|password|passwd|api[-_]?key|auth|bearer|cookie|header|user|u)(?:=|\s+))('[^']*'|"[^"]*"|\S+)/gi
const URL_RE = /https?:\/\/[^\s"'<>]+/gi
const WORKSPACE_PATH_RE = /^\/(?:Users|home)\/[^/]+\/orca\/workspaces\/[^/]+\/[^/]+\/(.+)$/
const HOME_PATH_RE = /^\/(?:Users|home)\/[^/]+\/(.+)$/

function redactUrl(rawUrl: string): string {
  // Trim trailing punctuation commonly attached in prose/logs.
  const match = rawUrl.match(/^(.*?)([.,;:!?)\]]*)$/)
  const core = match ? match[1] : rawUrl
  const trailing = match ? match[2] : ''
  try {
    const parsed = new URL(core)
    if (!parsed.host) return `[redacted-url]${trailing}`
    return `${parsed.protocol}//${parsed.host}/…${trailing}`
  } catch {
    return `[redacted-url]${trailing}`
  }
}

/** Escapes backticks so text is safe inside Markdown inline code spans. */
export function escapeInlineCode(text: string): string {
  return text.replace(/`/g, "'")
}

/**
 * Redacts secrets, tokens, auth headers, sensitive env vars/CLI flags, and URL paths/queries,
 * collapses whitespace, and truncates safely on Unicode code-point boundaries.
 */
export function redactProgressText(text: string, maxRunes: number = REDACT_LIMITS.reasoning): string {
  if (!text) return ''
  const collapsed = text.replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim()
  if (!collapsed) return ''

  let out = collapsed
  out = out.replace(CURL_HEADER_RE, '$1[REDACTED]')
  out = out.replace(AUTH_KV_RE, 'Authorization: [REDACTED]')
  out = out.replace(BEARER_RE, 'Bearer [REDACTED]')
  out = out.replace(SENSITIVE_ENV_RE, '$1[REDACTED]')
  out = out.replace(SENSITIVE_FLAG_RE, '$1[REDACTED]')
  out = out.replace(TOKEN_RE, '[REDACTED]')
  out = out.replace(URL_RE, (m) => redactUrl(m))

  return truncateRunes(out.trim(), maxRunes)
}

/**
 * Sanitizes a shell command line for Feishu progress cards: strips heredoc bodies,
 * redacts all tokens/headers/flags/env vars/URLs, and bounds length.
 */
export function sanitizeCommand(command: string, maxRunes: number = REDACT_LIMITS.command): string {
  if (!command) return ''
  const withoutHeredoc = command.replace(HEREDOC_RE, '<<$1 …')
  return redactProgressText(withoutHeredoc, maxRunes)
}

/**
 * Shortens local filesystem paths to avoid leaking local usernames or directory layout
 * while keeping the meaningful relative path or tail segments.
 */
export function shortenPath(rawPath: string, maxRunes: number = REDACT_LIMITS.path): string {
  const cleaned = rawPath.trim().replace(/^['"]|['"]$/g, '').replace(/\\/g, '/')
  if (!cleaned) return ''

  let shortened = cleaned
  const wsMatch = shortened.match(WORKSPACE_PATH_RE)
  if (wsMatch) {
    shortened = wsMatch[1]
  } else {
    const homeMatch = shortened.match(HOME_PATH_RE)
    if (homeMatch) {
      shortened = `~/${homeMatch[1]}`
    }
  }

  const segments = shortened.split('/').filter((s) => s.length > 0)
  if (shortened.startsWith('~/')) {
    if (segments.length > 4) {
      shortened = `…/${segments.slice(-3).join('/')}`
    }
  } else if (shortened.startsWith('/')) {
    if (segments.length > 3) {
      shortened = `…/${segments.slice(-3).join('/')}`
    }
  } else if (segments.length > 4) {
    shortened = `…/${segments.slice(-3).join('/')}`
  }

  return redactProgressText(shortened, maxRunes)
}

function readStringField(obj: Record<string, unknown> | undefined, keys: readonly string[]): string | undefined {
  if (!obj) return undefined
  for (const key of keys) {
    const val = obj[key]
    if (typeof val === 'string' && val.trim().length > 0) {
      return val
    }
  }
  return undefined
}

/**
 * Produces a concise, redacted single-line summary of a worker tool-call block
 * for compact display inside a Feishu live progress card.
 */
export function summarizeWorkerToolCall(
  name: string,
  input?: Record<string, unknown>,
  state?: string
): string {
  const safeName = escapeInlineCode(redactProgressText(name || 'tool', 40))
  const cmd = readStringField(input, ['command', 'CommandLine', 'cmd'])
  if (cmd) {
    const cleanCmd = escapeInlineCode(sanitizeCommand(cmd, REDACT_LIMITS.command))
    return `\`${safeName}\`: \`${cleanCmd}\``
  }

  const filePath = readStringField(input, ['file_path', 'Path', 'TargetFile', 'path'])
  if (filePath) {
    const cleanPath = escapeInlineCode(shortenPath(filePath, REDACT_LIMITS.path))
    return `\`${safeName}\`: \`${cleanPath}\``
  }

  const query = readStringField(input, ['query', 'Query', 'pattern'])
  if (query) {
    const cleanQuery = escapeInlineCode(redactProgressText(query, 80))
    return `\`${safeName}\`: \`${cleanQuery}\``
  }

  if (input && Array.isArray(input.steps)) {
    const activeStep = input.steps.find(
      (s): s is Record<string, unknown> =>
        typeof s === 'object' &&
        s !== null &&
        (s as Record<string, unknown>).status === 'in_progress' &&
        typeof (s as Record<string, unknown>).title === 'string'
    )
    if (activeStep) {
      const title = redactProgressText(String(activeStep.title), 80)
      return `\`${safeName}\`: ${title}`
    }
  }

  const suffix = state === 'running' ? '（运行中）' : ''
  return `\`${safeName}\`${suffix}`
}
