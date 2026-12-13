import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  buildBypassTransitionReminder,
  buildPlanFilePath,
  buildPlanModeReminder,
  checkPlanBashCommand,
  checkWorkspacePathAccess,
  extractPlanSteps,
  findExternalPathInShellCommand,
  isPlanFilePath,
  isSameResolvedPath,
  normalizeToolTargetPath,
  resolveAllowedDirsFromEnv,
  type PlanExecutionMode
} from './plan-utils.js'

export const ACP_MODE_STATUS_KEY = 'acp-mode'
export const PLAN_ENTRY_TYPE = 'acp-plan-mode'
export const PLAN_CONTEXT_CUSTOM_TYPE = 'acp-plan-mode-context'
export const PLAN_EXIT_CONTEXT_CUSTOM_TYPE = 'acp-plan-mode-exit-context'
export const ASK_USER_QUESTION_TOOL_NAME = 'ask_user_question'
export const EXIT_PLAN_MODE_TOOL_NAME = 'exit_plan_mode'
export const EXECUTE_PLAN_ACCEPT_EDITS_OPTION = 'Approve & execute (Accept Edits)'
export const EXECUTE_PLAN_BYPASS_OPTION = 'Approve & execute (Bypass Permissions)'
export const EXECUTE_PLAN_OPTION = EXECUTE_PLAN_BYPASS_OPTION
export const EXECUTE_PLAN_ASK_OPTION = 'Approve & execute (Ask before writes)'
export const STAY_IN_PLAN_OPTION = 'No, stay in Plan mode'
export const ALLOW_ONCE_OPTION = 'Allow once'
export const ALLOW_EXTERNAL_DIR_OPTION = 'Allow directory for session'
export const ALLOW_ACCEPT_EDITS_OPTION = 'Allow workspace edits (Accept Edits)'
export const ALLOW_SESSION_BYPASS_OPTION = 'Allow all (Bypass Permissions)'
export const REJECT_ACTION_OPTION = 'No, reject'
export const CANCEL_QUESTION_OPTION = 'Cancel — reply in chat instead'
export const ASK_FORM_INPUT_TITLE = '__pi_acp_ask_user_question_v1__'
export const ASK_FORM_FALLBACK_TOKEN = '__pi_acp_ask_fallback__'
export const ACP_PLAN_POLICY_QUERY_EVENT = 'acp-plan-mode:query-policy'
export const PI_ACP_SUBAGENT_ENV = 'PI_ACP_SUBAGENT'

export interface AcpPlanPolicySnapshot {
  mode: PlanExecutionMode
  allowedDirs: string[]
  extensionPath?: string
}

interface PiDialogOptions {
  signal?: AbortSignal
}

interface PiExtensionUI {
  select(title: string, options: string[], opts?: PiDialogOptions): Promise<string | undefined>
  input?(title: string, placeholder?: string, opts?: PiDialogOptions): Promise<string | undefined>
  notify(message: string, type?: 'info' | 'warning' | 'error'): void
  setStatus(key: string, text: string | undefined): void
}

interface PiSessionEntry {
  type: string
  customType?: string
  data?: unknown
}

export interface PiExtensionContext {
  hasUI: boolean
  mode?: 'tui' | 'rpc' | 'json' | 'print'
  cwd?: string
  signal?: AbortSignal
  ui: PiExtensionUI
  sessionManager: {
    getBranch?: () => PiSessionEntry[]
    getEntries?: () => PiSessionEntry[]
    getSessionId?: () => string
    getSessionFile?: () => string | undefined
  }
}

interface PiMessageBlock {
  type?: string
  text?: string
}

interface PiAgentMessage {
  role?: string
  customType?: string
  stopReason?: string
  content?: unknown
}

interface PiToolCallEvent {
  toolName: string
  input: Record<string, unknown>
}

interface PiUserBashEvent {
  command: string
}

interface PiBeforeAgentStartEvent {
  messageType?: 'user' | 'custom'
}

interface PiCustomMessageDraft {
  type: 'custom_message'
  customType: string
  content: string
  display: boolean
}

interface PiAgentBeforeSettleEvent {
  outcome: 'completed' | 'aborted' | 'error'
  entries: unknown[]
  continue: boolean
  context: {
    contextMessages: PiAgentMessage[]
  }
}

interface PiAgentBeforeSettleResult {
  entries?: unknown[]
  continue?: boolean
}

export interface PiToolResult {
  content: Array<{ type: 'text'; text: string }>
  details?: unknown
  isError?: boolean
}

export interface PiToolDefinition {
  name: string
  label: string
  description: string
  promptSnippet?: string
  promptGuidelines?: string[]
  parameters: Record<string, unknown>
  exposure?: 'direct' | 'model-only' | 'codemode' | 'deferred' | 'hidden'
  executionMode?: 'sequential' | 'parallel'
  execute(
    toolCallId: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate: unknown,
    ctx: PiExtensionContext
  ): Promise<PiToolResult>
}

export interface PiExtensionAPI {
  on(
    event: 'session_start' | 'session_switch' | 'session_tree' | 'session_compact' | 'agent_start',
    handler: (event: unknown, ctx: PiExtensionContext) => Promise<void> | void
  ): void
  on(
    event: 'tool_call',
    handler: (
      event: PiToolCallEvent,
      ctx: PiExtensionContext
    ) => Promise<{ block?: boolean; reason?: string } | void> | { block?: boolean; reason?: string } | void
  ): void
  on(
    event: 'user_bash',
    handler: (
      event: PiUserBashEvent,
      ctx: PiExtensionContext
    ) => Promise<{ result: { output: string; exitCode: number; cancelled: boolean; truncated: boolean } } | void> | void
  ): void
  on(
    event: 'before_agent_start',
    handler: (
      event: PiBeforeAgentStartEvent,
      ctx: PiExtensionContext
    ) =>
      | Promise<{ message: { customType: string; content: string; display: boolean } } | void>
      | { message: { customType: string; content: string; display: boolean } }
      | void
  ): void
  on(
    event: 'agent_before_settle',
    handler: (
      event: PiAgentBeforeSettleEvent,
      ctx: PiExtensionContext
    ) => Promise<PiAgentBeforeSettleResult | void> | PiAgentBeforeSettleResult | void
  ): void
  registerFlag(name: string, options: { description: string; type: 'boolean'; default?: boolean }): void
  getFlag(name: string): unknown
  registerCommand(
    name: string,
    options: {
      description: string
      handler: (args: string, ctx: PiExtensionContext) => Promise<void> | void
    }
  ): void
  registerTool(tool: PiToolDefinition): void
  appendEntry(customType: string, data?: unknown): void
  events?: {
    on(event: string, handler: (data: unknown) => void): void
    emit?(event: string, data: unknown): void
  }
}

interface PersistedPlanState {
  mode?: unknown
  planFilePath?: unknown
  allowedDirs?: unknown
  pendingExitPlanReminder?: unknown
  pendingBypassReminder?: unknown
}

interface QuestionOptionInput {
  label: string
  description?: string
}

interface QuestionInput {
  question: string
  header?: string
  multiSelect?: boolean
  options: QuestionOptionInput[]
}

const ASK_USER_QUESTION_PARAMETERS: Record<string, unknown> = {
  type: 'object',
  properties: {
    questions: {
      type: 'array',
      minItems: 1,
      maxItems: 4,
      description: 'Structured clarifying questions to present to the user sequentially (1-4 questions).',
      items: {
        type: 'object',
        properties: {
          question: {
            type: 'string',
            description: 'Complete clarifying question text ending with a question mark.'
          },
          header: {
            type: 'string',
            description: 'Short topic label shown in parentheses/brackets (e.g. "Duration", "Scope").'
          },
          multiSelect: {
            type: 'boolean',
            description: 'Set true to allow selecting multiple options (UI presents checkboxes when supported).'
          },
          options: {
            type: 'array',
            minItems: 2,
            maxItems: 6,
            description:
              'Available choices (do not include an "Other" option; free-text input is added automatically).',
            items: {
              type: 'object',
              properties: {
                label: { type: 'string', description: 'Concise choice label shown to the user.' },
                description: { type: 'string', description: 'Brief explanation of trade-offs or scope.' }
              },
              required: ['label']
            }
          }
        },
        required: ['question', 'options']
      }
    }
  },
  required: ['questions']
}

const EXIT_PLAN_MODE_PARAMETERS: Record<string, unknown> = {
  type: 'object',
  properties: {
    summary: {
      type: 'string',
      description: 'Concise summary of the plan written to the plan file.'
    },
    plan: {
      type: 'string',
      description: 'Optional markdown plan content to write or update in the plan file before requesting approval.'
    }
  }
}

function getAssistantText(message: PiAgentMessage): string {
  if (!Array.isArray(message.content)) return ''
  return (message.content as PiMessageBlock[])
    .filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text as string)
    .join('\n')
}

function hasToolCallBlock(message: PiAgentMessage): boolean {
  if (!Array.isArray(message.content)) return false
  return (message.content as PiMessageBlock[]).some(block => block?.type === 'toolCall')
}

function hasNonEmptyFile(filePath: string): boolean {
  try {
    return readFileSync(filePath, 'utf8').trim().length > 0
  } catch {
    return false
  }
}

function getToolPathInput(input: Record<string, unknown>): string {
  if (typeof input.path === 'string') return input.path
  if (typeof input.file_path === 'string') return input.file_path
  return ''
}

function parseQuestions(raw: unknown): QuestionInput[] {
  if (!Array.isArray(raw)) return []
  const parsed: QuestionInput[] = []

  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const record = item as Record<string, unknown>
    const question = typeof record.question === 'string' ? record.question.trim() : ''
    if (!question || !Array.isArray(record.options)) continue

    const options: QuestionOptionInput[] = []
    for (const rawOption of record.options) {
      if (!rawOption || typeof rawOption !== 'object') continue
      const opt = rawOption as Record<string, unknown>
      const label = typeof opt.label === 'string' ? opt.label.trim() : ''
      if (!label) continue
      const description = typeof opt.description === 'string' ? opt.description.trim() : undefined
      options.push({ label, ...(description ? { description } : {}) })
    }

    if (options.length === 0) continue
    const header = typeof record.header === 'string' ? record.header.trim() : undefined
    parsed.push({
      question,
      ...(header ? { header } : {}),
      ...(typeof record.multiSelect === 'boolean' ? { multiSelect: record.multiSelect } : {}),
      options
    })
  }

  return parsed
}

function truncateSingleLine(text: string, maxLen = 160, fallback = ''): string {
  const collapsed = text.replace(/\s+/g, ' ').trim()
  if (!collapsed) return fallback
  return collapsed.length > maxLen ? `${collapsed.slice(0, maxLen - 3)}...` : collapsed
}

function textResult(text: string, opts?: { isError?: boolean; details?: unknown }): PiToolResult {
  return {
    content: [{ type: 'text', text }],
    ...(opts?.isError ? { isError: true } : {}),
    ...(opts?.details !== undefined ? { details: opts.details } : {})
  }
}

function formatCollectedAnswers(answers: Array<{ label: string; answer: string }>): string {
  return answers.map(entry => `- ${entry.label}: ${entry.answer}`).join('\n')
}

function foldFormAnswers(
  questions: readonly QuestionInput[],
  content: Record<string, unknown>
): Array<{ label: string; answer: string }> {
  const answers: Array<{ label: string; answer: string }> = []
  questions.forEach((q, i) => {
    const label = q.header || q.question
    const rawOther = content[`q_${i}_other`]
    const other = typeof rawOther === 'string' ? rawOther.trim() : ''

    if (q.multiSelect) {
      const rawPicked = content[`q_${i}`]
      const items = Array.isArray(rawPicked)
        ? rawPicked.filter((v): v is string => typeof v === 'string' && v.trim().length > 0).map(v => v.trim())
        : []
      if (other && !items.includes(other)) {
        items.push(other)
      }
      if (items.length > 0) {
        answers.push({ label, answer: items.join(', ') })
      }
      return
    }

    const rawPicked = content[`q_${i}`]
    const picked = typeof rawPicked === 'string' ? rawPicked.trim() : ''
    if (picked && other) {
      answers.push({ label, answer: `${picked} (note: ${other})` })
    } else if (picked || other) {
      answers.push({ label, answer: picked || other })
    }
  })
  return answers
}

export default function acpPlanModeExtension(pi: PiExtensionAPI): void {
  const isSubagentProcess = process.env[PI_ACP_SUBAGENT_ENV] === '1'
  let mode: PlanExecutionMode = 'bypassPermissions'
  let planFilePath: string | undefined
  let allowedDirs: string[] = []
  let lastKnownCwd: string | undefined
  let planReminderSentInMode = false
  let hasUnclosedPlanReminder = false
  let pendingExitPlanReminder = false
  let suppressAgentEndApprovalInRun = false
  let planFileWrittenInRun = false
  let askApprovalQueue: Promise<void> = Promise.resolve()

  function resolveSelfExtensionPath(): string | undefined {
    try {
      const candidate = fileURLToPath(import.meta.url)
      return existsSync(candidate) ? candidate : undefined
    } catch {
      return undefined
    }
  }

  pi.events?.on(ACP_PLAN_POLICY_QUERY_EVENT, data => {
    if (!data || typeof data !== 'object') return
    const record = data as { cwd?: unknown; reply?: unknown }
    if (typeof record.reply !== 'function') return
    const queryCwd = typeof record.cwd === 'string' && record.cwd.trim() ? record.cwd : (lastKnownCwd ?? process.cwd())
    const effective = getEffectiveAllowedDirs(queryCwd)
    const deduped: string[] = []
    for (const dir of effective) {
      if (!deduped.some(existing => isSameResolvedPath(existing, dir))) deduped.push(dir)
    }
    const selfExtensionPath = resolveSelfExtensionPath()
    ;(record.reply as (snapshot: AcpPlanPolicySnapshot) => void)({
      mode,
      allowedDirs: deduped,
      ...(selfExtensionPath ? { extensionPath: selfExtensionPath } : {})
    })
  })

  function ensurePlanFilePath(ctx: PiExtensionContext): string {
    if (!planFilePath) {
      planFilePath = buildPlanFilePath(ctx.sessionManager.getSessionId?.())
    }
    return planFilePath
  }

  function getKnownPlanFilePath(ctx: PiExtensionContext): string | undefined {
    if (planFilePath) return planFilePath
    const sessionId = ctx.sessionManager.getSessionId?.()
    return typeof sessionId === 'string' && sessionId.trim() ? buildPlanFilePath(sessionId) : undefined
  }

  function stripArgQuotes(raw: string): string {
    const trimmed = raw.trim()
    if (
      trimmed.length >= 2 &&
      ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'")))
    ) {
      return trimmed.slice(1, -1).trim()
    }
    return trimmed
  }

  function getEffectiveAllowedDirs(cwd: string): string[] {
    return [...resolveAllowedDirsFromEnv(cwd), ...allowedDirs]
  }

  function addAllowedDir(
    rawDir: string,
    cwd: string
  ): { ok: true; dir: string; added: boolean } | { ok: false; error: string } {
    const cleaned = stripArgQuotes(rawDir)
    if (!cleaned) {
      return { ok: false, error: 'Usage: /add-dir <path> | list | remove <path> | clear' }
    }
    const resolved = normalizeToolTargetPath(cleaned, cwd)
    if (existsSync(resolved)) {
      try {
        if (!statSync(resolved).isDirectory()) {
          return { ok: false, error: `Not a directory: ${resolved}` }
        }
      } catch {
        // Ignore stat error and treat the resolved target as a directory entry.
      }
    }
    if (allowedDirs.some(existing => isSameResolvedPath(existing, resolved))) {
      return { ok: true, dir: resolved, added: false }
    }
    allowedDirs.push(resolved)
    persistState()
    return { ok: true, dir: resolved, added: true }
  }

  function persistState(): void {
    pi.appendEntry(PLAN_ENTRY_TYPE, {
      mode,
      ...(planFilePath ? { planFilePath } : {}),
      ...(allowedDirs.length > 0 ? { allowedDirs: [...allowedDirs] } : {}),
      ...(pendingExitPlanReminder ? { pendingExitPlanReminder: true } : {})
    })
  }

  function formatStatusSummary(ctx: PiExtensionContext): string {
    if (mode === 'plan') {
      return `Current mode: Plan (read-only; plan file: ${ensurePlanFilePath(ctx)})`
    }
    if (mode === 'ask') {
      return 'Current mode: Ask (auto-read workspace; confirm writes, commands, and external paths)'
    }
    if (mode === 'acceptEdits') {
      return 'Current mode: Accept Edits (auto-read/write workspace; confirm commands and external paths)'
    }
    return 'Current mode: Bypass Permissions (allow all without prompts)'
  }

  function withAskApprovalLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = askApprovalQueue.then(fn, fn)
    askApprovalQueue = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }

  function requestAskApproval(
    params: {
      promptTitle: string
      rejectReason: string
      headlessReason: string
      allowInAcceptEdits?: boolean
    },
    ctx: PiExtensionContext
  ): Promise<{ block?: boolean; reason?: string } | void> {
    return withAskApprovalLock(async () => {
      if (mode === 'bypassPermissions') return
      if (params.allowInAcceptEdits && mode === 'acceptEdits') return
      if (!ctx.hasUI) {
        return { block: true, reason: params.headlessReason }
      }
      if (ctx.signal?.aborted) {
        return { block: true, reason: params.rejectReason }
      }
      const options = params.allowInAcceptEdits
        ? [ALLOW_ONCE_OPTION, ALLOW_ACCEPT_EDITS_OPTION, ALLOW_SESSION_BYPASS_OPTION, REJECT_ACTION_OPTION]
        : [ALLOW_ONCE_OPTION, ALLOW_SESSION_BYPASS_OPTION, REJECT_ACTION_OPTION]
      const choice = await ctx.ui.select(params.promptTitle, options, ctx.signal ? { signal: ctx.signal } : undefined)
      if (ctx.signal?.aborted) {
        return { block: true, reason: params.rejectReason }
      }
      if (choice === ALLOW_ONCE_OPTION) return
      if (choice === ALLOW_ACCEPT_EDITS_OPTION && params.allowInAcceptEdits) {
        setMode('acceptEdits', ctx, { notify: false })
        return
      }
      if (choice === ALLOW_SESSION_BYPASS_OPTION) {
        setMode('bypassPermissions', ctx, { notify: false })
        return
      }
      return { block: true, reason: params.rejectReason }
    })
  }

  function requestExternalPathApproval(
    params: {
      promptTitle: string
      rejectReason: string
      headlessReason: string
      suggestedDir: string | null
      cwd: string
      recheck: () => boolean
    },
    ctx: PiExtensionContext
  ): Promise<{ block?: boolean; reason?: string } | void> {
    return withAskApprovalLock(async () => {
      if (mode === 'bypassPermissions') return
      if (params.recheck()) return
      if (!ctx.hasUI) {
        return { block: true, reason: params.headlessReason }
      }
      if (ctx.signal?.aborted) {
        return { block: true, reason: params.rejectReason }
      }
      const options = params.suggestedDir
        ? [ALLOW_ONCE_OPTION, ALLOW_EXTERNAL_DIR_OPTION, REJECT_ACTION_OPTION]
        : [ALLOW_ONCE_OPTION, REJECT_ACTION_OPTION]
      const choice = await ctx.ui.select(params.promptTitle, options, ctx.signal ? { signal: ctx.signal } : undefined)
      if (ctx.signal?.aborted) {
        return { block: true, reason: params.rejectReason }
      }
      if (choice === ALLOW_ONCE_OPTION) return
      if (choice === ALLOW_EXTERNAL_DIR_OPTION && params.suggestedDir) {
        addAllowedDir(params.suggestedDir, params.cwd)
        return
      }
      return { block: true, reason: params.rejectReason }
    })
  }

  // Keep the declared tool list and system prompt constant across mode switches (and never
  // filter prior context messages) so providers retain their prefix prompt cache across all modes.
  function setMode(
    nextMode: PlanExecutionMode,
    ctx: PiExtensionContext,
    opts?: { notify?: boolean; exitedViaTool?: boolean }
  ): void {
    const prevMode = mode
    const changed = nextMode !== mode
    mode = nextMode

    if (nextMode === 'plan') {
      ensurePlanFilePath(ctx)
      if (changed) {
        planReminderSentInMode = false
        pendingExitPlanReminder = false
      }
    } else if (changed && prevMode === 'plan') {
      planReminderSentInMode = false
      if (opts?.exitedViaTool) {
        pendingExitPlanReminder = false
        hasUnclosedPlanReminder = false
      } else {
        pendingExitPlanReminder = hasUnclosedPlanReminder
      }
    }

    if (changed) {
      persistState()
    }

    ctx.ui.setStatus(ACP_MODE_STATUS_KEY, mode)

    if (opts?.notify) {
      const msg =
        mode === 'plan'
          ? `Plan mode enabled (plan file: ${ensurePlanFilePath(ctx)}).`
          : mode === 'ask'
            ? 'Ask mode enabled (auto-read workspace; confirm writes, commands, and external paths).'
            : mode === 'acceptEdits'
              ? 'Accept Edits mode enabled (auto-read/write workspace; confirm commands and external paths).'
              : 'Bypass Permissions mode enabled (allow all without prompts).'
      ctx.ui.notify(msg, 'info')
    }
  }

  function restoreFromBranch(ctx: PiExtensionContext): void {
    lastKnownCwd = ctx.cwd ?? lastKnownCwd
    mode =
      pi.getFlag('plan') === true
        ? 'plan'
        : pi.getFlag('ask') === true
          ? 'ask'
          : pi.getFlag('accept-edits') === true
            ? 'acceptEdits'
            : 'bypassPermissions'
    planFilePath = undefined
    allowedDirs = []
    planReminderSentInMode = false
    hasUnclosedPlanReminder = false
    pendingExitPlanReminder = false

    const entries = ctx.sessionManager.getBranch?.() ?? ctx.sessionManager.getEntries?.() ?? []
    for (const entry of entries) {
      if (entry.type === 'custom_message') {
        if (entry.customType === PLAN_CONTEXT_CUSTOM_TYPE) {
          hasUnclosedPlanReminder = true
        } else if (entry.customType === PLAN_EXIT_CONTEXT_CUSTOM_TYPE) {
          hasUnclosedPlanReminder = false
        }
        continue
      }

      if (entry.type !== 'custom' || entry.customType !== PLAN_ENTRY_TYPE) continue
      const data = entry.data as PersistedPlanState | undefined
      if (
        data?.mode === 'ask' ||
        data?.mode === 'acceptEdits' ||
        data?.mode === 'bypassPermissions' ||
        data?.mode === 'plan'
      ) {
        mode = data.mode
      } else if (data?.mode === 'bypass') {
        mode = 'bypassPermissions'
      }
      if (typeof data?.planFilePath === 'string' && data.planFilePath.trim()) {
        planFilePath = data.planFilePath.trim()
      }
      allowedDirs = Array.isArray(data?.allowedDirs)
        ? data.allowedDirs.filter((d): d is string => typeof d === 'string' && d.trim().length > 0).map(d => d.trim())
        : []
      const hasPendingExit = data?.pendingExitPlanReminder === true || data?.pendingBypassReminder === true
      pendingExitPlanReminder = mode !== 'plan' && hasPendingExit
      if (mode !== 'plan' && !hasPendingExit) {
        hasUnclosedPlanReminder = false
      }
    }

    if (mode === 'plan') {
      ensurePlanFilePath(ctx)
    }
    ctx.ui.setStatus(ACP_MODE_STATUS_KEY, mode)
  }

  pi.registerFlag('plan', {
    description: 'Start in read-only Plan mode',
    type: 'boolean',
    default: false
  })

  pi.registerFlag('ask', {
    description: 'Start in Ask mode (auto-read workspace; confirm writes, commands, and external paths)',
    type: 'boolean',
    default: false
  })

  pi.registerFlag('accept-edits', {
    description: 'Start in Accept Edits mode (auto-read/write workspace; confirm commands and external paths)',
    type: 'boolean',
    default: false
  })

  pi.registerCommand('plan:on', {
    description: 'Switch to read-only Plan mode',
    handler: async (_args, ctx) => {
      setMode('plan', ctx, { notify: false })
    }
  })

  pi.registerCommand('plan:off', {
    description: 'Switch to Bypass Permissions mode (allow all without prompts)',
    handler: async (_args, ctx) => {
      setMode('bypassPermissions', ctx, { notify: false })
    }
  })

  pi.registerCommand('mode:ask', {
    description: 'Switch to Ask mode (auto-read workspace; confirm writes, commands, and external paths)',
    handler: async (_args, ctx) => {
      setMode('ask', ctx, { notify: false })
    }
  })

  pi.registerCommand('mode:accept-edits', {
    description: 'Switch to Accept Edits mode (auto-read/write workspace; confirm commands and external paths)',
    handler: async (_args, ctx) => {
      setMode('acceptEdits', ctx, { notify: false })
    }
  })

  pi.registerCommand('plan:status', {
    description: 'Show current execution mode status',
    handler: async (_args, ctx) => {
      ctx.ui.notify(formatStatusSummary(ctx), 'info')
    }
  })

  pi.registerCommand('plan', {
    description: 'Toggle or set execution mode (/plan [on|off|ask|accept-edits|bypass|status])',
    handler: async (args, ctx) => {
      const arg = args.trim().toLowerCase()
      if (!arg) {
        setMode(mode === 'plan' ? 'bypassPermissions' : 'plan', ctx, { notify: true })
        return
      }
      if (arg === 'on' || arg === 'plan') {
        setMode('plan', ctx, { notify: true })
        return
      }
      if (arg === 'off' || arg === 'bypass' || arg === 'bypasspermissions' || arg === 'bypass-permissions') {
        setMode('bypassPermissions', ctx, { notify: true })
        return
      }
      if (arg === 'ask') {
        setMode('ask', ctx, { notify: true })
        return
      }
      if (arg === 'accept-edits' || arg === 'acceptedits' || arg === 'accept_edits') {
        setMode('acceptEdits', ctx, { notify: true })
        return
      }
      if (arg === 'status') {
        ctx.ui.notify(formatStatusSummary(ctx), 'info')
        return
      }
      ctx.ui.notify('Usage: /plan [on|off|ask|accept-edits|bypass|status]', 'info')
    }
  })

  pi.registerCommand('add-dir', {
    description: 'Allow an external directory for this session (/add-dir <path> | list | remove <path> | clear)',
    handler: async (args, ctx) => {
      const cwd = ctx.cwd ?? process.cwd()
      const trimmed = args.trim()
      const lower = trimmed.toLowerCase()

      if (!trimmed || lower === 'list' || lower === 'status') {
        const envDirs = resolveAllowedDirsFromEnv(cwd)
        const lines = [`Workspace: ${cwd}`]
        if (envDirs.length > 0) lines.push(`Env (PI_ACP_ALLOWED_DIRS): ${envDirs.join(', ')}`)
        lines.push(`Session (/add-dir): ${allowedDirs.length > 0 ? allowedDirs.join(', ') : '(none)'}`)
        ctx.ui.notify(lines.join('\n'), 'info')
        return
      }

      if (lower === 'clear') {
        if (allowedDirs.length > 0) {
          allowedDirs = []
          persistState()
        }
        ctx.ui.notify('Cleared session allowed external directories.', 'info')
        return
      }

      const removeMatch = /^(?:remove|rm)(?:\s+([\s\S]+))?$/i.exec(trimmed)
      if (removeMatch) {
        const rawTarget = stripArgQuotes(removeMatch[1] ?? '')
        if (!rawTarget) {
          ctx.ui.notify('Usage: /add-dir remove <path>', 'info')
          return
        }
        const resolved = normalizeToolTargetPath(rawTarget, cwd)
        const next = allowedDirs.filter(dir => !isSameResolvedPath(dir, resolved))
        if (next.length === allowedDirs.length) {
          ctx.ui.notify(`Directory is not in session allowlist: ${resolved}`, 'info')
          return
        }
        allowedDirs = next
        persistState()
        ctx.ui.notify(`Removed external directory from session: ${resolved}`, 'info')
        return
      }

      const added = addAllowedDir(trimmed, cwd)
      if (!added.ok) {
        ctx.ui.notify(added.error, 'warning')
        return
      }
      ctx.ui.notify(
        added.added
          ? `Added external directory for this session: ${added.dir}`
          : `Directory already allowed for this session: ${added.dir}`,
        'info'
      )
    }
  })

  if (!isSubagentProcess) {
    pi.registerTool({
      name: ASK_USER_QUESTION_TOOL_NAME,
      label: 'ask_user_question',
      description:
        'Ask the user structured clarifying questions (single-select, multi-select checkboxes, and optional custom text input) via an interactive form during Plan mode before finalizing a plan.',
      promptSnippet: 'Ask structured clarifying questions during Plan mode',
      parameters: ASK_USER_QUESTION_PARAMETERS,
      exposure: 'model-only',
      executionMode: 'sequential',
      async execute(_toolCallId, params, signal, _onUpdate, ctx): Promise<PiToolResult> {
        if (!ctx.hasUI) {
          suppressAgentEndApprovalInRun = true
          return textResult(
            'Interactive UI is not available in this session; cannot present ask_user_question dialog.',
            {
              isError: true,
              details: {}
            }
          )
        }

        const questions = parseQuestions(params.questions)
        if (questions.length === 0) {
          suppressAgentEndApprovalInRun = true
          return textResult('ask_user_question requires at least one question with options.', {
            isError: true,
            details: {}
          })
        }

        const dialogOpts = signal ? { signal } : undefined

        if (ctx.mode === 'rpc' && typeof ctx.ui.input === 'function') {
          const raw = await ctx.ui.input(ASK_FORM_INPUT_TITLE, JSON.stringify({ questions }), dialogOpts)
          if (signal?.aborted || raw === undefined) {
            suppressAgentEndApprovalInRun = true
            return textResult(
              'User cancelled the clarifying questions form. Stop and wait for the user to reply in chat before proceeding.',
              { isError: true, details: { cancelled: true } }
            )
          }
          if (raw !== ASK_FORM_FALLBACK_TOKEN) {
            let parsed: { action?: unknown; content?: unknown } | null = null
            try {
              const decoded: unknown = JSON.parse(raw)
              if (decoded && typeof decoded === 'object' && !Array.isArray(decoded)) {
                parsed = decoded as { action?: unknown; content?: unknown }
              }
            } catch {
              parsed = null
            }
            if (parsed?.action === 'decline') {
              suppressAgentEndApprovalInRun = true
              return textResult(
                'User declined the clarifying questions form. Stop and wait for the user to reply in chat before proceeding.',
                { isError: true, details: { declined: true } }
              )
            }
            if (parsed?.action === 'accept') {
              const content =
                parsed.content && typeof parsed.content === 'object' && !Array.isArray(parsed.content)
                  ? (parsed.content as Record<string, unknown>)
                  : {}
              const answers = foldFormAnswers(questions, content)
              return textResult(
                answers.length > 0
                  ? `User answers:\n${formatCollectedAnswers(answers)}`
                  : 'User submitted the form without selecting or typing any answers.',
                { details: { answers } }
              )
            }
          }
        }

        const answers: Array<{ label: string; answer: string }> = []
        for (let i = 0; i < questions.length; i++) {
          if (signal?.aborted) {
            suppressAgentEndApprovalInRun = true
            const partial = answers.length > 0 ? `\nAnswered so far:\n${formatCollectedAnswers(answers)}` : ''
            return textResult(`Question prompt was aborted.${partial}\nStop and wait for the user to reply in chat.`, {
              isError: true,
              details: { cancelled: true, answers }
            })
          }

          const q = questions[i]
          const prefix = questions.length > 1 ? `(${i + 1}/${questions.length}) ` : ''
          const headerTag = q.header ? `[${q.header}] ` : ''
          const title = `${prefix}${headerTag}${q.question}`
          const displayedChoices = q.options.map(opt =>
            opt.description ? `${opt.label} — ${opt.description}` : opt.label
          )

          const choice = await ctx.ui.select(title, [...displayedChoices, CANCEL_QUESTION_OPTION], dialogOpts)
          if (signal?.aborted || choice === undefined || choice === CANCEL_QUESTION_OPTION) {
            suppressAgentEndApprovalInRun = true
            const partial = answers.length > 0 ? `\nAnswered so far:\n${formatCollectedAnswers(answers)}` : ''
            return textResult(
              `User cancelled question prompt ("${q.header ?? q.question}").${partial}\nStop and wait for the user's clarification in chat before proceeding.`,
              { isError: true, details: { cancelled: true, answers } }
            )
          }

          const selectedIndex = displayedChoices.indexOf(choice)
          const selectedLabel = selectedIndex >= 0 ? q.options[selectedIndex].label : choice
          answers.push({ label: q.header || q.question, answer: selectedLabel })
        }

        return textResult(`User answers:\n${formatCollectedAnswers(answers)}`, { details: { answers } })
      }
    })

    pi.registerTool({
      name: EXIT_PLAN_MODE_TOOL_NAME,
      label: 'exit_plan_mode',
      description:
        'Present the saved plan markdown file for user approval and switch from Plan mode to Accept Edits, Bypass Permissions, or Ask mode when approved.',
      promptSnippet: 'Submit the saved plan file for user approval to exit Plan mode',
      parameters: EXIT_PLAN_MODE_PARAMETERS,
      exposure: 'model-only',
      executionMode: 'sequential',
      async execute(_toolCallId, params, signal, _onUpdate, ctx): Promise<PiToolResult> {
        if (mode !== 'plan') {
          const currentLabel = mode === 'ask' ? 'Ask' : mode === 'acceptEdits' ? 'Accept Edits' : 'Bypass Permissions'
          return textResult(`Already in ${currentLabel} mode (Plan mode is not active). Continue executing.`, {
            details: { alreadyExited: true, mode }
          })
        }

        const currentPlanFile = ensurePlanFilePath(ctx)
        const suppliedPlan = typeof params.plan === 'string' ? params.plan.trim() : ''
        if (suppliedPlan.length > 0) {
          mkdirSync(dirname(currentPlanFile), { recursive: true })
          writeFileSync(currentPlanFile, `${suppliedPlan}\n`, 'utf8')
        } else if (!hasNonEmptyFile(currentPlanFile)) {
          return textResult(
            `Plan file \`${currentPlanFile}\` does not exist or is empty. Write your plan to \`${currentPlanFile}\` using \`write\` first, then call \`${EXIT_PLAN_MODE_TOOL_NAME}\` again.`,
            { isError: true, details: { missingPlanFile: currentPlanFile } }
          )
        }

        suppressAgentEndApprovalInRun = true
        if (!ctx.hasUI) {
          return textResult(
            'Interactive UI is not available to confirm exiting Plan mode. User approval is required.',
            {
              isError: true,
              details: { planFilePath: currentPlanFile }
            }
          )
        }

        const summary = typeof params.summary === 'string' ? truncateSingleLine(params.summary) : ''
        const summaryLine = summary ? `\nSummary: ${summary}` : ''
        const title = `Plan ready at ${currentPlanFile}${summaryLine} — approve and choose execution mode:`
        const choice = await ctx.ui.select(
          title,
          [EXECUTE_PLAN_ACCEPT_EDITS_OPTION, EXECUTE_PLAN_BYPASS_OPTION, EXECUTE_PLAN_ASK_OPTION, STAY_IN_PLAN_OPTION],
          signal ? { signal } : undefined
        )

        if (!signal?.aborted && choice === EXECUTE_PLAN_ACCEPT_EDITS_OPTION) {
          setMode('acceptEdits', ctx, { notify: false, exitedViaTool: true })
          return textResult(
            `User approved the plan at \`${currentPlanFile}\`. Plan mode is exited and Accept Edits mode is now active (workspace reads and edits are auto-allowed; mutating shell commands and external paths require confirmation). Proceed to execute the plan step by step.`,
            { details: { approved: true, mode: 'acceptEdits', planFilePath: currentPlanFile } }
          )
        }

        if (!signal?.aborted && choice === EXECUTE_PLAN_BYPASS_OPTION) {
          setMode('bypassPermissions', ctx, { notify: false, exitedViaTool: true })
          return textResult(
            `User approved the plan at \`${currentPlanFile}\`. Plan mode is exited and Bypass Permissions mode is now active (all tools, commands, and paths enabled without prompts). Proceed to execute the plan step by step.`,
            { details: { approved: true, mode: 'bypassPermissions', planFilePath: currentPlanFile } }
          )
        }

        if (!signal?.aborted && choice === EXECUTE_PLAN_ASK_OPTION) {
          setMode('ask', ctx, { notify: false, exitedViaTool: true })
          return textResult(
            `User approved the plan at \`${currentPlanFile}\`. Plan mode is exited and Ask mode is now active (file writes, mutating shell commands, and external paths will prompt for user confirmation). Execute the plan at \`${currentPlanFile}\` step by step.`,
            { details: { approved: true, mode: 'ask', planFilePath: currentPlanFile } }
          )
        }

        return textResult(
          `User declined to exit Plan mode (or dismissed the approval prompt). Remain in Plan mode, do NOT modify workspace files, and wait for user feedback on \`${currentPlanFile}\` in chat.`,
          { isError: true, details: { approved: false, planFilePath: currentPlanFile } }
        )
      }
    })
  }

  pi.on('session_start', (_event, ctx) => restoreFromBranch(ctx))
  pi.on('session_switch', (_event, ctx) => restoreFromBranch(ctx))
  pi.on('session_tree', (_event, ctx) => restoreFromBranch(ctx))
  pi.on('session_compact', () => {
    planReminderSentInMode = false
  })
  pi.on('agent_start', () => {
    suppressAgentEndApprovalInRun = false
    planFileWrittenInRun = false
  })

  pi.on('tool_call', async (event, ctx) => {
    if (mode === 'bypassPermissions') return

    const cwd = ctx.cwd ?? process.cwd()
    const knownPlanFile = getKnownPlanFilePath(ctx)
    const sessionFilePath = ctx.sessionManager.getSessionFile?.()

    if (
      event.toolName === 'read' ||
      event.toolName === 'grep' ||
      event.toolName === 'find' ||
      event.toolName === 'ls'
    ) {
      const targetPath = getToolPathInput(event.input)
      if (!targetPath.trim()) return

      const check = checkWorkspacePathAccess(targetPath, {
        cwd,
        allowedDirs: getEffectiveAllowedDirs(cwd),
        planFilePath: knownPlanFile,
        sessionFilePath,
        allowSessionFile: true
      })
      if (check.allowed) return

      return await requestExternalPathApproval(
        {
          promptTitle: `Allow ${event.toolName} outside workspace (${check.resolvedPath})?`,
          rejectReason: `User rejected ${event.toolName} on external path ${check.resolvedPath}. Stop and ask the user how to proceed.`,
          headlessReason: `External path access blocked (${check.resolvedPath}): interactive UI is unavailable. Add the directory via PI_ACP_ALLOWED_DIRS or /add-dir.`,
          suggestedDir: check.suggestedDir,
          cwd,
          recheck: () =>
            checkWorkspacePathAccess(targetPath, {
              cwd,
              allowedDirs: getEffectiveAllowedDirs(cwd),
              planFilePath: knownPlanFile,
              sessionFilePath,
              allowSessionFile: true
            }).allowed
        },
        ctx
      )
    }

    if (event.toolName === 'write' || event.toolName === 'edit') {
      const targetPath = getToolPathInput(event.input)

      if (mode === 'plan') {
        if (isSubagentProcess) {
          return {
            block: true,
            reason:
              'Plan mode active (subagent): subagents are read-only and cannot modify workspace files or the parent plan file.'
          }
        }
        const currentPlanFile = ensurePlanFilePath(ctx)
        if (targetPath && isPlanFilePath(targetPath, currentPlanFile, cwd)) {
          planFileWrittenInRun = true
          return
        }
        return {
          block: true,
          reason: `Plan mode active: only the plan file \`${currentPlanFile}\` can be written or edited. Exit Plan mode to modify workspace files.`
        }
      }

      if (targetPath.trim()) {
        const check = checkWorkspacePathAccess(targetPath, {
          cwd,
          allowedDirs: getEffectiveAllowedDirs(cwd),
          planFilePath: knownPlanFile,
          allowSessionFile: false
        })
        if (!check.allowed) {
          return await requestExternalPathApproval(
            {
              promptTitle: `Allow ${event.toolName} outside workspace (${check.resolvedPath})?`,
              rejectReason: `User rejected ${event.toolName} on external path ${check.resolvedPath}. Stop and ask the user how to proceed.`,
              headlessReason: `External path write blocked (${check.resolvedPath}): interactive UI is unavailable. Add the directory via PI_ACP_ALLOWED_DIRS or /add-dir.`,
              suggestedDir: check.suggestedDir,
              cwd,
              recheck: () =>
                checkWorkspacePathAccess(targetPath, {
                  cwd,
                  allowedDirs: getEffectiveAllowedDirs(cwd),
                  planFilePath: knownPlanFile,
                  allowSessionFile: false
                }).allowed
            },
            ctx
          )
        }
      }

      if (mode === 'acceptEdits') return

      if (mode === 'ask') {
        const displayPath = targetPath || '(unknown path)'
        return await requestAskApproval(
          {
            promptTitle: `Allow ${event.toolName} on ${displayPath}?`,
            rejectReason: `User rejected ${event.toolName} on ${displayPath} in Ask mode. Stop and ask the user how to proceed.`,
            headlessReason:
              'Ask mode active: interactive UI is unavailable to approve file modifications. Switch to Accept Edits or Bypass Permissions mode to allow unattended edits.',
            allowInAcceptEdits: true
          },
          ctx
        )
      }

      return
    }

    if (event.toolName === 'bash' || event.toolName === 'powershell') {
      const command = typeof event.input.command === 'string' ? event.input.command : ''
      const bashCheck = checkPlanBashCommand(command)
      const preview = truncateSingleLine(command, 160, '(empty command)')

      if (mode === 'plan') {
        if (!bashCheck.safe) {
          return { block: true, reason: bashCheck.reason }
        }
        const ext = findExternalPathInShellCommand(command, {
          cwd,
          allowedDirs: getEffectiveAllowedDirs(cwd),
          planFilePath: knownPlanFile,
          sessionFilePath,
          allowSessionFile: true
        })
        if (ext) {
          return await requestExternalPathApproval(
            {
              promptTitle: `Allow ${event.toolName} accessing outside workspace (${ext.resolvedPath}): ${preview}?`,
              rejectReason: `User rejected ${event.toolName} accessing external path ${ext.resolvedPath}. Stop and ask the user how to proceed.`,
              headlessReason: `External path access blocked (${ext.resolvedPath}): interactive UI is unavailable. Add the directory via PI_ACP_ALLOWED_DIRS or /add-dir.`,
              suggestedDir: ext.suggestedDir,
              cwd,
              recheck: () =>
                findExternalPathInShellCommand(command, {
                  cwd,
                  allowedDirs: getEffectiveAllowedDirs(cwd),
                  planFilePath: knownPlanFile,
                  sessionFilePath,
                  allowSessionFile: true
                }) === null
            },
            ctx
          )
        }
        return
      }

      const ext = findExternalPathInShellCommand(command, {
        cwd,
        allowedDirs: getEffectiveAllowedDirs(cwd),
        planFilePath: knownPlanFile,
        sessionFilePath,
        allowSessionFile: bashCheck.safe
      })
      if (ext) {
        return await requestExternalPathApproval(
          {
            promptTitle: `Allow ${event.toolName} accessing outside workspace (${ext.resolvedPath}): ${preview}?`,
            rejectReason: `User rejected ${event.toolName} accessing external path ${ext.resolvedPath}. Stop and ask the user how to proceed.`,
            headlessReason: `External path access blocked (${ext.resolvedPath}): interactive UI is unavailable. Add the directory via PI_ACP_ALLOWED_DIRS or /add-dir.`,
            suggestedDir: ext.suggestedDir,
            cwd,
            recheck: () =>
              findExternalPathInShellCommand(command, {
                cwd,
                allowedDirs: getEffectiveAllowedDirs(cwd),
                planFilePath: knownPlanFile,
                sessionFilePath,
                allowSessionFile: bashCheck.safe
              }) === null
          },
          ctx
        )
      }

      if (!bashCheck.safe) {
        const modeLabel = mode === 'acceptEdits' ? 'Accept Edits' : 'Ask'
        return await requestAskApproval(
          {
            promptTitle: `Allow ${event.toolName}: ${preview}?`,
            rejectReason: `User rejected ${event.toolName} command in ${modeLabel} mode: ${preview}. Stop and ask the user how to proceed.`,
            headlessReason: `${modeLabel} mode active: interactive UI is unavailable to approve mutating shell commands. Switch to Bypass Permissions mode to allow unattended execution.`,
            allowInAcceptEdits: false
          },
          ctx
        )
      }
    }
  })

  pi.on('user_bash', async (event, ctx) => {
    if (mode !== 'plan') return

    const check = checkPlanBashCommand(event.command)
    if (check.safe) return

    if (ctx.hasUI) {
      ctx.ui.notify(check.reason ?? 'Plan mode: command blocked.', 'warning')
    }

    return {
      result: {
        output: check.reason ?? 'Blocked in Plan mode.',
        exitCode: 1,
        cancelled: false,
        truncated: false
      }
    }
  })

  pi.on('before_agent_start', async (event, ctx) => {
    lastKnownCwd = ctx.cwd ?? lastKnownCwd
    if (isSubagentProcess) return
    if (event.messageType !== undefined && event.messageType !== 'user') return
    suppressAgentEndApprovalInRun = false
    planFileWrittenInRun = false

    if (mode === 'plan') {
      const currentPlanFile = ensurePlanFilePath(ctx)
      const planExists = hasNonEmptyFile(currentPlanFile)
      const sparse = planReminderSentInMode
      planReminderSentInMode = true
      hasUnclosedPlanReminder = true
      return {
        message: {
          customType: PLAN_CONTEXT_CUSTOM_TYPE,
          content: buildPlanModeReminder({ planFilePath: currentPlanFile, planExists, sparse }),
          display: false
        }
      }
    }

    if (pendingExitPlanReminder) {
      pendingExitPlanReminder = false
      hasUnclosedPlanReminder = false
      persistState()
      return {
        message: {
          customType: PLAN_EXIT_CONTEXT_CUSTOM_TYPE,
          content: buildBypassTransitionReminder(planFilePath, mode),
          display: false
        }
      }
    }
  })

  pi.on('agent_before_settle', async (event, ctx) => {
    if (isSubagentProcess) return
    if (mode !== 'plan' || !ctx.hasUI || event.outcome !== 'completed') return
    if (suppressAgentEndApprovalInRun) return

    const messages = event.context?.contextMessages ?? []
    const lastNonCustom = [...messages].reverse().find(m => m.role !== 'custom')
    if (!lastNonCustom || lastNonCustom.role !== 'assistant') return
    if (
      lastNonCustom.stopReason === 'aborted' ||
      lastNonCustom.stopReason === 'error' ||
      lastNonCustom.stopReason === 'length' ||
      lastNonCustom.stopReason === 'toolUse' ||
      hasToolCallBlock(lastNonCustom)
    ) {
      return
    }

    const currentPlanFile = ensurePlanFilePath(ctx)
    const planExists = hasNonEmptyFile(currentPlanFile)
    const steps = extractPlanSteps(getAssistantText(lastNonCustom))
    if (!(planFileWrittenInRun && planExists) && steps.length === 0) return

    const title =
      planFileWrittenInRun && planExists
        ? `Plan saved at ${currentPlanFile} — choose next action:`
        : 'Plan ready — choose next action:'
    const choice = await ctx.ui.select(
      title,
      [EXECUTE_PLAN_ACCEPT_EDITS_OPTION, EXECUTE_PLAN_BYPASS_OPTION, EXECUTE_PLAN_ASK_OPTION, STAY_IN_PLAN_OPTION],
      ctx.signal ? { signal: ctx.signal } : undefined
    )

    if (
      !ctx.signal?.aborted &&
      (choice === EXECUTE_PLAN_ACCEPT_EDITS_OPTION ||
        choice === EXECUTE_PLAN_BYPASS_OPTION ||
        choice === EXECUTE_PLAN_ASK_OPTION)
    ) {
      const nextMode: PlanExecutionMode =
        choice === EXECUTE_PLAN_ASK_OPTION
          ? 'ask'
          : choice === EXECUTE_PLAN_ACCEPT_EDITS_OPTION
            ? 'acceptEdits'
            : 'bypassPermissions'
      setMode(nextMode, ctx, { notify: false, exitedViaTool: true })
      const planRef = planExists ? ` saved at \`${currentPlanFile}\`` : ''
      const modeLabel = nextMode === 'ask' ? 'Ask' : nextMode === 'acceptEdits' ? 'Accept Edits' : 'Bypass Permissions'
      const followUp = `Approved. Plan mode exited (${modeLabel} mode active). Execute the plan${planRef} step by step.`
      const draft: PiCustomMessageDraft = {
        type: 'custom_message',
        customType: PLAN_EXIT_CONTEXT_CUSTOM_TYPE,
        content: followUp,
        display: false
      }
      return {
        entries: [...(event.entries ?? []), draft],
        continue: true
      }
    }
  })
}
