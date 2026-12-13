import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

function resolveBuiltinExtensionPath(baseName: string): string | null {
  const here = dirname(fileURLToPath(import.meta.url))
  const candidates = [
    join(here, 'pi-extensions', `${baseName}.js`),
    join(here, '..', 'pi-extensions', `${baseName}.ts`),
    join(here, '..', 'pi-extensions', `${baseName}.js`)
  ]

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return null
}

/**
 * Resolves the bundled built-in `acp-plan-mode` extension path for either the compiled `dist/`
 * bundle or the `tsx` TypeScript runtime.
 */
export function resolveBuiltinPlanExtensionPath(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.PI_ACP_DISABLE_BUILTIN_PLAN_MODE === 'true') return null
  return resolveBuiltinExtensionPath('acp-plan-mode')
}

/**
 * Resolves the bundled built-in `subagent` extension path for either the compiled `dist/`
 * bundle or the `tsx` TypeScript runtime.
 */
export function resolveBuiltinSubagentExtensionPath(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.PI_ACP_DISABLE_BUILTIN_SUBAGENT === 'true') return null
  return resolveBuiltinExtensionPath('subagent')
}
