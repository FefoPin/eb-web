import test from 'node:test'
import assert from 'node:assert/strict'
import { AgentCircuitBreaker, isAgentAvailabilityError } from './agentResilience.ts'

test('classifies quota, gateway, timeout and network failures as availability errors', () => {
  for (const message of ['429', 'Cloudflare error 1027', '503', 'Network error', 'Failed to fetch', 'request timeout']) {
    assert.equal(isAgentAvailabilityError(new Error(message)), true, message)
  }
  assert.equal(isAgentAvailabilityError(new Error('Pergunta vazia')), false)
})

test('automatic mode opens only after two consecutive availability failures', () => {
  const circuit = new AgentCircuitBreaker('automatic')
  assert.equal(circuit.recordFailure(new Error('Network error'), 1000), false)
  assert.equal(circuit.snapshot().state, 'closed')
  assert.equal(circuit.recordFailure(new Error('Cloudflare 1027'), 2000), true)
  assert.equal(circuit.shouldUseNative(), true)
  assert.equal(circuit.snapshot().state, 'open')
})

test('Even Brain only never switches to the native assistant', () => {
  const circuit = new AgentCircuitBreaker('even_brain_only')
  circuit.recordFailure(new Error('Network error'))
  circuit.recordFailure(new Error('Network error'))
  assert.equal(circuit.shouldUseNative(), false)
  assert.equal(circuit.snapshot().state, 'closed')
})

test('Even AI only always selects the native assistant', () => {
  const circuit = new AgentCircuitBreaker('even_ai_only')
  assert.equal(circuit.shouldUseNative(), true)
})

test('automatic recovery requires two successful probes', () => {
  const circuit = new AgentCircuitBreaker('automatic')
  circuit.recordFailure(new Error('Network error'), 1000)
  circuit.recordFailure(new Error('Network error'), 2000)
  assert.equal(circuit.recordSuccess(), false)
  assert.equal(circuit.snapshot().state, 'half_open')
  assert.equal(circuit.recordSuccess(), true)
  assert.equal(circuit.snapshot().state, 'closed')
  assert.equal(circuit.shouldUseNative(), false)
})
