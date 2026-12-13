import { existsSync, readdirSync, readFileSync, statSync, type Dirent } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

export type AgentScope = 'user' | 'project' | 'both'

export interface AgentConfig {
  name: string
  description: string
  tools?: string[]
  model?: string
  thinking?: string
  systemPrompt: string
  source: 'user' | 'project' | 'builtin'
  filePath: string
}

export const DEFAULT_SUBAGENT_NAME = 'general-purpose'

export const BUILTIN_AGENTS: readonly AgentConfig[] = [
  {
    name: DEFAULT_SUBAGENT_NAME,
    description: 'General-purpose subagent for isolated research, writing, analysis, or coding tasks.',
    systemPrompt:
      'You are a focused subagent executing a delegated task in an isolated context window. Complete the task directly and return a clear, concise final response.',
    source: 'builtin',
    filePath: `<builtin:${DEFAULT_SUBAGENT_NAME}>`
  }
]

export interface AgentDiscoveryResult {
  agents: AgentConfig[]
  projectAgentsDir: string | null
}

const CONFIG_DIR_NAME = '.pi'

function expandHomePath(p: string): string {
  const home = homedir()
  if (p === '~') return home
  if (p.startsWith('~/') || p.startsWith('~\\')) return join(home, p.slice(2))
  return p
}

export function resolvePiAgentDir(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.PI_CODING_AGENT_DIR?.trim()
  if (configured) return resolve(expandHomePath(configured))
  return join(homedir(), CONFIG_DIR_NAME, 'agent')
}

function stripQuotes(value: string): string {
  const trimmed = value.trim()
  if (trimmed.length >= 2) {
    if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
      return trimmed.slice(1, -1)
    }
  }
  return trimmed
}

function parseInlineArray(raw: string): string[] {
  const inner = raw.slice(1, -1).trim()
  if (!inner) return []
  return inner
    .split(',')
    .map(item => stripQuotes(item))
    .filter(Boolean)
}

function parseToolList(value: unknown): string[] | undefined {
  const raw = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : []
  const tools = raw
    .filter((t): t is string => typeof t === 'string')
    .map(t => stripQuotes(t))
    .filter(Boolean)
  return tools.length > 0 ? tools : undefined
}

export function parseAgentFrontmatter(content: string): {
  frontmatter: Record<string, unknown>
  body: string
} {
  const normalized = content.replace(/^\uFEFF/, '')
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n([\s\S]*))?$/.exec(normalized)
  if (!match) {
    return { frontmatter: {}, body: normalized }
  }

  const rawFrontmatter = match[1] ?? ''
  const body = match[2] ?? ''
  const frontmatter: Record<string, unknown> = {}
  const lines = rawFrontmatter.split(/\r?\n/)

  let currentListKey: string | null = null
  for (const line of lines) {
    if (!line.trim() || line.trim().startsWith('#')) continue

    const listItemMatch = /^\s*-\s+(.+)$/.exec(line)
    if (listItemMatch && currentListKey) {
      const existing = frontmatter[currentListKey]
      const list = Array.isArray(existing) ? existing : []
      list.push(stripQuotes(listItemMatch[1] ?? ''))
      frontmatter[currentListKey] = list
      continue
    }

    const kvMatch = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line)
    if (!kvMatch) {
      currentListKey = null
      continue
    }

    const key = kvMatch[1]
    const rawValue = (kvMatch[2] ?? '').trim()
    if (!rawValue) {
      currentListKey = key
      frontmatter[key] = []
      continue
    }

    currentListKey = null
    if (rawValue.startsWith('[') && rawValue.endsWith(']')) {
      frontmatter[key] = parseInlineArray(rawValue)
    } else {
      frontmatter[key] = stripQuotes(rawValue)
    }
  }

  return { frontmatter, body }
}

function loadAgentsFromDir(dir: string, source: 'user' | 'project'): AgentConfig[] {
  const agents: AgentConfig[] = []
  if (!existsSync(dir)) return agents

  let entries: Dirent[]
  try {
    entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
  } catch {
    return agents
  }

  for (const entry of entries) {
    if (!entry.name.endsWith('.md')) continue
    if (!entry.isFile() && !entry.isSymbolicLink()) continue

    const filePath = join(dir, entry.name)
    let content: string
    try {
      content = readFileSync(filePath, 'utf8')
    } catch {
      continue
    }

    const { frontmatter, body } = parseAgentFrontmatter(content)
    const name = typeof frontmatter.name === 'string' ? frontmatter.name.trim() : ''
    const description = typeof frontmatter.description === 'string' ? frontmatter.description.trim() : ''
    if (!name || !description) continue

    const model =
      typeof frontmatter.model === 'string' && frontmatter.model.trim() ? frontmatter.model.trim() : undefined
    const thinking =
      typeof frontmatter.thinking === 'string' && frontmatter.thinking.trim() ? frontmatter.thinking.trim() : undefined

    agents.push({
      name,
      description,
      tools: parseToolList(frontmatter.tools),
      model,
      thinking,
      systemPrompt: body,
      source,
      filePath
    })
  }

  return agents
}

function isDirectory(p: string): boolean {
  try {
    return statSync(p).isDirectory()
  } catch {
    return false
  }
}

export function findNearestProjectAgentsDir(cwd: string): string | null {
  let currentDir = resolve(cwd)
  while (true) {
    const candidate = join(currentDir, CONFIG_DIR_NAME, 'agents')
    if (isDirectory(candidate)) return candidate

    const parentDir = dirname(currentDir)
    if (parentDir === currentDir) return null
    currentDir = parentDir
  }
}

export function discoverUserAgents(env: NodeJS.ProcessEnv = process.env): AgentConfig[] {
  const userDir = join(resolvePiAgentDir(env), 'agents')
  return loadAgentsFromDir(userDir, 'user')
}

export function discoverAgents(
  cwd: string,
  scope: AgentScope,
  env: NodeJS.ProcessEnv = process.env
): AgentDiscoveryResult {
  const projectAgentsDir = scope === 'user' ? null : findNearestProjectAgentsDir(cwd)

  const userAgents = scope === 'project' ? [] : discoverUserAgents(env)
  const projectAgents = scope === 'user' || !projectAgentsDir ? [] : loadAgentsFromDir(projectAgentsDir, 'project')

  const agentMap = new Map<string, AgentConfig>()
  if (scope === 'both') {
    for (const agent of userAgents) agentMap.set(agent.name, agent)
    for (const agent of projectAgents) agentMap.set(agent.name, agent)
  } else if (scope === 'user') {
    for (const agent of userAgents) agentMap.set(agent.name, agent)
  } else {
    for (const agent of projectAgents) agentMap.set(agent.name, agent)
  }

  return { agents: Array.from(agentMap.values()), projectAgentsDir }
}

export function formatAgentList(agents: AgentConfig[], maxItems: number): { text: string; remaining: number } {
  if (agents.length === 0) return { text: 'none', remaining: 0 }
  const listed = agents.slice(0, maxItems)
  const remaining = agents.length - listed.length
  return {
    text: listed.map(a => `${a.name} (${a.source}): ${a.description}`).join('; '),
    remaining
  }
}
