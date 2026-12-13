import test from 'node:test'
import assert from 'node:assert/strict'
import { toolResultToText, toToolTitle } from '../../src/acp/translate/pi-tools.js'

test('toolResultToText: extracts text from content blocks', () => {
  const text = toolResultToText({
    content: [
      { type: 'text', text: 'hello' },
      { type: 'text', text: ' world' }
    ]
  })
  assert.equal(text, 'hello world')
})

test('toolResultToText: prefers details.diff when present', () => {
  const text = toolResultToText({
    content: [{ type: 'text', text: 'Successfully replaced 2 block(s) in a.txt.' }],
    details: { diff: '--- a\n+++ b\n' }
  })
  assert.equal(text, '--- a\n+++ b\n')
})

test('toolResultToText: falls back to JSON', () => {
  const text = toolResultToText({ a: 1 })
  assert.match(text, /"a": 1/)
})

test('toolResultToText: extracts bash stdout/stderr from details', () => {
  const text = toolResultToText({
    details: {
      stdout: 'ok\n',
      stderr: 'warn\n',
      exitCode: 0
    }
  })
  assert.match(text, /ok/)
  assert.match(text, /stderr:/)
  assert.match(text, /warn/)
  assert.match(text, /exit code: 0/)
})

test('toToolTitle: formats subagent titles cleanly and preserves built-in tool names', () => {
  assert.equal(toToolTitle('read', { path: 'a.ts' }), 'read')
  assert.equal(toToolTitle('subagent', undefined), 'subagent')
  assert.equal(toToolTitle('subagent', { task: 'write an essay' }), 'subagent: general-purpose')
  assert.equal(toToolTitle('subagent', { agent: 'scout', task: 'find files' }), 'subagent: scout')
  assert.equal(
    toToolTitle('subagent', {
      tasks: [
        { agent: 'scout', task: 'a' },
        { agent: 'reviewer', task: 'b' }
      ]
    }),
    'subagent: parallel (2)'
  )
  assert.equal(
    toToolTitle('subagent', {
      chain: [
        { agent: 'scout', task: 'a' },
        { agent: 'planner', task: 'b' },
        { agent: 'worker', task: 'c' }
      ]
    }),
    'subagent: chain (3)'
  )
})

test('toolResultToText: appends summary footer for terminal subagent results', () => {
  const finished = toolResultToText({
    content: [{ type: 'text', text: 'Found 3 files.' }],
    details: {
      mode: 'single',
      isError: false,
      results: [
        {
          agent: 'scout',
          status: 'completed',
          model: 'claude-haiku',
          usage: { input: 1000, output: 200, cacheRead: 300, cacheWrite: 0, cost: 0.0012, turns: 2 }
        }
      ]
    }
  })
  assert.match(finished, /Found 3 files\./)
  assert.match(finished, /\*scout · 2 turns · 1\.5k tokens · \$0\.0012 · claude-haiku\*/)

  const parallelSame = toolResultToText({
    content: [{ type: 'text', text: 'Parallel: 2/2 succeeded' }],
    details: {
      mode: 'parallel',
      isError: false,
      results: [
        {
          agent: 'general-purpose',
          status: 'completed',
          model: 'google-ai-ultra/gemini-4-hydrogen',
          usage: { input: 3700, output: 750, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 }
        },
        {
          agent: 'general-purpose',
          status: 'completed',
          model: 'google-ai-ultra/gemini-4-hydrogen',
          usage: { input: 3700, output: 700, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 }
        }
      ]
    }
  })
  assert.match(parallelSame, /\*2× general-purpose · 2 turns · 8\.8k tokens · google-ai-ultra\/gemini-4-hydrogen\*/)

  const parallelMixed = toolResultToText({
    content: [{ type: 'text', text: 'Parallel: 2/2 succeeded' }],
    details: {
      mode: 'parallel',
      isError: false,
      results: [
        {
          agent: 'code_reviewer',
          status: 'completed',
          model: 'model-a',
          usage: { input: 500, output: 100, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 }
        },
        {
          agent: 'scout',
          status: 'completed',
          model: 'model-b',
          usage: { input: 400, output: 100, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 }
        }
      ]
    }
  })
  assert.match(parallelMixed, /\*code_reviewer, scout · 2 turns · 1\.1k tokens · model-a, model-b\*/)

  const chainDone = toolResultToText({
    content: [{ type: 'text', text: 'Plan done' }],
    details: {
      mode: 'chain',
      isError: false,
      results: [
        {
          agent: 'scout',
          status: 'completed',
          model: 'claude-haiku',
          usage: { input: 500, output: 100, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 }
        },
        {
          agent: 'planner',
          status: 'completed',
          model: 'claude-sonnet',
          usage: { input: 600, output: 200, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 }
        }
      ]
    }
  })
  assert.match(chainDone, /\*scout → planner · 2 turns · 1\.4k tokens · claude-haiku, claude-sonnet\*/)

  const running = toolResultToText({
    content: [{ type: 'text', text: '[scout] running: read src/index.ts' }],
    details: {
      mode: 'single',
      isError: false,
      results: [{ agent: 'scout', status: 'running', usage: { turns: 1 } }]
    }
  })
  assert.equal(running, '[scout] running: read src/index.ts')
})
