import { createHash } from 'node:crypto'
import type {
  OrcaActiveWorkerInfo,
  OrcaBotWorkItem,
  OrcaDispatchLineageInfo,
  OrcaSessionClient,
  OrcaSessionReadResult,
  OrcaSessionTranscriptEntry,
  OrcaWebhookRunStatus,
  OrcaWorkerReadResult
} from './bot/orca-session-client'
import type { LiveProgressSummary, LiveWorkerSummary } from './lark/cards'
import { FeishuOpenApiError } from './lark/openapi-client'
import { REDACT_LIMITS, redactProgressText, summarizeWorkerToolCall } from './lark/redact'
import { DEFAULT_FEISHU_BOT_ID, type BridgeRequestRecord } from './types'

export const DEFAULT_POLL_INTERVAL_MS = 2_800
export const DEFAULT_MIN_PATCH_INTERVAL_MS = 2_500
const MAX_DISPATCH_LINEAGE_CACHE = 512
const MAX_LINEAGE_HOPS = 4
const MAX_LINEAGE_FAILURES = 3
const MAX_WORKERS_DISPLAYED = 3
const MAX_WORKER_READS_PER_TICK = 4
export const WORKER_HANDOFF_GRACE_MS = 20_000
export const DEADLINE_EXTEND_COALESCE_MS = 30_000
const WORKER_START_SKEW_MS = 5_000
const WEBHOOK_RUN_LOOKBACK_WINDOW_MS = 65_000
const CLI_BACKOFF_STEPS_MS = [5_000, 10_000, 20_000, 30_000] as const
const PERMANENT_CARD_ERROR_CODES = new Set([230002, 230011, 230072])
const HUMAN_WAIT_ATTENTION_SIGNALS = [
  'waiting',
  'permission',
  'approval',
  'human',
  'gate',
  'question',
  'blocked'
] as const
const NO_REPLY_RE = /^NO_REPLY$/i

interface CachedDispatchLineage {
  dispatchId: string
  taskId: string
  runId?: string
  creatorOrcaSessionId: string | null
  creatorDispatchId: string | null
  parentTaskId: string | null
  rootOrcaSessionId: string | null
  rootCreatedAtMs: number | null
  createdAtMs: number | null
  depth: number
  progressNote?: string
  progressUpdatedAtMs?: number | null
}

interface TrackedWorkerState {
  dispatchId: string
  taskId: string
  harnessModel: string
  workspace?: string
  title?: string
  isActive: boolean
  waitingOnHuman: boolean
  state: LiveWorkerSummary['state']
  cursor?: string
  latestAction?: string
  lastMessageTimestamp?: number
  livenessObservedAt?: number
  evidenceLastObservedAt?: number
  progressUpdatedAtMs?: number | null
  finalReadDone?: boolean
}

interface RequestTracker {
  requestId: string
  lastActivityAt: number
  lastActivityFingerprint?: string
  lastPatchedHash?: string
  lastPatchedAt?: number
  livePatchDisabled?: boolean
  hasSeenMainActivity?: boolean
  lastReadErrorOrNotFound?: boolean
  didWiderBoundaryRead?: boolean
  errorConfirmTicks: number
  doneConfirmTicks: number
  allWorkersFinishedAt?: number
  latestLiveProgress?: LiveProgressSummary
  trackedWorkers: Map<string, TrackedWorkerState>
}

export interface LiveProgressPollerHost {
  getSessionClient(): OrcaSessionClient | null
  listActiveRequests(): BridgeRequestRecord[]
  isRequestSettled(requestId: string): boolean
  getRequest(requestId: string): BridgeRequestRecord | undefined
  listAllRequests(): BridgeRequestRecord[]
  hasActiveTransport(feishuBotId?: string): boolean
  getRequestTimeoutSec(): number
  getMaxRequestDurationMs(stallTimeoutMs: number): number
  bindRequestOrcaChatId(requestId: string, conversationKey: string, orcaChatId: string): Promise<void>
  extendRequestDeadline(requestId: string, nextDeadlineAt: number): Promise<void>
  patchLiveProgressCard(
    requestId: string,
    liveProgress: LiveProgressSummary,
    lastPatchedHash?: string
  ): Promise<{ patched: boolean; cardHash?: string }>
  settleFromPoller(
    requestId: string,
    outcome: 'completed' | 'failed',
    detail: { finalAnswer?: string; errorMessage?: string }
  ): Promise<void>
  now(): number
  log(msg: string): void
}

export interface LiveProgressPollerOptions {
  host: LiveProgressPollerHost
  pollIntervalMs?: number
  minPatchIntervalMs?: number
  /** Unit-test seam: allow polling even when transport is null. */
  allowPollWithoutTransport?: boolean
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function formatHarnessModel(w: OrcaActiveWorkerInfo, workItem?: OrcaBotWorkItem): string {
  if (w.providerId && w.model) return `${w.providerId}/${w.model}`
  if (w.providerId) return w.providerId
  if (w.model) return w.model
  if (workItem?.agent) return workItem.agent
  return 'worker'
}

export function isWorkerWaitingOnHuman(w: OrcaActiveWorkerInfo, readWaitingOnHuman?: boolean): boolean {
  if (readWaitingOnHuman === true) return true
  if (w.stageActivity === 'waiting' || w.stageActivity === 'blocked') return true
  if (w.attentionRequiresAction === true && Array.isArray(w.attentionCategories)) {
    return w.attentionCategories.some((cat) => {
      const lower = cat.toLowerCase()
      if (lower === 'root_completion') return false
      return HUMAN_WAIT_ATTENTION_SIGNALS.some((sig) => lower.includes(sig))
    })
  }
  return false
}

function extractWorkerReadAction(res: OrcaWorkerReadResult): { action?: string; latestTimestamp?: number } {
  let latestTimestamp: number | undefined
  for (const msg of res.messages) {
    if (typeof msg.timestamp === 'number' && (latestTimestamp === undefined || msg.timestamp > latestTimestamp)) {
      latestTimestamp = msg.timestamp
    }
  }

  for (let i = res.messages.length - 1; i >= 0; i--) {
    const msg = res.messages[i]
    for (let j = msg.blocks.length - 1; j >= 0; j--) {
      const blk = msg.blocks[j]
      if (blk.type === 'tool-call' && blk.name) {
        return {
          action: summarizeWorkerToolCall(blk.name, blk.input, blk.state),
          latestTimestamp
        }
      }
      if (blk.type === 'text' && blk.text && blk.text.trim()) {
        const clean = redactProgressText(blk.text, REDACT_LIMITS.reasoning)
        if (clean && !NO_REPLY_RE.test(clean)) {
          return { action: clean, latestTimestamp }
        }
      }
    }
  }

  if (res.source === 'terminal' || res.terminalLines.length > 0 || res.terminalOutput) {
    for (let i = res.terminalLines.length - 1; i >= 0; i--) {
      const clean = redactProgressText(res.terminalLines[i], REDACT_LIMITS.reasoning)
      if (clean) return { action: clean, latestTimestamp }
    }
    if (res.terminalOutput) {
      const lines = res.terminalOutput.split(/\r?\n/).filter((l) => l.trim().length > 0)
      for (let i = lines.length - 1; i >= 0; i--) {
        const clean = redactProgressText(lines[i], REDACT_LIMITS.reasoning)
        if (clean) return { action: clean, latestTimestamp }
      }
    }
  }

  return { latestTimestamp }
}

function sliceTurnEntries(
  entries: readonly OrcaSessionTranscriptEntry[],
  requestId: string
): { turnEntries: OrcaSessionTranscriptEntry[] | null; hasSubsequentUserTurn: boolean } {
  let turnStartIdx = -1
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]
    if (e.kind === 'message' && e.role === 'user' && typeof e.text === 'string' && e.text.includes(requestId)) {
      turnStartIdx = i
      break
    }
  }
  if (turnStartIdx === -1) {
    return { turnEntries: null, hasSubsequentUserTurn: false }
  }
  let nextUserIdx = entries.length
  for (let i = turnStartIdx + 1; i < entries.length; i++) {
    const e = entries[i]
    if (e.kind === 'message' && e.role === 'user') {
      nextUserIdx = i
      break
    }
  }
  return {
    turnEntries: entries.slice(turnStartIdx + 1, nextUserIdx),
    hasSubsequentUserTurn: nextUserIdx < entries.length
  }
}

function formatCrashErrorMessage(rawError: string, toolCount: number): string {
  const clean = redactProgressText(rawError || '执行异常中断', REDACT_LIMITS.crashError) || '执行异常中断'
  if (toolCount === 0) {
    return `启动失败（未执行任何本地操作，可直接重发重试）：${clean}`
  }
  return `执行中断（已执行 ${toolCount} 次工具）：${clean}。请检查 Orca 会话状态后决定是否重试。`
}

function hasObservableMethods(client: OrcaSessionClient | null): client is OrcaSessionClient {
  if (!client) return false
  return Boolean(client.readSession || client.getWebhookRunStatus || client.listActiveWorkers)
}

/**
 * Zero-idle-cost, non-overlapping poller that observes active Orca sessions & attributed
 * orchestration workers, patches Feishu progress cards with content-hash dedup and 429 backoff,
 * enforces two-tier stall keepalive + hard cap, fail-fasts startup crashes, and recovers
 * missed `lark_bridge_complete` callbacks.
 */
export class LiveProgressPoller {
  private readonly host: LiveProgressPollerHost
  private readonly pollIntervalMs: number
  private readonly minPatchIntervalMs: number
  private readonly allowPollWithoutTransport: boolean

  private readonly trackers = new Map<string, RequestTracker>()
  private readonly dispatchLineageCache = new Map<string, CachedDispatchLineage>()
  private readonly lineageFailures = new Map<string, number>()
  private readonly botRateLimitUntil = new Map<string, number>()

  private timer: ReturnType<typeof setTimeout> | null = null
  private inFlightTick = false
  private disposed = false
  private cliFailureStreak = 0
  private workerReadOffset = 0

  constructor(options: LiveProgressPollerOptions) {
    this.host = options.host
    this.pollIntervalMs = Math.max(50, options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS)
    this.minPatchIntervalMs = Math.max(0, options.minPatchIntervalMs ?? DEFAULT_MIN_PATCH_INTERVAL_MS)
    this.allowPollWithoutTransport = options.allowPollWithoutTransport ?? false
  }

  /** Exposed for unit tests to verify zero-idle timer discipline. */
  hasPendingTimer(): boolean {
    return this.timer !== null
  }

  /** Returns the latest in-memory live progress summary for a request (used by manual progress reports). */
  getLatestLiveProgress(requestId: string): LiveProgressSummary | undefined {
    return this.trackers.get(requestId)?.latestLiveProgress
  }

  /** Synchronizes dedup & keepalive state after a manual `lark_bridge_report_progress` PATCH. */
  recordManualPatch(requestId: string, cardHash?: string, at?: number): void {
    const now = at ?? this.host.now()
    const tracker = this.getOrCreateTracker(requestId, now)
    if (cardHash) tracker.lastPatchedHash = cardHash
    tracker.lastPatchedAt = now
    tracker.lastActivityAt = Math.max(tracker.lastActivityAt, now)
  }

  notifyRequestSettled(requestId: string): void {
    this.trackers.delete(requestId)
    if (!this.hasEligibleActiveRequests()) {
      this.clearTimer()
    }
  }

  /** Arms the polling timer iff eligible in-flight requests exist and an observable CLI client is wired. */
  ensureRunning(initialDelayMs?: number): void {
    if (this.disposed) return
    if (!hasObservableMethods(this.host.getSessionClient())) return
    if (!this.hasEligibleActiveRequests()) {
      this.clearTimer()
      return
    }
    if (this.timer || this.inFlightTick) return
    this.scheduleNext(initialDelayMs ?? this.pollIntervalMs)
  }

  dispose(): void {
    this.disposed = true
    this.clearTimer()
    this.trackers.clear()
  }

  /** Deterministic single-tick entry point for unit/integration tests. */
  async pollOnce(): Promise<void> {
    if (this.disposed || this.inFlightTick) return
    this.inFlightTick = true
    try {
      await this.runTick()
    } finally {
      this.inFlightTick = false
      if (!this.hasEligibleActiveRequests()) {
        this.clearTimer()
      }
    }
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
  }

  private scheduleNext(delayMs: number): void {
    this.clearTimer()
    if (this.disposed) return
    const bounded = Math.max(50, delayMs)
    const timer = setTimeout(() => {
      this.timer = null
      void this.tickAndReschedule()
    }, bounded)
    const maybeUnref = timer as unknown as { unref?: () => void }
    maybeUnref.unref?.()
    this.timer = timer
  }

  private async tickAndReschedule(): Promise<void> {
    if (this.disposed || this.inFlightTick) return
    this.inFlightTick = true
    try {
      await this.runTick()
    } catch (err) {
      this.host.log(`live progress poller tick error: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      this.inFlightTick = false
      if (!this.disposed && hasObservableMethods(this.host.getSessionClient()) && this.hasEligibleActiveRequests()) {
        const delay =
          this.cliFailureStreak > 0
            ? CLI_BACKOFF_STEPS_MS[Math.min(this.cliFailureStreak - 1, CLI_BACKOFF_STEPS_MS.length - 1)]
            : this.pollIntervalMs
        this.scheduleNext(delay)
      } else {
        this.clearTimer()
      }
    }
  }

  private getEligibleActiveRequests(): BridgeRequestRecord[] {
    return this.host.listActiveRequests().filter((req) => {
      if (this.allowPollWithoutTransport) return true
      return this.host.hasActiveTransport(req.feishuBotId)
    })
  }

  private hasEligibleActiveRequests(): boolean {
    return this.getEligibleActiveRequests().length > 0
  }

  private getOrCreateTracker(requestId: string, baseActivityAt: number): RequestTracker {
    let tracker = this.trackers.get(requestId)
    if (!tracker) {
      tracker = {
        requestId,
        lastActivityAt: baseActivityAt,
        errorConfirmTicks: 0,
        doneConfirmTicks: 0,
        trackedWorkers: new Map()
      }
      this.trackers.set(requestId, tracker)
    }
    return tracker
  }

  private cacheLineage(lineage: CachedDispatchLineage): void {
    if (this.dispatchLineageCache.has(lineage.taskId)) {
      this.dispatchLineageCache.delete(lineage.taskId)
    }
    this.dispatchLineageCache.set(lineage.taskId, lineage)
    if (this.dispatchLineageCache.size > MAX_DISPATCH_LINEAGE_CACHE) {
      const oldestKey = this.dispatchLineageCache.keys().next().value
      if (oldestKey) this.dispatchLineageCache.delete(oldestKey)
    }
  }

  private async resolveDispatchLineage(
    worker: OrcaActiveWorkerInfo,
    client: OrcaSessionClient
  ): Promise<CachedDispatchLineage | null> {
    const cached = this.dispatchLineageCache.get(worker.taskId)
    if (cached) return cached

    if (!client.getDispatchLineage) return null
    const failures = this.lineageFailures.get(worker.taskId) ?? 0
    if (failures >= MAX_LINEAGE_FAILURES) return null

    const res = await client.getDispatchLineage({ taskId: worker.taskId }).catch(() => ({
      ok: false as const,
      cliUnavailable: true
    }))
    if (!res.ok || !res.lineage) {
      this.lineageFailures.set(worker.taskId, failures + 1)
      return null
    }
    this.lineageFailures.delete(worker.taskId)

    const info: OrcaDispatchLineageInfo = res.lineage
    let rootOrcaSessionId: string | null = info.creatorOrcaSessionId
    let rootCreatedAtMs: number | null = info.createdAtMs ?? info.dispatchedAtMs

    if (info.depth >= 2 && (worker.parentTaskId || info.creatorDispatchId)) {
      let currentParentTaskId: string | null = worker.parentTaskId ?? null
      let currentCreatorDispatchId: string | null = info.creatorDispatchId
      let resolvedRoot = false

      for (let hop = 0; hop < MAX_LINEAGE_HOPS; hop++) {
        if (!currentParentTaskId && currentCreatorDispatchId && client.getWorkerParentTaskId) {
          currentParentTaskId = await client
            .getWorkerParentTaskId({ dispatchId: currentCreatorDispatchId })
            .catch(() => null)
        }
        if (!currentParentTaskId) break

        const parentCached = this.dispatchLineageCache.get(currentParentTaskId)
        if (parentCached) {
          rootOrcaSessionId = parentCached.rootOrcaSessionId
          rootCreatedAtMs = parentCached.rootCreatedAtMs
          resolvedRoot = true
          break
        }

        const parentRes = await client.getDispatchLineage({ taskId: currentParentTaskId }).catch(() => ({
          ok: false as const
        }))
        if (!parentRes.ok || !parentRes.lineage) {
          this.lineageFailures.set(worker.taskId, failures + 1)
          return null
        }

        const pInfo = parentRes.lineage
        if (pInfo.depth <= 1 || !pInfo.creatorDispatchId) {
          rootOrcaSessionId = pInfo.creatorOrcaSessionId
          rootCreatedAtMs = pInfo.createdAtMs ?? pInfo.dispatchedAtMs
          this.cacheLineage({
            dispatchId: pInfo.dispatchId,
            taskId: pInfo.taskId,
            runId: pInfo.runId,
            creatorOrcaSessionId: pInfo.creatorOrcaSessionId,
            creatorDispatchId: pInfo.creatorDispatchId,
            parentTaskId: null,
            rootOrcaSessionId: pInfo.creatorOrcaSessionId,
            rootCreatedAtMs: pInfo.createdAtMs ?? pInfo.dispatchedAtMs,
            createdAtMs: pInfo.createdAtMs,
            depth: pInfo.depth,
            progressNote: pInfo.progressNote,
            progressUpdatedAtMs: pInfo.progressUpdatedAtMs
          })
          resolvedRoot = true
          break
        }

        currentCreatorDispatchId = pInfo.creatorDispatchId
        currentParentTaskId = null
      }

      if (!resolvedRoot) {
        // Depth >= 2 ancestor could not be resolved cleanly: never guess attribution.
        return null
      }
    }

    const entry: CachedDispatchLineage = {
      dispatchId: info.dispatchId || worker.dispatchId,
      taskId: worker.taskId,
      runId: info.runId ?? worker.runId,
      creatorOrcaSessionId: info.creatorOrcaSessionId,
      creatorDispatchId: info.creatorDispatchId,
      parentTaskId: worker.parentTaskId ?? null,
      rootOrcaSessionId: rootOrcaSessionId ? rootOrcaSessionId.toLowerCase() : null,
      rootCreatedAtMs,
      createdAtMs: info.createdAtMs,
      depth: info.depth,
      progressNote: info.progressNote,
      progressUpdatedAtMs: info.progressUpdatedAtMs
    }
    this.cacheLineage(entry)
    return entry
  }

  private async runTick(): Promise<void> {
    const client = this.host.getSessionClient()
    const rawActive = this.getEligibleActiveRequests()
    const activeIds = new Set(rawActive.map((r) => r.requestId))
    for (const key of this.trackers.keys()) {
      if (!activeIds.has(key)) this.trackers.delete(key)
    }

    if (rawActive.length === 0 || !hasObservableMethods(client)) {
      this.clearTimer()
      return
    }

    const now = this.host.now()
    let cliUnavailableCount = 0
    let cliSuccessCount = 0

    // Mutable snapshot of requests for this tick (so newly bound orcaChatId is immediately usable).
    const activeRequests: BridgeRequestRecord[] = rawActive.map((r) => ({ ...r }))
    const webhookStatusByReq = new Map<string, OrcaWebhookRunStatus | null>()

    // Step 1: Conditional webhook run lookup for non-reused requests (bind orcaChatId + early fail-fast).
    if (client.getWebhookRunStatus) {
      for (let i = 0; i < activeRequests.length; i++) {
        const req = activeRequests[i]
        if (req.sessionReused) continue
        const reqStartMs = req.dispatchedAt ?? req.createdAt
        const tracker = this.getOrCreateTracker(req.requestId, reqStartMs)
        const shouldLookup =
          !req.orcaChatId ||
          (now - reqStartMs <= WEBHOOK_RUN_LOOKBACK_WINDOW_MS && !tracker.hasSeenMainActivity) ||
          tracker.lastReadErrorOrNotFound === true
        if (!shouldLookup) continue

        const runStatus = await client
          .getWebhookRunStatus({ targetBot: req.targetBot, requestId: req.requestId })
          .catch(() => null)
        webhookStatusByReq.set(req.requestId, runStatus)
        if (runStatus) {
          cliSuccessCount++
          if (runStatus.chatSessionId && !req.orcaChatId) {
            await this.host.bindRequestOrcaChatId(req.requestId, req.conversationKey, runStatus.chatSessionId)
            activeRequests[i] = { ...req, orcaChatId: runStatus.chatSessionId }
          }
        }
      }
    }

    // Step 2: Deduplicated `agent read` per unique active `orcaChatId`.
    const sessionReads = new Map<string, OrcaSessionReadResult>()
    if (client.readSession) {
      const uniqueChatIds = new Set<string>()
      for (const req of activeRequests) {
        if (req.orcaChatId) uniqueChatIds.add(req.orcaChatId)
      }
      for (const chatId of uniqueChatIds) {
        const res = await client.readSession({ chatSessionId: chatId, limit: 15 }).catch(() => ({
          ok: false,
          cliUnavailable: true,
          entries: []
        }))
        sessionReads.set(chatId, res)
        if (res.cliUnavailable) cliUnavailableCount++
        else if (res.ok) cliSuccessCount++
      }
    }

    // Step 3: Shared `worker-list --terminal-state active --full` + deterministic attribution.
    const activeWorkersByRequest = new Map<
      string,
      Array<{ worker: OrcaActiveWorkerInfo; lineage: CachedDispatchLineage; workItem?: OrcaBotWorkItem }>
    >()
    const activeWorkerIdSet = new Set<string>()
    const botWorkByBot = new Map<string, Map<string, OrcaBotWorkItem>>()

    const requestsWithChatId = activeRequests.filter((r) => Boolean(r.orcaChatId))
    if (client.listActiveWorkers && requestsWithChatId.length > 0) {
      const listRes = await client.listActiveWorkers().catch(() => ({
        ok: false,
        cliUnavailable: true,
        workers: [] as OrcaActiveWorkerInfo[]
      }))
      if (listRes.cliUnavailable) cliUnavailableCount++
      else if (listRes.ok) cliSuccessCount++

      if (listRes.ok && listRes.workers.length > 0) {
        for (const w of listRes.workers) activeWorkerIdSet.add(w.dispatchId)

        // Group active requests by normalized orcaChatId, sorted newest first.
        const requestsByChat = new Map<string, BridgeRequestRecord[]>()
        for (const req of requestsWithChatId) {
          const key = req.orcaChatId!.toLowerCase()
          const bucket = requestsByChat.get(key) ?? []
          bucket.push(req)
          requestsByChat.set(key, bucket)
        }
        for (const bucket of requestsByChat.values()) {
          bucket.sort((a, b) => (b.dispatchedAt ?? b.createdAt) - (a.dispatchedAt ?? a.createdAt))
        }

        // First pass: resolve lineage and find root-session-matched candidates.
        const matchedCandidates: Array<{
          worker: OrcaActiveWorkerInfo
          lineage: CachedDispatchLineage
          candidates: BridgeRequestRecord[]
        }> = []
        const botsNeedingWorkList = new Set<string>()

        for (const worker of listRes.workers) {
          const lineage = await this.resolveDispatchLineage(worker, client)
          if (!lineage || !lineage.rootOrcaSessionId) continue
          const candidates = requestsByChat.get(lineage.rootOrcaSessionId)
          if (!candidates || candidates.length === 0) continue
          matchedCandidates.push({ worker, lineage, candidates })
          for (const req of candidates) {
            botsNeedingWorkList.add(req.targetBot)
          }
        }

        // Query cached `bot work list` only for bots that have root-session-matched active workers.
        if (client.listBotWork && botsNeedingWorkList.size > 0) {
          for (const targetBot of botsNeedingWorkList) {
            const items = await client.listBotWork({ targetBot }).catch(() => [] as OrcaBotWorkItem[])
            const map = new Map<string, OrcaBotWorkItem>()
            for (const item of items) map.set(item.dispatchId, item)
            botWorkByBot.set(targetBot, map)
          }
        }

        // Second pass: apply strict turn creation-time gate and latest-request tie-breaker.
        for (const { worker, lineage, candidates } of matchedCandidates) {
          let chosenReq: BridgeRequestRecord | null = null
          let chosenWorkItem: OrcaBotWorkItem | undefined

          for (const req of candidates) {
            const workItem = botWorkByBot.get(req.targetBot)?.get(worker.dispatchId)
            const workerStartMs = lineage.rootCreatedAtMs ?? workItem?.startedAtMs ?? lineage.createdAtMs
            const reqStartMs = req.dispatchedAt ?? req.createdAt
            if (workerStartMs !== null && workerStartMs < reqStartMs - WORKER_START_SKEW_MS) {
              continue
            }
            chosenReq = req
            chosenWorkItem = workItem
            break
          }

          if (chosenReq) {
            const list = activeWorkersByRequest.get(chosenReq.requestId) ?? []
            list.push({ worker, lineage, workItem: chosenWorkItem })
            activeWorkersByRequest.set(chosenReq.requestId, list)
          }
        }
      }
    }

    // Step 4: Sync sticky tracked workers per request + collect active workers eligible for worker-read.
    const readableWorkers: Array<{
      requestId: string
      tracked: TrackedWorkerState
      worker: OrcaActiveWorkerInfo
    }> = []

    for (const req of activeRequests) {
      const reqStartMs = req.dispatchedAt ?? req.createdAt
      const tracker = this.getOrCreateTracker(req.requestId, reqStartMs)
      const attributed = activeWorkersByRequest.get(req.requestId) ?? []
      const attributedIds = new Set(attributed.map((a) => a.worker.dispatchId))

      for (const { worker, lineage, workItem } of attributed) {
        const existing = tracker.trackedWorkers.get(worker.dispatchId)
        const harnessModel = formatHarnessModel(worker, workItem)
        const waitingOnHuman = isWorkerWaitingOnHuman(worker, existing?.waitingOnHuman)
        const progressNote = workItem?.progressNote ?? lineage.progressNote
        const progressUpdatedAtMs = workItem?.progressUpdatedAtMs ?? lineage.progressUpdatedAtMs ?? null

        if (existing) {
          existing.harnessModel = harnessModel
          existing.workspace = workItem?.workspace ?? worker.workspace ?? existing.workspace
          existing.title = workItem?.title ?? existing.title
          existing.isActive = true
          existing.waitingOnHuman = waitingOnHuman
          existing.state = waitingOnHuman ? 'waiting_human' : 'working'
          existing.livenessObservedAt = worker.livenessObservedAt ?? existing.livenessObservedAt
          existing.evidenceLastObservedAt = worker.evidenceLastObservedAt ?? existing.evidenceLastObservedAt
          if (progressUpdatedAtMs && (!existing.progressUpdatedAtMs || progressUpdatedAtMs > existing.progressUpdatedAtMs)) {
            existing.progressUpdatedAtMs = progressUpdatedAtMs
            if (progressNote && (!existing.lastMessageTimestamp || progressUpdatedAtMs >= existing.lastMessageTimestamp)) {
              existing.latestAction = redactProgressText(progressNote, REDACT_LIMITS.reasoning)
            }
          } else if (!existing.latestAction && progressNote) {
            existing.latestAction = redactProgressText(progressNote, REDACT_LIMITS.reasoning)
          }
        } else {
          tracker.trackedWorkers.set(worker.dispatchId, {
            dispatchId: worker.dispatchId,
            taskId: worker.taskId,
            harnessModel,
            workspace: workItem?.workspace ?? worker.workspace,
            title: workItem?.title,
            isActive: true,
            waitingOnHuman,
            state: waitingOnHuman ? 'waiting_human' : 'working',
            latestAction: progressNote ? redactProgressText(progressNote, REDACT_LIMITS.reasoning) : undefined,
            livenessObservedAt: worker.livenessObservedAt,
            evidenceLastObservedAt: worker.evidenceLastObservedAt,
            progressUpdatedAtMs
          })
        }
      }

      // Queue up to MAX_WORKERS_DISPLAYED active workers for incremental worker-read.
      for (const { worker } of attributed.slice(0, MAX_WORKERS_DISPLAYED)) {
        const tracked = tracker.trackedWorkers.get(worker.dispatchId)
        if (tracked) readableWorkers.push({ requestId: req.requestId, tracked, worker })
      }

      // Handle previously tracked workers that left active state -> one final worker-read!
      for (const tracked of tracker.trackedWorkers.values()) {
        if (!attributedIds.has(tracked.dispatchId) && !activeWorkerIdSet.has(tracked.dispatchId) && tracked.isActive) {
          tracked.isActive = false
          tracked.waitingOnHuman = false
          if (!tracked.finalReadDone) {
            tracked.finalReadDone = true
            let workItem = botWorkByBot.get(req.targetBot)?.get(tracked.dispatchId)
            if (!workItem && client.listBotWork) {
              const items = await client.listBotWork({ targetBot: req.targetBot }).catch(() => [] as OrcaBotWorkItem[])
              const map = new Map<string, OrcaBotWorkItem>()
              for (const item of items) map.set(item.dispatchId, item)
              botWorkByBot.set(req.targetBot, map)
              workItem = map.get(tracked.dispatchId)
            }
            if (client.readWorker) {
              const finalRead = await client
                .readWorker({ dispatchId: tracked.dispatchId, limit: 4 })
                .catch(() => ({ ok: false, messages: [], terminalLines: [] }) as OrcaWorkerReadResult)
              if (finalRead.ok) {
                cliSuccessCount++
                const extracted = extractWorkerReadAction(finalRead)
                if (extracted.action) tracked.latestAction = extracted.action
                if (extracted.latestTimestamp !== undefined) {
                  tracked.lastMessageTimestamp = extracted.latestTimestamp
                }
              }
            }
            const itemState = workItem?.state?.toLowerCase()
            if (itemState === 'failed' || itemState === 'error') {
              tracked.state = 'failed'
            } else if (itemState === 'stopped' || itemState === 'cancelled') {
              tracked.state = 'stopped'
            } else {
              tracked.state = 'completed'
            }
          }
        }
      }
    }

    // Step 5: Incremental `worker-read` capped at MAX_WORKER_READS_PER_TICK (round-robin).
    if (client.readWorker && readableWorkers.length > 0) {
      const count = Math.min(MAX_WORKER_READS_PER_TICK, readableWorkers.length)
      const startOffset = this.workerReadOffset % readableWorkers.length
      for (let i = 0; i < count; i++) {
        const entry = readableWorkers[(startOffset + i) % readableWorkers.length]
        const res = await client
          .readWorker({
            dispatchId: entry.tracked.dispatchId,
            cursor: entry.tracked.cursor,
            limit: 6
          })
          .catch(() => ({ ok: false, cliUnavailable: true, messages: [], terminalLines: [] }) as OrcaWorkerReadResult)
        if (res.cliUnavailable) {
          cliUnavailableCount++
          continue
        }
        if (res.sourceChanged) {
          entry.tracked.cursor = undefined
          continue
        }
        if (res.ok) {
          cliSuccessCount++
          if (res.cursor) entry.tracked.cursor = res.cursor
          const waiting = isWorkerWaitingOnHuman(entry.worker, res.waitingOnHuman)
          entry.tracked.waitingOnHuman = waiting
          entry.tracked.state = waiting ? 'waiting_human' : 'working'
          const extracted = extractWorkerReadAction(res)
          if (extracted.action) entry.tracked.latestAction = extracted.action
          if (extracted.latestTimestamp !== undefined) {
            entry.tracked.lastMessageTimestamp = extracted.latestTimestamp
          }
        }
      }
      this.workerReadOffset = (startOffset + count) % readableWorkers.length
    }

    // Step 6: Per-request state machine evaluation (Fail-Fast, Missed-Complete, Keepalive, Card PATCH).
    const stallTimeoutMs = this.host.getRequestTimeoutSec() * 1000
    const hardCapMs = this.host.getMaxRequestDurationMs(stallTimeoutMs)
    const coalesceMs = Math.min(DEADLINE_EXTEND_COALESCE_MS, Math.max(1_000, Math.floor(stallTimeoutMs / 3)))

    for (const req of activeRequests) {
      if (this.host.isRequestSettled(req.requestId)) {
        this.trackers.delete(req.requestId)
        continue
      }

      const reqStartMs = req.dispatchedAt ?? req.createdAt
      const tracker = this.getOrCreateTracker(req.requestId, reqStartMs)
      let sessionRead = req.orcaChatId ? sessionReads.get(req.orcaChatId) : undefined
      let webhookRun = webhookStatusByReq.get(req.requestId) ?? null

      // If readSession reported error/notFound on a non-reused request and we didn't query webhook run yet, check now.
      const readFailedOrMissing = Boolean(sessionRead && !sessionRead.ok && !sessionRead.cliUnavailable)
      if (!req.sessionReused && !webhookStatusByReq.has(req.requestId) && readFailedOrMissing && client.getWebhookRunStatus) {
        webhookRun = await client
          .getWebhookRunStatus({ targetBot: req.targetBot, requestId: req.requestId })
          .catch(() => null)
        webhookStatusByReq.set(req.requestId, webhookRun)
      }

      let sliced =
        sessionRead?.ok && sessionRead.entries.length > 0
          ? sliceTurnEntries(sessionRead.entries, req.requestId)
          : { turnEntries: null, hasSubsequentUserTurn: false }

      // One-time wider fallback read (`--limit 100`) if truncated & done and turnStartIdx was pushed off window.
      if (
        sliced.turnEntries === null &&
        sessionRead?.ok &&
        sessionRead.limited === true &&
        sessionRead.state === 'done' &&
        now - reqStartMs > 15_000 &&
        !tracker.didWiderBoundaryRead &&
        req.orcaChatId &&
        client.readSession
      ) {
        tracker.didWiderBoundaryRead = true
        const wider = await client.readSession({ chatSessionId: req.orcaChatId, limit: 100 }).catch(() => null)
        if (wider?.ok) {
          sessionRead = wider
          sliced = sliceTurnEntries(wider.entries, req.requestId)
        }
      }

      const { turnEntries, hasSubsequentUserTurn } = sliced
      const toolEntries = turnEntries ? turnEntries.filter((e) => e.kind === 'tool') : []
      const toolCount = toolEntries.length
      const lastTool = toolEntries[toolEntries.length - 1]
      const lastEntry = turnEntries && turnEntries.length > 0 ? turnEntries[turnEntries.length - 1] : undefined
      const hasMainActivity = Boolean(turnEntries && turnEntries.length > 0)
      if (hasMainActivity) tracker.hasSeenMainActivity = true
      tracker.lastReadErrorOrNotFound = readFailedOrMissing || lastEntry?.kind === 'error'

      // --- [1. Class A Fail-Fast Crash Detection (NO auto-retry)] ---
      if (
        webhookRun &&
        (webhookRun.status === 'dispatch_failed' ||
          webhookRun.status === 'failed' ||
          webhookRun.status === 'cancelled')
      ) {
        const transcriptError =
          lastEntry?.kind === 'error' && lastEntry.text
            ? lastEntry.text
            : !req.sessionReused && sessionRead?.ok
              ? [...sessionRead.entries].reverse().find((e) => e.kind === 'error' && e.text)?.text
              : undefined
        const rawErr = transcriptError || webhookRun.error || `Webhook run ended with status: ${webhookRun.status}`
        await this.host.settleFromPoller(req.requestId, 'failed', {
          errorMessage: formatCrashErrorMessage(rawErr, toolCount)
        })
        this.trackers.delete(req.requestId)
        continue
      }

      if (turnEntries !== null && lastEntry?.kind === 'error' && sessionRead?.state !== 'working') {
        tracker.errorConfirmTicks++
        let confirmed = tracker.errorConfirmTicks >= 2
        if (!confirmed && sessionRead?.state === undefined && req.orcaChatId && client.showSession) {
          const showRes = await client.showSession({ chatSessionId: req.orcaChatId }).catch(() => null)
          if (showRes?.ok && (showRes.places.length === 0 || showRes.places.every((p) => p.state !== 'working'))) {
            confirmed = true
          }
        }
        if (confirmed) {
          const rawErr = lastEntry.text || '执行异常中断'
          await this.host.settleFromPoller(req.requestId, 'failed', {
            errorMessage: formatCrashErrorMessage(rawErr, toolCount)
          })
          this.trackers.delete(req.requestId)
          continue
        }
      } else {
        tracker.errorConfirmTicks = 0
      }

      // --- [2. Class C Missed `lark_bridge_complete` Double Safety Net] ---
      const allTrackedWorkers = Array.from(tracker.trackedWorkers.values())
      const activeTrackedWorkers = allTrackedWorkers.filter((w) => w.isActive)

      if (sessionRead?.state === 'working') {
        tracker.doneConfirmTicks = 0
        tracker.allWorkersFinishedAt = undefined
      } else if (turnEntries !== null && (sessionRead?.state === 'done' || hasSubsequentUserTurn)) {
        if (activeTrackedWorkers.length > 0) {
          // (3a) Active attributed workers still running: keep alive in background_workers mode!
          tracker.doneConfirmTicks = 0
          tracker.allWorkersFinishedAt = undefined
        } else {
          // (3b) Workers just finished: give main session 20s handoff grace to wake & call complete/notify.
          let inGraceWindow = false
          if (allTrackedWorkers.length > 0 && !hasSubsequentUserTurn) {
            if (tracker.allWorkersFinishedAt === undefined) {
              tracker.allWorkersFinishedAt = now
            }
            if (now - tracker.allWorkersFinishedAt < WORKER_HANDOFF_GRACE_MS) {
              inGraceWindow = true
              tracker.doneConfirmTicks = 0
            }
          }

          if (!inGraceWindow) {
            tracker.doneConfirmTicks++
            if (hasSubsequentUserTurn || tracker.doneConfirmTicks >= 2) {
              // (3c) Confirmed missed complete: resolve answer cleanly without ever leaking NO_REPLY.
              const realAssistantEntry = [...turnEntries]
                .reverse()
                .find(
                  (e) =>
                    e.kind === 'message' &&
                    e.role === 'assistant' &&
                    typeof e.text === 'string' &&
                    e.text.trim().length > 0 &&
                    !NO_REPLY_RE.test(e.text.trim())
                )

              if (realAssistantEntry?.text) {
                await this.host.settleFromPoller(req.requestId, 'completed', {
                  finalAnswer: realAssistantEntry.text.trim()
                })
                this.trackers.delete(req.requestId)
                continue
              }

              // Cross-check matching proactive notify delivered since this request started.
              const matchedNotify = this.host
                .listAllRequests()
                .filter(
                  (r) =>
                    r.kind === 'notify' &&
                    r.outcome === 'completed' &&
                    r.conversationKey === req.conversationKey &&
                    r.createdAt >= reqStartMs
                )
                .sort((a, b) => b.createdAt - a.createdAt)[0]

              if (matchedNotify) {
                const preview = matchedNotify.promptText
                  ? redactProgressText(matchedNotify.promptText, 140)
                  : ''
                const summary = preview
                  ? `结果已通过推送消息送达（Notify: \`${matchedNotify.requestId}\`）：\n> ${preview}`
                  : `结果已通过推送消息送达（Notify: \`${matchedNotify.requestId}\`）。`
                await this.host.settleFromPoller(req.requestId, 'completed', { finalAnswer: summary })
                this.trackers.delete(req.requestId)
                continue
              }

              // Settled tracked workers summary (when no assistant text or notify arrived after grace).
              if (allTrackedWorkers.length > 0) {
                const anyFailed = allTrackedWorkers.some((w) => w.state === 'failed')
                const allFailed = allTrackedWorkers.every((w) => w.state === 'failed')
                const lines = allTrackedWorkers.slice(0, 5).map((w) => {
                  const icon = w.state === 'completed' ? '✅' : w.state === 'failed' ? '❌' : '⏹'
                  const label = w.title ? `${w.harnessModel} — ${redactProgressText(w.title, 50)}` : w.harnessModel
                  const act = w.latestAction ? `（${w.latestAction}）` : ''
                  return `- ${icon} ${label}${act}`
                })
                if (allFailed) {
                  await this.host.settleFromPoller(req.requestId, 'failed', {
                    errorMessage: `后台 Worker 已结束但未回传结果：\n${lines.join('\n')}`
                  })
                } else {
                  const prefix = anyFailed ? '后台 Worker 已结束（部分失败）：' : '后台 Worker 已完成：'
                  await this.host.settleFromPoller(req.requestId, 'completed', {
                    finalAnswer: `${prefix}\n${lines.join('\n')}`
                  })
                }
                this.trackers.delete(req.requestId)
                continue
              }

              // Pure NO_REPLY or empty turn without workers/notify: close cleanly (never leak "NO_REPLY").
              await this.host.settleFromPoller(req.requestId, 'completed', {
                finalAnswer: '本轮处理已结束（未产生额外飞书回复内容）。'
              })
              this.trackers.delete(req.requestId)
              continue
            }
          }
        }
      }

      // --- [3. Class B Active Keepalive (Anti-Zombie) + Hard Cap] ---
      const fingerprintPayload = {
        mainEntryCount: turnEntries ? turnEntries.length : 0,
        lastMainKind: lastEntry?.kind ?? '',
        lastMainState: lastEntry?.state ?? '',
        lastMainTool: lastTool?.name ?? '',
        lastMainToolState: lastTool?.state ?? '',
        manualProgressCount: req.progressHistory.length,
        workers: allTrackedWorkers
          .map((w) => [
            w.dispatchId,
            w.isActive,
            w.state,
            w.cursor ?? '',
            w.lastMessageTimestamp ?? 0,
            w.livenessObservedAt ?? 0,
            w.evidenceLastObservedAt ?? 0,
            w.progressUpdatedAtMs ?? 0,
            w.latestAction ?? ''
          ])
          .sort((a, b) => String(a[0]).localeCompare(String(b[0])))
      }
      const fingerprint = sha256Hex(JSON.stringify(fingerprintPayload))
      const anyWorkerWaitingHuman = activeTrackedWorkers.some((w) => w.waitingOnHuman)

      if (tracker.lastActivityFingerprint === undefined) {
        tracker.lastActivityFingerprint = fingerprint
        if (hasMainActivity || activeTrackedWorkers.length > 0) {
          tracker.lastActivityAt = Math.max(tracker.lastActivityAt, now)
        }
      } else if (fingerprint !== tracker.lastActivityFingerprint) {
        tracker.lastActivityFingerprint = fingerprint
        tracker.lastActivityAt = now
      } else if (anyWorkerWaitingHuman) {
        // Explicit human-wait is healthy and bounded by hardCapAt.
        tracker.lastActivityAt = now
      }

      const hardCapAt = reqStartMs + hardCapMs
      const nextDeadline = Math.min(hardCapAt, tracker.lastActivityAt + stallTimeoutMs)
      if (
        nextDeadline > req.deadlineAt &&
        (nextDeadline - req.deadlineAt >= coalesceMs || nextDeadline === hardCapAt)
      ) {
        await this.host.extendRequestDeadline(req.requestId, nextDeadline)
      }

      // --- [4. Live Card Summary & Guarded In-Place PATCH] ---
      const hasObservableProgress =
        hasMainActivity || allTrackedWorkers.length > 0 || sessionRead?.state === 'working'
      if (!hasObservableProgress) continue

      const mainState: LiveProgressSummary['mainState'] =
        activeTrackedWorkers.length > 0 && sessionRead?.state !== 'working'
          ? 'background_workers'
          : sessionRead?.state === 'working'
            ? 'working'
            : anyWorkerWaitingHuman
              ? 'waiting_human'
              : hasMainActivity
                ? 'working'
                : 'queued'

      const sortedWorkers = [...allTrackedWorkers].sort((a, b) => {
        const rank = (w: TrackedWorkerState): number =>
          w.isActive && w.waitingOnHuman ? 0 : w.isActive ? 1 : 2
        return rank(a) - rank(b) || a.dispatchId.localeCompare(b.dispatchId)
      })
      const renderedWorkers: LiveWorkerSummary[] = sortedWorkers.slice(0, MAX_WORKERS_DISPLAYED).map((w) => ({
        dispatchId: w.dispatchId,
        harnessModel: w.harnessModel,
        ...(w.workspace ? { workspace: w.workspace } : {}),
        ...(w.title ? { title: w.title } : {}),
        state: w.state,
        ...(w.latestAction ? { latestAction: w.latestAction } : {})
      }))
      const overflowWorkersCount = Math.max(0, sortedWorkers.length - renderedWorkers.length)

      const mainToolState: LiveProgressSummary['mainToolState'] =
        lastTool?.state === 'running'
          ? 'running'
          : lastTool?.state === 'error'
            ? 'error'
            : lastTool?.state === 'completed'
              ? 'completed'
              : undefined

      const liveProgress: LiveProgressSummary = {
        mainState,
        ...(lastTool?.name ? { mainToolName: lastTool.name } : {}),
        ...(mainToolState ? { mainToolState } : {}),
        ...(toolCount > 0 ? { mainToolCount: toolCount } : {}),
        workers: renderedWorkers,
        ...(overflowWorkersCount > 0 ? { overflowWorkersCount } : {})
      }
      tracker.latestLiveProgress = liveProgress

      if (tracker.livePatchDisabled || !req.progressMessageId) continue
      const botId = req.feishuBotId ?? DEFAULT_FEISHU_BOT_ID
      if ((this.botRateLimitUntil.get(botId) ?? 0) > now) continue
      if (tracker.lastPatchedAt !== undefined && now - tracker.lastPatchedAt < this.minPatchIntervalMs) continue

      try {
        const patchResult = await this.host.patchLiveProgressCard(req.requestId, liveProgress, tracker.lastPatchedHash)
        if (patchResult.cardHash) {
          tracker.lastPatchedHash = patchResult.cardHash
        }
        if (patchResult.patched) {
          tracker.lastPatchedAt = now
        }
      } catch (err) {
        if (err instanceof FeishuOpenApiError) {
          if (err.isRateLimited) {
            const backoffMs = Math.max(err.retryAfterMs ?? 5_000, 3_000)
            this.botRateLimitUntil.set(botId, now + backoffMs)
            this.host.log(`live progress PATCH rate-limited for bot=${botId}; backing off ${backoffMs}ms`)
            continue
          }
          if (err.feishuCode !== undefined && PERMANENT_CARD_ERROR_CODES.has(err.feishuCode)) {
            tracker.livePatchDisabled = true
            this.host.log(
              `live progress PATCH permanently disabled for ${req.requestId} (code=${err.feishuCode})`
            )
            continue
          }
        }
        this.host.log(
          `live progress PATCH failed for ${req.requestId}: ${err instanceof Error ? err.message : String(err)}`
        )
      }
    }

    if (cliUnavailableCount > 0 && cliSuccessCount === 0) {
      this.cliFailureStreak++
    } else if (cliSuccessCount > 0) {
      this.cliFailureStreak = 0
    }
  }
}
