import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { discoverAgents, formatAgentList, parseAgentFrontmatter } from '../../src/pi-extensions/subagent-agents.js'

test('parseAgentFrontmatter: parses scalar fields, inline arrays, YAML lists, and CRLF bodies', () => {
  const md = [
    '---',
    'name: "scout"',
    "description: 'Fast codebase recon'",
    'tools: [read, grep, find, ls]',
    'model: claude-haiku-4-5',
    'thinking: low',
    '---',
    'You are a scout.',
    'Report findings concisely.'
  ].join('\r\n')

  const { frontmatter, body } = parseAgentFrontmatter(md)
  assert.equal(frontmatter.name, 'scout')
  assert.equal(frontmatter.description, 'Fast codebase recon')
  assert.deepEqual(frontmatter.tools, ['read', 'grep', 'find', 'ls'])
  assert.equal(frontmatter.model, 'claude-haiku-4-5')
  assert.equal(frontmatter.thinking, 'low')
  assert.equal(body, 'You are a scout.\r\nReport findings concisely.')

  const blockList = [
    '---',
    'name: worker',
    'description: General worker',
    'tools:',
    '  - read',
    '  - edit',
    '  - bash',
    '---',
    'Do work.'
  ].join('\n')
  const parsedBlock = parseAgentFrontmatter(blockList)
  assert.deepEqual(parsedBlock.frontmatter.tools, ['read', 'edit', 'bash'])
})

test('discoverAgents: resolves user, project, and both scopes with project override', () => {
  const root = mkdtempSync(join(tmpdir(), 'subagent-agents-test-'))
  try {
    const agentDir = join(root, 'agent-home')
    const userAgentsDir = join(agentDir, 'agents')
    const projectRoot = join(root, 'workspace')
    const projectAgentsDir = join(projectRoot, '.pi', 'agents')
    const nestedCwd = join(projectRoot, 'packages', 'app')

    mkdirSync(userAgentsDir, { recursive: true })
    mkdirSync(projectAgentsDir, { recursive: true })
    mkdirSync(nestedCwd, { recursive: true })

    writeFileSync(
      join(userAgentsDir, 'scout.md'),
      ['---', 'name: scout', 'description: User scout', 'tools: read, grep', '---', 'User scout prompt'].join('\n')
    )
    writeFileSync(
      join(userAgentsDir, 'reviewer.md'),
      ['---', 'name: reviewer', 'description: User reviewer', '---', 'User reviewer prompt'].join('\n')
    )
    writeFileSync(join(userAgentsDir, 'broken.md'), '---name: broken\n---\nMissing description')

    writeFileSync(
      join(projectAgentsDir, 'scout.md'),
      ['---', 'name: scout', 'description: Project scout override', 'tools: read', '---', 'Project scout prompt'].join(
        '\n'
      )
    )
    writeFileSync(
      join(projectAgentsDir, 'local-only.md'),
      ['---', 'name: local-only', 'description: Repo local agent', '---', 'Local prompt'].join('\n')
    )

    const env: NodeJS.ProcessEnv = { PI_CODING_AGENT_DIR: agentDir }

    const userOnly = discoverAgents(nestedCwd, 'user', env)
    assert.deepEqual(userOnly.agents.map(a => a.name).sort(), ['reviewer', 'scout'])
    assert.equal(userOnly.agents.find(a => a.name === 'scout')?.source, 'user')

    const projectOnly = discoverAgents(nestedCwd, 'project', env)
    assert.deepEqual(projectOnly.agents.map(a => a.name).sort(), ['local-only', 'scout'])
    assert.equal(projectOnly.agents.find(a => a.name === 'scout')?.source, 'project')

    const both = discoverAgents(nestedCwd, 'both', env)
    assert.deepEqual(both.agents.map(a => a.name).sort(), ['local-only', 'reviewer', 'scout'])
    const overriddenScout = both.agents.find(a => a.name === 'scout')
    assert.equal(overriddenScout?.source, 'project')
    assert.equal(overriddenScout?.description, 'Project scout override')
    assert.deepEqual(overriddenScout?.tools, ['read'])

    const summary = formatAgentList(both.agents, 2)
    assert.equal(summary.remaining, 1)
    assert.match(summary.text, /\(user\)|\(project\)/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
