import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import acpPlanModeExtension, {
  ACP_MODE_STATUS_KEY,
  ACP_PLAN_POLICY_QUERY_EVENT,
  ALLOW_ACCEPT_EDITS_OPTION,
  ALLOW_EXTERNAL_DIR_OPTION,
  ALLOW_ONCE_OPTION,
  ALLOW_SESSION_BYPASS_OPTION,
  ASK_FORM_FALLBACK_TOKEN,
  ASK_FORM_INPUT_TITLE,
  ASK_USER_QUESTION_TOOL_NAME,
  CANCEL_QUESTION_OPTION,
  EXECUTE_PLAN_ACCEPT_EDITS_OPTION,
  EXECUTE_PLAN_ASK_OPTION,
  EXECUTE_PLAN_BYPASS_OPTION,
  EXECUTE_PLAN_OPTION,
  EXIT_PLAN_MODE_TOOL_NAME,
  PI_ACP_SUBAGENT_ENV,
  PLAN_CONTEXT_CUSTOM_TYPE,
  PLAN_ENTRY_TYPE,
  PLAN_EXIT_CONTEXT_CUSTOM_TYPE,
  REJECT_ACTION_OPTION,
  STAY_IN_PLAN_OPTION,
  type AcpPlanPolicySnapshot,
  type PiExtensionAPI,
  type PiExtensionContext,
  type PiToolDefinition,
  type PiToolResult
} from '../../src/pi-extensions/acp-plan-mode.js'

function createHarness(opts?: {
  cwd?: string
  sessionId?: string
  sessionFile?: string
  mode?: 'tui' | 'rpc'
  signal?: AbortSignal
  initialTools?: string[]
  allTools?: string[]
  planFlag?: boolean
  askFlag?: boolean
  acceptEditsFlag?: boolean
  hasUI?: boolean
  branchEntries?: Array<{ type: string; customType?: string; data?: unknown }>
  inputResult?: string | undefined
  selectResult?: string | undefined
  selectResults?: Array<string | undefined>
  onSelect?: (
    title: string,
    options: string[],
    index: number,
    dialogOpts?: { signal?: AbortSignal }
  ) => Promise<string | undefined> | string | undefined
}) {
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>()
  const commands = new Map<string, (args: string, ctx: any) => Promise<void> | void>()
  const tools = new Map<string, PiToolDefinition>()
  const statuses: Array<{ key: string; text: string | undefined }> = []
  const notifications: Array<{ message: string; type?: string }> = []
  const appended: Array<{ customType: string; data: unknown }> = []
  const selectCalls: Array<{ title: string; options: string[]; opts?: { signal?: AbortSignal } }> = []
  const inputCalls: Array<{ title: string; placeholder?: string; opts?: { signal?: AbortSignal } }> = []

  let activeTools = [...(opts?.initialTools ?? ['read', 'bash', 'edit', 'write', 'mcp__docs__search'])]
  let setActiveToolsCallCount = 0
  const allTools = (opts?.allTools ?? ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls', 'mcp__docs__search']).map(
    name => ({ name })
  )
  const queuedSelects = opts?.selectResults ? [...opts.selectResults] : null

  const ctx: PiExtensionContext = {
    hasUI: opts?.hasUI ?? true,
    mode: opts?.mode,
    cwd: opts?.cwd ?? process.cwd(),
    signal: opts?.signal,
    ui: {
      async select(title, options, dialogOpts) {
        const index = selectCalls.length
        selectCalls.push({ title, options, opts: dialogOpts })
        if (dialogOpts?.signal?.aborted) {
          return undefined
        }
        if (opts?.onSelect) {
          return await opts.onSelect(title, options, index, dialogOpts)
        }
        if (queuedSelects && queuedSelects.length > 0) {
          return queuedSelects.shift()
        }
        return opts?.selectResult
      },
      async input(title, placeholder, dialogOpts) {
        inputCalls.push({ title, placeholder, opts: dialogOpts })
        if (dialogOpts?.signal?.aborted) {
          return undefined
        }
        return opts?.inputResult
      },
      notify(message, type) {
        notifications.push({ message, type })
      },
      setStatus(key, text) {
        statuses.push({ key, text })
      }
    },
    sessionManager: {
      getBranch: () => opts?.branchEntries ?? [],
      getSessionId: () => opts?.sessionId ?? 'test-session-1',
      getSessionFile: () => opts?.sessionFile
    }
  }

  const eventBusHandlers = new Map<string, Array<(data: unknown) => void>>()

  const pi: PiExtensionAPI & {
    getActiveTools: () => string[]
    getAllTools: () => Array<{ name: string }>
    setActiveTools: (next: string[]) => void
  } = {
    on(event: string, handler: (event: any, ctx: any) => any) {
      const list = handlers.get(event) ?? []
      list.push(handler)
      handlers.set(event, list)
    },
    registerFlag() {},
    getFlag(name) {
      if (name === 'plan') return opts?.planFlag === true
      if (name === 'ask') return opts?.askFlag === true
      if (name === 'accept-edits') return opts?.acceptEditsFlag === true
      return undefined
    },
    registerCommand(name, def) {
      commands.set(name, def.handler)
    },
    registerTool(tool) {
      tools.set(tool.name, tool)
    },
    getActiveTools: () => [...activeTools],
    getAllTools: () => allTools,
    setActiveTools(next) {
      setActiveToolsCallCount++
      activeTools = [...next]
    },
    appendEntry(customType, data) {
      appended.push({ customType, data })
    },
    events: {
      on(event, handler) {
        const list = eventBusHandlers.get(event) ?? []
        list.push(handler)
        eventBusHandlers.set(event, list)
      },
      emit(event, data) {
        for (const h of eventBusHandlers.get(event) ?? []) h(data)
      }
    }
  }

  acpPlanModeExtension(pi)

  async function emit(event: string, payload: unknown) {
    let last: any
    for (const h of handlers.get(event) ?? []) {
      last = await h(payload, ctx)
    }
    return last
  }

  async function emitBeforeSettle(
    messages: unknown[],
    settleOpts?: { outcome?: 'completed' | 'aborted' | 'error'; entries?: unknown[]; continue?: boolean }
  ) {
    return await emit('agent_before_settle', {
      outcome: settleOpts?.outcome ?? 'completed',
      entries: settleOpts?.entries ?? [],
      continue: settleOpts?.continue ?? false,
      context: { contextMessages: messages }
    })
  }

  async function runCommand(name: string, args = '') {
    const handler = commands.get(name)
    assert.ok(handler, `command ${name} not registered`)
    await handler(args, ctx)
  }

  async function callTool(name: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<PiToolResult> {
    const tool = tools.get(name)
    assert.ok(tool, `tool ${name} not registered`)
    return await tool.execute('call-1', params, signal, undefined, ctx)
  }

  return {
    ctx,
    statuses,
    notifications,
    appended,
    selectCalls,
    inputCalls,
    getActiveTools: () => activeTools,
    getSetActiveToolsCallCount: () => setActiveToolsCallCount,
    hasEventHandler: (event: string) => handlers.has(event),
    commands,
    tools,
    events: pi.events!,
    emit,
    emitBeforeSettle,
    runCommand,
    callTool
  }
}

async function withTempPlansDir(fn: (plansDir: string, cwd: string) => Promise<void>) {
  const prevPlansDir = process.env.PI_ACP_PLANS_DIR
  const root = mkdtempSync(join(tmpdir(), 'pi-acp-ext-test-'))
  const plansDir = join(root, 'plans')
  const cwd = join(root, 'repo')
  process.env.PI_ACP_PLANS_DIR = plansDir

  try {
    await fn(plansDir, cwd)
  } finally {
    if (prevPlansDir === undefined) {
      delete process.env.PI_ACP_PLANS_DIR
    } else {
      process.env.PI_ACP_PLANS_DIR = prevPlansDir
    }
    rmSync(root, { recursive: true, force: true })
  }
}

test('acp-plan-mode: option labels align with ACP permission option classification', () => {
  const rejectPattern = /^(?:no|cancel|reject|deny)\b/i
  assert.doesNotMatch(EXECUTE_PLAN_OPTION, rejectPattern)
  assert.doesNotMatch(EXECUTE_PLAN_ACCEPT_EDITS_OPTION, rejectPattern)
  assert.doesNotMatch(EXECUTE_PLAN_BYPASS_OPTION, rejectPattern)
  assert.doesNotMatch(EXECUTE_PLAN_ASK_OPTION, rejectPattern)
  assert.doesNotMatch(ALLOW_ONCE_OPTION, rejectPattern)
  assert.doesNotMatch(ALLOW_EXTERNAL_DIR_OPTION, rejectPattern)
  assert.doesNotMatch(ALLOW_ACCEPT_EDITS_OPTION, rejectPattern)
  assert.doesNotMatch(ALLOW_SESSION_BYPASS_OPTION, rejectPattern)
  assert.match(STAY_IN_PLAN_OPTION, /^No\b/i)
  assert.match(REJECT_ACTION_OPTION, /^No\b/i)
  assert.match(CANCEL_QUESTION_OPTION, /^Cancel\b/i)
})

test('acp-plan-mode: keeps tool declarations and context history invariant for prompt cache safety', async () => {
  await withTempPlansDir(async (plansDir, cwd) => {
    const h = createHarness({ cwd, sessionId: 'cache-session' })
    assert.equal(h.hasEventHandler('context'), false)
    assert.equal(h.tools.has(ASK_USER_QUESTION_TOOL_NAME), true)
    assert.equal(h.tools.has(EXIT_PLAN_MODE_TOOL_NAME), true)

    await h.emit('session_start', {})
    assert.deepEqual(h.statuses.at(-1), { key: ACP_MODE_STATUS_KEY, text: 'bypassPermissions' })

    await h.runCommand('plan:on')
    assert.deepEqual(h.statuses.at(-1), { key: ACP_MODE_STATUS_KEY, text: 'plan' })
    assert.equal(h.notifications.length, 0)
    assert.equal(h.getSetActiveToolsCallCount(), 0)
    assert.deepEqual(h.getActiveTools(), ['read', 'bash', 'edit', 'write', 'mcp__docs__search'])

    const persistedPlan = (h.appended.at(-1)?.data as { planFilePath?: string }).planFilePath
    assert.equal(persistedPlan, join(plansDir, 'cache-session.md'))

    await h.runCommand('plan:on')
    assert.equal(h.appended.length, 1)

    await h.runCommand('plan:off')
    assert.deepEqual(h.statuses.at(-1), { key: ACP_MODE_STATUS_KEY, text: 'bypassPermissions' })
    assert.equal(h.notifications.length, 0)
    assert.equal(h.getSetActiveToolsCallCount(), 0)
    assert.equal(h.appended.length, 2)
  })
})

test('acp-plan-mode: /plan toggles with notifications and status includes plan file path', async () => {
  await withTempPlansDir(async (plansDir, cwd) => {
    const h = createHarness({ cwd, sessionId: 'toggle-session' })
    await h.emit('session_start', {})

    await h.runCommand('plan')
    assert.deepEqual(h.statuses.at(-1), { key: ACP_MODE_STATUS_KEY, text: 'plan' })
    assert.equal(h.notifications.length, 1)
    assert.match(h.notifications.at(-1)?.message ?? '', /toggle-session\.md/)

    await h.runCommand('plan', 'status')
    assert.match(h.notifications.at(-1)?.message ?? '', /Plan/)
    assert.ok((h.notifications.at(-1)?.message ?? '').includes(join(plansDir, 'toggle-session.md')))

    await h.runCommand('plan', 'accept-edits')
    assert.deepEqual(h.statuses.at(-1), { key: ACP_MODE_STATUS_KEY, text: 'acceptEdits' })
    assert.match(h.notifications.at(-1)?.message ?? '', /Accept Edits mode enabled/)

    await h.runCommand('plan', 'off')
    assert.deepEqual(h.statuses.at(-1), { key: ACP_MODE_STATUS_KEY, text: 'bypassPermissions' })
  })
})

test('acp-plan-mode: allows writing/editing only the dedicated plan file and enforces read-only bash in plan mode', async () => {
  await withTempPlansDir(async (plansDir, cwd) => {
    const h = createHarness({ cwd, sessionId: 'file-guard' })
    const expectedPlanFile = join(plansDir, 'file-guard.md')

    await h.emit('session_start', {})
    assert.equal(await h.emit('tool_call', { toolName: 'write', input: { path: 'a.txt' } }), undefined)

    await h.runCommand('plan:on')

    const workspaceWriteBlocked = await h.emit('tool_call', { toolName: 'write', input: { path: 'a.txt' } })
    assert.equal(workspaceWriteBlocked?.block, true)
    assert.ok((workspaceWriteBlocked?.reason ?? '').includes(expectedPlanFile))

    const workspaceEditBlocked = await h.emit('tool_call', { toolName: 'edit', input: { file_path: 'src/index.ts' } })
    assert.equal(workspaceEditBlocked?.block, true)

    assert.equal(await h.emit('tool_call', { toolName: 'write', input: { path: expectedPlanFile } }), undefined)
    assert.equal(await h.emit('tool_call', { toolName: 'edit', input: { path: `@${expectedPlanFile}` } }), undefined)

    const rmBlocked = await h.emit('tool_call', { toolName: 'bash', input: { command: 'rm -rf tmp' } })
    assert.equal(rmBlocked?.block, true)

    const psBlocked = await h.emit('tool_call', { toolName: 'powershell', input: { command: 'Remove-Item foo' } })
    assert.equal(psBlocked?.block, true)

    const readOk = await h.emit('tool_call', { toolName: 'bash', input: { command: 'git status' } })
    assert.equal(readOk, undefined)

    const userBashBlocked = await h.emit('user_bash', { command: 'echo x > y' })
    assert.equal(userBashBlocked?.result?.exitCode, 1)
  })
})

test('acp-plan-mode: appends full, sparse, post-compact, and one-shot bypass exit reminders safely', async () => {
  await withTempPlansDir(async (plansDir, cwd) => {
    const h = createHarness({ cwd, sessionId: 'reminder-session' })
    await h.emit('session_start', {})

    assert.equal(await h.emit('before_agent_start', { messageType: 'user' }), undefined)

    await h.runCommand('plan:on')
    const turn1 = await h.emit('before_agent_start', { messageType: 'user' })
    assert.equal(turn1?.message?.customType, PLAN_CONTEXT_CUSTOM_TYPE)
    assert.equal(turn1?.message?.display, false)
    assert.match(turn1?.message?.content ?? '', /\[PLAN MODE ACTIVE\]/)
    assert.match(turn1?.message?.content ?? '', /No plan file exists yet/)
    assert.ok((turn1?.message?.content ?? '').includes(join(plansDir, 'reminder-session.md')))

    const turn2 = await h.emit('before_agent_start', { messageType: 'user' })
    assert.equal(turn2?.message?.customType, PLAN_CONTEXT_CUSTOM_TYPE)
    assert.match(turn2?.message?.content ?? '', /You are still in Plan mode/)

    await h.emit('session_compact', {})
    const postCompactTurn = await h.emit('before_agent_start', { messageType: 'user' })
    assert.match(postCompactTurn?.message?.content ?? '', /Critical turn-ending rule/)

    await h.runCommand('plan:off')
    const exitTurn = await h.emit('before_agent_start', { messageType: 'user' })
    assert.equal(exitTurn?.message?.customType, PLAN_EXIT_CONTEXT_CUSTOM_TYPE)
    assert.equal(exitTurn?.message?.display, false)
    assert.match(exitTurn?.message?.content ?? '', /\[PLAN MODE EXITED\]/)

    const nextBypassTurn = await h.emit('before_agent_start', { messageType: 'user' })
    assert.equal(nextBypassTurn, undefined)
  })
})

test('acp-plan-mode: ask_user_question collects multi-step choices without prompting on non-plan end text', async () => {
  await withTempPlansDir(async (_plansDir, cwd) => {
    const h = createHarness({
      cwd,
      sessionId: 'ask-session',
      selectResults: ['4-5 天（推荐） — 经典景点与胡同兼顾', '舒适型']
    })
    await h.emit('session_start', {})
    await h.runCommand('plan:on')

    const result = await h.callTool(ASK_USER_QUESTION_TOOL_NAME, {
      questions: [
        {
          header: '出行天数',
          question: '计划安排几天？',
          options: [
            { label: '4-5 天（推荐）', description: '经典景点与胡同兼顾' },
            { label: '3 天', description: '紧凑精华' }
          ]
        },
        {
          header: '预算',
          question: '预算档位？',
          options: [{ label: '经济型' }, { label: '舒适型' }]
        }
      ]
    })

    assert.equal(result.isError, undefined)
    assert.match(result.content[0]?.text ?? '', /出行天数: 4-5 天（推荐）/)
    assert.match(result.content[0]?.text ?? '', /预算: 舒适型/)
    assert.equal(h.selectCalls.length, 2)
    assert.equal(h.selectCalls[0].options.at(-1), CANCEL_QUESTION_OPTION)

    await h.emitBeforeSettle([
      { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: '收到你的偏好，稍后补充细节。' }] }
    ])
    assert.equal(h.selectCalls.length, 2)
  })
})

test('acp-plan-mode: ask_user_question stops early when cancelled and suppresses agent_end fallback', async () => {
  await withTempPlansDir(async (_plansDir, cwd) => {
    const h = createHarness({
      cwd,
      sessionId: 'ask-cancel',
      selectResults: ['3 天', CANCEL_QUESTION_OPTION]
    })
    await h.emit('session_start', {})
    await h.runCommand('plan:on')

    const result = await h.callTool(ASK_USER_QUESTION_TOOL_NAME, {
      questions: [
        { header: '天数', question: '几天？', options: [{ label: '3 天' }, { label: '5 天' }] },
        { header: '交通', question: '交通方式？', options: [{ label: '地铁' }, { label: '打车' }] }
      ]
    })

    assert.equal(result.isError, true)
    assert.match(result.content[0]?.text ?? '', /Answered so far:/)
    assert.match(result.content[0]?.text ?? '', /天数: 3 天/)
    assert.match(result.content[0]?.text ?? '', /wait for the user's clarification in chat/i)

    await h.emitBeforeSettle([
      { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: '## 计划\n- 第一步测试' }] }
    ])
    assert.equal(h.selectCalls.length, 2)
  })
})

test('acp-plan-mode: exit_plan_mode requires saved plan file, switches to bypass on approval, and stays in plan on decline', async () => {
  await withTempPlansDir(async (plansDir, cwd) => {
    const h = createHarness({
      cwd,
      sessionId: 'exit-tool',
      selectResults: [EXECUTE_PLAN_OPTION, STAY_IN_PLAN_OPTION]
    })
    await h.emit('session_start', {})

    const alreadyBypass = await h.callTool(EXIT_PLAN_MODE_TOOL_NAME, {})
    assert.equal(alreadyBypass.isError, undefined)
    assert.match(alreadyBypass.content[0]?.text ?? '', /Already in Bypass Permissions mode/)
    assert.equal(h.selectCalls.length, 0)

    await h.runCommand('plan:on')
    const missing = await h.callTool(EXIT_PLAN_MODE_TOOL_NAME, { summary: 'Test plan' })
    assert.equal(missing.isError, true)
    assert.match(missing.content[0]?.text ?? '', /does not exist or is empty/)

    const approved = await h.callTool(EXIT_PLAN_MODE_TOOL_NAME, {
      summary: 'Winter trip',
      plan: '## 每日行程\n- 第一天：故宫'
    })
    assert.equal(approved.isError, undefined)
    assert.deepEqual(h.statuses.at(-1), { key: ACP_MODE_STATUS_KEY, text: 'bypassPermissions' })
    assert.match(readFileSync(join(plansDir, 'exit-tool.md'), 'utf8'), /故宫/)

    const noExitReminderAfterTool = await h.emit('before_agent_start', { messageType: 'user' })
    assert.equal(noExitReminderAfterTool, undefined)

    await h.runCommand('plan:on')
    const declined = await h.callTool(EXIT_PLAN_MODE_TOOL_NAME, { summary: 'Second try' })
    assert.equal(declined.isError, true)
    assert.deepEqual(h.statuses.at(-1), { key: ACP_MODE_STATUS_KEY, text: 'plan' })
    assert.match(declined.content[0]?.text ?? '', /Remain in Plan mode/)

    await h.emitBeforeSettle([
      { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: '## Steps\n1. Foo bar' }] }
    ])
    assert.equal(h.selectCalls.length, 2)
  })
})

test('acp-plan-mode: agent_before_settle fallback handles Chinese plans and written plan files when interactive tools were skipped', async () => {
  await withTempPlansDir(async (plansDir, cwd) => {
    const h = createHarness({ cwd, sessionId: 'fallback-session', selectResult: EXECUTE_PLAN_OPTION })
    const expectedPlanFile = join(plansDir, 'fallback-session.md')
    await h.emit('session_start', {})
    await h.runCommand('plan:on')

    const settle1 = await h.emitBeforeSettle([
      {
        role: 'assistant',
        stopReason: 'stop',
        content: [{ type: 'text', text: '## 每日行程\n- 上午：游览故宫\n- 下午：参观景山公园' }]
      }
    ])

    assert.deepEqual(h.statuses.at(-1), { key: ACP_MODE_STATUS_KEY, text: 'bypassPermissions' })
    assert.deepEqual(settle1, {
      entries: [
        {
          type: 'custom_message',
          customType: PLAN_EXIT_CONTEXT_CUSTOM_TYPE,
          content: 'Approved. Plan mode exited (Bypass Permissions mode active). Execute the plan step by step.',
          display: false
        }
      ],
      continue: true
    })

    await h.runCommand('plan:on')
    await h.emit('before_agent_start', { messageType: 'user' })
    mkdirSync(dirname(expectedPlanFile), { recursive: true })
    writeFileSync(expectedPlanFile, '## Plan\n1. Edit src/index.ts\n', 'utf8')
    await h.emit('tool_call', { toolName: 'write', input: { path: expectedPlanFile } })

    const settle2 = await h.emitBeforeSettle([
      { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Plan saved to file.' }] }
    ])

    assert.deepEqual(h.statuses.at(-1), { key: ACP_MODE_STATUS_KEY, text: 'bypassPermissions' })
    assert.deepEqual(settle2, {
      entries: [
        {
          type: 'custom_message',
          customType: PLAN_EXIT_CONTEXT_CUSTOM_TYPE,
          content: `Approved. Plan mode exited (Bypass Permissions mode active). Execute the plan saved at \`${expectedPlanFile}\` step by step.`,
          display: false
        }
      ],
      continue: true
    })
  })
})

test('acp-plan-mode: agent_before_settle skips aborted/length/failed-write turns and stays in plan on decline', async () => {
  await withTempPlansDir(async (plansDir, cwd) => {
    const h = createHarness({ cwd, sessionId: 'stay-session', selectResult: STAY_IN_PLAN_OPTION })
    const expectedPlanFile = join(plansDir, 'stay-session.md')
    await h.emit('session_start', {})
    await h.runCommand('plan:on')

    await h.emitBeforeSettle(
      [{ role: 'assistant', stopReason: 'aborted', content: [{ type: 'text', text: '## Steps\n1. Foo bar' }] }],
      { outcome: 'aborted' }
    )
    assert.equal(h.selectCalls.length, 0)

    await h.emitBeforeSettle([
      { role: 'assistant', stopReason: 'length', content: [{ type: 'text', text: '## Steps\n1. Foo bar' }] }
    ])
    assert.equal(h.selectCalls.length, 0)

    // Write attempted in tool_call, but file was never created on disk (write failed) -> must not prompt.
    await h.emit('before_agent_start', { messageType: 'user' })
    await h.emit('tool_call', { toolName: 'write', input: { path: expectedPlanFile } })
    await h.emitBeforeSettle([
      { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Write failed.' }] }
    ])
    assert.equal(h.selectCalls.length, 0)

    const stayResult = await h.emitBeforeSettle([
      { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: '## Steps\n1. Foo bar' }] }
    ])
    assert.equal(h.selectCalls.length, 1)
    assert.equal(stayResult, undefined)
    assert.deepEqual(h.statuses.at(-1), { key: ACP_MODE_STATUS_KEY, text: 'plan' })
  })
})

test('acp-plan-mode: restores plan mode, planFilePath, and pending bypass reminder from branch entries', async () => {
  await withTempPlansDir(async (plansDir, cwd) => {
    const restoredPlanFile = join(plansDir, 'custom-restored.md')
    const h = createHarness({
      cwd,
      sessionId: 'ignored-new-id',
      branchEntries: [
        {
          type: 'custom_message',
          customType: PLAN_CONTEXT_CUSTOM_TYPE,
          data: undefined
        },
        {
          type: 'custom',
          customType: PLAN_ENTRY_TYPE,
          data: { mode: 'plan', planFilePath: restoredPlanFile }
        }
      ]
    })

    await h.emit('session_start', {})
    assert.deepEqual(h.statuses.at(-1), { key: ACP_MODE_STATUS_KEY, text: 'plan' })
    assert.equal(await h.emit('tool_call', { toolName: 'write', input: { path: restoredPlanFile } }), undefined)

    await h.runCommand('plan:off')
    const exitTurn = await h.emit('before_agent_start', { messageType: 'user' })
    assert.equal(exitTurn?.message?.customType, PLAN_EXIT_CONTEXT_CUSTOM_TYPE)
    assert.ok((exitTurn?.message?.content ?? '').includes(restoredPlanFile))
  })
})

test('acp-plan-mode: ask mode gates writes/mutations interactively while auto-allowing read-only commands', async () => {
  await withTempPlansDir(async (_plansDir, cwd) => {
    const h = createHarness({
      cwd,
      sessionId: 'ask-mode-gate',
      selectResults: [ALLOW_ONCE_OPTION, ALLOW_ONCE_OPTION, REJECT_ACTION_OPTION, undefined]
    })
    await h.emit('session_start', {})
    await h.runCommand('mode:ask')
    assert.deepEqual(h.statuses.at(-1), { key: ACP_MODE_STATUS_KEY, text: 'ask' })
    assert.equal(h.commands.has('mode:ask'), true)

    assert.equal(await h.emit('tool_call', { toolName: 'read', input: { path: 'src/index.ts' } }), undefined)
    assert.equal(await h.emit('tool_call', { toolName: 'bash', input: { command: 'git status' } }), undefined)
    assert.equal(
      await h.emit('tool_call', { toolName: 'powershell', input: { command: 'Get-ChildItem src' } }),
      undefined
    )
    assert.equal(await h.emit('user_bash', { command: 'echo x > y' }), undefined)
    assert.equal(h.selectCalls.length, 0)

    const allowedWrite = await h.emit('tool_call', { toolName: 'write', input: { path: 'src/foo.ts' } })
    assert.equal(allowedWrite, undefined)
    assert.equal(h.selectCalls.length, 1)
    assert.deepEqual(h.selectCalls[0].options, [
      ALLOW_ONCE_OPTION,
      ALLOW_ACCEPT_EDITS_OPTION,
      ALLOW_SESSION_BYPASS_OPTION,
      REJECT_ACTION_OPTION
    ])

    const allowedBash = await h.emit('tool_call', { toolName: 'bash', input: { command: 'npm test' } })
    assert.equal(allowedBash, undefined)
    assert.equal(h.selectCalls.length, 2)
    assert.deepEqual(h.selectCalls[1].options, [ALLOW_ONCE_OPTION, ALLOW_SESSION_BYPASS_OPTION, REJECT_ACTION_OPTION])

    const rejectedEdit = await h.emit('tool_call', { toolName: 'edit', input: { file_path: 'src/bar.ts' } })
    assert.equal(rejectedEdit?.block, true)
    assert.match(rejectedEdit?.reason ?? '', /User rejected edit/)

    const dismissedPs = await h.emit('tool_call', { toolName: 'powershell', input: { command: 'Remove-Item tmp' } })
    assert.equal(dismissedPs?.block, true)
    assert.deepEqual(h.statuses.at(-1), { key: ACP_MODE_STATUS_KEY, text: 'ask' })
  })
})

test('acp-plan-mode: ask mode "Allow all" serializes concurrent calls and switches session to bypass', async () => {
  await withTempPlansDir(async (_plansDir, cwd) => {
    let releaseFirstDialog: ((choice: string | undefined) => void) | undefined
    let notifyFirstDialogReady: (() => void) | undefined
    const firstDialogReady = new Promise<void>(resolve => {
      notifyFirstDialogReady = resolve
    })

    const h = createHarness({
      cwd,
      sessionId: 'ask-concurrent',
      onSelect: (_title, _options, index) => {
        assert.equal(index, 0)
        notifyFirstDialogReady?.()
        return new Promise<string | undefined>(res => {
          releaseFirstDialog = res
        })
      }
    })

    await h.emit('session_start', {})
    await h.runCommand('mode:ask')

    const firstCall = h.emit('tool_call', { toolName: 'write', input: { path: 'a.ts' } })
    await firstDialogReady
    const secondCall = h.emit('tool_call', { toolName: 'write', input: { path: 'b.ts' } })

    assert.equal(h.selectCalls.length, 1)
    assert.ok(releaseFirstDialog)
    releaseFirstDialog(ALLOW_SESSION_BYPASS_OPTION)

    assert.equal(await firstCall, undefined)
    assert.equal(await secondCall, undefined)
    assert.equal(h.selectCalls.length, 1)
    assert.deepEqual(h.statuses.at(-1), { key: ACP_MODE_STATUS_KEY, text: 'bypassPermissions' })

    // Switching between ask, acceptEdits, and bypassPermissions emits zero reminders and zero setActiveTools calls.
    await h.runCommand('plan', 'ask')
    assert.equal(await h.emit('before_agent_start', { messageType: 'user' }), undefined)
    await h.runCommand('mode:accept-edits')
    assert.equal(await h.emit('before_agent_start', { messageType: 'user' }), undefined)
    await h.runCommand('plan:off')
    assert.equal(await h.emit('before_agent_start', { messageType: 'user' }), undefined)
    assert.equal(h.getSetActiveToolsCallCount(), 0)
  })
})

test('acp-plan-mode: ask mode "Allow workspace edits" upgrades to acceptEdits and unblocks concurrent writes', async () => {
  await withTempPlansDir(async (_plansDir, cwd) => {
    let releaseFirst: ((choice: string | undefined) => void) | undefined
    let notifyReady: (() => void) | undefined
    const ready = new Promise<void>(resolve => {
      notifyReady = resolve
    })

    const h = createHarness({
      cwd,
      sessionId: 'ask-to-accept-edits',
      onSelect: (_title, _options, index) => {
        assert.equal(index, 0)
        notifyReady?.()
        return new Promise<string | undefined>(res => {
          releaseFirst = res
        })
      }
    })
    await h.emit('session_start', {})
    await h.runCommand('mode:ask')

    const call1 = h.emit('tool_call', { toolName: 'write', input: { path: 'a.ts' } })
    await ready
    const call2 = h.emit('tool_call', { toolName: 'edit', input: { path: 'b.ts' } })
    assert.equal(h.selectCalls.length, 1)
    releaseFirst?.(ALLOW_ACCEPT_EDITS_OPTION)

    assert.equal(await call1, undefined)
    assert.equal(await call2, undefined)
    assert.equal(h.selectCalls.length, 1)
    assert.deepEqual(h.statuses.at(-1), { key: ACP_MODE_STATUS_KEY, text: 'acceptEdits' })
  })
})

test('acp-plan-mode: ask mode fails closed without UI and exit_plan_mode / agent_end support Ask mode choice', async () => {
  await withTempPlansDir(async (plansDir, cwd) => {
    const headless = createHarness({ cwd, sessionId: 'ask-headless', hasUI: false, askFlag: true })
    await headless.emit('session_start', {})
    assert.deepEqual(headless.statuses.at(-1), { key: ACP_MODE_STATUS_KEY, text: 'ask' })
    const blockedHeadless = await headless.emit('tool_call', { toolName: 'write', input: { path: 'a.ts' } })
    assert.equal(blockedHeadless?.block, true)
    assert.match(blockedHeadless?.reason ?? '', /interactive UI is unavailable/)

    const h = createHarness({
      cwd,
      sessionId: 'exit-to-ask',
      selectResults: [EXECUTE_PLAN_ASK_OPTION, EXECUTE_PLAN_ASK_OPTION]
    })
    await h.emit('session_start', {})
    await h.runCommand('plan:on')

    const res = await h.callTool(EXIT_PLAN_MODE_TOOL_NAME, {
      summary: 'Two step plan',
      plan: '## Steps\n1. Update module\n'
    })
    assert.equal(res.isError, undefined)
    assert.match(res.content[0]?.text ?? '', /Ask mode is now active/)
    assert.deepEqual(h.statuses.at(-1), { key: ACP_MODE_STATUS_KEY, text: 'ask' })
    assert.equal(await h.emit('before_agent_start', { messageType: 'user' }), undefined)

    await h.runCommand('plan:on')
    const askSettle = await h.emitBeforeSettle([
      { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: '## Steps\n1. Do work' }] }
    ])
    assert.deepEqual(h.statuses.at(-1), { key: ACP_MODE_STATUS_KEY, text: 'ask' })
    assert.equal(askSettle?.continue, true)
    assert.match((askSettle?.entries?.[0] as { content?: string })?.content ?? '', /Ask mode active/)

    // Manual switch plan -> ask after Plan reminder injects one-shot transition note mentioning Ask mode.
    await h.runCommand('plan:on')
    await h.emit('before_agent_start', { messageType: 'user' })
    await h.runCommand('mode:ask')
    const exitReminder = await h.emit('before_agent_start', { messageType: 'user' })
    assert.equal(exitReminder?.message?.customType, PLAN_EXIT_CONTEXT_CUSTOM_TYPE)
    assert.match(exitReminder?.message?.content ?? '', /Ask mode is active/)
    assert.ok((exitReminder?.message?.content ?? '').includes(join(plansDir, 'exit-to-ask.md')))
  })
})

test('acp-plan-mode: restores persisted ask mode on session_start and formats status summary', async () => {
  await withTempPlansDir(async (_plansDir, cwd) => {
    const h = createHarness({
      cwd,
      sessionId: 'restore-ask',
      branchEntries: [{ type: 'custom', customType: PLAN_ENTRY_TYPE, data: { mode: 'ask' } }]
    })

    await h.emit('session_start', {})
    assert.deepEqual(h.statuses.at(-1), { key: ACP_MODE_STATUS_KEY, text: 'ask' })

    await h.runCommand('plan:status')
    assert.match(h.notifications.at(-1)?.message ?? '', /Current mode: Ask/)

    await h.runCommand('plan', 'status')
    assert.match(h.notifications.at(-1)?.message ?? '', /Current mode: Ask/)
  })
})

test('acp-plan-mode: ask_user_question folds multi-select and Other text in RPC form mode and falls back safely', async () => {
  await withTempPlansDir(async (_plansDir, cwd) => {
    const h = createHarness({
      cwd,
      mode: 'rpc',
      sessionId: 'rpc-form-accept',
      inputResult: JSON.stringify({
        action: 'accept',
        content: {
          q_0: '4-5 天',
          q_0_other: '尽量少换酒店',
          q_1: ['美食', '历史'],
          q_1_other: '温泉'
        }
      })
    })
    await h.emit('session_start', {})
    await h.runCommand('plan:on')

    const accepted = await h.callTool(ASK_USER_QUESTION_TOOL_NAME, {
      questions: [
        { header: '天数', question: '几天？', multiSelect: false, options: [{ label: '3 天' }, { label: '4-5 天' }] },
        { header: '偏好', question: '喜欢什么？', multiSelect: true, options: [{ label: '美食' }, { label: '历史' }] }
      ]
    })
    assert.equal(accepted.isError, undefined)
    assert.equal(h.inputCalls[0]?.title, ASK_FORM_INPUT_TITLE)
    assert.match(accepted.content[0]?.text ?? '', /天数: 4-5 天 \(note: 尽量少换酒店\)/)
    assert.match(accepted.content[0]?.text ?? '', /偏好: 美食, 历史, 温泉/)
    assert.equal(h.selectCalls.length, 0)

    const declinedHarness = createHarness({
      cwd,
      mode: 'rpc',
      sessionId: 'rpc-form-decline',
      inputResult: JSON.stringify({ action: 'decline' })
    })
    const declined = await declinedHarness.callTool(ASK_USER_QUESTION_TOOL_NAME, {
      questions: [{ header: '天数', question: '几天？', options: [{ label: '3 天' }, { label: '5 天' }] }]
    })
    assert.equal(declined.isError, true)
    assert.match(declined.content[0]?.text ?? '', /declined/)

    const fallbackHarness = createHarness({
      cwd,
      mode: 'rpc',
      sessionId: 'rpc-form-fallback',
      inputResult: ASK_FORM_FALLBACK_TOKEN,
      selectResult: '5 天'
    })
    const fallbackRes = await fallbackHarness.callTool(ASK_USER_QUESTION_TOOL_NAME, {
      questions: [{ header: '天数', question: '几天？', options: [{ label: '3 天' }, { label: '5 天' }] }]
    })
    assert.equal(fallbackRes.isError, undefined)
    assert.equal(fallbackHarness.selectCalls.length, 1)
    assert.match(fallbackRes.content[0]?.text ?? '', /天数: 5 天/)
  })
})

test('acp-plan-mode: agent_end still fires after successful ask_user_question or missingPlanFile recovery, and summary is single-line truncated', async () => {
  await withTempPlansDir(async (plansDir, cwd) => {
    const planFile = join(plansDir, 'recover-run.md')
    const h = createHarness({
      cwd,
      mode: 'rpc',
      sessionId: 'recover-run',
      inputResult: JSON.stringify({ action: 'accept', content: { q_0: '3 天' } }),
      selectResults: [EXECUTE_PLAN_BYPASS_OPTION, EXECUTE_PLAN_BYPASS_OPTION, STAY_IN_PLAN_OPTION]
    })

    await h.emit('session_start', {})
    await h.runCommand('plan:on')
    await h.emit('before_agent_start', { messageType: 'user' })

    // 1. Model asks clarifying question and user accepts, then model writes planFile and forgets exit_plan_mode.
    const askRes = await h.callTool(ASK_USER_QUESTION_TOOL_NAME, {
      questions: [{ header: '天数', question: '几天？', options: [{ label: '3 天' }, { label: '5 天' }] }]
    })
    assert.equal(askRes.isError, undefined)

    assert.equal(await h.emit('tool_call', { toolName: 'write', input: { path: planFile } }), undefined)
    mkdirSync(dirname(planFile), { recursive: true })
    writeFileSync(planFile, '# Plan\n1. Step one\n', 'utf8')

    const settle1 = await h.emitBeforeSettle([
      { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Plan saved.' }] }
    ])
    assert.equal(settle1?.continue, true)
    assert.equal(h.selectCalls.length, 1)
    assert.deepEqual(h.statuses.at(-1), { key: ACP_MODE_STATUS_KEY, text: 'bypassPermissions' })

    // 2. Model calls exit_plan_mode before creating plan file -> gets missingPlanFile error,
    // then creates planFile and stops without calling exit_plan_mode again -> agent_before_settle still catches it.
    const h2 = createHarness({
      cwd,
      sessionId: 'missing-plan-recovery',
      selectResult: EXECUTE_PLAN_ASK_OPTION
    })
    const planFile2 = join(plansDir, 'missing-plan-recovery.md')
    await h2.emit('session_start', {})
    await h2.runCommand('plan:on')
    await h2.emit('before_agent_start', { messageType: 'user' })

    const missing = await h2.callTool(EXIT_PLAN_MODE_TOOL_NAME, {})
    assert.equal(missing.isError, true)

    assert.equal(await h2.emit('tool_call', { toolName: 'write', input: { path: planFile2 } }), undefined)
    mkdirSync(dirname(planFile2), { recursive: true })
    writeFileSync(planFile2, '# Plan\n1. Step one\n', 'utf8')

    const settle2 = await h2.emitBeforeSettle([
      { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Done drafting.' }] }
    ])
    assert.equal(settle2?.continue, true)
    assert.equal(h2.selectCalls.length, 1)
    assert.deepEqual(h2.statuses.at(-1), { key: ACP_MODE_STATUS_KEY, text: 'ask' })

    // 3. Long multi-line summary passed to exit_plan_mode is collapsed and truncated to a single line.
    const longSummary = `Line one\nLine two\n${'x'.repeat(220)}`
    await h.runCommand('plan:on')
    await h.emit('before_agent_start', { messageType: 'user' })
    await h.callTool(EXIT_PLAN_MODE_TOOL_NAME, { summary: longSummary })
    const summaryTitle = h.selectCalls.at(-1)?.title ?? ''
    assert.match(summaryTitle, /\nSummary: Line one Line two x+\.\.\. — approve/)
    assert.equal(summaryTitle.split('\n').length, 2)
  })
})

test('acp-plan-mode: avoids spurious PLAN MODE EXITED reminder after clean exit or branch restore', async () => {
  await withTempPlansDir(async (_plansDir, cwd) => {
    const h = createHarness({
      cwd,
      sessionId: 'clean-cycle',
      selectResult: EXECUTE_PLAN_BYPASS_OPTION
    })
    await h.emit('session_start', {})
    await h.runCommand('plan:on')
    const firstPlanReminder = await h.emit('before_agent_start', { messageType: 'user' })
    assert.equal(firstPlanReminder?.message?.customType, PLAN_CONTEXT_CUSTOM_TYPE)

    // Cleanly exit via exit_plan_mode approval.
    const approved = await h.callTool(EXIT_PLAN_MODE_TOOL_NAME, { plan: '# Plan\n1. Do thing' })
    assert.equal(approved.isError, undefined)

    // Later accidental toggle Bypass -> Plan -> Bypass with zero prompts sent in Plan must NOT emit exit reminder.
    await h.runCommand('plan:on')
    await h.runCommand('plan:off')
    assert.equal(await h.emit('before_agent_start', { messageType: 'user' }), undefined)

    // Manual exit after a real Plan reminder emits once, and subsequent no-op toggle emits nothing.
    await h.runCommand('plan:on')
    await h.emit('before_agent_start', { messageType: 'user' })
    await h.runCommand('plan:off')
    const exitOnce = await h.emit('before_agent_start', { messageType: 'user' })
    assert.equal(exitOnce?.message?.customType, PLAN_EXIT_CONTEXT_CUSTOM_TYPE)

    await h.runCommand('plan:on')
    await h.runCommand('plan:off')
    assert.equal(await h.emit('before_agent_start', { messageType: 'user' }), undefined)

    // Restoring a legacy persisted { mode: 'bypass' } entry maps cleanly to bypassPermissions.
    const restored = createHarness({
      cwd,
      sessionId: 'restored-closed',
      branchEntries: [
        { type: 'custom_message', customType: PLAN_CONTEXT_CUSTOM_TYPE },
        { type: 'custom_message', customType: PLAN_EXIT_CONTEXT_CUSTOM_TYPE },
        { type: 'custom', customType: PLAN_ENTRY_TYPE, data: { mode: 'bypass' } }
      ]
    })
    await restored.emit('session_start', {})
    assert.deepEqual(restored.statuses.at(-1), { key: ACP_MODE_STATUS_KEY, text: 'bypassPermissions' })
    await restored.runCommand('plan:on')
    await restored.runCommand('plan:off')
    assert.equal(await restored.emit('before_agent_start', { messageType: 'user' }), undefined)
  })
})

test('acp-plan-mode: exit_plan_mode overwrites stale plan file when plan arg is provided', async () => {
  await withTempPlansDir(async (plansDir, cwd) => {
    const planFile = join(plansDir, 'overwrite-plan.md')
    mkdirSync(dirname(planFile), { recursive: true })
    writeFileSync(planFile, '# Old Plan\n1. Stale step\n', 'utf8')

    const h = createHarness({
      cwd,
      sessionId: 'overwrite-plan',
      selectResult: EXECUTE_PLAN_BYPASS_OPTION
    })
    await h.emit('session_start', {})
    await h.runCommand('plan:on')

    const res = await h.callTool(EXIT_PLAN_MODE_TOOL_NAME, {
      summary: 'Updated plan',
      plan: '# Updated Plan\n1. New step'
    })
    assert.equal(res.isError, undefined)
    assert.equal(readFileSync(planFile, 'utf8'), '# Updated Plan\n1. New step\n')
  })
})

test('acp-plan-mode: forwards AbortSignal to ask_user_question, exit_plan_mode, and Ask approval dialogs', async () => {
  await withTempPlansDir(async (plansDir, cwd) => {
    const controller = new AbortController()
    const h = createHarness({
      cwd,
      mode: 'rpc',
      sessionId: 'signal-forward',
      signal: controller.signal,
      inputResult: ASK_FORM_FALLBACK_TOKEN,
      selectResult: ALLOW_ONCE_OPTION
    })

    await h.emit('session_start', {})
    await h.runCommand('mode:ask')
    await h.emit('tool_call', { toolName: 'write', input: { path: 'a.ts' } })
    assert.equal(h.selectCalls.at(-1)?.opts?.signal, controller.signal)

    await h.runCommand('plan:on')
    await h.callTool(
      ASK_USER_QUESTION_TOOL_NAME,
      { questions: [{ question: 'Pick?', options: [{ label: 'A' }, { label: 'B' }] }] },
      controller.signal
    )
    assert.equal(h.inputCalls.at(-1)?.opts?.signal, controller.signal)
    assert.equal(h.selectCalls.at(-1)?.opts?.signal, controller.signal)

    const planFile = join(plansDir, 'signal-forward.md')
    mkdirSync(dirname(planFile), { recursive: true })
    writeFileSync(planFile, '# Plan\n1. Step\n', 'utf8')
    await h.callTool(EXIT_PLAN_MODE_TOOL_NAME, { summary: 'Signal test' }, controller.signal)
    assert.equal(h.selectCalls.at(-1)?.opts?.signal, controller.signal)

    // Pre-aborted signal rejects Ask tool call and skips approval in exit_plan_mode.
    controller.abort()
    await h.runCommand('mode:ask')
    const abortedWrite = await h.emit('tool_call', { toolName: 'write', input: { path: 'b.ts' } })
    assert.equal(abortedWrite?.block, true)
  })
})

test('acp-plan-mode: bypassPermissions allows all tools, commands, and external paths without prompts', async () => {
  await withTempPlansDir(async (plansDir, cwd) => {
    const root = dirname(cwd)
    const externalDir = join(root, 'external-repo')
    const externalFile = join(externalDir, 'secret.txt')
    const ownPlanFile = join(plansDir, 'bypass-all.md')
    const ownSessionFile = join(root, 'sessions', 'bypass-all.jsonl')
    mkdirSync(cwd, { recursive: true })
    mkdirSync(externalDir, { recursive: true })
    mkdirSync(dirname(ownPlanFile), { recursive: true })
    mkdirSync(dirname(ownSessionFile), { recursive: true })
    writeFileSync(externalFile, 'secret\n', 'utf8')
    writeFileSync(ownPlanFile, '# Plan\n', 'utf8')
    writeFileSync(ownSessionFile, '{}\n', 'utf8')

    // Even headless, bypassPermissions allows everything unconditionally with zero prompts.
    const h = createHarness({
      cwd,
      sessionId: 'bypass-all',
      sessionFile: ownSessionFile,
      hasUI: false
    })
    await h.emit('session_start', {})
    assert.deepEqual(h.statuses.at(-1), { key: ACP_MODE_STATUS_KEY, text: 'bypassPermissions' })

    assert.equal(await h.emit('tool_call', { toolName: 'read', input: { path: 'src/index.ts' } }), undefined)
    assert.equal(await h.emit('tool_call', { toolName: 'write', input: { path: 'src/index.ts' } }), undefined)
    assert.equal(await h.emit('tool_call', { toolName: 'read', input: { path: externalFile } }), undefined)
    assert.equal(await h.emit('tool_call', { toolName: 'write', input: { path: externalFile } }), undefined)
    assert.equal(await h.emit('tool_call', { toolName: 'write', input: { path: ownSessionFile } }), undefined)
    assert.equal(
      await h.emit('tool_call', { toolName: 'bash', input: { command: `cat "${externalFile}" && rm -rf /tmp/x` } }),
      undefined
    )
    assert.equal(h.selectCalls.length, 0)
  })
})

test('acp-plan-mode: acceptEdits auto-reads/writes workspace and prompts on mutating shell and external paths', async () => {
  await withTempPlansDir(async (plansDir, cwd) => {
    const root = dirname(cwd)
    const externalDir = join(root, 'external-repo')
    const externalFile = join(externalDir, 'secret.txt')
    const ownPlanFile = join(plansDir, 'accept-edits-boundary.md')
    const ownSessionFile = join(root, 'sessions', 'accept-edits-boundary.jsonl')
    mkdirSync(cwd, { recursive: true })
    mkdirSync(externalDir, { recursive: true })
    mkdirSync(dirname(ownPlanFile), { recursive: true })
    mkdirSync(dirname(ownSessionFile), { recursive: true })
    writeFileSync(externalFile, 'secret\n', 'utf8')
    writeFileSync(ownPlanFile, '# Plan\n', 'utf8')
    writeFileSync(ownSessionFile, '{}\n', 'utf8')

    const h = createHarness({
      cwd,
      sessionId: 'accept-edits-boundary',
      sessionFile: ownSessionFile,
      selectResults: [
        REJECT_ACTION_OPTION,
        ALLOW_ONCE_OPTION,
        REJECT_ACTION_OPTION,
        REJECT_ACTION_OPTION,
        ALLOW_ONCE_OPTION,
        REJECT_ACTION_OPTION
      ]
    })
    await h.emit('session_start', {})
    await h.runCommand('mode:accept-edits')
    assert.deepEqual(h.statuses.at(-1), { key: ACP_MODE_STATUS_KEY, text: 'acceptEdits' })
    assert.equal(h.commands.has('mode:accept-edits'), true)

    // Inside cwd, own plan file, read-only own session file, and read-only workspace shell are auto-allowed.
    assert.equal(await h.emit('tool_call', { toolName: 'read', input: { path: 'src/index.ts' } }), undefined)
    assert.equal(await h.emit('tool_call', { toolName: 'write', input: { path: 'src/index.ts' } }), undefined)
    assert.equal(await h.emit('tool_call', { toolName: 'edit', input: { file_path: 'src/app.ts' } }), undefined)
    assert.equal(await h.emit('tool_call', { toolName: 'grep', input: { pattern: 'foo' } }), undefined)
    assert.equal(await h.emit('tool_call', { toolName: 'read', input: { path: ownPlanFile } }), undefined)
    assert.equal(await h.emit('tool_call', { toolName: 'write', input: { path: ownPlanFile } }), undefined)
    assert.equal(await h.emit('tool_call', { toolName: 'read', input: { path: ownSessionFile } }), undefined)
    assert.equal(await h.emit('tool_call', { toolName: 'bash', input: { command: 'git status' } }), undefined)
    assert.equal(
      await h.emit('tool_call', { toolName: 'bash', input: { command: `cat "${ownSessionFile}"` } }),
      undefined
    )
    assert.equal(h.selectCalls.length, 0)

    // External read prompts; reject blocks, allow once passes once.
    const rejectedRead = await h.emit('tool_call', { toolName: 'read', input: { path: externalFile } })
    assert.equal(rejectedRead?.block, true)
    assert.deepEqual(h.selectCalls[0]?.options, [ALLOW_ONCE_OPTION, ALLOW_EXTERNAL_DIR_OPTION, REJECT_ACTION_OPTION])

    const allowedOnceRead = await h.emit('tool_call', { toolName: 'read', input: { path: externalFile } })
    assert.equal(allowedOnceRead, undefined)

    // External bash and writing to own sessionFile both prompt.
    const rejectedExtBash = await h.emit('tool_call', {
      toolName: 'bash',
      input: { command: `cat "${externalFile}"` }
    })
    assert.equal(rejectedExtBash?.block, true)

    const rejectedSessionWrite = await h.emit('tool_call', { toolName: 'write', input: { path: ownSessionFile } })
    assert.equal(rejectedSessionWrite?.block, true)

    // Non-read-only workspace bash prompts with Allow once / Bypass / Reject.
    const allowedMutatingBash = await h.emit('tool_call', { toolName: 'bash', input: { command: 'npm test' } })
    assert.equal(allowedMutatingBash, undefined)
    assert.deepEqual(h.selectCalls[4]?.options, [ALLOW_ONCE_OPTION, ALLOW_SESSION_BYPASS_OPTION, REJECT_ACTION_OPTION])

    const rejectedMutatingBash = await h.emit('tool_call', { toolName: 'powershell', input: { command: 'rm a.txt' } })
    assert.equal(rejectedMutatingBash?.block, true)
    assert.match(rejectedMutatingBash?.reason ?? '', /Accept Edits mode/)
    assert.equal(h.selectCalls.length, 6)

    // Plan exit (tool + agent_before_settle + manual switch) supports Accept Edits cleanly.
    const planExitH = createHarness({
      cwd,
      sessionId: 'plan-to-accept-edits',
      selectResults: [EXECUTE_PLAN_ACCEPT_EDITS_OPTION, EXECUTE_PLAN_ACCEPT_EDITS_OPTION]
    })
    await planExitH.emit('session_start', {})
    await planExitH.runCommand('plan:on')
    const exitRes = await planExitH.callTool(EXIT_PLAN_MODE_TOOL_NAME, {
      summary: 'Accept Edits plan',
      plan: '## Steps\n1. Edit code\n'
    })
    assert.equal(exitRes.isError, undefined)
    assert.match(exitRes.content[0]?.text ?? '', /Accept Edits mode is now active/)
    assert.deepEqual(planExitH.statuses.at(-1), { key: ACP_MODE_STATUS_KEY, text: 'acceptEdits' })

    await planExitH.runCommand('plan:on')
    await planExitH.emit('agent_start', {})
    const settleRes = await planExitH.emitBeforeSettle([
      { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: '## Steps\n1. Edit code' }] }
    ])
    assert.equal(settleRes?.continue, true)
    assert.deepEqual(planExitH.statuses.at(-1), { key: ACP_MODE_STATUS_KEY, text: 'acceptEdits' })
    assert.match((settleRes?.entries?.[0] as { content?: string })?.content ?? '', /Accept Edits mode active/)

    await planExitH.runCommand('plan:on')
    await planExitH.emit('before_agent_start', { messageType: 'user' })
    await planExitH.runCommand('mode:accept-edits')
    const manualExitReminder = await planExitH.emit('before_agent_start', { messageType: 'user' })
    assert.match(manualExitReminder?.message?.content ?? '', /Accept Edits mode is active/)
  })
})

test('acp-plan-mode: "Allow directory for session" serializes concurrent calls, persists, and restores in acceptEdits', async () => {
  await withTempPlansDir(async (_plansDir, cwd) => {
    const root = dirname(cwd)
    const externalDir = join(root, 'shared-lib')
    mkdirSync(cwd, { recursive: true })
    mkdirSync(externalDir, { recursive: true })

    let releaseFirst: ((choice: string | undefined) => void) | undefined
    let notifyFirstReady: (() => void) | undefined
    const firstReady = new Promise<void>(resolve => {
      notifyFirstReady = resolve
    })

    const h = createHarness({
      cwd,
      sessionId: 'ext-concurrent',
      acceptEditsFlag: true,
      onSelect: (_title, _options, index) => {
        assert.equal(index, 0)
        notifyFirstReady?.()
        return new Promise<string | undefined>(resolve => {
          releaseFirst = resolve
        })
      }
    })
    await h.emit('session_start', {})
    assert.deepEqual(h.statuses.at(-1), { key: ACP_MODE_STATUS_KEY, text: 'acceptEdits' })

    const call1 = h.emit('tool_call', { toolName: 'read', input: { path: join(externalDir, 'a.ts') } })
    await firstReady
    const call2 = h.emit('tool_call', { toolName: 'read', input: { path: join(externalDir, 'b.ts') } })

    assert.equal(h.selectCalls.length, 1)
    releaseFirst?.(ALLOW_EXTERNAL_DIR_OPTION)

    assert.equal(await call1, undefined)
    assert.equal(await call2, undefined)
    assert.equal(h.selectCalls.length, 1)
    assert.equal(
      await h.emit('tool_call', { toolName: 'write', input: { path: join(externalDir, 'c.ts') } }),
      undefined
    )
    assert.equal(h.selectCalls.length, 1)

    const persisted = h.appended.at(-1)?.data as { mode?: string; allowedDirs?: string[] } | undefined
    assert.equal(persisted?.mode, 'acceptEdits')
    assert.equal(persisted?.allowedDirs?.length, 1)

    // Restoring from branch preserves mode and allowedDirs without re-prompting.
    const restored = createHarness({
      cwd,
      sessionId: 'ext-concurrent',
      branchEntries: [{ type: 'custom', customType: PLAN_ENTRY_TYPE, data: persisted }]
    })
    await restored.emit('session_start', {})
    assert.deepEqual(restored.statuses.at(-1), { key: ACP_MODE_STATUS_KEY, text: 'acceptEdits' })
    assert.equal(
      await restored.emit('tool_call', { toolName: 'read', input: { path: join(externalDir, 'd.ts') } }),
      undefined
    )
    assert.equal(restored.selectCalls.length, 0)
  })
})

test('acp-plan-mode: external path gate interacts cleanly with Plan, Ask, Accept Edits headless, /add-dir, and env allowlist', async () => {
  await withTempPlansDir(async (_plansDir, cwd) => {
    const root = dirname(cwd)
    const externalDir = join(root, 'external-docs')
    const envDir = join(root, 'env-allowed')
    const externalFile = join(externalDir, 'readme.md')
    const externalTxt = join(externalDir, 'notes.txt')
    mkdirSync(cwd, { recursive: true })
    mkdirSync(externalDir, { recursive: true })
    mkdirSync(envDir, { recursive: true })
    writeFileSync(externalFile, '# Docs\n', 'utf8')
    writeFileSync(externalTxt, 'notes\n', 'utf8')

    // Plan mode: external read & read-only external bash prompt; external write & mutating bash stay blocked.
    const planH = createHarness({
      cwd,
      sessionId: 'plan-ext',
      selectResults: [ALLOW_ONCE_OPTION, REJECT_ACTION_OPTION]
    })
    await planH.emit('session_start', {})
    await planH.runCommand('plan:on')
    assert.equal(await planH.emit('tool_call', { toolName: 'read', input: { path: externalFile } }), undefined)
    const planBashExt = await planH.emit('tool_call', {
      toolName: 'bash',
      input: { command: `cat "${externalFile}"` }
    })
    assert.equal(planBashExt?.block, true)
    assert.equal(planH.selectCalls.length, 2)
    const planExtWrite = await planH.emit('tool_call', { toolName: 'write', input: { path: externalFile } })
    assert.equal(planExtWrite?.block, true)
    assert.equal(planH.selectCalls.length, 2)

    // Ask mode: external write prompts ONCE (no double prompt) and Allow directory keeps mode as ask.
    const askH = createHarness({
      cwd,
      sessionId: 'ask-ext',
      selectResults: [ALLOW_EXTERNAL_DIR_OPTION, ALLOW_ONCE_OPTION]
    })
    await askH.emit('session_start', {})
    await askH.runCommand('mode:ask')
    assert.equal(await askH.emit('tool_call', { toolName: 'write', input: { path: externalFile } }), undefined)
    assert.equal(askH.selectCalls.length, 1)
    assert.deepEqual(askH.statuses.at(-1), { key: ACP_MODE_STATUS_KEY, text: 'ask' })
    assert.equal(await askH.emit('tool_call', { toolName: 'write', input: { path: externalTxt } }), undefined)
    assert.equal(askH.selectCalls.length, 2)

    // Headless fails closed for external reads and mutating shell in acceptEdits mode.
    const headless = createHarness({ cwd, sessionId: 'headless-ext', hasUI: false, acceptEditsFlag: true })
    await headless.emit('session_start', {})
    assert.equal(await headless.emit('tool_call', { toolName: 'write', input: { path: 'local.ts' } }), undefined)
    const headlessRead = await headless.emit('tool_call', { toolName: 'read', input: { path: externalFile } })
    assert.equal(headlessRead?.block, true)
    assert.match(headlessRead?.reason ?? '', /interactive UI is unavailable/)
    const headlessBash = await headless.emit('tool_call', { toolName: 'bash', input: { command: 'npm test' } })
    assert.equal(headlessBash?.block, true)
    assert.match(headlessBash?.reason ?? '', /Accept Edits mode active/)

    // /add-dir manages session allowlist without touching LLM context or active tools, and PI_ACP_ALLOWED_DIRS works.
    const prevAllowed = process.env.PI_ACP_ALLOWED_DIRS
    process.env.PI_ACP_ALLOWED_DIRS = envDir
    try {
      const cmdH = createHarness({
        cwd,
        sessionId: 'add-dir-cmd',
        acceptEditsFlag: true,
        selectResult: REJECT_ACTION_OPTION
      })
      await cmdH.emit('session_start', {})
      assert.equal(await cmdH.emit('tool_call', { toolName: 'read', input: { path: join(envDir, 'x.ts') } }), undefined)

      await cmdH.runCommand('add-dir', externalFile)
      assert.equal(cmdH.notifications.at(-1)?.type, 'warning')

      await cmdH.runCommand('add-dir', externalDir)
      assert.equal(await cmdH.emit('tool_call', { toolName: 'read', input: { path: externalFile } }), undefined)
      await cmdH.runCommand('add-dir', 'list')
      assert.match(cmdH.notifications.at(-1)?.message ?? '', /PI_ACP_ALLOWED_DIRS/)

      await cmdH.runCommand('add-dir', `remove "${externalDir}"`)
      const afterRemove = await cmdH.emit('tool_call', { toolName: 'read', input: { path: externalFile } })
      assert.equal(afterRemove?.block, true)

      await cmdH.runCommand('add-dir', externalDir)
      await cmdH.runCommand('add-dir', 'clear')
      const afterClear = await cmdH.emit('tool_call', { toolName: 'read', input: { path: externalFile } })
      assert.equal(afterClear?.block, true)

      assert.equal(cmdH.hasEventHandler('context'), false)
      assert.equal(cmdH.getSetActiveToolsCallCount(), 0)
    } finally {
      if (prevAllowed === undefined) delete process.env.PI_ACP_ALLOWED_DIRS
      else process.env.PI_ACP_ALLOWED_DIRS = prevAllowed
    }
  })
})

test('acp-plan-mode: exposes live policy via pi.events and isolates PI_ACP_SUBAGENT=1 children', async () => {
  await withTempPlansDir(async (plansDir, cwd) => {
    const extDir = mkdtempSync(join(tmpdir(), 'acp-policy-ext-'))
    try {
      const parentH = createHarness({ cwd, sessionId: 'policy-parent', planFlag: true })
      await parentH.emit('session_start', {})
      await parentH.runCommand('add-dir', extDir)

      let snapshot: AcpPlanPolicySnapshot | null = null
      parentH.events.emit?.(ACP_PLAN_POLICY_QUERY_EVENT, {
        cwd,
        reply: (s: AcpPlanPolicySnapshot) => {
          snapshot = s
        }
      })
      assert.ok(snapshot)
      assert.equal((snapshot as AcpPlanPolicySnapshot).mode, 'plan')
      assert.equal((snapshot as AcpPlanPolicySnapshot).allowedDirs.length, 1)
      assert.match((snapshot as AcpPlanPolicySnapshot).extensionPath ?? '', /acp-plan-mode\.(ts|js)$/)

      const prevSubagent = process.env[PI_ACP_SUBAGENT_ENV]
      process.env[PI_ACP_SUBAGENT_ENV] = '1'
      try {
        const subH = createHarness({ cwd, sessionId: 'policy-child', planFlag: true, hasUI: false })
        await subH.emit('session_start', {})

        const parentPlanFile = join(plansDir, 'policy-child.md')
        const writePlan = await subH.emit('tool_call', { toolName: 'write', input: { path: parentPlanFile } })
        assert.equal(writePlan?.block, true)
        assert.match(writePlan?.reason ?? '', /subagents are read-only/i)

        const reminder = await subH.emit('before_agent_start', { messageType: 'user' })
        assert.equal(reminder, undefined)

        const settle = await subH.emitBeforeSettle([
          { role: 'assistant', content: [{ type: 'text', text: '1. Step' }] }
        ])
        assert.equal(settle, undefined)

        assert.equal(subH.tools.has(ASK_USER_QUESTION_TOOL_NAME), false)
        assert.equal(subH.tools.has(EXIT_PLAN_MODE_TOOL_NAME), false)
      } finally {
        if (prevSubagent === undefined) delete process.env[PI_ACP_SUBAGENT_ENV]
        else process.env[PI_ACP_SUBAGENT_ENV] = prevSubagent
      }
    } finally {
      rmSync(extDir, { recursive: true, force: true })
    }
  })
})
