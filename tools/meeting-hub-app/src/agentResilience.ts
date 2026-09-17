export type AgentMode = 'automatic' | 'even_brain_only' | 'even_ai_only'
export type CircuitState = 'closed' | 'open' | 'half_open'

export type CircuitSnapshot = {
  mode: AgentMode
  state: CircuitState
  consecutiveFailures: number
  consecutiveProbeSuccesses: number
  nextProbeAt: number
  reason: string
}

const RECOVERY_DELAYS_MS = [60_000, 120_000, 300_000, 600_000, 900_000]

export function isAgentAvailabilityError(value: unknown) {
  const message = String((value as any)?.message || value || '').toLowerCase()
  return /\b429\b|\b502\b|\b503\b|\b504\b|1027|timeout|timed out|network error|failed to fetch|relay.*(?:offline|closed|falhou|failed)|websocket.*(?:closed|failed)/i.test(message)
}

export class AgentCircuitBreaker {
  private mode: AgentMode
  private state: CircuitState = 'closed'
  private consecutiveFailures = 0
  private consecutiveProbeSuccesses = 0
  private nextProbeAt = 0
  private recoveryIndex = 0
  private reason = ''

  constructor(mode: AgentMode = 'automatic') {
    this.mode = mode
  }

  setMode(mode: AgentMode) {
    this.mode = mode
    if (mode === 'even_ai_only') this.open('even_ai_only')
    if (mode === 'even_brain_only') this.reset()
  }

  recordSuccess() {
    if (this.state === 'half_open' || this.state === 'open') {
      this.consecutiveProbeSuccesses += 1
      if (this.consecutiveProbeSuccesses < 2) {
        this.state = 'half_open'
        this.nextProbeAt = Date.now() + 5_000
        return false
      }
    }
    this.reset()
    return true
  }

  recordFailure(error: unknown, now = Date.now()) {
    if (!isAgentAvailabilityError(error)) return false
    this.consecutiveFailures += 1
    this.reason = String((error as any)?.message || error || 'agent_unavailable')
    if (this.mode === 'automatic' && this.consecutiveFailures >= 2) {
      this.open(this.reason, now)
      return true
    }
    return false
  }

  open(reason: string, now = Date.now()) {
    this.state = 'open'
    this.reason = reason
    this.consecutiveProbeSuccesses = 0
    this.nextProbeAt = now + RECOVERY_DELAYS_MS[this.recoveryIndex]
  }

  markProbeFailed(error: unknown, now = Date.now()) {
    this.state = 'open'
    this.reason = String((error as any)?.message || error || this.reason || 'probe_failed')
    this.consecutiveProbeSuccesses = 0
    this.recoveryIndex = Math.min(this.recoveryIndex + 1, RECOVERY_DELAYS_MS.length - 1)
    this.nextProbeAt = now + RECOVERY_DELAYS_MS[this.recoveryIndex]
  }

  canProbe(now = Date.now()) {
    return this.mode === 'automatic' && this.state !== 'closed' && now >= this.nextProbeAt
  }

  shouldUseNative() {
    return this.mode === 'even_ai_only' || (this.mode === 'automatic' && this.state !== 'closed')
  }

  snapshot(): CircuitSnapshot {
    return {
      mode: this.mode,
      state: this.state,
      consecutiveFailures: this.consecutiveFailures,
      consecutiveProbeSuccesses: this.consecutiveProbeSuccesses,
      nextProbeAt: this.nextProbeAt,
      reason: this.reason,
    }
  }

  private reset() {
    this.state = 'closed'
    this.consecutiveFailures = 0
    this.consecutiveProbeSuccesses = 0
    this.nextProbeAt = 0
    this.recoveryIndex = 0
    this.reason = ''
  }
}
