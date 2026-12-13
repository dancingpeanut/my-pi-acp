import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, normalize, resolve } from 'node:path'

export type PlanExecutionMode = 'ask' | 'bypass' | 'plan'

export interface BashSafetyResult {
  safe: boolean
  reason?: string
}

const UNICODE_SPACES = /[\u00A0\u2000-\u200B\u202F\u205F\u3000]/g

const SHELL_CONSTRUCT_PATTERN = /[;&`\n\r]|\$\(|\|\||<\(|>\(/

const SAFE_SEGMENT_PATTERNS: readonly RegExp[] = [
  /^\s*(?:cat|head|tail|less|more|grep|rg|fd|find|ls|pwd|tree|eza|bat)\b/i,
  /^\s*(?:echo|printf|wc|sort|uniq|diff|jq|awk|cut|tr|column|nl)\b/i,
  /^\s*sed\s+-n\b/i,
  /^\s*(?:file|stat|du|df|which|whereis|where|type|printenv|uname|whoami|id|date|cal|uptime|ps|free)\b/i,
  /^\s*env\s*$/i,
  /^\s*git\s+(?:status|log|diff|show|rev-parse|ls-files|ls-tree|ls-remote)\b/i,
  /^\s*git\s+config\s+--get(?:-all|-regexp)?\b/i,
  /^\s*git\s+branch(?:\s*$|\s+(?:-[arv]+|--(?:list|all|remotes|show-current|contains|merged|no-merged))\b)/i,
  /^\s*git\s+remote(?:\s*$|\s+(?:-v|--verbose|show)\b)/i,
  /^\s*(?:Get-ChildItem|Get-Content|Select-String|Get-Location|Test-Path|Get-Item)\b/i,
  /^\s*npm\s+(?:list|ls|view|info|search|outdated|audit)\b/i,
  /^\s*yarn\s+(?:list|info|why|audit)\b/i,
  /^\s*node\s+(?:--version|-v)\s*$/i,
  /^\s*python[23]?\s+(?:--version|-V)\s*$/i
]

const UNSAFE_SEGMENT_FLAG_PATTERNS: readonly RegExp[] = [
  /^\s*find\b.*\s-(?:exec|execdir|ok|okdir|delete|fprint0?|fprintf|fls)\b/i,
  /^\s*fd\b.*(?:\s|^)(?:-[a-zA-Z]*[xX]|--exec(?:-batch)?)(?:\s|=|$)/,
  /^\s*rg\b.*(?:\s|^)--pre(?:\s|=|$)/i,
  /^\s*sort\b.*(?:\s|^)(?:-o\S*|-[a-zA-Z]*o(?:\s|$)|--(?:output|compress-program)(?:\s|=|$))/i,
  /^\s*awk\b.*(?:\bsystem\s*\(|\bgetline\b|\bprintf?\b[^;{}]*[>|]|(?:\s|^)(?:-i|--include)\b|\binplace\b)/i,
  /^\s*sed\b.*(?:\s|^)(?:-[^\s]*i|--in-place|-f|--file)(?:\s|=|$)/i,
  /^\s*sed\b.*(?:['"](?:[^'"]*[;\s0-9$,!])?(?:[wW]\s+\S|e(?:\s+[^'"]+|['"]|$))|['"][^'"]*\/[gimpx]*[ewW](?:\s+\S|[;\s}'"]|$)|(?:\s|^)-e(?:\s+|=)\S*\/[gimpx]*[ewW](?:\s|$))/,
  /^\s*git\b.*(?:\s|^)(?:--output(?:=|\s|$)|--ext-diff\b)/i,
  /^\s*git\s+branch\b.*(?:\s|^)(?:-[^\s]*[dDmMfMcC]|--(?:delete|move|copy|force|set-upstream-to|unset-upstream|edit-description))\b/,
  /^\s*git\s+remote\b.*(?:\s|^)(?:add|remove|rm|rename|set-url|set-head|set-branches|prune|update)\b/i,
  /^\s*git\s+config\b.*(?:\s|^)--(?:unset(?:-all)?|add|replace-all|rename-section|remove-section)\b/i,
  /^\s*npm\s+audit\b.*\bfix\b/i
]

/** Detect unquoted `>` / `>>` redirects while allowing `>` inside quoted search patterns (e.g. `rg "=>" src`). */
function hasUnquotedRedirect(command: string, backslashEscapes: boolean): boolean {
  let inSingle = false
  let inDouble = false
  let escaped = false

  for (const ch of command) {
    if (escaped) {
      escaped = false
      continue
    }
    if (backslashEscapes && !inSingle && ch === '\\') {
      escaped = true
      continue
    }
    if (!inDouble && ch === "'") {
      inSingle = !inSingle
      continue
    }
    if (!inSingle && ch === '"') {
      inDouble = !inDouble
      continue
    }
    if (!inSingle && !inDouble && ch === '>') {
      return true
    }
  }

  return false
}

/** Split on unquoted `|` so regex alternation inside quotes (e.g. `rg "a|b"`) stays intact. */
function splitUnquotedPipes(command: string, backslashEscapes: boolean): string[] {
  const segments: string[] = []
  let current = ''
  let inSingle = false
  let inDouble = false
  let escaped = false

  for (const ch of command) {
    if (escaped) {
      current += ch
      escaped = false
      continue
    }
    if (backslashEscapes && !inSingle && ch === '\\') {
      current += ch
      escaped = true
      continue
    }
    if (!inDouble && ch === "'") {
      inSingle = !inSingle
      current += ch
      continue
    }
    if (!inSingle && ch === '"') {
      inDouble = !inDouble
      current += ch
      continue
    }
    if (!inSingle && !inDouble && ch === '|') {
      segments.push(current)
      current = ''
      continue
    }
    current += ch
  }

  segments.push(current)
  return segments
}

export function checkPlanBashCommand(command: string): BashSafetyResult {
  const normalized = command.trim()
  if (!normalized) {
    return { safe: false, reason: 'Plan mode: empty bash command blocked.' }
  }

  if (SHELL_CONSTRUCT_PATTERN.test(command)) {
    return {
      safe: false,
      reason: 'Plan mode: shell constructs (;, &, &&, ||, <(, >(, backticks, $(...), newlines) are not allowed.'
    }
  }

  // Evaluate both POSIX (backslash-escaped) and PowerShell (literal backslash) quoting to fail closed.
  if (hasUnquotedRedirect(normalized, true) || hasUnquotedRedirect(normalized, false)) {
    return {
      safe: false,
      reason: 'Plan mode: file redirects (>, >>) are not allowed.'
    }
  }

  const segmentSets = [splitUnquotedPipes(normalized, true), splitUnquotedPipes(normalized, false)]
  for (const segments of segmentSets) {
    for (const segment of segments) {
      if (!segment.trim() || !SAFE_SEGMENT_PATTERNS.some(pattern => pattern.test(segment))) {
        return {
          safe: false,
          reason: `Plan mode: command not in read-only allowlist. Switch to Bypass or Ask mode to execute.\nBlocked: ${command}`
        }
      }
      if (UNSAFE_SEGMENT_FLAG_PATTERNS.some(pattern => pattern.test(segment))) {
        return {
          safe: false,
          reason: `Plan mode: mutating command or flag blocked. Switch to Bypass or Ask mode to make changes.\nBlocked: ${command}`
        }
      }
    }
  }

  return { safe: true }
}

function expandTildePath(rawPath: string, homeDir: string): string {
  if (rawPath === '~') return homeDir
  if (rawPath.startsWith('~/') || rawPath.startsWith('~\\')) {
    return join(homeDir, rawPath.slice(2))
  }
  return rawPath
}

function sanitizeFileStem(raw: string | undefined): string {
  if (typeof raw !== 'string') return ''
  return raw
    .trim()
    .replace(/\.md$/i, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
}

function resolveWithRealpath(absPath: string): string {
  const normalized = normalize(absPath)
  try {
    return normalize(realpathSync(normalized))
  } catch {
    const trailingSegments: string[] = []
    let cursor = normalized

    while (true) {
      const parent = dirname(cursor)
      if (parent === cursor) break
      trailingSegments.unshift(cursor.slice(parent.length).replace(/^[\\/]+/, ''))
      cursor = parent
      try {
        const resolvedParent = realpathSync(cursor)
        return normalize(join(resolvedParent, ...trailingSegments))
      } catch {
        // Walk up until an existing ancestor (e.g. home dir or workspace root) can be resolved.
      }
    }

    return normalized
  }
}

export function resolvePlanDir(env: NodeJS.ProcessEnv = process.env, homeDir: string = homedir()): string {
  const overrideDir = env.PI_ACP_PLANS_DIR?.trim()
  if (overrideDir) {
    return resolve(expandTildePath(overrideDir, homeDir))
  }

  const codingAgentDir = env.PI_CODING_AGENT_DIR?.trim()
  if (codingAgentDir) {
    return join(resolve(expandTildePath(codingAgentDir, homeDir)), 'plans')
  }

  return join(homeDir, '.pi', 'agent', 'plans')
}

export function buildPlanFilePath(
  sessionId: string | undefined,
  opts?: {
    plansDir?: string
    env?: NodeJS.ProcessEnv
    homeDir?: string
    fallbackId?: string
  }
): string {
  const plansDir = opts?.plansDir ?? resolvePlanDir(opts?.env, opts?.homeDir)
  const stem = sanitizeFileStem(sessionId) || sanitizeFileStem(opts?.fallbackId) || `plan-${randomUUID()}`
  return join(plansDir, `${stem}.md`)
}

/** Mirror Pi's path normalization (`@` prefix, unicode spaces, `~`, cwd-relative resolution) plus symlink resolution. */
export function normalizeToolTargetPath(rawPath: string, cwd: string, homeDir: string = homedir()): string {
  let cleaned = rawPath.trim().replace(UNICODE_SPACES, ' ')
  if (cleaned.startsWith('@')) {
    cleaned = cleaned.slice(1)
  }
  cleaned = expandTildePath(cleaned, homeDir)
  const absolute = isAbsolute(cleaned) ? normalize(cleaned) : resolve(cwd, cleaned)
  return resolveWithRealpath(absolute)
}

export function isPlanFilePath(
  inputPath: string,
  planFilePath: string,
  cwd: string,
  opts?: { homeDir?: string; platform?: NodeJS.Platform }
): boolean {
  if (!inputPath.trim() || !planFilePath.trim()) return false

  const homeDir = opts?.homeDir ?? homedir()
  const platform = opts?.platform ?? process.platform
  const target = normalizeToolTargetPath(inputPath, cwd, homeDir)
  const plan = normalizeToolTargetPath(planFilePath, cwd, homeDir)

  if (platform === 'win32') {
    return target.replace(/\\/g, '/').toLowerCase() === plan.replace(/\\/g, '/').toLowerCase()
  }
  return target === plan
}

export function buildPlanModeReminder(opts: { planFilePath: string; planExists: boolean; sparse?: boolean }): string {
  const fileState = opts.planExists
    ? `A plan file already exists at \`${opts.planFilePath}\` — you can read it and update it with \`write\` or \`edit\`.`
    : `No plan file exists yet — write your plan to \`${opts.planFilePath}\` using \`write\`.`

  if (opts.sparse) {
    return `[PLAN MODE ACTIVE]
You are still in Plan mode.
- Read-only workspace inspection only; do NOT edit workspace files.
- Plan file exception: you may write or edit ONLY \`${opts.planFilePath}\` (${opts.planExists ? 'exists' : 'not yet created'}).
- If requirements are unclear, call \`ask_user_question\`. Otherwise finalize \`${opts.planFilePath}\` and call \`exit_plan_mode\` for user approval. Do NOT ask for approval in plain text or stop without calling one of those two tools.`
  }

  return `[PLAN MODE ACTIVE]
You are in read-only Plan mode.

Plan file: \`${opts.planFilePath}\`
${fileState}

Restrictions:
- Do NOT modify any workspace files or system state. \`write\` and \`edit\` are allowed ONLY on \`${opts.planFilePath}\` and are blocked everywhere else.
- \`bash\` / \`powershell\` are restricted to read-only inspection commands.

Workflow:
1. Explore the codebase with read-only tools as needed (for non-coding requests, inspect context only if relevant).
2. If key requirements, scope, or preferences are ambiguous, call \`ask_user_question\` to clarify with structured choices before finalizing the plan.
3. Save the complete, concise plan into \`${opts.planFilePath}\` using \`write\` (or \`edit\` to refine an existing plan). Include Context, concrete Steps (or itinerary/details), and Verification where applicable.
4. Once \`${opts.planFilePath}\` is saved and ready for review, call \`exit_plan_mode\` to request user approval and switch to Bypass or Ask mode.

Critical turn-ending rule:
- Do NOT ask "Should I proceed?" or request plan approval in plain text.
- Your Plan-mode turn must end by calling either \`ask_user_question\` (when clarification is needed) or \`exit_plan_mode\` (once the plan in \`${opts.planFilePath}\` is ready for approval). Do not stop with only plain text.`
}

export function buildBypassTransitionReminder(planFilePath?: string, nextMode: 'ask' | 'bypass' = 'bypass'): string {
  const planNote = planFilePath
    ? `\nIf a plan was previously drafted at \`${planFilePath}\`, you may read it for reference while executing the user's request.`
    : ''

  const modeLine =
    nextMode === 'ask'
      ? 'Plan mode is now off and Ask mode is active. Workspace edits and mutating commands are now allowed with user confirmation.'
      : 'Plan mode is now off and Bypass mode is active. You have full access to all workspace tools again.'

  return `[PLAN MODE EXITED]
${modeLine}${planNote}
Note: Any earlier [PLAN MODE ACTIVE] instructions in this conversation are no longer in effect.`
}

const PLAN_SECTION_HEADER =
  /^(?:\s*(#{1,6})\s*|\s*)(?:\*{1,2})?(?:(?:[一二三四五六七八九十]+|\d+)(?:[.、]\s*))?(?:Implementation Plan|Action Plan|Plan|Steps|实施步骤|执行步骤|行动计划|每日行程|行程安排|总体方案|计划|方案|步骤)(?:\*{1,2})?\s*[:：]?\s*$/gim
const ANY_HEADING = /^(#{1,6})\s+/gm
const PLAN_ITEM = /^\s*(?:\d+(?:[.)]\s+|、\s*)|[-*•]\s+)(.+)$/gm

export function extractPlanSteps(text: string): string[] {
  const headers = [...text.matchAll(PLAN_SECTION_HEADER)]
  if (headers.length === 0) return []

  const lastHeader = headers[headers.length - 1]
  const headerLevel = lastHeader[1]?.length ?? 0
  const start = (lastHeader.index ?? 0) + lastHeader[0].length
  let section = text.slice(start)

  ANY_HEADING.lastIndex = 0
  let headingMatch: RegExpExecArray | null
  while ((headingMatch = ANY_HEADING.exec(section)) !== null) {
    const level = headingMatch[1].length
    if (headerLevel === 0 || level <= headerLevel) {
      section = section.slice(0, headingMatch.index)
      break
    }
  }

  const steps: string[] = []
  for (const match of section.matchAll(PLAN_ITEM)) {
    const cleaned = match[1]
      .replace(/\*{1,2}([^*]+)\*{1,2}/g, '$1')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/\*{1,2}$/, '')
      .replace(/\s+/g, ' ')
      .trim()

    if (cleaned.length > 2 && !cleaned.startsWith('/') && !cleaned.startsWith('-')) {
      steps.push(cleaned)
    }
  }

  return steps
}
