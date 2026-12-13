import test from 'node:test'
import assert from 'node:assert/strict'
import { ModeBridge, parseModeFromStatus } from '../../src/acp/mode-bridge.js'

test('parseModeFromStatus: handles deterministic acp-mode and legacy fallback keys', () => {
  assert.equal(parseModeFromStatus('acp-mode', 'ask'), 'ask')
  assert.equal(parseModeFromStatus('acp-mode', 'acceptEdits'), 'acceptEdits')
  assert.equal(parseModeFromStatus('acp-mode', 'accept-edits'), 'acceptEdits')
  assert.equal(parseModeFromStatus('acp-mode', 'plan'), 'plan')
  assert.equal(parseModeFromStatus('acp-mode', 'bypassPermissions'), 'bypassPermissions')
  assert.equal(parseModeFromStatus('acp-mode', 'bypass'), 'bypassPermissions')
  assert.equal(parseModeFromStatus('acp-mode', undefined), 'bypassPermissions')
  assert.equal(parseModeFromStatus('acp-mode', '\u001b[33m plan \u001b[39m'), 'plan')
  assert.equal(parseModeFromStatus('acp-mode', '\u001b[33m ask \u001b[39m'), 'ask')
  assert.equal(parseModeFromStatus('acp-mode', '\u001b[33m acceptEdits \u001b[39m'), 'acceptEdits')
  assert.equal(parseModeFromStatus('acp-mode', 'unknown'), null)

  assert.equal(parseModeFromStatus('pi-plan', '\u001b[33m⏸ plan\u001b[39m'), 'plan')
  assert.equal(parseModeFromStatus('plan-mode', '📋 1/3'), 'bypassPermissions')
  assert.equal(parseModeFromStatus('pi-plan', undefined), 'bypassPermissions')
  assert.equal(parseModeFromStatus('other-ext', 'plan'), null)
})

test('ModeBridge: detects deterministic, legacy-toggle, and absent extension capabilities', () => {
  const deterministic = new ModeBridge()
  assert.equal(
    deterministic.detectFromCommands([
      { name: 'plan:on', description: '', source: 'extension' },
      { name: 'plan:off', description: '', source: 'extension' },
      { name: 'plan', description: '', source: 'extension' }
    ]),
    true
  )
  assert.equal(deterministic.modeFlavor, 'deterministic')
  assert.equal(deterministic.supportsAskMode, false)
  assert.equal(deterministic.supportsAcceptEditsMode, false)
  assert.equal(deterministic.toConfigOption()?.category, 'mode')
  assert.deepEqual(
    (deterministic.toConfigOption() as { options?: Array<{ value: string }> } | null)?.options?.map(o => o.value),
    ['bypassPermissions', 'plan']
  )

  const fourMode = new ModeBridge()
  assert.equal(
    fourMode.detectFromCommands([
      { name: 'plan:on', description: '', source: 'extension' },
      { name: 'plan:off', description: '', source: 'extension' },
      { name: 'mode:ask', description: '', source: 'extension' },
      { name: 'mode:accept-edits', description: '', source: 'extension' }
    ]),
    true
  )
  assert.equal(fourMode.supportsAskMode, true)
  assert.equal(fourMode.supportsAcceptEditsMode, true)
  assert.deepEqual(
    (fourMode.toConfigOption() as { options?: Array<{ value: string }> } | null)?.options?.map(o => o.value),
    ['ask', 'acceptEdits', 'bypassPermissions', 'plan']
  )

  const legacy = new ModeBridge()
  assert.equal(legacy.detectFromCommands([{ name: 'plan', description: '', source: 'extension' }]), true)
  assert.equal(legacy.modeFlavor, 'legacy-toggle')

  const disabled = new ModeBridge()
  assert.equal(disabled.detectFromCommands([{ name: 'plan:on', description: '', source: 'prompt' }]), false)
  assert.equal(disabled.toConfigOption(), null)
})

test('ModeBridge: deterministic mode switch is idempotent and suppresses duplicate external sync', async () => {
  const bridge = new ModeBridge()
  bridge.detectFromCommands([
    { name: 'plan:on', description: '', source: 'extension' },
    { name: 'plan:off', description: '', source: 'extension' }
  ])

  const sent: string[] = []
  const exec = async (cmd: string) => {
    sent.push(cmd)
    const status = bridge.handleStatusEvent('acp-mode', cmd === '/plan:on' ? 'plan' : 'bypassPermissions')
    assert.equal(status.external, false)
  }

  assert.deepEqual(await bridge.requestModeChange('bypassPermissions', false, exec), {
    deferred: false,
    changed: false
  })
  assert.deepEqual(sent, [])

  assert.deepEqual(await bridge.requestModeChange('plan', false, exec), { deferred: false, changed: true })
  assert.deepEqual(sent, ['/plan:on'])
  assert.equal(bridge.activeMode, 'plan')

  assert.deepEqual(await bridge.requestModeChange('plan', false, exec), { deferred: false, changed: false })
  assert.deepEqual(sent, ['/plan:on'])

  assert.deepEqual(await bridge.requestModeChange('bypassPermissions', false, exec), { deferred: false, changed: true })
  assert.deepEqual(sent, ['/plan:on', '/plan:off'])
  assert.equal(bridge.activeMode, 'bypassPermissions')
})

test('ModeBridge: legacy toggle requires status confirmation', async () => {
  const bridge = new ModeBridge()
  bridge.detectFromCommands([{ name: 'plan', description: '', source: 'extension' }])

  await assert.rejects(() => bridge.requestModeChange('plan', false, async () => {}), /did not report a mode change/)
})

test('ModeBridge: busy requests defer to pendingMode with optimistic display and flush when idle', async () => {
  const bridge = new ModeBridge()
  bridge.detectFromCommands([
    { name: 'plan:on', description: '', source: 'extension' },
    { name: 'plan:off', description: '', source: 'extension' }
  ])

  const sent: string[] = []
  const exec = async (cmd: string) => {
    sent.push(cmd)
    bridge.handleStatusEvent('acp-mode', cmd === '/plan:on' ? 'plan' : 'bypassPermissions')
  }

  assert.deepEqual(await bridge.requestModeChange('plan', true, exec), { deferred: true, changed: true })
  assert.deepEqual(sent, [])
  assert.equal(bridge.activeMode, 'bypassPermissions')
  assert.equal(bridge.queuedMode, 'plan')
  assert.equal(bridge.displayedMode, 'plan')

  assert.equal(await bridge.flushPendingIfIdle(exec), true)
  assert.deepEqual(sent, ['/plan:on'])
  assert.equal(bridge.activeMode, 'plan')
  assert.equal(bridge.queuedMode, null)
  assert.equal(bridge.displayedMode, 'plan')
})

test('ModeBridge: supports ask and acceptEdits modes when commands are present and rejects them otherwise', async () => {
  const twoMode = new ModeBridge()
  twoMode.detectFromCommands([
    { name: 'plan:on', description: '', source: 'extension' },
    { name: 'plan:off', description: '', source: 'extension' }
  ])
  await assert.rejects(() => twoMode.requestModeChange('ask', false, async () => {}), { code: -32602 })
  await assert.rejects(() => twoMode.requestModeChange('acceptEdits', false, async () => {}), { code: -32602 })

  const fourMode = new ModeBridge()
  fourMode.detectFromCommands([
    { name: 'plan:on', description: '', source: 'extension' },
    { name: 'plan:off', description: '', source: 'extension' },
    { name: 'mode:ask', description: '', source: 'extension' },
    { name: 'mode:accept-edits', description: '', source: 'extension' }
  ])

  const sent: string[] = []
  const exec = async (cmd: string) => {
    sent.push(cmd)
    const statusText =
      cmd === '/plan:on'
        ? 'plan'
        : cmd === '/mode:ask'
          ? 'ask'
          : cmd === '/mode:accept-edits'
            ? 'acceptEdits'
            : 'bypassPermissions'
    fourMode.handleStatusEvent('acp-mode', statusText)
  }

  assert.deepEqual(await fourMode.requestModeChange('ask', false, exec), { deferred: false, changed: true })
  assert.deepEqual(sent, ['/mode:ask'])
  assert.equal(fourMode.activeMode, 'ask')

  assert.deepEqual(await fourMode.requestModeChange('acceptEdits', false, exec), { deferred: false, changed: true })
  assert.deepEqual(sent, ['/mode:ask', '/mode:accept-edits'])
  assert.equal(fourMode.activeMode, 'acceptEdits')

  assert.deepEqual(await fourMode.requestModeChange('plan', false, exec), { deferred: false, changed: true })
  assert.deepEqual(sent, ['/mode:ask', '/mode:accept-edits', '/plan:on'])

  assert.deepEqual(await fourMode.requestModeChange('acceptEdits', true, exec), { deferred: true, changed: true })
  assert.equal(fourMode.queuedMode, 'acceptEdits')
  assert.equal(fourMode.displayedMode, 'acceptEdits')
  assert.equal(await fourMode.flushPendingIfIdle(exec), true)
  assert.equal(fourMode.activeMode, 'acceptEdits')
  assert.deepEqual(sent, ['/mode:ask', '/mode:accept-edits', '/plan:on', '/mode:accept-edits'])
})
