import type { AgentSideConnection, CreateElicitationResponse } from '@agentclientprotocol/sdk'
import type { PiRpcEvent, PiSessionStats } from '../../src/pi-rpc/process.js'

type SessionUpdateMsg = Parameters<AgentSideConnection['sessionUpdate']>[0]

export class FakeAgentSideConnection {
  readonly updates: SessionUpdateMsg[] = []
  readonly permissionRequests: unknown[] = []
  readonly elicitationRequests: unknown[] = []
  sessionUpdateDelayMs = 0
  nextPermissionResponse: { outcome: { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' } } = {
    outcome: { outcome: 'selected', optionId: 'allow' }
  }
  elicitationHandler?: (params: unknown) => Promise<CreateElicitationResponse>

  async sessionUpdate(msg: SessionUpdateMsg): Promise<void> {
    if (this.sessionUpdateDelayMs > 0) {
      await new Promise(resolve => setTimeout(resolve, this.sessionUpdateDelayMs))
    }
    this.updates.push(msg)
  }

  async requestPermission(
    params: unknown
  ): Promise<{ outcome: { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' } }> {
    this.permissionRequests.push(params)
    return this.nextPermissionResponse
  }

  async unstable_createElicitation(params: unknown): Promise<CreateElicitationResponse> {
    this.elicitationRequests.push(params)
    if (this.elicitationHandler) {
      return await this.elicitationHandler(params)
    }
    return { action: 'cancel' }
  }
}

export class FakePiRpcProcess {
  private handlers: Array<(ev: PiRpcEvent) => void> = []
  private earlyEvents: PiRpcEvent[] = []

  // spies
  readonly prompts: Array<{ message: string; attachments: unknown[] }> = []
  readonly extensionCommands: string[] = []
  readonly extensionUiResponses: unknown[] = []
  readonly steers: Array<{ message: string; images: unknown[] }> = []
  /** When set, `steer()` rejects with this error. */
  steerError: unknown = null
  abortCount = 0
  getSessionStatsCount = 0

  commands: unknown[] = []
  sendExtensionCommandHandler?: (command: string) => Promise<void>
  sessionStats: PiSessionStats = {}
  /** When set, `getSessionStats()` rejects with this error. */
  sessionStatsError: unknown = null

  onEvent(handler: (ev: PiRpcEvent) => void): () => void {
    this.handlers.push(handler)
    if (this.handlers.length === 1 && this.earlyEvents.length > 0) {
      queueMicrotask(() => {
        const early = this.earlyEvents.splice(0, this.earlyEvents.length)
        for (const ev of early) for (const h of this.handlers) h(ev)
      })
    }
    return () => {
      this.handlers = this.handlers.filter(h => h !== handler)
    }
  }

  emit(ev: PiRpcEvent) {
    if (this.handlers.length === 0) {
      this.earlyEvents.push(ev)
      return
    }
    for (const h of this.handlers) h(ev)
  }

  async prompt(message: string, attachments: unknown[] = []): Promise<'started' | 'queued' | 'handled' | void> {
    this.prompts.push({ message, attachments })
  }

  async sendExtensionCommand(commandText: string): Promise<void> {
    this.extensionCommands.push(commandText)
    if (this.sendExtensionCommandHandler) {
      await this.sendExtensionCommandHandler(commandText)
    }
  }

  async getCommands(): Promise<{ commands: unknown[] }> {
    return { commands: this.commands }
  }

  async steer(message: string, images: unknown[] = []): Promise<void> {
    if (this.steerError) throw this.steerError
    this.steers.push({ message, images })
  }

  async clearQueue(): Promise<void> {}

  async abort(): Promise<void> {
    this.abortCount += 1
  }

  async sendExtensionUiResponse(response: unknown): Promise<void> {
    this.extensionUiResponses.push(response)
  }

  async getState(): Promise<any> {
    return {}
  }

  async getAvailableModels(): Promise<any> {
    return { models: [{ provider: 'test', id: 'model', name: 'model' }] }
  }

  async getAvailableThinkingLevels(): Promise<string[]> {
    return ['medium', 'high']
  }

  async getMessages(): Promise<any> {
    return { messages: [] }
  }

  async getSessionStats(): Promise<PiSessionStats> {
    this.getSessionStatsCount += 1
    if (this.sessionStatsError) throw this.sessionStatsError
    return this.sessionStats
  }
}

export function asAgentConn(conn: FakeAgentSideConnection): AgentSideConnection {
  // We only implement the method(s) used by PiAcpSession in tests.
  return conn as unknown as AgentSideConnection
}
