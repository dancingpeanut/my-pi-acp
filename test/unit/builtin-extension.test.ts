import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import {
  resolveBuiltinPlanExtensionPath,
  resolveBuiltinSubagentExtensionPath
} from '../../src/pi-rpc/builtin-extension.js'

test('resolveBuiltinPlanExtensionPath: returns null when disabled and resolves existing path otherwise', () => {
  assert.equal(resolveBuiltinPlanExtensionPath({ PI_ACP_DISABLE_BUILTIN_PLAN_MODE: 'true' }), null)

  const resolved = resolveBuiltinPlanExtensionPath({})
  assert.ok(resolved)
  assert.equal(existsSync(resolved), true)
  assert.match(resolved, /acp-plan-mode\.(ts|js)$/)
})

test('resolveBuiltinSubagentExtensionPath: returns null when disabled and resolves existing path otherwise', () => {
  assert.equal(resolveBuiltinSubagentExtensionPath({ PI_ACP_DISABLE_BUILTIN_SUBAGENT: 'true' }), null)

  const resolved = resolveBuiltinSubagentExtensionPath({})
  assert.ok(resolved)
  assert.equal(existsSync(resolved), true)
  assert.match(resolved, /subagent\.(ts|js)$/)
})
