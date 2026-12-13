import { RequestError, type SessionConfigOption } from '@agentclientprotocol/sdk'
import { stripAnsi } from '../pi-rpc/process.js'
import type { PiCommand } from './pi-commands.js'

export const MODE_CONFIG_ID = 'mode'

export type SessionExecutionMode = 'ask' | 'bypass' | 'plan'
export type ModeFlavor = 'deterministic' | 'legacy-toggle'

const LEGACY_STATUS_KEYS = new Set(['pi-plan', 'plan-mode'])

export function isSessionExecutionMode(value: string): value is SessionExecutionMode {
  return value === 'ask' || value === 'bypass' || value === 'plan'
}

export function parseModeFromStatus(statusKey: unknown, statusText: unknown): SessionExecutionMode | null {
  if (typeof statusKey !== 'string') return null

  if (statusKey === 'acp-mode') {
    if (typeof statusText !== 'string') return 'bypass'
    const cleaned = stripAnsi(statusText).trim().toLowerCase()
    if (cleaned === 'ask') return 'ask'
    if (cleaned === 'plan') return 'plan'
    if (cleaned === 'bypass' || cleaned === '') return 'bypass'
    return null
  }

  if (LEGACY_STATUS_KEYS.has(statusKey)) {
    if (typeof statusText !== 'string') return 'bypass'
    const cleaned = stripAnsi(statusText).trim()
    return /\bplan\b/i.test(cleaned) ? 'plan' : 'bypass'
  }

  return null
}

export class ModeBridge {
  private enabled: boolean | null = null
  private askSupported = false
  private flavor: ModeFlavor = 'deterministic'
  private currentMode: SessionExecutionMode = 'bypass'
  private pendingMode: SessionExecutionMode | null = null
  private activeCommand: { target: SessionExecutionMode; sawStatus: boolean } | null = null

  get isEnabled(): boolean | null {
    return this.enabled
  }

  get supportsAskMode(): boolean {
    return this.askSupported
  }

  get modeFlavor(): ModeFlavor {
    return this.flavor
  }

  get activeMode(): SessionExecutionMode {
    return this.currentMode
  }

  get queuedMode(): SessionExecutionMode | null {
    return this.pendingMode
  }

  get displayedMode(): SessionExecutionMode {
    return this.pendingMode ?? this.currentMode
  }

  detectFromCommands(commands: readonly PiCommand[] | null | undefined): boolean {
    const extCommands = new Set((commands ?? []).filter(cmd => cmd.source === 'extension').map(cmd => cmd.name.trim()))

    if (extCommands.has('plan:on') && extCommands.has('plan:off')) {
      this.enabled = true
      this.flavor = 'deterministic'
      this.askSupported = extCommands.has('mode:ask')
      return true
    }

    if (extCommands.has('plan')) {
      this.enabled = true
      this.flavor = 'legacy-toggle'
      this.askSupported = false
      return true
    }

    this.enabled = false
    this.askSupported = false
    return false
  }

  toConfigOption(): SessionConfigOption | null {
    if (this.enabled !== true) return null

    const options = [
      ...(this.askSupported
        ? [
            {
              value: 'ask',
              name: 'Ask',
              description: 'Ask approval before file edits and mutating commands'
            }
          ]
        : []),
      {
        value: 'bypass',
        name: 'Bypass',
        description: 'Full tool execution without approval prompts'
      },
      {
        value: 'plan',
        name: 'Plan',
        description: 'Read-only exploration and plan approval'
      }
    ]

    return {
      type: 'select',
      id: MODE_CONFIG_ID,
      category: 'mode',
      name: 'Mode',
      description: 'Execution permission mode',
      currentValue: this.displayedMode,
      options
    }
  }

  handleStatusEvent(
    statusKey: unknown,
    statusText: unknown
  ): { recognized: boolean; changed: boolean; external: boolean } {
    const parsed = parseModeFromStatus(statusKey, statusText)
    if (parsed === null) {
      return { recognized: false, changed: false, external: false }
    }

    const prevDisplayed = this.displayedMode
    const prevCurrent = this.currentMode
    this.currentMode = parsed
    if (this.pendingMode === parsed) {
      this.pendingMode = null
    }

    const changed = this.currentMode !== prevCurrent
    const displayedChanged = this.displayedMode !== prevDisplayed

    if (this.activeCommand) {
      this.activeCommand.sawStatus = true
      return { recognized: true, changed, external: false }
    }

    return { recognized: true, changed: changed || displayedChanged, external: true }
  }

  async requestModeChange(
    target: SessionExecutionMode,
    isBusy: boolean,
    execCommand: (cmd: string) => Promise<void>
  ): Promise<{ deferred: boolean; changed: boolean }> {
    if (this.enabled !== true) {
      throw RequestError.invalidParams('Mode switching is not available in this session')
    }
    if (target === 'ask' && !this.askSupported) {
      throw RequestError.invalidParams('Mode "ask" is not supported in this session')
    }

    const prevDisplayed = this.displayedMode
    if (isBusy) {
      this.pendingMode = target === this.currentMode ? null : target
      return { deferred: true, changed: this.displayedMode !== prevDisplayed }
    }

    this.pendingMode = null
    if (target === this.currentMode) {
      return { deferred: false, changed: this.displayedMode !== prevDisplayed }
    }

    const cmd =
      this.flavor === 'deterministic'
        ? target === 'plan'
          ? '/plan:on'
          : target === 'ask'
            ? '/mode:ask'
            : '/plan:off'
        : '/plan'
    const tracker = { target, sawStatus: false }
    this.activeCommand = tracker

    try {
      await execCommand(cmd)
      if (tracker.sawStatus && this.currentMode !== target) {
        throw new Error(`Failed to switch mode to ${target}; current mode is ${this.currentMode}`)
      }
      if (!tracker.sawStatus) {
        if (this.flavor === 'legacy-toggle') {
          throw new Error(`Extension did not report a mode change after ${cmd}`)
        }
        this.currentMode = target
      }
      return { deferred: false, changed: true }
    } finally {
      this.activeCommand = null
    }
  }

  async flushPendingIfIdle(execCommand: (cmd: string) => Promise<void>): Promise<boolean> {
    if (this.pendingMode === null || this.enabled !== true) return false
    const target = this.pendingMode
    this.pendingMode = null
    if (target === this.currentMode) return false
    const res = await this.requestModeChange(target, false, execCommand)
    return res.changed
  }
}
