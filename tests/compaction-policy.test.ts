import assert from 'node:assert/strict'
import test from 'node:test'
import type {
  CompactOptions,
  ContextUsage,
  ExtensionAPI,
  ExtensionContext,
} from '@earendil-works/pi-coding-agent'
import {
  AUTO_COMPACTION_CONTINUATION_TYPE,
  createCompactionPolicyState,
  registerCompactionPolicy,
  shouldRequestAutoCompaction,
} from '../src/compaction-policy.js'

const CONFIG = { auto: true, triggerPercent: 80 }

function usage(tokens: number | null, contextWindow = 272_000): ContextUsage {
  return {
    tokens,
    contextWindow,
    percent: tokens === null ? null : (tokens / contextWindow) * 100,
  }
}

test('Clawa auto-compaction follows each model context window', () => {
  assert.equal(shouldRequestAutoCompaction(CONFIG, usage(217_599), false), false)
  assert.equal(shouldRequestAutoCompaction(CONFIG, usage(217_600), false), true)
  assert.equal(shouldRequestAutoCompaction(CONFIG, usage(102_400, 128_000), false), true)
  assert.equal(
    shouldRequestAutoCompaction({ ...CONFIG, auto: false }, usage(250_000), false),
    false,
  )
  assert.equal(shouldRequestAutoCompaction(CONFIG, usage(null), false), false)
  assert.equal(shouldRequestAutoCompaction(CONFIG, usage(250_000), true), false)
})

test('session replacement invalidates an in-flight compaction callback', async () => {
  const state = createCompactionPolicyState()
  const stale = state.beginPending()
  const ready = state.waitUntilReady()

  state.invalidatePending()

  assert.equal(await ready, false)
  assert.equal(state.clearIfOwned(stale), false)
  assert.equal(state.hasPending(), false)
  assert.equal(state.consumeContinuationCooldown(false), false)
})

type CapturedHandler = (event: unknown, ctx: ExtensionContext) => void | Promise<void>

type CapturedSend = {
  message: {
    customType?: string
    content?: string
    display?: boolean
  }
  options?: {
    triggerTurn?: boolean
    deliverAs?: 'steer' | 'followUp' | 'nextTurn'
  }
}

function createPolicyHarness(): {
  pi: ExtensionAPI
  handlers: Map<string, CapturedHandler[]>
  sends: CapturedSend[]
} {
  const handlers = new Map<string, CapturedHandler[]>()
  const sends: CapturedSend[] = []
  const pi = {
    on: (event: string, handler: CapturedHandler) => {
      const registered = handlers.get(event) ?? []
      registered.push(handler)
      handlers.set(event, registered)
    },
    sendMessage: (message: CapturedSend['message'], options?: CapturedSend['options']) => {
      sends.push(options ? { message, options } : { message })
    },
  } as unknown as ExtensionAPI
  return { pi, handlers, sends }
}

function createPolicyContext(compactCalls: CompactOptions[]): ExtensionContext {
  return {
    hasUI: false,
    getContextUsage: () => usage(250_000),
    compact: (options?: CompactOptions) => {
      compactCalls.push(options ?? {})
    },
  } as unknown as ExtensionContext
}

const COMPACTION_RESULT = {
  summary: 'continuity summary',
  firstKeptEntryId: 'entry-1',
  tokensBefore: 250_000,
}

test('successful auto-compaction queues one hidden continuation turn', async () => {
  const { pi, handlers, sends } = createPolicyHarness()
  registerCompactionPolicy(pi, () => CONFIG)
  const compactCalls: CompactOptions[] = []
  const ctx = createPolicyContext(compactCalls)
  const messageStart = handlers.get('message_start')?.[0]
  const settled = handlers.get('agent_settled')?.[0]
  assert.ok(messageStart)
  assert.ok(settled)

  const firstSettle = settled({}, ctx)
  await Promise.resolve()
  assert.equal(compactCalls.length, 1)
  compactCalls[0]?.onComplete?.(COMPACTION_RESULT)
  await firstSettle

  assert.equal(sends.length, 1)
  assert.equal(sends[0]?.message.customType, AUTO_COMPACTION_CONTINUATION_TYPE)
  assert.equal(sends[0]?.message.display, false)
  assert.deepEqual(sends[0]?.options, { triggerTurn: true, deliverAs: 'followUp' })

  await messageStart({ message: { role: 'user', content: 'unrelated queued turn' } }, ctx)
  await settled({}, ctx)
  assert.equal(compactCalls.length, 1)

  await messageStart({ message: { role: 'custom', ...sends[0]?.message } }, ctx)
  await settled({}, ctx)
  assert.equal(compactCalls.length, 1)

  const nextSettle = settled({}, ctx)
  await Promise.resolve()
  assert.equal(compactCalls.length, 2)
  compactCalls[1]?.onError?.(new Error('test cleanup'))
  await nextSettle
})

test('continuation cooldown expires when the hidden turn never settles', async () => {
  const { pi, handlers } = createPolicyHarness()
  registerCompactionPolicy(pi, () => CONFIG)
  const compactCalls: CompactOptions[] = []
  const ctx = createPolicyContext(compactCalls)
  const settled = handlers.get('agent_settled')?.[0]
  assert.ok(settled)

  const firstSettle = settled({}, ctx)
  await Promise.resolve()
  assert.equal(compactCalls.length, 1)
  compactCalls[0]?.onComplete?.(COMPACTION_RESULT)
  await firstSettle

  await settled({}, ctx)
  await settled({}, ctx)
  assert.equal(compactCalls.length, 1)

  const nextSettle = settled({}, ctx)
  await Promise.resolve()
  assert.equal(compactCalls.length, 2)
  compactCalls[1]?.onError?.(new Error('test cleanup'))
  await nextSettle
})

test('session shutdown prevents a stale compaction callback from continuing', async () => {
  const { pi, handlers, sends } = createPolicyHarness()
  const state = registerCompactionPolicy(pi, () => CONFIG)
  const compactCalls: CompactOptions[] = []
  const ctx = createPolicyContext(compactCalls)
  const settled = handlers.get('agent_settled')?.[0]
  const shutdown = handlers.get('session_shutdown')?.[0]
  assert.ok(settled)
  assert.ok(shutdown)

  const pendingSettle = settled({}, ctx)
  await Promise.resolve()
  const staleCallbacks = compactCalls[0]
  await shutdown({}, ctx)
  staleCallbacks?.onComplete?.(COMPACTION_RESULT)
  await pendingSettle

  assert.equal(state.hasPending(), false)
  assert.equal(state.consumeContinuationCooldown(false), false)
  assert.equal(sends.length, 0)
})
