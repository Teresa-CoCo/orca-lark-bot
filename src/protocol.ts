// The panel <-> worker contract, declared once so src/panel.tsx and src/worker.ts stay typed.
import type { AppRegistrationSnapshot, BridgeSettings, BridgeSnapshot, ConnectionState } from './types'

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

declare module 'orca' {
  interface PluginRequests {
    /** Full bridge snapshot for rendering the right-sidebar panel. */
    'bridge.getSnapshot': { output: BridgeSnapshot }
    /** Persists Feishu App Secret in Orca secrets:own without echoing it back. */
    'bridge.saveSecret': {
      input: { appSecret: string }
      output: { ok: true; hasAppSecret: boolean }
    }
    /** Clears stored Feishu App Secret from secrets:own. */
    'bridge.clearSecret': { output: { ok: true; hasAppSecret: boolean } }
    /** Generates a 6-digit random pairing code (10m TTL, max 5 failed attempts). */
    'bridge.generatePairingCode': {
      output: { code: string; expiresAt: number }
    }
    /** Revokes the currently paired Owner open_id and any pending pairing code. */
    'bridge.revokePairing': { output: { ok: true } }
    /** Reconnects the Feishu persistent WebSocket transport using current settings & secret. */
    'bridge.reconnect': {
      output: { ok: boolean; state: ConnectionState; error?: string }
    }
    /** Disconnects the active Feishu transport cleanly. */
    'bridge.disconnect': { output: { ok: true } }
    /**
     * Updates basic bridge settings from the sidebar panel.
     * `requestTimeoutSec` must be an integer in 5..3600, `groupReplyMode` one of `in-place` | `owner-dm`,
     * `allowGroupPrefixWithoutMention` a boolean; anything else is rejected without persisting.
     */
    'bridge.updateSettings': {
      input: SettingsPatch
      output: BridgeSnapshot
    }
    /** Sweeps overdue in-flight requests and transitions them to timeout -> posted. */
    'bridge.sweepTimeouts': {
      output: { timedOutIds: string[] }
    }
    /**
     * Starts one-click Feishu app creation (least-privilege scopes + im.message.receive_v1) and
     * returns at once with the confirmation link; progress arrives in `bridge.snapshot`. When
     * credentials already exist it is refused with `conflict` unless `replaceExisting` is true.
     * While a creation is waiting, returns that one instead of starting another.
     */
    'bridge.startAppRegistration': {
      input: { replaceExisting?: boolean }
      output: AppRegistrationSnapshot
    }
    /** Cancels a waiting one-click creation (no-op otherwise). */
    'bridge.cancelAppRegistration': {
      output: AppRegistrationSnapshot
    }
  }

  interface PluginPanelEvents {
    /** Pushed to every open panel whenever connection, pairing, or request state changes. */
    'bridge.snapshot': BridgeSnapshot
  }
}
