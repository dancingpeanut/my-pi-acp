import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PiAcpAgent } from '../../src/acp/agent.js'
import { PiAcpSession } from '../../src/acp/session.js'
import { PiRpcProcess } from '../../src/pi-rpc/process.js'
import { FakeAgentSideConnection, FakePiRpcProcess, asAgentConn } from '../helpers/fakes.js'

class FakeSessions {
  constructor(private readonly session: any) {}

  async create() {
    return this.session
  }

  maybeGet(sessionId: string) {
    if (sessionId !== this.session.sessionId) return undefined
    return this.session
  }

  get(sessionId: string) {
    if (sessionId !== this.session.sessionId) {
      throw new Error(`Unknown sessionId: ${sessionId}`)
    }
    return this.session
  }
}

test('PiAcpAgent: newSession returns configOptions for model and thinking selectors', async () => {
  const realSetTimeout = globalThis.setTimeout
  ;(globalThis as any).setTimeout = () => 0 as any

  try {
    const conn = new FakeAgentSideConnection()
    const session = {
      sessionId: 's1',
      cwd: process.cwd(),
      proc: {
        async getAvailableThinkingLevels() {
          return ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
        },
        async getAvailableModels() {
          return {
            models: [
              { provider: 'test', id: 'alpha', name: 'Alpha' },
              { provider: 'test', id: 'beta', name: 'Beta' }
            ]
          }
        },
        async getState() {
          return {
            thinkingLevel: 'high',
            model: { provider: 'test', id: 'beta' }
          }
        }
      },
      setStartupInfo() {},
      sendStartupInfoIfPending() {}
    }

    const agent = new PiAcpAgent(asAgentConn(conn), {} as any)
    ;(agent as any).sessions = new FakeSessions(session) as any

    const result = await agent.newSession({ cwd: process.cwd(), mcpServers: [] } as any)

    assert.equal(result.models?.currentModelId, 'test/beta')
    assert.equal(result.modes?.currentModeId, 'high')
    assert.deepEqual(result.configOptions, [
      {
        type: 'select',
        id: 'model',
        category: 'model',
        name: 'Model',
        description: 'Select the model for this session',
        currentValue: 'test/beta',
        options: [
          { value: 'test/alpha', name: 'test/Alpha', description: null },
          { value: 'test/beta', name: 'test/Beta', description: null }
        ]
      },
      {
        type: 'select',
        id: 'thought_level',
        category: 'thought_level',
        name: 'Thinking',
        description: 'Set the reasoning effort for this session',
        currentValue: 'high',
        options: [
          { value: 'off', name: 'Thinking: off', description: null },
          { value: 'minimal', name: 'Thinking: minimal', description: null },
          { value: 'low', name: 'Thinking: low', description: null },
          { value: 'medium', name: 'Thinking: medium', description: null },
          { value: 'high', name: 'Thinking: high', description: null },
          { value: 'xhigh', name: 'Thinking: xhigh', description: null },
          { value: 'max', name: 'Thinking: max', description: null }
        ]
      }
    ])
  } finally {
    ;(globalThis as any).setTimeout = realSetTimeout
  }
})

test('PiAcpAgent: setSessionConfigOption maps model changes to pi and emits config_option_update', async () => {
  const conn = new FakeAgentSideConnection()
  const state = {
    thinkingLevel: 'medium',
    model: { provider: 'test', id: 'alpha' }
  }
  const setModelCalls: Array<{ provider: string; modelId: string }> = []

  const session = {
    sessionId: 's1',
    cwd: process.cwd(),
    proc: {
      async getAvailableThinkingLevels() {
        return ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
      },
      async getAvailableModels() {
        return {
          models: [
            { provider: 'test', id: 'alpha', name: 'Alpha' },
            { provider: 'test', id: 'beta', name: 'Beta' }
          ]
        }
      },
      async getState() {
        return state
      },
      async setModel(provider: string, modelId: string) {
        setModelCalls.push({ provider, modelId })
        state.model = { provider, id: modelId }
      }
    },
    async publishContextUsage() {
      // Context usage publishing is covered in test/unit/context-usage.test.ts.
    }
  }

  const agent = new PiAcpAgent(asAgentConn(conn), {} as any)
  ;(agent as any).sessions = new FakeSessions(session) as any

  const result = await agent.setSessionConfigOption({
    sessionId: 's1',
    configId: 'model',
    value: 'test/beta'
  } as any)

  assert.deepEqual(setModelCalls, [{ provider: 'test', modelId: 'beta' }])
  assert.equal(result.configOptions.find(option => option.id === 'model')?.currentValue, 'test/beta')
  assert.deepEqual(conn.updates, [
    { sessionId: 's1', update: { sessionUpdate: 'current_mode_update', currentModeId: 'medium' } },
    {
      sessionId: 's1',
      update: {
        sessionUpdate: 'config_option_update',
        configOptions: result.configOptions
      }
    }
  ])
})

test('PiAcpAgent: setSessionConfigOption resolves model ids whose provider or id contains a slash', async () => {
  const conn = new FakeAgentSideConnection()
  // A provider id named after a base URL, and a model id carrying its org
  // prefix: both halves of "provider/model" contain slashes of their own.
  const models = [
    { provider: 'http://localhost:8000', id: 'qwen3-27b', name: 'Qwen3 27B' },
    { provider: 'lmstudio', id: 'google/gemma-3-12b', name: 'Gemma 3 12B' }
  ]
  const state = {
    thinkingLevel: 'medium',
    model: { provider: 'http://localhost:8000', id: 'qwen3-27b' }
  }
  const setModelCalls: Array<{ provider: string; modelId: string }> = []

  const session = {
    sessionId: 's1',
    cwd: process.cwd(),
    proc: {
      async getAvailableThinkingLevels() {
        return ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
      },
      async getAvailableModels() {
        return { models }
      },
      async getState() {
        return state
      },
      async setModel(provider: string, modelId: string) {
        setModelCalls.push({ provider, modelId })
        state.model = { provider, id: modelId }
      }
    },
    async publishContextUsage() {
      // Context usage publishing is covered in test/unit/context-usage.test.ts.
    }
  }

  const agent = new PiAcpAgent(asAgentConn(conn), {} as any)
  ;(agent as any).sessions = new FakeSessions(session) as any

  // Exactly the values newSession advertised for these models.
  for (const model of models) {
    await agent.setSessionConfigOption({
      sessionId: 's1',
      configId: 'model',
      value: `${model.provider}/${model.id}`
    } as any)
  }

  assert.deepEqual(setModelCalls, [
    { provider: 'http://localhost:8000', modelId: 'qwen3-27b' },
    { provider: 'lmstudio', modelId: 'google/gemma-3-12b' }
  ])
})

test('PiAcpAgent: setSessionConfigOption accepts a bare model id and rejects an unknown one', async () => {
  const conn = new FakeAgentSideConnection()
  const state = {
    thinkingLevel: 'medium',
    model: { provider: 'test', id: 'alpha' }
  }
  const setModelCalls: Array<{ provider: string; modelId: string }> = []

  const session = {
    sessionId: 's1',
    cwd: process.cwd(),
    proc: {
      async getAvailableThinkingLevels() {
        return ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
      },
      async getAvailableModels() {
        return {
          models: [
            { provider: 'test', id: 'alpha', name: 'Alpha' },
            { provider: 'test', id: 'beta', name: 'Beta' }
          ]
        }
      },
      async getState() {
        return state
      },
      async setModel(provider: string, modelId: string) {
        setModelCalls.push({ provider, modelId })
        state.model = { provider, id: modelId }
      }
    },
    async publishContextUsage() {
      // Context usage publishing is covered in test/unit/context-usage.test.ts.
    }
  }

  const agent = new PiAcpAgent(asAgentConn(conn), {} as any)
  ;(agent as any).sessions = new FakeSessions(session) as any

  await agent.setSessionConfigOption({ sessionId: 's1', configId: 'model', value: 'beta' } as any)
  assert.deepEqual(setModelCalls, [{ provider: 'test', modelId: 'beta' }])

  await assert.rejects(
    () => agent.setSessionConfigOption({ sessionId: 's1', configId: 'model', value: 'gamma' } as any),
    /invalid params/i
  )
  assert.equal(setModelCalls.length, 1)
})

test('PiAcpAgent: setSessionConfigOption never resolves a provider/model value to another provider', async () => {
  const conn = new FakeAgentSideConnection()
  const state = { thinkingLevel: 'medium', model: { provider: 'lmstudio', id: 'google/gemma-3-12b' } }
  const setModelCalls: Array<{ provider: string; modelId: string }> = []
  let catalogFails = false

  const session = {
    sessionId: 's1',
    cwd: process.cwd(),
    proc: {
      async getAvailableThinkingLevels() {
        return ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
      },
      async getAvailableModels() {
        if (catalogFails) throw new Error('pi get_available_models failed')
        return { models: [{ provider: 'lmstudio', id: 'google/gemma-3-12b', name: 'Gemma 3 12B' }] }
      },
      async getState() {
        return state
      },
      async setModel(provider: string, modelId: string) {
        setModelCalls.push({ provider, modelId })
        state.model = { provider, id: modelId }
      }
    },
    async publishContextUsage() {
      // Context usage publishing is covered in test/unit/context-usage.test.ts.
    }
  }

  const agent = new PiAcpAgent(asAgentConn(conn), {} as any)
  ;(agent as any).sessions = new FakeSessions(session) as any
  const select = (value: string) => agent.setSessionConfigOption({ sessionId: 's1', configId: 'model', value } as any)

  // "google" is not in the catalog (e.g. no longer logged in): pi decides, not the lmstudio entry.
  await select('google/gemma-3-12b')
  // A failing catalog lookup still passes a provider/model value through.
  catalogFails = true
  await select('anthropic/claude-x')

  assert.deepEqual(setModelCalls, [
    { provider: 'google', modelId: 'gemma-3-12b' },
    { provider: 'anthropic', modelId: 'claude-x' }
  ])
})

test('PiAcpAgent: setSessionConfigOption maps thought level changes to pi and emits sync updates', async () => {
  const conn = new FakeAgentSideConnection()
  const state = {
    thinkingLevel: 'medium',
    model: { provider: 'test', id: 'alpha' }
  }
  const thinkingLevels: string[] = []

  const session = {
    sessionId: 's1',
    cwd: process.cwd(),
    proc: {
      async getAvailableThinkingLevels() {
        return ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
      },
      async getAvailableModels() {
        return {
          models: [{ provider: 'test', id: 'alpha', name: 'Alpha' }]
        }
      },
      async getState() {
        return state
      },
      async setThinkingLevel(level: string) {
        thinkingLevels.push(level)
        state.thinkingLevel = level
      }
    }
  }

  const agent = new PiAcpAgent(asAgentConn(conn), {} as any)
  ;(agent as any).sessions = new FakeSessions(session) as any

  const result = await agent.setSessionConfigOption({
    sessionId: 's1',
    configId: 'thought_level',
    value: 'xhigh'
  } as any)

  assert.deepEqual(thinkingLevels, ['xhigh'])
  assert.equal(result.configOptions.find(option => option.id === 'thought_level')?.currentValue, 'xhigh')
  assert.deepEqual(conn.updates, [
    {
      sessionId: 's1',
      update: {
        sessionUpdate: 'current_mode_update',
        currentModeId: 'xhigh'
      }
    },
    {
      sessionId: 's1',
      update: {
        sessionUpdate: 'config_option_update',
        configOptions: result.configOptions
      }
    }
  ])
})

test('PiAcpAgent: setSessionConfigOption rejects an empty model id and surfaces a failed catalog lookup', async () => {
  const conn = new FakeAgentSideConnection()
  const state = { thinkingLevel: 'medium', model: { provider: 'test', id: 'alpha' } }
  const setModelCalls: Array<{ provider: string; modelId: string }> = []
  let catalogFails = false

  const session = {
    sessionId: 's1',
    cwd: process.cwd(),
    proc: {
      async getAvailableThinkingLevels() {
        return ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
      },
      async getAvailableModels() {
        if (catalogFails) throw new Error('pi get_available_models failed')
        return {
          models: [
            { provider: 'test', id: 'alpha', name: 'Alpha' },
            { provider: 'test', id: 'beta', name: 'Beta' }
          ]
        }
      },
      async getState() {
        return state
      },
      async setModel(provider: string, modelId: string) {
        setModelCalls.push({ provider, modelId })
      }
    },
    async publishContextUsage() {
      // Context usage publishing is covered in test/unit/context-usage.test.ts.
    }
  }

  const agent = new PiAcpAgent(asAgentConn(conn), {} as any)
  ;(agent as any).sessions = new FakeSessions(session) as any
  const select = (value: string) => agent.setSessionConfigOption({ sessionId: 's1', configId: 'model', value } as any)

  await assert.rejects(() => select('test/'), /invalid params/i)

  catalogFails = true
  await assert.rejects(() => select('beta'), /get_available_models failed/)
  assert.equal(setModelCalls.length, 0)
})

test('PiAcpAgent: setSessionConfigOption switches to the current model when the catalog lacks it', async () => {
  const conn = new FakeAgentSideConnection()
  const state = { thinkingLevel: 'medium', model: { provider: 'http://localhost:8000', id: 'qwen3-27b' } }
  const setModelCalls: Array<{ provider: string; modelId: string }> = []

  const session = {
    sessionId: 's1',
    cwd: process.cwd(),
    proc: {
      async getAvailableThinkingLevels() {
        return ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
      },
      async getAvailableModels() {
        return { models: [{ provider: 'test', id: 'alpha', name: 'Alpha' }] }
      },
      async getState() {
        return state
      },
      async setModel(provider: string, modelId: string) {
        setModelCalls.push({ provider, modelId })
      }
    },
    async publishContextUsage() {
      // Context usage publishing is covered in test/unit/context-usage.test.ts.
    }
  }

  const agent = new PiAcpAgent(asAgentConn(conn), {} as any)
  ;(agent as any).sessions = new FakeSessions(session) as any

  await agent.setSessionConfigOption({
    sessionId: 's1',
    configId: 'model',
    value: ' http://localhost:8000/qwen3-27b '
  } as any)
  assert.deepEqual(setModelCalls, [{ provider: 'http://localhost:8000', modelId: 'qwen3-27b' }])
})

function modeTestCommands(opts?: { includeAsk?: boolean; includeAcceptEdits?: boolean }) {
  return [
    { name: 'plan:on', description: 'Switch to Plan mode', source: 'extension' },
    { name: 'plan:off', description: 'Switch to Bypass Permissions mode', source: 'extension' },
    ...(opts?.includeAsk ? [{ name: 'mode:ask', description: 'Switch to Ask mode', source: 'extension' }] : []),
    ...(opts?.includeAcceptEdits
      ? [{ name: 'mode:accept-edits', description: 'Switch to Accept Edits mode', source: 'extension' }]
      : []),
    { name: 'plan', description: 'Toggle Plan/Bypass mode', source: 'extension' },
    { name: 'plan:status', description: 'Show mode status', source: 'extension' }
  ]
}

function setupModeAgent(
  t: test.TestContext,
  opts?: { initialStatus?: string; includeAsk?: boolean; includeAcceptEdits?: boolean }
) {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  const state = {
    thinkingLevel: 'medium',
    model: { provider: 'test', id: 'alpha' }
  }
  proc.commands = modeTestCommands({ includeAsk: opts?.includeAsk, includeAcceptEdits: opts?.includeAcceptEdits })
  proc.getState = async () => state
  proc.getAvailableModels = async () => ({
    models: [{ provider: 'test', id: 'alpha', name: 'Alpha' }]
  })
  proc.getAvailableThinkingLevels = async () => ['low', 'medium', 'high']
  ;(proc as any).setThinkingLevel = async (level: string) => {
    state.thinkingLevel = level
  }
  proc.sendExtensionCommandHandler = async cmd => {
    if (cmd === '/plan:on') {
      proc.emit({
        type: 'extension_ui_request',
        id: 'st-on',
        method: 'setStatus',
        statusKey: 'acp-mode',
        statusText: 'plan'
      })
    } else if (cmd === '/mode:ask') {
      proc.emit({
        type: 'extension_ui_request',
        id: 'st-ask',
        method: 'setStatus',
        statusKey: 'acp-mode',
        statusText: 'ask'
      })
    } else if (cmd === '/mode:accept-edits') {
      proc.emit({
        type: 'extension_ui_request',
        id: 'st-accept-edits',
        method: 'setStatus',
        statusKey: 'acp-mode',
        statusText: 'acceptEdits'
      })
    } else if (cmd === '/plan:off') {
      proc.emit({
        type: 'extension_ui_request',
        id: 'st-off',
        method: 'setStatus',
        statusKey: 'acp-mode',
        statusText: 'bypassPermissions'
      })
    }
  }

  const agent = new PiAcpAgent(asAgentConn(conn), {} as any)
  t.mock.method(PiRpcProcess, 'spawn', async () => {
    if (opts?.initialStatus) {
      proc.emit({
        type: 'extension_ui_request',
        id: 'st-init',
        method: 'setStatus',
        statusKey: 'acp-mode',
        statusText: opts.initialStatus
      })
    }
    return proc as unknown as PiRpcProcess
  })

  return { agent, conn, proc }
}

test('PiAcpAgent: newSession exposes mode configOption when plan commands exist and reflects early status', async t => {
  const scheduled: Array<() => void> = []
  t.mock.method(globalThis, 'setTimeout', (fn: () => void) => {
    scheduled.push(fn)
    return 0 as unknown as ReturnType<typeof setTimeout>
  })

  const { agent, conn } = setupModeAgent(t, { initialStatus: 'plan' })
  const result = await agent.newSession({ cwd: process.cwd(), mcpServers: [] } as any)

  assert.equal(result.configOptions?.[0]?.id, 'mode')
  assert.equal(result.configOptions?.[0]?.category, 'mode')
  assert.equal((result.configOptions?.[0] as any)?.currentValue, 'plan')
  assert.deepEqual(
    result.configOptions?.map(option => option.id),
    ['mode', 'model', 'thought_level']
  )

  for (const fn of scheduled) fn()
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))

  const commandsUpdate = conn.updates.find(u => u.update.sessionUpdate === 'available_commands_update')
  assert.ok(commandsUpdate)
  const cmdNames = (commandsUpdate.update as any).availableCommands.map((c: any) => c.name)
  assert.ok(cmdNames.includes('plan:on'))
  assert.ok(cmdNames.includes('plan:off'))
  assert.ok(cmdNames.includes('plan'))
})

test('PiAcpAgent: hides mode configOption and rejects mode set when plan commands are absent', async t => {
  t.mock.method(globalThis, 'setTimeout', () => 0 as unknown as ReturnType<typeof setTimeout>)
  const { agent, proc } = setupModeAgent(t)
  proc.commands = []

  const result = await agent.newSession({ cwd: process.cwd(), mcpServers: [] } as any)
  assert.deepEqual(
    result.configOptions?.map(option => option.id),
    ['model', 'thought_level']
  )

  await assert.rejects(
    () =>
      agent.setSessionConfigOption({
        sessionId: result.sessionId,
        configId: 'mode',
        value: 'plan'
      } as any),
    { code: -32602 }
  )
  assert.deepEqual(proc.extensionCommands, [])
})

test('PiAcpAgent: setSessionConfigOption switches mode idempotently and rejects invalid mode values', async t => {
  t.mock.method(globalThis, 'setTimeout', () => 0 as unknown as ReturnType<typeof setTimeout>)
  const { agent, conn, proc } = setupModeAgent(t)

  const { sessionId } = await agent.newSession({ cwd: process.cwd(), mcpServers: [] } as any)
  conn.updates.length = 0

  await assert.rejects(() => agent.setSessionConfigOption({ sessionId, configId: 'mode', value: 'invalid' } as any), {
    code: -32602
  })

  const toPlan = await agent.setSessionConfigOption({ sessionId, configId: 'mode', value: 'plan' } as any)
  assert.equal((toPlan.configOptions.find(o => o.id === 'mode') as any)?.currentValue, 'plan')
  assert.deepEqual(proc.extensionCommands, ['/plan:on'])
  assert.deepEqual(
    conn.updates.map(u => u.update.sessionUpdate),
    ['config_option_update']
  )

  // Idempotent repeat does not re-send /plan:on.
  const repeatPlan = await agent.setSessionConfigOption({ sessionId, configId: 'mode', value: 'plan' } as any)
  assert.equal((repeatPlan.configOptions.find(o => o.id === 'mode') as any)?.currentValue, 'plan')
  assert.deepEqual(proc.extensionCommands, ['/plan:on'])

  const toBypass = await agent.setSessionConfigOption({
    sessionId,
    configId: 'mode',
    value: 'bypassPermissions'
  } as any)
  assert.equal((toBypass.configOptions.find(o => o.id === 'mode') as any)?.currentValue, 'bypassPermissions')
  assert.deepEqual(proc.extensionCommands, ['/plan:on', '/plan:off'])

  // Legacy "bypass" alias is accepted and normalized to bypassPermissions.
  const repeatLegacyAlias = await agent.setSessionConfigOption({ sessionId, configId: 'mode', value: 'bypass' } as any)
  assert.equal((repeatLegacyAlias.configOptions.find(o => o.id === 'mode') as any)?.currentValue, 'bypassPermissions')
  assert.deepEqual(proc.extensionCommands, ['/plan:on', '/plan:off'])
})

test('PiAcpAgent: defers mode switch during running turn and applies it on agent_settled', async t => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  const state = { thinkingLevel: 'medium', model: { provider: 'test', id: 'alpha' } }
  let extensionCmdCompleted = false
  proc.commands = modeTestCommands()
  proc.getState = async () => state
  proc.getAvailableModels = async () => ({ models: [{ provider: 'test', id: 'alpha', name: 'Alpha' }] })
  proc.getAvailableThinkingLevels = async () => ['medium']
  proc.sendExtensionCommandHandler = async cmd => {
    if (cmd === '/plan:on') {
      await new Promise(resolve => setTimeout(resolve, 15))
      extensionCmdCompleted = true
      proc.emit({
        type: 'extension_ui_request',
        id: 's-on',
        method: 'setStatus',
        statusKey: 'acp-mode',
        statusText: 'plan'
      })
    }
  }

  const agent = new PiAcpAgent(asAgentConn(conn), {} as any)
  t.mock.method(PiRpcProcess, 'spawn', async () => proc as unknown as PiRpcProcess)

  const created = await agent.newSession({ cwd: process.cwd(), mcpServers: [] } as any)
  const session = (agent as any).sessions.get(created.sessionId) as PiAcpSession
  session.announce()
  conn.updates.length = 0

  const promptPromise = agent.prompt({
    sessionId: created.sessionId,
    prompt: [{ type: 'text', text: 'analyze repo' }]
  } as any)

  const switched = await agent.setSessionConfigOption({
    sessionId: created.sessionId,
    configId: 'mode',
    value: 'plan'
  } as any)
  assert.equal((switched.configOptions.find(o => o.id === 'mode') as any)?.currentValue, 'plan')
  assert.deepEqual(proc.extensionCommands, [])

  proc.emit({ type: 'agent_settled' })
  assert.equal((await promptPromise).stopReason, 'end_turn')
  assert.equal(extensionCmdCompleted, true)
  assert.deepEqual(proc.extensionCommands, ['/plan:on'])
  assert.equal(session.modeBridge.activeMode, 'plan')

  // Subsequent prompt sent immediately after turn resolution must run directly without a queued-message notice.
  conn.updates.length = 0
  const followUpPromise = agent.prompt({
    sessionId: created.sessionId,
    prompt: [{ type: 'text', text: 'next question' }]
  } as any)
  await new Promise(resolve => setImmediate(resolve))
  proc.emit({ type: 'agent_settled' })
  assert.equal((await followUpPromise).stopReason, 'end_turn')
  assert.equal(
    conn.updates.some(u => JSON.stringify(u).includes('Queued message')),
    false
  )
})

test('PiAcpAgent: external setStatus pushes full config_option_update and loadSession restores mode', async t => {
  const root = mkdtempSync(join(tmpdir(), 'pi-acp-mode-load-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  t.mock.method(globalThis, 'setTimeout', () => 0 as unknown as ReturnType<typeof setTimeout>)

  const sessionFile = join(root, 'session.jsonl')
  writeFileSync(sessionFile, '{"type":"session"}\n')

  const { agent, conn, proc } = setupModeAgent(t, { initialStatus: 'plan' })
  ;(agent as any).store.upsert({ sessionId: 's-load', cwd: root, sessionFile })

  const loaded = await agent.loadSession({ sessionId: 's-load', cwd: root, mcpServers: [] } as any)
  assert.equal((loaded.configOptions?.find(o => o.id === 'mode') as any)?.currentValue, 'plan')

  conn.updates.length = 0
  proc.emit({
    type: 'extension_ui_request',
    id: 'ext-sync',
    method: 'setStatus',
    statusKey: 'acp-mode',
    statusText: 'bypassPermissions'
  })

  await new Promise(resolve => setImmediate(resolve))
  const configUpdates = conn.updates.filter(u => u.update.sessionUpdate === 'config_option_update')
  assert.equal(configUpdates.length, 1)
  const updatedMode = (configUpdates[0].update as any).configOptions.find((o: any) => o.id === 'mode')
  assert.equal(updatedMode.currentValue, 'bypassPermissions')
})

test('PiAcpAgent: exposes ask/acceptEdits/bypassPermissions/plan when commands are present and syncs changes', async t => {
  t.mock.method(globalThis, 'setTimeout', () => 0 as unknown as ReturnType<typeof setTimeout>)
  const { agent, conn, proc } = setupModeAgent(t, { includeAsk: true, includeAcceptEdits: true })

  const created = await agent.newSession({ cwd: process.cwd(), mcpServers: [] } as any)
  ;((agent as any).sessions.get(created.sessionId) as PiAcpSession).announce()
  const modeOpt = created.configOptions?.find(o => o.id === 'mode') as any
  assert.equal(modeOpt.currentValue, 'bypassPermissions')
  assert.deepEqual(
    modeOpt.options.map((o: any) => o.value),
    ['ask', 'acceptEdits', 'bypassPermissions', 'plan']
  )

  conn.updates.length = 0
  const switchedAsk = await agent.setSessionConfigOption({
    sessionId: created.sessionId,
    configId: 'mode',
    value: 'ask'
  } as any)
  assert.equal((switchedAsk.configOptions.find(o => o.id === 'mode') as any)?.currentValue, 'ask')
  assert.deepEqual(proc.extensionCommands, ['/mode:ask'])

  conn.updates.length = 0
  const switchedAcceptEdits = await agent.setSessionConfigOption({
    sessionId: created.sessionId,
    configId: 'mode',
    value: 'acceptEdits'
  } as any)
  assert.equal((switchedAcceptEdits.configOptions.find(o => o.id === 'mode') as any)?.currentValue, 'acceptEdits')
  assert.deepEqual(proc.extensionCommands, ['/mode:ask', '/mode:accept-edits'])

  conn.updates.length = 0
  proc.emit({
    type: 'extension_ui_request',
    id: 'ext-bypass',
    method: 'setStatus',
    statusKey: 'acp-mode',
    statusText: 'bypassPermissions'
  })
  await new Promise(resolve => setImmediate(resolve))
  const toBypassUpdates = conn.updates.filter(u => u.update.sessionUpdate === 'config_option_update')
  assert.equal(toBypassUpdates.length, 1)
  assert.equal(
    (toBypassUpdates[0].update as any).configOptions.find((o: any) => o.id === 'mode').currentValue,
    'bypassPermissions'
  )

  conn.updates.length = 0
  proc.emit({
    type: 'extension_ui_request',
    id: 'ext-ask',
    method: 'setStatus',
    statusKey: 'acp-mode',
    statusText: 'ask'
  })
  await new Promise(resolve => setImmediate(resolve))
  const toAskUpdates = conn.updates.filter(u => u.update.sessionUpdate === 'config_option_update')
  assert.equal(toAskUpdates.length, 1)
  assert.equal((toAskUpdates[0].update as any).configOptions.find((o: any) => o.id === 'mode').currentValue, 'ask')
})
