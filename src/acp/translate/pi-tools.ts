interface SubagentResultLike {
  agent?: unknown
  status?: unknown
  model?: unknown
  usage?: {
    input?: unknown
    output?: unknown
    cacheRead?: unknown
    cacheWrite?: unknown
    cost?: unknown
    turns?: unknown
  }
}

interface SubagentDetailsLike {
  mode?: unknown
  results?: unknown
}

function isSubagentDetails(details: unknown): details is SubagentDetailsLike & { results: SubagentResultLike[] } {
  if (!details || typeof details !== 'object') return false
  const record = details as SubagentDetailsLike
  return (
    (record.mode === 'single' || record.mode === 'parallel' || record.mode === 'chain') && Array.isArray(record.results)
  )
}

function formatTokenCount(n: number): string {
  if (n < 1000) return String(n)
  if (n < 10_000) return `${(n / 1000).toFixed(1)}k`
  if (n < 1_000_000) return `${Math.round(n / 1000)}k`
  return `${(n / 1_000_000).toFixed(1)}M`
}

function formatAgentSummary(mode: unknown, agents: string[]): string {
  if (agents.length === 0) return ''
  if (mode === 'chain') return agents.join(' → ')
  if (mode === 'parallel' && agents.length > 1) {
    const unique = new Set(agents)
    if (unique.size === 1) return `${agents.length}× ${agents[0]}`
    return agents.join(', ')
  }
  return agents.join(', ')
}

function formatSubagentSummaryFooter(details: SubagentDetailsLike & { results: SubagentResultLike[] }): string {
  const results = details.results
  if (results.length === 0) return ''

  const allTerminal = results.every(r => r.status === 'completed' || r.status === 'failed' || r.status === 'aborted')
  if (!allTerminal) return ''

  let totalTurns = 0
  let totalTokens = 0
  let totalCost = 0
  const agents: string[] = []
  const models = new Set<string>()

  for (const r of results) {
    if (typeof r.agent === 'string' && r.agent) agents.push(r.agent)
    if (typeof r.model === 'string' && r.model) models.add(r.model)
    const u = r.usage
    if (!u || typeof u !== 'object') continue
    if (typeof u.turns === 'number') totalTurns += u.turns
    if (typeof u.input === 'number') totalTokens += u.input
    if (typeof u.output === 'number') totalTokens += u.output
    if (typeof u.cacheRead === 'number') totalTokens += u.cacheRead
    if (typeof u.cacheWrite === 'number') totalTokens += u.cacheWrite
    if (typeof u.cost === 'number') totalCost += u.cost
  }

  if (totalTurns === 0 && totalTokens === 0 && totalCost === 0) return ''

  const parts: string[] = []
  const agentSummary = formatAgentSummary(details.mode, agents)
  if (agentSummary) parts.push(agentSummary)
  if (totalTurns > 0) parts.push(`${totalTurns} turn${totalTurns === 1 ? '' : 's'}`)
  if (totalTokens > 0) parts.push(`${formatTokenCount(totalTokens)} tokens`)
  if (totalCost > 0) parts.push(`$${totalCost.toFixed(4)}`)
  if (models.size > 0) parts.push([...models].join(', '))
  if (parts.length === 0) return ''
  const escaped = parts.join(' · ').replace(/\*/g, '\\*')
  return `*${escaped}*`
}

export function toToolTitle(toolName: string, args: unknown): string {
  if (toolName !== 'subagent') return toolName
  if (!args || typeof args !== 'object') return toolName
  const record = args as { agent?: unknown; task?: unknown; tasks?: unknown; chain?: unknown }
  if (Array.isArray(record.chain) && record.chain.length > 0) {
    return `subagent: chain (${record.chain.length})`
  }
  if (Array.isArray(record.tasks) && record.tasks.length > 0) {
    return `subagent: parallel (${record.tasks.length})`
  }
  if (typeof record.agent === 'string' && record.agent.trim()) {
    return `subagent: ${record.agent.trim()}`
  }
  if (typeof record.task === 'string' && record.task.trim()) {
    return 'subagent: general-purpose'
  }
  return toolName
}

export function toolResultToText(result: unknown): string {
  if (!result) return ''

  const details = (result as any)?.details

  // pi's edit tool returns a terse success message in content and the full unified diff in details.diff.
  const diff = details?.diff
  if (typeof diff === 'string' && diff.trim()) {
    return diff
  }

  // pi tool results generally look like: { content: [{type:"text", text:"..."}], details: {...} }
  const content = (result as any).content
  if (Array.isArray(content)) {
    const texts = content
      .map((c: any) => (c?.type === 'text' && typeof c.text === 'string' ? c.text : ''))
      .filter(Boolean)
    if (texts.length) {
      const baseText = texts.join('')
      if (isSubagentDetails(details)) {
        const footer = formatSubagentSummaryFooter(details)
        return footer ? `${baseText}\n\n---\n${footer}` : baseText
      }
      return baseText
    }
  }

  // The bash tool frequently returns stdout/stderr in `details` rather than content blocks.
  const stdout =
    (typeof details?.stdout === 'string' ? details.stdout : undefined) ??
    (typeof (result as any)?.stdout === 'string' ? (result as any).stdout : undefined) ??
    (typeof details?.output === 'string' ? details.output : undefined) ??
    (typeof (result as any)?.output === 'string' ? (result as any).output : undefined)

  const stderr =
    (typeof details?.stderr === 'string' ? details.stderr : undefined) ??
    (typeof (result as any)?.stderr === 'string' ? (result as any).stderr : undefined)

  const exitCode =
    (typeof details?.exitCode === 'number' ? details.exitCode : undefined) ??
    (typeof (result as any)?.exitCode === 'number' ? (result as any).exitCode : undefined) ??
    (typeof details?.code === 'number' ? details.code : undefined) ??
    (typeof (result as any)?.code === 'number' ? (result as any).code : undefined)

  if ((typeof stdout === 'string' && stdout.trim()) || (typeof stderr === 'string' && stderr.trim())) {
    const parts: string[] = []
    if (typeof stdout === 'string' && stdout.trim()) parts.push(stdout)
    if (typeof stderr === 'string' && stderr.trim()) parts.push(`stderr:\n${stderr}`)
    if (typeof exitCode === 'number') parts.push(`exit code: ${exitCode}`)
    return parts.join('\n\n').trimEnd()
  }

  try {
    return JSON.stringify(result, null, 2)
  } catch {
    return String(result)
  }
}
