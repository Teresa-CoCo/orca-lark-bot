// The panel <-> worker contract, declared once so src/panel.tsx and src/worker.ts stay typed.
import type { LocalOrcaBotInfo } from './bot/orca-session-client'
import type {
  AppRegistrationSnapshot,
  BridgeSettings,
  BridgeSnapshot,
  ConnectionState,
  FetchFeishuChatsResult,
  GroupReplyMode,
  OwnerMode
} from './types'

export type SettingsPatch = Partial<
  Pick<
    BridgeSettings,
    | 'appId'
    | 'domain'
    | 'targetBot'
    | 'webhookUrl'
    | 'botRoutes'
    | 'allowedChatIds'
    | 'requestTimeoutSec'
    | 'allowGroupPrefixWithoutMention'
    | 'groupReplyMode'
  >
>

export interface BotProfilePatch {
  name?: string
  enabled?: boolean
  appId?: string
  domain?: string
  defaultTargetBot?: string
  allowGroupPrefixWithoutMention?: boolean
  allowGroupThreadWithoutMention?: boolean
  groupReplyMode?: GroupReplyMode
  ownerMode?: OwnerMode
}

declare module 'orca' {
  interface PluginRequests {
    /** Full bridge snapshot for rendering the right-sidebar panel. */
    'bridge.getSnapshot': { output: BridgeSnapshot }
    /** Persists Feishu App Secret in Orca secrets:own without echoing it back. */
    'bridge.saveSecret': {
      input: { botId?: string; appSecret: string }
      output: { ok: true; hasAppSecret: boolean }
    }
    /** Clears stored Feishu App Secret from secrets:own. */
    'bridge.clearSecret': {
      input: { botId?: string } | undefined
      output: { ok: true; hasAppSecret: boolean }
    }
    /** Generates a 6-digit random pairing code (10m TTL, max 5 failed attempts). */
    'bridge.generatePairingCode': {
      input: { botId?: string } | undefined
      output: { code: string; expiresAt: number }
    }
    /** Revokes the currently paired Owner open_id and any pending pairing code. */
    'bridge.revokePairing': {
      input: { botId?: string } | undefined
      output: { ok: true }
    }
    /** Reconnects one (or the default) Feishu persistent WebSocket transport. */
    'bridge.reconnect': {
      input: { botId?: string } | undefined
      output: { ok: boolean; state: ConnectionState; error?: string }
    }
    /** Disconnects one (or the default) active Feishu transport cleanly. */
    'bridge.disconnect': {
      input: { botId?: string } | undefined
      output: { ok: true }
    }
    /**
     * Legacy single-bot settings update (targets the default bot + global requestTimeoutSec).
     * Webhook URLs are written to `secrets:own` rather than plaintext settings.
     */
    'bridge.updateSettings': {
      input: SettingsPatch
      output: BridgeSnapshot
    }
    /** Sweeps overdue in-flight requests and transitions them to timeout -> posted. */
    'bridge.sweepTimeouts': {
      output: { timedOutIds: string[] }
    }
    /** Starts one-click Feishu app creation for the selected (or default) Feishu bot. */
    'bridge.startAppRegistration': {
      input: { botId?: string; replaceExisting?: boolean }
      output: AppRegistrationSnapshot
    }
    /** Cancels a waiting one-click creation for the selected (or default) Feishu bot. */
    'bridge.cancelAppRegistration': {
      input: { botId?: string } | undefined
      output: AppRegistrationSnapshot
    }

    // --- Multi-bot v2, Exempt Groups & Encrypted Webhook RPCs ---

    /** Creates a new Feishu bot instance in `bridge:bots:v2`. */
    'bridge.createBot': {
      input: { name: string; defaultTargetBot?: string; domain?: string; ownerMode?: OwnerMode }
      output: { botId: string; snapshot: BridgeSnapshot }
    }
    /** Stops, wipes secrets for, and deletes a Feishu bot instance. */
    'bridge.deleteBot': {
      input: { botId: string }
      output: BridgeSnapshot
    }
    /** Updates non-secret profile fields for a specific Feishu bot instance. */
    'bridge.updateBot': {
      input: { botId: string; patch: BotProfilePatch }
      output: BridgeSnapshot
    }
    /** Saves a bot's Feishu App Secret in `secrets:own` (never echoed). */
    'bridge.saveBotSecret': {
      input: { botId?: string; appSecret: string }
      output: { ok: true; hasAppSecret: boolean; snapshot: BridgeSnapshot }
    }
    /** Clears a bot's Feishu App Secret from `secrets:own` and disconnects its WS. */
    'bridge.clearBotSecret': {
      input: { botId?: string }
      output: { ok: true; hasAppSecret: boolean; snapshot: BridgeSnapshot }
    }
    /** Saves a bot's default Orca Webhook URL into `secrets:own` (only masked preview stored in profile). */
    'bridge.saveBotWebhook': {
      input: { botId?: string; webhookUrl: string }
      output: BridgeSnapshot
    }
    /** Clears a bot's default Orca Webhook URL from `secrets:own`. */
    'bridge.clearBotWebhook': {
      input: { botId?: string }
      output: BridgeSnapshot
    }
    /** Adds or updates an extra `/<BotName>` Orca route with its Webhook URL stored in `secrets:own`. */
    'bridge.upsertBotRoute': {
      input: { botId?: string; name: string; webhookUrl: string }
      output: BridgeSnapshot
    }
    /** Deletes an extra `/<BotName>` route and removes its Webhook URL from `secrets:own`. */
    'bridge.deleteBotRoute': {
      input: { botId?: string; routeId: string }
      output: BridgeSnapshot
    }
    /** Fetches groups the specified Feishu bot belongs to (returns structured scope hint on 99991672). */
    'bridge.fetchFeishuChats': {
      input: { botId?: string } | undefined
      output: FetchFeishuChatsResult
    }
    /** Adds or updates an exempt (allowlisted) group entry for a Feishu bot. */
    'bridge.upsertExemptGroup': {
      input: { botId?: string; chatId: string; name?: string; allowNonOwner?: boolean }
      output: BridgeSnapshot
    }
    /** Removes an exempt group entry for a Feishu bot. */
    'bridge.removeExemptGroup': {
      input: { botId?: string; chatId: string }
      output: BridgeSnapshot
    }
    /** Lists local Orca bots via `orca bot list --json` (degrades cleanly to `[]` if unavailable). */
    'bridge.listLocalOrcaBots': {
      output: { bots: LocalOrcaBotInfo[] }
    }
    /** Updates global settings (`requestTimeoutSec` and `sessionReuseEnabled`). */
    'bridge.updateGlobalSettings': {
      input: { requestTimeoutSec?: number; sessionReuseEnabled?: boolean }
      output: BridgeSnapshot
    }
  }

  interface PluginPanelEvents {
    /** Pushed to every open panel whenever connection, pairing, or request state changes. */
    'bridge.snapshot': BridgeSnapshot
  }
}
