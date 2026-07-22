import type { ContextUsage, ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import type { ClawaCompactionConfig } from './config.js'

export const AUTO_COMPACTION_CONTINUATION_TYPE = 'clawa-auto-compaction-continuation'

const AUTO_COMPACTION_CONTINUATION_CONTENT =
  'Clawa auto-compaction finished. Continue outstanding work from the latest compaction/continuity summary without waiting for a pulse.'

export type CompactionPolicyState = {
  invalidatePending: () => void
  hasPending: () => boolean
  beginPending: () => symbol
  clearIfOwned: (token: symbol) => boolean
  waitUntilReady: () => Promise<boolean>
  armContinuationCooldown: () => void
  consumeContinuationCooldown: () => boolean
}

export function createCompactionPolicyState(): CompactionPolicyState {
  let pendingToken: symbol | null = null
  let pendingPromise = Promise.resolve(true)
  let resolvePending: ((ready: boolean) => void) | null = null
  let continuationCooldown = false

  const clearPending = (ready: boolean) => {
    pendingToken = null
    resolvePending?.(ready)
    resolvePending = null
    pendingPromise = Promise.resolve(ready)
  }

  return {
    invalidatePending: () => {
      continuationCooldown = false
      clearPending(pendingToken === null)
    },
    hasPending: () => pendingToken !== null,
    beginPending: () => {
      clearPending(false)
      const token = Symbol('clawa-auto-compaction')
      pendingToken = token
      pendingPromise = new Promise<boolean>((resolve) => {
        resolvePending = resolve
      })
      return token
    },
    clearIfOwned: (token) => {
      if (pendingToken !== token) return false
      clearPending(true)
      return true
    },
    waitUntilReady: () => pendingPromise,
    armContinuationCooldown: () => {
      continuationCooldown = true
    },
    consumeContinuationCooldown: () => {
      if (!continuationCooldown) return false
      continuationCooldown = false
      return true
    },
  }
}

export function shouldRequestAutoCompaction(
  config: ClawaCompactionConfig,
  usage: ContextUsage | undefined,
  hasPendingOperation: boolean,
): boolean {
  if (!config.auto || hasPendingOperation || usage?.tokens === null || usage === undefined) {
    return false
  }
  if (!Number.isFinite(usage.contextWindow) || usage.contextWindow <= 0) return false

  const triggerTokens = Math.floor((usage.contextWindow * config.triggerPercent) / 100)
  return usage.tokens >= triggerTokens
}

type AutoCompactionNotifier = {
  notifyError: (message: string) => void
}

function captureNotifier(ctx: ExtensionContext): AutoCompactionNotifier | undefined {
  if (!ctx.hasUI) return undefined
  const notify = ctx.ui.notify.bind(ctx.ui)
  return {
    notifyError: (message) => {
      notify(`Clawa automatic compaction failed: ${message}`, 'error')
    },
  }
}

type ContinuationSender = {
  sendContinuation: () => void
}

function captureContinuationSender(pi: ExtensionAPI): ContinuationSender {
  const sendMessage = pi.sendMessage.bind(pi)
  return {
    sendContinuation: () => {
      sendMessage(
        {
          customType: AUTO_COMPACTION_CONTINUATION_TYPE,
          content: AUTO_COMPACTION_CONTINUATION_CONTENT,
          display: false,
        },
        { triggerTurn: true, deliverAs: 'followUp' },
      )
    },
  }
}

export function registerCompactionPolicy(
  pi: ExtensionAPI,
  getCompactionConfig: () => ClawaCompactionConfig,
  state: CompactionPolicyState = createCompactionPolicyState(),
): CompactionPolicyState {
  const continuation = captureContinuationSender(pi)
  const invalidatePending = async () => {
    state.invalidatePending()
  }

  pi.on('session_start', invalidatePending)
  pi.on('session_shutdown', invalidatePending)

  pi.on('agent_settled', async (_event, ctx) => {
    if (state.consumeContinuationCooldown()) return

    const usage = ctx.getContextUsage()
    if (!shouldRequestAutoCompaction(getCompactionConfig(), usage, state.hasPending())) return

    const token = state.beginPending()
    const notifier = captureNotifier(ctx)
    try {
      ctx.compact({
        onComplete: () => {
          if (!state.clearIfOwned(token)) return
          state.armContinuationCooldown()
          continuation.sendContinuation()
        },
        onError: (error) => {
          if (!state.clearIfOwned(token)) return
          notifier?.notifyError(error.message)
        },
      })
      await state.waitUntilReady()
    } catch (error) {
      if (!state.clearIfOwned(token)) return
      notifier?.notifyError(error instanceof Error ? error.message : String(error))
    }
  })

  return state
}
