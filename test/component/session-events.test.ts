import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { ASK_FORM_FALLBACK_TOKEN, ASK_FORM_INPUT_TITLE, PiAcpSession } from '../../src/acp/session.js'
import type { PiRpcProcess } from '../../src/pi-rpc/process.js'
import { FakeAgentSideConnection, FakePiRpcProcess, asAgentConn } from '../helpers/fakes.js'

// Assistant text and reasoning deltas are batched for 100-250 ms before they are sent.
const afterDeltaWindow = () => new Promise(r => setTimeout(r, 270))

test('PiAcpSession: emits agent_message_chunk for text_delta', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()

  new PiAcpSession({
    sessionId: 's1',
    cwd: process.cwd(),
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn)
  })

  proc.emit({
    type: 'message_update',
    assistantMessageEvent: { type: 'text_delta', delta: 'hi' }
  })

  await afterDeltaWindow()

  assert.equal(conn.updates.length, 1)
  assert.equal(conn.updates[0]!.sessionId, 's1')
  assert.deepEqual(conn.updates[0]!.update, {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: 'hi' }
  })
})

test('PiAcpSession: emits agent_thought_chunk for thinking_delta', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()

  new PiAcpSession({
    sessionId: 's1',
    cwd: process.cwd(),
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn)
  })

  proc.emit({
    type: 'message_update',
    assistantMessageEvent: { type: 'thinking_delta', delta: 'thinking...' }
  })

  await afterDeltaWindow()

  assert.equal(conn.updates.length, 1)
  assert.equal(conn.updates[0]!.sessionId, 's1')
  assert.deepEqual(conn.updates[0]!.update, {
    sessionUpdate: 'agent_thought_chunk',
    content: { type: 'text', text: 'thinking...' }
  })
})

test('PiAcpSession: sends the first delta at once and coalesces the burst that follows', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  newSession(conn, proc)

  for (const delta of ['one', ' ', 'two', ' ', 'three']) {
    proc.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta } })
  }
  await new Promise(r => setTimeout(r, 0))
  assert.deepEqual(chunkTexts(conn), ['one'])

  await afterDeltaWindow()
  assert.deepEqual(chunkTexts(conn), ['one', ' two three'])
})

test('PiAcpSession: batches deltas while slow ACP delivery applies backpressure', async () => {
  const conn = new FakeAgentSideConnection()
  conn.sessionUpdateDelayMs = 80
  const proc = new FakePiRpcProcess()
  const session = newSession(conn, proc)

  const turn = session.prompt('go')
  proc.emit({ type: 'agent_start' })
  for (let i = 0; i < 40; i++) {
    proc.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: `${i},` } })
    await new Promise(r => setTimeout(r, 5))
  }
  proc.emit({ type: 'agent_settled' })
  assert.equal(await turn, 'end_turn')

  const chunks = chunkTexts(conn)
  assert.ok(chunks.length < 10, `expected fewer than 10 coalesced chunks, got ${chunks.length}`)
  assert.equal(chunks.join(''), Array.from({ length: 40 }, (_, i) => `${i},`).join(''))
})

test('PiAcpSession: text streamed before an extension dialog reaches the client first', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  newSession(conn, proc)

  proc.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Pick ' } })
  proc.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'one:' } })
  proc.emit({ type: 'extension_ui_request', id: 'ui-1', method: 'select', title: 'Pick', options: ['a', 'b'] })
  await new Promise(r => setTimeout(r, 0))

  assert.equal(conn.permissionRequests.length, 1)
  assert.equal(chunkTexts(conn).join(''), 'Pick one:')
})

function chunkTexts(conn: FakeAgentSideConnection): string[] {
  return conn.updates.flatMap(({ update }) =>
    update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text' ? [update.content.text] : []
  )
}

function withThinkHoldMs(t: { after: (fn: () => void) => void }, value: string): void {
  const prev = process.env.PI_ACP_THINK_HOLD_MS
  process.env.PI_ACP_THINK_HOLD_MS = value
  t.after(() => {
    if (prev === undefined) delete process.env.PI_ACP_THINK_HOLD_MS
    else process.env.PI_ACP_THINK_HOLD_MS = prev
  })
}

function chunkBlocks(conn: FakeAgentSideConnection): string[] {
  const blocks: string[] = []
  for (const { update } of conn.updates) {
    if (update.sessionUpdate !== 'agent_thought_chunk' && update.sessionUpdate !== 'agent_message_chunk') continue
    const kind = update.sessionUpdate === 'agent_thought_chunk' ? 'thought' : 'text'
    const text = update.content.type === 'text' ? update.content.text : ''
    const last = blocks.at(-1)
    if (last?.startsWith(`${kind}:`)) blocks[blocks.length - 1] = last + text
    else blocks.push(`${kind}:${text}`)
  }
  return blocks
}

const thinking = (delta: string) => ({
  type: 'message_update',
  assistantMessageEvent: { type: 'thinking_delta', delta }
})
const text = (delta: string) => ({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta } })
const assistantStart = { type: 'message_start', message: { role: 'assistant', content: [] } }
const assistantEnd = { type: 'message_end', message: { role: 'assistant', content: [], stopReason: 'stop' } }

test('PiAcpSession: keeps reasoning that arrives after the answer started in one thought block', async t => {
  withThinkHoldMs(t, '500')
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  newSession(conn, proc)

  proc.emit(assistantStart)
  proc.emit(thinking('think1'))
  proc.emit(text('There are '))
  proc.emit(thinking(' reasoning'))
  await afterDeltaWindow()
  assert.deepEqual(chunkBlocks(conn), ['thought:think1 reasoning'])

  // Released after the hold; later text streams directly.
  await new Promise(r => setTimeout(r, 300))
  proc.emit(text("3 r's"))
  await afterDeltaWindow()
  assert.deepEqual(chunkBlocks(conn), ['thought:think1 reasoning', "text:There are 3 r's"])
})

test('PiAcpSession: releases held answer text at message end and holds again in the next message', async t => {
  withThinkHoldMs(t, '10000')
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  newSession(conn, proc)

  proc.emit(assistantStart)
  proc.emit(thinking('a'))
  proc.emit(text('first'))
  proc.emit(assistantEnd)
  proc.emit(assistantStart)
  proc.emit(thinking('b'))
  proc.emit(text('second'))
  proc.emit(thinking(' late'))
  proc.emit(assistantEnd)
  await new Promise(r => setTimeout(r, 0))

  assert.deepEqual(chunkBlocks(conn), ['thought:a', 'text:first', 'thought:b late', 'text:second'])
})

test('PiAcpSession: a new thinking block after the held answer text releases it first', async t => {
  withThinkHoldMs(t, '10000')
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  newSession(conn, proc)

  const delta = (type: string, contentIndex: number, d: string) => ({
    type: 'message_update',
    assistantMessageEvent: { type, contentIndex, delta: d }
  })
  proc.emit(assistantStart)
  proc.emit(delta('thinking_delta', 0, 'A'))
  proc.emit(delta('text_delta', 1, 'B'))
  proc.emit(delta('thinking_delta', 0, ' late'))
  proc.emit(delta('thinking_delta', 2, 'C'))
  proc.emit(delta('text_delta', 3, 'D'))
  await afterDeltaWindow()

  assert.deepEqual(chunkBlocks(conn), ['thought:A late', 'text:B', 'thought:C', 'text:D'])
})

test('PiAcpSession: unrelated events and earlier messages do not end the hold for a new message', async t => {
  withThinkHoldMs(t, '10000')
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  newSession(conn, proc)

  const delta = (type: string, contentIndex: number, d: string) => ({
    type: 'message_update',
    assistantMessageEvent: { type, contentIndex, delta: d }
  })
  proc.emit(assistantStart)
  proc.emit(delta('thinking_delta', 0, 'a'))
  proc.emit(delta('text_delta', 1, 'one'))
  proc.emit(assistantEnd)
  proc.emit(assistantStart)
  proc.emit({ type: 'session_info_changed', name: 'Title' })
  proc.emit(delta('thinking_delta', 2, 'b'))
  proc.emit(delta('text_delta', 3, 'two'))
  proc.emit(delta('thinking_delta', 2, ' late'))
  proc.emit(assistantEnd)
  await new Promise(r => setTimeout(r, 0))

  assert.deepEqual(chunkBlocks(conn), ['thought:a', 'text:one', 'thought:b late', 'text:two'])
})

test('PiAcpSession: late reasoning cannot hold the answer for more than a few hold periods', async t => {
  withThinkHoldMs(t, '10')
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  newSession(conn, proc)

  proc.emit(assistantStart)
  proc.emit(thinking('a'))
  proc.emit(text('answer'))
  for (let i = 0; i < 20; i++) {
    await new Promise(r => setTimeout(r, 5))
    proc.emit(thinking('.'))
  }

  assert.ok(chunkBlocks(conn).some(b => b === 'text:answer'))
})

test('PiAcpSession: releases held answer text when the turn settles', async t => {
  withThinkHoldMs(t, '10000')
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  const session = newSession(conn, proc)

  const turn = session.prompt('hello')
  proc.emit({ type: 'agent_start' })
  proc.emit(assistantStart)
  proc.emit(thinking('think'))
  proc.emit(text('There are '))
  await afterDeltaWindow()
  assert.deepEqual(chunkBlocks(conn), ['thought:think'])
  proc.emit({ type: 'agent_settled' })

  assert.equal(await turn, 'end_turn')
  assert.deepEqual(chunkBlocks(conn), ['thought:think', 'text:There are '])
})

test('PiAcpSession: PI_ACP_THINK_HOLD_MS=0 streams answer text without holding', async t => {
  withThinkHoldMs(t, '0')
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  newSession(conn, proc)

  proc.emit(thinking('think'))
  proc.emit(text('now'))
  await afterDeltaWindow()

  assert.deepEqual(chunkBlocks(conn), ['thought:think', 'text:now'])
})

test('PiAcpSession: emits tool_call + tool_call_update + completes', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()

  new PiAcpSession({
    sessionId: 's1',
    cwd: process.cwd(),
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn)
  })

  proc.emit({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'bash', args: { command: 'ls' } })
  proc.emit({
    type: 'tool_execution_update',
    toolCallId: 't1',
    partialResult: { content: [{ type: 'text', text: 'running' }] }
  })
  proc.emit({
    type: 'tool_execution_end',
    toolCallId: 't1',
    isError: false,
    result: { content: [{ type: 'text', text: 'done' }] }
  })

  await new Promise(r => setTimeout(r, 0))

  assert.equal(conn.updates.length, 3)

  assert.equal(conn.updates[0]!.update.sessionUpdate, 'tool_call')
  assert.equal((conn.updates[0]!.update as any).toolCallId, 't1')
  assert.equal((conn.updates[0]!.update as any).title, 'ls')
  assert.equal((conn.updates[0]!.update as any).kind, 'execute')
  assert.equal((conn.updates[0]!.update as any).status, 'in_progress')
  assert.equal((conn.updates[0]!.update as any).locations, undefined)
  assert.deepEqual((conn.updates[0]!.update as any).content, [{ type: 'terminal', terminalId: 't1' }])
  assert.deepEqual((conn.updates[0]!.update as any)._meta, {
    terminal_info: { terminal_id: 't1', cwd: process.cwd() }
  })
  assert.equal((conn.updates[0]!.update as any).rawInput, undefined)

  assert.equal(conn.updates[1]!.update.sessionUpdate, 'tool_call_update')
  assert.equal((conn.updates[1]!.update as any).toolCallId, 't1')
  assert.equal((conn.updates[1]!.update as any).status, 'in_progress')
  assert.equal((conn.updates[1]!.update as any).content, undefined)
  assert.deepEqual((conn.updates[1]!.update as any)._meta, {
    terminal_output: { terminal_id: 't1', data: 'running' }
  })
  assert.equal((conn.updates[1]!.update as any).rawOutput, undefined)

  assert.equal(conn.updates[2]!.update.sessionUpdate, 'tool_call_update')
  assert.equal((conn.updates[2]!.update as any).toolCallId, 't1')
  assert.equal((conn.updates[2]!.update as any).status, 'completed')
  assert.equal((conn.updates[2]!.update as any).content, undefined)
  assert.deepEqual((conn.updates[2]!.update as any)._meta, {
    terminal_output: { terminal_id: 't1', data: 'done' },
    terminal_exit: { terminal_id: 't1', exit_code: 0, signal: null }
  })
  assert.equal((conn.updates[2]!.update as any).rawOutput, undefined)
})

function newSession(conn: FakeAgentSideConnection, proc: FakePiRpcProcess): PiAcpSession {
  return new PiAcpSession({
    sessionId: 's1',
    cwd: process.cwd(),
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn)
  })
}

const tick = () => new Promise(r => setTimeout(r, 0))

test('PiAcpSession: a tool without partial output is in_progress from start to end', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  newSession(conn, proc)

  proc.emit({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'write', args: { path: 'a.txt' } })
  proc.emit({
    type: 'tool_execution_end',
    toolCallId: 't1',
    isError: false,
    result: { content: [{ type: 'text', text: 'ok' }] }
  })
  await tick()

  assert.deepEqual(
    conn.updates.map(u => (u.update as any).status),
    ['in_progress', 'completed']
  )
})

test('PiAcpSession: a started tool is pending while a gate dialog is open and resumes on approval', async () => {
  const conn = new FakeAgentSideConnection()
  conn.nextPermissionResponse = { outcome: { outcome: 'selected', optionId: 'choice-0' } }
  const proc = new FakePiRpcProcess()
  newSession(conn, proc)

  proc.emit({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'bash', args: { command: 'sleep 60' } })
  proc.emit({
    type: 'extension_ui_request',
    id: 'ui-1',
    method: 'select',
    title: 'Allow bash?',
    options: ['Allow', 'Deny']
  })
  await tick()

  const t1 = conn.updates.filter(u => (u.update as any).toolCallId === 't1').map(u => (u.update as any).status)
  assert.deepEqual(t1, ['in_progress', 'pending', 'in_progress'])
  assert.deepEqual(proc.extensionUiResponses, [{ id: 'ui-1', value: 'Allow' }])
})

test('PiAcpSession: a tool declined at a gate dialog never returns to in_progress', async () => {
  const conn = new FakeAgentSideConnection()
  conn.nextPermissionResponse = { outcome: { outcome: 'selected', optionId: 'no' } }
  const proc = new FakePiRpcProcess()
  newSession(conn, proc)

  proc.emit({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'write', args: { path: 'a.txt' } })
  proc.emit({ type: 'extension_ui_request', id: 'ui-1', method: 'confirm', title: 'Allow write?', message: 'a.txt' })
  await tick()
  proc.emit({
    type: 'tool_execution_end',
    toolCallId: 't1',
    isError: true,
    result: { content: [{ type: 'text', text: 'denied by host' }] }
  })
  await tick()

  const t1 = conn.updates.filter(u => (u.update as any).toolCallId === 't1').map(u => (u.update as any).status)
  assert.deepEqual(t1, ['in_progress', 'pending', 'failed'])
})

test('PiAcpSession: a tool already producing output is not held by a dialog', async () => {
  const conn = new FakeAgentSideConnection()
  conn.nextPermissionResponse = { outcome: { outcome: 'selected', optionId: 'yes' } }
  const proc = new FakePiRpcProcess()
  newSession(conn, proc)

  proc.emit({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'read', args: { path: 'a.txt' } })
  proc.emit({
    type: 'tool_execution_update',
    toolCallId: 't1',
    partialResult: { content: [{ type: 'text', text: 'reading' }] }
  })
  proc.emit({ type: 'extension_ui_request', id: 'ui-1', method: 'confirm', title: 'Continue?', message: '' })
  await tick()

  const t1 = conn.updates.filter(u => (u.update as any).toolCallId === 't1').map(u => (u.update as any).status)
  assert.deepEqual(t1, ['in_progress', 'in_progress'])
})

for (const [label, kind] of [
  ['No', 'reject_once'],
  ['Deny', 'reject_once'],
  ['Cancel', 'reject_once'],
  ['Not now', 'reject_once'],
  ["Don't allow", 'reject_once'],
  ['Don\u2019t allow', 'reject_once'],
  ['Never allow', 'reject_once'],
  ['Yes', 'allow_once'],
  ["Don't ask again", 'allow_once'],
  ['Never ask again', 'allow_once'],
  ['Skip tests and deploy', 'allow_once'],
  ['Stop asking, allow all', 'allow_once'],
  ['None of these, use defaults', 'allow_once']
] as const) {
  test(`PiAcpSession: select option ${JSON.stringify(label)} is typed ${kind}`, async () => {
    const conn = new FakeAgentSideConnection()
    conn.nextPermissionResponse = { outcome: { outcome: 'cancelled' } }
    const proc = new FakePiRpcProcess()
    newSession(conn, proc)

    proc.emit({ type: 'extension_ui_request', id: 'ui-1', method: 'select', title: 'Pick', options: [label] })
    await tick()

    assert.equal((conn.permissionRequests[0] as any).options[0].kind, kind)
  })
}

test('PiAcpSession: a declining select option is typed reject_once', async () => {
  const conn = new FakeAgentSideConnection()
  conn.nextPermissionResponse = { outcome: { outcome: 'selected', optionId: 'choice-1' } }
  const proc = new FakePiRpcProcess()

  new PiAcpSession({
    sessionId: 's1',
    cwd: process.cwd(),
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn)
  })

  proc.emit({
    type: 'extension_ui_request',
    id: 'ui-1',
    method: 'select',
    title: 'Allow write?',
    options: ['Allow once', 'Reject once']
  })

  await new Promise(r => setTimeout(r, 0))

  // A host that routes on the ACP `kind` field must not read this rejection as an approval.
  assert.deepEqual((conn.permissionRequests[0] as any).options, [
    { optionId: 'choice-0', name: 'Allow once', kind: 'allow_once' },
    { optionId: 'choice-1', name: 'Reject once', kind: 'reject_once' }
  ])
  assert.deepEqual(proc.extensionUiResponses, [{ id: 'ui-1', value: 'Reject once' }])
})

test('PiAcpSession: emits tool locations from pi path args', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()

  new PiAcpSession({
    sessionId: 's1',
    cwd: process.cwd(),
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn)
  })

  proc.emit({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'read', args: { path: 'src/acp/session.ts' } })

  await new Promise(r => setTimeout(r, 0))

  assert.equal(conn.updates.length, 1)
  assert.equal(conn.updates[0]!.update.sessionUpdate, 'tool_call')
  assert.deepEqual((conn.updates[0]!.update as any).locations, [{ path: resolve(process.cwd(), 'src/acp/session.ts') }])
})

for (const { name, toolName, offset, line } of [
  { name: 'read offset 40', toolName: 'read', offset: 40, line: 40 },
  { name: 'read offset 1', toolName: 'read', offset: 1, line: 1 },
  { name: 'missing read offset', toolName: 'read', offset: undefined, line: undefined },
  { name: 'null read offset', toolName: 'read', offset: null, line: undefined },
  ...[0, -1, 1.5, '40', NaN, Infinity, Number.MAX_SAFE_INTEGER + 1].map(offset => ({
    name: `invalid read offset ${offset}`,
    toolName: 'read',
    offset,
    line: undefined
  })),
  { name: 'non-read offset', toolName: 'bash', offset: 40, line: undefined }
]) {
  test(`PiAcpSession: preserves locations through streaming and execution for ${name}`, async () => {
    const conn = new FakeAgentSideConnection()
    const proc = new FakePiRpcProcess()
    const cwd = process.cwd()
    const args = { path: 'README.org', limit: 5, offset }

    new PiAcpSession({
      sessionId: 's1',
      cwd,
      mcpServers: [],
      // SAFETY: The fake implements the process methods exercised by these tool events.
      proc: proc as any,
      conn: asAgentConn(conn)
    })

    for (const type of ['toolcall_start', 'toolcall_delta', 'toolcall_end']) {
      proc.emit({
        type: 'message_update',
        assistantMessageEvent: { type, toolCall: { id: 't1', name: toolName, arguments: args } }
      })
    }
    proc.emit({ type: 'tool_execution_start', toolCallId: 't1', toolName, args })

    await new Promise(r => setTimeout(r, 0))

    assert.equal(conn.updates.length, 4)
    for (const [index, { update }] of conn.updates.entries()) {
      assert.equal(update.sessionUpdate, index === 0 ? 'tool_call' : 'tool_call_update')
      if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') {
        assert.fail('Expected a tool call update')
      }
      // Locations are sent once the arguments are complete: from toolcall_end on.
      const expected =
        line === undefined ? [{ path: join(cwd, 'README.org') }] : [{ path: join(cwd, 'README.org'), line }]
      assert.deepEqual(update.locations, index < 2 ? undefined : expected)
    }
  })
}

test('PiAcpSession: handles extension select via ACP permission request', async () => {
  const conn = new FakeAgentSideConnection()
  conn.nextPermissionResponse = { outcome: { outcome: 'selected', optionId: 'choice-1' } }
  const proc = new FakePiRpcProcess()

  new PiAcpSession({
    sessionId: 's1',
    cwd: process.cwd(),
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn)
  })

  proc.emit({
    type: 'extension_ui_request',
    id: 'ui-1',
    method: 'select',
    title: 'Pick one',
    options: ['Alpha', 'Beta']
  })

  await new Promise(r => setTimeout(r, 0))

  assert.equal(conn.permissionRequests.length, 1)
  assert.deepEqual(conn.permissionRequests[0], {
    sessionId: 's1',
    toolCall: {
      toolCallId: 'pi-ui-ui-1',
      title: 'Pick one',
      kind: 'other',
      status: 'pending',
      rawInput: { method: 'select', title: 'Pick one', options: ['Alpha', 'Beta'] }
    },
    options: [
      { optionId: 'choice-0', name: 'Alpha', kind: 'allow_once' },
      { optionId: 'choice-1', name: 'Beta', kind: 'allow_once' }
    ]
  })
  assert.deepEqual(proc.extensionUiResponses, [{ id: 'ui-1', value: 'Beta' }])
})

test('PiAcpSession: handles extension confirm via ACP permission request', async () => {
  const conn = new FakeAgentSideConnection()
  conn.nextPermissionResponse = { outcome: { outcome: 'selected', optionId: 'no' } }
  const proc = new FakePiRpcProcess()

  new PiAcpSession({
    sessionId: 's1',
    cwd: process.cwd(),
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn)
  })

  proc.emit({
    type: 'extension_ui_request',
    id: 'ui-2',
    method: 'confirm',
    title: 'Clear session?',
    message: 'All messages will be lost.'
  })

  await new Promise(r => setTimeout(r, 0))

  assert.equal(conn.permissionRequests.length, 1)
  assert.deepEqual((conn.permissionRequests[0] as any).options, [
    { optionId: 'yes', name: 'Yes', kind: 'allow_once' },
    { optionId: 'no', name: 'No', kind: 'reject_once' }
  ])
  assert.deepEqual(proc.extensionUiResponses, [{ id: 'ui-2', confirmed: false }])
})

test('PiAcpSession: sends cancelled response when ACP confirm is cancelled', async () => {
  const conn = new FakeAgentSideConnection()
  conn.nextPermissionResponse = { outcome: { outcome: 'cancelled' } }
  const proc = new FakePiRpcProcess()

  new PiAcpSession({
    sessionId: 's1',
    cwd: process.cwd(),
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn)
  })

  proc.emit({ type: 'extension_ui_request', id: 'ui-5', method: 'confirm', title: 'Continue?' })

  await new Promise(r => setTimeout(r, 0))

  assert.deepEqual(proc.extensionUiResponses, [{ id: 'ui-5', cancelled: true }])
})

test('PiAcpSession: cancels unsupported input and editor extension UI requests with visible fallback', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()

  new PiAcpSession({
    sessionId: 's1',
    cwd: process.cwd(),
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn)
  })

  proc.emit({ type: 'extension_ui_request', id: 'ui-3', method: 'input', title: 'Enter name' })
  proc.emit({ type: 'extension_ui_request', id: 'ui-4', method: 'editor', title: 'Edit text' })

  await new Promise(r => setTimeout(r, 0))

  assert.deepEqual(proc.extensionUiResponses, [
    { id: 'ui-3', cancelled: true },
    { id: 'ui-4', cancelled: true }
  ])
  assert.equal(conn.updates.length, 2)
  assert.match((conn.updates[0]!.update as any).content.text, /input UI request is not supported/)
  assert.match((conn.updates[1]!.update as any).content.text, /editor UI request is not supported/)
})

test('PiAcpSession: emits agent_message_chunk for auto_retry_start with attempt/maxAttempts and rounded delay', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()

  new PiAcpSession({
    sessionId: 's1',
    cwd: process.cwd(),
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn)
  })

  proc.emit({ type: 'auto_retry_start', attempt: 2, maxAttempts: 5, delayMs: 2400 })

  await new Promise(r => setTimeout(r, 0))

  assert.equal(conn.updates.length, 1)
  assert.deepEqual(conn.updates[0]!.update, {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: 'Retrying (attempt 2/5, waiting 2s)...' }
  })
})

test('PiAcpSession: formats a positive sub-second auto_retry_start delay as waiting 1s', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()

  new PiAcpSession({
    sessionId: 's1',
    cwd: process.cwd(),
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn)
  })

  proc.emit({ type: 'auto_retry_start', attempt: 1, maxAttempts: 3, delayMs: 1 })

  await new Promise(r => setTimeout(r, 0))

  assert.equal(conn.updates.length, 1)
  assert.deepEqual(conn.updates[0]!.update, {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: 'Retrying (attempt 1/3, waiting 1s)...' }
  })
})

test('PiAcpSession: falls back to a generic retry message when auto_retry_start fields are missing or malformed', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()

  new PiAcpSession({
    sessionId: 's1',
    cwd: process.cwd(),
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn)
  })

  proc.emit({ type: 'auto_retry_start', attempt: 'oops', maxAttempts: null, delayMs: 'bad' } as any)

  await new Promise(r => setTimeout(r, 0))

  assert.equal(conn.updates.length, 1)
  assert.deepEqual(conn.updates[0]!.update, {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: 'Retrying...' }
  })
})

test('PiAcpSession: reports the reason for each retry, including retries with malformed timing', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()

  new PiAcpSession({
    sessionId: 's1',
    cwd: process.cwd(),
    mcpServers: [],
    proc: proc as unknown as PiRpcProcess,
    conn: asAgentConn(conn)
  })

  proc.emit({
    type: 'auto_retry_start',
    attempt: 1,
    maxAttempts: 4,
    delayMs: 1500,
    errorMessage: '  provider overloaded: 529  '
  })
  proc.emit({ type: 'auto_retry_start', attempt: 2, maxAttempts: 4, delayMs: 3000, errorMessage: 'Connection reset' })
  proc.emit({ type: 'auto_retry_start', attempt: 'oops', errorMessage: 'Still unavailable' })
  for (const errorMessage of [undefined, '', '  ', 123, null]) {
    proc.emit({ type: 'auto_retry_start', attempt: 3, maxAttempts: 4, delayMs: 1000, errorMessage })
  }

  await new Promise(r => setTimeout(r, 0))

  assert.deepEqual(
    conn.updates.map(({ update }) => update),
    [
      'Retrying (attempt 1/4, waiting 2s)... provider overloaded: 529',
      'Retrying (attempt 2/4, waiting 3s)... Connection reset',
      'Retrying... Still unavailable',
      ...Array<string>(5).fill('Retrying (attempt 3/4, waiting 1s)...')
    ].map(text => ({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }))
  )
})

test('PiAcpSession: emits agent_message_chunk for auto_retry_end', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()

  new PiAcpSession({
    sessionId: 's1',
    cwd: process.cwd(),
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn)
  })

  proc.emit({ type: 'auto_retry_end', success: true })

  await new Promise(r => setTimeout(r, 0))

  assert.equal(conn.updates.length, 1)
  assert.deepEqual(conn.updates[0]!.update, {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: 'Retry finished, resuming.' }
  })
})

test('PiAcpSession: emits agent_message_chunk for auto_compaction_start', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()

  new PiAcpSession({
    sessionId: 's1',
    cwd: process.cwd(),
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn)
  })

  proc.emit({ type: 'auto_compaction_start' } as any)

  await new Promise(r => setTimeout(r, 0))

  assert.equal(conn.updates.length, 1)
  assert.deepEqual(conn.updates[0]!.update, {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: 'Context nearing limit, running automatic compaction...' }
  })
})

test('PiAcpSession: emits agent_message_chunk for auto_compaction_end', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()

  new PiAcpSession({
    sessionId: 's1',
    cwd: process.cwd(),
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn)
  })

  proc.emit({ type: 'auto_compaction_end', result: { summary: 'Summarized context' }, aborted: false })

  await new Promise(r => setTimeout(r, 0))

  assert.equal(conn.updates.length, 1)
  assert.deepEqual(conn.updates[0]!.update, {
    sessionUpdate: 'agent_message_chunk',
    content: {
      type: 'text',
      text: 'Automatic compaction finished; context was summarized to continue the session.'
    }
  })
})

test('PiAcpSession: preserves ordering when auto_retry_start is interleaved with text_delta events', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()

  new PiAcpSession({
    sessionId: 's1',
    cwd: process.cwd(),
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn)
  })

  proc.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'before ' } })
  proc.emit({ type: 'auto_retry_start', attempt: 1, maxAttempts: 2, delayMs: 2000 } as any)
  proc.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'after' } })

  await afterDeltaWindow()

  assert.deepEqual(
    conn.updates.map(u => u.update),
    [
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'before ' } },
      {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Retrying (attempt 1/2, waiting 2s)...' }
      },
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'after' } }
    ]
  )
})

test('PiAcpSession: waits for streamed tool paths to complete before emitting locations', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()

  new PiAcpSession({
    sessionId: 's1',
    cwd: process.cwd(),
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn)
  })

  const emitToolCall = (type: 'toolcall_start' | 'toolcall_delta', path: string) => {
    proc.emit({
      type: 'message_update',
      assistantMessageEvent: {
        type,
        partial: {
          content: [{ type: 'toolCall', id: 't1', name: 'write', arguments: { path } }]
        },
        contentIndex: 0
      }
    })
  }

  emitToolCall('toolcall_start', '/')
  emitToolCall('toolcall_delta', '/tmp')
  emitToolCall('toolcall_delta', '/tmp/test.txt')
  proc.emit({
    type: 'message_update',
    assistantMessageEvent: {
      type: 'toolcall_end',
      toolCall: {
        id: 't1',
        name: 'write',
        arguments: { path: '/tmp/test.txt', content: 'hello' }
      }
    }
  })

  await new Promise(r => setTimeout(r, 0))

  assert.equal(conn.updates.length, 4)
  assert.equal(conn.updates[0]!.update.sessionUpdate, 'tool_call')
  for (const update of conn.updates.slice(0, -1)) {
    assert.equal((update.update as any).locations, undefined)
  }
  assert.equal(conn.updates[3]!.update.sessionUpdate, 'tool_call_update')
  assert.deepEqual((conn.updates[3]!.update as any).locations, [{ path: '/tmp/test.txt' }])
})

test('PiAcpSession: surfaces a streamed tool call from the slim toolcall_start of pi >= 0.84', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()

  new PiAcpSession({
    sessionId: 's1',
    cwd: process.cwd(),
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn)
  })

  for (const assistantMessageEvent of [
    { type: 'toolcall_start', contentIndex: 0, id: 't1', toolName: 'write' },
    { type: 'toolcall_delta', contentIndex: 0, delta: '{"path":"/tm' },
    {
      type: 'toolcall_end',
      contentIndex: 0,
      toolCall: { type: 'toolCall', id: 't1', name: 'write', arguments: { path: '/tmp/test.txt', content: 'hi' } }
    }
  ]) {
    proc.emit({ type: 'message_update', assistantMessageEvent })
  }

  await new Promise(r => setTimeout(r, 0))

  assert.equal(conn.updates.length, 2)
  assert.deepEqual(conn.updates[0]!.update, {
    sessionUpdate: 'tool_call',
    toolCallId: 't1',
    title: 'write',
    kind: 'edit',
    status: 'pending',
    locations: undefined,
    rawInput: undefined
  })
  assert.equal(conn.updates[1]!.update.sessionUpdate, 'tool_call_update')
  assert.deepEqual((conn.updates[1]!.update as any).locations, [{ path: '/tmp/test.txt' }])
  assert.deepEqual((conn.updates[1]!.update as any).rawInput, { path: '/tmp/test.txt', content: 'hi' })
})

test('PiAcpSession: emits edit tool line when oldText matches uniquely', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  const cwd = mkdtempSync(join(tmpdir(), 'pi-acp-lines-'))
  const filePath = join(cwd, 'a.txt')

  mkdirSync(cwd, { recursive: true })
  writeFileSync(filePath, 'one\ntwo\nneedle\nthree\n', 'utf8')

  new PiAcpSession({
    sessionId: 's1',
    cwd,
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn)
  })

  proc.emit({
    type: 'tool_execution_start',
    toolCallId: 't1',
    toolName: 'edit',
    args: { path: 'a.txt', oldText: 'needle' }
  })

  await new Promise(r => setTimeout(r, 0))

  assert.equal(conn.updates.length, 1)
  assert.equal(conn.updates[0]!.update.sessionUpdate, 'tool_call')
  assert.deepEqual((conn.updates[0]!.update as any).locations, [{ path: filePath, line: 3 }])
})

test('PiAcpSession: emits edit tool line from edits array when oldText matches uniquely', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  const cwd = mkdtempSync(join(tmpdir(), 'pi-acp-lines-edits-'))
  const filePath = join(cwd, 'a.txt')

  mkdirSync(cwd, { recursive: true })
  writeFileSync(filePath, 'one\ntwo\nneedle\nthree\n', 'utf8')

  new PiAcpSession({
    sessionId: 's1',
    cwd,
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn)
  })

  proc.emit({
    type: 'tool_execution_start',
    toolCallId: 't1',
    toolName: 'edit',
    args: { path: 'a.txt', edits: [{ oldText: 'needle', newText: 'replacement' }] }
  })

  await new Promise(r => setTimeout(r, 0))

  assert.equal(conn.updates.length, 1)
  assert.equal(conn.updates[0]!.update.sessionUpdate, 'tool_call')
  assert.deepEqual((conn.updates[0]!.update as any).locations, [{ path: filePath, line: 3 }])
})

test('PiAcpSession: emits edit tool line from stringified edits array', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  const cwd = mkdtempSync(join(tmpdir(), 'pi-acp-lines-edits-string-'))
  const filePath = join(cwd, 'a.txt')

  mkdirSync(cwd, { recursive: true })
  writeFileSync(filePath, 'one\ntwo\nneedle\nthree\n', 'utf8')

  new PiAcpSession({
    sessionId: 's1',
    cwd,
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn)
  })

  proc.emit({
    type: 'tool_execution_start',
    toolCallId: 't1',
    toolName: 'edit',
    args: { path: 'a.txt', edits: JSON.stringify([{ oldText: 'needle', newText: 'replacement' }]) }
  })

  await new Promise(r => setTimeout(r, 0))

  assert.equal(conn.updates.length, 1)
  assert.equal(conn.updates[0]!.update.sessionUpdate, 'tool_call')
  assert.deepEqual((conn.updates[0]!.update as any).locations, [{ path: filePath, line: 3 }])
})

test('PiAcpSession: omits edit tool line when oldText matches multiple times', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  const cwd = mkdtempSync(join(tmpdir(), 'pi-acp-lines-dup-'))
  const filePath = join(cwd, 'a.txt')

  mkdirSync(cwd, { recursive: true })
  writeFileSync(filePath, 'one\nneedle\ntwo\nneedle\n', 'utf8')

  new PiAcpSession({
    sessionId: 's1',
    cwd,
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn)
  })

  proc.emit({
    type: 'tool_execution_start',
    toolCallId: 't2',
    toolName: 'edit',
    args: { path: 'a.txt', oldText: 'needle' }
  })

  await new Promise(r => setTimeout(r, 0))

  assert.equal(conn.updates.length, 1)
  assert.equal(conn.updates[0]!.update.sessionUpdate, 'tool_call')
  assert.deepEqual((conn.updates[0]!.update as any).locations, [{ path: filePath }])
})

test('PiAcpSession: prompt stays open through retry runs until agent_settled', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()

  const session = new PiAcpSession({
    sessionId: 's1',
    cwd: process.cwd(),
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn)
  })

  let resolved = false
  const p = session.prompt('hello').then(reason => {
    resolved = true
    return reason
  })

  proc.emit({ type: 'agent_start' })
  proc.emit({ type: 'auto_retry_start', attempt: 1, maxAttempts: 3, delayMs: 2000 })
  proc.emit({ type: 'agent_end', willRetry: true })
  await new Promise(r => setTimeout(r, 0))
  assert.equal(resolved, false)

  proc.emit({ type: 'agent_start' })
  proc.emit({ type: 'turn_end' })
  proc.emit({ type: 'agent_end', willRetry: false })
  await new Promise(r => setTimeout(r, 0))
  assert.equal(resolved, false)

  proc.emit({ type: 'agent_settled' })
  const reason = await p
  assert.equal(reason, 'end_turn')
})

test('PiAcpSession: does not re-emit startup info on first prompt after it was already sent', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()

  const session = new PiAcpSession({
    sessionId: 's1',
    cwd: process.cwd(),
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn)
  })

  const notice = 'New version available: v0.74.0 (installed v0.73.1).'

  session.setStartupInfo(notice)
  session.sendStartupInfoIfPending()
  await new Promise(r => setTimeout(r, 0))

  const p = session.prompt('hello')
  await new Promise(r => setTimeout(r, 0))

  assert.equal(proc.prompts.length, 1)
  assert.equal(proc.prompts[0]!.message, 'hello')
  const startupUpdates = conn.updates.filter(
    entry =>
      entry.update.sessionUpdate === 'agent_message_chunk' &&
      (entry.update as any).content?.type === 'text' &&
      (entry.update as any).content?.text === notice
  )
  assert.equal(startupUpdates.length, 1)

  proc.emit({ type: 'agent_start' })
  proc.emit({ type: 'turn_end' })
  proc.emit({ type: 'agent_end' })
  proc.emit({ type: 'agent_settled' })

  const reason = await p
  assert.equal(reason, 'end_turn')
})

test('PiAcpSession: cancel flips stopReason to cancelled', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()

  const session = new PiAcpSession({
    sessionId: 's1',
    cwd: process.cwd(),
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn)
  })

  const p = session.prompt('hello')
  await session.cancel()
  proc.emit({ type: 'agent_start' })
  proc.emit({ type: 'turn_end' })
  proc.emit({ type: 'agent_end' })
  proc.emit({ type: 'agent_settled' })
  const reason = await p

  assert.equal(proc.abortCount, 1)
  assert.equal(reason, 'cancelled')
})

test('PiAcpSession: queues concurrent prompt and starts it after agent_settled', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()

  const session = new PiAcpSession({
    sessionId: 's1',
    cwd: process.cwd(),
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn)
  })

  const first = session.prompt('one')
  const second = session.prompt('two')

  assert.equal(proc.prompts.length, 1)
  assert.equal(proc.prompts[0]!.message, 'one')

  proc.emit({ type: 'agent_start' })
  proc.emit({ type: 'turn_end' })
  proc.emit({ type: 'agent_end' })
  proc.emit({ type: 'agent_settled' })

  const r1 = await first
  assert.equal(r1, 'end_turn')

  assert.equal(proc.prompts.length, 2)
  assert.equal(proc.prompts[1]!.message, 'two')

  proc.emit({ type: 'agent_start' })
  proc.emit({ type: 'turn_end' })
  proc.emit({ type: 'agent_end' })
  proc.emit({ type: 'agent_settled' })

  const r2 = await second
  assert.equal(r2, 'end_turn')
})

test('PiAcpSession: cancel clears queued prompts', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()

  const session = new PiAcpSession({
    sessionId: 's1',
    cwd: process.cwd(),
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn)
  })

  const first = session.prompt('one')
  const second = session.prompt('two')

  assert.equal(proc.prompts.length, 1)

  await session.cancel()
  proc.emit({ type: 'agent_start' })
  proc.emit({ type: 'turn_end' })
  proc.emit({ type: 'agent_end' })
  proc.emit({ type: 'agent_settled' })

  const r1 = await first
  const r2 = await second

  assert.equal(r1, 'cancelled')
  assert.equal(r2, 'cancelled')
})

test('PiAcpSession: tags extension notify chunks with severity in _meta', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()

  new PiAcpSession({
    sessionId: 's1',
    cwd: process.cwd(),
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn)
  })

  proc.emit({
    type: 'extension_ui_request',
    id: 'n1',
    method: 'notify',
    message: 'MCP: connection failed',
    notifyType: 'error'
  })

  await new Promise(r => setTimeout(r, 0))

  assert.equal(conn.updates.length, 1)
  assert.deepEqual(conn.updates[0]!.update, {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: 'MCP: connection failed' },
    _meta: { piAcp: { notify: { level: 'error' } } }
  })
  assert.deepEqual(proc.extensionUiResponses[0], { id: 'n1', cancelled: true })
})

test('PiAcpSession: defaults notify severity to info when notifyType is absent', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()

  new PiAcpSession({
    sessionId: 's1',
    cwd: process.cwd(),
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn)
  })

  proc.emit({
    type: 'extension_ui_request',
    id: 'n2',
    method: 'notify',
    message: 'heads up'
  })

  await new Promise(r => setTimeout(r, 0))

  assert.equal(conn.updates.length, 1)
  assert.deepEqual((conn.updates[0]!.update as any)._meta, {
    piAcp: { notify: { level: 'info' } }
  })
})

test('PiAcpSession: emits usage_update from contextUsage before resolving prompt on agent_settled', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  proc.sessionStats = {
    tokens: { total: 999_999 },
    contextUsage: { tokens: 12_345, contextWindow: 200_000 }
  }

  const session = new PiAcpSession({
    sessionId: 's1',
    cwd: process.cwd(),
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn)
  })

  // Block delivery of usage_update to prove the prompt only resolves once it landed.
  let usageDeliveryStarted: () => void
  const deliveryStarted = new Promise<void>(resolve => {
    usageDeliveryStarted = resolve
  })
  let releaseDelivery: () => void
  const deliveryBlocked = new Promise<void>(resolve => {
    releaseDelivery = resolve
  })

  const originalSessionUpdate = conn.sessionUpdate.bind(conn)
  conn.sessionUpdate = async msg => {
    if (msg.update.sessionUpdate === 'usage_update') {
      usageDeliveryStarted()
      await deliveryBlocked
    }
    await originalSessionUpdate(msg)
  }

  let resolved = false
  const p = session.prompt('hello').then(reason => {
    resolved = true
    return reason
  })
  proc.emit({ type: 'agent_start' })
  proc.emit({ type: 'agent_end' })
  proc.emit({ type: 'agent_settled' })

  await deliveryStarted
  assert.equal(resolved, false)
  releaseDelivery!()

  assert.equal(await p, 'end_turn')
  assert.equal(proc.getSessionStatsCount, 1)
  assert.deepEqual(
    conn.updates.filter(u => u.update.sessionUpdate === 'usage_update').map(u => u.update),
    [{ sessionUpdate: 'usage_update', used: 12_345, size: 200_000 }]
  )
})

test('PiAcpSession: skips usage_update when contextUsage tokens are null', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  proc.sessionStats = {
    tokens: { total: 4_000 },
    contextUsage: { tokens: null, contextWindow: 200_000 }
  }

  const session = new PiAcpSession({
    sessionId: 's1',
    cwd: process.cwd(),
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn)
  })

  const p = session.prompt('hello')
  proc.emit({ type: 'agent_settled' })

  assert.equal(await p, 'end_turn')
  assert.equal(
    conn.updates.some(u => u.update.sessionUpdate === 'usage_update'),
    false
  )
})

test('PiAcpSession: skips usage_update for invalid contextUsage values', async () => {
  const invalid = [
    { name: 'missing contextUsage', contextUsage: undefined },
    { name: 'negative tokens', contextUsage: { tokens: -1, contextWindow: 100 } },
    { name: 'fractional tokens', contextUsage: { tokens: 1.5, contextWindow: 100 } },
    { name: 'NaN tokens', contextUsage: { tokens: Number.NaN, contextWindow: 100 } },
    { name: 'zero contextWindow', contextUsage: { tokens: 10, contextWindow: 0 } },
    { name: 'negative contextWindow', contextUsage: { tokens: 10, contextWindow: -1 } },
    { name: 'fractional contextWindow', contextUsage: { tokens: 10, contextWindow: 100.5 } },
    { name: 'null contextWindow', contextUsage: { tokens: 10, contextWindow: null } },
    { name: 'infinite contextWindow', contextUsage: { tokens: 10, contextWindow: Number.POSITIVE_INFINITY } }
  ]

  for (const { name, contextUsage } of invalid) {
    const conn = new FakeAgentSideConnection()
    const proc = new FakePiRpcProcess()
    proc.sessionStats = { contextUsage } as any

    const session = new PiAcpSession({
      sessionId: 's1',
      cwd: process.cwd(),
      mcpServers: [],
      proc: proc as any,
      conn: asAgentConn(conn)
    })

    const p = session.prompt('hello')
    proc.emit({ type: 'agent_settled' })

    assert.equal(await p, 'end_turn', name)
    assert.equal(
      conn.updates.some(u => u.update.sessionUpdate === 'usage_update'),
      false,
      name
    )
  }
})

test('PiAcpSession: get_session_stats rejection does not break the prompt', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  proc.sessionStatsError = new Error('pi get_session_stats failed: unsupported')

  const session = new PiAcpSession({
    sessionId: 's1',
    cwd: process.cwd(),
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn)
  })

  const p = session.prompt('hello')
  proc.emit({ type: 'agent_settled' })

  assert.equal(await p, 'end_turn')
  assert.equal(proc.getSessionStatsCount, 1)
  assert.equal(
    conn.updates.some(u => u.update.sessionUpdate === 'usage_update'),
    false
  )
})

test('PiAcpSession: get_session_stats timeout does not block the prompt', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  // The timeout lives in PiRpcProcess.request (see test/unit/pi-rpc-request-timeout.test.ts);
  // from the session's point of view it surfaces as a rejection.
  proc.sessionStatsError = new Error('pi get_session_stats timed out after 1000ms')

  const session = new PiAcpSession({
    sessionId: 's1',
    cwd: process.cwd(),
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn)
  })

  const p = session.prompt('hello')
  proc.emit({ type: 'agent_settled' })

  assert.equal(await p, 'end_turn')
  assert.equal(proc.getSessionStatsCount, 1)
  assert.equal(
    conn.updates.some(u => u.update.sessionUpdate === 'usage_update'),
    false
  )
})

test('PiAcpSession: cancelled turn still reports cancelled after usage publish', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  proc.sessionStats = { contextUsage: { tokens: 42, contextWindow: 100 } }

  const session = new PiAcpSession({
    sessionId: 's1',
    cwd: process.cwd(),
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn)
  })

  const p = session.prompt('hello')
  await session.cancel()
  proc.emit({ type: 'agent_settled' })

  assert.equal(await p, 'cancelled')
  assert.deepEqual(
    conn.updates.filter(u => u.update.sessionUpdate === 'usage_update').map(u => u.update),
    [{ sessionUpdate: 'usage_update', used: 42, size: 100 }]
  )
})

test('PiAcpSession: setStatus updates modeBridge without sending extension_ui_response', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  let modeChanges = 0

  const session = new PiAcpSession({
    sessionId: 's1',
    cwd: process.cwd(),
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn),
    onModeChanged: () => {
      modeChanges++
    }
  })
  session.modeBridge.detectFromCommands([
    { name: 'plan:on', description: '', source: 'extension' },
    { name: 'plan:off', description: '', source: 'extension' }
  ])

  proc.emit({
    type: 'extension_ui_request',
    id: 'st-1',
    method: 'setStatus',
    statusKey: 'acp-mode',
    statusText: 'plan'
  })

  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(session.modeBridge.activeMode, 'plan')
  assert.equal(proc.extensionUiResponses.length, 0)
  assert.equal(modeChanges, 1)
})

test('PiAcpSession: bridges ask_user_question form to unstable_createElicitation when client supports it', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  conn.elicitationHandler = async () => ({
    action: 'accept',
    content: { q_0: '4-5 days', q_1: ['Food', 'Museums'], q_1_other: 'Great Wall' }
  })

  new PiAcpSession({
    sessionId: 's-elicit',
    cwd: process.cwd(),
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn),
    supportsFormElicitation: true
  })

  proc.emit({
    type: 'tool_execution_start',
    toolCallId: 'tc-ask-1',
    toolName: 'ask_user_question',
    args: {}
  })

  proc.emit({
    type: 'extension_ui_request',
    id: 'ui-ask-1',
    method: 'input',
    title: ASK_FORM_INPUT_TITLE,
    placeholder: JSON.stringify({
      questions: [
        {
          header: 'Days',
          question: 'How many days?',
          multiSelect: false,
          options: [
            { label: '3 days', description: 'Fast' },
            { label: '4-5 days', description: 'Balanced' }
          ]
        },
        {
          header: 'Prefs',
          question: 'What do you like?',
          multiSelect: true,
          options: [{ label: 'Food' }, { label: 'Museums' }]
        }
      ]
    })
  })

  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(conn.elicitationRequests.length, 1)
  const req = conn.elicitationRequests[0] as any
  assert.equal(req.mode, 'form')
  assert.equal(req.toolCallId, 'tc-ask-1')
  assert.equal(req.requestedSchema.properties.q_0.oneOf[0].description, 'Fast')
  assert.equal(req.requestedSchema.properties.q_1.type, 'array')
  assert.equal(req.requestedSchema.properties.q_1.items.anyOf[0].const, 'Food')
  assert.equal(req.requestedSchema.properties.q_0_other.title, 'Other')

  assert.equal(proc.extensionUiResponses.length, 1)
  assert.deepEqual(JSON.parse((proc.extensionUiResponses[0] as any).value), {
    action: 'accept',
    content: { q_0: '4-5 days', q_1: ['Food', 'Museums'], q_1_other: 'Great Wall' }
  })
  assert.equal(
    conn.updates.some(u => JSON.stringify(u).includes('not supported in ACP yet')),
    false
  )
})

test('PiAcpSession: ask_user_question form returns fallback token without form capability or on -32601', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()

  new PiAcpSession({
    sessionId: 's-no-form',
    cwd: process.cwd(),
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn),
    supportsFormElicitation: false
  })

  proc.emit({
    type: 'extension_ui_request',
    id: 'ui-ask-no',
    method: 'input',
    title: ASK_FORM_INPUT_TITLE,
    placeholder: JSON.stringify({ questions: [{ question: 'Q?', options: [{ label: 'A' }, { label: 'B' }] }] })
  })

  await new Promise(resolve => setTimeout(resolve, 10))
  assert.deepEqual(proc.extensionUiResponses, [{ id: 'ui-ask-no', value: ASK_FORM_FALLBACK_TOKEN }])

  const conn32601 = new FakeAgentSideConnection()
  conn32601.elicitationHandler = async () => {
    const err = new Error('Method not found') as Error & { code?: number }
    err.code = -32601
    throw err
  }
  const proc2 = new FakePiRpcProcess()
  new PiAcpSession({
    sessionId: 's-32601',
    cwd: process.cwd(),
    mcpServers: [],
    proc: proc2 as any,
    conn: asAgentConn(conn32601),
    supportsFormElicitation: true
  })

  proc2.emit({
    type: 'extension_ui_request',
    id: 'ui-ask-err',
    method: 'input',
    title: ASK_FORM_INPUT_TITLE,
    placeholder: JSON.stringify({ questions: [{ question: 'Q?', options: [{ label: 'A' }, { label: 'B' }] }] })
  })

  await new Promise(resolve => setTimeout(resolve, 10))
  assert.deepEqual(proc2.extensionUiResponses, [{ id: 'ui-ask-err', value: ASK_FORM_FALLBACK_TOKEN }])
})

test('PiAcpSession: flushes pre-announce mode sync on announce without duplicating early startup status', async () => {
  // 1. Early status before detectFromCommands is captured in configOptions; announce must not emit extra sync.
  const conn1 = new FakeAgentSideConnection()
  const proc1 = new FakePiRpcProcess()
  let modeChanges1 = 0
  const s1 = new PiAcpSession({
    sessionId: 's-early-status',
    cwd: process.cwd(),
    mcpServers: [],
    proc: proc1 as any,
    conn: asAgentConn(conn1),
    announced: false,
    onModeChanged: () => {
      modeChanges1++
    }
  })
  proc1.emit({
    type: 'extension_ui_request',
    id: 'st-early',
    method: 'setStatus',
    statusKey: 'acp-mode',
    statusText: 'plan'
  })
  await new Promise(resolve => setTimeout(resolve, 0))
  s1.modeBridge.detectFromCommands([
    { name: 'plan:on', description: '', source: 'extension' },
    { name: 'plan:off', description: '', source: 'extension' }
  ])
  s1.announce()
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(s1.modeBridge.activeMode, 'plan')
  assert.equal(modeChanges1, 0)

  // 2. External setStatus arriving after detectFromCommands but before announce() flushes on announce().
  const conn2 = new FakeAgentSideConnection()
  const proc2 = new FakePiRpcProcess()
  let modeChanges2 = 0
  const s2 = new PiAcpSession({
    sessionId: 's-between-status',
    cwd: process.cwd(),
    mcpServers: [],
    proc: proc2 as any,
    conn: asAgentConn(conn2),
    announced: false,
    onModeChanged: () => {
      modeChanges2++
    }
  })
  s2.modeBridge.detectFromCommands([
    { name: 'plan:on', description: '', source: 'extension' },
    { name: 'plan:off', description: '', source: 'extension' }
  ])
  proc2.emit({
    type: 'extension_ui_request',
    id: 'st-between',
    method: 'setStatus',
    statusKey: 'acp-mode',
    statusText: 'plan'
  })
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(modeChanges2, 0)

  s2.announce()
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(s2.modeBridge.activeMode, 'plan')
  assert.equal(modeChanges2, 1)
})

test('PiAcpSession: renders subagent tool title, streaming progress, and summary footer', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()

  const session = new PiAcpSession({
    sessionId: 's-subagent',
    cwd: process.cwd(),
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn)
  })

  const p = session.prompt('delegate to scout')

  proc.emit({
    type: 'message_update',
    assistantMessageEvent: {
      type: 'toolcall_start',
      id: 'tc-sub-1',
      toolName: 'subagent'
    }
  })

  proc.emit({
    type: 'tool_execution_start',
    toolCallId: 'tc-sub-1',
    toolName: 'subagent',
    args: { agent: 'scout', task: 'scan src' }
  })

  proc.emit({
    type: 'tool_execution_update',
    toolCallId: 'tc-sub-1',
    partialResult: {
      content: [{ type: 'text', text: '[scout] running: read src/index.ts' }],
      details: {
        mode: 'single',
        isError: false,
        results: [{ agent: 'scout', status: 'running', usage: { turns: 0 } }]
      }
    }
  })

  proc.emit({
    type: 'tool_execution_end',
    toolCallId: 'tc-sub-1',
    isError: false,
    result: {
      content: [{ type: 'text', text: 'Found entry point at src/index.ts.' }],
      details: {
        mode: 'single',
        isError: false,
        results: [
          {
            agent: 'scout',
            status: 'completed',
            model: 'claude-haiku',
            usage: { input: 800, output: 200, cacheRead: 0, cacheWrite: 0, cost: 0.0005, turns: 1 }
          }
        ]
      }
    }
  })

  proc.emit({ type: 'agent_settled' })
  assert.equal(await p, 'end_turn')

  const toolCalls = conn.updates.filter(u => u.update.sessionUpdate === 'tool_call')
  const toolUpdates = conn.updates.filter(u => u.update.sessionUpdate === 'tool_call_update')

  assert.equal((toolCalls[0].update as any).title, 'subagent')
  assert.equal((toolUpdates[0].update as any).title, 'subagent: scout')
  assert.equal((toolUpdates[0].update as any).status, 'in_progress')
  assert.match((toolUpdates[1].update as any).content[0].content.text, /read src\/index\.ts/)
  assert.equal((toolUpdates[2].update as any).status, 'completed')
  assert.match((toolUpdates[2].update as any).content[0].content.text, /Found entry point at src\/index\.ts\./)
  assert.match(
    (toolUpdates[2].update as any).content[0].content.text,
    /\*scout · 1 turn · 1\.0k tokens · \$0\.0005 · claude-haiku\*/
  )
})
