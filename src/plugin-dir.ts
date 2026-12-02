// Locates this plugin's folder from inside the running worker, for the setup wizard's
// `orca bot tools add "node '<dir>/scripts/mcp-bridge.mjs'"` command.
//
// Orca loads `.ts` workers through a module loader that keeps ES module semantics, so
// `import.meta.url` normally points at this very file (`<dir>/src/plugin-dir.ts`). Because a host
// could also serve transpiled code from a cache or a non-file URL, every candidate is verified on
// disk (manifest id + bridge script) before it is shown; otherwise the wizard shows a placeholder.

import { access, readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { SetupSnapshot } from './types'

const PLUGIN_ID = 'lark-bot-bridge'

export type PluginDirInfo = Pick<SetupSnapshot, 'pluginDir' | 'mcpBridgePath' | 'pluginDirSource'>

export const UNRESOLVED_PLUGIN_DIR: PluginDirInfo = {
  pluginDir: null,
  mcpBridgePath: null,
  pluginDirSource: 'unresolved'
}

/** URL of this module as the host loaded it (a `file:` URL when loaded from disk). */
export function currentModuleUrl(): string {
  return import.meta.url
}

/** `<dir>/src/plugin-dir.ts` -> `<dir>`, only for `file:` URLs. */
export function pluginDirFromModuleUrl(moduleUrl: string | undefined): string | null {
  if (!moduleUrl || !moduleUrl.startsWith('file:')) return null
  try {
    return dirname(dirname(fileURLToPath(moduleUrl)))
  } catch {
    return null
  }
}

async function isThisPluginRoot(dir: string): Promise<boolean> {
  try {
    await access(join(dir, 'scripts', 'mcp-bridge.mjs'))
    const manifest = JSON.parse(await readFile(join(dir, 'orca-plugin.json'), 'utf8')) as { id?: unknown }
    return manifest.id === PLUGIN_ID
  } catch {
    return false
  }
}

export async function resolvePluginDir(options: { moduleUrl?: string; cwd?: string }): Promise<PluginDirInfo> {
  const candidates: Array<{ source: 'module' | 'cwd'; dir: string | null }> = [
    { source: 'module', dir: pluginDirFromModuleUrl(options.moduleUrl) },
    { source: 'cwd', dir: options.cwd ?? null }
  ]
  for (const { source, dir } of candidates) {
    if (dir && (await isThisPluginRoot(dir))) {
      const root = resolve(dir)
      return { pluginDir: root, mcpBridgePath: join(root, 'scripts', 'mcp-bridge.mjs'), pluginDirSource: source }
    }
  }
  return UNRESOLVED_PLUGIN_DIR
}
