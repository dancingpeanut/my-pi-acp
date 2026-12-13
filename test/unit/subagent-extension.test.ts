import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { PassThrough } from 'node:stream'
import type { ChildProcess, SpawnOptions } from 'node:child_process'
import acpPlanModeExtension, {
  PI_ACP_SUBAGENT_ENV,
  type PiExtensionAPI,
  type PiExtensionContext
} from '../../src/pi-extensions/acp-plan-mode.js'
import {
  registerSubagentExtension,
  resolvePiInvocation,
  SUBAGENT_TOOL_NAME,
  type SubagentExtensionAPI,
  type SubagentExtensionContext,
  type SubagentToolResult
} from '../../src/pi-extensions/subagent.js'

interface SpawnCall {
  command: string
  args: string[]
  options: SpawnOptions
  killedSignals: Array<string | number | undefined>
}

function createMockChildProcess(
  onSpawn: (child: {
    stdout: PassThrough
    stderr: PassThrough
    exit: (code: number | null, signal?: NodeJS.Signals | null) => void
  }) => void,
  callRecord: SpawnCall
): ChildProcess {
  const ee = new EventEmitter() as ChildProcess & {
    stdout: PassThrough
    stderr: PassThrough
    exitCode: number | null
    signalCode: NodeJS.Signals | null
  }
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  ee.stdout = stdout
  ee.stderr = stderr
  ee.exitCode = null
  ee.signalCode = null

  const exit = (code: number | null, sig: NodeJS.Signals | null = null) => {
    ee.exitCode = code
    ee.signalCode = sig
    stdout.end()
    stderr.end()
    ee.emit('exit', code, sig)
    ee.emit('close', code, sig)
  }

  ee.kill = ((sig?: NodeJS.Signals | number) => {
    callRecord.killedSignals.push(sig)
    queueMicrotask(() => exit(null, typeof sig === 'string' ? sig : 'SIGTERM'))
    return true
  }) as ChildProcess['kill']

  queueMicrotask(() => onSpawn({ stdout, stderr, exit }))
  return ee
}

function createSubagentHarness(opts: {
  cwd: string
  agentDir: string
  hasUI?: boolean
  trusted?: boolean
  confirmResult?: boolean
  apiThinkingLevel?: string
  ctxThinkingLevel?: string
  onSpawn: (
    call: SpawnCall,
    child: {
      stdout: PassThrough
      stderr: PassThrough
      exit: (code: number | null, signal?: NodeJS.Signals | null) => void
    },
    index: number
  ) => void
  withPlanMode?: { planFlag?: boolean; askFlag?: boolean; acceptEditsFlag?: boolean }
}) {
  const eventBusHandlers = new Map<string, Array<(data: unknown) => void>>()
  const sharedEvents = {
    on(event: string, handler: (data: unknown) => void) {
      const list = eventBusHandlers.get(event) ?? []
      list.push(handler)
      eventBusHandlers.set(event, list)
    },
    emit(event: string, data: unknown) {
      for (const h of eventBusHandlers.get(event) ?? []) h(data)
    }
  }

  const planCommands = new Map<string, (args: string, ctx: PiExtensionContext) => Promise<void> | void>()
  const planLifecycle = new Map<string, Array<(ev: unknown, ctx: PiExtensionContext) => unknown>>()
  const planCtx: PiExtensionContext = {
    hasUI: opts.hasUI ?? true,
    mode: 'rpc',
    cwd: opts.cwd,
    ui: {
      async select() {
        return undefined
      },
      notify() {},
      setStatus() {}
    },
    sessionManager: {
      getBranch: () => [],
      getSessionId: () => 'parent-session'
    }
  }

  if (opts.withPlanMode) {
    const planApi: PiExtensionAPI = {
      on(event: string, handler: (...args: any[]) => unknown) {
        const list = planLifecycle.get(event) ?? []
        list.push(handler as (ev: unknown, ctx: PiExtensionContext) => unknown)
        planLifecycle.set(event, list)
      },
      registerFlag() {},
      getFlag(name) {
        if (name === 'plan') return opts.withPlanMode?.planFlag === true
        if (name === 'ask') return opts.withPlanMode?.askFlag === true
        if (name === 'accept-edits') return opts.withPlanMode?.acceptEditsFlag === true
        return undefined
      },
      registerCommand(name, def) {
        planCommands.set(name, def.handler)
      },
      registerTool() {},
      appendEntry() {},
      events: sharedEvents
    }
    acpPlanModeExtension(planApi)
  }

  const tools = new Map<string, Parameters<SubagentExtensionAPI['registerTool']>[0]>()
  const spawnCalls: SpawnCall[] = []
  let spawnCount = 0

  const subagentApi: SubagentExtensionAPI = {
    on() {},
    ...(opts.apiThinkingLevel !== undefined ? { getThinkingLevel: () => opts.apiThinkingLevel } : {}),
    registerTool(tool) {
      tools.set(tool.name, tool)
    },
    events: sharedEvents
  }

  registerSubagentExtension(subagentApi, {
    env: { ...process.env, PI_CODING_AGENT_DIR: opts.agentDir },
    platform: 'linux',
    spawnProcess(command, args, options) {
      const idx = spawnCount++
      const callRecord: SpawnCall = { command, args, options, killedSignals: [] }
      spawnCalls.push(callRecord)
      return createMockChildProcess(child => opts.onSpawn(callRecord, child, idx), callRecord)
    }
  })

  const ctx: SubagentExtensionContext = {
    hasUI: opts.hasUI ?? true,
    cwd: opts.cwd,
    model: { provider: 'anthropic', id: 'claude-sonnet-4' },
    thinkingLevel: opts.ctxThinkingLevel ?? 'medium',
    isProjectTrusted: () => opts.trusted ?? false,
    ui: {
      async confirm() {
        return opts.confirmResult ?? false
      }
    }
  }

  return {
    sharedEvents,
    spawnCalls,
    getToolDescription() {
      return tools.get(SUBAGENT_TOOL_NAME)?.description ?? ''
    },
    async initPlanSession() {
      for (const h of planLifecycle.get('session_start') ?? []) {
        await h({}, planCtx)
      }
    },
    async runPlanCommand(name: string, args = '') {
      const cmd = planCommands.get(name)
      assert.ok(cmd, `missing plan command ${name}`)
      await cmd(args, planCtx)
    },
    async execute(
      params: Record<string, unknown>,
      signal?: AbortSignal,
      onUpdate?: (partial: SubagentToolResult) => void
    ): Promise<SubagentToolResult> {
      const tool = tools.get(SUBAGENT_TOOL_NAME)
      assert.ok(tool, 'subagent tool not registered')
      return await tool.execute('tc-1', params, signal, onUpdate, ctx)
    }
  }
}

test('resolvePiInvocation: handles command overrides, Windows .cmd launchers, and CLI script filtering', () => {
  const winOverride = resolvePiInvocation(['--mode', 'json'], {
    env: { PI_ACP_SUBAGENT_PI_COMMAND: 'C:\\bin\\pi.cmd' },
    platform: 'win32'
  })
  assert.equal(winOverride.command, 'C:\\bin\\pi.cmd')
  assert.equal(winOverride.useCmdShim, true)

  const winDefault = resolvePiInvocation(['--mode', 'json'], {
    env: {},
    platform: 'win32',
    argv1: 'C:\\repo\\test\\unit\\subagent-extension.test.ts',
    execPath: 'C:\\Program Files\\nodejs\\node.exe'
  })
  assert.equal(winDefault.command, 'pi.cmd')
  assert.equal(winDefault.useCmdShim, true)

  const posixDefault = resolvePiInvocation(['--mode', 'json'], {
    env: {},
    platform: 'linux',
    argv1: '/repo/test/unit/subagent-extension.test.ts',
    execPath: '/usr/bin/node'
  })
  assert.equal(posixDefault.command, 'pi')
  assert.equal(posixDefault.useCmdShim, false)

  // Local pi-coding-agent CLI inside a directory whose path contains "pi-acp" still resolves directly
  const root = mkdtempSync(join(tmpdir(), 'my-pi-acp-cli-'))
  try {
    const cliDir = join(root, 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist')
    mkdirSync(cliDir, { recursive: true })
    const cliFile = join(cliDir, 'cli.js')
    writeFileSync(cliFile, '// cli')
    const localCli = resolvePiInvocation(['--mode', 'json'], {
      env: {},
      platform: 'win32',
      argv1: cliFile,
      execPath: 'C:\\Program Files\\nodejs\\node.exe'
    })
    assert.equal(localCli.command, 'C:\\Program Files\\nodejs\\node.exe')
    assert.deepEqual(localCli.args, [cliFile, '--mode', 'json'])
    assert.equal(localCli.useCmdShim, false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('registerSubagentExtension: prevents duplicate registration on the same event bus', () => {
  const handlers = new Map<string, Array<(data: unknown) => void>>()
  const sharedEvents = {
    on(event: string, handler: (data: unknown) => void) {
      const list = handlers.get(event) ?? []
      list.push(handler)
      handlers.set(event, list)
    },
    emit(event: string, data: unknown) {
      for (const h of handlers.get(event) ?? []) h(data)
    }
  }

  let registerCount = 0
  const api: SubagentExtensionAPI = {
    on() {},
    registerTool() {
      registerCount++
    },
    events: sharedEvents
  }

  registerSubagentExtension(api)
  registerSubagentExtension(api)
  assert.equal(registerCount, 1)

  // A fresh event bus (simulating /reload) registers cleanly again.
  const freshBus = { on() {}, emit() {} }
  registerSubagentExtension({ on() {}, registerTool: () => registerCount++, events: freshBus })
  assert.equal(registerCount, 2)

  // Inside a child subagent process (PI_ACP_SUBAGENT=1), recursive registration is skipped.
  const childBus = { on() {}, emit() {} }
  registerSubagentExtension(
    { on() {}, registerTool: () => registerCount++, events: childBus },
    { env: { ...process.env, [PI_ACP_SUBAGENT_ENV]: '1' } }
  )
  assert.equal(registerCount, 2)
})

test('subagent extension: runs single, chain ({previous}), and parallel modes with live updates', async () => {
  const root = mkdtempSync(join(tmpdir(), 'subagent-exec-test-'))
  try {
    const cwd = join(root, 'workspace')
    const agentDir = join(root, 'agent-home')
    mkdirSync(cwd, { recursive: true })
    mkdirSync(join(agentDir, 'agents'), { recursive: true })

    writeFileSync(
      join(agentDir, 'agents', 'scout.md'),
      ['---', 'name: scout', 'description: Fast recon', 'tools: read, grep', '---', 'You are scout.'].join('\n')
    )
    writeFileSync(
      join(agentDir, 'agents', 'planner.md'),
      ['---', 'name: planner', 'description: Planner', 'model: anthropic/claude-opus-4', '---', 'Plan cleanly.'].join(
        '\n'
      )
    )

    let promptSnapshot = ''
    const updates: SubagentToolResult[] = []

    const h = createSubagentHarness({
      cwd,
      agentDir,
      onSpawn(call, child) {
        const promptFlagIdx = call.args.indexOf('--append-system-prompt')
        if (promptFlagIdx >= 0) {
          const promptFile = call.args[promptFlagIdx + 1]
          promptSnapshot = readFileSync(promptFile, 'utf8')
        }
        const taskArg = call.args.at(-1) ?? ''
        child.stdout.write(
          `${JSON.stringify({ type: 'tool_execution_start', toolName: 'read', args: { path: 'src/index.ts' } })}\n`
        )
        child.stdout.write(
          `${JSON.stringify({
            type: 'message_end',
            message: {
              role: 'assistant',
              model: 'claude-haiku-4',
              stopReason: 'stop',
              usage: { input: 500, output: 100, totalTokens: 600, cost: { total: 0.001 } },
              content: [{ type: 'text', text: `Done:${taskArg}` }]
            }
          })}\n`
        )
        child.exit(0)
      }
    })

    // Single mode
    const single = await h.execute({ agent: 'scout', task: 'find entry' }, undefined, u => updates.push(u))
    assert.equal(single.isError, undefined)
    assert.equal(single.content[0].text, 'Done:Task: find entry')
    assert.equal(promptSnapshot, 'You are scout.')
    assert.ok(updates.some(u => u.content[0].text.includes('read src/index.ts')))
    // Temp prompt file cleaned up
    const promptFlagIdx = h.spawnCalls[0].args.indexOf('--append-system-prompt')
    assert.equal(existsSync(h.spawnCalls[0].args[promptFlagIdx + 1]), false)
    assert.ok(h.spawnCalls[0].args.includes('--model'))
    assert.ok(h.spawnCalls[0].args.includes('anthropic/claude-sonnet-4'))
    assert.ok(h.spawnCalls[0].args.includes('--thinking'))
    assert.ok(h.spawnCalls[0].args.includes('medium'))

    // Chain mode with {previous} and step progress prefix
    const chainUpdates: SubagentToolResult[] = []
    const chainRes = await h.execute(
      {
        chain: [
          { agent: 'scout', task: 'scan auth' },
          { agent: 'planner', task: 'plan based on {previous}' }
        ]
      },
      undefined,
      u => chainUpdates.push(u)
    )
    assert.equal(chainRes.isError, undefined)
    assert.match(chainRes.content[0].text, /Done:Task: plan based on Done:Task: scan auth/)
    assert.equal(chainRes.details?.results.length, 2)
    assert.ok(chainUpdates.some(u => u.content[0].text.startsWith('[Step 1/2] ')))
    assert.ok(chainUpdates.some(u => u.content[0].text.startsWith('[Step 2/2] ')))
    assert.equal('messages' in (chainRes.details?.results[0] ?? {}), false)

    // Parallel mode
    const parallelRes = await h.execute({
      tasks: [
        { agent: 'scout', task: 'task A' },
        { agent: 'planner', task: 'task B' }
      ]
    })
    assert.equal(parallelRes.isError, undefined)
    assert.match(parallelRes.content[0].text, /Parallel: 2\/2 succeeded/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('subagent extension: inherits active execution mode and /add-dir allowlist from acp-plan-mode', async () => {
  const root = mkdtempSync(join(tmpdir(), 'subagent-policy-test-'))
  try {
    const cwd = join(root, 'workspace')
    const agentDir = join(root, 'agent-home')
    const extraDir = join(root, 'shared-docs')
    mkdirSync(cwd, { recursive: true })
    mkdirSync(extraDir, { recursive: true })
    mkdirSync(join(agentDir, 'agents'), { recursive: true })
    writeFileSync(
      join(agentDir, 'agents', 'scout.md'),
      ['---', 'name: scout', 'description: Recon', '---', 'Recon prompt'].join('\n')
    )

    const h = createSubagentHarness({
      cwd,
      agentDir,
      withPlanMode: { planFlag: true },
      onSpawn(_call, child) {
        child.stdout.write(
          `${JSON.stringify({
            type: 'message_end',
            message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'ok' }] }
          })}\n`
        )
        child.exit(0)
      }
    })

    await h.initPlanSession()
    await h.runPlanCommand('add-dir', extraDir)

    await h.execute({ agent: 'scout', task: 'check plan mode' })
    const planCall = h.spawnCalls[0]
    assert.ok(planCall.args.includes('--extension'))
    assert.ok(planCall.args.includes('--plan'))
    assert.equal(planCall.options.env?.[PI_ACP_SUBAGENT_ENV], '1')
    assert.ok((planCall.options.env?.PI_ACP_ALLOWED_DIRS ?? '').split(delimiter).includes(extraDir))

    await h.runPlanCommand('mode:ask')
    await h.execute({ agent: 'scout', task: 'check ask mode' })
    assert.ok(h.spawnCalls[1].args.includes('--ask'))
    assert.equal(h.spawnCalls[1].args.includes('--plan'), false)

    await h.runPlanCommand('mode:accept-edits')
    await h.execute({ agent: 'scout', task: 'check acceptEdits mode' })
    assert.ok(h.spawnCalls[2].args.includes('--accept-edits'))

    await h.runPlanCommand('plan:off')
    await h.execute({ agent: 'scout', task: 'check bypass mode' })
    assert.equal(h.spawnCalls[3].args.includes('--plan'), false)
    assert.equal(h.spawnCalls[3].args.includes('--ask'), false)
    assert.equal(h.spawnCalls[3].args.includes('--accept-edits'), false)
    assert.equal(h.spawnCalls[3].options.env?.[PI_ACP_SUBAGENT_ENV], '1')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('subagent extension: propagates AbortSignal to kill running child and enforces project agent confirmation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'subagent-abort-test-'))
  try {
    const cwd = join(root, 'workspace')
    const agentDir = join(root, 'agent-home')
    mkdirSync(join(cwd, '.pi', 'agents'), { recursive: true })
    mkdirSync(join(agentDir, 'agents'), { recursive: true })
    writeFileSync(
      join(cwd, '.pi', 'agents', 'repo-agent.md'),
      ['---', 'name: repo-agent', 'description: Local agent', '---', 'Local'].join('\n')
    )

    // Untrusted project agent denied by confirmation
    const denied = createSubagentHarness({
      cwd,
      agentDir,
      trusted: false,
      confirmResult: false,
      onSpawn(_call, child) {
        child.exit(0)
      }
    })
    const deniedRes = await denied.execute({ agent: 'repo-agent', task: 'run', agentScope: 'both' })
    assert.equal(deniedRes.isError, true)
    assert.match(deniedRes.content[0].text, /Canceled: project-local agents not approved/)
    assert.equal(denied.spawnCalls.length, 0)

    // Abort kills active child
    const ac = new AbortController()
    const abortable = createSubagentHarness({
      cwd,
      agentDir,
      trusted: true,
      onSpawn() {
        queueMicrotask(() => ac.abort())
      }
    })
    const abortedRes = await abortable.execute(
      { agent: 'repo-agent', task: 'long task', agentScope: 'both' },
      ac.signal
    )
    assert.equal(abortedRes.isError, true)
    assert.equal(abortedRes.details?.results[0].status, 'aborted')
    assert.deepEqual(abortable.spawnCalls[0].killedSignals, ['SIGTERM'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('subagent extension: supports built-in general-purpose fallback without .md files and per-call thinking override', async () => {
  const root = mkdtempSync(join(tmpdir(), 'subagent-builtin-test-'))
  try {
    const cwd = join(root, 'workspace')
    const agentDir = join(root, 'empty-agent-home')
    mkdirSync(cwd, { recursive: true })
    mkdirSync(agentDir, { recursive: true })

    const h = createSubagentHarness({
      cwd,
      agentDir,
      onSpawn(call, child) {
        const taskArg = call.args.at(-1) ?? ''
        child.stdout.write(
          `${JSON.stringify({
            type: 'message_end',
            message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: `OK:${taskArg}` }] }
          })}\n`
        )
        child.exit(0)
      }
    })

    // Parallel with omitted agent + top-level thinking: 'low' + inherited parent model
    const res = await h.execute({
      thinking: 'low',
      tasks: [{ task: 'write essay 1' }, { task: 'write essay 2', model: 'anthropic/claude-haiku-4' }]
    })
    assert.equal(res.isError, undefined)
    assert.match(res.content[0].text, /Parallel: 2\/2 succeeded/)

    assert.equal(h.spawnCalls.length, 2)
    // First task inherits parent model and uses thinking=low
    assert.equal(h.spawnCalls[0].args[h.spawnCalls[0].args.indexOf('--model') + 1], 'anthropic/claude-sonnet-4')
    assert.equal(h.spawnCalls[0].args[h.spawnCalls[0].args.indexOf('--thinking') + 1], 'low')
    // Second task overrides model and still gets top-level thinking=low
    assert.equal(h.spawnCalls[1].args[h.spawnCalls[1].args.indexOf('--model') + 1], 'anthropic/claude-haiku-4')
    assert.equal(h.spawnCalls[1].args[h.spawnCalls[1].args.indexOf('--thinking') + 1], 'low')

    // Explicit unknown agent name still fails with available list including general-purpose
    const unknown = await h.execute({ agent: 'nonexistent', task: 'hi' })
    assert.equal(unknown.isError, true)
    assert.match(unknown.content[0].text, /Unknown agent: "nonexistent"/)
    assert.match(unknown.content[0].text, /"general-purpose"/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('subagent extension: blocks out-of-workspace cwd under restricted policy and allows after /add-dir or bypass', async () => {
  const root = mkdtempSync(join(tmpdir(), 'subagent-cwd-gate-test-'))
  try {
    const cwd = join(root, 'workspace')
    const outsideDir = join(root, 'outside-secret')
    const agentDir = join(root, 'agent-home')
    mkdirSync(cwd, { recursive: true })
    mkdirSync(outsideDir, { recursive: true })
    mkdirSync(agentDir, { recursive: true })

    const h = createSubagentHarness({
      cwd,
      agentDir,
      withPlanMode: { acceptEditsFlag: true },
      onSpawn(_call, child) {
        child.stdout.write(
          `${JSON.stringify({
            type: 'message_end',
            message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'ok' }] }
          })}\n`
        )
        child.exit(0)
      }
    })
    await h.initPlanSession()

    const blocked = await h.execute({ task: 'inspect external', cwd: outsideDir })
    assert.equal(blocked.isError, true)
    assert.match(blocked.content[0].text, /outside the workspace in acceptEdits mode/)
    assert.equal(h.spawnCalls.length, 0)

    await h.runPlanCommand('add-dir', outsideDir)
    const allowedAfterAddDir = await h.execute({ task: 'inspect external', cwd: outsideDir })
    assert.equal(allowedAfterAddDir.isError, undefined)
    assert.equal(h.spawnCalls.length, 1)

    const otherOutside = join(root, 'other-outside')
    mkdirSync(otherOutside, { recursive: true })
    await h.runPlanCommand('plan:off')
    const allowedInBypass = await h.execute({ task: 'inspect in bypass', cwd: otherOutside })
    assert.equal(allowedInBypass.isError, undefined)
    assert.equal(h.spawnCalls.length, 2)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('subagent extension: decodes split UTF-8 chunks, bounds stderr, validates empty tasks, and fails closed without UI', async () => {
  const root = mkdtempSync(join(tmpdir(), 'subagent-utf8-validation-test-'))
  try {
    const cwd = join(root, 'workspace')
    const agentDir = join(root, 'agent-home')
    mkdirSync(join(cwd, '.pi', 'agents'), { recursive: true })
    mkdirSync(agentDir, { recursive: true })
    writeFileSync(
      join(cwd, '.pi', 'agents', 'local.md'),
      ['---', 'name: local', 'description: Local agent', '---', 'Local prompt'].join('\n')
    )

    const chineseText = '数字时代的慢生活与巷口的老书店'
    const payloadBuf = Buffer.from(
      `${JSON.stringify({
        type: 'message_end',
        message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: chineseText }] }
      })}\n`,
      'utf8'
    )

    // Split directly inside a 3-byte UTF-8 Chinese character
    const splitPoint = payloadBuf.indexOf(Buffer.from('数', 'utf8')) + 1
    assert.ok(splitPoint > 1)

    const h = createSubagentHarness({
      cwd,
      agentDir,
      hasUI: false,
      trusted: false,
      apiThinkingLevel: 'high',
      ctxThinkingLevel: 'low',
      onSpawn(_call, child, idx) {
        if (idx === 0) {
          child.stdout.write(payloadBuf.subarray(0, splitPoint))
          child.stdout.write(payloadBuf.subarray(splitPoint))
          child.exit(0)
        } else {
          // Emit > 20KB stderr to verify bounded truncation
          child.stderr.write('x'.repeat(24 * 1024))
          child.exit(1)
        }
      }
    })

    // 1. UTF-8 multi-byte chunk splitting + pi.getThinkingLevel() precedence
    const utf8Res = await h.execute({ task: 'write chinese' })
    assert.equal(utf8Res.isError, undefined)
    assert.equal(utf8Res.content[0].text, chineseText)
    assert.equal(h.spawnCalls[0].args[h.spawnCalls[0].args.indexOf('--thinking') + 1], 'high')

    // 2. Bounded stderr
    const stderrRes = await h.execute({ task: 'fail noisily' })
    assert.equal(stderrRes.isError, true)
    assert.match(stderrRes.details?.results[0].stderr ?? '', /\[stderr truncated\]/)
    assert.ok(Buffer.byteLength(stderrRes.details?.results[0].stderr ?? '', 'utf8') < 17 * 1024)

    // 3. Empty task validation (no silent drop)
    const emptyParallel = await h.execute({
      tasks: [{ task: 'valid' }, { task: '   ' }]
    })
    assert.equal(emptyParallel.isError, true)
    assert.match(emptyParallel.content[0].text, /tasks\[1\]: "task" must be a non-empty string/)

    // 4. Fail-closed for untrusted project-local agents when ctx.hasUI === false
    const headlessProject = await h.execute({ agent: 'local', task: 'run', agentScope: 'both' })
    assert.equal(headlessProject.isError, true)
    assert.match(headlessProject.content[0].text, /UI is unavailable/)
    assert.equal(h.spawnCalls.length, 2)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('subagent extension: tool description lists startup agents cleanly without baiting directory probes', () => {
  const root = mkdtempSync(join(tmpdir(), 'subagent-desc-test-'))
  try {
    const cwd = join(root, 'workspace')
    const emptyAgentDir = join(root, 'empty-home')
    const populatedAgentDir = join(root, 'populated-home')
    mkdirSync(cwd, { recursive: true })
    mkdirSync(emptyAgentDir, { recursive: true })
    mkdirSync(join(populatedAgentDir, 'agents'), { recursive: true })
    writeFileSync(
      join(populatedAgentDir, 'agents', 'scout.md'),
      ['---', 'name: scout', 'description: Fast codebase recon', '---', 'Recon'].join('\n')
    )

    const emptyH = createSubagentHarness({ cwd, agentDir: emptyAgentDir, onSpawn() {} })
    const emptyDesc = emptyH.getToolDescription()
    assert.equal(emptyDesc.includes(emptyAgentDir), false)
    assert.match(emptyDesc, /pi-acp built-in subagent extension/)
    assert.match(emptyDesc, /no custom user agents configured/)
    assert.match(emptyDesc, /do not search/)

    const populatedH = createSubagentHarness({ cwd, agentDir: populatedAgentDir, onSpawn() {} })
    const populatedDesc = populatedH.getToolDescription()
    assert.equal(populatedDesc.includes(populatedAgentDir), false)
    assert.match(populatedDesc, /scout \(user\): Fast codebase recon/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
