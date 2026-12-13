import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, platform, tmpdir } from 'node:os'
import { basename, delimiter, dirname, join, normalize, resolve } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { fileURLToPath } from 'node:url'
import { ACP_PLAN_POLICY_QUERY_EVENT, PI_ACP_SUBAGENT_ENV, type AcpPlanPolicySnapshot } from './acp-plan-mode.js'
import { checkWorkspacePathAccess } from './plan-utils.js'
import {
  BUILTIN_AGENTS,
  DEFAULT_SUBAGENT_NAME,
  discoverAgents,
  discoverUserAgents,
  formatAgentList,
  type AgentConfig,
  type AgentScope
} from './subagent-agents.js'

export const SUBAGENT_TOOL_NAME = 'subagent'

const MAX_PARALLEL_TASKS = 8
const MAX_CONCURRENCY = 4
const PER_TASK_OUTPUT_CAP = 50 * 1024
const DEFAULT_MAX_LINES = 2000
const DEFAULT_MAX_BYTES = 50 * 1024
const MAX_STDERR_BYTES = 16 * 1024
const TRUNCATION_NOTICE_RESERVE = 256
const SIGKILL_GRACE_MS = 5000

const REGISTERED_EVENT_BUSES = new WeakSet<object>()
const WINDOWS_CMD_META_RE = /([()\][%!^"`<>&|;, *?])/g
const WINDOWS_CMD_SHIM_RE = /node_modules[\\/]\.bin[\\/][^\\/]+\.cmd$/i

export type ChildStatus = 'pending' | 'running' | 'completed' | 'failed' | 'aborted'

export interface SubagentUsageStats {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  cost: number
  contextTokens: number
  turns: number
}

export interface SubagentContentPart {
  type: string
  text?: string
  name?: string
  arguments?: Record<string, unknown>
}

export interface SubagentMessage {
  role: string
  content?: SubagentContentPart[]
  model?: string
  stopReason?: string
  errorMessage?: string
  usage?: {
    input?: number
    output?: number
    cacheRead?: number
    cacheWrite?: number
    totalTokens?: number
    cost?: { total?: number }
  }
}

export interface SingleResult {
  agent: string
  agentSource: 'user' | 'project' | 'builtin' | 'unknown'
  task: string
  status: ChildStatus
  exitCode: number | null
  stderr: string
  usage: SubagentUsageStats
  model?: string
  stopReason?: string
  errorMessage?: string
  terminationSignal?: NodeJS.Signals
  step?: number
  activeTool?: string
}

export interface SubagentDetails {
  mode: 'single' | 'parallel' | 'chain'
  results: SingleResult[]
  isError: boolean
  inheritedPolicyMode?: string
}

export interface SubagentToolResult {
  content: Array<{ type: 'text'; text: string }>
  details?: SubagentDetails
  isError?: boolean
}

export interface SubagentExtensionContext {
  hasUI: boolean
  cwd: string
  model?: { provider?: string; id?: string } | string
  thinkingLevel?: string
  isProjectTrusted?: () => boolean
  ui?: {
    confirm?: (title: string, message: string, opts?: { signal?: AbortSignal }) => Promise<boolean>
    select?: (title: string, options: string[], opts?: { signal?: AbortSignal }) => Promise<string | undefined>
    notify?: (message: string, type?: 'info' | 'warning' | 'error') => void
  }
}

export interface SubagentExtensionAPI {
  on(
    event: 'tool_result',
    handler: (event: { toolName: string; details?: unknown }) => { isError?: boolean } | void
  ): void
  getThinkingLevel?: () => string | undefined
  registerTool(tool: {
    name: string
    label: string
    description: string
    promptSnippet?: string
    promptGuidelines?: string[]
    parameters: Record<string, unknown>
    execute: (
      toolCallId: string,
      params: Record<string, unknown>,
      signal: AbortSignal | undefined,
      onUpdate: ((partial: SubagentToolResult) => void) | undefined,
      ctx: SubagentExtensionContext
    ) => Promise<SubagentToolResult>
  }): void
  events?: {
    emit(event: string, data: unknown): void
    on?(event: string, handler: (data: unknown) => void): void
  }
}

export interface SubagentRuntimeDeps {
  spawnProcess?: (command: string, args: string[], options: SpawnOptions) => ChildProcess
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
}

interface RunSingleOutput {
  result: SingleResult
  output: string
}

const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const

const SUBAGENT_PARAMETERS: Record<string, unknown> = {
  type: 'object',
  properties: {
    agent: {
      type: 'string',
      description: `Name of the agent to invoke for single mode. Optional; defaults to "${DEFAULT_SUBAGENT_NAME}".`
    },
    task: {
      type: 'string',
      description: 'Task to delegate (for single mode).'
    },
    model: {
      type: 'string',
      description: 'Optional model override (e.g. "provider/id"). Omit to inherit the current session model.'
    },
    thinking: {
      type: 'string',
      enum: [...THINKING_LEVELS],
      description: 'Optional thinking level override. Omit to inherit the current session thinking level.'
    },
    tools: {
      type: 'array',
      items: { type: 'string' },
      description: 'Optional tool allowlist override for single mode (or default for tasks/chain).'
    },
    systemPrompt: {
      type: 'string',
      description: 'Optional custom system prompt override/addition for ad-hoc subagents.'
    },
    tasks: {
      type: 'array',
      description: 'Array of {agent?, task, cwd?, model?, thinking?, tools?, systemPrompt?} for parallel execution.',
      items: {
        type: 'object',
        properties: {
          agent: {
            type: 'string',
            description: `Name of the agent to invoke. Optional; defaults to "${DEFAULT_SUBAGENT_NAME}".`
          },
          task: { type: 'string', description: 'Task to delegate to the agent.' },
          cwd: { type: 'string', description: 'Working directory for the agent process.' },
          model: { type: 'string', description: 'Optional model override for this task.' },
          thinking: {
            type: 'string',
            enum: [...THINKING_LEVELS],
            description: 'Optional thinking level override for this task.'
          },
          tools: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional tool allowlist override for this task.'
          },
          systemPrompt: { type: 'string', description: 'Optional custom system prompt for this task.' }
        },
        required: ['task']
      }
    },
    chain: {
      type: 'array',
      description:
        'Array of {agent?, task, cwd?, model?, thinking?, tools?, systemPrompt?} for sequential execution with optional {previous} placeholder.',
      items: {
        type: 'object',
        properties: {
          agent: {
            type: 'string',
            description: `Name of the agent to invoke. Optional; defaults to "${DEFAULT_SUBAGENT_NAME}".`
          },
          task: { type: 'string', description: 'Task with optional {previous} placeholder for prior output.' },
          cwd: { type: 'string', description: 'Working directory for the agent process.' },
          model: { type: 'string', description: 'Optional model override for this step.' },
          thinking: {
            type: 'string',
            enum: [...THINKING_LEVELS],
            description: 'Optional thinking level override for this step.'
          },
          tools: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional tool allowlist override for this step.'
          },
          systemPrompt: { type: 'string', description: 'Optional custom system prompt for this step.' }
        },
        required: ['task']
      }
    },
    agentScope: {
      type: 'string',
      enum: ['user', 'project', 'both'],
      description:
        'Optional scope for custom agent definitions (default: "user"). Only pass "both" or "project" when explicitly targeting repo-local agents.'
    },
    confirmProjectAgents: {
      type: 'boolean',
      description: 'Prompt before running project-local agents. Default: true.'
    },
    cwd: {
      type: 'string',
      description: 'Working directory for the agent process (single mode).'
    }
  }
}

function emptyUsage(): SubagentUsageStats {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cost: 0,
    contextTokens: 0,
    turns: 0
  }
}

function cloneResult(result: SingleResult): SingleResult {
  return {
    ...result,
    usage: { ...result.usage }
  }
}

function shouldUseShellForCommand(cmd: string, plat: NodeJS.Platform): boolean {
  if (plat !== 'win32') return false
  const normalized = cmd.trim().toLowerCase()
  return normalized.endsWith('.cmd') || normalized.endsWith('.bat')
}

function escapeWindowsCmdCommand(command: string): string {
  return normalize(command).replace(WINDOWS_CMD_META_RE, '^$1')
}

function escapeWindowsCmdArg(arg: string, doubleEscapeMetaChars: boolean): string {
  let escaped = arg.replace(/(?=(\\+?)?)\1"/g, '$1$1\\"').replace(/(?=(\\+?)?)\1$/, '$1$1')
  escaped = `"${escaped}"`
  escaped = escaped.replace(WINDOWS_CMD_META_RE, '^$1')
  if (doubleEscapeMetaChars) {
    escaped = escaped.replace(WINDOWS_CMD_META_RE, '^$1')
  }
  return escaped
}

function isPiCliScript(scriptPath: string): boolean {
  const normalized = scriptPath.replace(/\\/g, '/')
  const file = basename(normalized).toLowerCase()
  if (normalized.includes('pi-coding-agent/') && (file === 'cli.js' || file === 'cli.ts' || file === 'pi.js')) {
    return true
  }
  if (/node_modules\/tsx|\.test\.(?:ts|js|mjs)$/i.test(normalized)) return false
  return file === 'pi' || file === 'pi.js' || file === 'pi.mjs'
}

export function resolvePiInvocation(
  args: string[],
  opts?: {
    env?: NodeJS.ProcessEnv
    platform?: NodeJS.Platform
    argv1?: string
    execPath?: string
  }
): { command: string; args: string[]; useCmdShim: boolean } {
  const env = opts?.env ?? process.env
  const plat = opts?.platform ?? platform()
  const override = env.PI_ACP_SUBAGENT_PI_COMMAND?.trim() || env.PI_ACP_PI_COMMAND?.trim()
  if (override) {
    return {
      command: override,
      args,
      useCmdShim: shouldUseShellForCommand(override, plat)
    }
  }

  const currentScript = opts?.argv1 ?? process.argv[1]
  const execPath = opts?.execPath ?? process.execPath
  const isBunVirtualScript =
    currentScript !== undefined &&
    (currentScript.startsWith('/$bunfs/root/') || /^[A-Za-z]:[\\/]~BUN[\\/]root[\\/]/.test(currentScript))

  if (currentScript && !isBunVirtualScript && isPiCliScript(currentScript) && existsSync(currentScript)) {
    return {
      command: execPath,
      args: [currentScript, ...args],
      useCmdShim: false
    }
  }

  const execName = basename(execPath).toLowerCase()
  const isGenericRuntime = /^(node|bun)(\.exe)?$/.test(execName)
  if (!isGenericRuntime) {
    return {
      command: execPath,
      args,
      useCmdShim: false
    }
  }

  const defaultCmd = plat === 'win32' ? 'pi.cmd' : 'pi'
  return {
    command: defaultCmd,
    args,
    useCmdShim: shouldUseShellForCommand(defaultCmd, plat)
  }
}

function defaultSpawnProcess(
  command: string,
  args: string[],
  options: SpawnOptions,
  useCmdShim: boolean
): ChildProcess {
  if (useCmdShim) {
    const comspec = options.env?.ComSpec || options.env?.COMSPEC || process.env.ComSpec || 'cmd.exe'
    const doubleEscape = WINDOWS_CMD_SHIM_RE.test(command)
    const shellCommand = [
      escapeWindowsCmdCommand(command),
      ...args.map(arg => escapeWindowsCmdArg(arg, doubleEscape))
    ].join(' ')
    return spawn(comspec, ['/d', '/s', '/c', `"${shellCommand}"`], {
      ...options,
      shell: false,
      windowsVerbatimArguments: true
    })
  }
  return spawn(command, args, options)
}

function extractAssistantText(message: SubagentMessage): string {
  if (message.role !== 'assistant' || !Array.isArray(message.content)) return ''
  const texts = message.content
    .filter((part): part is { type: 'text'; text: string } => part.type === 'text' && typeof part.text === 'string')
    .map(part => part.text)
  return texts.join('\n')
}

function isFailedResult(result: SingleResult): boolean {
  return result.status === 'failed' || result.status === 'aborted'
}

function getFailureEvidence(result: SingleResult, output: string): string {
  const evidence: string[] = []
  const seen = new Set<string>()
  const add = (label: string, value: string | undefined) => {
    const text = value?.trim()
    if (!text || seen.has(text)) return
    seen.add(text)
    evidence.push(`${label}: ${text}`)
  }

  add('Error', result.errorMessage)
  add('Signal', result.terminationSignal)
  add('stderr', result.stderr)
  add('Assistant output', output)
  return evidence.join('\n\n') || '(no output)'
}

function getResultOutput(outcome: RunSingleOutput): string {
  return isFailedResult(outcome.result)
    ? getFailureEvidence(outcome.result, outcome.output)
    : outcome.output || '(no output)'
}

function truncateUtf8ByBytes(
  text: string,
  maxBytes: number
): { text: string; truncated: boolean; omittedBytes: number } {
  const totalBytes = Buffer.byteLength(text, 'utf8')
  if (totalBytes <= maxBytes) return { text, truncated: false, omittedBytes: 0 }
  let end = Math.min(text.length, maxBytes)
  while (end > 0 && Buffer.byteLength(text.slice(0, end), 'utf8') > maxBytes) {
    end = Math.floor(end * 0.9)
  }
  while (end < text.length && Buffer.byteLength(text.slice(0, end + 1), 'utf8') <= maxBytes) {
    end++
  }
  const sliced = text.slice(0, end)
  return {
    text: sliced,
    truncated: true,
    omittedBytes: totalBytes - Buffer.byteLength(sliced, 'utf8')
  }
}

function truncateParallelOutput(output: string): string {
  const res = truncateUtf8ByBytes(output, PER_TASK_OUTPUT_CAP)
  if (!res.truncated) return output
  return `${res.text}\n\n[Output truncated: ${res.omittedBytes} bytes omitted.]`
}

function truncateModelOutput(output: string): string {
  const lines = output.split('\n')
  const totalBytes = Buffer.byteLength(output, 'utf8')
  if (lines.length <= DEFAULT_MAX_LINES && totalBytes <= DEFAULT_MAX_BYTES) return output

  const cappedLines = lines.slice(0, DEFAULT_MAX_LINES - 2).join('\n')
  const byteTrimmed = truncateUtf8ByBytes(cappedLines, DEFAULT_MAX_BYTES - TRUNCATION_NOTICE_RESERVE)
  const omittedBytes = totalBytes - Buffer.byteLength(byteTrimmed.text, 'utf8')
  const notice = `[Output truncated: ${omittedBytes} bytes omitted.]`
  return byteTrimmed.text ? `${byteTrimmed.text}\n\n${notice}` : notice
}

function formatToolPreview(toolName: string, args: Record<string, unknown> | undefined): string {
  const shorten = (p: string) => {
    const home = homedir()
    return p.startsWith(home) ? `~${p.slice(home.length)}` : p
  }
  const a = args ?? {}
  switch (toolName) {
    case 'bash': {
      const cmd = typeof a.command === 'string' ? a.command.trim() : '...'
      return `$ ${cmd.length > 60 ? `${cmd.slice(0, 60)}...` : cmd}`
    }
    case 'read':
    case 'write':
    case 'edit': {
      const p = typeof a.path === 'string' ? a.path : typeof a.file_path === 'string' ? a.file_path : '...'
      return `${toolName} ${shorten(p)}`
    }
    case 'grep': {
      const pattern = typeof a.pattern === 'string' ? a.pattern : ''
      const p = typeof a.path === 'string' ? shorten(a.path) : '.'
      return `grep /${pattern}/ in ${p}`
    }
    case 'find': {
      const pattern = typeof a.pattern === 'string' ? a.pattern : '*'
      const p = typeof a.path === 'string' ? shorten(a.path) : '.'
      return `find ${pattern} in ${p}`
    }
    case 'ls': {
      const p = typeof a.path === 'string' ? shorten(a.path) : '.'
      return `ls ${p}`
    }
    default:
      return toolName
  }
}

export function formatSingleProgress(result: SingleResult, output = ''): string {
  const header = `[${result.agent}] ${result.status}`
  const activity = result.activeTool ? ` (${result.activeTool})` : ''
  if (output) return `${header}${activity}\n\n${output}`
  if (result.activeTool) return `${header}: ${result.activeTool}`
  return `${header} (running...)`
}

export function formatParallelProgress(results: readonly SingleResult[]): string {
  const running = results.filter(r => r.status === 'running').length
  const pending = results.filter(r => r.status === 'pending').length
  const done = results.length - running - pending
  const lines = [`Parallel: ${done}/${results.length} done, ${running} running, ${pending} pending`]
  for (const r of results) {
    const icon =
      r.status === 'completed'
        ? '✓'
        : r.status === 'failed' || r.status === 'aborted'
          ? '✗'
          : r.status === 'running'
            ? '⏳'
            : '·'
    const detail = r.activeTool
      ? r.activeTool
      : r.status === 'completed'
        ? `${r.usage.turns} turn${r.usage.turns === 1 ? '' : 's'}`
        : r.errorMessage
          ? r.errorMessage.split('\n')[0]
          : r.status
    lines.push(`- [${icon}] ${r.agent}: ${detail}`)
  }
  return lines.join('\n')
}

async function mapWithConcurrencyLimit<TIn, TOut>(
  items: readonly TIn[],
  concurrency: number,
  fn: (item: TIn, index: number) => Promise<TOut>
): Promise<TOut[]> {
  if (items.length === 0) return []
  const limit = Math.max(1, Math.min(concurrency, items.length))
  const results = new Array<TOut>(items.length)
  let nextIndex = 0
  const workers = Array.from({ length: limit }, async () => {
    while (true) {
      const current = nextIndex++
      if (current >= items.length) return
      results[current] = await fn(items[current], current)
    }
  })
  await Promise.all(workers)
  return results
}

function resolveFallbackPlanExtensionPath(): string | undefined {
  try {
    const here = dirname(fileURLToPath(import.meta.url))
    for (const candidate of [join(here, 'acp-plan-mode.js'), join(here, 'acp-plan-mode.ts')]) {
      if (existsSync(candidate)) return candidate
    }
  } catch {
    // ignore
  }
  return undefined
}

function queryParentPolicy(pi: SubagentExtensionAPI, cwd: string): AcpPlanPolicySnapshot | null {
  let snapshot: AcpPlanPolicySnapshot | null = null
  pi.events?.emit(ACP_PLAN_POLICY_QUERY_EVENT, {
    cwd,
    reply: (value: AcpPlanPolicySnapshot) => {
      snapshot = value
    }
  })
  return snapshot
}

function resolveDispatchModel(ctx: SubagentExtensionContext): string | undefined {
  if (typeof ctx.model === 'string' && ctx.model.trim()) return ctx.model.trim()
  if (ctx.model && typeof ctx.model === 'object') {
    const provider = typeof ctx.model.provider === 'string' ? ctx.model.provider.trim() : ''
    const id = typeof ctx.model.id === 'string' ? ctx.model.id.trim() : ''
    if (provider && id) return `${provider}/${id}`
    if (id) return id
  }
  return undefined
}

function resolveDispatchThinking(pi: SubagentExtensionAPI, ctx: SubagentExtensionContext): string | undefined {
  const fromApi = typeof pi.getThinkingLevel === 'function' ? pi.getThinkingLevel() : undefined
  const level = fromApi ?? ctx.thinkingLevel
  return typeof level === 'string' && level.trim() ? level.trim() : undefined
}

function buildChildPolicyArgsAndEnv(
  policy: AcpPlanPolicySnapshot | null,
  baseEnv: NodeJS.ProcessEnv
): { extraArgs: string[]; env: NodeJS.ProcessEnv } {
  const env: NodeJS.ProcessEnv = { ...baseEnv, [PI_ACP_SUBAGENT_ENV]: '1' }
  if (!policy) {
    return { extraArgs: [], env }
  }

  const extraArgs: string[] = []
  const planExt = policy.extensionPath ?? resolveFallbackPlanExtensionPath()
  if (planExt) {
    extraArgs.push('--extension', planExt)
  }

  if (policy.mode === 'plan') extraArgs.push('--plan')
  else if (policy.mode === 'ask') extraArgs.push('--ask')
  else if (policy.mode === 'acceptEdits') extraArgs.push('--accept-edits')

  if (policy.allowedDirs.length > 0) {
    env.PI_ACP_ALLOWED_DIRS = policy.allowedDirs.join(delimiter)
  }

  return { extraArgs, env }
}

interface ResolvedAgent {
  agent?: AgentConfig
  available: AgentConfig[]
  cwd: string
}

function mergeWithBuiltinAgents(discovered: readonly AgentConfig[]): AgentConfig[] {
  const byName = new Map<string, AgentConfig>()
  for (const builtin of BUILTIN_AGENTS) byName.set(builtin.name, builtin)
  for (const agent of discovered) byName.set(agent.name, agent)
  return Array.from(byName.values())
}

function resolveAgent(
  defaultCwd: string,
  scope: AgentScope,
  name: string,
  cwdArg: string | undefined,
  env: NodeJS.ProcessEnv
): ResolvedAgent {
  const effectiveCwd = resolve(defaultCwd, cwdArg ?? '.')
  const discovery = discoverAgents(effectiveCwd, scope, env)
  const available = mergeWithBuiltinAgents(discovery.agents)
  return {
    agent: available.find(candidate => candidate.name === name),
    available,
    cwd: effectiveCwd
  }
}

function validateTaskCwdsAgainstPolicy(
  parentCwd: string,
  policy: AcpPlanPolicySnapshot | null,
  resolvedItems: readonly ResolvedAgent[]
): string | null {
  if (!policy || policy.mode === 'bypassPermissions') return null
  for (const resolved of resolvedItems) {
    const check = checkWorkspacePathAccess(resolved.cwd, {
      cwd: parentCwd,
      allowedDirs: policy.allowedDirs,
      allowSessionFile: false
    })
    if (!check.allowed) {
      return `Subagent cwd "${check.resolvedPath}" is outside the workspace in ${policy.mode} mode. Add the directory via /add-dir or PI_ACP_ALLOWED_DIRS first, or switch to Bypass Permissions mode.`
    }
  }
  return null
}

function createUnstartedResult(
  agent: string,
  task: string,
  step: number | undefined,
  status: 'aborted' | 'failed',
  errorMessage?: string
): SingleResult {
  return {
    agent,
    agentSource: 'unknown',
    task,
    status,
    exitCode: null,
    stderr: '',
    usage: emptyUsage(),
    errorMessage,
    step
  }
}

async function confirmProjectLocalAgents(
  ctx: SubagentExtensionContext,
  agents: readonly AgentConfig[]
): Promise<boolean> {
  const sources = agents.map(agent => `- ${agent.name}: ${agent.filePath}`).join('\n')
  const title = 'Run project-local agents?'
  const detail = `Sources:\n${sources}\n\nProject agents are repo-controlled. Only continue for trusted repositories.`
  if (typeof ctx.ui?.confirm === 'function') {
    return await ctx.ui.confirm(title, detail)
  }
  if (typeof ctx.ui?.select === 'function') {
    const choice = await ctx.ui.select(`${title}\n${detail}`, ['Allow', 'Cancel'])
    return choice === 'Allow'
  }
  return false
}

interface TaskOverrides {
  model?: string
  thinking?: string
  tools?: string[]
  systemPrompt?: string
}

async function runSingleAgent(params: {
  dispatchModel?: string
  dispatchThinking?: string
  policy: AcpPlanPolicySnapshot | null
  resolvedAgent: ResolvedAgent
  agentName: string
  task: string
  overrides?: TaskOverrides
  step?: number
  signal?: AbortSignal
  onUpdate?: (partial: SubagentToolResult) => void
  makeDetails: (results: SingleResult[]) => SubagentDetails
  runtimeDeps?: SubagentRuntimeDeps
}): Promise<RunSingleOutput> {
  const {
    dispatchModel,
    dispatchThinking,
    policy,
    resolvedAgent,
    agentName,
    task,
    overrides,
    step,
    signal,
    onUpdate,
    makeDetails,
    runtimeDeps
  } = params

  if (signal?.aborted) {
    return {
      result: createUnstartedResult(agentName, task, step, 'aborted', 'Subagent was aborted before starting'),
      output: ''
    }
  }

  const agent = resolvedAgent.agent
  if (!agent) {
    const available = resolvedAgent.available.map(candidate => `"${candidate.name}"`).join(', ') || 'none'
    return {
      result: createUnstartedResult(
        agentName,
        task,
        step,
        'failed',
        `Unknown agent: "${agentName}". Available agents: ${available}.`
      ),
      output: ''
    }
  }

  const baseEnv = runtimeDeps?.env ?? process.env
  const plat = runtimeDeps?.platform ?? platform()
  const { extraArgs, env } = buildChildPolicyArgsAndEnv(policy, baseEnv)

  const args: string[] = ['--mode', 'json', '-p', '--no-session', '--no-themes', ...extraArgs]
  const explicitModel = overrides?.model ?? agent.model
  const inheritsDispatchModel = !explicitModel
  const model = explicitModel ?? dispatchModel
  if (model) args.push('--model', model)
  const thinking = overrides?.thinking ?? agent.thinking ?? (inheritsDispatchModel ? dispatchThinking : undefined)
  if (thinking) args.push('--thinking', thinking)
  const effectiveTools = overrides?.tools && overrides.tools.length > 0 ? overrides.tools : agent.tools
  if (effectiveTools && effectiveTools.length > 0) args.push('--tools', effectiveTools.join(','))

  let tmpPromptDir: string | null = null
  let lastAssistantOutput = ''
  let stderrBytes = 0
  let stderrTruncated = false

  const currentResult: SingleResult = {
    agent: agentName,
    agentSource: agent.source,
    task,
    status: 'running',
    exitCode: null,
    stderr: '',
    usage: emptyUsage(),
    model,
    step
  }

  const appendStderr = (chunk: string) => {
    if (!chunk || stderrTruncated) return
    const remaining = MAX_STDERR_BYTES - stderrBytes
    if (remaining <= 0) {
      stderrTruncated = true
      return
    }
    const chunkBytes = Buffer.byteLength(chunk, 'utf8')
    if (chunkBytes <= remaining) {
      currentResult.stderr += chunk
      stderrBytes += chunkBytes
      return
    }
    const trimmed = truncateUtf8ByBytes(chunk, remaining)
    currentResult.stderr += `${trimmed.text}\n[stderr truncated]`
    stderrBytes = MAX_STDERR_BYTES
    stderrTruncated = true
  }

  const emitUpdate = () => {
    const snapshot = cloneResult(currentResult)
    onUpdate?.({
      content: [{ type: 'text', text: formatSingleProgress(snapshot, lastAssistantOutput) }],
      details: makeDetails([snapshot])
    })
  }

  try {
    const combinedPrompt = [agent.systemPrompt.trim(), overrides?.systemPrompt?.trim() ?? '']
      .filter(Boolean)
      .join('\n\n')
    if (combinedPrompt) {
      tmpPromptDir = mkdtempSync(join(tmpdir(), 'pi-subagent-'))
      const safeName = agent.name.replace(/[^\w.-]+/g, '_')
      const tmpPromptPath = join(tmpPromptDir, `prompt-${safeName}.md`)
      writeFileSync(tmpPromptPath, combinedPrompt, { encoding: 'utf8', mode: 0o600 })
      args.push('--append-system-prompt', tmpPromptPath)
    }

    if (signal?.aborted) {
      currentResult.status = 'aborted'
      currentResult.errorMessage = 'Subagent was aborted before starting'
      return { result: cloneResult(currentResult), output: lastAssistantOutput }
    }

    args.push(`Task: ${task}`)
    emitUpdate()

    let wasAborted = false
    const outcome = await new Promise<{ code: number | null; signal: NodeJS.Signals | null; spawnError?: Error }>(
      resolveOutcome => {
        const invocation = resolvePiInvocation(args, { env, platform: plat })
        const stdoutDecoder = new StringDecoder('utf8')
        const stderrDecoder = new StringDecoder('utf8')
        let settled = false
        let exited = false
        let closed = false
        let killTimer: ReturnType<typeof setTimeout> | undefined
        let buffer = ''

        const processLine = (line: string) => {
          const trimmed = line.trim()
          if (!trimmed) return
          let event: Record<string, unknown>
          try {
            event = JSON.parse(trimmed) as Record<string, unknown>
          } catch {
            return
          }

          const evType = event.type
          if (evType === 'tool_execution_start') {
            const toolName = typeof event.toolName === 'string' ? event.toolName : 'tool'
            const toolArgs =
              event.args && typeof event.args === 'object' ? (event.args as Record<string, unknown>) : undefined
            currentResult.activeTool = formatToolPreview(toolName, toolArgs)
            emitUpdate()
            return
          }

          if (evType === 'tool_execution_end') {
            currentResult.activeTool = undefined
            emitUpdate()
            return
          }

          if (evType !== 'message_end') return
          const eventMessage = event.message as SubagentMessage | undefined
          if (!eventMessage || eventMessage.role !== 'assistant') {
            return
          }

          currentResult.usage.turns++
          const u = eventMessage.usage
          if (u) {
            currentResult.usage.input += u.input ?? 0
            currentResult.usage.output += u.output ?? 0
            currentResult.usage.cacheRead += u.cacheRead ?? 0
            currentResult.usage.cacheWrite += u.cacheWrite ?? 0
            currentResult.usage.cost += u.cost?.total ?? 0
            currentResult.usage.contextTokens = u.totalTokens ?? currentResult.usage.contextTokens
          }
          if (!currentResult.model && eventMessage.model) currentResult.model = eventMessage.model
          currentResult.stopReason = eventMessage.stopReason
          currentResult.errorMessage = eventMessage.errorMessage
          currentResult.activeTool = undefined

          const text = extractAssistantText(eventMessage)
          if (text) lastAssistantOutput = text

          emitUpdate()
        }

        let proc: ChildProcess
        const finish = (result: { code: number | null; signal: NodeJS.Signals | null; spawnError?: Error }) => {
          if (settled) return
          settled = true
          closed = true
          if (killTimer) clearTimeout(killTimer)
          if (signal) signal.removeEventListener('abort', abortProcess)
          resolveOutcome(result)
        }

        const abortProcess = () => {
          if (closed || exited || proc.exitCode !== null || proc.signalCode !== null) return
          wasAborted = true
          try {
            proc.kill('SIGTERM')
          } catch {
            // ignore
          }
          killTimer = setTimeout(() => {
            if (!closed && !exited) {
              try {
                proc.kill('SIGKILL')
              } catch {
                // ignore
              }
            }
          }, SIGKILL_GRACE_MS)
        }

        const spawnOptions: SpawnOptions = {
          cwd: resolvedAgent.cwd,
          env,
          shell: false,
          stdio: ['ignore', 'pipe', 'pipe']
        }

        try {
          proc = runtimeDeps?.spawnProcess
            ? runtimeDeps.spawnProcess(invocation.command, invocation.args, spawnOptions)
            : defaultSpawnProcess(invocation.command, invocation.args, spawnOptions, invocation.useCmdShim)
        } catch (error) {
          finish({
            code: null,
            signal: null,
            spawnError: error instanceof Error ? error : new Error(String(error))
          })
          return
        }

        proc.stdout?.on('data', (data: Buffer | string) => {
          const decoded = typeof data === 'string' ? data : stdoutDecoder.write(data)
          const lines = decoded.split('\n')
          lines[0] = buffer + (lines[0] ?? '')
          buffer = lines.pop() ?? ''
          for (const line of lines) processLine(line)
        })
        proc.stderr?.on('data', (data: Buffer | string) => {
          appendStderr(typeof data === 'string' ? data : stderrDecoder.write(data))
        })
        proc.on('exit', () => {
          exited = true
        })
        proc.on('close', (code, terminationSignal) => {
          const trailingOut = stdoutDecoder.end()
          if (trailingOut) buffer += trailingOut
          if (buffer.trim()) processLine(buffer)
          appendStderr(stderrDecoder.end())
          finish({ code, signal: terminationSignal })
        })
        proc.on('error', error => {
          finish({ code: null, signal: null, spawnError: error })
        })

        if (signal) {
          if (signal.aborted) abortProcess()
          else signal.addEventListener('abort', abortProcess, { once: true })
        }
      }
    )

    currentResult.exitCode = outcome.code
    currentResult.terminationSignal = outcome.signal ?? undefined
    currentResult.activeTool = undefined

    if (wasAborted) {
      currentResult.status = 'aborted'
      currentResult.errorMessage ||= 'Subagent was aborted'
    } else if (outcome.spawnError) {
      currentResult.status = 'failed'
      currentResult.errorMessage = `Failed to spawn subagent: ${outcome.spawnError.message}`
    } else if (outcome.signal) {
      currentResult.status = 'failed'
      currentResult.errorMessage ||= `Subagent terminated by signal ${outcome.signal}`
    } else if (outcome.code !== 0) {
      currentResult.status = 'failed'
      currentResult.errorMessage ||= `Subagent exited with code ${outcome.code}`
    } else if (currentResult.stopReason === 'aborted') {
      currentResult.status = 'aborted'
    } else if (currentResult.stopReason === 'error') {
      currentResult.status = 'failed'
    } else {
      currentResult.status = 'completed'
    }

    return { result: cloneResult(currentResult), output: lastAssistantOutput }
  } finally {
    if (tmpPromptDir) {
      try {
        rmSync(tmpPromptDir, { recursive: true, force: true })
      } catch {
        // ignore
      }
    }
  }
}

function normalizeToolsList(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const tools = raw
    .filter((t): t is string => typeof t === 'string')
    .map(t => t.trim())
    .filter(Boolean)
  return tools.length > 0 ? tools : undefined
}

interface NormalizedTaskItem {
  agent: string
  task: string
  cwd?: string
  overrides: TaskOverrides
}

function normalizeTaskItems(
  rawItems: unknown,
  fieldName: 'tasks' | 'chain',
  defaults: TaskOverrides
): { items: NormalizedTaskItem[]; error?: string } {
  if (rawItems === undefined) return { items: [] }
  if (!Array.isArray(rawItems)) {
    return { items: [], error: `Invalid "${fieldName}" parameter: expected an array.` }
  }
  const items: NormalizedTaskItem[] = []
  for (let i = 0; i < rawItems.length; i++) {
    const raw = rawItems[i]
    if (!raw || typeof raw !== 'object') {
      return { items: [], error: `Invalid item at ${fieldName}[${i}]: expected an object with a non-empty "task".` }
    }
    const record = raw as Record<string, unknown>
    const task = typeof record.task === 'string' ? record.task.trim() : ''
    if (!task) {
      return { items: [], error: `Invalid item at ${fieldName}[${i}]: "task" must be a non-empty string.` }
    }
    const agent = typeof record.agent === 'string' && record.agent.trim() ? record.agent.trim() : DEFAULT_SUBAGENT_NAME
    const cwd = typeof record.cwd === 'string' ? record.cwd : undefined
    const model = typeof record.model === 'string' && record.model.trim() ? record.model.trim() : defaults.model
    const thinking =
      typeof record.thinking === 'string' && record.thinking.trim() ? record.thinking.trim() : defaults.thinking
    const tools = normalizeToolsList(record.tools) ?? defaults.tools
    const systemPrompt =
      typeof record.systemPrompt === 'string' && record.systemPrompt.trim()
        ? record.systemPrompt.trim()
        : defaults.systemPrompt
    items.push({
      agent,
      task,
      cwd,
      overrides: { model, thinking, tools, systemPrompt }
    })
  }
  return { items }
}

function buildSubagentToolDescription(userAgents: readonly AgentConfig[]): string {
  let availability: string
  if (userAgents.length === 0) {
    availability = `Available agents: "${DEFAULT_SUBAGENT_NAME}" (built-in; no custom user agents configured). Omit "agent" or pass "${DEFAULT_SUBAGENT_NAME}" directly—do not search ~/.pi or .pi directories for agent files.`
  } else {
    const listed = formatAgentList([...userAgents], 8)
    const extra = listed.remaining > 0 ? ` (+${listed.remaining} more)` : ''
    availability = `Available agents: ${DEFAULT_SUBAGENT_NAME} (builtin); ${listed.text}${extra}. Omit "agent" for "${DEFAULT_SUBAGENT_NAME}"—do not search ~/.pi or .pi directories for agent files unless explicitly asked.`
  }

  return [
    'Delegate tasks to isolated subagents (provided by the pi-acp built-in subagent extension).',
    'Modes: single ({ agent?, task }), parallel ({ tasks: [...] }), chain ({ chain: [...] } with {previous} placeholder).',
    availability,
    'Supports optional per-call or per-task model ("provider/id"), thinking (off|minimal|low|medium|high|xhigh|max), tools, and systemPrompt overrides; omitted model/thinking inherit current session defaults.'
  ].join(' ')
}

export function registerSubagentExtension(pi: SubagentExtensionAPI, runtimeDeps?: SubagentRuntimeDeps): void {
  const baseEnv = runtimeDeps?.env ?? process.env
  if (baseEnv[PI_ACP_SUBAGENT_ENV] === '1') return

  if (pi.events && typeof pi.events === 'object') {
    if (REGISTERED_EVENT_BUSES.has(pi.events)) return
    REGISTERED_EVENT_BUSES.add(pi.events)
  }

  const startupUserAgents = discoverUserAgents(baseEnv)

  pi.on('tool_result', event => {
    if (event.toolName !== SUBAGENT_TOOL_NAME) return
    const details = event.details as SubagentDetails | undefined
    if (details?.isError) return { isError: true }
  })

  pi.registerTool({
    name: SUBAGENT_TOOL_NAME,
    label: 'Subagent',
    description: buildSubagentToolDescription(startupUserAgents),
    promptSnippet: `Delegate focused tasks to isolated subagents (default: built-in "${DEFAULT_SUBAGENT_NAME}"; single, parallel, or chain)`,
    parameters: SUBAGENT_PARAMETERS,

    async execute(_toolCallId, params, signal, onUpdate, ctx): Promise<SubagentToolResult> {
      const env = runtimeDeps?.env ?? process.env
      const rawScope = params.agentScope
      const agentScope: AgentScope =
        rawScope === 'project' || rawScope === 'both' || rawScope === 'user' ? rawScope : 'user'
      const confirmProjectAgents = typeof params.confirmProjectAgents === 'boolean' ? params.confirmProjectAgents : true

      const dispatchModel = resolveDispatchModel(ctx)
      const dispatchThinking = resolveDispatchThinking(pi, ctx)
      const policy = queryParentPolicy(pi, ctx.cwd)
      const discovery = discoverAgents(ctx.cwd, agentScope, env)
      const availableAgents = mergeWithBuiltinAgents(discovery.agents)

      const makeDetails =
        (execMode: 'single' | 'parallel' | 'chain', forceError = false) =>
        (results: SingleResult[]): SubagentDetails => ({
          mode: execMode,
          results: results.map(cloneResult),
          isError: forceError || results.some(isFailedResult),
          ...(policy ? { inheritedPolicyMode: policy.mode } : {})
        })

      const topOverrides: TaskOverrides = {
        model: typeof params.model === 'string' && params.model.trim() ? params.model.trim() : undefined,
        thinking: typeof params.thinking === 'string' && params.thinking.trim() ? params.thinking.trim() : undefined,
        tools: normalizeToolsList(params.tools),
        systemPrompt:
          typeof params.systemPrompt === 'string' && params.systemPrompt.trim() ? params.systemPrompt.trim() : undefined
      }

      const parsedChain = normalizeTaskItems(params.chain, 'chain', topOverrides)
      if (parsedChain.error) {
        return {
          content: [{ type: 'text', text: parsedChain.error }],
          details: makeDetails('chain', true)([]),
          isError: true
        }
      }
      const parsedTasks = normalizeTaskItems(params.tasks, 'tasks', topOverrides)
      if (parsedTasks.error) {
        return {
          content: [{ type: 'text', text: parsedTasks.error }],
          details: makeDetails('parallel', true)([]),
          isError: true
        }
      }

      const chainItems = parsedChain.items
      const taskItems = parsedTasks.items
      const singleTask = typeof params.task === 'string' ? params.task.trim() : ''
      const singleAgent =
        typeof params.agent === 'string' && params.agent.trim() ? params.agent.trim() : DEFAULT_SUBAGENT_NAME
      const singleCwd = typeof params.cwd === 'string' ? params.cwd : undefined

      const hasChain = chainItems.length > 0
      const hasTasks = taskItems.length > 0
      const hasSingle = Boolean(singleTask)
      const modeCount = Number(hasChain) + Number(hasTasks) + Number(hasSingle)

      if (modeCount !== 1) {
        const available = availableAgents.map(a => `${a.name} (${a.source})`).join(', ') || 'none'
        return {
          content: [
            {
              type: 'text',
              text: `Invalid parameters. Provide exactly one mode (single, parallel tasks, or chain).\nAvailable agents: ${available}`
            }
          ],
          details: makeDetails('single', true)([]),
          isError: true
        }
      }

      const resolvedChain = chainItems.map(step => resolveAgent(ctx.cwd, agentScope, step.agent, step.cwd, env))
      const resolvedTasks = taskItems.map(task => resolveAgent(ctx.cwd, agentScope, task.agent, task.cwd, env))
      const resolvedSingle = hasSingle ? resolveAgent(ctx.cwd, agentScope, singleAgent, singleCwd, env) : undefined
      const selectedAgents = hasChain
        ? resolvedChain
        : hasTasks
          ? resolvedTasks
          : resolvedSingle
            ? [resolvedSingle]
            : []
      const execMode: 'single' | 'parallel' | 'chain' = hasChain ? 'chain' : hasTasks ? 'parallel' : 'single'

      const cwdViolation = validateTaskCwdsAgainstPolicy(ctx.cwd, policy, selectedAgents)
      if (cwdViolation) {
        return {
          content: [{ type: 'text', text: cwdViolation }],
          details: makeDetails(execMode, true)([]),
          isError: true
        }
      }

      if ((agentScope === 'project' || agentScope === 'both') && confirmProjectAgents) {
        const projectAgentsByPath = new Map<string, AgentConfig>()
        for (const resolved of selectedAgents) {
          if (resolved.agent?.source === 'project') {
            projectAgentsByPath.set(resolved.agent.filePath, resolved.agent)
          }
        }

        let trustedDir: string | undefined
        if (ctx.isProjectTrusted?.() && discovery.projectAgentsDir) {
          try {
            trustedDir = realpathSync(discovery.projectAgentsDir)
          } catch {
            trustedDir = undefined
          }
        }

        const unapproved = Array.from(projectAgentsByPath.values()).filter(agent => {
          if (!trustedDir) return true
          try {
            return realpathSync(dirname(agent.filePath)) !== trustedDir
          } catch {
            return true
          }
        })

        if (unapproved.length > 0) {
          if (!ctx.hasUI) {
            return {
              content: [
                {
                  type: 'text',
                  text: 'Canceled: project-local agents require interactive approval, but UI is unavailable. Trust the project or explicitly pass confirmProjectAgents: false for trusted repositories.'
                }
              ],
              details: makeDetails(execMode, true)([]),
              isError: true
            }
          }
          const ok = await confirmProjectLocalAgents(ctx, unapproved)
          if (!ok) {
            return {
              content: [{ type: 'text', text: 'Canceled: project-local agents not approved.' }],
              details: makeDetails(execMode, true)([]),
              isError: true
            }
          }
        }
      }

      if (hasChain) {
        const results: SingleResult[] = []
        let previousOutput = ''

        for (let i = 0; i < chainItems.length; i++) {
          const step = chainItems[i]
          const stepTask = step.task.replace(/\{previous\}/g, previousOutput)
          const stepPrefix = `[Step ${i + 1}/${chainItems.length}] `

          const chainUpdate = onUpdate
            ? (partial: SubagentToolResult) => {
                const current = partial.details?.results[0]
                if (current) {
                  const text = partial.content[0]?.text ?? ''
                  onUpdate({
                    content: [{ type: 'text', text: text ? `${stepPrefix}${text}` : stepPrefix.trim() }],
                    details: makeDetails('chain')([...results, current])
                  })
                }
              }
            : undefined

          const outcome = await runSingleAgent({
            dispatchModel,
            dispatchThinking,
            policy,
            resolvedAgent: resolvedChain[i],
            agentName: step.agent,
            task: stepTask,
            overrides: step.overrides,
            step: i + 1,
            signal,
            onUpdate: chainUpdate,
            makeDetails: makeDetails('chain'),
            runtimeDeps
          })
          results.push(outcome.result)

          if (isFailedResult(outcome.result)) {
            const errorMsg = getResultOutput(outcome)
            const details = makeDetails('chain')(results)
            return {
              content: [
                {
                  type: 'text',
                  text: truncateModelOutput(`Chain stopped at step ${i + 1} (${step.agent}): ${errorMsg}`)
                }
              ],
              details,
              isError: true
            }
          }

          previousOutput = outcome.output
        }

        return {
          content: [{ type: 'text', text: truncateModelOutput(previousOutput || '(no output)') }],
          details: makeDetails('chain')(results)
        }
      }

      if (hasTasks) {
        if (taskItems.length > MAX_PARALLEL_TASKS) {
          return {
            content: [
              {
                type: 'text',
                text: `Too many parallel tasks (${taskItems.length}). Max is ${MAX_PARALLEL_TASKS}.`
              }
            ],
            details: makeDetails('parallel', true)([]),
            isError: true
          }
        }

        const allResults: SingleResult[] = taskItems.map(item => ({
          agent: item.agent,
          agentSource: 'unknown',
          task: item.task,
          status: 'pending',
          exitCode: null,
          stderr: '',
          usage: emptyUsage()
        }))

        const emitParallelUpdate = () => {
          onUpdate?.({
            content: [{ type: 'text', text: formatParallelProgress(allResults) }],
            details: makeDetails('parallel')(allResults)
          })
        }

        const outcomes = await mapWithConcurrencyLimit(taskItems, MAX_CONCURRENCY, async (item, index) => {
          const outcome = await runSingleAgent({
            dispatchModel,
            dispatchThinking,
            policy,
            resolvedAgent: resolvedTasks[index],
            agentName: item.agent,
            task: item.task,
            overrides: item.overrides,
            signal,
            onUpdate: partial => {
              const first = partial.details?.results[0]
              if (first) {
                allResults[index] = first
                emitParallelUpdate()
              }
            },
            makeDetails: makeDetails('parallel'),
            runtimeDeps
          })
          allResults[index] = outcome.result
          emitParallelUpdate()
          return outcome
        })

        const results = outcomes.map(o => o.result)
        const details = makeDetails('parallel')(results)
        const successCount = results.filter(r => !isFailedResult(r)).length
        const summaries = outcomes.map(o => {
          const r = o.result
          const output = truncateParallelOutput(getResultOutput(o))
          const status =
            isFailedResult(r) && r.stopReason && r.stopReason !== 'end' ? `${r.status} (${r.stopReason})` : r.status
          return `### [${r.agent}] ${status}\n\n${output}`
        })
        return {
          content: [
            {
              type: 'text',
              text: `Parallel: ${successCount}/${results.length} succeeded\n\n${summaries.join('\n\n---\n\n')}`
            }
          ],
          details,
          ...(details.isError ? { isError: true } : {})
        }
      }

      if (resolvedSingle) {
        const outcome = await runSingleAgent({
          dispatchModel,
          dispatchThinking,
          policy,
          resolvedAgent: resolvedSingle,
          agentName: singleAgent,
          task: singleTask,
          overrides: topOverrides,
          signal,
          onUpdate,
          makeDetails: makeDetails('single'),
          runtimeDeps
        })
        const details = makeDetails('single')([outcome.result])
        if (isFailedResult(outcome.result)) {
          const errorMsg = getResultOutput(outcome)
          return {
            content: [
              {
                type: 'text',
                text: truncateModelOutput(`Agent ${outcome.result.stopReason || outcome.result.status}: ${errorMsg}`)
              }
            ],
            details,
            isError: true
          }
        }
        return {
          content: [{ type: 'text', text: truncateModelOutput(outcome.output || '(no output)') }],
          details
        }
      }

      return {
        content: [{ type: 'text', text: 'Invalid parameters.' }],
        details: makeDetails('single', true)([]),
        isError: true
      }
    }
  })
}

export default function subagentExtension(pi: SubagentExtensionAPI): void {
  registerSubagentExtension(pi)
}
